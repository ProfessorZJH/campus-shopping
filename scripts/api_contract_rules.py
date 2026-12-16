"""人工核对的领域输入约束，供生成器合并到源码提取的 DTO 类型中。

这里不执行校验；运行规则仍在 Domain/Case。DTO 改字段或新增请求必须同步本表。
长度描述规范化后的业务输入；Java 长度以 UTF-16 单元计，密码额外限制 UTF-8 字节。
"""
from copy import deepcopy


def text(maximum, **extra):
    return {'minLength': 1, 'maxLength': maximum, 'pattern': r'\S', **extra}


def optional_text(maximum, **extra):
    return {'type': ['string', 'null'], 'maxLength': maximum, **extra}


def rule(required, properties, source):
    return {'required': required.split(), 'properties': properties, 'x-constraint-source': source}


USERNAME = text(32, minLength=4, pattern='^[a-z][a-z0-9_]{3,31}$',
                description='服务器先 trim 并转小写，再检查格式。')
PASSWORD = {'minLength': 8, 'maxLength': 64, 'writeOnly': True,
            'description': '不可 trim；UTF-8 编码最长 72 字节。', 'x-maxUtf8Bytes': 72}
PRICE = {'minimum': 1, 'maximum': 100_000_000, 'description': '金额单位为整数分。'}
VERSION = {'minimum': 0}
# 图片引用：旧 LOCAL 路径保持宽松白名单；QINIU 必须是小写 UUID 的独立 /media/qiniu 命名空间，
# 与 ProductImageRef.of 一致，不因生成器放宽导致可提交云端伪造路径。
IMAGE_URL = r'^/media/(?:[a-f0-9-]+|qiniu/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.png$'
# 可选 imageUrl 按已接受的编辑兼容规则允许全空白清空；非空时仍须完整匹配稳定引用，不 trim 合法地址。
OPTIONAL_IMAGE_URL = r'^\s*$|' + IMAGE_URL
REASON = text(500)
IDENTITY = 'domain/identity/service/impl/UserAccountServiceImpl.java'
CATALOG = 'domain/catalog/model/aggregate/ProductAggregate.java'
MERCHANT = 'domain/merchant/model/aggregate/MerchantApplicationAggregate.java'
ACCESS = 'domain/identity/service/impl/AccessServiceImpl.java'
TRADING = 'cases/trading/impl/CheckoutCaseImpl.java'
KNOWLEDGE = 'cases/shoppingai/impl/KnowledgeCaseImpl.java'
AI_PROVIDER = 'cases/aiprovider/impl/AdminAiProviderCaseImpl.java'

