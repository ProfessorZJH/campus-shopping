# 生产部署与安全加固蓝图（Production Deployment & Security Blueprint）

> 适用范围：校园智能导购及商品交易平台（多实例 Java Spring Boot + 单实例 Python `ai-service` + MySQL 8 + 双实例 Redis 7 + 可选七牛云私有桶）。本文档定义可落地的生产边缘代理、网络分段、启动安全门禁、零停机密钥轮换及备份迁移规程；上线核对表见 [生产部署核验清单](deployment-checklist.md)，Redis 故障语义见 [Redis 运行手册](REDIS-12-runbook.md)。

## 1. 生产安全拓扑与启动门禁

```mermaid
flowchart LR
    Client["浏览器客户端 (HTTPS Only)"] --> Edge["边缘 Nginx (TLS 1.3 + HSTS + 转发头清洗)"]
    Edge -->|"内网 HTTP/1.1 :8091"| App1["Java App 实例 A (prod)"]
    Edge -->|"内网 HTTP/1.1 :8091"| App2["Java App 实例 B (prod)"]
    App1 -->|"TLS VERIFY_IDENTITY"| MySQL[("MySQL 8 交易事实库")]
    App2 -->|"TLS VERIFY_IDENTITY"| MySQL
    App1 -->|"ACL + rediss://"| RedisSec[("redis-security (noeviction + AOF)")]
    App2 -->|"ACL + rediss://"| RedisSec
    App1 -->|"ACL + rediss://"| RedisCache[("redis-cache (allkeys-lru)")]
    App2 -->|"ACL + rediss://"| RedisCache
    App1 -->|"内网/TLS + AI_SERVICE_KEY"| AiSvc["Python ai-service (:8100)"]
    App2 -->|"内网/TLS + AI_SERVICE_KEY"| AiSvc
    AiSvc -->|"ACL + rediss://"| RedisCache
    App1 -.->|"HTTPS 302 签名跳转"| Qiniu["七牛私有桶 CDN (HTTPS)"]
```

### 1.1 `prod` 启动强制校验（Fail-Fast）

激活 `SPRING_PROFILES_ACTIVE=prod` 时，[ProductionSecurityGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/ProductionSecurityGuard.java) 在 Spring Bean 实例化前执行只读安全断言，任一不满足即拒绝启动且绝不在异常消息中打印连接串或密钥明文：

| 校验项               | 配置键 / 环境变量                                                                     | 生产强制要求                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 会话 Cookie 安全标志 | `SESSION_COOKIE_SECURE` / `server.servlet.session.cookie.secure`                      | 必须为 `true`（配合 `HttpOnly=true`、`SameSite=Lax`）                                                                                                                                                                    |
| MySQL 身份验证 TLS   | `DB_URL` / `spring.datasource.url`                                                    | 单主机地址，必须显式包含 `sslMode=VERIFY_IDENTITY`，严禁 `allowPublicKeyRetrieval=true` 或混用 `useSSL`/`requireSSL`                                                                                                     |
| 双 Redis 启用与认证  | `REDIS_ENABLED`、`REDIS_SECURITY_PASSWORD`、`REDIS_CACHE_PASSWORD`、`REDIS_NAMESPACE` | 必须启用 Redis、双实例均配置非空密码、命名空间非空且禁止使用 `cs:dev`；[application-prod.yml](../../campus-shopping-app/src/main/resources/application-prod.yml) 默认开启 `campus.redis.require-separate-instances=true` |
| 受控管理员初始化     | `BOOTSTRAP_ADMIN`、`ADMIN_PASSWORD`                                                   | 当 `BOOTSTRAP_ADMIN=true` 时，初始密码至少 12 位（新建管理员在 `AdminBootstrap` 要求至少 16 位）、覆盖大小写/数字/符号中至少 3 类字符且不得为弱口令占位符                                                                |
| AI 共享服务密钥      | `AI_SERVICE_KEY` / `campus.ai.service-key`                                            | 配置 AI 服务时必须提供至少 24 位、不少于 6 个不同字符、非占位符（拒绝 `changeme`/`test`/`dev-key` 等）的高熵随机密钥                                                                                                     |
| AI 服务传输层加密    | `AI_SERVICE_URL`、`campus.security.require-tls-ai`                                    | 始终禁止 `*`/`0.0.0.0`/`[::]` 通配地址及内嵌凭据；跨主机/跨可用区部署须设 `CAMPUS_SECURITY_REQUIRE_TLS_AI=true`，强制非回环地址使用 `https://`                                                                           |

