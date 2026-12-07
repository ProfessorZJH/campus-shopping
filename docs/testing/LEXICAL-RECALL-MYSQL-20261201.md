# 商品词面召回 SQL 对照实验（2026-12-01）

## 变更与实验条件

`ICatalogQueryDao.recall` 的旧实现对每个词元分别在过滤和排序子句中查询有效 SKU。新版先扫描有效规格，对每个商品、每个词元取最高规格分（命中为 4），汇总成商品的规格分，再与商品、商户和类目连接。商品标题、描述、类目命中的权重依次为 6、3、1。商户名仍可用于召回。所有公开商品参与匹配与排序，同分按创建时间降序、商品编号升序，最后取请求上限。沿用已有索引和库结构。

在同一个新建 MySQL 8.0.31 实例中，以 V2 合成目录的 480 件商品、1,020 个 SKU 建库，保留商户、商品和规格状态。用确定性 UUID 映射目录编号以复现 Java 夹具的主键宽度。数据载入后执行 `ANALYZE TABLE`。对照两版 mapper 都使用服务端 `PREPARE` 和参数绑定，先各预热一次，再交替执行三次。计时从发出 EXECUTE 到客户端取完全部结果，单位为毫秒。每次核对返回行全部字段和顺序；计划另用 `EXPLAIN ANALYZE` 采集。

| 词元 | 上限 | 返回行数 | 旧版中位数（ms） | 新版中位数（ms） |
|---|---:|---:|---:|---:|
| 无糖、乌龙 | 200 | 28 | 12.02 | 21.91 |
| 无糖、乌龙、家庭装、500ml、单包、细腻、中性笔、牛奶 | 200 | 74 | 90.13 | 27.30 |
| 单包、4层加厚 | 1 | 1 | 11.61 | 10.08 |
| 未命中词样本 | 200 | 0 | 8.62 | 6.43 |

8 词元查询的中位耗时下降 69.7%。2 词元的茶饮查询增加 9.89 ms，说明规格预聚合在这组短查询上也有成本。四组有序结果一致。上述数据仅覆盖这个目录和串行查询，各三次测量无法推断并发吞吐或 P95。2026-11-27 的 V2 报告记录了 4,709.37 ms 的旧查询，本次同机对照的旧版基线为 90.13 ms，论文中的提升比例应使用本次成对测量。

### 8 词元执行计划

旧计划含 16 个依赖子查询。本轮旧计划使用 `uk_sku_spec` 做索引查找，例如“单包”的过滤分支执行 361 次、计分分支执行 74 次。新计划的依赖子查询数量为 0，SKU 索引扫描读取 1,020 行、循环 1 次，物化 480 行商品分组结果、循环 1 次。新旧查询的三次耗时分别为 58.43 / 27.30 / 25.69 ms 和 108.65 / 90.13 / 34.19 ms。

## 回归结果

隔离 MySQL 的 Maven clean verify 构建成功。JUnit 478 项中 469 项通过，9 项因缺少专用 Redis 测试配置而跳过，0 项失败或出错；整体验收状态为 PARTIAL。新增多规格排序用例和全目录老商品用例均通过。静态发布、DDD、Mapper 扫描、格式与 API 契约检查通过。此次测量仅覆盖数据库召回阶段。

## 复现

在包含基线提交 `703057f` 和 V2 数据提交 `147e5ee` 的仓库根目录执行以下 PowerShell 命令。将 MySQL bin 路径替换为本机路径。脚本负责创建和关闭临时 MySQL，不读取业务库。

```powershell
$d = 'var/verify/recall-replay'
New-Item -ItemType Directory -Force $d | Out-Null
git archive --format=zip --output="$d/dataset.zip" 147e5ee ai-service/evaluation/datasets/campus-shopping-v2/products.jsonl ai-service/evaluation/datasets/campus-shopping-v2/merchants.json
Expand-Archive -Force "$d/dataset.zip" "$d/input"
python scripts/verify-mysql-isolated.py --mysql-bin 'D:/develop/mysql-8.0.31-winx64/bin' --recall-benchmark "$d/input/ai-service/evaluation/datasets/campus-shopping-v2" --skip-maven --output "$d/mysql.json"
```

输出 `recallBenchmark.cases` 含每次耗时、两版完整执行计划、返回行数和有序商品编号 SHA-256。使用 `--maven mvnw.cmd` 替换 `--skip-maven` 可同步执行隔离 Maven 验收。回归用例 `recallCountsEachTokenOnceAcrossActiveSkusBeforeLimit` 覆盖重复规格命中、跨规格累加、停用规格排除及 Top-1 截断，原有用例覆盖全目录老商品召回。
