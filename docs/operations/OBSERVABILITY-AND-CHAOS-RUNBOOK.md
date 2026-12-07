# 可观测性、审计查询与压测混沌运维手册

> 适用范围：校园智能导购及商品交易平台 Java 服务（零外部指标代理依赖）。
> 关联文档：[R1 运维手册](R1-runbook.md)、[Redis-12 运维手册](REDIS-12-runbook.md)、[审计只写缺口评估](../architecture/audit-trail-gap-20261112.md)、[HTTP API 契约](../api/http-api.md)。

## 1. W3C 分布式链路追踪（`traceparent`）与日志关联

入口过滤器 `RequestCorrelationFilter`（最高优先级）在每个 HTTP 请求进入时执行以下规则：

1. **服务端可信请求号**：始终由服务端生成全新 UUID 写入 MDC `requestId` 与响应头 `X-Request-ID`，绝不信任调用方提交的 `X-Request-ID`。
2. **W3C `traceparent` 严格校验**：仅接受匹配 `^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$` 且 `trace-id`、`parent-id` 均非全零的入站请求头；非法或缺失时由服务端自动生成新的 128-bit `traceId`。
3. **本地子 Span 生成**：每次请求均生成新的非零 64-bit `spanId`，写入 MDC（`traceId`、`spanId`、`traceparent`）并回写响应头 `traceparent`，请求结束时在 `finally` 中完整恢复/清理 MDC，避免线程池串号。
4. **日志格式**（`logback-spring.xml`）：

```text
2026-11-12T10:15:30.123 INFO  [http-nio-8091-exec-1] requestId=<uuid> traceId=<32hex> spanId=<16hex> c.b.a.t.h.OrderController - ...
```

故障排查命令：先从浏览器/网关响应头取 `traceparent` 中的 32 位 `traceId`，再在控制台或日志聚合系统中按 `traceId=<32hex>` 串联全链路日志。

## 2. 进程内指标采集与 Prometheus 抓取

指标中心 `ObservabilityMetricsRegistry` 不引入任何外部重型代理，具备以下保护边界：

- **高基数防爆**：URL 中的 UUID、数字与动态实体 ID 均自动折叠为 `{id}`（如 `/api/v1/products/{id}`），路由桶上限 128 个，超出部分归并至 `/_other`。
- **低竞争分位统计**：每条归一化路由维护 512 采样点的无锁环形缓冲区（`AtomicLongArray`），实时计算 `avg`、`P50`、`P95`、`P99`、`max` 毫秒延迟以及 `2xx`/`4xx`/`5xx` 分布与在途请求数。
- **JVM 运行态**：通过标准 JMX Bean 采集堆/非堆内存、存活与峰值线程数、累计 GC 次数/耗时及运行时长。

### 2.1 管理员接口清单（严禁匿名放行）

| 端点 | 返回格式 | 权限要求 | 说明 |
|---|---|---|---|
| `GET /api/v1/admin/observability/snapshot` | `Response<ObservabilitySnapshotResponseDTO>` | `PLATFORM_ADMIN` | 管理后台 JSON 指标快照（已纳入 [OpenAPI](../api/openapi.json)） |
| `GET /api/v1/admin/observability/metrics` | `text/plain; version=0.0.4; charset=utf-8` | `PLATFORM_ADMIN` | Prometheus 文本抓取端点，响应附 `Cache-Control: no-store` |

Prometheus 暴露的核心指标族：

- `campus_http_requests_total{method,route,status_class}`
- `campus_http_request_duration_ms{method,route,quantile="0.5|0.95|0.99"}`
- `campus_http_inflight_requests`
- `campus_jvm_memory_used_bytes{area="heap|nonheap"}` / `campus_jvm_memory_max_bytes{area="heap"}`
- `campus_jvm_threads_live` / `campus_jvm_gc_count_total` / `campus_jvm_gc_time_ms_total` / `campus_uptime_seconds`

### 2.2 管理员登录并拉取快照示例

```bash
# 1. 先获取 CSRF 与会话 Cookie（凭据通过本地环境变量传入，严禁写入日志或仓库）
curl -sS -c var/verify/admin.cookies http://127.0.0.1:8091/api/v1/auth/csrf
# 2. 登录平台管理员后拉取 Prometheus 指标
curl -sS -b var/verify/admin.cookies http://127.0.0.1:8091/api/v1/admin/observability/metrics
```