---

## 2. 边缘 Nginx TLS 1.3 反向代理与安全响应头

### 2.1 关键边界原则

1. **可信转发头清洗（防 IP 伪造绕过限流）**：[PublicAntiCrawlerFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/PublicAntiCrawlerFilter.java) 与 [AuthenticationRateFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/AuthenticationRateFilter.java) 仅读取 `request.getRemoteAddr()`，绝不直接读取客户端可伪造的 `X-Forwarded-For`。生产在边缘 Nginx 必须用对端真实套接字地址 `$remote_addr` **覆盖** `X-Forwarded-For` 并清空 `Forwarded` 头，再于受保护内网中的 Java 实例显式注入 `FORWARD_HEADERS_STRATEGY=framework`；若无边缘代理清洗，保持 [application-prod.yml](../../campus-shopping-app/src/main/resources/application-prod.yml) 默认的 `none`。
2. **SSE 实时流零缓冲**：AI 对话流 `/api/v1/ai/chat/stream`（契约见 [流式协议](../api/streaming.md)）与订单/履约实时事件流 `/api/v1/events/stream`（及兼容边缘路由 `/api/v1/realtime/events`）必须关闭代理缓冲、缓存与压缩；应用层已在 [application.yml](../../campus-shopping-app/src/main/resources/application.yml) 排除 `text/event-stream` 压缩。
3. **响应头职责不冲突**：[SessionSecurityConfig.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SessionSecurityConfig.java) 统一输出 `Content-Security-Policy`、`Permissions-Policy`、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Resource-Policy: same-origin`、`Referrer-Policy: strict-origin-when-cross-origin` 与 `X-Content-Type-Options: nosniff`；Nginx 负责 TLS 终止与 `Strict-Transport-Security`（HSTS），不要在 Nginx 重复覆盖 `Content-Security-Policy`，以免破坏七牛下载域名白名单（见 [七牛图片配置](QINIU-IMAGES.md)）。

### 2.2 Nginx 生产参考配置

```nginx
upstream campus_java_backend {
    server 10.20.10.11:8091 max_fails=3 fail_timeout=10s;
    server 10.20.10.12:8091 max_fails=3 fail_timeout=10s;
    keepalive 64;
}

