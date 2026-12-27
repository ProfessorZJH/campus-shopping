#!/usr/bin/env python3
"""从 Java Controller/DTO 生成当前 API 参考文档与可检查的 OpenAPI JSON。

仅提取源码中能证明的类型、路由和注解。权限/业务前提统一记录在行为契约中，
不依据方法名猜测 DTO 必填属性。运行 --check 可在 CI 拒绝契约文档漂移。
"""
import argparse
import json
import re
import sys
from pathlib import Path
from api_cn_docs import annotate_schemas, controller_folder, ordered_tags, param_doc, route_doc
from api_contract_rules import merge_request_rules, request_schema
from api_response_rules import merge_response_rules, success_data, query_enum

ROOT = Path(__file__).resolve().parents[1]
CTRL = ROOT / 'campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http'
DTO = ROOT / 'campus-shopping-api/src/main/java/cn/bugstack/ai/api/dto'
DEST = ROOT / 'docs/api'
RE = re.compile(r'@(Get|Post|Put|Patch|Delete)Mapping\(\s*"([^"\n]+)"\s*\)')
WRITES = {'POST', 'PUT', 'PATCH', 'DELETE'}
ANON = {'GET /api/v1/auth/csrf', 'GET /api/v1/categories',
        'GET /api/v1/products', 'GET /api/v1/products/page',
        'GET /api/v1/products/{productId}', 'GET /api/v1/products/{productId}/reviews',
        'GET /api/v1/products/{productId}/recommendations', 'GET /api/v1/discovery/home',
        'GET /api/v1/merchants/public',
        'GET /api/v1/merchants/public/page', 'GET /api/v1/merchants/public/{merchantId}',
        'POST /api/v1/auth/login', 'POST /api/v1/auth/register'}
REQUIRED_KEYS = {'POST /api/v1/merchant-applications', 'POST /api/v1/orders',
                 'POST /api/v1/merchants/{merchantId}/stocks/{skuId}/replenish'}


def split_top(src, sep=','):
    parts, start, depth_a, depth_p, in_string = [], 0, 0, 0, False
    for i, ch in enumerate(src):
        if ch == '"' and (i == 0 or src[i-1] != '\\'):
            in_string = not in_string
        if in_string:
            continue
        if ch == '<': depth_a += 1
        elif ch == '>': depth_a -= 1
        elif ch == '(': depth_p += 1
        elif ch == ')': depth_p -= 1
        elif ch == sep and depth_a == depth_p == 0:
            parts.append(src[start:i].strip()); start = i + 1
    parts.append(src[start:].strip())
    return [p for p in parts if p]


def java_type_schema(text):
    text = re.sub(r'\s+', '', text).replace('java.util.', '')
    if text.startswith('List<') or text.startswith('Set<'):
        return {'type': 'array', 'items': java_type_schema(text[text.index('<')+1:-1])}
    if text.startswith('PageResponseDTO<'):
        return {'type': 'object', 'required': ['items', 'page', 'size', 'total', 'hasNext'],
                'properties': {'items': {'type': 'array', 'items': java_type_schema(text[16:-1])},
                               'page': {'type': 'integer'}, 'size': {'type': 'integer'},
                               'total': {'type': 'integer', 'format': 'int64'}, 'hasNext': {'type': 'boolean'}}}
    if text.startswith('Map<'):
        parts = split_top(text[4:-1])
        if len(parts) == 2 and parts[1] not in {'Object', '?'}:
            return {'type': 'object', 'additionalProperties': java_type_schema(parts[1])}
        return {'type': 'object', 'additionalProperties': True}
    if text in {'int', 'Integer'}: return {'type': 'integer', 'format': 'int32'}
    if text in {'long', 'Long'}: return {'type': 'integer', 'format': 'int64'}
    if text in {'boolean', 'Boolean'}: return {'type': 'boolean'}
    if text in {'double','Double','float','Float','BigDecimal'}: return {'type':'number'}
    if text in {'Instant', 'OffsetDateTime', 'LocalDateTime'}: return {'type':'string','format':'date-time'}
    if text in {'String','UUID'}: return {'type': 'string'}
    if text in {'Void', 'void'}: return {'type':'null'}
    if (DTO / (text + '.java')).exists():return {'$ref': '#/components/schemas/' + text}
    return {'type': 'object', 'description': 'Java 类型：' + text}


