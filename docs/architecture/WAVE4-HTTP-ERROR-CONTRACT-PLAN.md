# Wave 4 施工蓝图：HTTP 状态码标准化与统一错误码协议

> **配套决策**：[ADR-027](decisions.md#adr-027wave-4-严守小傅哥-ddd-七模块架构不变收口-http-状态码与统一业务错误码协议2026-12-16accepted)（严格保留小傅哥 DDD 七模块架构与既有技术栈，仅整改 HTTP 状态码、统一错误码体系、`@RestControllerAdvice`、SSE 异常隔离及前后端/OpenAPI/测试同步）。  
> **审计基线**：基于 `refactor/first-principles-v4` 分支真实源码只读审计编写。

---

## 一、现状全链路只读审计结论

### 1.1 模块与架构约束基线（严守不变）
- 根 `pom.xml` 保持 7 个 Maven 模块：`campus-shopping-{types,api,domain,case,infrastructure,trigger,app}`。
- `campus-shopping-types/pom.xml` 与 `campus-shopping-api/pom.xml` **仅依赖 Lombok，零 Spring / 零 Jackson 依赖**。设计 `ResponseCode` 与 `Response<T>` 时**必须维持零外部框架依赖**（`httpStatus` 使用原始 `int`；JSON 空字段省略通过 `campus-shopping-app` 的 `ApiJsonConfig` 注册 MixIn 实现）。
- `campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/` 包含 **17 个 `*Controller.java`**（均 1:1 实现 `campus-shopping-api` 的 `I*Api` 接口，共 ~111+ 条路由）与 **4 个独立协议 `*Endpoint.java`**（`AiStreamEndpoint`、`RealtimeEventEndpoint`、`MediaAssetEndpoint`、`ObservabilityMetricsEndpoint`）。

### 1.2 现有异常处理与错误码链路 8 项核心缺陷

| # | 审计对象（源码定位） | 现状问题 | Wave 4 整改目标 |
|---|---|---|---|
| 1 | `ResponseCode.java`（42 个枚举） | 仅有 `(code, info)`，无 HTTP 状态码映射；`UN_ERROR("0001")` 混用 500 未知异常与 503 依赖故障 | 增加 `int httpStatus` 与 `isOperationalFailure()` 精准判定；新增 `SERVICE_UNAVAILABLE("0003", 503)`、`AI_STREAM_BUSY("AI0006", 429)`、`AI_TURN_CANCELLED("AI0007", 409)` |
| 2 | `AppException.java` | 仅保存 `String code` / `String info`，缺少 `ResponseCode` 强类型读取及可选安全上下文（如 `retryAfterSeconds`、`details`） | 增加 `getResponseCode()`、`getHttpStatus()` 及受控上下文/重试秒数扩展构造器，保留原构造函数兼容 |
| 3 | 17 个 `*Controller.java` | 15 个重复 `execute()` + `RoleController.exec()` + `AuthController` 3 处手工 `try/catch`，将所有 `AppException` 与未知 `Exception` 吞成 **HTTP 200**，且导致 `ObservabilityMetricsRegistry` 将业务/系统故障错误计入 `status2xxCount` | 彻底剥离重复 `try/catch` 包装，异常统一抛给 `@RestControllerAdvice`；保留 `AuthController#login`/`me` 会话清理后重抛与 `no-store` 响应头 |
| 4 | `ApiProtocolExceptionResolver.java` | 仅处理 `/api/` 下 6 类 MVC 协议错误（400/404/405/406/413/415），刻意放过 `AppException`、Bean Validation、DB 锁/唯一冲突与未知异常 | 退役 `ApiProtocolExceptionResolver`，由唯一 `@RestControllerAdvice`（`GlobalApiExceptionHandler`）统一承接协议 + 业务 + 数据 + 兜底异常 |
| 5 | 6 处重复错误写出逻辑 | `ApiErrorWriter`、`SessionSecurityConfig.writeError`、`AccountStatusFilter.reject`、`RequestBodyLimitFilter.writeErrorSafely`、`SessionDependencyFilterConfig` 硬编码 `"0001"`、`AuthController#login` 手工 `setStatus(429/503)` | 全部统一收敛至增强后的 `ApiErrorWriter`；修复 `SessionDependencyFilterConfig.java:33` 调用 `response.reset()` 擦除 `X-Request-ID`/`traceparent` 头的缺陷（改为 `resetBuffer()` + 补写头） |
| 6 | `Response<T>` 与链路追踪 | `RequestCorrelationFilter`（`Ordered.HIGHEST_PRECEDENCE`）已在全请求链写入 MDC `traceId`/`requestId` 与响应头，但 JSON 错误体缺少 `traceId` 字段 | `Response<T>` 增加 `traceId`（全站统一透出）及受控 `details`（仅错误时按白名单非空输出） |
| 7 | `AiStreamEndpoint` & `RealtimeEventEndpoint` | `AiStreamEndpoint` 建流前参数失败返回 **HTTP 200** JSON（第 271 行），流内存在未登记魔术码 `"AI_STREAM_BUSY"`/`"CANCELLED"`/`"UN_ERROR"`（与 `"0001"` 不一致）；`RealtimeEventEndpoint` 未登录抛 `AppException` 无全局接管 | 建立连接前统一按 HTTP `4xx`/`5xx` JSON 返回；建流后一律走流内结构化 `event: error`（含 `code`/`info`/`traceId`），绝不改写已提交 HTTP 状态 |
| 8 | 门禁/契约/前端联动 | `ArchitectureFitnessTest:181` 与 `verify-release.py:125` 仍禁止 `@RestControllerAdvice`；`generate-api-contract.py` 将 200 声明为 `oneOf[Success, ErrorResponse]`；`smoke-full.py` 与前端多处兼容旧 HTTP 200 错误 | 升级门禁为唯一 Advice 守卫；OpenAPI 200/201 严格仅成功、4xx/5xx 严格 `ErrorResponse`；前端 `api.js`/SSE 客户端升级 `204`/`traceId`/`Retry-After`/`403 A0003`/`409`/`422`/`event: error` 处理 |

---

## 二、标准 HTTP 状态码与全量 `ResponseCode` 映射表

### 2.1 成功状态码规范（`200` / `201` / `204`）

为在不破坏 17 个 `I*Api` 接口 `Response<T>` 返回签名及既有调用链的前提下符合 REST 语义，制定清晰边界：

| HTTP 状态 | 适用场景 | 响应体契约 | 落地方式 |
|---|---|---|---|
| **`200 OK`** | 全部查询（`GET`）、更新（`PUT`/`PATCH`）、动作/状态流转类 `POST`（登录、退出、支付、取消、备货、核销、审批、发布/撤回、提案确认/拒绝、AI 问答、加购、收藏等） | `Response<T>`：`{"code":"0000","info":"成功","data":<T>,"traceId":"..."}` | 默认（保持不变） |
| **`201 Created`** | 明确创建新主资源的 `POST` 端点（见下表 9 条） | 仍返回标准 `Response<T>` 信封（含新建资源 DTO 与 `traceId`） | 在 Controller 方法标注 `@ResponseStatus(HttpStatus.CREATED)`，**不修改** `I*Api` 返回类型；幂等重放（如 `POST /orders`、`POST /merchant-applications`）沿用同一 201 契约并在文档显式说明 |
| **`204 No Content`** | 明确无响应体需求的纯资源删除 `DELETE` 端点（见下表 4 条） | **空响应体**（遵循 RFC 9110 §15.3.5，禁止带 JSON body）；响应头仍保留 `X-Request-ID` 与 `traceparent` | 保持 `I*Api` 返回 `Response<Void>` 签名不变，Controller 标注 `@ResponseStatus(HttpStatus.NO_CONTENT)` 并返回 `null`（Spring MVC 写出空体无 JSON），同步在 `api.js` 处理 `r.status === 204` 直接返回 `null`、在 `generate-api-contract.py` 为 `204` 生成无 content 响应定义 |

- **`201 Created` 明确端点清单（9 条）**：
  1. `POST /api/v1/auth/register`
  2. `POST /api/v1/merchant-applications`
  3. `POST /api/v1/merchants/{merchantId}/products`
  4. `POST /api/v1/merchants/{merchantId}/invitations`
  5. `POST /api/v1/merchants/{merchantId}/rbac/roles`
  6. `POST /api/v1/orders`
  7. `POST /api/v1/orders/{orderId}/refunds`
  8. `POST /api/v1/knowledge/bases`
  9. `POST /api/v1/knowledge/bases/{baseId}/documents`
- **`204 No Content` 明确端点清单（4 条纯 `DELETE`）**：
  1. `DELETE /api/v1/cart/{skuId}`
  2. `DELETE /api/v1/products/{productId}/favorite`
  3. `DELETE /api/v1/merchants/{merchantId}/members/{userId}`
  4. `DELETE /api/v1/merchants/{merchantId}/rbac/roles/{code}`
- **特殊说明**：`POST /api/v1/auth/logout` 及动作型 `POST .../publish|withdraw|reject|accept|prepare|ready` 保持 `200 OK` + `Response<Void>`（`data: null`）。

### 2.2 全量 `ResponseCode` → HTTP 状态码权威映射表（共 45 项：原 42 + 新增 3）

> **职责分离原则**：HTTP 状态码表达**传输与协议层语义**（可被浏览器、网关、监控、重试策略直接消费）；`ResponseCode.code` 表达**精确业务原因**（供前端细粒度文案、交互引导与业务日志检索）。严禁在代码库任何位置再硬编码业务码字符串或散落 HTTP 状态魔术数字。

| 分组 | `ResponseCode` 枚举名 | 业务码 | HTTP 状态 | 安全提示（`info`） | 触发场景 / 附加响应头 |
|---|---|---|---|---|---|
| 成功 | `SUCCESS` | `0000` | `200`（创建 `201`/删除 `204`） | 成功 | 正常业务返回 |
| 系统/协议 | `UN_ERROR` | `0001` | **`500`** | 系统暂不可用 | 未捕获运行时异常、内部逻辑缺陷、未知 SQL 故障（`operationalFailure=true`） |
| 系统/协议 | `ILLEGAL_PARAMETER` | `0002` | **`400`** | 非法参数 | 参数校验失败、JSON 反序列化/小数截断/尾随字符、类型转换失败、非法分片头 |
| 系统/协议 | `SERVICE_UNAVAILABLE` *(新增)* | `0003` | **`503`** | 服务暂不可用，请稍后重试 | 安全 Redis 不可用、账号状态校验 DB 故障、依赖熔断失败关闭（`Cache-Control: no-store`，`operationalFailure=true`） |
| 认证/限流 | `AUTH_USERNAME_EXISTS` | `A0001` | **`409`** | 用户名已被注册 | 注册用户名唯一约束冲突 |
| 认证/限流 | `AUTH_BAD_CREDENTIALS` | `A0002` | **`401`** | 用户名或密码错误 | 登录凭据错误 |
| 认证/限流 | `AUTH_ACCOUNT_DISABLED` | `A0003` | **`403`** | 账号已停用 | 登录/请求时账号已禁用（触发登出清理） |
| 认证/限流 | `AUTH_UNAUTHENTICATED` | `A0004` | **`401`** | 请先登录 | 未登录或会话已失效 |
| 认证/限流 | `AUTH_CSRF_INVALID` | `A0005` | **`403`** | 安全令牌无效，请刷新后重试 | CSRF Token 缺失或过期 |
| 认证/限流 | `AUTH_FORBIDDEN` | `A0006` | **`403`** | 无权执行此操作 | RBAC / 商户范围 / 平台管理员 / 资源归属越权 |
| 认证/限流 | `AUTH_RATE_LIMITED` | `A0007` | **`429`** | 请求过于频繁，请稍后再试 | 登录/注册/防爬/AI/核销配额超限（必附 `Retry-After`、`Cache-Control: no-store`） |
| 通用协议 | `NOT_FOUND` | `G0001` | **`404`** | 资源不存在或不可访问 | 路由不存在（`NoResourceFoundException`）或实体不存在 |
| 通用协议 | `STATE_CONFLICT` | `G0002` | **`409`** | 状态已经变化，请刷新后重试 | 乐观锁版本冲突、并发状态变更、会话轮次租约冲突 |
| 通用协议 | `REQUEST_CONFLICT` | `G0003` | **`409`** | 同一请求键不能用于不同内容 | `Idempotency-Key` 载荷摘要冲突、已确认提案重复提交不同选项 |
| 通用协议 | `REQUEST_TOO_LARGE` | `G0004` | **`413`** | 请求体超过允许大小 | 请求体超限（普通 JSON 256 KiB / 上传路由 3 MB） |
| 通用协议 | `METHOD_NOT_ALLOWED` | `G0005` | **`405`** | 请求方法不支持 | HTTP Method 不匹配（必附 `Allow` 头） |
| 通用协议 | `MEDIA_TYPE_UNSUPPORTED` | `G0006` | **`415`** | 请求内容类型不支持 | 非 `application/json` 等不支持的 `Content-Type` |
| 通用协议 | `MEDIA_TYPE_NOT_ACCEPTABLE` | `G0007` | **`406`** | 响应内容类型不支持 | 不支持的 `Accept` 头 |
| 商户域 | `MERCHANT_REQUEST_CONFLICT` | `M0001` | **`409`** | 幂等键已用于另一份申请 | 入驻申请幂等键复用不同内容 |
| 商户域 | `MERCHANT_ALREADY_REVIEWED` | `M0002` | **`409`** | 申请已经审核，不能重复处理 | 重复审核已终态入驻申请 |
| 商户域 | `MERCHANT_SELF_REVIEW_FORBIDDEN` | `M0003` | **`403`** | 申请人不能审核自己的入驻申请 | 职责分离（SoD）权限约束 |
| 商户域 | `MERCHANT_SUSPENDED` | `M0004` | **`422`** | 商户当前暂停经营 | 商户停业状态阻断上架/下单等业务前置条件 |
| 商户域 | `MERCHANT_PROFILE_INCOMPLETE` | `M0005` | **`422`** | 申请资料不完整，不能开通门店 | 审核通过前门店资料缺失 |
| 商户域 | `MERCHANT_ROLE_NAME_EXISTS` | `M0006` | **`409`** | 本商户已存在同名角色 | `uk_merchant_role_name` 唯一索引冲突 |
| 商品域 | `PRODUCT_UNAVAILABLE` | `C0001` | **`422`** | 商品已下架或规格不可售 | 下架商品/停用 SKU 不可售，或尝试停用已上架商品最后一个启用 SKU |
| 商品域 | `PRICE_CHANGED` | `C0002` | **`409`** | 商品价格或版本已变化，请重新确认 | 结算/加购/提案确认时报价版本过期 |
| 商品域 | `SKU_DUPLICATE` | `C0003` | **`409`** | 商品规格重复 | 同一商品下 `specKey` 重复 |
| 库存域 | `STOCK_NOT_ENOUGH` | `I0001` | **`422`** | 可售库存不足 | 加购或下单数量超过可用库存（业务语义约束不满足） |
| 库存域 | `STOCK_STATE_INVALID` | `I0002` | **`409`** | 库存预占状态冲突 | 预占/释放/扣减状态机冲突 |
| 交易域 | `ORDER_STATE_INVALID` | `T0001` | **`409`** | 订单当前状态不允许此操作 | 支付/取消/评价/履约与当前订单状态冲突 |
| 交易域 | `ORDER_EXPIRED` | `T0002` | **`409`** | 订单已超过付款期限 | 超过 15 分钟支付截止时间 |
| 交易域 | `ORDER_MIXED_MERCHANT` | `T0003` | **`422`** | 一次只能结算一个商户 | 跨商户混合结算违反业务规则 |
| 交易域 | `REFUND_STATE_INVALID` | `T0004` | **`409`** | 售后状态不允许此操作 | 售后申请/申诉/审批与当前状态机冲突 |
| 交易域 | `CART_QUANTITY_LIMIT` | `T0005` | **`422`** | 同一规格最多可加入99件，请调整购物车数量 | 购物车单 SKU 数量超上限 |
| 交易域 | `CART_LINE_LIMIT` | `T0006` | **`422`** | 购物车已满，请先清理部分商品 | 购物车行数超上限 |
| 履约域 | `PICKUP_INVALID` | `F0001` | **`422`** | 自提凭证无效或过期 | 核销码/PIN/二维码无效或超时 |
| 履约域 | `PICKUP_NOT_READY` | `F0002` | **`409`** | 商品尚未备货完成 | 备货未就绪即请求核销 |
| 履约域 | `PICKUP_STATE_INVALID` | `F0003` | **`409`** | 自提任务当前状态不允许此操作 | 备货/就绪/核销状态流转冲突 |
| AI 导购域 | `AI_UNAVAILABLE` | `AI0001` | **`503`** | 智能服务暂不可用，普通购物不受影响 | 下游 Python AI 服务超时/异常/熔断（`operationalFailure=true`） |
| AI 导购域 | `PROPOSAL_EXPIRED` | `AI0002` | **`409`** | 推荐建议已过期，请重新生成 | 提案 TTL 过期不可确认 |
| AI 导购域 | `KNOWLEDGE_NOT_READY` | `AI0003` | **`409`** | 知识索引尚未就绪 | 未索引完成即发布或检索引用未就绪 |
| AI 导购域 | `UPLOAD_INVALID` | `AI0004` | **`422`** | 文件格式、大小或内容不符合要求 | Base64 解码失败、非法文件头、超 2MB、像素超限或提取服务 400/413/415/422 |
| AI 导购域 | `KNOWLEDGE_SCOPE_TOO_LARGE` | `AI0005` | **`422`** | 可访问知识文档超过单次检索上限，请联系管理员整理知识库 | 授权文档数超 1000 份单次上限 |
| AI 导购域 | `AI_STREAM_BUSY` *(新增)* | `AI0006` | **`429`** | 当前导购请求较多，请稍后再试 | AI 流式线程池满或单用户并发流超上限（替代原硬编码 `"AI_STREAM_BUSY"`，必附 `Retry-After`） |
| AI 导购域 | `AI_TURN_CANCELLED` *(新增)* | `AI0007` | **`409`** | 本轮导购已停止 | 同步 `/ai/chat` 捕获 `AiTurnCancelledException` 返回 409；SSE 流内用于 `event: cancelled` 终态码 |

> **HTTP 409 vs 422 划界原则（供后续新增业务码遵循）**：
> - **`409 Conflict`**：资源唯一键冲突、乐观锁版本陈旧、状态机已转换/过期、幂等键冲突（“当前服务端资源状态与请求预期冲突，刷新/重查状态后可解”）；
> - **`422 Unprocessable Content`**：请求语法与 JSON 类型合法（因此不是 `400`），但违反领域业务规则、额度/库存上限、业务前提条件或文件内容语义校验（“需修改业务输入或等待前置业务条件满足”）。

---

## 三、统一错误响应结构与安全脱敏规范

### 3.1 `Response<T>` 结构演进（零新增依赖）

在 `campus-shopping-api/.../response/Response.java` 保留原有 3 字段并新增 2 个可选字段（不引入 Jackson 依赖）：

```java
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class Response<T> implements Serializable {
    private static final long serialVersionUID = 7000723935764546321L;

    private String code;
    private String info;
    private T data;
    private String traceId;
    private Map<String, Object> details;
}
```

在 `campus-shopping-app/.../config/ApiJsonConfig.java` 通过 MixIn 配置 `details` 仅在非空时序列化（`@JsonInclude(JsonInclude.Include.NON_NULL)`），确保：
- **成功响应（HTTP `200`/`201`）**：
  ```json
  {
    "code": "0000",
    "info": "成功",
    "data": { "...": "..." },
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
  }
  ```
- **标准错误响应（HTTP `4xx`/`5xx`）**：
  ```json
  {
    "code": "A0007",
    "info": "请求过于频繁，请稍后再试",
    "data": null,
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "details": {
      "retryAfterSeconds": 42
    }
  }
  ```
  无附加受控上下文时省略 `details` 字段（仅含 `code`、`info`、`data: null`、`traceId`）。

### 3.2 `traceId` 全链路一致性
- 统一由 `TraceIds.current()`（位于 `campus-shopping-trigger` 包内工具类）读取：`MDC.get("traceId")` → 若为空回退 `MDC.get("requestId")` → 均为空则返回 `null`（便于脱离 Filter 的纯单测断言）。
- 与 `RequestCorrelationFilter` 写入的 `X-Request-ID` 与 `traceparent` 响应头一一对应。
- **必修缺陷**：`SessionDependencyFilterConfig.java:33` 现调用 `response.reset()` 会抹掉 `RequestCorrelationFilter` 已设置的 `X-Request-ID` 与 `traceparent`；改为 `response.resetBuffer()` + 委托 `ApiErrorWriter.write(mapper, response, ResponseCode.SERVICE_UNAVAILABLE)`（并设置 `Cache-Control: no-store`）。

### 3.3 `details` 白名单与安全脱敏红线
- 允许进入 `details` 的键**仅限静态白名单**：
  - `fields`：`List<Map<String, String>>`，每项仅含 `{"field": "<安全字段名>", "reason": "<固定中文校验提示>"}`（仅用于 `400` 参数/Bean 校验错误，**禁止回显用户提交的原始非法值**）；
  - `retryAfterSeconds`：`long`（用于 `429` 限流响应，与 `Retry-After` 头同步）；
  - `allowMethods`：`List<String>`（用于 `405` 方法不支持，与 `Allow` 头同步）。
- **严禁输出**：异常类名、堆栈帧、`Throwable.getMessage()` 原始内容、SQL 语句/表名/约束名、Redis/MySQL/AI 服务地址、密钥/Token/Cookie、原始请求体。后端日志继续统一使用 `FailureDiagnostics.describe(failure)`（仅记录异常类型与精简帧位置，不记录异常消息）。

### 3.4 统一错误写出器 `ApiErrorWriter`
收拢全部 Filter / Security 处理器与 `RequestBodyLimitFilter` 的错误写出逻辑到 `ApiErrorWriter`：
- `ApiErrorWriter.write(mapper, response, ResponseCode)`（自动取 `code.getHttpStatus()`、`code.getInfo()`、`TraceIds.current()`）；
- `ApiErrorWriter.write(mapper, response, ResponseCode, String safeInfo, Map<String, Object> details)`；
- 内置 `response.isCommitted()` 保护、`resetBuffer()`、以及 `getWriter()` vs `getOutputStream()` 兜底（彻底删除 `SessionSecurityConfig.writeError`、`AccountStatusFilter.reject`、`RequestBodyLimitFilter.writeErrorSafely`、`SessionDependencyFilterConfig` 内联 JSON 序列化）。

---

## 四、Spring Boot 原生 `@RestControllerAdvice` 设计

### 4.1 组件定位与作用域边界
- 新增唯一全局异常处理器：`campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/GlobalApiExceptionHandler.java`。
- 注解：`@Slf4j @RestControllerAdvice @Order(Ordered.HIGHEST_PRECEDENCE)`（**不加** `basePackages` 限制，确保能捕获由 `ResourceHttpRequestHandler` 抛出、用于 `/api/**` 不存在路由的 `NoResourceFoundException` / `NoHandlerFoundException`）。
- **严格作用域保护（防止误伤非 JSON 端点与已提交 SSE 流）**：
  1. 若 `response.isCommitted()` 为 `true`：直接记录脱敏 debug/warn 日志并返回 `null`（交由容器结束，**绝不**二次写头或写 JSON 体）；
  2. 若请求路径**不以** `contextPath + "/api/"` 开头（例如 `/media/**`、静态资源、SPA 页面）：直接重新抛出或交回 Spring 默认处理，不包装为 API JSON 信封；
  3. `MediaAssetEndpoint`（`/media/qiniu/{filename}`，返回 302/404/503 空体）与 `ObservabilityMetricsEndpoint`（`/api/v1/admin/observability/metrics`，`produces = "text/plain; version=0.0.4"`）保持自有 `try/catch` 协议边界，不向 `GlobalApiExceptionHandler` 暴露未捕获异常；同时 `GlobalApiExceptionHandler` 对路径命中 `/admin/observability/metrics` 的兜底异常返回 `500` 空体（fail-closed）。

### 4.2 `@ExceptionHandler` 分层处理矩阵

| 优先级 | 捕获异常类型 | 目标 HTTP | `ResponseCode` | 处理要点与响应头 |
|---|---|---|---|---|
| 1 | `AppException` | `e.getHttpStatus()`（取自 `ResponseCode`） | `e.getResponseCode()` | `ControllerFailures.record(log, e)`；若为 `AUTH_RATE_LIMITED` / `AI_STREAM_BUSY` 且携带 `retryAfterSeconds > 0`，写 `Retry-After` + `Cache-Control: no-store` + `details.retryAfterSeconds`；若为 `503`/`401`/`403` 附 `Cache-Control: no-store` |
| 2 | `AiTurnCancelledException` | `409` | `AI_TURN_CANCELLED` (`AI0007`) | 替代原 `ShoppingAiController.execute()` 特判 |
| 3 | `RequestBodyLimitFilter.PayloadTooLargeException` / `MaxUploadSizeExceededException` | `413` | `REQUEST_TOO_LARGE` (`G0004`) | 兼容在 `HttpMessageNotReadableException` cause 链中嵌套 `PayloadTooLargeException`（复用 `RequestBodyLimitFilter.isTooLarge(e)` 判断优先于 400） |
| 4 | `MethodArgumentNotValidException` / `BindException` / `HandlerMethodValidationException` / `ConstraintViolationException` | `400` | `ILLEGAL_PARAMETER` (`0002`) | 提取白名单字段名与安全中文提示写入 `details.fields`（不回显原始值），为后续渐进使用 Jakarta Validation 做好原生支持 |
| 5 | `HttpMessageNotReadableException` / `MethodArgumentTypeMismatchException` / `TypeMismatchException` / `ServletRequestBindingException` / `MissingServletRequestParameterException` / `MissingRequestHeaderException` | `400`（若 cause 含 `PayloadTooLargeException` 则 `413`） | `ILLEGAL_PARAMETER` (`0002`) | 保留既有特判：`minPriceCent`/`maxPriceCent` 类型不匹配返回 `"价格条件必须为非负整数（单位：分）"`；绝不回显 Jackson 解析异常正文 |
| 6 | `AuthenticationException`（兜底） | `401` | `AUTH_UNAUTHENTICATED` (`A0004`) | 补充 MVC 层可能抛出的认证异常（`Cache-Control: no-store`） |
| 7 | `AccessDeniedException`（兜底） | `403` | `CsrfException` → `AUTH_CSRF_INVALID` (`A0005`)；否则 `AUTH_FORBIDDEN` (`A0006`) | 补充 MVC 层鉴权异常（`Cache-Control: no-store`） |
| 8 | `NoResourceFoundException` / `NoHandlerFoundException` | `404` | `NOT_FOUND` (`G0001`) | 仅拦截 `/api/**`，非 `/api/**` 放行给默认静态/错误路由 |
| 9 | `HttpRequestMethodNotSupportedException` | `405` | `METHOD_NOT_ALLOWED` (`G0005`) | 设置 `Allow` 响应头与 `details.allowMethods` |
| 10 | `HttpMediaTypeNotSupportedException` | `415` | `MEDIA_TYPE_UNSUPPORTED` (`G0006`) | 固定安全提示 |
| 11 | `HttpMediaTypeNotAcceptableException` | `406` | `MEDIA_TYPE_NOT_ACCEPTABLE` (`G0007`) | 显式以 `MediaType.APPLICATION_JSON` 返回，避免二次 406 协商循环 |
| 12 | `OptimisticLockingFailureException` / `CannotAcquireLockException` / `DeadlockLoserDataAccessException` | `409` | `STATE_CONFLICT` (`G0002`) | 兜底数据层未显式翻译的乐观锁与瞬态锁冲突，不暴露 SQL |
| 13 | `DuplicateKeyException` | 已知业务唯一冲突由 Repository 显式译为 `AppException`（`A0001`/`M0006` → `409`）；未翻译主键/未知唯一冲突兜底 **`500`** | 兜底 `UN_ERROR` (`0001`) | **关键不变量**：保持 `UserAccountRepository` 与 `RoleRepository` 精确唯一键翻译，不把任意 UUID 主键冲突冒充业务 409 |
| 14 | `AsyncRequestNotUsableException` / `AsyncRequestTimeoutException` / 客户端断连 `IOException`（Broken pipe / Connection reset） | 不写响应（返回 `null`） | — | 仅 `log.debug`，避免 SSE/长连接客户端主动断连产生伪 500 告警与二次写流异常 |
| 15 | Redis 连接异常（`RedisConnectionFailureException` / `org.redisson.*` 故障） | `503` | `SERVICE_UNAVAILABLE` (`0003`) | `ControllerFailures.unexpected(log, e)` + `Cache-Control: no-store` |
| 16 | `Exception`（最终兜底） | `500` | `UN_ERROR` (`0001`) | `ControllerFailures.unexpected(log, e)`，永远返回固定 `"系统暂不可用"` + `traceId` |

### 4.3 17 个 Controller 样板剥离规范
- 删除 15 个 Controller 中的 `private <T> Response<T> execute(Supplier<T> action)` 及 `RoleController.exec(Supplier<T> job)`，所有方法直接返回 `ApiResponses.success(...)`（4 个 `DELETE` 返回 `null` 并标注 `@ResponseStatus(HttpStatus.NO_CONTENT)`，9 个创建型 `POST` 标注 `@ResponseStatus(HttpStatus.CREATED)`）。
- `ApiResponses` 精简为仅保留 `success(T value)`（自动填充 `TraceIds.current()`）与 `rejected(ResponseCode, String info, Map<String, Object> details)`（专供 `GlobalApiExceptionHandler` / `ApiErrorWriter` 调用）。
- **特例保留（安全语义绝不丢失）**：
  1. `AuthController#login`：保留 `markNoStore()`；限流触发抛出携带 `retryAfterSeconds` 的 `AppException(ResponseCode.AUTH_RATE_LIMITED)`，限流 Redis 异常抛出 `AppException(ResponseCode.SERVICE_UNAVAILABLE, failure)`；会话建立段落保留 `try { ... } catch (RuntimeException | Error e) { clearSessionSafely(); throw e; }` 确保半成品会话必清理后再由 `GlobalApiExceptionHandler` 翻译；
  2. `AuthController#me`：保留 `markNoStore()` 与 `AUTH_ACCOUNT_DISABLED` 时 `clearSessionSafely()` 后重抛 `AppException`；
  3. `AuthController#register` / `logout` / `csrf`：保留 `markNoStore()`，去除 `try/catch` 包装；
  4. `ObservabilityController#snapshot`：在方法入口调用 `markNoStore()`（确保即使抛 401/403/500 仍携带 `Cache-Control: no-store`、`Pragma: no-cache`、`X-Content-Type-Options: nosniff`），移除 `execute()`。

### 4.4 `ApiProtocolExceptionResolver` 退役与 `ArchitectureFitnessTest` 升级
- 删除 `ApiProtocolExceptionResolver.java`（其 6 类协议异常处理已 100% 合并至 `GlobalApiExceptionHandler`）。
- 升级 `ArchitectureFitnessTest.java:181`（重命名为 `singleGlobalRestControllerAdviceAndZeroControllerBoilerplateCatch`）：
  1. 断言 7 模块核心包（`api`, `cases`, `config`, `domain`, `infrastructure`, `trigger`, `types`）完整存在且 `allTriggerHttpControllersImplementCampusShoppingApiContracts` 继续通过；
  2. 断言全代码库有且仅有 **1 个** `@RestControllerAdvice`（即 `cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler`），严禁在 `domain`/`cases`/`infrastructure` 声明；
  3. 断言 17 个 `*Controller.java` 中不存在吞异常返回 `Response` 的 `catch (AppException` / `catch (Exception`（仅允许 `AuthController` 中 `catch` 后显式 `throw` 的资源清理块）；
  4. 断言 `ResponseCode` 所有枚举均声明合法 HTTP 状态码（`200` 或 `400..599`）且 `code` 全局唯一。
- 更新 `scripts/verify-release.py:125`：将“禁止 `GlobalExceptionHandler.java`”更新为验证 `GlobalApiExceptionHandler.java` 唯一存在于 `campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/`。

---

## 五、SSE 异常隔离规范（`AiStreamEndpoint` & `RealtimeEventEndpoint`）

### 5.1 两阶段硬隔离原则

```mermaid
flowchart LR
    Req["HTTP 请求进入 SSE 端点"] --> Pre["阶段 1：建流前（响应头未提交）"]
    Pre -->|"鉴权/CSRF/限流/参数/并发上限/停机拒绝"| HttpErr["返回标准 HTTP 4xx/5xx + application/json + Response(traceId)"]
    Pre -->|"准入通过，返回 SseEmitter"| Commit["阶段 2：已提交 text/event-stream 响应头"]
    Commit -->|"流执行期业务/系统/下游异常"| SseErr["流内结构化 event: error（含 code/info/traceId）+ complete()"]
    Commit -->|"客户端断连 IOException"| Quiet["静默注销并 complete，绝不写 JSON / 绝不改 HTTP 状态"]
```

### 5.2 `POST /api/v1/ai/chat/stream`（`AiStreamEndpoint`）整改细则
1. **建流前（HTTP `4xx`/`5xx` JSON）**：
   - 删除第 269～272 行 `catch (AppException)` 返回 `ResponseEntity.ok()` 的旧代码——参数校验、身份提取失败直接抛出 `AppException`（由 `GlobalApiExceptionHandler` 返回 `400`/`401` JSON + `traceId`）；
   - 将 `accepting.get()` 与单用户并发流上限（`tryRegister`）/线程池饱和检查前置：若服务正在停机，直接抛出 `AppException(ResponseCode.SERVICE_UNAVAILABLE)`（HTTP `503` JSON）；若超过单用户并发流上限或线程池满，直接抛出携带 `Retry-After` 的 `AppException(ResponseCode.AI_STREAM_BUSY)`（HTTP `429` JSON + `Retry-After: 3`），**不再**创建无意义的 `SseEmitter` 返回 HTTP 200。
2. **建流后（流内结构化 `event: error`）**：
   - 彻底移除 `AiStreamEndpoint` 中硬编码字符串 `"AI_STREAM_BUSY"`、`"CANCELLED"`、`"UN_ERROR"`；`SAFE_ERROR_CODES` 改为直接从 `ResponseCode.values()` 派生（单一事实源）；
   - 流执行线程 `run()` 中捕获 `AppException` / `RuntimeException` / `Error` 时：
     - 统一发送流内事件 **`event: error`**，信封继续兼容 SSE v2 字段并补齐标准错误字段与 `traceId`（从 `parentMdc.get("traceId")` 获取）：
       ```json
       {
         "schemaVersion": 2,
         "seq": 9,
         "revision": 1,
         "conversationId": "conv-123",
         "mode": "FULL_RESPONSE",
         "data": null,
         "code": "AI0001",
         "info": "智能服务暂不可用，普通购物不受影响",
         "errorCode": "AI0001",
         "errorMessage": "智能服务暂不可用，普通购物不受影响",
         "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
       }
       ```
     - 用户主动取消（`AiTurnCancelledException`）仍发送 `event: cancelled`（`code: "AI0007"`、`errorCode: "AI0007"`、`info: "本轮导购已停止"`、`traceId`）；
     - 未知异常统一映射为 `ResponseCode.UN_ERROR`（`code: "0001"`，修复原先输出枚举名 `"UN_ERROR"` 的不一致），绝不透传底层异常消息。
   - 同步更新 `docs/api/streaming.md` 与 `ArchitectureFitnessTest#aiStreamingProtocolContractStaysAlignedAcrossStack`。

### 5.3 `GET /api/v1/events/stream`（`RealtimeEventEndpoint`）整改细则
1. **建流前（HTTP `4xx`/`5xx` JSON）**：
   - `actor(principal)` 失败抛出 `AppException(AUTH_UNAUTHENTICATED)` → `GlobalApiExceptionHandler` 返回 **HTTP 401** JSON；
   - `!ensureAccepting()`（停机排水中）→ 抛出 `AppException(SERVICE_UNAVAILABLE)` 返回 **HTTP 503** JSON（附 `Retry-After: 5`）；
   - `!outcome.accepted()`（达到全局最大连接数）→ 抛出 `AppException(AUTH_RATE_LIMITED)` 返回 **HTTP 429** JSON（附 `Retry-After: 5`）。
   - **关键防坑**：`GlobalApiExceptionHandler` 返回错误时显式构造 `ResponseEntity.status(status).contentType(MediaType.APPLICATION_JSON).body(...)`（同时将 `RealtimeEventEndpoint` `@GetMapping` 的 `produces` 声明为 `{ MediaType.TEXT_EVENT_STREAM_VALUE, MediaType.APPLICATION_JSON_VALUE }`），防止客户端携带 `Accept: text/event-stream` 时错误响应触发 `406`。
2. **建流后（流内信号与异常隔离）**：
   - 建立连接后若异步扇出失败、权限被撤销或发送超时，保持流内清理与连接关闭；若在关闭前仍可写帧且因权限/会话失效断开，发送结构化 `event: error`（`{"code":"A0006","info":"无权执行此操作","traceId":"..."}`）后立即 `complete()`，绝不触碰 HTTP 状态码。

---

## 六、前后端同步整改与 OpenAPI / 测试适配方案

### 6.1 前端同步整改（零新增框架，保留现有 Vue 3 + `api.js` + `store.js`）
1. **新建轻量错误辅助模块** `frontend/src/services/api-error.js`（~60 行，供 `api.js`、`store.js`、`App.vue` 及各页面共享）：
   - `normalizeApiError(error)`：统一结构 `{ message, code, status, traceId, retryAfter, details }`；
   - 语义谓词：`isUnauthenticatedError(e)`（`status === 401 || code === 'A0004'`）、`isAccountDisabledError(e)`（`code === 'A0003'`）、`isForbiddenError(e)`（`status === 403 || code === 'A0006'`）、`isConflictError(e)`（`status === 409 || ['G0002','G0003','C0002','M0001','M0002','M0006'].includes(code)`）、`isRateLimitedError(e)`（`status === 429 || ['A0007','AI0006'].includes(code)`）、`isServiceUnavailableError(e)`（`status === 503 || ['0003','AI0001'].includes(code)`）。
2. **`frontend/src/services/api.js`**：
   - `fail(message, code, status, meta = {})`：附带 `traceId`、`retryAfter`、`details`；
   - 支持 **`204 No Content`**：`if (r.status === 204) return null;`（不再对空响应体调用 `r.json()`）；
   - 解析 `traceId`：`j?.traceId || r.headers?.get?.('X-Request-ID') || ''`；解析 `Retry-After` 头（秒数整数）同步写入 `retryAfter`；
   - 统一 `401`（`A0004`）与 `403`（`A0003` 账号停用）会话清理：`A0003` 触发 `unauthorized()` 清空本地会话，`A0006` 仅抛错不登出，`A0005` 保持单次 CSRF 刷新重试；
   - `stream()` 中建流前 `!response.ok` 解析统一错误信封并附带 `traceId` / `retryAfter`，同步处理 `403/A0003` 与 `429/AI0006`。
3. **`frontend/src/services/guide-conversation.js`、`ai-stream-client.ts`、`guide-helpers.ts`**：
   - `streamTurn` 的 `onEvent` 同时监听 `event === 'error' || event === 'failed'`（兼容过渡），`failedEventError(payload)` 优先读取 `payload.code || payload.errorCode`、`payload.info || payload.errorMessage`、`payload.traceId`；
   - `formatGuideTurnError` 支持 `AI0006`（429 导购繁忙）、`0003`（503 服务暂不可用）与 `409`/`422` 友好文案。
4. **`frontend/src/services/realtime-client.ts`**：
   - 建流前若收到 `429` 或 `503` 且含 `Retry-After` 头，下一次退避等待取 `Math.max(backoffMs, retryAfter * 1000)`；
   - 建流后在帧分发中识别 `frame.event === 'error'`：若 `payload.code` 为 `A0004`/`A0003`/`A0006` 则调用 `stopPermanently(401|403)`，避免无效重连风暴。
5. **`frontend/src/App.vue` & `frontend/src/services/store.js` & 业务页面**：
   - `store.js` 的 `onUnauthorized` 复用同一会话清空逻辑；`loadMerchant` / `App.vue` 对 `403 + A0006` 显示无权限提示而不误导重新登录；对 `500`/`503` 错误在错误条附带精简追踪号（如 `参考编号：4bf92f35` 前 8 位）方便排障。
   - 检查 `Cart.vue`、`Orders.vue`、`ProductDetail.vue`、`Merchant.vue` 等处对 `409`（`C0002` 价格变化、`G0002` 版本冲突）与 `422`（`I0001` 库存不足、`C0001` 下架）的提示，确保在 HTTP 状态变为 409/422 后全部按 `err.code` + `err.status` 正确响应。

### 6.2 OpenAPI / 契约脚本 / TypeScript 类型同步
1. **`scripts/generate-api-contract.py`**：
   - 更新 `error_codes()` 正则以解析 3 参构造 `ENUM("CODE", HTTP_STATUS, "INFO")`，返回 `(name, code, http_status, info)`；
   - 更新 `error_codes_md()` 表格新增 **HTTP 状态**列，并更新底部协议说明文字（移除“业务失败通常仍为 HTTP 200”“没有全局业务异常处理器”）；
   - 更新 `ErrorResponse` schema：新增 `traceId`（`string | null`）与可选 `details`；
   - 更新 `openapi()` 中每个 operation 的响应定义：
     - 成功状态码按方法/路径精准声明为 `200` / `201`（纯 SuccessEnvelope，**移除** `oneOf: [Success, ErrorResponse]`）或 `204`（无 content）；
     - 错误响应集合补齐 `400`, `401`, `403`, `404`, `405`, `406`, `409`, `413`, `415`, `422`, `429`, `500`, `503`（统一引用 `#/components/schemas/ErrorResponse`）；
   - 更新 `md()` 中的统一约定说明。
2. **`scripts/generate-ts-api.py`**：
   - `_extract_success_data_schema` 兼容 `200` / `201` / `204`（`204` 映射为 `null`）；
   - `ApiEnvelope<T>` 增加 `traceId?: string | null;` 与 `details?: Record<string, unknown> | null;`；
   - 重新生成 `frontend/src/api/generated.ts`。
3. **`scripts/verify-api-contract.py` & `scripts/verify-api-schemas.py`**：
   - `verify-api-contract.py` 校验 `{'400','401','403','404','405','406','409','413','415','422','500','503'}` 全部存在且 `ResponseCode` HTTP 状态码与契约一致；
   - `verify-api-schemas.py` 将第 105～109 行“HTTP 200 接受业务失败”改为反向断言：**HTTP 200 必须拒绝非 `0000` 业务码**，并新增对 `404`/`409`/`422`/`500`/`503` `ErrorResponse`（含 `traceId`）的正反向 Schema 校验。
4. **`docs/api/behavior-v1.1.md` & `docs/api/streaming.md`**：
   - 同步更新第 2 节 HTTP/错误码对照表、SSE `event: error` 契约，并重新运行生成器刷新 `docs/api/openapi.json`、`docs/api/http-api.md`、`docs/api/error-codes.md`、`docs/api/route-manifest.json`。

### 6.3 回归测试适配清单
- **Java 单元测试与集成测试**（本次审计扫描约 20+ 个测试文件含 `isOk()` / `assertEquals(200, ...)`）：
  - 逐一将**预期业务失败**的 MockMvc / WebMvc / FullStack 断言从 `status().isOk()` 更新为精准 HTTP 状态（如 `isBadRequest()` / `isUnauthorized()` / `isForbidden()` / `isNotFound()` / `isConflict()` / `isUnprocessableEntity()` / `isTooManyRequests()` / `isInternalServerError()` / `isServiceUnavailable()`），**严禁放宽断言**；
  - 新增 `GlobalApiExceptionHandlerTest`：全覆盖 16 类异常处理分支、`traceId` 透传、脱敏红线（验证响应体不含 SQL/堆栈/异常消息）、`Accept: text/event-stream` 建流前强制返回 JSON 错误、以及 `response.isCommitted() == true` 时绝不二次写响应；
  - 新增 `ResponseCodeMappingTest`：遍历 `ResponseCode.values()` 校验无重复业务码、HTTP 状态码合法范围及操作失败标记；
  - 更新 `AiStreamingAndGatewayResilienceTest`、`RealtimeEventEndpoint` 相关测试、`AuditAndObservabilityTest`（验证 4xx/5xx 指标真实计入 `status4xxCount`/`status5xxCount`）。
- **脚本与前端测试**：
  - 更新 `scripts/smoke-full.py` 所有非 `0000` 断言的 `status=` 参数，并开启 `--check-contract` 核对真实 HTTP 响应与新 OpenAPI；
  - 更新 `frontend/tests/api-timeout.test.mjs`、`guide-conversation.test.mjs`、`guide-genui-*.test.mjs`、`realtime-client.test.mjs`、`identity-races.test.mjs` 等，新增 `204`、`traceId`、`409`/`422`/`429 Retry-After`、`403 A0003`、`event: error` 单元测试。

---

## 七、零冲突并行拆包方案（3 Lanes）

为支持多并行工作流且做到**物理文件零冲突**，先由协调者合入 **前置微型冻结提交（Wave 4-Prep）**：将 ADR-027 正式冻结写入 `docs/architecture/decisions.md` 并确认 `ResponseCode` 45 项映射表冻结；随后 3 条 Lane 完全隔离并行施工：

| Lane | 负责人角色 | 独占可写文件清单（严禁跨 Lane 编辑） | 核心交付物 |
|---|---|---|---|
| **Lane A（后端核心与架构门禁）** | 后端架构实现 | `campus-shopping-types/.../ResponseCode.java`<br>`campus-shopping-types/.../AppException.java`<br>`campus-shopping-api/.../Response.java`<br>`campus-shopping-app/.../config/ApiJsonConfig.java`<br>`campus-shopping-app/.../config/SessionSecurityConfig.java`<br>`campus-shopping-app/.../config/SessionDependencyFilterConfig.java`<br>`campus-shopping-trigger/.../http/TraceIds.java`（新）<br>`campus-shopping-trigger/.../http/GlobalApiExceptionHandler.java`（新）<br>`campus-shopping-trigger/.../http/ApiErrorWriter.java`<br>`campus-shopping-trigger/.../http/ApiResponses.java`<br>`campus-shopping-trigger/.../http/ApiProtocolExceptionResolver.java`（删）<br>`campus-shopping-trigger/.../http/*Filter.java`（Account/AuthRate/PublicAntiCrawler/ProtectedQuota/RequestBodyLimit）<br>`campus-shopping-trigger/.../http/*Controller.java`（全部 17 个）<br>`campus-shopping-trigger/.../http/AiStreamEndpoint.java`<br>`campus-shopping-trigger/.../http/RealtimeEventEndpoint.java`<br>`campus-shopping-app/src/test/java/.../ArchitectureFitnessTest.java`<br>`campus-shopping-app/src/test/java/.../GlobalApiExceptionHandlerTest.java`（新）<br>`campus-shopping-app/src/test/java/.../ResponseCodeMappingTest.java`（新）<br>`scripts/verify-release.py` | 全量 `ResponseCode` HTTP 映射、唯一 `@RestControllerAdvice`、17 Controller 样板清除、Filter 错误统一写出、SSE 两阶段异常隔离、架构适应度门禁升级 |
| **Lane B（前端传输层与页面联动）** | 前端协议实现 | `frontend/src/services/api-error.js`（新）<br>`frontend/src/services/api.js`<br>`frontend/src/services/guide-conversation.js`<br>`frontend/src/services/ai-stream-client.ts`<br>`frontend/src/services/guide-helpers.ts`<br>`frontend/src/services/realtime-client.ts`<br>`frontend/src/services/store.js`<br>`frontend/src/App.vue`<br>`frontend/src/pages/*.vue`（仅限错误处理分支）<br>`frontend/src/components/*.vue`（仅限错误处理分支）<br>`frontend/tests/*.test.mjs` | `204` 支持、`traceId`/`Retry-After` 提取、`401`/`403(A0003 vs A0006)`/`409`/`422`/`429`/`503` 分流、SSE `event: error` 兼容处理、前端单测全绿 |
| **Lane C（契约脚本、文档与集成测试对齐）** | 契约与质量对齐 | `scripts/generate-api-contract.py`<br>`scripts/verify-api-contract.py`<br>`scripts/verify-api-schemas.py`<br>`scripts/generate-ts-api.py`<br>`scripts/smoke-full.py`<br>`docs/api/behavior-v1.1.md`<br>`docs/api/streaming.md`<br>`docs/api/openapi.json` / `http-api.md` / `error-codes.md` / `route-manifest.json`（生成）<br>`frontend/src/api/generated.ts`（生成）<br>`campus-shopping-app/src/test/java/.../*Test.java`（除 Lane A 独占的 3 个测试文件外的其余 HTTP 状态断言适配）<br>`frontend/tests/suite_*.py` / `live_*.py`（如有 200 错误状态断言） | OpenAPI 3.1 / TS 类型单源重生成、Schema 与静态契约门禁升级、`smoke-full.py` 与全量集成测试状态码断言对齐 |

### 合并与验证顺序（强制门禁）
1. **合并顺序**：`Lane A` 先合入（提供真实 `ResponseCode.java` 与 `GlobalApiExceptionHandler`）→ `Lane B` 与 `Lane C` 基于最新主干 rebase 并合入 → 由 Lane C 重新执行生成器确认零漂移。
2. **Wave 4 全量权威验收命令（缺一不可，使用原生终端执行）**：
   - `python scripts/generate-api-contract.py --check`
   - `python scripts/generate-ts-api.py --check`
   - `python scripts/verify-api-contract.py`
   - `python scripts/verify-api-schemas.py`
   - `python scripts/verify-release.py`
   - `npm run format:check --prefix frontend` && `npm test --prefix frontend` && `python scripts/build-ui-bundle.py --check`
   - `mvn -B -ntp clean verify`（含完整 7 模块编译与全量 JUnit 5 / `ArchitectureFitnessTest`）
   - 真实 MySQL + Redis 环境下 `python scripts/smoke-full.py --check-contract` 及 `python frontend/tests/live_ui.py`

---

## 八、后续建议（不在 Wave 4 整改范围内，仅作审计留档）

本次只读审计过程中发现以下与 HTTP 错误码协议无关的结构性改进点，按 ADR-027 范围纪律**严格不纳入 Wave 4**，留待后续专项评估：

1. **Controller 手工输入校验可渐进收敛**：当前 17 个 Controller 均未启用 Jakarta Bean Validation（`@Valid`），全部在 Controller/Domain 内部手工调用 `Checks.require`/`Checks.text`/`hasControlChar`。Wave 4 的 `GlobalApiExceptionHandler` 已原生预留 `MethodArgumentNotValidException` / `ConstraintViolationException` 处理能力，后续可按需在新增 DTO 渐进引入标准校验注解，无需一次性改造全部历史 DTO。
2. **部分 Controller 内置重复辅助函数**：审计发现 `OrderController`、`ShoppingAiController`、`WorkspaceController`、`RoleController` 各自重复定义了 `cleanActor`/`trustedActor`/`cleanMerchantId`/`hasControlChar`。后续可在不改变模块边界的前提下收敛进同包 `RequestInputs.java`。
3. **公共反爬/限流过滤器的本地降级窗口与单 Redis 联动复核**：`PublicAntiCrawlerFilter`、`AuthenticationRateFilter`、`ProtectedQuotaFilter` 均直接依赖 `IRequestQuotaRepository` 与 `BoundedWindowStore`，建议在 Wave 2 单 Redis 合入后统一复核限流失败关闭（503）与降级放行（公开目录）的指标归类。
4. **`ObservabilityMetricsRegistry` 路由模板基数保护**：当 Wave 4 将业务错误转为真实 4xx/5xx 后，建议后续确认 `RequestCorrelationFilter` 记录的 `path` 在命中不存在的随机 `/api/v1/{random}` 404 路径时有路径归一化或基数上限保护，避免 404 扫描撑爆 `routes` 统计表。
5. **前端静态构建产物移出 Git 独立推进**：原 ADR-025 中的“前端构建产物不入 Git / 主题懒加载”属于独立构建流水线专项，与 Wave 4 HTTP 错误协议解耦，建议单独开任务落实。
