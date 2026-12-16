# Spec Delta

## Purpose

为校园智能导购平台的五类 AI 能力槽位提供可动态编排的路由策略、精细化错误冷却与自动故障转移、流式首包前安全切换、Java 至 Python 零重启热同步以及 `.env` 基线平滑回退能力。

## ADDED Requirements

### Requirement: 五类逻辑能力槽位独立路由与模型映射
系统 SHALL 将远端 AI 能力解耦为 `CHAT_MAIN`、`CHAT_FAST`、`EMBEDDING`、`VISION`、`RERANKER` 五个独立槽位，允许管理员为每个槽位分别配置路由策略、候选供应商与上游模型名映射、优先级、权重及熔断参数。

#### Scenario: 能力槽位相互隔离互不拖垮
- **WHEN** `EMBEDDING` 或 `VISION` 槽位所绑定的上游供应商发生超时或熔断
- **THEN** `CHAT_MAIN` 槽位的健康状态与流式导购对话 MUST 不受影响并继续正常服务

#### Scenario: CHAT_FAST 未单独配置时自动回退主对话路由
- **WHEN** `CHAT_FAST` 槽位未配置任何启用目标但 `CHAT_MAIN` 已配置可用路线
- **THEN** 系统 MUST 自动复用 `CHAT_MAIN` 路由池执行快速意图与查询改写调用

#### Scenario: EMBEDDING 槽位校验向量维度一致性
- **WHEN** 管理员保存 `EMBEDDING` 槽位的路由配置且目标维度参数非法或与系统向量索引维度要求冲突
- **THEN** 系统 MUST 在控制面给出校验拦截或阻断不兼容维度配置，避免检索空间错位

### Requirement: 多策略选路与单供应商多 Key 池调度
系统 SHALL 为每个能力槽位支持 `PRIORITY_FAILOVER`、`WEIGHTED_ROUND_ROBIN`、`LOWEST_LATENCY` 与 `DRAIN_QUOTA` 四种选路策略，并在选中供应商后按 Key 池权重与健康状态选择具体 API Key。

#### Scenario: 优先级故障转移自动顺延备用供应商与备用 Key
- **WHEN** 某槽位配置为 `PRIORITY_FAILOVER`，主供应商主 Key 返回 `HTTP 402` 或 `HTTP 503`
- **THEN** 系统 MUST 先尝试同供应商下其余健康备用 Key，若全部不可用则在同一请求内自动顺延至下一优先级健康供应商，直至成功或达到 `maxAttempts` 上限

#### Scenario: 加权与低延迟策略跳过冷却与熔断节点
- **WHEN** 槽位采用 `WEIGHTED_ROUND_ROBIN` 或 `LOWEST_LATENCY` 且部分候选 Key/供应商处于冷却或熔断打开状态
- **THEN** 路由器 MUST 跳过不可用候选，仅在健康候选中按权重或滑动平均首字延迟（EWMA TTFT）选路

#### Scenario: 配额耗尽顺延模式优先消耗主池
- **WHEN** 槽位采用 `DRAIN_QUOTA` 策略
- **THEN** 系统 MUST 持续优先路由至最高优先级的首个健康主池 Key，直到触发 `402` 或 `429` 冷却后再自动切换至后续备用池

### Requirement: 精细化错误分类与防级联雪崩冷却机制
系统 MUST 按上游错误语义区分冷却时长与处理动作，避免将瞬时限流误判为永久故障导致全池雪崩，同时确保余额耗尽与鉴权失效能快速隔离。

#### Scenario: 402 余额不足与 401 鉴权失败进入长冷却与告警态
- **WHEN** 某条 API Key 触发 `HTTP 401`、`HTTP 402`、`HTTP 403` 或厂商账单余额耗尽错误
- **THEN** 系统 MUST 立即切换至下一健康候选，并将该 Key 标记为长冷却/耗尽态，在管理台健康视图中展示对应脱敏原因码

#### Scenario: 429 限流仅触发短退避冷却而不永久禁用
- **WHEN** 某条 API Key 触发 `HTTP 429` 或限流错误
- **THEN** 系统 MUST 立即切换至下一健康候选，并按上游 `Retry-After` 或有界指数短退避冷却原 Key，冷却期满后自动恢复可用，绝不永久禁用

#### Scenario: 纯客户端 400 参数错误不触发切换也不惩罚健康度
- **WHEN** 上游返回非限流/非余额类的语义错误（如 `HTTP 400` 上下文超长或参数非法）
- **THEN** 系统 MUST 立即返回安全错误，不盲目重试其他供应商，也不增加原供应商失败计数

### Requirement: 流式对话首包前无感故障转移与首包后切换禁令
对于流式生成式 UI 对话，系统 MUST 仅在首个内容增量输出给客户端之前执行透明故障转移；一旦已开始吐字，MUST 禁止中途切换至其他供应商。

#### Scenario: 首包前主供应商 402 透明切换至备用供应商
- **WHEN** 流式请求向 `P1` 供应商发起后在收到首个内容分片前即遭遇 `HTTP 402`、超时或连接中断
- **THEN** 系统 MUST 在当前请求内透明切换至 `P2` 健康供应商继续流式生成并正常返回完整 GenUI 流，用户无感知降级

#### Scenario: 首包发出后中断绝不拼接两家供应商输出
- **WHEN** 上游已输出部分内容分片后连接异常断开
- **THEN** 系统 MUST 停止当前流并按既有流式错误协议收口，绝不中途切换另一家供应商继续续写同一回答

### Requirement: 零重启版本化热同步、健康复位与 .env 基线回退
系统 SHALL 在管理员保存供应商或路由配置后，通过服务间鉴权通道将带单调递增 `revision` 的配置快照热同步至 Python AI 服务，支持手工复位熔断冷却，并在无启用数据库路线时回退至 `.env` 配置。

#### Scenario: 变更配置零重启热生效且防乱序覆盖
- **WHEN** 管理员保存新路由或轮换 API Key 并递增 `revision`
- **THEN** Java 控制面 MUST 推送快照至 Python 内部同步接口；Python MUST 拒绝低于当前版本号的旧快照，并原子切换内存路由表零重启生效

#### Scenario: Python 重启后自动重推恢复路由一致
- **WHEN** Python AI 服务独立重启导致内存快照版本归零
- **THEN** Java 侧在启动或后续交互检测到版本不一致时 MUST 自动重新同步最新权威快照，确保路由配置最终一致

#### Scenario: 管理员一键复位冷却态立即恢复节点
- **WHEN** 管理员在后台充值或更换密钥后点击重置某槽位或供应商的冷却/熔断状态
- **THEN** 系统 MUST 立即清空对应 Key 冷却与熔断计数并记录审计日志，下一次请求即可重新路由至该节点

#### Scenario: 数据库未启用配置时平滑回退 .env 基线
- **WHEN** 某能力槽位在数据库中无任何启用路线且允许 `.env` 回退
- **THEN** Python AI 服务 MUST 自动使用启动时 `.env` 中的既有配置，保证历史功能、离线脚本与现有 CI 测试零破坏