def dto_schemas():
    schemas = {}
    for file in sorted(DTO.glob('*.java')):
        s=file.read_text(encoding='utf-8')
        props={}
        for type_, name in re.findall(r'\bprivate\s+(?!static\b)([\w.<>?,\s]+?)\s+([A-Za-z_]\w*)\s*(?:=[^;]+)?;',s):
            props[name] = java_type_schema(type_)
        if re.search(r'\brecord\s+'+re.escape(file.stem)+r'\s*[<(]',s):
            mt=re.search(r'\brecord\s+'+re.escape(file.stem)+r'[^\(]*\(([^)]*)\)',s,re.S)
            if mt:
                for param in split_top(mt.group(1)):
                    a=param.strip().split()
                    if len(a)>=2:props[a[-1]]=java_type_schema(' '.join(a[:-1]))
        if props:
            schemas[file.stem]={'type':'object','properties':props, 'description':'来自 '+file.relative_to(ROOT).as_posix()+'（字段类型来自源码；必填以领域规则为准）'}
    merge_request_rules(schemas, ROOT)
    merge_response_rules(schemas, ROOT)
    return schemas


def error_codes():
    source = (ROOT/'campus-shopping-types/src/main/java/cn/bugstack/ai/types/enums/ResponseCode.java').read_text('utf-8')
    values = re.findall(r'\b([A-Z][A-Z_0-9]+)\s*\(\s*"([A-Z0-9]+)",\s*(\d{3}),\s*"([^"]+)"\s*\)', source)
    assert values and len({code for _, code, _, _ in values}) == len(values), '错误码重复或读取失败'
    return [(name, code, int(http_status), info) for name, code, http_status, info in values]


def error_codes_md():
    lines = ['# R1 业务与协议错误码', '',
             '> 由 `python scripts/generate-api-contract.py` 从 `ResponseCode.java` 生成，CI 检查漂移。', '',
             '| 枚举名 | 业务码 | HTTP 状态 | 安全提示 |', '|---|---|---|---|']
    lines += [f'| `{name}` | `{code}` | `{http_status}` | {info} |' for name, code, http_status, info in error_codes()]
    lines += ['', 'Domain/Case 抛出 `AppException`，异常穿过事务代理后由唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）统一捕获并按 `ResponseCode.httpStatus` 映射为标准 HTTP 状态与 `ErrorResponse`（含 `traceId`）；禁止在事务方法内吞异常返回成功，Controller 不再捕获业务异常。', '',
              '数据库唯一约束冲突在明确的仓储写操作处翻译：用户名 `A0001`（409）、同商户角色重名 `M0006`（409）；其他未翻译的 SQL 故障由全局处理器兜底返回 `500/0001`。', '',
              'Security 与前置过滤器通过 `ApiErrorWriter` 统一输出 JSON 错误信封：401 `A0004`、403 `A0003`/`A0005`/`A0006`、413 `G0004`、429 `A0007`、503 `0003`（含 `Cache-Control: no-store` 与 `Retry-After`）。', '',
              '全量错误码均严格映射至标准 HTTP 状态（400/401/403/404/405/406/409/413/415/422/429/500/503）；HTTP 200/201 仅用于 `code=0000` 成功响应，204 删除成功不返回响应体。',
              '请求体上限 3,000,000 字节（含分块上传，普通 JSON 路由 256 KiB）；文件解码后上限 2,000,000 字节。错误响应仅输出白名单 `details`（`fields`/`retryAfterSeconds`/`allowMethods`）与 `traceId`，绝不回显正文、SQL 或异常堆栈。', '']
    return '\n'.join(lines)