## 3. 只读审计日志查询（关闭 `sys_audit` 只写缺口）

审计表 `sys_audit` 严格保持只追加（无 `UPDATE`/`DELETE`）。只读查询通过以下两条游标分页接口开放：

1. **平台全局审计**：`GET /api/v1/admin/audit-logs`
   - 权限：必须通过 `IAccessService.requireAdmin(actor)` 实时数据库复权。
   - 范围：可查看全部记录（含 `merchant_id IS NULL` 的平台级动作），可选筛选 `merchantId`、`action`、`targetId`、`from`、`to`、`cursor`、`size`（1～100，默认 20）。
2. **商户隔离审计**：`GET /api/v1/merchants/{merchantId}/audit-logs`
   - 权限：仅限该商户持有非可转授 `team.manage` 权限的活跃 Owner（只读查询不加行锁）。
   - 隔离：`merchantId` 仅取自 URL 路径，永不信任请求参数，且领域层二次过滤确保绝不返回 `merchant_id IS NULL` 或其他商户记录。
3. **游标与合规脱敏**：
   - 严格按 `created_at DESC, id DESC` 排序，游标格式为 `epochMillis_id`，非法游标一律返回业务码 `0002`（`ILLEGAL_PARAMETER`）。
   - 返回前执行确定性脱敏：屏蔽 11 位手机号（`138****5678`）、邮箱地址、`Bearer` / `sk-` 令牌与 `password/secret/api_key` 键值，并安全截断至 500 字符以内。

## 4. 负载压测与混沌 SLO 验证工具

脚本位置：[benchmark-load-chaos.py](../../scripts/benchmark-load-chaos.py)（纯 Python 标准库实现，结果默认仅输出至 `var/verify/`）。

### 4.1 离线自检（无需启动 MySQL/Redis/Java）

```bash
python scripts/benchmark-load-chaos.py --self-test
```

自检会拉起本地临时多线程 HTTP 服务，同时验证：
- 并发压测与 `traceparent-fuzz` 场景下 100% W3C `traceparent` 合法回传；
- 故障注入后（50% 503 + 人为延迟）SLO 违约告警准确触发。

### 4.2 计划预览与线上/预发压测命令

```bash
# 预览压测计划（不发网络请求）
python scripts/benchmark-load-chaos.py --dry-run --scenario mixed --concurrency 16 --duration 30

# 对运行中的本机 Java 实例执行公开商品+发现页 SLO 压测并校验 traceparent
python scripts/benchmark-load-chaos.py \
  --base-url http://127.0.0.1:8091 \
  --scenario public-catalog,discovery-home \
  --concurrency 16 \
  --duration 30 \
  --slo-p95-ms 300 \
  --slo-p99-ms 800 \
  --slo-max-error-rate 0.01 \
  --verify-traceparent

# 混沌扰动验证（非法 traceparent 注入 / 突发流量尖刺 / 极端紧缩超时预算）
python scripts/benchmark-load-chaos.py \
  --base-url http://127.0.0.1:8091 \
  --scenario public-catalog \
  --chaos-mode traceparent-fuzz \
  --concurrency 8 \
  --duration 15 \
  --verify-traceparent
```

### 4.3 建议 SLO 告警阈值与应急动作

| 指标 | 建议阈值 | 排查与处置动作 |
|---|---|---|
| 公开读接口 P95 / P99 | `<= 300ms` / `<= 800ms` | 查 `/api/v1/admin/observability/snapshot` 定位高延迟路由与 GC 耗时，结合 `REDIS-12` 核查展示缓存回源率 |
| 全站 5xx 错误率 | `< 1%`（核心交易 `< 0.2%`） | 按 `traceId` 检索 `ERROR` 日志，核查 MySQL 连接池、Redis 连通性与下游 AI 超时 |
| JVM 堆内存使用率 | `< 85%` 持续 5 分钟 | 核对 `heapUsedBytes / heapMaxBytes` 与 `gcTimeMs` 增长斜率，检查是否存在大对象滞留 |
| 在途请求数 | 持续高于容器线程池 80% | 检查慢 SQL、AI 同步超时或上游流量突刺，必要时启用入口限流保护 |