server {
    listen 80;
    listen [::]:80;
    server_name shop.campus.example.edu.cn;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name shop.campus.example.edu.cn;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols       TLSv1.3 TLSv1.2;
    ssl_prefer_server_ciphers off;
    ssl_session_timeout 1d;
    ssl_session_cache   shared:CampusTLS:10m;
    ssl_session_tickets off;

    server_tokens off;
    # 与 application.yml 中 spring.servlet.multipart.max-request-size=3MB 对齐
    client_max_body_size 3m;

    # HSTS 仅在 HTTPS 入口声明
    add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;

    # 清洗所有外部可伪造转发头：强制用真实 TCP 对端覆盖，并清空 RFC 7239 Forwarded 头。
    # 注意：Nginx 中一旦子 location 定义任意 proxy_set_header 就会整体覆盖 server 级继承，
    # 因此将 Connection "" 统一保留在 server 级，确保所有 location 均完整继承清洗规则。
    proxy_http_version 1.1;
    proxy_set_header Connection        "";
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host  $host;
    proxy_set_header X-Forwarded-Port  $server_port;
    proxy_set_header Forwarded         "";

    # AI 流式问答与实时通知 SSE 专用无缓冲通道
    location ~ ^/api/v1/(ai/chat/stream|events/stream|realtime/events)$ {
        proxy_pass http://campus_java_backend;

        proxy_buffering off;
        proxy_cache off;
        gzip off;
        chunked_transfer_encoding on;
        # 子 location 定义 add_header 会覆盖 server 级 add_header，必须显式重申 HSTS
        add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
        add_header X-Accel-Buffering "no" always;

        # 覆盖 RealtimeEventEndpoint 300s 与 AiStreamEndpoint 120s 超时窗口
        proxy_connect_timeout 5s;
        proxy_send_timeout    330s;
        proxy_read_timeout    330s;
    }

    location / {
        proxy_pass http://campus_java_backend;
        proxy_connect_timeout 5s;
        proxy_send_timeout    30s;
        proxy_read_timeout    65s;
    }
}
```

---

## 3. 双 Redis 网络分段与 MySQL 最小权限

### 3.1 双 Redis 物理与网络分段（`redis-security` vs `redis-cache`）

依据 [SDD-12](../specs/SDD-REDIS-12.md) 与 [RedisInfrastructureConfig.java](../../campus-shopping-infrastructure/src/main/java/cn/bugstack/ai/infrastructure/redis/RedisInfrastructureConfig.java)，生产必须部署两套物理隔离的 Redis 实例（参考容器编排基线 [compose.yml](../../compose.yml)）：

| 维度           | `redis-security`（安全状态面）                                                                                                                                                                            | `redis-cache`（展示缓存与协同面）                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 承载状态       | Spring Session、CSRF、登录/注册/AI/核销配额（[ProtectedQuotaFilter.java](../../campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http/ProtectedQuotaFilter.java)）、自提 6 位核销码、IP 封禁盒 | 商品/商户版本化读缓存、热销榜/共购矩阵、浏览足迹、SSE `RTopic` 广播、Python AI 并发信号量 |
| 淘汰与持久化   | `maxmemory-policy noeviction` + `appendonly yes` + `appendfsync everysec`                                                                                                                                 | `maxmemory-policy allkeys-lru` + 关闭 RDB/AOF 落盘                                        |
| 网络安全组 ACL | **仅允许 Java App 子网访问**（严禁 `ai-service` 或公网连入）                                                                                                                                              | 允许 Java App 子网与 `ai-service` 子网访问（严禁公网连入）                                |
| 跨主机传输     | 强制 `rediss://` TLS（非内网地址使用明文 `redis://` 会被 `RedisInfrastructureConfig` 直接拦截）                                                                                                           | 强制 `rediss://` TLS                                                                      |
| 故障退化行为   | 认证/写配额返回 `503` 拒绝绕过；公开浏览降级至单实例 `10,000` 键上限的本地滑窗限流                                                                                                                        | 读缓存自动回源 MySQL；实时事件退回单机分发                                                |

Redis 7 最小权限 ACL 配置示例（禁用 `FLUSHDB`、`FLUSHALL`、`KEYS`、`CONFIG`、`DEBUG` 等高危指令）：

```text
# 在 redis-security 上执行（禁用 default 账号，创建专用账号）
ACL SETUSER default off
ACL SETUSER campus_sec on ><REDIS_SECURITY_ACL_SECRET> ~cs:prod:* &* +@all -@dangerous -flushdb -flushall -keys -config -debug -shutdown

# 在 redis-cache 上执行
ACL SETUSER default off
ACL SETUSER campus_cache on ><REDIS_CACHE_ACL_SECRET> ~cs:prod:* &cs:prod:* +@all -@dangerous -flushdb -flushall -keys -config -debug -shutdown
```

对应 Java 环境变量注入 `REDIS_NAMESPACE=cs:prod`、`campus.redis.security-username=campus_sec`、`campus.redis.cache-username=campus_cache`。

### 3.2 MySQL 8 强制 TLS 与读写/迁移账号分离

1. **服务端 TLS 与客户端双向核验**：MySQL 开启服务端证书并配置 `require_secure_transport=ON`；Java `DB_URL` 固定：
   ```text
   jdbc:mysql://mysql-prod.internal:3306/campus_shopping?sslMode=VERIFY_IDENTITY&trustCertificateKeyStoreUrl=file:/etc/campus/tls/mysql-truststore.p12&trustCertificateKeyStoreType=PKCS12&trustCertificateKeyStorePassword=<TRUSTSTORE_SECRET>&serverTimezone=UTC&characterEncoding=utf8
   ```
2. **账号职责最小化（禁止运行态持有 DDL 权限）**：
   - 应用运行态账号 `campus_app`（日常 `DB_USERNAME`）：仅授予业务库 DML 权限，杜绝越权删表或结构篡改：
     ```sql
     CREATE USER 'campus_app'@'10.20.10.%' IDENTIFIED BY '<DB_APP_SECRET>' REQUIRE SSL;
     GRANT SELECT, INSERT, UPDATE, DELETE ON campus_shopping.* TO 'campus_app'@'10.20.10.%';
     ```
   - 维护窗口迁移账号 `campus_migrator`（仅在执行 [migrate-database.py](../../scripts/migrate-database.py) 时临时启用）：
     ```sql
     CREATE USER 'campus_migrator'@'10.20.99.%' IDENTIFIED BY '<DB_MIGRATOR_SECRET>' REQUIRE SSL;
     GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES, LOCK TABLES
         ON campus_shopping.* TO 'campus_migrator'@'10.20.99.%';
     ```