def parse_method(src, index):
    m = re.search(r'\bpublic\s+(Response<[^{};]+?>)\s+(\w+)\s*\(', src[index:])
    if not m or m.start()>450:
        raise ValueError('映射注解后找不到方法：'+src[index:index+120])
    between = src[index:index + m.start()]
    if re.search(r'@ResponseStatus\(\s*HttpStatus\.CREATED\s*\)', between):
        success_status = 201
    elif re.search(r'@ResponseStatus\(\s*HttpStatus\.NO_CONTENT\s*\)', between):
        success_status = 204
    else:
        success_status = 200
    response=re.sub(r'\s+', '', m.group(1)); name=m.group(2)
    at=index+m.end(); level=1; end=at
    while level and end<len(src):
        if src[end]=='(':level+=1
        if src[end]==')':level-=1
        end+=1
    if level:raise ValueError('Java 方法括号不闭合：'+name)
    inputs=[]
    for part in split_top(src[at:end-1]):
        tokens=part.split()
        if not tokens:continue
        var=tokens[-1]
        if '@PathVariable' in part:
            inputs.append({'in':'path','name':var,'type':tokens[-2],'required':True})
        elif '@RequestParam' in part:
            default=re.search(r'defaultValue\s*=\s*"([^"]*)"',part)
            optional=bool(re.search(r'required\s*=\s*false',part)) or bool(default)
            inputs.append({'in':'query','name':var,'type':tokens[-2],'required':not optional,
                           **({'default':default.group(1)} if default else {})})
        elif '@RequestHeader' in part:
            quoted=re.search(r'"([^"]+)"',part)
            header=quoted.group(1) if quoted else var
            inputs.append({'in':'header','name':header,'type':tokens[-2],
                           'required':not bool(re.search(r'required\s*=\s*false',part))})
        elif '@RequestBody' in part:
            inputs.append({'in':'body','name':var,'type':tokens[-2],'required':True})
    assert response.startswith('Response<') and response.endswith('>'),response
    return name,response[len('Response<'):-1],inputs,success_status


def routes():
    rows=[]
    for file in sorted(CTRL.glob('*Controller.java')):
        src=file.read_text(encoding='utf-8')
        base=re.search(r'@RequestMapping\(\s*"([^"]+)"\s*\)',src)
        assert base,file
        for m in RE.finditer(src):
            name,response,params,success_status=parse_method(src,m.end())
            method=m.group(1).upper(); url=base.group(1).rstrip('/')+m.group(2)
            key=method+' '+url
            if key in [x['method']+' '+x['path'] for x in rows]:raise ValueError('重复路由 '+key)
            is_anon=key in ANON
            if key in REQUIRED_KEYS:
                for inp in params:
                    if inp['in']=='header' and inp['name']=='Idempotency-Key': inp['required']=True;inp['description']='领域规则必填（Controller 为便于统一业务错误码使用 required=false）'
            rows.append({'method':method,'path':url,'controller':file.name,'handler':name,
                         'successStatus':success_status,
                         'responseType':response,'inputs':params,
                         'access':'anonymous' if is_anon else ('platform-admin' if url.startswith('/api/v1/admin/') else 'authenticated + domain ACL'),
                         'csrf':method in WRITES})
    return sorted(rows,key=lambda x:(x['path'],x['method']))


