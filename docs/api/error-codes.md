# R1 业务与协议错误码

> 由 `python scripts/generate-api-contract.py` 从 `ResponseCode.java` 生成，CI 检查漂移。

| 枚举名 | 业务码 | HTTP 状态 | 安全提示 |
|---|---|---|---|
| `SUCCESS` | `0000` | `200` | 成功 |
| `UN_ERROR` | `0001` | `500` | 系统暂不可用 |
| `ILLEGAL_PARAMETER` | `0002` | `400` | 非法参数 |
| `SERVICE_UNAVAILABLE` | `0003` | `503` | 服务暂不可用，请稍后重试 |
| `AUTH_USERNAME_EXISTS` | `A0001` | `409` | 用户名已被注册 |
| `AUTH_BAD_CREDENTIALS` | `A0002` | `401` | 用户名或密码错误 |
| `AUTH_ACCOUNT_DISABLED` | `A0003` | `403` | 账号已停用 |
| `AUTH_UNAUTHENTICATED` | `A0004` | `401` | 请先登录 |
| `AUTH_CSRF_INVALID` | `A0005` | `403` | 安全令牌无效，请刷新后重试 |
| `AUTH_FORBIDDEN` | `A0006` | `403` | 无权执行此操作 |
| `AUTH_RATE_LIMITED` | `A0007` | `429` | 请求过于频繁，请稍后再试 |
| `NOT_FOUND` | `G0001` | `404` | 资源不存在或不可访问 |
| `STATE_CONFLICT` | `G0002` | `409` | 状态已经变化，请刷新后重试 |
| `REQUEST_CONFLICT` | `G0003` | `409` | 同一请求键不能用于不同内容 |
| `REQUEST_TOO_LARGE` | `G0004` | `413` | 请求体超过允许大小 |
| `METHOD_NOT_ALLOWED` | `G0005` | `405` | 请求方法不支持 |
| `MEDIA_TYPE_UNSUPPORTED` | `G0006` | `415` | 请求内容类型不支持 |
| `MEDIA_TYPE_NOT_ACCEPTABLE` | `G0007` | `406` | 响应内容类型不支持 |
| `MERCHANT_REQUEST_CONFLICT` | `M0001` | `409` | 幂等键已用于另一份申请 |
| `MERCHANT_ALREADY_REVIEWED` | `M0002` | `409` | 申请已经审核，不能重复处理 |
| `MERCHANT_SELF_REVIEW_FORBIDDEN` | `M0003` | `403` | 申请人不能审核自己的入驻申请 |
| `MERCHANT_SUSPENDED` | `M0004` | `422` | 商户当前暂停经营 |
| `MERCHANT_PROFILE_INCOMPLETE` | `M0005` | `422` | 申请资料不完整，不能开通门店 |
| `MERCHANT_ROLE_NAME_EXISTS` | `M0006` | `409` | 本商户已存在同名角色 |
| `PRODUCT_UNAVAILABLE` | `C0001` | `422` | 商品已下架或规格不可售 |
| `PRICE_CHANGED` | `C0002` | `409` | 商品价格或版本已变化，请重新确认 |
| `SKU_DUPLICATE` | `C0003` | `409` | 商品规格重复 |
| `STOCK_NOT_ENOUGH` | `I0001` | `422` | 可售库存不足 |
| `STOCK_STATE_INVALID` | `I0002` | `409` | 库存预占状态冲突 |
| `ORDER_STATE_INVALID` | `T0001` | `409` | 订单当前状态不允许此操作 |
| `ORDER_EXPIRED` | `T0002` | `409` | 订单已超过付款期限 |
| `ORDER_MIXED_MERCHANT` | `T0003` | `422` | 一次只能结算一个商户 |
| `REFUND_STATE_INVALID` | `T0004` | `409` | 售后状态不允许此操作 |
| `CART_QUANTITY_LIMIT` | `T0005` | `422` | 同一规格最多可加入99件，请调整购物车数量 |
| `CART_LINE_LIMIT` | `T0006` | `422` | 购物车已满，请先清理部分商品 |
| `PICKUP_INVALID` | `F0001` | `422` | 自提凭证无效或过期 |
| `PICKUP_NOT_READY` | `F0002` | `409` | 商品尚未备货完成 |
| `PICKUP_STATE_INVALID` | `F0003` | `409` | 自提任务当前状态不允许此操作 |
| `AI_UNAVAILABLE` | `AI0001` | `503` | 智能服务暂不可用，普通购物不受影响 |
| `PROPOSAL_EXPIRED` | `AI0002` | `409` | 推荐建议已过期，请重新生成 |
| `KNOWLEDGE_NOT_READY` | `AI0003` | `409` | 知识索引尚未就绪 |
| `UPLOAD_INVALID` | `AI0004` | `422` | 文件格式、大小或内容不符合要求 |
| `KNOWLEDGE_SCOPE_TOO_LARGE` | `AI0005` | `422` | 可访问知识文档超过单次检索上限，请联系管理员整理知识库 |
| `AI_STREAM_BUSY` | `AI0006` | `429` | 当前导购请求较多，请稍后再试 |
| `AI_TURN_CANCELLED` | `AI0007` | `409` | 本轮导购已停止 |

Domain/Case 抛出 `AppException`，异常穿过事务代理后由唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）统一捕获并按 `ResponseCode.httpStatus` 映射为标准 HTTP 状态与 `ErrorResponse`（含 `traceId`）；禁止在事务方法内吞异常返回成功，Controller 不再捕获业务异常。

数据库唯一约束冲突在明确的仓储写操作处翻译：用户名 `A0001`（409）、同商户角色重名 `M0006`（409）；其他未翻译的 SQL 故障由全局处理器兜底返回 `500/0001`。

Security 与前置过滤器通过 `ApiErrorWriter` 统一输出 JSON 错误信封：401 `A0004`、403 `A0003`/`A0005`/`A0006`、413 `G0004`、429 `A0007`、503 `0003`（含 `Cache-Control: no-store` 与 `Retry-After`）。

全量错误码均严格映射至标准 HTTP 状态（400/401/403/404/405/406/409/413/415/422/429/500/503）；HTTP 200/201 仅用于 `code=0000` 成功响应，204 删除成功不返回响应体。
请求体上限 3,000,000 字节（含分块上传，普通 JSON 路由 256 KiB）；文件解码后上限 2,000,000 字节。错误响应仅输出白名单 `details`（`fields`/`retryAfterSeconds`/`allowMethods`）与 `traceId`，绝不回显正文、SQL 或异常堆栈。