REQUEST_RULES = {
    'RegisterRequestDTO': rule('username password displayName', {
        'username': USERNAME, 'password': PASSWORD, 'displayName': text(50)}, IDENTITY),
    'LoginRequestDTO': rule('username password', {'username': USERNAME, 'password': PASSWORD}, IDENTITY),
    'SubmitMerchantApplicationRequestDTO': rule('merchantName category contactName contactPhone storeName location', {
        'merchantName': text(100), 'category': text(50), 'contactName': text(50),
        'contactPhone': text(30), 'storeName': text(100), 'location': text(200)}, MERCHANT),
    'MerchantProfileRequestDTO': rule('name storeName location', {
        'name': text(100), 'storeName': text(100), 'location': text(200),
        'description': optional_text(2000), 'businessHours': optional_text(200),
        'imageUrl': optional_text(255, pattern=OPTIONAL_IMAGE_URL)},
        'domain/merchant/service/impl/MerchantServiceImpl.java'),
    'CategoryRequestDTO': rule('code name active', {
        'code': text(32, pattern='^[a-z0-9_-]+$'), 'name': text(50), 'active': {}},
        'domain/catalog/service/impl/CatalogServiceImpl.java'),
    'ProductRequestDTO': rule('title categoryCode', {
        'title': text(100), 'description': optional_text(5000), 'categoryCode': text(32),
        'imageUrl': optional_text(255, pattern=OPTIONAL_IMAGE_URL),
        'imageUrls': {'type': ['array', 'null'], 'maxItems': 8, 'uniqueItems': True, 'items': {'type': 'string', 'pattern': IMAGE_URL}},
        'skus': {'minItems': 1, 'maxItems': 20}, 'expectedVersion': VERSION}, CATALOG),
    'SkuRequestDTO': rule('specKey priceCent', {'specKey': text(100), 'priceCent': PRICE}, CATALOG),
    'SkuStatusRequestDTO': rule('active expectedVersion', {'active': {}, 'expectedVersion': VERSION}, CATALOG),
    'PriceRequestDTO': rule('priceCent expectedVersion', {'priceCent': PRICE, 'expectedVersion': VERSION}, CATALOG),
    'PublishRequestDTO': rule('published', {'published': {}}, 'trigger/http/CatalogController.java'),
    'ReplenishRequestDTO': rule('quantity', {'quantity': {'minimum': 1, 'maximum': 1_000_000}},
        'domain/inventory/model/aggregate/StockBalanceAggregate.java'),
    'CartAddRequestDTO': rule('skuId quantity', {'skuId': text(64), 'quantity': {'minimum': 1, 'maximum': 99, 'description': '本次增加数量，服务端锁内累计，最终总量最多 99 且不超过当前可用库存。'}}, 'cases/trading/impl/CartCaseImpl.java'),
    'CartSetRequestDTO': rule('skuId quantity', {'skuId': text(64), 'quantity': {'minimum': 1, 'maximum': 99}},
        'cases/trading/impl/CartCaseImpl.java'),
    'CheckoutRequestDTO': rule('merchantId items', {'merchantId': text(36),
        'items': {'minItems': 1, 'maxItems': 20, 'description': 'SKU 不可重复，且全部属于同一商户。'},
        'buyerRemark': optional_text(200),
        'pickupSlot': optional_text(64)}, TRADING),
    'CheckoutItemDTO': rule('skuId quantity expectedPriceCent expectedVersion', {
        'skuId': text(64), 'quantity': {'minimum': 1, 'maximum': 99},
        'expectedPriceCent': {'minimum': 1}, 'expectedVersion': VERSION}, TRADING),
    'ConfirmProposalRequestDTO': rule('selectedSkuIds', {
        'selectedSkuIds': {'minItems': 1, 'maxItems': 20, 'uniqueItems': True,
                           'items': {'type': 'string'}, 'description': '只能选择当前提案内 SKU，不可重复或包含 null。'},
        'itemQuantities': {'type': ['object', 'null'], 'maxProperties': 20,
                           'additionalProperties': {'type': 'integer', 'minimum': 1, 'maximum': 99},
                           'description': '可选按 SKU 覆盖加购数量（1～99），缺省回退提案默认数量，服务端事务内实时复验可售库存。'}},
        'cases/shoppingai/impl/ShoppingAiCaseImpl.java'),
    'RefundRequestDTO': rule('reason', {'reason': REASON,
        'evidenceImageUrl': optional_text(255, pattern=OPTIONAL_IMAGE_URL)}, 'domain/trading/service/impl/AfterSaleServiceImpl.java'),
    'OrderReviewRequestDTO': rule('rating content', {
        'rating': {'minimum': 1, 'maximum': 5},
        'tags': optional_text(200),
        'content': text(500)}, 'cases/trading/impl/OrderLifecycleCaseImpl.java'),
    'ReviewRequestDTO': rule('approved', {'approved': {},
        'reason': optional_text(500, description='入驻驳回必填；退款同意/驳回均必填，详见各操作 schema。')},
        'trigger/http/MerchantApplicationController.java'),
    'StateRequestDTO': rule('active reason', {'active': {}, 'reason': REASON},
        'cases/merchant/impl/MerchantAdmissionCaseImpl.java'),
    'VerifyPickupRequestDTO': rule('token', {'token': text(200, writeOnly=True)},
        'domain/fulfillment/model/aggregate/PickupAggregate.java'),
    'InvitationRequestDTO': rule('username', {'username': USERNAME}, IDENTITY),
    'RoleAssignmentRequestDTO': rule('roleCode', {'roleCode': {'pattern': r'^(CLERK|R[a-f0-9]{12})$'}}, ACCESS),
    'RoleRequestDTO': rule('name permissions', {'name': text(40),
        'permissions': {'minItems': 1, 'maxItems': 12, 'description':
            '仅允许 grantable 权限；写权限须包含对应读权限，dashboard.read 须包含 order.read。重复值按 Set 去重。'}}, ACCESS),
    'KnowledgeBaseRequestDTO': rule('name visibility', {'merchantId': optional_text(36), 'name': text(100),
        'visibility': {'enum': ['PUBLIC', 'MERCHANT_INTERNAL', 'PLATFORM_INTERNAL'],
                       'description': '平台库仅 PUBLIC/PLATFORM_INTERNAL；商户库仅 PUBLIC/MERCHANT_INTERNAL。'}},
        'domain/shoppingai/service/impl/KnowledgeServiceImpl.java'),
    'DocumentUploadRequestDTO': rule('title filename base64', {'rootId': optional_text(36), 'title': text(120),
        'filename': text(120), 'contentType': optional_text(100),
        'base64': text(2_800_000, writeOnly=True, description='标准 Base64，解码后 1–2,000,000 字节；文本/Markdown/文本 PDF。')}, KNOWLEDGE),
    'FileUploadRequestDTO': rule('base64', {'filename': {'description': '图片接口忽略此元数据，实际检查内容并重编码。'},
        'contentType': {'description': '图片接口以实际内容判定格式。'},
        'base64': text(2_800_000, writeOnly=True, description='标准 Base64，解码后 1–2,000,000 字节；图片重编码为 PNG。')},
        'trigger/http/RequestInputs.java'),
    'ChatRequestDTO': rule('question', {'conversationId': optional_text(36), 'question': text(2000,
        description='API 最长 2000；当前导购 UI 主动限制为 500。'),
        'uiState': {'anyOf': [{'$ref': '#/components/schemas/UiStateDTO'}, {'type': 'null'}],
                    'description': '可选画布当前交互态上下文（selectedSkuIds / itemQuantities / activeCanvasTab），缺省或 null 时忽略。'}},
        'cases/shoppingai/impl/ShoppingAiCaseImpl.java'),
    'KnowledgeDebugRequestDTO': rule('question', {'question': text(1000), 'answerPreview': {'type': ['boolean', 'null']}},
        'cases/shoppingai/impl/ShoppingAiCaseImpl.java'),
    'ImageSearchRequestDTO': rule('base64', {
        'filename': optional_text(200),
        'contentType': optional_text(64),
        'base64': text(2_800_000, writeOnly=True, description='标准 Base64，解码后 1–2,000,000 字节；服务端校验 JPG/PNG/WebP/GIF 魔数。'),
        'hint': optional_text(200),
        'merchantId': optional_text(64),
        'limit': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 12}},
        'cases/shoppingai/impl/ShoppingAiCaseImpl.java'),
    'RenameConversationRequestDTO': rule('title', {
        'title': text(60, description='新的会话标题（1～60 字符，禁止控制字符，首尾空白自动清理）。')},
        'domain/shoppingai/service/impl/ConversationServiceImpl.java'),
    'CreateAiProviderRequestDTO': rule('name baseUrl', {
        'name': text(80),
        'presetCode': optional_text(32),
        'protocol': {'type': ['string', 'null'], 'enum': ['OPENAI_COMPAT', '', None]},
        'baseUrl': text(512),
        'egressProxyUrl': optional_text(512),
        'connectTimeoutMs': {'type': ['integer', 'null'], 'minimum': 500, 'maximum': 60000},
        'readTimeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 300000},
        'status': {'type': ['string', 'null'], 'enum': ['ENABLED', 'DISABLED', '', None]},
        'remark': optional_text(255),
        'extraHeaders': {'type': ['object', 'null'], 'maxProperties': 16, 'additionalProperties': {'type': 'string', 'maxLength': 256}},
        'endpointPaths': {'anyOf': [{'$ref': '#/components/schemas/AiProviderEndpointPathsDTO'}, {'type': 'null'}]},
        'compatOptions': {'anyOf': [{'$ref': '#/components/schemas/AiProviderCompatOptionsDTO'}, {'type': 'null'}]},
        'initialKeyLabel': optional_text(64),
        'initialApiKey': {'type': ['string', 'null'], 'maxLength': 512, 'writeOnly': True},
        'initialKeyWeight': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 1000}}, AI_PROVIDER),
    'UpdateAiProviderRequestDTO': rule('name baseUrl', {
        'name': text(80),
        'presetCode': optional_text(32),
        'protocol': {'type': ['string', 'null'], 'enum': ['OPENAI_COMPAT', '', None]},
        'baseUrl': text(512),
        'egressProxyUrl': optional_text(512),
        'connectTimeoutMs': {'type': ['integer', 'null'], 'minimum': 500, 'maximum': 60000},
        'readTimeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 300000},
        'status': {'type': ['string', 'null'], 'enum': ['ENABLED', 'DISABLED', '', None]},
        'remark': optional_text(255),
        'extraHeaders': {'type': ['object', 'null'], 'maxProperties': 16, 'additionalProperties': {'type': 'string', 'maxLength': 256}},
        'endpointPaths': {'anyOf': [{'$ref': '#/components/schemas/AiProviderEndpointPathsDTO'}, {'type': 'null'}]},
        'compatOptions': {'anyOf': [{'$ref': '#/components/schemas/AiProviderCompatOptionsDTO'}, {'type': 'null'}]}}, AI_PROVIDER),
    'CreateAiProviderKeyRequestDTO': rule('apiKey', {
        'label': optional_text(64),
        'apiKey': text(512, minLength=4, writeOnly=True),
        'weight': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 1000},
        'status': {'type': ['string', 'null'], 'enum': ['ACTIVE', 'DISABLED', 'EXHAUSTED', '', None]}}, AI_PROVIDER),
    'BatchCreateAiProviderKeysRequestDTO': rule('items', {
        'items': {'minItems': 1, 'maxItems': 50}}, AI_PROVIDER),
    'UpdateAiProviderKeyRequestDTO': rule('label status', {
        'label': optional_text(64),
        'apiKey': {'type': ['string', 'null'], 'maxLength': 512, 'writeOnly': True},
        'weight': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 1000},
        'status': {'type': ['string', 'null'], 'enum': ['ACTIVE', 'DISABLED', 'EXHAUSTED', '', None]}}, AI_PROVIDER),
    'ProbeAiProviderRequestDTO': rule('capability', {
        'capability': {'enum': ['CHAT_MAIN', 'CHAT_FAST', 'EMBEDDING', 'VISION', 'RERANKER']},
        'providerId': optional_text(36),
        'keyId': optional_text(36),
        'protocol': {'type': ['string', 'null'], 'enum': ['OPENAI_COMPAT', '', None]},
        'baseUrl': optional_text(512),
        'egressProxyUrl': optional_text(512),
        'apiKey': {'type': ['string', 'null'], 'maxLength': 512, 'writeOnly': True},
        'model': optional_text(128),
        'dimensions': {'type': ['integer', 'null'], 'minimum': 0, 'maximum': 4096},
        'extraHeaders': {'type': ['object', 'null'], 'maxProperties': 16, 'additionalProperties': {'type': 'string', 'maxLength': 256}},
        'endpointPaths': {'anyOf': [{'$ref': '#/components/schemas/AiProviderEndpointPathsDTO'}, {'type': 'null'}]},
        'compatOptions': {'anyOf': [{'$ref': '#/components/schemas/AiProviderCompatOptionsDTO'}, {'type': 'null'}]},
        'timeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 30000}}, AI_PROVIDER),
    'DiscoverAiModelsRequestDTO': rule('providerId', {
        'providerId': optional_text(36),
        'keyId': optional_text(36),
        'protocol': {'type': ['string', 'null'], 'enum': ['OPENAI_COMPAT', '', None]},
        'baseUrl': optional_text(512),
        'egressProxyUrl': optional_text(512),
        'apiKey': {'type': ['string', 'null'], 'maxLength': 512, 'writeOnly': True},
        'extraHeaders': {'type': ['object', 'null'], 'maxProperties': 16, 'additionalProperties': {'type': 'string', 'maxLength': 256}},
        'endpointPaths': {'anyOf': [{'$ref': '#/components/schemas/AiProviderEndpointPathsDTO'}, {'type': 'null'}]},
        'timeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 30000},
        'persist': {'type': ['boolean', 'null']}}, AI_PROVIDER),
    'AiProviderModelUpsertRequestDTO': rule('modelId', {
        'modelId': text(128),
        'displayName': optional_text(128),
        'capabilities': {'type': ['array', 'null'], 'maxItems': 6, 'items': {'type': 'string', 'enum': ['CHAT_MAIN', 'CHAT_FAST', 'REASONING', 'VISION', 'EMBEDDING', 'RERANKER']}},
        'suggestedDimensions': {'type': ['integer', 'null'], 'minimum': 0, 'maximum': 4096},
        'contextLength': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 10_000_000},
        'source': {'type': ['string', 'null'], 'enum': ['DISCOVERED', 'MANUAL', '', None]},
        'manualOverride': {'type': ['boolean', 'null']},
        'enabled': {'type': ['boolean', 'null']}}, AI_PROVIDER),
    'SaveAiProviderModelsRequestDTO': rule('models', {
        'models': {'maxItems': 500}}, AI_PROVIDER),
    'AiRoutingPlaygroundRequestDTO': rule('prompt', {
        'prompt': optional_text(4000),
        'secondText': optional_text(4000),
        'documents': {'type': ['array', 'null'], 'maxItems': 20, 'items': {'type': 'string', 'maxLength': 2000}},
        'imageBase64': {'type': ['string', 'null'], 'maxLength': 2_800_000, 'writeOnly': True},
        'simulatePrimaryFailure': {'type': ['boolean', 'null']},
        'maxTokens': {'type': ['integer', 'null'], 'minimum': 16, 'maximum': 2048},
        'timeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 60000}}, AI_PROVIDER),
    'AiRouteTargetRequestDTO': rule('providerId upstreamModel', {
        'targetId': optional_text(36),
        'providerId': text(36),
        'upstreamModel': text(128),
        'priority': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 1000},
        'weight': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 1000},
        'dimensions': {'type': ['integer', 'null'], 'minimum': 0, 'maximum': 4096},
        'enabled': {'type': ['boolean', 'null']}}, AI_PROVIDER),
    'UpdateAiRoutingPolicyRequestDTO': rule('strategy targets', {
        'strategy': {'enum': ['PRIORITY_FAILOVER', 'WEIGHTED_ROUND_ROBIN', 'LOWEST_LATENCY', 'DRAIN_QUOTA']},
        'maxAttempts': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 10},
        'firstTokenTimeoutMs': {'type': ['integer', 'null'], 'minimum': 1000, 'maximum': 120000},
        'fallbackToEnv': {'type': ['boolean', 'null']},
        'cbFailureThreshold': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 20},
        'cbCooldownSeconds': {'type': ['integer', 'null'], 'minimum': 5, 'maximum': 3600},
        'targets': {'maxItems': 20}}, AI_PROVIDER),
    'ResetAiHealthRequestDTO': rule('providerId', {
        'providerId': optional_text(36),
        'keyId': optional_text(36)}, AI_PROVIDER),
}