def openapi(rows,schemas):
    schemas = dict(schemas)
    annotate_schemas(schemas)
    codes = error_codes()
    schemas['ResponseCode'] = {'type': 'string', 'title': '平台业务与协议响应码',
                              'description': '0000 表示业务成功，其余均为业务或协议失败码（见 docs/api/error-codes.md）。',
                              'enum': [v[1] for v in codes],
                              'x-enumNames': [v[0] for v in codes],
                              'x-httpStatuses': [v[2] for v in codes],
                              'x-enumDescriptions': [v[3] for v in codes]}
    schemas['FailureCode'] = {'type': 'string', 'title': '失败响应业务码',
                             'description': '非 0000 的全部失败响应业务码集合。',
                             'enum': [v[1] for v in codes if v[1] != '0000']}
    schemas['ErrorResponse'] = {'type': 'object', 'title': '统一错误响应信封',
        'description': '业务、领域、协议或鉴权失败（HTTP 4xx/5xx）的统一 JSON 错误信封。',
        'required': ['code', 'info', 'data', 'traceId'],
        'properties': {'code': {'$ref': '#/components/schemas/FailureCode', 'description': '失败业务码'},
                       'info': {'type': 'string', 'description': '面向调用方的安全错误提示'},
                       'data': {'type': 'null', 'description': '失败时恒为 null'},
                       'traceId': {'type': ['string', 'null'], 'description': '全链路追踪 ID（对应 X-Request-ID / traceparent）'},
                       'details': {'type': ['object', 'null'],
                                   'description': '可选受控错误上下文（仅白名单字段：fields / retryAfterSeconds / allowMethods；无附加信息时省略）',
                                   'properties': {
                                       'fields': {'type': 'array', 'items': {
                                           'type': 'object', 'required': ['field', 'reason'],
                                           'properties': {'field': {'type': 'string'}, 'reason': {'type': 'string'}}}},
                                       'retryAfterSeconds': {'type': 'integer', 'format': 'int64', 'minimum': 1},
                                       'allowMethods': {'type': 'array', 'items': {'type': 'string'}}},
                                   'additionalProperties': False}}}
    paths={}
    present_controllers = set()
    # 按 Apifox 中文一级目录（01～13）再按路径/方法排序写入 paths，
    # 确保 Apifox 按首次出现顺序建目录时严格呈 01→13 升序排列。
    ordered_rows = sorted(rows, key=lambda r: (controller_folder(r['controller'])[0], r['path'], r['method']))
    for row in ordered_rows:
        folder, _ = controller_folder(row['controller'])
        present_controllers.add(row['controller'])
        summary, description = route_doc(row['method'], row['path'], row['access'], row['csrf'])
        parameters=[];body=None
        for inp in row['inputs']:
            if inp['in']=='body':
                body={'required':True,'description':'JSON 请求体（UTF-8，严禁小数截断整数与尾随垃圾字符）',
                      'content':{'application/json':{'schema':request_schema(row, inp['type'], java_type_schema(inp['type']))}}}
            else:
                param={'name':inp['name'],'in':inp['in'],'required':inp['required'],'schema':java_type_schema(inp['type'])}
                if 'default' in inp:
                    val=inp['default'];param['schema']['default']=int(val) if inp['type'] in ('int','Integer') else val
                param['description'] = param_doc(inp['name'], inp.get('description'))
                if inp['name'] == 'page': param['schema'].update(minimum=1, maximum=10000)
                if inp['name'] == 'size': param['schema'].update(minimum=1, maximum=100)
                if inp['name'] == 'q': param['schema']['maxLength'] = 100
                allowed_states = query_enum(ROOT, row, inp['name'])
                if allowed_states is not None: param['schema']['enum'] = allowed_states
                if inp['name'] == 'sort': param['schema']['enum'] = ['NEWEST', 'PRICE_ASC', 'PRICE_DESC', 'SALES_DESC', 'STOCK_DESC']
                if inp['name'] == 'Idempotency-Key': param['schema'].update(minLength=1, maxLength=64)
                parameters.append(param)
        if row['csrf']:
            parameters.append({'name':'X-CSRF-TOKEN','in':'header','required':True,'schema':{'type':'string'},
                               'description':'由 GET /api/v1/auth/csrf 的 data.headerName 和 data.token 动态确定；本工程默认为该名称'})
        data_schema=java_type_schema(row['responseType'])
        success_status=str(row.get('successStatus', 200))
        if success_status == '204':
            success_resp = {'description': '删除成功（无响应体，保留 X-Request-ID 与 traceparent 响应头）'}
        else:
            success_desc = '创建成功（code=0000；幂等重放复用同一 201 响应）' if success_status == '201' else '业务成功（code=0000）'
            success_resp = {
                'description': success_desc,
                'content': {'application/json': {'schema': {
                    'type': 'object', 'title': '成功响应信封', 'required': ['code', 'info', 'data'],
                    'properties': {
                        'code': {'const': '0000', 'description': '业务成功固定返回 0000'},
                        'info': {'type': 'string', 'description': '成功提示信息'},
                        'data': success_data(row, data_schema),
                        'traceId': {'type': ['string', 'null'], 'description': '全链路追踪 ID（对应 X-Request-ID / traceparent）'}}}}}}
        operation={'tags':[folder],
                   'x-apifox-folder':folder,
                   'summary':summary,
                   'description':description,
                   'operationId':row['controller'].removesuffix('.java')+'_'+row['handler'],
                   'x-java-controller':row['controller'],'x-java-method':row['handler'],
                   'x-authorization':row['access'],
                   'parameters':parameters,
                   'responses':{success_status: success_resp},
                   'security':[] if row['access']=='anonymous' else [{'SessionCookie':[]}]}
        protocol_responses = {
            '400': '0002：非法参数、Bean 校验失败或 JSON 反序列化/小数截断/尾随字符错误。',
            '401': 'A0002/A0004：未登录、会话失效或登录凭据错误（附 Cache-Control: no-store）。',
            '403': 'A0003/A0005/A0006/M0003：账号停用、CSRF 无效或无权执行此操作（附 Cache-Control: no-store）。',
            '404': 'G0001：API 路由不存在或资源不可访问。',
            '405': 'G0005：HTTP 方法不支持（附 Allow 头与 details.allowMethods）。',
            '406': 'G0007：响应媒体类型不支持。',
            '409': 'G0002/G0003/A0001/M0001/M0002/M0006/C0002/C0003/I0002/T0001/T0002/T0004/F0002/F0003/AI0002/AI0003/AI0007：状态冲突、乐观锁并发冲突、唯一约束冲突或幂等键载荷冲突。',
            '413': 'G0004：请求体超过允许大小（普通 JSON 256 KiB / 上传路由 3,000,000 字节）。',
            '415': 'G0006：请求媒体类型不支持。',
            '422': 'M0004/M0005/C0001/I0001/T0003/T0005/T0006/F0001/AI0004/AI0005：语法合法但违反领域规则、库存额度或文件内容校验。',
            '429': 'A0007/AI0006：入口限流、业务配额或流式并发超限（附 Retry-After 与 Cache-Control: no-store）。',
            '500': '0001：系统内部未预期异常（脱敏返回，不含堆栈或 SQL）。',
            '503': '0003/AI0001：核心依赖（Redis/账号状态库/下游 AI 服务）不可用，失败关闭（附 Cache-Control: no-store）。',
        }
        for status, description in protocol_responses.items():
            operation['responses'][status] = {'description': description,
                'content': {'application/json': {'schema': {'$ref': '#/components/schemas/ErrorResponse'}}}}
        operation['responses']['405']['headers'] = {'Allow': {'schema': {'type': 'string'}, 'description': '支持的 HTTP 方法。'}}
        operation['responses']['429']['headers'] = {'Retry-After': {'schema': {'type': 'integer', 'minimum': 1}, 'description': '距窗口重置的秒数。'}}
        if body: operation['x-maxRequestBodyBytes'] = 3_000_000
        if body:operation['requestBody']=body
        paths.setdefault(row['path'],{})[row['method'].lower()]=operation
    return {'openapi':'3.1.0', 'info':{'title':'校园智能导购交易平台 HTTP API','version':'1.1.0',
                                   'description':'路由与类型由 Java Controller/DTO 自动提取，中文分包（13 个 Controller 一级目录）与字段注释由 scripts/api_cn_docs.py 维护，可直接导入 Apifox。输入约束由 scripts/api_contract_rules.py 显式核对合并；非 JSON 独立流式/媒体端点（POST /api/v1/ai/chat/stream、GET /api/v1/events/stream、GET /media/{key}）详见 docs/api/streaming.md 与 docs/api/apifox-import.md。业务校验与状态流转详见 docs/api/behavior-v1.1.md。'},
            'servers':[{'url':'http://127.0.0.1:8091','description':'本地开发环境（Spring Boot 默认端口）'},
                       {'url':'/','description':'同源相对路径（打包部署）'}],
            'tags':ordered_tags(present_controllers),
            'paths':paths,
            'components':{'securitySchemes':{'SessionCookie':{'type':'apiKey','in':'cookie','name':'JSESSIONID',
                                                              'description':'同源 HttpOnly 登录会话 Cookie；先调用 POST /api/v1/auth/login 获取。'}},
                          'schemas':schemas}}


