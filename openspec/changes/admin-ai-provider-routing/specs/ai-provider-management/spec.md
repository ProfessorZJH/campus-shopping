# Spec Delta

## Purpose

为平台管理员提供 OpenAI 兼容 AI 供应商与单供应商多加密 API Key 池的后台管理、在线连通性测速、安全脱敏与审计治理能力，取代仅靠静态环境变量维护单一上游凭据的运维模式。

## ADDED Requirements

### Requirement: 平台管理员独占供应商管理与审计权限
所有 AI 供应商、API Key 池及探活管理接口 MUST 仅允许已认证的平台管理员调用，且每次变更操作 MUST 校验 CSRF 并写入脱敏审计记录，绝不在审计明细中记录明文 API Key。

#### Scenario: 非管理员或匿名调用被拒绝
- **WHEN** 匿名用户、普通消费者或普通商户店主请求任一 `/api/v1/admin/ai/**` 接口
- **THEN** 系统 MUST 返回未登录（HTTP 401）或越权拒绝（HTTP 403 / 业务码无权限），不泄露任何供应商配置或脱敏密钥信息

#### Scenario: 管理员变更写入脱敏审计日志
- **WHEN** 平台管理员新增供应商、追加或轮换 API Key、修改启停状态或删除供应商
- **THEN** 系统 MUST 在 `sys_audit` 中追加对应操作记录，明细仅包含供应商 ID、名称或脱敏掩码，绝不包含明文密钥

### Requirement: 供应商与单供应商多加密 Key 池生命周期管理
系统 SHALL 支持平台管理员创建、查询、更新、启停和删除 OpenAI 兼容协议供应商，并支持在同一供应商下维护多条带权重与独立状态的 API Key；明文 API Key MUST 以 AES-256-GCM 加密存储且写入后永不回显。

#### Scenario: 使用预设创建供应商并附带初始 Key
- **WHEN** 平台管理员基于内置预设（如 DeepSeek、通义千问、硅基流动、OpenRouter、OpenAI、Gemini OpenAI 兼容或自定义）提交合法 HTTPS Base URL 与明文 API Key
- **THEN** 系统 MUST 加密落库该供应商与初始 Key，并在返回结果及后续查询中仅展示脱敏掩码（如 `sk-****a1b2`）及 `hasKey=true`，绝不返回明文密钥

#### Scenario: 单供应商下追加、轮换与禁用多条 API Key
- **WHEN** 平台管理员为已存在的供应商新增第二条备用 Key、调整权重、轮换某条 Key 的密钥或停用指定 Key
- **THEN** 系统 MUST 独立持久化每条 Key 的密文、权重与状态，且更新供应商基础信息而未提交新密钥时 MUST 保持既有密文不变

#### Scenario: 删除仍被活跃路由引用的供应商时受保护
- **WHEN** 平台管理员尝试删除仍被启用的路由目标引用的供应商
- **THEN** 系统 MUST 拒绝删除并返回明确业务错误提示先解除或停用关联路由，避免悬空路由引用

### Requirement: 外部出站地址与代理 SSRF 防护
系统 MUST 在保存供应商及执行在线探活前强制校验 Base URL 与可选 Egress Proxy URL，禁止内联凭据、查询参数、路径穿越、非受信任明文 HTTP 及内网/云元数据地址。

#### Scenario: 拒绝非法或高危 SSRF 目标地址
- **WHEN** 管理员提交指向云元数据地址（如 `169.254.169.254`）、内嵌账号密码的 URL 或非回环/非白名单明文 `http://` 的 Base URL
- **THEN** 系统 MUST 拒绝保存或探活并返回参数校验错误，绝不向外发起任何网络请求

### Requirement: 在线连通性探活与首字延迟测速
系统 SHALL 提供受管理员鉴权的在线探活能力，允许对草稿配置或已保存的指定供应商/Key 按目标能力（对话、向量、识图、精排）发起最小载荷探测并返回脱敏测速结果。

#### Scenario: 探活成功返回首字延迟与耗时
- **WHEN** 管理员对已保存或草稿阶段的合法供应商与模型触发在线探活
- **THEN** 系统 MUST 向目标端点发送有界最小探测请求并返回 `{ok: true, httpStatus, ttftMs, totalMs}`，且不污染线上路由熔断计数器

#### Scenario: 探活失败返回脱敏错误分类
- **WHEN** 探活目标返回 `HTTP 401`、`HTTP 402`、`HTTP 429`、连接超时或非 JSON HTML 页面
- **THEN** 系统 MUST 返回 `{ok: false, httpStatus, errorCategory, safeMessage}` 且绝不回显原始下游异常正文或密钥内容