---

## 4. 密钥托管与零停机轮换规程

所有敏感配置（字段清单以 [.env.example](../../.env.example) 为准）统一由 KMS / Vault / Kubernetes SealedSecret / systemd `LoadCredential` 注入进程环境，严禁写入镜像层、Git 仓库、命令行参数或应用日志。建议每 90 天及人员变动后按下列零停机流程轮换：

### 4.1 Redis 7 ACL 密码零停机轮换（双密码重叠法）

Redis 7 原生支持同一 ACL 用户同时挂载多个有效密码，轮换全程零连接中断、零会话丢失：

1. **追加新密码**：分别在 `redis-security` 与 `redis-cache` 执行 `ACL SETUSER campus_sec ><NEW_REDIS_SEC_SECRET>`（注意保留原密码，不执行 `resetpass`）。
2. **滚动更新消费端**：依次更新 `ai-service`（`AI_REDIS_PASSWORD`）与各台 Java 实例（`REDIS_SECURITY_PASSWORD`、`REDIS_CACHE_PASSWORD`），逐台等待 `/api/v1/categories` 健康检查返回 `"code":"0000"` 后再切换下一台。
3. **摘除旧密码**：确认所有旧实例下线且无 `NOAUTH` 告警后，执行 `ACL SETUSER campus_sec <<OLD_REDIS_SEC_SECRET>` 移除旧口令并持久化 `ACL SAVE`。

### 4.2 七牛云对象存储密钥零停机轮换（主备 AK/SK 切换法）

七牛账号支持同时启用两对 AccessKey/SecretKey（详见 [七牛图片配置](QINIU-IMAGES.md)）：

1. 在七牛云控制台“密钥管理”创建第二对密钥（`AK_NEW` / `SK_NEW`），保持原密钥（`AK_OLD` / `SK_OLD`）处于启用状态，使已签发且尚在 300s 有效期（`QINIU_SIGNATURE_TTL_SECONDS=300`）内的私有桶下载链接继续有效。
2. 滚动重启 Java 实例并注入新的 `QINIU_ACCESS_KEY` 与 `QINIU_SECRET_KEY`。
3. 抽检商户上传与 `/media/qiniu/{uuid}.png` 的 `302` 签名跳转正常后，等待至少 **10 分钟**（大于 2 倍签名 TTL），在七牛控制台停用并删除 `AK_OLD`。

### 4.3 `AI_SERVICE_KEY` 零停机交易不中断轮换

Java 与单实例 `ai-service` 通过 `AI_SERVICE_KEY`（至少 24 位高熵密钥）认证内部网关调用；普通浏览、加购、下单、支付与核销不依赖 `ai-service`：

1. **择机排空在途 AI 回合**：在低峰窗口暂停向 `ai-service` 发起新的知识索引任务，观察活跃会话租约（`ai_conversation.turn_expires_at`，上限 600s）与共享执行许可（180s）自然排空。
2. **更新 `ai-service` 与滚动切换 Java**：将新 `AI_SERVICE_KEY` 注入 `ai-service` 重启（秒级就绪 `/health`），紧接着滚动重启各 Java 实例注入同一新 `AI_SERVICE_KEY`。切换窗口内商品浏览与交易全链路保持 100% 在线，偶发 AI 请求按内置降级策略安全提示稍后重试。
3. **联调核验**：调用受保护 AI 问答接口确认新密钥鉴权及召回链路恢复正常。

---

## 5. MySQL 自动化备份、隔离恢复演练与零停机迁移清单

### 5.1 自动化逻辑备份与 Binlog 归档

1. **服务端开启时间点恢复基础**：MySQL 启用 `log_bin`、`binlog_format=ROW`、`gtid_mode=ON`、`enforce_gtid_consistency=ON`，Binlog 实时同步至异机对象存储。
2. **每日定时一致性快照**（低峰执行，使用只读备份账号 `campus_backup`，输出流式加密落入异机冷备桶，本地不留明文副本）：
   ```bash
   STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
   OUT="/var/backups/campus/campus_shopping_${STAMP}.sql.gz"
   mysqldump --defaults-extra-file=/run/credentials/mysql-backup.cnf \
     --host=mysql-prod.internal --port=3306 --ssl-mode=VERIFY_IDENTITY \
     --single-transaction --quick --routines --triggers --events --hex-blob \
     --set-gtid-purged=OFF campus_shopping | gzip -9 > "${OUT}"
   sha256sum "${OUT}" > "${OUT}.sha256"
   ```
