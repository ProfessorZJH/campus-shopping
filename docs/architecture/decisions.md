# Campus Shopping — 架构决策记录（ADR）

> 版本：v1.0 · 2026-10-26。已接受决策才是开发硬约束；提议中的决策应在对应批次确认。

## ADR-001：官方脚手架与 Skill 为工程规范源

- **状态**：Accepted
- **决定**：以已初始化的 JDK17 `campus-shopping` 官方 Maven 工程为起点。Java DDD 编码命名、分层、仓储与 Port/Case 模式以 [xfg-ddd-skills](https://github.com/fuzhengwei/xfg-ddd-skills) 为规范。不要再次运行创建工程脚本覆盖当前项目。
- **实际工程**：`campus-shopping-api/app/domain/infrastructure/trigger/types` 六模块，`docs/dev-ops/` 保留。现有脚手架不含 Case 模块。
- **进一步规定**：实际出现跨领域审核/交易编排时才增加 `campus-shopping-case` 模块，确保 Maven 依赖无环；简单单域操作不强制建立 Case。接口按 Skill 要求放置，避免重复定义项目私有的一套 DDD 包结构。
- **代价**：本项目的具体业务模型仍需我们自己定义，Skill 不保证业务正确性。

## ADR-002：业务模块化单体 + 单个 MySQL

- **状态**：Accepted
- **决定**：首版采用 Spring Boot JDK17 单体、同一个 MySQL。七个限界上下文是业务与代码边界，不是七个服务或数据库。
- **一致性**：审核开通、订单创建/库存预占、取消/释放、核销/出库在适当的本地事务内协调；核心数据库并发仍需行锁、条件更新、唯一约束和幂等。
- **不选择**：微服务 + 分布式 Saga 作为首版基础；避免为简单毕设引入不必要的分布式故障。
- **例外**：后续服务拆分时重评跨库一致性，不能照搬当前事务假设。

## ADR-003：Python AI 服务独立，但不拥有交易写权限

- **状态**：Accepted
- **决定**：Python FastAPI 处理意图、检索和文本生成；Spring Boot 统一处理权限、推荐 Proposal、购物车、订单和库存。当前商品语义索引使用 Milvus 检索投影；知识检索的 Qdrant 配置仍按各环境实际启用情况判断，两者均不是真实售价、库存或订单的事实来源。
- **边界**：AI 只能提出写操作建议，确认后由 Java 重新校验并执行；绝不直接连接交易数据库执行写 SQL。AI 不可用时普通购物流程不受影响。
- **代价**：要维护 Java↔Python 的超时、鉴权、JSON 契约与失败降级。

## ADR-004：只在需要可靠异步集成时启用 Outbox

- **状态**：Accepted
- **决定**：主业务强一致变更不依赖 MQ。商品索引、通知等如需可靠异步，使用 MySQL Outbox + 周期 Worker + 幂等消费；首版不要求 Kafka、RocketMQ 或 Temporal。
- **条件**：真的出现“业务事务提交后必须可靠通知另一个模块”时才引入 Outbox，不能给所有事件风暴节点建消息表。

## ADR-005：P1 身份会话方案

- **状态**：Superseded by ADR-014；后续共享会话由 SDD-12 增强
- **建议**：首版使用 Spring Security 的服务端 Session + HttpOnly Cookie；前端统一经同源反向代理访问 API。单实例演示可用默认会话存储；跨实例或持久会话需求出现后再引入共享 Session 存储。
- **原因**：无需提前引入 Redis/JWT 撤销列表，退出登录、失效会话和 CSRF 保护已有成熟框架支持。
- **边界**：如果采用 Cookie 会话，启用 CSRF 防护、Secure（HTTPS 时）、SameSite、合理失效时间；每次敏感写操作仍重新验证账号状态和商户成员权限。
- **备选**：短效 JWT + 明确撤销与轮换策略。未经确认不要同时混用两套登录架构。

## ADR-006：P1 商户审核提交与开通同事务

- **状态**：Accepted（业务一致性）；具体事务实现 P1 设计
- **决定**：平台审核通过、生成商户、生成首个门店、授予申请人 Owner、记录审核决定在一个 MySQL 本地事务完成。
- **幂等**：申请 ID 关联唯一商户；重复通过请求返回已存在的商户结果，不重复创建；审核状态只能从 `SUBMITTED` 进入 `APPROVED` 或 `REJECTED`。
- **边界**：管理员身份来自可信认证主体，不从请求体获取；审核员不能审自己的申请；审计留痕。

## ADR-007：第一版权限划分

- **状态**：Accepted（角色范围）；具体邀请机制 P1 确认
- **决定**：平台角色 `PLATFORM_ADMIN` 与商户成员角色 `OWNER`、`CLERK` 分开。用户可以在多商户拥有不同角色，所有商户敏感写操作按 `userId + merchantId + permission` 校验。
- **禁止**：用 JWT / 前端 `role=OWNER` 字段直接视为跨商户授权；客户端任意传 `userId` 指定授权主体。

## ADR-008：全局文档完整覆盖，代码按阶段交付

- **状态**：Accepted
- **决定**：PRD、业务架构与七个上下文的详细设计草案都纳入 Git；但仅 Identity / Merchant 在 P1 优先进入实现与数据库迁移。其他五个领域已形成完整的设计候选，仍需在对应开发批次前评审、冻结开放决策并完成实际测试。
- **原则**：不靠生成大量接口、策略、责任链或空目录表演 DDD。必要模式以具体业务变化点为依据。


## ADR-009：官方 Skill 是工程规范，不代替业务契约

- **状态**：Accepted
- **决定**：小傅哥 `xfg-ddd-skills` 约束 Java 工程目录、依赖倒置、仓储/端口、Case/Trigger、中文业务注释；本仓库 PRD/领域文档定义特定业务所有权、订单状态、交易一致性和 AI 权限。
- **优先级**：遇到示例与明确业务不变量冲突时先记录差异并评审，不能直接照搬示例放弃一致性要求。
- **实际工程**：保留原生六个 Maven 模块及 `docs/dev-ops`，需要跨域 Case 时再新增模块。

## ADR-010：订单与库存强一致不采用先建单后异步预占

- **状态**：Accepted
- **决定**：订单创建+全 SKU 预占、关单+释放、核销+出库、退款+业务状态变更采用单 MySQL 本地事务，统一锁/幂等策略。
- **理由**：不能留下无库存却可支付的订单或退款又核销成功的状态；当前单库具备原子事务条件。
- **区别**：商品索引与消息通知可以最终一致，但它们不决定关键交易事实。

## ADR-011：完整项目文档纳入 Git，实施证据分阶段累积

- **状态**：Accepted
- **决定**：PRD、七域设计、上下文图、API、数据库逻辑模型、事务策略、测试矩阵与 AI 评测方案纳入 `docs/`；每批仅迁移和实现真正到期的领域。
- **约束**：文档用 `设计稿/Proposed/Accepted/NOT_RUN` 明确状态，不能因为设计文档齐全就声称功能已实现。

## ADR-012：采用真实 group-buy-market 的 API、注解和业务异常风格

- **状态**：Accepted（**工程编码基线**；不改变既有业务需求和权限规则） · 2026-10-27
- **背景**：用户提供了 `group-buy-market.zip` 源码，发现此前技术文档中的 ControllerAdvice、领域错误码 EnumVO、HTTP 409 和 `Response.success` 字段等与实际参考源码及当前校园商城示例不一致。
- **决定**：API 模块定义 `I...Api`、请求/响应 DTO；Trigger Controller 实现 API 接口，使用 `@Slf4j @RestController @RequestMapping`，优先参考 `@Resource` 业务依赖注入；Domain Service 保留当前手写 `final` 构造器，Infra Repository 注入 MyBatis DAO 使用 Boot 3 的 `jakarta.annotation.Resource`。PO/DTO 使用 Lombok；聚合只开放合法领域操作。
- **异常/响应**：当前采用 `AppException` + Types `ResponseCode` + `Response<T>(code/info/data)`；按真实案例在 Controller 捕获业务和未知异常。不引入 `GlobalExceptionHandler`、`MerchantErrorCodeEnumVO` 或 `IdempotencyConflictException`。**已捕获的业务异常一般 HTTP 200 + 非 `0000` 业务码**，客户端不得单独以 HTTP 200 判断成功；事务异常必须穿过 Service/Case 的事务边界。认证过滤器和 Spring MVC 入参绑定错误不受 Controller 的 try/catch 覆盖，需在实施真实登录/权限时专项验证。
- **覆盖范围**：这是一条 P1 商户申请练习以及后续新增接口的**默认编码风格**，不是声明 P1~P6 已实现。未来如果决定采用全站规范 HTTP 4xx/5xx 和全局 Advice，需要单独新增 ADR，更新 API、前端、测试，而不是静默变更。
- **不照搬之处**：参考仓库 Java 8 / Boot 2.7 的 `javax.annotation.Resource` 改用 `jakarta.annotation.Resource`；不照搬开放 CORS、默认密码、弱日志等不安全做法。保留我们对 `AppException` 继承类 `super(message)` 的修复。
- **代价**：业务失败 HTTP 200 对 API 可观测性、网关重试与标准 HTTP 语义有代价，必须检查响应体 `code` 并做业务码监控。该权衡是本项目明确选择的参考风格，不声称为所有 DDD 工程的最佳实践。


## ADR-013：用户注册的本地密码哈希与 Repository / Port 边界

- **状态**：已接受，2026-10-27；属于 IAM-01 的工程实现约定。依据 `xfg-ddd-skills` 2.2.4 的 `references/port-adapter.md`、`references/repository.md` 和 `references/infrastructure-layer.md`。
- **背景**：先前将进程内的 BCrypt 密码哈希误放入 `IPasswordHasherPort → BCryptPasswordHasherPort`，与本套 Skill 使用 Port 表示远程服务的分类不符。问题出在工程分类，而非 Spring 的依赖注入能力。
- **决策**：Repository 负责本地数据访问；Port 负责远程 HTTP、RPC、WebSocket 调用。IAM-01 由 Domain 校验用户名、密码并创建不含密码字段的账号聚合，再调用 `IUserAccountRepository.save(account, rawPassword)`。Infrastructure 的 `UserAccountRepository` 在构造 `UserAccountPO` 前使用 BCrypt 生成密码摘要，只将摘要写入 `iam_user.password_hash`。
- **实现边界**：`infrastructure/config/PasswordEncoderConfig` 统一声明 `PasswordEncoder` 的 Spring Bean，供注册流程和开发环境的 HTTP Basic 测试账号复用。不新增 Case 或远程 Gateway；Domain 不依赖 Spring Security Crypto 或 MyBatis。
- **安全约束**：原始密码只作临时参数，不允许写入聚合、字段、日志、缓存、消息队列或接口响应。Domain 在持久化前校验 BCrypt 的 72 字节输入上限；MySQL 唯一索引防止并发创建重复用户名。
- **后续演进**：ADR-014 已补齐数据库登录与 Cookie Session，SDD-12 已补齐 Redis 共享会话、限流与实时权限；本段保留当时的实现边界，不再表示当前缺口。
- **权衡**：本方案将密码安全存储与本地仓储适配器放在一起，是本项目的明确选择；其他六边形架构可以用更宽泛的 Port 抽象表达密码技术能力，但我们不把这种选择强加到小傅哥的具体命名规范上。

## ADR-014：P1-01 数据库认证与 Cookie Session

- **状态**：Accepted（基础会话认证已被后续 SDD-12 Redis 共享会话增强替代单实例内存存储）。
- **选择**：实现 ADR-005 提出的 Session 方案，超时默认 30 分钟可配置。首版不引入 JWT 或外部认证服务。
- **安全**：显式保存 SecurityContext，登录换会话 ID，登录/退出刷新 CSRF，账号停用后拦截后续请求。
- **保持**：BCrypt 摘要生成与匹配仍在本地 Repository（ADR-013），不增加密码 Port。
- **兼容**：删除旧演示 Basic 配置，主体从用户名改为 userId；历史演示申请不自动重新归属。
- **演进**：跨实例共享会话、认证限流与公开缓存已在 [SDD-12](../specs/SDD-REDIS-12.md) 完成落地。

## ADR-015：完整交付规格与事务闭环

状态：Accepted。完整约束见 [R1 规格](../specs/RELEASE-01.md)。核心交易不使用远程调用参与本地数据库事务；跨域用例增加 Case 模块。模板中的旧 JDK8 JVM 参数与未使用依赖移除。前端 Vue3 自托管，无公网 CDN 依赖。不能把实现默认值、测试替身或候选文档视为生产验收。

## ADR-016：R1当前契约与验证门禁

- 日期：2026-10-28；状态：Accepted（流式增量见 ADR-020）。
- 旧多版本教程、P1候选API/DDL不能同时成为开发依据；以R1规格、从代码核对的API、app/resources/schema.sql为唯一运行基线，历史资料保留但明确废弃状态。
- 保留小傅哥七层职责与当前项目注解/异常约定，不为了运行演示换成Python交易后端。
- 单实例同库强一致解决首版交易；实时价格/库存不得由AI检索结果决定。
- AI 首版返回完整JSON（后续独立 SSE 协议见 ADR-020）；没有伪造流式输出。知识检索支持真实模型与Qdrant配置，但无凭据时显式本地演示。
- 真实Java依赖和MySQL不可用时，不以语法解析、接口替身、H2或人工展开注解冒充生产栈验证。CI与本地真实验收脚本只在执行后记录PASS。

## ADR-017：R1 付款履约编排与 DAO 查询边界（2026-10-30）

- **状态**：Accepted；依据实际源码 `OrderLifecycleCaseImpl.pay`、`IOrderService`、`IFulfillmentService`、`ICatalogQueryDao`、`IInventoryQueryDao`。
- **付款链路**：Case 内的一个 MySQL 本地事务依次处理 Trading 支付记账、Fulfillment 自提创建和 Trading 订单持久化。当前不发布 `OrderPaid` 可靠异步事件；任何一步失败均整体回滚。与 [上下文映射](context-map.md) 保持一致。
- **锁接口**：公开服务按读取目的提供 `orderForUpdate`、`saleOffersForUpdate`、`offersForUpdate` 等事务内方法，而不是由 Case 传入 `boolean lock`；底层 Repository/DAO 的物理锁参数不属于外部业务接口。
- **领域模型**：Merchant 营业状态、Cart 数量上限及 Identity 实时成员授权继续由现有领域服务负责；在未发现需要统一内存修改的不变量前，不新增空聚合。详见 [领域职责复盘](DDD-QUALITY-FOLLOWUP-20261030.md)。
- **读模型**：允许经审查的同库跨上下文只读 SQL 投影（商户资格、商品、库存排序），但禁止借此越权写入其他领域，未来数据库拆分时改为显式投影/查询能力。
- **DAO 耦合**：当前 `ITradingDao` 和 `IAiDao` 为基础设施 MyBatis 映射细节，领域服务经分开的 Repository 接口访问，不按表强制拆分。

## ADR-018：商品图片的可选七牛存储与稳定引用

日期：2026-11-05；状态：Accepted，验证范围见 QINIU-IMAGES-PHASE2 报告。

- 默认 LOCAL；显式 QINIU 且必需配置完整才上传云端，缺失或部分配置启动失败，不静默降级。LOCAL 上传回退时保留七牛完整配置，已有云图仍可读。
- 保留旧 `/media/{key}.png`，新增 `/media/qiniu/{小写UUID}.png` 与 `object_key=qiniu/{uuid}.png`。商品、提案、订单只保存稳定相对引用，不保存域名或短期签名。复用既有归属/图片表，不新增迁移。
- 上传先校验 2,000,000 字节/1200 万像素并重编码 PNG；SDK 固定 7.19.0，限定 key 的服务端 token、`image/png` 与 CRC。SDK 异步接口桥接有界 60 秒回调等待，避免同步解析器输出异常栈。超时不表示云任务取消；迟到响应关闭且不登记。
- 上传必须显式固定区域（`z0`/`z1`/`z2`/`na0`/`as0`/`cn-east-2`），不支持 `auto`、不猜 bucket 区：SDK 的 `autoRegion` 会在上传前联网发现区域，失败时在 `FormUploader` 内部 `printStackTrace`，在不改全局 stderr、不反射 SDK 的前提下无法可靠消除。access-key 限定 `[A-Za-z0-9_-]`（凭证首段），避免 SDK 自解析 token 失败后再打印栈；secret-key 仅作 HMAC 密钥。
- 成功上传后登记商户归属；失败不返回可认领地址。商品事务只在 MySQL 认领和写入引用，不访问云端；LOCAL 继续复验文件，QINIU 依据上传登记。
- `/media/qiniu/**` 为应用公开资产入口，302 到配置的 HTTPS 纯 DNS 域名并 `no-store`；私有桶默认签名 300 秒，范围 30–3600。非法引用 404，未配置/运行故障 503；CSP 只为已验证下载 host 扩展 `img-src`。
- 基础设施仓库内委派 Qiniu 网关完成既有上传能力；领域窄 Port 仅提供下载地址投影，不查询业务表、不代理下载。凭据仅从私有配置注入，不记录签名/下游异常正文。
- 操作与验证分别见 [../operations/QINIU-IMAGES.md](../operations/QINIU-IMAGES.md)、[../testing/QINIU-IMAGES-PHASE2-20261105.md](../testing/QINIU-IMAGES-PHASE2-20261105.md) 及 [../testing/QINIU-IMAGES-LIVE-ROUND1-20261105.md](../testing/QINIU-IMAGES-LIVE-ROUND1-20261105.md)。

## ADR-019：受控的本机公开测试域名 HTTP 展示例外

日期：2026-11-05；状态：Accepted（仅用于本机开发验证，不改变正式默认）。

- 默认仍是 HTTPS：`campus.images.qiniu.public-http-download` 默认 `false`，下载展示地址与 CSP 均与历史逐字一致。正式环境（含生产）继续要求 HTTPS，未提供任何生产放行手段。
- 开关为 `true` 时必须同时满足以下全部条件，缺一即启动失败（fail closed，不静默降级）：
  1. 有效 profile 只有单独的 `dev`（显式 active 优先；active 为空时才回退 `spring.profiles.default`），不接受未配置或多 profile，`dev` 与 `prod`/`production` 混开直接拒绝；
  2. `server.address` 是精确回环字面值（`127.0.0.1` 或 `::1`/`[::1]`），包括 `localhost` 这类可解析名称或 `0.0.0.0` 等非回环值均拒绝；
  3. 七牛已完整配置且 `private-bucket=false`（公有桶），因此该分支永不生成签名；
  4. 下载域名匹配严格的七牛公有测试域名形状 `<有效标签>.<以 bkt 结尾的地区标签>.clouddn.com`：`bkt` 标签不可省略，`<label>.clouddn.com` 这类纯泛域名、`qiniudn.com` 以及任意自有域名一律拒绝。
- 只影响“下载展示地址的协议”与 CSP 的 `img-src`：启用时 `img-src` 在同一策略里额外追加且只追加一个精确的 `http://<测试host>`，其余指令逐字不变；未启用时不追加任何内容。
- 上传链路始终 HTTPS，本开关不改上传域名、超时、重试或区域；明文分支不生成、不传递任何签名或 token，若生成的地址形状不符（含查询串、非预期前缀）直接按业务失败处理。
- 网关下载地址与 CSP 由同一个策略对象（`QiniuPublicHttpPolicy`）驱动，避免两处判断漂移；策略在配置装配阶段创建，早于网关与安全过滤链使用，因此失败发生在任何业务请求与上传之前。
- 该例外是用户授权的本机测试便利，不是正式链路验收：正式 HTTPS 下载与浏览器展示仍需自有域名 ICP 备案后补验；本机公有 HTTP 也不代表私有桶、生产或多实例部署可行。

## ADR-020：AI 流式入口与轮次取消采用独立协议（2026-11-07）

- **状态**：Accepted（M3 4.6～4.8 已在主线完整落地）。
- **决定**：保留完整 JSON `/api/v1/ai/chat`，流式入口单独使用 SSE 协议（`/api/v1/ai/chat/stream`）。事件流开始前复用现有鉴权、CSRF、请求体和限流；开始后只发送安全事件和终态。
- **状态事实**：会话租约继续由 MySQL `turn_token/turn_expires_at` 裁决，新增 `turn_status/turn_cancel_requested_at` 记录跨实例可见的运行状态与取消意图。查询不暴露内部令牌，最终写入只接受当前未取消轮次。
- **后果**：断线与取消不再被解释为执行已经停止；供应商不能立即取消时，执行许可和会话保护继续保持到实际执行结束。完整响应供应商不能伪造增量，前端展示明确的运行进度与断线轮询恢复模式。

## ADR-021：R1 内部知识外发与持久化扫描（原误标为第二个 ADR-017）

- **状态**：Accepted。
- **决定**：Java/MySQL 保有授权及 checkpoint 事实，Python 只接收当前获批外发文档范围。`PUBLIC` 可外发，内部知识默认本地检索；商户和知识库双白名单由服务端控制，平台知识库单白名单。文本基础脱敏、上下文最小化、无原文审计，不宣称撤回历史供应商数据。操作与兼容边界见 [容量外发手册](../operations/R1-capacity-egress.md)。
- **扫描与容量**：订单用有界 keyset 扫描加逐单幂等事务；商品远程成功后提交 MySQL checkpoint，幂等重放优先于引入消息队列。多 Java 仍由 Redis 协调，同一 Python 实际执行容量持续占用到结束。保留单 Python/持久卷约束，故障与外部降级证据按报告区分。

## ADR-022：旧库升级使用发布基线指纹与显式审计准入（原误标为第二个 ADR-020）

- **状态**：Accepted（2026-11-10 完成完整隔离验收，见 [验收报告](../testing/LEGACY-DB-UPGRADE-BASELINE-20261110.md)）。
- **日期**：2026-11-05。
- **背景**：仅检查 `iam_user` 会让缺少 `trd_cart_item`、`ful_pickup_task` 等对象的残缺库被登记为已升级；从当前 schema 正则变造夹具也不能证明真实历史库可升级。
- **决定**：迁移前只读计算结构指纹，并与 `docs/database/baselines/manifest.json` 的真实发布快照及已登记历史共同判定准入。未知漂移和历史不匹配在任何 DDL 前拒绝；人工例外必须显式提供发布名或指纹、原因和责任人，并写入 `sys_schema_migration_drift`。迁移完成后再次断言目标指纹，漂移只记录审计，不自动回滚或删除历史。
- **后果**：历史发布快照和指纹成为可追溯构建产物；手工改库需维护窗口和人工核对。

## ADR-023：现行文档与历史证据分层

- **状态**：Accepted（2026-11-21）
- **决定**：`docs/README.md` 只维护当前事实源和任务入口；`docs/testing/` 保留不可重建的执行证据，按任务只追加。教程、迭代流水和带日期的审查文档仅作历史追溯，不再进入当前开发清单。OpenSpec 已完成变更及时归档；除非明确承担能力基线，增量规格不复制到 `openspec/specs/`，避免与 SDD/ADR 形成双重权威。
- **过程记录**：仓库不保存 AI 内部推理、逐轮对话草稿、被否决方案的完整推演或临时日志。必须保留的是最终决策、可复现命令、实际结果、风险和未验证范围。
- **清理边界**：可删除无引用的废弃草案、重复构建入口、可再生成缓存和本地过程目录；不可删除发布迁移、ADR、数据库基线指纹、历史失败/跳过证据及其引用关系。
- **后果**：当前导航更短，AI 不会把历史完成项误当待办；代价是历史资料仍占用仓库体积，并有明确“非现行”标识。

## ADR-024：历史技术债收口、证据标签归档与 OpenAPI/Apifox 单源中文契约

- **状态**：Accepted（2026-12-02）
- **背景**：项目在 34 天高频迭代中累积了多类已完成历史使命的过渡资产：无 Maven 时代的裸 `javac` 校验脚本、与 `frontend/public/images/` 100% 重复的 `frontend/images/`、已废弃的 V1 `legacy.html` 与 `static/assets/*`、两份 3.49 MB `mermaid.min.js` 代码地图快照、零使用的 `archunit-junit5` 依赖、同仓无必要的 Java↔Python 三级 422 降级载荷、27 个按修复批次追加的碎片化 Chromium 脚本以及 18.4 MB 历史原始证据文件；同时现有 `docs/api/openapi.json` 缺少中文接口标题、参数/DTO 字段释义与分包目录，不便于直接导入 Apifox 联调。
- **决定**：
  1. **标签归档与资产瘦身**：先在 `main` 基线创建附注标签 `archive/evidence-pre-20261202` 永久保留历史原始证据与 2026-11-12 代码地图快照，再在主干移除 581 份历史证据二进制/JSON（保留 2.2 KB `ai-retrieval-evaluation.json` 供评测回归使用）、删除重复 `frontend/images/`、废弃 V1 `legacy.html`/`static/assets/*`、脚手架样例 `xfg-frame-archetype.sql`、零使用 `archunit-junit5` 及孤儿/已被 Prettier 超集覆盖的脚本。
  2. **验证与协议收口**：将原 `DomainRulesCheck.java` 与 `HttpBodyCheck.java` 全部断言迁移为标准 JUnit 5 测试（`ProductionDomainRulesTest`、`BoundedHttpBodySubscriberTest`）并纳入快速门禁；移除 `AiGatewayService`/`AiEnginePort` 的 `queryLegacy`、`queryLegacyWithoutExternalScope`、`indexLegacy` 降级方法（保留流式 `/v1/query/stream` 422 退回 `/v1/query` 降级）；将 27 个碎片 `frontend/tests/ui_*.py` 整合为 `ui_harness.py` + 5 个按业务域组织的 `suite_*.py` 套组，断言零删减。
  3. **Apifox 单源中文 OpenAPI**：新增 `scripts/api_cn_docs.py` 维护 13 个 Java Controller 与 Apifox 中文一级目录（`tags` + `x-apifox-folder`）的 1:1 映射、全量 111 条路由中文摘要/说明及全量参数/77 个 DTO 字段中文注释，由 `scripts/generate-api-contract.py` 统一生成 `docs/api/openapi.json` 并强制覆盖率校验，配套 [Apifox 导入指南](../api/apifox-import.md)。
- **不变量保持**：所有 22 份已发布 SQL 迁移及校验和、双 Redis、Agent v1.1、核心交易锁序与 AI 读写隔离均保持原样，不破坏历史迁移链与论文答辩口径。

## ADR-025：第一性原理极简架构收敛与 v4 终态基线（2026-12-16，Accepted）

- **状态**：Accepted（2026-12-16）
- **背景**：为使项目在 v4 分支（`refactor/first-principles-v4`）回归“校园三端交易 + 轻量化智能导购”第一性原理，需要清理历史演进过程中叠加的自研控制面、双 Redis 拓扑、Python 进程内 SQLite 与冗余异步同步链路，并简化模块拆分与契约工程基础设施，同时保留核心交易与安全不变量。
- **正式保留且不可妥协的不变量**：
  1. 核心电商三端闭环（消费者/商户/平台）、MySQL 8.0 本地强一致事务与确定性锁序、幂等下单、15 分钟超时关单、自提核销防重；
  2. AI 零交易写权限，价格/库存/经营资格/权限 100% 由 Java/MySQL 实时复验，长 AI 调用不持有数据库事务与行锁，知识库按商户与可见性权限隔离；
  3. 明确保留：前端多套大厂皮肤（改为按主题拆包懒加载、构建产物不入 Git）、商户自定义 RBAC（`iam_merchant_role*` 与 `/merchant/roles`）、七牛云与本地双模式图片存储、轻量 Python FastAPI AI 辅助服务（形态 B）及可选极薄 Milvus 向量适配插件、Web 安全底线（HttpOnly Session / CSRF / BCrypt / 限流 / 禁 `v-html`）。
- **正式废止 / 替代的历史约束（用户明确授权）**：
  1. 移除自研多供应商 AI 网关控制面（`/admin/ai-providers`、`domain/aiprovider`、`AdminAiProviderCaseImpl`、`provider_router.py`、`ai_provider*` / `ai_route_*` 5 张表），回归标准 OpenAI 兼容环境变量配置（多模型路由按需外挂开源 LiteLLM/One-API）；
  2. 合并双 Redis（`redis-security` + `redis-cache`）为单 Redis 实例；
  3. 移除 Python 进程内 SQLite 知识存储（解除单 Python 实例限制）及沉重异步同步机制（`async_outbox_task`、`ai_sync_checkpoint`、545 行 `ProductVectorSyncJob`），改为 MySQL 同库存储知识切片与商品向量 + 内存精确余弦检索开箱即用，Milvus 仅保留极薄可选插件（~150 行）；
  4. 清理已删除 Agent v1.1 残留僵尸表 `ai_run` / `ai_run_invocation`；
  5. 替代 ADR-001 机械七模块拆分：后续收口为单模块按业务包分层（保留 MyBatis + Spring Security）；
  6. 替代 ADR-012 禁止全局异常处理器与 HTTP 200 包装错误：后续启用 `@RestControllerAdvice` 与规范 RESTful HTTP 4xx/5xx；
  7. 用 Flyway、`springdoc-openapi` + `openapi-typescript`、`vue-router` + `pinia` 替代自研迁移/契约/裸 `javac` 等重复脚本，前端构建产物不再提交进 Git。
- **新增核心能力目标**：
  1. 商品/SKU 结构化属性标签（品类特征、口味/无糖/规格参数/适用场景）；
  2. Python AI 导购瘦身并升级为神经符号 v2（LLM Structured Output / Tool Calling + 混合 RRF 检索 + 权限感知 RAG + ~300 行确定性交易约束核验器，砍掉 5,000+ 行脆弱硬编码中文正则词表）；
  3. 首页个性化推荐补齐“新商品冷启动（new-item cold-start）”对照实验分组与可解释推荐理由。
- **后果**：正式替代 ADR-001（七模块机械拆分）、ADR-004（Outbox 机制）、ADR-012（禁 `@RestControllerAdvice` 与 HTTP 200 错误包装）及 ADR-024 中关于保留双 Redis、历史静态构建物入库与自研 OpenAPI 脚本的约束；所有替代变更按波次在 `refactor/first-principles-v4` 分支落地并配套全量回归验证。

## ADR-026：Wave 2 双运行模式向量架构（Exact + Milvus）、轻量版本补偿一致性与单 Redis 安全收敛（2026-12-16，Accepted）

- **状态**：Accepted（2026-12-16；对 ADR-025 第 2、3 项的正式深化与可施工细则冻结，详细施工规格见 [WAVE2-VECTOR-AND-REDIS-PLAN.md](WAVE2-VECTOR-AND-REDIS-PLAN.md)）
- **背景**：当前仓库在商品向量同步与知识库检索上存在四重结构性复杂度：(1) 商品向量链路叠加了 545 行 `ProductVectorSyncJob` + 内存脏队列 + `async_outbox_task` + `AsyncOutboxWorker` + `AsyncOutboxCaseImpl` + `ai_sync_checkpoint` 多层状态，难以定位旧版本覆盖与模型维度漂移问题；(2) Python 侧依赖进程内 SQLite（`/app/var/knowledge.sqlite3`）持久化知识切片与本地向量，锁死单 Python 实例与持久卷并造成跨库双写；(3) 历史配置在无 Milvus 环境下商品语义检索直接 `DISABLED`，且缺少与 Milvus 平等共享契约的精确检索基线及可复现对照实验框架；(4) 生产与 Compose 维护双 Redis（`redis-security` + `redis-cache`）两套连接池、密码与实例隔离校验，运维成本高但原 `redis-cache` 中部分热榜/共购键缺少 TTL 与基数上限，简单合并会带来安全会话被驱逐风险。
- **评估选项**：
  - **选项 A（删除 Milvus，仅保留 MySQL + 内存检索）**：虽然部署最简，但在 10 万～100 万级商品规模下内存与线性扫描延迟不可扩展，且丧失 ANN 检索、元数据下推过滤及论文对照实验能力——**否决**。
  - **选项 B（继续保留双 Redis + Outbox + SQLite + 重型插件框架）**：违背 ADR-025 第一性原理收敛目标，保留多份冗余同步状态与单 Python 进程状态瓶——**否决**。
  - **选项 C（双运行模式平等共存 + MySQL 单一权威事实源 + 轻量版本补偿状态机 + 单 Redis 抗驱逐防护）**：通过简单配置 `VECTOR_BACKEND=exact|milvus` 在精确检索与 Milvus 原生检索间切换，移除 SQLite、Outbox、Checkpoint 与 `ProductVectorSyncJob`，并合并为带严格内存/TTL 防护的单 Redis——**采用**。
- **核心决定**：
  1. **双运行模式向量检索（强化而非弱化 Milvus）**：
     - 通过简单环境变量 `VECTOR_BACKEND=exact|milvus`（默认 `exact`）切换，不建设复杂插件框架、动态注册中心或自研控制面：
       - **Exact 模式**：MySQL 持久化 float32 L2 归一化向量（`ai_product_vector`、`ai_knowledge_chunk`）+ Python 无状态内存精确余弦相似度检索（NumPy 矩阵内积）；完全独立运行，零 Milvus 依赖，面向本地开发、低资源部署、小规模数据与快速答辩演示。
       - **Milvus 模式**：完整保留并发挥 Milvus 原生 HNSW / IVF 向量检索与元数据过滤能力（独立 `campus_products_*` 与 `campus_knowledge_*` 集合）；面向完整部署、规模化检索与论文对照实验。
     - 两种模式**强制共用 6 大不变量**：(1) MySQL 商品与知识库唯一权威事实源；(2) 同一 Embedding 模型与向量维度；(3) 同一套 Java↔Python 检索请求与响应 JSON 契约；(4) 同一套商品状态、商户资格、知识可见性与属性过滤语义；(5) 同一套 BM25+RRF 混合融合与 RAG 上下文构建逻辑；(6) 同一套评估数据集与 11 类评价指标。
  2. **去 SQLite 与 MySQL 只读投影边界**：
     - 移除 Python 进程内 SQLite（`ai-service/app/sqlite_migration.py` 与 `AI_DB_PATH`），解除单 Python 实例与本地持久卷约束。
     - MySQL 所有写操作（含 `ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta` 与 `ai_document` 状态更新）**100% 由 Java 独占执行**；Python 严禁获得任何 MySQL 写权限（严格守住 ADR-003“绝不直接连接交易数据库执行写 SQL”）。Python 侧读取持久化的向量与切片文本采用专用只读 MySQL 账号（`campus_ai_ro`，仅授予 `ai_product_vector`、`ai_knowledge_chunk`、`ai_vector_index_meta` 的 `SELECT` 权限，会话强制 `SET SESSION TRANSACTION READ ONLY`，严禁访问 `iam_*`/`trd_*`/`inv_*`/`ful_*`/`mer_*`/`cat_*`），支持多副本增量拉取与冷启动恢复。
  3. **轻量版本状态机 + 定时补偿替代 Outbox / Checkpoint / `ProductVectorSyncJob`**：
     - 在删除 `async_outbox_task`、`ai_sync_checkpoint`、`AsyncOutboxWorker`/`Case`/`Repository` 与 545 行 `ProductVectorSyncJob` 之前，落地基于 **单调版本号（`source_version`）+ 规范内容摘要（`content_hash`）+ 同步状态机（`PENDING`/`EMBEDDED`/`SYNCED`/`FAILED`/`PENDING_DELETE`/`DELETED`、`retry_count`、`next_retry_at`、`last_error_code`）+ 轻量定时补偿器（`VectorSyncCompensator`）** 的统一同步协议。
     - 完整覆盖并证明 7 大一致性场景：(1) 商品新增向量生成与写入；(2) 名称/描述/规格/结构化属性修改更新；(3) 下架/停业/删除立即失效（同事务置 `is_active=0` + 提交后即时驱逐 + Java/MySQL 实时复验兜底）；(4) Embedding API 失败指数退避重试与恢复；(5) Milvus 不可用/网络异常/服务重启后数据恢复（利用 `EMBEDDED` 中间态复用 MySQL 已有向量，恢复时无需重调 Embedding）；(6) 并发与乱序更新防旧覆盖（严格条件乐观锁 `WHERE product_id = ? AND source_version = ? AND content_hash = ?`）；(7) Embedding 模型或维度变更后的全量重建（通过 `ai_vector_index_meta` 自动检测漂移、Milvus 版本化集合隔离防混维、Exact 严格按 `(embedding_model, embedding_dim)` 过滤并批量重置重算）。
     - 任何向量检索返回的商品与知识引用均须经 Java/MySQL 实时复验，严禁已下架、已删除、已停业或无权访问数据进入最终响应；内部知识文档（`external_allowed=0`）继续物理零外发，绝不发送至外部 Embedding 或 Milvus。
  4. **显式降级与故障透明化**：
     - Exact 模式零 Milvus 依赖。
     - Milvus 模式通过 `VECTOR_MILVUS_FAILURE_POLICY=fail_fast|fallback_to_exact`（默认 `fail_fast`）显式声明故障策略：`fail_fast` 直接返回显式错误（HTTP 503 + 错误码），由上游 Java 显式记录与降级至词面召回；`fallback_to_exact` 必须在切换前强校验 MySQL 向量完整性（存在活跃向量且与当前 `embedding_model`/`embedding_dim` 一致）、过滤语义一致及内存预算上限（`EXACT_MAX_MEMORY_MB`），校验失败仍 `fail_fast`，校验通过后在响应元数据（`configuredBackend`、`effectiveBackend`、`degraded`、`degradeReason`）、结构化日志与 Prometheus 指标中显式标注降级状态。
     - **红线**：严禁静默返回空结果掩盖后端故障；严禁将未同步状态（`PENDING`/`EMBEDDED`/`FAILED`）伪装为 `SYNCED`。
  5. **可复现 Exact vs Milvus 对照实验体系**：
     - 在 `ai-service/evaluation/vector_bench/` 落地独立可复现基准测试套件，支持 `1,000 / 10,000 / 100,000 /（资源允许时）1,000,000` 梯度规模，强制隔离 **真实业务数据轨道（`real_business`）** 与 **合成压测数据轨道（`synthetic_scale`）**，覆盖 Recall@K、MRR、NDCG@K、ANN Recall@K（以 Exact 为真值）、P50/P95/P99 延迟、QPS、内存/CPU、索引构建时间、更新可检索延迟、冷启动恢复时间与 RAGAS 端到端回答质量共 11 类指标；严禁编造数据，缺依赖或内存不足显式标记 `NOT_RUN` / `SKIPPED_INSUFFICIENT_MEMORY`。
  6. **单 Redis 安全收敛**：
     - 合并 `redis-security` 与 `redis-cache` 为单 Redis 7.4 实例（`REDIS_ADDRESS` / `REDIS_PASSWORD` / `REDIS_NAMESPACE`），废止 `campus.redis.require-separate-instances: true` 与双密码强制校验。
     - 防驱逐硬约束：单实例采用 `maxmemory 256mb` + `maxmemory-policy volatile-lfu`（配合 AOF `everysec`），所有非安全缓存/榜单键强制设置 TTL 与基数上限（`rank:hotwords`/`rank:sales:*` 上限 2,000 且 90d TTL；`rec:copurchase:*` 单品上限 64 且 30d TTL；`ai:emb:v1:*` TTL 缩至 2h 且单条 <= 64 KB；`display:v1:*` 单条 <= 256 KB），并增加 **75% 内存水位缓存写熔断（Memory Watermark Shedding）**——当 `used_memory / maxmemory >= 0.75` 时非关键缓存自动 fail-open 跳过写入，保护会话（`session:*`）、限流（`rl:*`）、AI 准入（`ai:admission:*`）、分布式锁（`lock:*`）与防爆破/封禁键零驱逐。
- **后果与替代关系**：
  - 正式替代 ADR-004（Outbox 异步集成）、ADR-021（`ai_sync_checkpoint` 与单 Python/SQLite 持久卷约束）、SDD-12 与 ADR-024 中关于物理双 Redis 实例隔离的约束；细化并落实 ADR-025 的 Wave 2 目标。
  - 代价：需维护一张新增正向 SQL 迁移与 `campus_ai_ro` 最小只读权限配置；单 Redis 合并后必须依赖键基数上限、TTL 与 75% 水位缓存写熔断保障安全状态不被挤占，相关防护纳入 Wave 2 强制回归与混沌验收。

## ADR-027：Wave 4 严守小傅哥 DDD 七模块架构不变，收口 HTTP 状态码与统一业务错误码协议（2026-12-16，Accepted）

- **状态**：Accepted（2026-12-16；Wave 4 正式修订与前置冻结基线，详细施工规格见 [WAVE4-HTTP-ERROR-CONTRACT-PLAN.md](WAVE4-HTTP-ERROR-CONTRACT-PLAN.md)）
- **日期**：2026-12-16
- **适用分支**：`refactor/first-principles-v4`

### 1. 背景

在推进 `refactor/first-principles-v4` 分支演进时，原 [ADR-025](#adr-025第一性原理极简架构收敛与-v4-终态基线2026-12-16accepted) 第 5～7 条曾规划于 Wave 4 执行“七模块合并为单模块”并同步引入 Flyway、`springdoc-openapi` + `openapi-typescript`、`vue-router` + `pinia`。经代码库全景审计与工程收益评估，发现两类关键事实：

1. **既有七模块 DDD 边界与门禁已高度成熟且零漂移**：
   - `campus-shopping-{types,api,domain,case,infrastructure,trigger,app}` 七模块依赖方向清晰，`types` 与 `api` 模块保持零 Spring / 零 Jackson 依赖；
   - 17 个 HTTP Controller 100% 实现 `campus-shopping-api` 的 `I*Api` 契约，并受 `ArchitectureFitnessTest`、`scripts/verify-release.py`、`scripts/verify-ddd-boundaries.py` 持续保护；
   - 强制七模块合一及替换迁移/OpenAPI/前端路由与状态管理框架会造成大面积无关文件 churn，冲击论文与既有 DDD 工程结构，对核心业务稳定性与协议清晰度无实质增益。
2. **既有 HTTP 异常与错误码协议（ADR-012）存在真实工程痛点**：
   - 17 个 Controller 重复维护 `try { ... } catch (AppException) ... catch (Exception)` 样板，将全部业务失败与未知系统异常包装为 **HTTP 200 OK**；
   - `RequestCorrelationFilter` 采集的 HTTP 2xx/4xx/5xx 指标与错误率被 HTTP 200 错误响应严重失真（业务拒绝与 500 故障均计入 `status2xxCount`）；
   - 错误响应写入路径分裂为 6 处重复实现（`ApiResponses`、`ApiErrorWriter`、`SessionSecurityConfig.writeError`、`AccountStatusFilter.reject`、`RequestBodyLimitFilter.writeErrorSafely`、`SessionDependencyFilterConfig` 硬编码 `"0001"`），且 `SessionDependencyFilterConfig` 调用 `response.reset()` 误清了 `X-Request-ID` / `traceparent`；
   - `ResponseCode`（42 个枚举）缺少标准 HTTP 状态码绑定，`UN_ERROR("0001")` 混用 500 与 503 语义，`AiStreamEndpoint` 存在未登记于 `ResponseCode` 的魔术字符串（`"AI_STREAM_BUSY"`、`"CANCELLED"` 及枚举名 `"UN_ERROR"`），且建立 SSE 流前的参数错误返回 HTTP 200 JSON；
   - 统一错误响应体尚未携带 `traceId`，排障需跨响应头与日志手工关联。

### 2. 评估选项

- **选项 A（按原 ADR-025 执行七模块合一 + 框架大替换 + HTTP 状态码整改）**：改动面扩散至全仓库 POM、包路径、SQL 迁移链、OpenAPI 工具链及前端全量页面路由/状态管理，回归风险极高且破坏小傅哥 DDD 七模块结构——**否决**。
- **选项 B（维持 ADR-012：继续禁止 `@RestControllerAdvice` 与业务错误 HTTP 200）**：保留 17 处 Controller 重复样板、错误监控指标失真、无 `traceId` 与 SSE 错误码分裂问题——**否决**。
- **选项 C（严守七模块 DDD 与既有技术栈不变，聚焦 HTTP 状态码标准化 + 统一错误码体系 + `@RestControllerAdvice` + SSE 异常隔离 + OpenAPI/前端同步）**：零架构破坏、改动高度收敛、彻底理顺 HTTP 协议与错误治理——**采用**。

### 3. 核心决定

1. **严守小傅哥 DDD 七模块架构与既有技术栈不变（废止 ADR-025 相关条款）**：
   - **绝对保留** 7 个 Maven 模块（`types` / `api` / `domain` / `case` / `infrastructure` / `trigger` / `app`）及其依赖倒置关系；`types` 与 `api` 继续保持零 Spring 依赖；
   - **绝对保留** 既有业务分包、Entity/Aggregate/VO、Repository/Port/Case 边界、事务边界、17 个 `I*Api` 接口契约与 DDD 适应度门禁；
   - **取消** 原 ADR-025 计划的 Flyway、`springdoc-openapi` + `openapi-typescript`、`vue-router` + `pinia` 框架替换项，继续沿用既有轻量 SQL 迁移校验链、确定性 `scripts/generate-api-contract.py` + `scripts/generate-ts-api.py` 单源契约生成器以及 Vue 3 轻量路由与响应式 Store。
2. **正式废止 ADR-012“禁止全局异常处理器”与“业务失败返回 HTTP 200”约束**：
   - 在 `campus-shopping-trigger`（`cn.bugstack.ai.trigger.http`）引入**唯一** Spring Boot 原生 `@RestControllerAdvice`（`GlobalApiExceptionHandler`），接管 `/api/**` 下全部 `AppException`、MVC 参数绑定/反序列化/校验异常、资源与方法异常、数据冲突与锁异常、限流/依赖故障与兜底未知异常；
   - 退役过渡性 `ApiProtocolExceptionResolver`，剥离 17 个 Controller 的重复 `try/catch` 响应包装样板（仅保留 `AuthController` 中涉及会话清理的 `catch -> clearSessionSafely() -> rethrow` 与响应头 `Cache-Control: no-store` 设置）；
   - 保留 ADR-012 中未冲突的编码风格：`I*Api` 接口契约、`@Slf4j @RestController @RequestMapping`、`@Resource` 注入、中文业务注释、`AppException` + `ResponseCode` 语义、`Response<T>` 成功信封。
3. **HTTP 状态码与业务错误码职责分离、一一映射**：
   - `ResponseCode`（位于 `campus-shopping-types`，保持纯 JDK，使用原始 `int httpStatus` 字段）为全站唯一业务错误码与默认 HTTP 状态码权威源；
   - 精准覆盖 `200` / `201` / `204` / `400` / `401` / `403` / `404` / `405` / `406` / `409` / `413` / `415` / `422` / `429` / `500` / `503`：
     - `2xx` 仅表示业务成功（`code = "0000"`；纯资源创建端点声明 `201`，纯无体删除端点声明 `204` 并由前端 `api.js` 原生支持）；
     - `4xx` / `5xx` 一律对应非 `"0000"` 业务错误码，严禁再出现“HTTP 200 + 失败业务码”；
   - 新增 `SERVICE_UNAVAILABLE("0003", 503)` 剥离原 `UN_ERROR("0001")` 混用的 500/503 语义；新增 `AI_STREAM_BUSY("AI0006", 429)` 与 `AI_TURN_CANCELLED("AI0007", 409)` 彻底清除 `AiStreamEndpoint` 中的魔术字符串；
   - 不自建复杂错误码动态注册中心或数据库错误码表。
4. **统一错误响应结构与全链路 `traceId`**：
   - `Response<T>` 保持 `{ code, info, data, traceId }`（错误时 `data` 恒为 `null`，必要受控上下文经白名单 `details` 字段按需非空输出，由 `ApiJsonConfig` MixIn 控制零依赖省略 null）；
   - `traceId` 直接复用 `RequestCorrelationFilter` 写入 MDC 的 W3C `traceId`（回退 `requestId`），与响应头 `X-Request-ID` / `traceparent` 保持一致；
   - 所有安全过滤器与异常处理入口统一委托 `ApiErrorWriter` 输出，修复 `SessionDependencyFilterConfig` 调用 `response.reset()` 清除链路头的缺陷；
   - 严禁向响应体泄露异常堆栈、SQL 片段、类名、密钥、请求原文或下游异常正文。
5. **SSE 异常隔离硬约束**：
   - `POST /api/v1/ai/chat/stream` 与 `GET /api/v1/events/stream` 在**建立流连接前**（鉴权、CSRF、限流、参数校验、并发准入拒绝）一律返回标准 HTTP `4xx`/`5xx` JSON 统一错误信封；
   - 一旦 SSE 响应头（`text/event-stream`）已提交进入流式阶段，后续异常**严禁**二次改写 HTTP 状态码或写出 JSON `Response`，一律经流内结构化 `event: error`（携带 `code`、`info`、`traceId`、`conversationId`，并按计划兼容既有 SSE v2 终态事件约定）安全结束连接。
6. **架构门禁与契约测试同步升级**：
   - 将 `ArchitectureFitnessTest#zeroGlobalControllerAdviceExceptionHandlersAcrossCodebase` 升级为“**唯一 `@RestControllerAdvice` 守卫 + Controller 零重复异常包装样板 + `ResponseCode` 全量合法 HTTP 状态码守卫**”；
   - 同步更新 `scripts/verify-release.py`、`scripts/generate-api-contract.py`、`scripts/verify-api-contract.py`、`scripts/verify-api-schemas.py`、`scripts/generate-ts-api.py`、`docs/api/*`、`frontend/src/services/*` 与全量前后端回归测试。

### 4. 明确废止与替代关系

| 历史决策 | 原条款 | ADR-027 处置 |
|---|---|---|
| **ADR-025 第 5 条** | 替代 ADR-001，将七模块收口为单模块按业务包分层 | **正式废止**，恢复并严守小傅哥 DDD 七模块架构与依赖倒置 |
| **ADR-025 第 7 条** | 引入 Flyway、`springdoc-openapi` + `openapi-typescript`、`vue-router` + `pinia` | **正式废止（移出 Wave 4 范围）**，保留既有迁移校验、单源 Python OpenAPI/TS 生成与 Vue 3 轻量架构 |
| **ADR-012 异常/响应条款** | 禁止 `@RestControllerAdvice`/`GlobalExceptionHandler`；业务异常由 Controller 捕获并返回 HTTP 200 | **正式替代**，启用唯一 `@RestControllerAdvice` 与规范 HTTP 4xx/5xx 语义 |
| **ADR-025 第 1、2、3、4 条及 ADR-026** | Wave 1 清理与 Wave 2 双模式向量/单 Redis 收敛 | **完全不受影响，继续有效** |

### 5. 严守不变量

- 交易强一致与确定性锁序（幂等下单、15 分钟超时关单、自提核销防重）不变；
- AI 零交易写权限、Java/MySQL 实时复验、长 AI 调用不持事务/行锁、知识库权限隔离不变；
- 异常穿透 `@Transactional` 代理触发回滚的语义不变（`AppException` 仍为 `RuntimeException`，绝不在 Case/Domain 吞异常）；
- 多套前端皮肤、商户自定义 RBAC、本地/七牛双模式图片存储、HttpOnly Session/CSRF/BCrypt/限流/禁 `v-html` 底线不变；
- `MediaAssetEndpoint`（302/404/503 无 JSON 体）与 `ObservabilityMetricsEndpoint`（Prometheus `text/plain` 失败关闭空体）继续保持独立非 JSON 协议，不被 `@RestControllerAdvice` 误改写。

### 6. 后果与代价

- **收益**：HTTP 状态码与业务错误码彻底解耦且标准自洽；网关/代理/浏览器/Prometheus 可观测性指标恢复真实 2xx/4xx/5xx 分布；剥离 17 个 Controller 数百行重复 `try/catch` 样板；全链路错误自带 `traceId` 且统一脱敏；七模块 DDD 与既有工具链零破坏。
- **代价（一次性切换成本）**：属于 API 协议级变更（原返回 HTTP 200 的业务错误切换为 HTTP 4xx/5xx），须在同一 Wave 4 内同步更新 OpenAPI 契约、前端 `api.js`/SSE 客户端、`scripts/smoke-full.py` 及所有断言业务失败为 `200` 的 Java/前端测试，严禁半切换状态合入主干。

## 决策维护要求

新 ADR 追加唯一递增编号、日期、状态、背景、选项、结论、后果。若推翻已接受 ADR，不直接篡改历史，应新增替代 ADR 并说明迁移影响和测试证据。


## ADR-028：Campus Buyer Agent v5 控制流反转、真相先锁、双轨记忆与 Intelligent UI 权威绑定（2026-12-24，Accepted）

- **状态**：Accepted（2026-12-24；配套 OpenSpec 变更 `openspec/changes/campus-buyer-agent-v5`）
- **日期**：2026-12-24
- **适用范围**：校园智能导购全链路（Java 权威工具网关 + Python 无状态 Agent Runtime + Vue 3 Agent Surface + Intelligent UI 沙箱）

### 1. 背景

v4 导购采用“Java 正则盲盒预召回（最多 300 SKU）+ Python 11 个正则罐头拦截 + 丢弃 `assistant` 历史的单轮 JSON 填表 + 事后覆盖排序/暴力 `event: reset`”架构，并叠加了三套冲突的 GenUI 协议（`genui-v2`、`genui-omega-v1`、`genui-iui-v1`）。同时上游推理模型产出的 `reasoning_content` 仅被计数为心跳字节后丢弃，前端只能展示写死的三段假进度条。

### 2. 核心决定

1. **严守三条不可动摇底线与既有 DDD 七模块边界**：
   - **交易写权限 100% 属于 Java/MySQL**：Agent 工具集零交易写工具，确认加购继续由用户显式点击触发 `ProposalConfirmationCaseImpl` 与确定性锁序；
   - **AI 长调用绝不持数据库事务或行锁**：`AgentTurnOrchestrator` 与 `AgentToolGateway` 均标记 `Propagation.NEVER`，延续 600 秒 `turn_token` 分布式租约与单短事务终态提交；
   - **内部知识文档物理零外发**：`search_policy` 在 Java 工具出站前对 `external_allowed=0` 命中项物理剥离标题、正文与切片，仅回传不透明脱敏句柄（`INTERNAL#n`），辅以流式安全缓冲 `StreamSecurityBuffer`。
2. **控制流反转与最小正交 6-Tool 内核**：
   - Python `ai-service` 重构为原生 OpenAI `messages[]` + `tools[]` 多轮/并行循环（`agent_loop.py`，上限 6 轮/12 次调用 + `X-Deadline-Ms` + 即时取消），回调受独立无状态 `@Order(1)` 安全链与 HMAC-SHA256 轮次能力令牌保护的 Java `AgentInternalToolEndpoint` → `AgentToolGateway`；
   - 提供正交 6 工具：`search_catalog`、`get_sku_details`、`search_policy`、`get_user_context`、`simulate_cart_plan`、`commit_recommendation_draft`。
3. **真相先锁协议（Draft-First, Narrate-Second）与 Intelligent UI 权威绑定**：
   - 推荐类回复在开讲正文前必须调用 `commit_recommendation_draft`，由 `ArtifactDraftAssembler` + `RecommendationPolicy.select` 实时核验价格、库存、营业状态、单提案限额与预算并签发带 1-based 槽位（`#1..#N`）与 HMAC 签名的不可变 `LockedDraftSnapshot`；并发售罄/超预算时即时反馈模型自主重搜自愈；
   - 彻底废除 `genui-v2` 围栏流与 `genui-omega-v1`；保留当前分支已迁移的 **Intelligent UI** 作为开放式交互画布（初始落地 QuickJS-NG WASM，后续主线 `#161`–`#169` 已收敛为单轨 OpenUI Lang / `@openuidev/react-lang` React Island），其 `__CATALOG__` 与预检强制绑定 `LockedDraftSnapshot`，编译/预检失败时零闪烁回退原生锁定 Artifact。
4. **安全双轨记忆（真实多轮脉络 + 白名单跨会话偏好）**：
   - 新增不可变迁移 `V20261224_01__agent_v5_memory_and_turn_ledger.sql`（`ai_message.turn_summary_json`/`thought_summary_json`、`ai_conversation.rolling_summary_json`、`ai_user_preference_memory`）；
   - 恢复原生交替 `user`/`assistant` 历史与折叠核验账本，升级 `EvidenceAssembler.sanitizeHistory` 为按引用文档粒度权限纪元校验；
   - 新增 `/api/v1/ai/memory`（GET/DELETE）暴露用户可见/可删的 Memory Chips，所有持久化偏好经白名单枚举与防提示注入规则严格过滤。
5. **透明思考流与 SSE v3（6 事件协议）**：
   - `provider_stream.py` 原生透传 `reasoning_content` 与增量 `tool_calls`，SSE 收敛为 `thought_delta` / `tool_call` / `tool_result` / `artifact_locked` / `answer_delta` / `done`（及两阶段隔离 `error`），前端以可折叠 `BuyerThoughtTrace.vue` 呈现真实买手思考与多步核验轨迹。
6. **兼容与离线基准边界说明**：
   - 正式在线导购主链 100% 走 `/v1/agent/stream`（Agent v5，零前置正则拦截、零旧 `genui-v2` / `genui-omega-v1` 管道）；仅保留纯无副作用的确定性约束解析与求解内核（`ai-service/app/intent_parser.py`、`ai-service/app/symbolic_verifier.py`）供 `/v1/query`、`/v1/query/stream` 无密钥兼容兜底、检索调试及 V1/V2 离线客观基准回归使用（评测零读取 Gold `case['constraints']`）。
