# PR #15 审查修复与完整验收（2026-10-31）

基线9a58a4f，针对Review提出的组合规格遗漏、RAG正文被商品模板覆盖及推荐来源歧义整改。目标是不放宽规格约束，同时保留服务知识问答；公开API、数据库和交易确认事务不变。前端登录态、订单异步、购物车并发问题不在本PR范围，不声称已修复。

## 修改及回归标准

1. 规格解析逐项消费已知规格、数字单位及未知属性，保留未消费的明确属性后缀；不因包含已知词而跳过未知词。冻结共享契约从19扩为26条，覆盖“标准装大杯/大杯标准装/500ml蓝色/标准装磨砂”，以及500ml+蓝色、标准装+黑色实际可满足的正向组合。Python真实FastAPI及Java最终提案规则分别验证。
2. Python与Java使用一致的服务知识问答规则；退款等服务主题及“怎么/流程”等问答表达走知识路径、不产生购买提案。Java还覆盖“非空quotes+空recommendations+有依据正文”的回归，不单凭报价命中重建商品文案。授权指纹、引用正文及提交前复验保留。该语法不承诺理解任意混合意图；购买请求仍受规格、数量、预算与库存限制。
3. 模型空/全部无效推荐、实际采用本地候选时，明确LOCAL_FALLBACK及原因；纯知识问答没有商品候选不因此降级。分别覆盖本地、有效模型、空模型、故障模型。LLM均为明确替身，非真实供应商效果结论。
4. 按用户明确决定采用个人仓库模式：审批数0，不强制独立审核/CODEOWNER。GitHub协作者读回只有ProfessorZJH（同时为PR作者）。最终HEAD完整验收通过后同步远端检查名，再读回核验；保留PR Draft，不合并或部署。

## 实际本地执行

- `cd ai-service && python -m pytest -q`：173通过；规格/问答相关39通过。
- `scripts/verify-mysql-isolated.py` + Wrapper clean verify：全新临时MySQL、本机Redis测试命名空间，198通过、零失败零跳过，源码一致性通过，临时实例清理；不触碰业务库。
- `scripts/smoke-ai-local.py`：真实Uvicorn TCP HTTP 13项通过，包括两个组合规格反例及非空报价下退款知识回答。
- 格式、Java可读性、源码/DDD、API契约及DDL检查通过；本轮摘要与哈希见 本地证据（`docs/testing/evidence/sku-review-r2/summary.json`，已归档于 tag `archive/evidence-pre-20261202`）。新`scripts/smoke-full.py`回归将在最终HEAD完整CI执行，包含真实Java/Python的未知组合规格、退款正文/引用及无提案检查。
- 冻结120例local/controlled、smoke/dev/test执行结果以摘要为准；DRAFT仍保留PARTIAL，不冒充正式人工验收。

原始运行产物留在var/sku-review-r2，仓库仅保存摘要与哈希。修复前后对照使用git中的9a58a4f原始Python模块在隔离模块中执行：两例旧版本分别放行标准装和500ml，修复后均不放行；不是完整旧版本HTTP复现。Java知识权限/问答Case回归使用明确Mockito依赖，真实Java/MySQL与HTTP范围分别记录。

## 远端执行与边界

最终HEAD手动workflow_dispatch触发完整MySQL/FastAPI/Redis/浏览器/镜像验收，结果与链接记录在PR正文。前一轮9a58a4f的快速CI只代表该版本，不能当作本轮完整通过；未成功的步骤必须保留失败并修复后重新核验。仓库规则以API读回为准，不凭本地JSON声明已生效。

无真实模型、生产或性能验收；没有迁移既有业务库、替换8091/8100服务、合并或部署。历史报告保留当时事实；最新HEAD、完整CI和规则读回以PR #15更新为准。