def md(rows,schemas):
    out=['# HTTP API 当前权威契约（v1.1）','',
         '> 本文件由 `python scripts/generate-api-contract.py` 从当前 Controller/DTO **生成**；禁止手工追加旧版路由。',
         '> 路由/字段来自源码；必填、范围、枚举由 `scripts/api_contract_rules.py` 显式核对合并。业务规则见 [行为契约](behavior-v1.1.md)，',
         f'> 机器可读的 {len(rows)} 条接口、参数、返回结构见 [OpenAPI JSON](openapi.json)，可在 CI 运行 `--check` 发现漂移。','',
         '## 统一约定','',
         '- URL 前缀：`/api/v1`；成功响应结构为 `{ "code":"0000", "info":"成功", "data":..., "traceId":"..." }`，成功状态按端点语义区分 `200 OK`、`201 Created`（创建主资源 POST）与 `204 No Content`（纯资源 DELETE，无响应体）；HTTP 200/201 绝不返回非 `0000` 业务失败。',
         '- 使用同源 `JSESSIONID` Session；写请求先从 `GET /api/v1/auth/csrf` 取得 `data.token` 与 `data.headerName`，随请求头发送。',
         '- 公共匿名 GET：商品、分类、公开商户；注册/登录仅匿名用户可 POST，且必须带 CSRF。其他 API 需登录并执行领域权限校验。',
         '- 幂等键：入驻申请、补货、结算的 `Idempotency-Key` **业务必填且最长 64 字符**；同键不同内容返回 HTTP 409 冲突。',
         '- 分页：`page` 从 1 开始，`size` 范围 1–100；`/page` 返回 `data.items/page/size/total/hasNext`。会话/邀请保留分页 List 响应，末页规则见行为契约。搜索参数 `q` 先在 SQL 过滤，再按相同条件 COUNT。',
         '- 错误码与 HTTP 状态映射以 `ResponseCode.java` 与 [错误码表](error-codes.md) 为准；全站由唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）与 `ApiErrorWriter` 统一收口。',
         '- 全部协议与业务错误返回统一 `ErrorResponse`（含 `traceId` 与可选白名单 `details`）：400/0002、401/A0002|A0004、403/A0003|A0005|A0006|M0003、404/G0001、405/G0005（附 Allow）、406/G0007、409/状态与唯一冲突、413/G0004、415/G0006、422/领域规则拒绝、429/A0007|AI0006（附 Retry-After）、500/0001、503/0003|AI0001。',
         '- 金额、数量、版本禁止小数截断；每个正文只接受一个 JSON 值。未知字段继续忽略，附加的身份/角色字段没有授权效力。',
         '- 字段约束描述规范化后的输入，Java 字符长度按 UTF-16 单元；商品创建必填 skus，编辑必填 expectedVersion，退款审核必填 reason。',
         '- 本文件是契约，运行证据另见 docs/testing/CONTRACT-DATABASE-API-AUDIT-09.md。','',
         f'## 全量路由（共 {len(rows)} 条，按 13 个 Controller 中文模块分包）','',
         '| 模块分包 | 方法 | 路径 | 接口说明 | 请求参数 / 主体 | data 类型 | 访问控制 | 实现类 |','|---|---|---|---|---|---|---|---|']
    ordered_rows = sorted(rows, key=lambda r: (controller_folder(r['controller'])[0], r['path'], r['method']))
    for r in ordered_rows:
        def spec(i):
            suffix='' if i['required'] else '?'
            return f"{i['name']}{suffix}:{i['type']}" if i['in']!='body' else f"body:{i['type']}"
        folder, _ = controller_folder(r['controller'])
        summary, _ = route_doc(r['method'], r['path'], r['access'], r['csrf'])
        args='、'.join(spec(i) for i in r['inputs']) or '—'
        out.append(f"| {folder} | `{r['method']}` | `{r['path']}` | {summary} | {args} | `{r['responseType']}` | {r['access']} | `{r['controller']}` |")
    out += ['', '## DTO 字段索引','',
            '以下字段由 API DTO 自动提取，中文释义同步写入 `openapi.json` 供 Apifox 直接导入；权限与状态语义见 `behavior-v1.1.md`。','']
    for name, schema in sorted(schemas.items()):
        out.append(f"### `{name}`")
        out.append('')
        out.append('、'.join(f'`{k}`' for k in schema['properties']))
        out.append('')
    out += ['## 执行与持续一致性验证','',
            '```bash', 'python scripts/generate-api-contract.py --check', 'python scripts/verify-api-contract.py', 'python scripts/verify-api-schemas.py', '```', '',
            'Apifox 导入方法（含 13 个中文分包与 CSRF 前置脚本）见 [Apifox 导入指南](apifox-import.md)。',
            '前端当前请求层是 `frontend/src/services/api.js`；完整真实浏览器与后端联调命令见 `frontend/tests/live_ui.py` 和 `scripts/smoke-full.py`。','']
    return '\n'.join(out)


def output_files():
    all_routes=routes();schema=dto_schemas()
    assert len(all_routes)>=80,f'路由数量异常：{len(all_routes)}'
    return {'docs/api/route-manifest.json':json.dumps({'version':'1.1.0','routes':all_routes},ensure_ascii=False,indent=2)+'\n',
            'docs/api/openapi.json':json.dumps(openapi(all_routes,schema),ensure_ascii=False,indent=2)+'\n',
            'docs/api/http-api.md':md(all_routes,schema),
            'docs/api/error-codes.md':error_codes_md()}


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--check',action='store_true');args=parser.parse_args()
    outputs=output_files()
    for name,content in outputs.items():
        file=ROOT/name
        if args.check:
            if not file.exists() or file.read_text(encoding='utf-8')!=content:
                print('契约漂移：'+name,file=sys.stderr);raise SystemExit(1)
        else:
            file.parent.mkdir(parents=True,exist_ok=True);file.write_text(content,encoding='utf-8')
    print('契约 '+('校验' if args.check else '生成')+'通过：'+str(len(routes()))+' 条路由')


if __name__=='__main__':main()
