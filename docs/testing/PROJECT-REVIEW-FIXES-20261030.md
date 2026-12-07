# 项目审查问题修复与隔离复验

日期：2026-10-30。以 GitHub `main` 提交 `37124d0a114a0d79611528c69684276c1685f7e2` 为起点，在独立工作树修改；原始失败现象和边界保留在[审查报告](../architecture/PROJECT-REVIEW-20261030.md)。本轮没有迁移或连接既有业务数据库，没有调用远程模型或 Milvus。

## 修复内容

| 原编号 | 改动 | 修复验证 |
| --- | --- | --- |
| R01 | 商品命令仓储在锁定主记录后，以 `FOR UPDATE` 读取 SKU；保存前的现有 SKU 集合也用当前读，避免等待锁后把旧快照价格写回。 | 改价 1000→2000 分与下架并发后，最终价格仍为 2000 分、SKU 版本为 1。 |
| R02 | 接受邀请时拒绝覆盖任何 ACTIVE 成员角色；首次接受后取消同一商户、同一目标账号的其他待接受邀请。 | 受限角色仍只有 `product.read`，第二封邀请返回状态冲突，库存权限仍拒绝。 |
| R03 | `prod` 关闭框架转发头解析，登录限流使用实际连接对端；运行手册补充可信代理、Secure Cookie 和入口限流要求。 | 同一回环来源触发限流后，改变客户端 `X-Forwarded-For` 的 32 次请求仍全部收到 429。此项只验证回环上的生产配置，未部署代理集群。 |
| R04 | 购物车写入先取得用户闸门，再用完整 `FOR UPDATE` 查询计数；展示列表不再承担容量判断。 | 并发插入第 100 行后，另一加购返回 `T0006`；数据库和列表均为 100 行。 |
| R05 | 提案确认在商品锁之后读取并锁定当前库存行；展示库存查询保持只读快照。 | 并发预占使可售数归零后，确认返回 `I0001`，未写入购物车。 |
| R06、S01 | 移除工作台成员关系及商户店员列表的静默 `LIMIT 100`；现有工作台商户加载仍按每批 100 条执行。 | 105 个有效成员关系和 105 个商户均返回；同店 103 名成员均返回。当前 API 仍返回完整列表，未做大规模负载测试。 |
| S02 | 工作台自定义角色权限改为 Identity 仓储的一条批量联表查询，Owner/Clerk 固定权限由领域服务一次组装；单商户敏感操作仍走当前成员实时复权。 | 101 商户单元测试验证一次批量能力调用，真实 MySQL 探针验证自定义角色的 `product.read` 权限和 105 个工作台权限集合。未做吞吐基准测试。 |
| R07 | 完整解析阿拉伯数字和中文十、百、千、万数词；多项数量、非整数和超出 1–99 的数量要求澄清，不再默认推荐 1 件。 | “十二瓶”推荐 12 件，“二十瓶”解析 20；“100瓶”等输入不产生推荐。 |
| R08 | 先校验候选模型回答再赋值；异常时丢弃候选正文和候选推荐，使用确定性的本地结果。 | 模型替身返回 8001 字符时，模式为 `LOCAL_FALLBACK`，回答为 38 字的本地内容。 |
| S03 | 浏览器契约测试改为 `legacy/current` 两个独立矩阵 Job，`fail-fast: false`；新版脚本逐个运行并累计失败，各 Job 即使测试失败仍执行证据上传步骤。 | Workflow YAML 已解析检查；这次没有触发 GitHub Actions 远端运行。 |
| S04 | Case 层的备货、退款裁决及售后服务锁定入口改为语义明确的方法，HTTP 接口字段不变。 | 原有 Java 交易测试和真实 HTTP 检查通过。 |

## 验证结果

- 隔离全栈结果（`docs/testing/evidence/project-review-20261030/fixed-baseline.json`，已归档于 tag `archive/evidence-pre-20261202`）：全新 MySQL 8.0.31，Maven `clean verify` 181 项通过、0 失败、0 跳过；真实 HTTP 173 项、严格响应 117 份、真实浏览器 8 项通过。构建源文件与当前生产源码一致，临时数据库已清理。AI 路径为本地检索。
- 修复模式探针（`docs/testing/evidence/project-review-20261030/fixed-probes.json`，已归档于 tag `archive/evidence-pre-20261202`）：10 项均为 `FIXED`，含受控数据库锁等待、真实 Spring HTTP、101+ 列表和 Python 模型替身；使用新的临时数据库，已清理。命令：`python -X utf8 -B scripts/probe-project-review.py --expect-fixed --mysql-bin <MySQL bin> --jar <已验证 JAR> --output <结果路径>`。
- Python 单测（`docs/testing/evidence/project-review-20261030/fixed-python-summary.json`，已归档于 tag `archive/evidence-pre-20261202`）：44 项通过。本地浏览器契约测试（`docs/testing/evidence/project-review-20261030/fixed-browser-contract-summary.json`，已归档于 tag `archive/evidence-pre-20261202`）：旧版及新版共 7 个脚本、70 项检查通过，后端为明确标记的接口替身。Java 可读性、DDD 静态边界与前端格式检查通过；Workflow YAML 解析通过。

未运行远端 GitHub Actions、Docker/Compose、真实 NVIDIA/讯飞/Milvus、生产代理部署或性能测试。原审查报告的 8 项 `REPRODUCED` 是修复前证据，不应与本轮 `FIXED` 混为一次验收。