3. **保留策略**：每日快照保留 14 天、每周日快照保留 8 周、每月首日快照保留 12 个月；备份失败或体积突变超过 30% 立即触发告警。

### 5.2 周期性隔离恢复演练（每双周 / 大版本发布前必做）

备份未演练等同于无备份。恢复演练**严禁连接任何在运行业务库**，必须在完全隔离的临时 MySQL 实例上执行：

1. 校验备份包 `.sha256` 摘要，导入全新隔离 MySQL 实例 `campus_restore_drill`。
2. 运行迁移契约核验，确认历史迁移表与结构指纹无漂移（细节见 [数据库迁移说明](../database/migrations/README.md)）：
   ```bash
   python scripts/migrate-database.py --host 127.0.0.1 --port <DRILL_PORT> --database campus_restore_drill --check
   ```
3. 执行核心账务与库存不变量 SQL 核查（结果必须全部为 `0`）：
   ```sql
   SELECT COUNT(*) AS invalid_order_items FROM trd_order_item WHERE unit_price_cent <= 0 OR quantity NOT BETWEEN 1 AND 99;
   SELECT COUNT(*) AS invalid_payments FROM trd_payment WHERE amount_cent <= 0;
   SELECT COUNT(*) AS invalid_refunds FROM trd_refund WHERE amount_cent <= 0;
   SELECT COUNT(*) AS negative_stock FROM inv_stock_balance WHERE on_hand < 0 OR reserved < 0 OR reserved > on_hand;
   ```
4. 以 `DB_INIT_MODE=never` 启动单台隔离验证 Java 实例，确认 [SchemaVersionGuard.java](../../campus-shopping-app/src/main/java/cn/bugstack/ai/config/SchemaVersionGuard.java) 校验通过，记录实测 RTO/RPO 并销毁临时实例。

### 5.3 Expand-Contract（扩展-收缩）数据库变更检查清单

应用运行态固定 `DB_INIT_MODE=never`，启动仅由 `SchemaVersionGuard` 只读核对版本与 SHA-256 校验和，绝不在启动时自动执行 DDL；已发布迁移文件禁止修改，新增迁移须先运行 [schema_contract.py](../../scripts/schema_contract.py) 更新构建清单并在隔离库重放验证。

由于 MySQL DDL 会触发隐式提交且 `SchemaVersionGuard` 强校验最新迁移清单，生产结构演进须拆分为向后兼容的四阶段：

- [ ] **阶段 1 · Expand（兼容扩展）**：仅新增可空列、带默认值的扩展列、新表或并发友好索引（避免重命名列、修改列类型或新增非空无默认值约束）；在隔离副本库验证 `python scripts/schema_contract.py --check` 与 `python scripts/migrate-database.py` 耗时及元数据锁（MDL）影响。
- [ ] **阶段 2 · 维护窗口显式迁移与双写/兼容发布**：
  1. 完成目标库全量快照与前置脏数据核查（见 [数据库迁移说明](../database/migrations/README.md)）；若涉及会话租约（`turn_token`/`turn_expires_at`）或信号量协议变更，先排空旧实例在途请求，**严禁混跑两套租约语义的实例**；
  2. 使用 `campus_migrator` 执行 `python scripts/migrate-database.py --host <HOST> --port 3306 --database campus_shopping --ssl-ca /etc/campus/tls/mysql-ca.pem --ssl-verify-identity` 及 `--check`；
  3. 滚动部署兼容新旧结构的新版 Java 实例，通过 `SchemaVersionGuard` 启动核验并观察核心交易指标。
- [ ] **阶段 3 · Backfill（幂等小批回填）**：若需补齐历史行数据，通过幂等分批任务在短事务内推进，禁止长事务锁表或修改历史成交快照金额。
- [ ] **阶段 4 · Contract（安全收缩）**：确认旧版代码已无回滚需求且全量流量稳定运行至少一个完整发布周期后，再以独立的新迁移版本号移除废弃列或旧索引。