def merge_request_rules(schemas, root):
    expected = {name for name in schemas if name.endswith('RequestDTO')} | {'CheckoutItemDTO'}
    assert expected == set(REQUEST_RULES), '请求 DTO 约束表缺项或遗留：'+str(expected ^ set(REQUEST_RULES))
    for name, original in REQUEST_RULES.items():
        values = deepcopy(original)
        source = values['x-constraint-source']
        module = 'campus-shopping-'+{'cases': 'case'}.get(source.split('/')[0], source.split('/')[0])
        path = module+'/src/main/java/cn/bugstack/ai/'+source
        assert (root/path).is_file(), path
        values['x-constraint-source'] = path
        schema = schemas[name]
        assert set(values['required']) <= set(schema['properties']), name
        assert set(values['properties']) == set(schema['properties']), name+' 约束字段与 DTO 不一致'
        for field, constraints in values.pop('properties').items():
            if 'anyOf' in constraints and '$ref' in schema['properties'][field]:
                schema['properties'][field] = constraints
            else:
                schema['properties'][field].update(constraints)
        schema.update(values)
        schema['additionalProperties'] = True
        schema['description'] += '；业务约束经专项核对，未知属性忽略，身份/角色不从附加字段读取。'
    permissions = (root/'campus-shopping-domain/src/main/java/cn/bugstack/ai/domain/identity/model/valobj/MerchantPermissionEnumVO.java').read_text('utf-8')
    import re
    grantable = sorted(re.findall(r'\b[A-Z_]+\("([a-z.]+)",\s*"[^"]+",\s*true,', permissions))
    assert len(grantable) == 12
    schemas['RoleRequestDTO']['properties']['permissions']['items'] = {'type': 'string', 'enum': grantable}


def request_schema(row, dto, schema):
    if dto == 'ProductRequestDTO':
        additional = ['skus'] if row['method'] == 'POST' else ['expectedVersion']
        return {'allOf': [schema, {'required': additional}]}
    if dto == 'ReviewRequestDTO':
        reason = {'required': ['reason'], 'properties': {'reason': {'type': 'string', **REASON}}}
        if row['path'].endswith('/refund-decision'):
            return {'allOf': [schema, reason]}
        return {'allOf': [schema, {'if': {'properties': {'approved': {'const': False}}, 'required': ['approved']},
                                  'then': reason}]}
    if dto == 'KnowledgeBaseRequestDTO':
        return {'allOf': [schema, {
            'if': {'required': ['merchantId'], 'properties': {'merchantId': {'type': 'string', 'pattern': r'\S'}}},
            'then': {'properties': {'visibility': {'enum': ['PUBLIC', 'MERCHANT_INTERNAL']}}},
            'else': {'properties': {'visibility': {'enum': ['PUBLIC', 'PLATFORM_INTERNAL']}}},
        }]}
    return schema
