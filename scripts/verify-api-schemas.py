#!/usr/bin/env python3
"""用 JSON Schema 2020-12 验证生成契约及有效/无效业务样例；不替代运行时领域校验。"""
import argparse
import json
from pathlib import Path

from jsonschema import Draft202012Validator, RefResolver

ROOT = Path(__file__).resolve().parents[1]
SPEC = json.loads((ROOT/'docs/api/openapi.json').read_text('utf-8'))


def at(*parts):
    pointer = '/'+'/'.join(str(p).replace('~', '~0').replace('/', '~1') for p in parts)
    return Draft202012Validator({'$ref': '#'+pointer}, resolver=RefResolver.from_schema(SPEC))


def body(path, method='post'):
    return at('paths', path, method, 'requestBody', 'content', 'application/json', 'schema')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=ROOT/'var/verify/api-schemas.json')
    args = parser.parse_args()
    checks = []
    for name, schema in SPEC['components']['schemas'].items():
        Draft202012Validator.check_schema(schema)
    checks.append('every generated component is a valid JSON Schema 2020-12')

    def check(validator, value, expected, label):
        assert validator.is_valid(value) == expected, label
        checks.append(label)

    register = at('components', 'schemas', 'RegisterRequestDTO')
    account = {'username': 'student001', 'password': 'test-only-password', 'displayName': '测'*50}
    check(register, account, True, '50-unit display name is accepted')
    check(register, {**account, 'displayName': '测'*51}, False, '51-unit display name is rejected')
    check(register, {**account, 'username': 's'*33}, False, '33-character username is rejected')
    check(register, {**account, 'role': 'PLATFORM_ADMIN'}, True, 'unknown fields remain compatible and confer no authority')
    category = at('components', 'schemas', 'CategoryRequestDTO')
    check(category, {'code': 'c'*32, 'name': '类'*50, 'active': True}, True, 'category upper boundaries are accepted')
    check(category, {'code': 'c'*33, 'name': '类别', 'active': True}, False, 'oversize category code is rejected')
    product = {'title': '考试笔', 'categoryCode': 'stationery'}
    create = body('/api/v1/merchants/{merchantId}/products')
    edit = body('/api/v1/merchants/{merchantId}/products/{productId}', 'put')
    check(create, product, False, 'create requires at least one SKU')
    check(create, {**product, 'skus': [{'specKey': '黑色', 'priceCent': 500}]}, True, 'product create with integer price is accepted')
    check(create, {**product, 'skus': [{'specKey': '黑色', 'priceCent': 500.5}]}, False, 'fractional price is rejected')
    check(edit, product, False, 'edit requires expectedVersion')
    check(edit, {**product, 'expectedVersion': 0, 'imageUrl': None}, True, 'edit permits explicit missing image')
    sku = [{'specKey': '黑色', 'priceCent': 500}]
    local_image = '/media/11111111-1111-1111-1111-111111111111.png'
    qiniu_image = '/media/qiniu/11111111-1111-1111-1111-111111111111.png'
    check(create, {**product, 'skus': sku, 'imageUrl': local_image}, True,
          'legacy LOCAL image reference is accepted')
    check(create, {**product, 'skus': sku, 'imageUrl': '/media/a.png'}, True,
          'short legacy LOCAL reference remains accepted')
    check(create, {**product, 'skus': sku, 'imageUrl': '   '}, True,
          'edit-compatible blank imageUrl clears the image')
    check(create, {**product, 'skus': sku, 'imageUrl': ' /media/a.png'}, False,
          'blank-padded image URL is not silently trimmed')
    check(create, {**product, 'skus': sku, 'imageUrls': [local_image, qiniu_image]}, True,
          'QINIU stable reference is accepted alongside legacy LOCAL')
    check(create, {**product, 'skus': sku, 'imageUrls': ['   ']}, False,
          'array items cannot be blank')
    check(create, {**product, 'skus': sku, 'imageUrl': '/media/qiniu/1111111A-1111-1111-1111-111111111111.png'}, False,
          'uppercase QINIU UUID is rejected')
    check(create, {**product, 'skus': sku, 'imageUrls': ['/media/qiniu/1111.png']}, False,
          'non UUID QINIU reference is rejected')
    check(create, {**product, 'skus': sku, 'imageUrls': [qiniu_image + '?token=1']}, False,
          'QINIU reference with query is rejected')
    check(create, {**product, 'skus': sku, 'imageUrls': ['/media/qiniu/%2e%2e/11111111-1111-1111-1111-111111111111.png']}, False,
          'percent-encoded QINIU path is rejected')
    check(create, {**product, 'skus': sku, 'imageUrl': 'https://cdn.example.com/media/qiniu/11111111-1111-1111-1111-111111111111.png'}, False,
          'absolute external image URL is rejected')
    admission = body('/api/v1/admin/merchant-applications/{applicationId}/review')
    refund = body('/api/v1/admin/orders/{orderId}/refund-decision')
    check(admission, {'approved': True}, True, 'admission approval has no mandatory reason')
    check(admission, {'approved': False}, False, 'admission rejection requires reason')
    check(refund, {'approved': True}, False, 'refund approval requires reason')
    check(refund, {'approved': False, 'reason': '核对后驳回'}, True, 'refund rejection with reason is accepted')
    knowledge = body('/api/v1/knowledge/bases')
    check(knowledge, {'name': '公开库', 'visibility': 'PUBLIC'}, True, 'platform public knowledge is accepted')
    check(knowledge, {'name': '错误范围', 'visibility': 'MERCHANT_INTERNAL'}, False, 'platform base cannot use merchant visibility')
    check(knowledge, {'merchantId': 'm', 'name': '错误范围', 'visibility': 'PLATFORM_INTERNAL'}, False,
          'merchant base cannot use platform visibility')
    order = at('paths', '/api/v1/orders/{orderId}', 'get', 'responses', '200', 'content', 'application/json', 'schema')
    for payload in ({'code':'0000','info':'成功'}, {'code':'0000','info':'成功','data':None},
                    {'code':'0000','info':'成功','data':{}}, {'code':'0000','info':'成功','data':{'orderId':'o','items':None}}):
        check(order, payload, False, 'incomplete success response is rejected: '+str(payload))
    valid_order = {'orderId':'o','buyerId':'b','merchantId':'m','merchantName':'店铺','storeId':'s',
                   'pickupStoreName':'校园店','pickupLocation':'图书馆一层','status':'PAID','totalCent':100,
                   'buyerRemark':'少冰','pickupSlot':'IMMEDIATE','paymentChannel':'WECHAT_PAY',
                   'paymentTradeNo':'WX202611260001','reviewed':False,
                   'deadline':'2026-10-29T00:00:00Z','createdAt':'2026-10-29T00:00:00Z',
                   'items':[{'skuId':'sku','title':'笔','specKey':'黑色','imageUrl':'','unitPriceCent':100,'quantity':1}],
                   'events':[],'pickup':None,'afterSale':None}
    check(order, {'code':'0000','info':'成功','data':valid_order}, True, 'complete order with optional pickup/refund is accepted')
    for field in SPEC['components']['schemas']['OrderResponseDTO']['required']:
        damaged = dict(valid_order); del damaged[field]
        check(order, {'code':'0000','info':'成功','data':damaged}, False, 'missing order field is rejected: '+field)
    check(order, {'code':'0000','info':'成功','data':{**valid_order,'status':'PAYED'}}, False, 'unregistered order status is rejected')
    check(order, {'code':'0000','info':'成功','data':{**valid_order,'items':[]}}, False, 'empty order items are rejected')
    check(order, {'code': 'G0001', 'info': '资源不存在或不可访问', 'data': None, 'traceId': 'trace-1'}, False,
          'HTTP 200 rejects non-0000 business failure')
    check(order, {'code': 'G0001', 'info': '失败', 'data': {'orderId': 'forged'}, 'traceId': 'trace-1'}, False,
          'HTTP 200 rejects failure carrying a success-shaped business object')
    check(order, {'code': 'unknown', 'info': '失败', 'data': None, 'traceId': 'trace-1'}, False, 'unknown response code is rejected')
    create_order_201 = at('paths', '/api/v1/orders', 'post', 'responses', '201', 'content', 'application/json', 'schema')
    check(create_order_201, {'code': '0000', 'info': '成功', 'data': valid_order, 'traceId': 'trace-201'}, True,
          'HTTP 201 order creation accepts SuccessEnvelope with traceId')
    check(create_order_201, {'code': 'I0001', 'info': '可售库存不足', 'data': None, 'traceId': 'trace-201'}, False,
          'HTTP 201 rejects non-0000 business failure')
    assert 'content' not in SPEC['paths']['/api/v1/cart/{skuId}']['delete']['responses']['204'], 'HTTP 204 must omit content'
    checks.append('HTTP 204 cart deletion declares empty body')
    for err_status, err_code, err_info in (
        ('404', 'G0001', '资源不存在或不可访问'),
        ('409', 'G0002', '状态已经变化，请刷新后重试'),
        ('422', 'I0001', '可售库存不足'),
        ('500', '0001', '系统暂不可用'),
        ('503', '0003', '服务暂不可用，请稍后重试'),
    ):
        err_validator = at('paths', '/api/v1/orders/{orderId}', 'get', 'responses', err_status, 'content', 'application/json', 'schema')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': None, 'traceId': '4bf92f3577b34da6a3ce929d0e0e4736'}, True,
              f'HTTP {err_status} ErrorResponse accepts {err_code} with traceId')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': None, 'traceId': None}, True,
              f'HTTP {err_status} ErrorResponse accepts null traceId in unit tests')
        check(err_validator, {'code': '0000', 'info': '成功', 'data': None, 'traceId': 'trace-1'}, False,
              f'HTTP {err_status} ErrorResponse rejects success code 0000')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': {'orderId': 'forged'}, 'traceId': 'trace-1'}, False,
              f'HTTP {err_status} ErrorResponse rejects non-null data')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': None}, False,
              f'HTTP {err_status} ErrorResponse requires traceId field')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': None, 'traceId': 123}, False,
              f'HTTP {err_status} ErrorResponse rejects non-string traceId')
        check(err_validator, {'code': err_code, 'info': err_info, 'data': None, 'traceId': 'trace-1', 'details': {'sql': 'SELECT 1'}}, False,
              f'HTTP {err_status} ErrorResponse rejects non-allowlisted details key')
    err_400 = at('paths', '/api/v1/orders', 'post', 'responses', '400', 'content', 'application/json', 'schema')
    check(err_400, {'code': '0002', 'info': '非法参数', 'data': None, 'traceId': 'trace-400',
                    'details': {'fields': [{'field': 'quantity', 'reason': '必须大于 0'}]}}, True,
          'HTTP 400 ErrorResponse accepts allowlisted details.fields')
    err_429 = at('paths', '/api/v1/auth/login', 'post', 'responses', '429', 'content', 'application/json', 'schema')
    check(err_429, {'code': 'A0007', 'info': '请求过于频繁，请稍后再试', 'data': None, 'traceId': 'trace-429',
                    'details': {'retryAfterSeconds': 30}}, True,
          'HTTP 429 ErrorResponse accepts allowlisted details.retryAfterSeconds')
    image_upload = at('paths', '/api/v1/merchants/{merchantId}/images', 'post', 'responses', '200', 'content', 'application/json', 'schema')
    check(image_upload, {'code':'0000','info':'成功','data':{'url':'/media/11111111-1111-1111-1111-111111111111.png'}}, True,
          'image upload success includes its URL')
    check(image_upload, {'code':'0000','info':'成功','data':{}}, False, 'image upload success requires URL')
    check(image_upload, {'code':'0000','info':'成功','data':{'url':None}}, False, 'image upload URL cannot be null')
    status_examples = {
        'AdmissionResponseDTO': {'applicationId': 'a', 'merchantName': '店铺', 'category': '文具',
                                 'contactName': '经营者', 'contactPhone': '13800000000', 'storeName': '校园店',
                                 'location': '校内', 'rejectionReason': None, 'merchantId': None},
        'CurrentUserResponseDTO': {'userId': 'u', 'username': 'student001', 'displayName': '同学'},
        'SubmitMerchantApplicationResponseDTO': {'applicationId': 'a'},
    }
    for name, example in status_examples.items():
        validator = at('components', 'schemas', name)
        for state in SPEC['components']['schemas'][name]['properties']['status']['enum']:
            check(validator, {**example, 'status': state}, True, name+' accepts declared status '+state)
        check(validator, {**example, 'status': 'UNKNOWN'}, False, name+' rejects an unknown status')
        check(validator, {**example, 'status': None}, False, name+' rejects a null status')
        check(validator, example, False, name+' requires status')
    report = {'status': 'PASS', 'kind': 'JSON_SCHEMA_EXAMPLES_NOT_RUNTIME', 'checks': checks}
    output = args.output
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
    print('PASS', len(checks), 'schema checks')


if __name__ == '__main__':
    main()
