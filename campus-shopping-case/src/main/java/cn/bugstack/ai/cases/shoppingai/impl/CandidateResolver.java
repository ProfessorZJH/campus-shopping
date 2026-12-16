package cn.bugstack.ai.cases.shoppingai.impl;

import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.DisposableBean;

/** 只负责把召回结果解析为经过 Java 事实复核的候选快照，不负责会话或事务编排。 */
public final class CandidateResolver implements AutoCloseable, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(CandidateResolver.class);
    private static final Pattern REPLACE_PATTERN = Pattern.compile("换成另一款|换成别的|换成其他|换成|换掉|换一个|换一款|还有别的|类似的|替换");
    private static final Pattern KEEP_OTHERS_PATTERN = Pattern.compile("保留其余|保留其他|其余不变|其他不变|只换");
    private static final Pattern QUOTED_ITEM_PATTERN = Pattern.compile("[「“\"《]([^」”\"》]{1,40})[」”\"》]");
    private static final Pattern TARGET_SWAP_CLAUSE_PATTERN = Pattern.compile("(?:把|将)([^，,。；;！？!?换]{1,30}?)换");
    private static final Pattern ORDINAL_PATTERN = Pattern.compile("第\\s*([1-9一二两三四五六七八九十])\\s*(?:个|款|件|样|项)");
    private static final Pattern FIRST_ORDINAL_PATTERN = Pattern.compile("首个|首款|首件|头一个|头一款|最前面(?:那个|那款|一个|一款)");
    private static final Pattern LAST_ORDINAL_PATTERN = Pattern.compile("最后一个|最后一款|最后一件|最后一样|末尾(?:那个|那款|一个|一款)");
    private static final Pattern CHEAPER_PATTERN = Pattern.compile("便宜点|便宜一些|更便宜");
    private static final Pattern ADD_ITEM_PATTERN = Pattern.compile(
        "(?:再|多|外|另外|顺便)(?:加|添|来|配|买)(?!购|入购物车)" +
            "|(?:加|添|追加)(?!购|入购物车)\\s*(?:[一二两三四五六七八九十\\d]+\\s*)?(?:款|个|件|样|份|瓶|盒|包|袋|支|罐|桶|杯|点|些)"
    );
    private static final Pattern STANDALONE_WATER_ADD_PATTERN = Pattern.compile(
        "(?:加|添|来|买|配)\\s*(?:[一二两三四五六七八九十\\d]+\\s*)?(?:瓶|桶|支|杯)水(?![果饺晶乳平准])"
    );
    private static final Pattern ADD_CLAUSE_PREFIX_PATTERN = Pattern.compile(
        "^(?:请|麻烦|帮我|给我|我想|我要|顺便|另外|再|多|外|还)*(?:加|添|追加|补|来|配|选|挑|买)(?:上|入)?\\s*(?:[一二两三四五六七八九十\\d]+\\s*)?(?:款|个|件|样|份|瓶|盒|包|袋|支|罐|桶|杯|点|些)?"
    );
    private static final Pattern CLAUSE_SENTENCE_SPLIT = Pattern.compile("[，,。；;！？!?]+");
    private static final Pattern ENUMERATION_SPLIT = Pattern.compile("[、/／+＋]|以及|还有|外加|加上|[和与及跟]");
    private static final Pattern BUDGET_NOISE_PATTERN = Pattern.compile(
        "(?:总价|预算|合计|一共)?(?:不超过|不要超出|不要超过|别超过|别超|不超|控制在|低于|少于|以内|以下|左右)?\\s*\\d+(?:\\.\\d+)?\\s*(?:元|块)(?:以内|以下|左右)?"
    );
    private static final Pattern LEADING_INTENT_PATTERN = Pattern.compile(
        "^(?:请|麻烦|帮我|给我|我想|我要|想要|想买|要买|买点|买些|买|配齐|凑齐|来点|来些|来|需要|推荐|找一下|找|挑一下|挑|选一下|选|搭配|组合|各来|再来|顺便|另外|一共|总共|一下|一点|一些)+"
    );
    private static final Pattern TRAILING_FILLER_PATTERN = Pattern.compile(
        "(?:这\\s*\\d+\\s*样(?:食品|商品|东西)?|各\\s*(?:来\\s*)?(?:[一二两三四五六七八九十\\d]+)\\s*(?:样|件|个|份|瓶|盒|包|支|袋)|套餐|组合|搭配|方案|清单|推荐|食品|商品|东西|即可|就行|谢谢|吧|呢|呀|啊)+$"
    );
    private static final Pattern VALID_RECALL_TERM = Pattern.compile("[\\p{L}\\p{N}_-]+");
    private static final int MAX_CLAUSE_GROUPS = 8;
    private static final int MAX_RECALL_TERMS = 8;
    private static final int MAX_OFFER_SKUS = 300;
    private static final int SHORTLIST_PINNED_FRONT_CAP = 8;
    private static final Map<String, List<String>> CATEGORY_EXPANSIONS = Map.ofEntries(
        Map.entry("水果", List.of("水果", "fruit", "水果生鲜")),
        Map.entry("生鲜", List.of("生鲜", "fruit", "水果")),
        Map.entry("零食", List.of("零食", "food", "食品饮料")),
        Map.entry("夜宵", List.of("零食", "food", "食品饮料")),
        Map.entry("早餐", List.of("面包", "牛奶", "food", "食品饮料")),
        Map.entry("食品", List.of("食品", "food", "食品饮料")),
        Map.entry("吃的", List.of("food", "食品饮料")),
        Map.entry("饮料", List.of("饮料", "饮品", "food", "食品饮料")),
        Map.entry("饮品", List.of("饮品", "饮料", "food", "食品饮料")),
        Map.entry("矿泉水", List.of("矿泉水", "纯净水", "饮用水")),
        Map.entry("纯净水", List.of("纯净水", "矿泉水", "饮用水")),
        Map.entry("饮用水", List.of("饮用水", "纯净水", "矿泉水")),
        Map.entry("面包", List.of("面包", "吐司", "烘焙")),
        Map.entry("酸奶", List.of("酸奶", "乳酸菌", "牛奶")),
        Map.entry("牛奶", List.of("牛奶", "酸奶", "纯牛奶")),
        Map.entry("文具", List.of("文具", "stationery", "文具图书")),
        Map.entry("图书", List.of("图书", "stationery", "文具图书")),
        Map.entry("日用", List.of("日用", "daily", "日用百货")),
        Map.entry("日用品", List.of("日用", "daily", "日用百货")),
        Map.entry("生活用品", List.of("日用", "daily", "日用百货")),
        Map.entry("百货", List.of("百货", "daily", "日用百货")),
        Map.entry("数码", List.of("数码", "digital", "数码配件")),
        Map.entry("电子", List.of("数码", "digital", "数码配件")),
        Map.entry("配件", List.of("配件", "digital", "数码配件"))
    );
    private static final List<String> COMPOUND_CATEGORY_KEYWORDS = List.of(
        "生活用品",
        "日用品",
        "矿泉水",
        "纯净水",
        "饮用水",
        "水果",
        "生鲜",
        "零食",
        "饮料",
        "饮品",
        "面包",
        "酸奶",
        "牛奶",
        "文具",
        "图书",
        "日用",
        "数码"
    );
    private static final Map<String, String> CATEGORY_CODE_BY_KEYWORD = Map.ofEntries(
        Map.entry("水果", "fruit"),
        Map.entry("生鲜", "fruit"),
        Map.entry("零食", "food"),
        Map.entry("夜宵", "food"),
        Map.entry("早餐", "food"),
        Map.entry("食品", "food"),
        Map.entry("吃的", "food"),
        Map.entry("饮料", "food"),
        Map.entry("饮品", "food"),
        Map.entry("矿泉水", "food"),
        Map.entry("纯净水", "food"),
        Map.entry("饮用水", "food"),
        Map.entry("面包", "food"),
        Map.entry("酸奶", "food"),
        Map.entry("牛奶", "food"),
        Map.entry("文具", "stationery"),
        Map.entry("图书", "stationery"),
        Map.entry("日用", "daily"),
        Map.entry("日用品", "daily"),
        Map.entry("生活用品", "daily"),
        Map.entry("百货", "daily"),
        Map.entry("数码", "digital"),
        Map.entry("电子", "digital"),
        Map.entry("配件", "digital")
    );
    private static final Set<String> KNOWN_CATEGORY_CODES = Set.of("fruit", "food", "stationery", "daily", "digital", "drink", "snack", "beverage");
    private static final Set<String> INDIRECT_CATEGORY_KEYWORDS = Set.of(
        "水果",
        "生鲜",
        "零食",
        "夜宵",
        "早餐",
        "吃的",
        "矿泉水",
        "纯净水",
        "饮用水",
        "生活用品",
        "电子"
    );
    private static final Set<String> NON_PRODUCT_TERMS = Set.of(
        "预算",
        "总价",
        "以内",
        "以下",
        "左右",
        "宿舍",
        "熬夜",
        "作业",
        "赶作业",
        "四个人",
        "两个人",
        "三个人",
        "性价比",
        "性价比高",
        "校内",
        "现货",
        "校内现货",
        "替代品",
        "其余搭配",
        "当前预算",
        "好吃",
        "好用",
        "耐用",
        "实惠",
        "便宜",
        "划算",
        "自提",
        "取货",
        "退款",
        "退货",
        "售后",
        "配送",
        "规则",
        "政策",
        "流程",
        "订单",
        "状态",
        "问题",
        "一下",
        "推荐"
    );
    public static final long DEFAULT_SEMANTIC_TIMEOUT_MS = 2500L;
    public static final long MAX_SEMANTIC_TIMEOUT_MS = 30_000L;
    /** 全量公开商品词面召回上限（走数据库全量公开索引查询，绝不退化为“最新 100 件”无条件预截断）。 */
    public static final int LEXICAL_RECALL_LIMIT = 200;
    public static final int SEMANTIC_RECALL_LIMIT = 80;
    private static final int DEFAULT_CORE_POOL_SIZE = 4;
    private static final int DEFAULT_MAX_POOL_SIZE = 16;
    private static final int DEFAULT_QUEUE_CAPACITY = 64;
    private static final int DEFAULT_SHUTDOWN_TIMEOUT_SECONDS = 5;

    private final IAiEnginePort engine;
    private final ICatalogCandidateQuery catalog;
    private final IInventoryService inventory;
    private final boolean managesExecutor;

    private volatile ExecutorService recallExecutor;
    private volatile long semanticTimeoutMs;
    private volatile int shutdownTimeoutSeconds;
    private volatile boolean closed;
    private volatile IVectorTelemetryPort vectorTelemetry;
    private volatile String configuredVectorBackend = "exact";

    public CandidateResolver(IAiEnginePort engine, ICatalogCandidateQuery catalog, IInventoryService inventory) {
        this(engine, catalog, inventory, null, DEFAULT_SEMANTIC_TIMEOUT_MS);
    }

    public CandidateResolver(
        IAiEnginePort engine,
        ICatalogCandidateQuery catalog,
        IInventoryService inventory,
        ExecutorService externalExecutor,
        long semanticTimeoutMs
    ) {
        this.engine = engine;
        this.catalog = catalog;
        this.inventory = inventory;
        this.managesExecutor = externalExecutor == null;
        this.recallExecutor = externalExecutor;
        this.semanticTimeoutMs = clampTimeoutMs(semanticTimeoutMs);
        this.shutdownTimeoutSeconds = DEFAULT_SHUTDOWN_TIMEOUT_SECONDS;
    }

    public void configureVectorTelemetry(IVectorTelemetryPort vectorTelemetry, String configuredVectorBackend) {
        this.vectorTelemetry = vectorTelemetry;
        this.configuredVectorBackend = "milvus".equalsIgnoreCase(configuredVectorBackend == null ? "" : configuredVectorBackend.strip()) ? "milvus" : "exact";
    }

    /** 由 Spring 生命周期按配置启动独立有界守护线程池，支持优雅停机。 */
    synchronized void configureManagedExecutor(int corePoolSize, int maxPoolSize, int queueCapacity, long timeoutMs, int shutdownSeconds) {
        if (!managesExecutor) return;
        this.closed = false;
        this.semanticTimeoutMs = clampTimeoutMs(timeoutMs);
        this.shutdownTimeoutSeconds = Math.max(1, shutdownSeconds);
        ExecutorService previous = this.recallExecutor;
        if (previous != null && !previous.isShutdown()) {
            previous.shutdown();
        }
        this.recallExecutor = newBoundedExecutor(corePoolSize, maxPoolSize, queueCapacity);
    }

    private static long clampTimeoutMs(long timeoutMs) {
        return Math.max(50L, Math.min(timeoutMs, MAX_SEMANTIC_TIMEOUT_MS));
    }

    /** 关闭内部托管的并发召回线程池；外部注入的执行器由调用方负责生命周期。 */
    public synchronized void shutdown() {
        if (!managesExecutor) return;
        this.closed = true;
        ExecutorService current = this.recallExecutor;
        this.recallExecutor = null;
        if (current == null || current.isShutdown()) return;
        current.shutdown();
        try {
            if (!current.awaitTermination(shutdownTimeoutSeconds, TimeUnit.SECONDS)) {
                current.shutdownNow();
                current.awaitTermination(2, TimeUnit.SECONDS);
            }
        } catch (InterruptedException e) {
            current.shutdownNow();
            Thread.currentThread().interrupt();
        }
    }

    @Override
    public void destroy() {
        shutdown();
    }

    @Override
    public void close() {
        shutdown();
    }

    public boolean isClosed() {
        return closed;
    }

    private ExecutorService activeExecutor() {
        if (managesExecutor && closed) return null;
        ExecutorService current = this.recallExecutor;
        if (current != null) return current;
        synchronized (this) {
            if (managesExecutor && closed) return null;
            if (this.recallExecutor == null && managesExecutor) {
                this.recallExecutor = newBoundedExecutor(DEFAULT_CORE_POOL_SIZE, DEFAULT_MAX_POOL_SIZE, DEFAULT_QUEUE_CAPACITY);
            }
            return this.recallExecutor;
        }
    }

    private static ExecutorService newBoundedExecutor(int corePoolSize, int maxPoolSize, int queueCapacity) {
        int core = Math.max(1, corePoolSize);
        int max = Math.max(core, maxPoolSize);
        int capacity = Math.max(1, queueCapacity);
        AtomicInteger seq = new AtomicInteger(1);
        ThreadFactory factory = runnable -> {
            Thread thread = new Thread(runnable, "ai-recall-" + seq.getAndIncrement());
            thread.setDaemon(true);
            return thread;
        };
        ThreadPoolExecutor pool = new ThreadPoolExecutor(
            core,
            max,
            30L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(capacity),
            factory,
            new ThreadPoolExecutor.AbortPolicy()
        );
        pool.allowCoreThreadTimeOut(true);
        return pool;
    }

    public CandidateSnapshot resolve(String question, AiRecallVO recall, ProposalVO prior) {
        return resolve(question, recall, prior, null);
    }

    public CandidateSnapshot resolve(String question, AiRecallVO recall, ProposalVO prior, AiUiStateVO uiState) {
        Checks.require(recall != null, ResponseCode.ILLEGAL_PARAMETER);
        String safeQuestion = question == null ? "" : question;
        List<String> recallTerms = recall.terms() == null ? List.of() : recall.terms();

        PriorAdjustment adjustment = analyzePriorAdjustment(safeQuestion, prior);
        AdditionRecallIntent additionIntent = extractAdditionIntent(safeQuestion, adjustment);

        LexicalRecallPlan recallPlan = buildLexicalRecallPlan(safeQuestion, recallTerms, adjustment, additionIntent);

        // 词面召回（MySQL 全量公开商品）与可选语义召回（Python/Milvus）并发扇出：
        // 每轮严格执行单次词面 SQL 召回（词元按诉求分组轮询去重并守住 8 词上限），语义路使用有界超时与独立守护线程（透传 MDC），
        // 超时/不可用/池满/向量异常时优雅降级纯词面召回，最终 RRF 融合顺序保持确定性一致。
        long startedNanos = System.nanoTime();
        long timeoutMs = this.semanticTimeoutMs;
        long semanticDeadlineNanos = startedNanos + TimeUnit.MILLISECONDS.toNanos(timeoutMs);

        Future<VectorSyncModels.SemanticSearchResult> semanticFuture = submitSemanticRecall(recall.query());
        List<ProductCandidateSnapshot> lexical;
        try {
            lexical = sanitizeSnapshots(catalog.candidateRecall(recallPlan.effectiveTerms(), LEXICAL_RECALL_LIMIT));
        } catch (RuntimeException | Error failure) {
            if (semanticFuture != null) semanticFuture.cancel(true);
            throw failure;
        }

        SemanticRecallOutcome semanticOutcome = awaitSemanticRecall(recall.query(), semanticFuture, semanticDeadlineNanos, timeoutMs);
        List<SemanticProductRankVO> semanticRanks = sanitizeSemanticRanks(semanticOutcome.ranks());

        Map<String, ProductCandidateSnapshot> byProduct = new HashMap<>();
        lexical.forEach(p -> byProduct.putIfAbsent(p.productId(), p));
        List<String> semanticIds = semanticRanks.stream().map(SemanticProductRankVO::productId).toList();
        // 词面召回已实时校验过 MySQL 上架与商户状态，仅对新增语义候选执行回查；空列表仍经由端口短路返回以保持评测追踪一致。
        List<String> missingSemanticIds = semanticIds
            .stream()
            .filter(id -> !byProduct.containsKey(id))
            .distinct()
            .limit(SEMANTIC_RECALL_LIMIT)
            .toList();
        sanitizeSnapshots(catalog.candidateRecallByIds(missingSemanticIds)).forEach(p -> byProduct.putIfAbsent(p.productId(), p));
        Set<String> semanticProductIds = semanticIds.stream().filter(byProduct::containsKey).collect(Collectors.toSet());
        Map<String, Integer> semanticRankByProduct = new LinkedHashMap<>();
        for (SemanticProductRankVO rank : semanticRanks) semanticRankByProduct.merge(rank.productId(), rank.rank(), Math::min);
        List<ProductCandidateSnapshot> products = RecommendationPolicy.fuse(
            lexical.stream().map(ProductCandidateSnapshot::productId).toList(),
            semanticRankByProduct
        )
            .stream()
            .filter(byProduct::containsKey)
            .map(byProduct::get)
            .toList();
        Set<String> excludedSkuIds = adjustment.excludedSkuIds();
        Set<String> pinnedSkuIds = resolvePinnedSkuIds(adjustment, prior, uiState, additionIntent);
        long cheaperThan = adjustment.cheaperThan();

        List<String> ids = RecommendationPolicy.sampleSkus(products.stream().map(ProductCandidateSnapshot::activeSkuIds).toList());
        if (!pinnedSkuIds.isEmpty()) {
            List<String> expandedIds = new ArrayList<>(Math.min(MAX_OFFER_SKUS, ids.size() + pinnedSkuIds.size()));
            Set<String> existingIds = new HashSet<>();
            // 保留的上一轮商品或画布勾选 SKU 优先占席并接受实时 MySQL 复核，同时严格守住 Python QueryRequest.offers 300 条上限。
            for (String retainedId : pinnedSkuIds) {
                if (existingIds.add(retainedId) && expandedIds.size() < MAX_OFFER_SKUS) {
                    expandedIds.add(retainedId);
                }
            }
            for (String sampledId : ids) {
                if (existingIds.add(sampledId) && expandedIds.size() < MAX_OFFER_SKUS) {
                    expandedIds.add(sampledId);
                }
            }
            ids = List.copyOf(expandedIds);
        }
        List<SkuOfferVO> offers = filterSellableOffers(catalog.availableOffers(ids));
        Map<String, SkuOfferVO> offerBySku = new LinkedHashMap<>(Math.max(8, offers.size() * 2));
        for (SkuOfferVO offer : offers) {
            offerBySku.putIfAbsent(offer.skuId(), offer);
        }
        Map<String, StockVO> stocks = indexStocks(inventory.stocks(ids));
        List<AiOfferVO> candidates = offers
            .stream()
            .map(o -> {
                long availableQty = safeAvailableStock(stocks.get(o.skuId()), o.merchantId());
                return new AiOfferVO(o.skuId(), o.merchantId(), o.title(), o.specKey(), o.description(), o.priceCent(), availableQty);
            })
            .filter(o -> o.available() > 0)
            .toList();

        final long cheaperLimit = cheaperThan;
        final Set<String> preservedPrior = pinnedSkuIds;
        candidates = candidates
            .stream()
            .filter(o -> !excludedSkuIds.contains(o.skuId()) && (preservedPrior.contains(o.skuId()) || o.priceCent() < cheaperLimit))
            .toList();
        if (additionIntent.active() && candidates.size() > 1) {
            candidates = prioritizeAdditionCandidates(candidates, offerBySku, pinnedSkuIds, additionIntent);
        } else if (recallPlan.multiCategoryBundle() && recallPlan.termGroups().size() >= 2 && candidates.size() > 1) {
            candidates = diversifyByTermGroups(candidates, offerBySku, recallPlan.termGroups());
        }
        offers = candidates
            .stream()
            .map(c -> offerBySku.get(c.skuId()))
            .filter(o -> o != null)
            .toList();

        List<String> semanticSkuIds = semanticSkuOrder(offers, semanticRanks, semanticProductIds);
        List<ProposalItemVO> quotes = offers
            .stream()
            .map(o -> new ProposalItemVO(o.skuId(), o.merchantId(), o.title(), o.specKey(), o.priceCent(), o.version(), 1, o.imageUrl(), o.productId()))
            .toList();
        Map<String, Long> available = new HashMap<>(Math.max(8, candidates.size() * 2));
        candidates.forEach(c -> available.put(c.skuId(), c.available()));
        Map<String, String> categoryCodeBySku = new LinkedHashMap<>(Math.max(8, offers.size() * 2));
        for (SkuOfferVO offer : offers) {
            if (offer.skuId() != null && offer.categoryCode() != null && !offer.categoryCode().isBlank()) {
                categoryCodeBySku.putIfAbsent(offer.skuId(), offer.categoryCode().strip());
            }
        }
        return new CandidateSnapshot(
            candidates,
            quotes,
            available,
            semanticSkuIds,
            List.copyOf(excludedSkuIds),
            categoryCodeBySku,
            semanticOutcome.degraded(),
            semanticOutcome.degradeReason(),
            semanticOutcome.vectorMeta()
        );
    }

    /** 供协调器在调用 /v1/recall 前预判本轮明确排除的上一轮 SKU 列表。 */
    static List<String> resolveExcludedPriorSkus(String question, ProposalVO prior) {
        return List.copyOf(analyzePriorAdjustment(question == null ? "" : question, prior).excludedSkuIds());
    }

    private static PriorAdjustment analyzePriorAdjustment(String safeQuestion, ProposalVO prior) {
        if (prior == null || prior.items() == null || prior.items().isEmpty()) {
            return PriorAdjustment.NONE;
        }
        boolean keepOthersRequested = KEEP_OTHERS_PATTERN.matcher(safeQuestion).find();
        boolean replaceRequested = REPLACE_PATTERN.matcher(safeQuestion).find() || keepOthersRequested;
        boolean cheaperRequested = CHEAPER_PATTERN.matcher(safeQuestion).find();
        Set<String> targetedSkuIds = replaceRequested || cheaperRequested ? resolveTargetedPriorSkus(safeQuestion, prior.items()) : Set.of();
        boolean targetedSwap = !targetedSkuIds.isEmpty() && (targetedSkuIds.size() < prior.items().size() || keepOthersRequested);
        Set<String> excludedSkuIds = new LinkedHashSet<>();
        Set<String> retainedPriorSkuIds = new LinkedHashSet<>();
        List<String> targetedTitles = new ArrayList<>();
        long cheaperThan = Long.MAX_VALUE;
        if (replaceRequested) {
            if (targetedSwap) {
                for (ProposalItemVO item : prior.items()) {
                    if (item == null || item.skuId() == null) continue;
                    if (targetedSkuIds.contains(item.skuId())) {
                        excludedSkuIds.add(item.skuId());
                        if (item.title() != null && !item.title().isBlank()) {
                            targetedTitles.add(item.title());
                        }
                    } else {
                        retainedPriorSkuIds.add(item.skuId());
                    }
                }
            } else {
                for (ProposalItemVO item : prior.items()) {
                    if (item != null && item.skuId() != null) excludedSkuIds.add(item.skuId());
                }
            }
        }
        if (cheaperRequested) {
            for (ProposalItemVO item : prior.items()) {
                if (item == null || item.priceCent() <= 0) continue;
                if (targetedSwap && !targetedSkuIds.contains(item.skuId())) continue;
                cheaperThan = Math.min(cheaperThan, item.priceCent());
            }
        }
        return new PriorAdjustment(excludedSkuIds, retainedPriorSkuIds, targetedTitles, targetedSwap, cheaperThan);
    }

    /** 识别多轮换款中用户显式点名或按序数指代的单品（如“把第一个换成...”或“把「柠檬茶」换成另一款”），仅排除被替换项并保留其余搭配。 */
    private static Set<String> resolveTargetedPriorSkus(String question, List<ProposalItemVO> priorItems) {
        if (question == null || question.isBlank() || priorItems == null || priorItems.isEmpty()) return Set.of();
        String lowerQuestion = question.toLowerCase(Locale.ROOT);
        Set<String> matched = new LinkedHashSet<>();

        // 1. 中文/数字序数定位（第一个/第1个/首个/第一款 -> 0，第二个/第2个 -> 1，最后一个 -> last）
        Matcher ordinalMatcher = ORDINAL_PATTERN.matcher(question);
        while (ordinalMatcher.find()) {
            int idx = parseChineseOrDigitOrdinal(ordinalMatcher.group(1));
            if (idx >= 0 && idx < priorItems.size()) {
                ProposalItemVO item = priorItems.get(idx);
                if (item != null && item.skuId() != null && !item.skuId().isBlank()) {
                    matched.add(item.skuId());
                }
            }
        }
        if (FIRST_ORDINAL_PATTERN.matcher(question).find()) {
            ProposalItemVO first = priorItems.get(0);
            if (first != null && first.skuId() != null && !first.skuId().isBlank()) {
                matched.add(first.skuId());
            }
        }
        if (LAST_ORDINAL_PATTERN.matcher(question).find()) {
            ProposalItemVO last = priorItems.get(priorItems.size() - 1);
            if (last != null && last.skuId() != null && !last.skuId().isBlank()) {
                matched.add(last.skuId());
            }
        }

        List<String> mentions = new ArrayList<>();
        var quoted = QUOTED_ITEM_PATTERN.matcher(question);
        while (quoted.find()) {
            String raw = quoted.group(1);
            if (raw != null && !raw.isBlank()) mentions.add(raw.trim().toLowerCase(Locale.ROOT));
        }
        var clause = TARGET_SWAP_CLAUSE_PATTERN.matcher(question);
        while (clause.find()) {
            String raw = clause.group(1);
            if (raw != null && !raw.isBlank()) {
                String cleaned = raw.replaceAll("[「」“”\"《》\\s]", "").trim().toLowerCase(Locale.ROOT);
                if (cleaned.length() >= 2) mentions.add(cleaned);
            }
        }

        for (ProposalItemVO item : priorItems) {
            if (item == null || item.skuId() == null) continue;
            String skuLower = item.skuId().toLowerCase(Locale.ROOT);
            String titleLower = item.title() == null ? "" : item.title().trim().toLowerCase(Locale.ROOT);
            if (!skuLower.isBlank() && lowerQuestion.contains(skuLower)) {
                matched.add(item.skuId());
                continue;
            }
            if (!titleLower.isBlank() && lowerQuestion.contains(titleLower)) {
                matched.add(item.skuId());
                continue;
            }
            for (String mention : mentions) {
                if (matchesItemTitle(mention, titleLower)) {
                    matched.add(item.skuId());
                    break;
                }
            }
        }
        return matched;
    }

    private static int parseChineseOrDigitOrdinal(String token) {
        if (token == null || token.isEmpty()) return -1;
        return switch (token) {
            case "1", "一" -> 0;
            case "2", "二", "两" -> 1;
            case "3", "三" -> 2;
            case "4", "四" -> 3;
            case "5", "五" -> 4;
            case "6", "六" -> 5;
            case "7", "七" -> 6;
            case "8", "八" -> 7;
            case "9", "九" -> 8;
            case "十" -> 9;
            default -> -1;
        };
    }

    private static Set<String> resolvePinnedSkuIds(PriorAdjustment adjustment, ProposalVO prior, AiUiStateVO uiState, AdditionRecallIntent additionIntent) {
        Set<String> excluded = adjustment.excludedSkuIds();
        LinkedHashSet<String> pinned = new LinkedHashSet<>(adjustment.retainedPriorSkuIds());
        boolean fullReplacement = !excluded.isEmpty() && !adjustment.targetedSwap() && !additionIntent.additionRequested();
        if (!fullReplacement && uiState != null && !uiState.selectedSkuIds().isEmpty()) {
            for (String skuId : uiState.selectedSkuIds()) {
                if (skuId != null && !skuId.isBlank() && !excluded.contains(skuId)) {
                    pinned.add(skuId);
                }
            }
        } else if (additionIntent.additionRequested() && prior != null && prior.items() != null) {
            for (ProposalItemVO item : prior.items()) {
                if (item != null && item.skuId() != null && !item.skuId().isBlank() && !excluded.contains(item.skuId())) {
                    pinned.add(item.skuId());
                }
            }
        }
        return pinned.isEmpty() ? Set.of() : Collections.unmodifiableSet(pinned);
    }

    private static AdditionRecallIntent extractAdditionIntent(String safeQuestion, PriorAdjustment adjustment) {
        if (safeQuestion == null || safeQuestion.isBlank()) return AdditionRecallIntent.NONE;
        if (!adjustment.excludedSkuIds().isEmpty() || REPLACE_PATTERN.matcher(safeQuestion).find()) {
            return AdditionRecallIntent.NONE;
        }
        boolean hasWaterShorthand = STANDALONE_WATER_ADD_PATTERN.matcher(safeQuestion).find();
        if (!hasWaterShorthand && !ADD_ITEM_PATTERN.matcher(safeQuestion).find()) {
            return AdditionRecallIntent.NONE;
        }
        List<List<String>> groups = new ArrayList<>();
        Set<String> seenKeys = new HashSet<>();
        Set<String> categoryCodes = new LinkedHashSet<>();

        List<String> enumerated = extractEnumeratedItems(safeQuestion);
        for (String item : enumerated) {
            addExpandedGroup(groups, seenKeys, item);
            recordMatchingCategoryCodes(item, categoryCodes);
        }
        List<String> compoundKeywords = extractCompoundCategoryKeywords(safeQuestion);
        for (String keyword : compoundKeywords) {
            addExpandedGroup(groups, seenKeys, keyword);
            String mappedCode = CATEGORY_CODE_BY_KEYWORD.get(keyword);
            if (mappedCode != null) categoryCodes.add(mappedCode);
        }
        if (hasWaterShorthand) {
            addExpandedGroup(groups, seenKeys, "矿泉水");
            categoryCodes.add("food");
        }
        String withoutBudget = BUDGET_NOISE_PATTERN.matcher(safeQuestion).replaceAll(" ");
        for (String sentence : CLAUSE_SENTENCE_SPLIT.split(withoutBudget)) {
            if (sentence == null || sentence.isBlank()) continue;
            String stripped = ADD_CLAUSE_PREFIX_PATTERN.matcher(sentence.trim()).replaceFirst("");
            String cleaned = cleanClauseToken(stripped);
            if (cleaned != null) {
                addExpandedGroup(groups, seenKeys, cleaned);
                recordMatchingCategoryCodes(cleaned, categoryCodes);
            }
        }
        LinkedHashSet<String> lexicalTerms = new LinkedHashSet<>();
        for (List<String> group : groups) {
            for (String term : group) {
                String valid = sanitizeRecallTerm(term);
                if (valid != null) {
                    lexicalTerms.add(valid);
                    if (KNOWN_CATEGORY_CODES.contains(valid)) {
                        categoryCodes.add(valid);
                    }
                }
            }
        }
        return new AdditionRecallIntent(true, List.copyOf(groups), List.copyOf(lexicalTerms), Set.copyOf(categoryCodes));
    }

    private static void recordMatchingCategoryCodes(String token, Set<String> categoryCodes) {
        if (token == null || token.isBlank()) return;
        String direct = CATEGORY_CODE_BY_KEYWORD.get(token);
        if (direct != null) {
            categoryCodes.add(direct);
            return;
        }
        for (String keyword : COMPOUND_CATEGORY_KEYWORDS) {
            if (token.contains(keyword)) {
                String code = CATEGORY_CODE_BY_KEYWORD.get(keyword);
                if (code != null) categoryCodes.add(code);
            }
        }
    }

    /**
     * 为单次词面 SQL 召回构建合并词元计划：
     * 识别多轮增量加购（如“再加一款水果”/“加瓶水”）、显式多品类并列（如“水果、面包、酸奶和矿泉水”）、
     * 无分隔符复合品类（如“零食水果套餐”）、间接品类同义词以及多轮单品换款上下文，在 8 词上限内按诉求分组选词，
     * 既严格保持每轮单次 MySQL 召回，又保证本轮新增品类词排在最前、不被历史轮次词元挤占。
     */
    private static LexicalRecallPlan buildLexicalRecallPlan(
        String safeQuestion,
        List<String> recallTerms,
        PriorAdjustment adjustment,
        AdditionRecallIntent additionIntent
    ) {
        if (additionIntent != null && additionIntent.active()) {
            List<List<String>> boundedAddGroups =
                additionIntent.groups().size() > MAX_CLAUSE_GROUPS
                    ? List.copyOf(additionIntent.groups().subList(0, MAX_CLAUSE_GROUPS))
                    : additionIntent.groups();
            LinkedHashSet<String> prioritized = new LinkedHashSet<>();
            // 本轮新增诉求词（如“水果”、“fruit”、“水果生鲜”或“矿泉水”、“纯净水”）必须置于 effectiveTerms 最前端。
            int maxDepth = 0;
            for (List<String> group : boundedAddGroups) {
                if (group.size() > maxDepth) maxDepth = group.size();
            }
            for (int depth = 0; depth < maxDepth && prioritized.size() < MAX_RECALL_TERMS; depth++) {
                for (List<String> group : boundedAddGroups) {
                    if (depth < group.size()) {
                        String valid = sanitizeRecallTerm(group.get(depth));
                        if (valid != null) {
                            prioritized.add(valid);
                            if (prioritized.size() >= MAX_RECALL_TERMS) break;
                        }
                    }
                }
            }
            if (recallTerms != null && prioritized.size() < MAX_RECALL_TERMS) {
                for (String raw : recallTerms) {
                    String valid = sanitizeRecallTerm(raw);
                    if (valid != null && !NON_PRODUCT_TERMS.contains(valid)) {
                        prioritized.add(valid);
                        if (prioritized.size() >= MAX_RECALL_TERMS) break;
                    }
                }
            }
            List<String> effective = prioritized.isEmpty() ? (recallTerms == null ? List.of() : recallTerms) : List.copyOf(prioritized);
            return new LexicalRecallPlan(effective, boundedAddGroups, boundedAddGroups.size() >= 2);
        }

        List<List<String>> groups = new ArrayList<>();
        Set<String> seenKeys = new HashSet<>();
        boolean multiCategoryBundle = false;
        boolean targetedSwapGroup = false;

        // 1. 识别显式并列枚举子句（、 / 和 / 与 / 及 / 还有 / 以及 / +）
        List<String> enumerated = extractEnumeratedItems(safeQuestion);
        if (enumerated.size() >= 2) {
            for (String item : enumerated) {
                addExpandedGroup(groups, seenKeys, item);
            }
            multiCategoryBundle = groups.size() >= 2;
        }

        // 2. 识别无分隔符复合品类词（如“零食水果套餐”同时命中“零食”和“水果”）
        if (groups.isEmpty()) {
            List<String> compoundKeywords = extractCompoundCategoryKeywords(safeQuestion);
            if (compoundKeywords.size() >= 2) {
                for (String keyword : compoundKeywords) {
                    addExpandedGroup(groups, seenKeys, keyword);
                }
                multiCategoryBundle = groups.size() >= 2;
            }
        }

        // 3. 当 /v1/recall 本身返回了多个互不包含的商品/品类词时，按独立词元轮询展开同义词/分类码
        if (groups.isEmpty() && recallTerms != null && recallTerms.size() >= 2) {
            List<String> distinctRecallTerms = extractDistinctProductTerms(recallTerms);
            if (distinctRecallTerms.size() >= 2) {
                for (String term : distinctRecallTerms) {
                    addExpandedGroup(groups, seenKeys, term);
                }
            }
        }

        // 4. 单品类场景下，对未直接出现在商品标题的间接品类词（如“水果”->fruit、“零食”->food、“矿泉水”->纯净水）补齐分类码/同义词
        if (groups.isEmpty()) {
            List<String> singleKeywords = extractCompoundCategoryKeywords(safeQuestion);
            if (singleKeywords.size() == 1 && INDIRECT_CATEGORY_KEYWORDS.contains(singleKeywords.get(0))) {
                addExpandedGroup(groups, seenKeys, singleKeywords.get(0));
            } else if (recallTerms != null) {
                for (String term : recallTerms) {
                    String clean = sanitizeRecallTerm(term);
                    if (clean != null && INDIRECT_CATEGORY_KEYWORDS.contains(clean)) {
                        addExpandedGroup(groups, seenKeys, clean);
                    }
                }
            }
        }

        // 5. 多轮定向单品换款（如“把第一个换成性价比更高的替代品”）：用被替换原单品的品类/标题词补齐同类在售替代品词元
        if (groups.isEmpty() && adjustment.targetedSwap() && !adjustment.targetedTitles().isEmpty()) {
            List<String> swapTerms = extractTermsFromPriorTitles(adjustment.targetedTitles());
            if (!swapTerms.isEmpty()) {
                groups.add(swapTerms);
                targetedSwapGroup = true;
            }
        }

        List<List<String>> boundedGroups = groups.size() > MAX_CLAUSE_GROUPS ? List.copyOf(groups.subList(0, MAX_CLAUSE_GROUPS)) : List.copyOf(groups);
        List<String> effectiveTerms = mergeRecallTerms(recallTerms, boundedGroups, targetedSwapGroup);
        return new LexicalRecallPlan(effectiveTerms, boundedGroups, multiCategoryBundle);
    }

    private static List<String> mergeRecallTerms(List<String> recallTerms, List<List<String>> termGroups, boolean targetedSwapGroup) {
        if (termGroups.isEmpty()) {
            return recallTerms == null ? List.of() : recallTerms;
        }
        LinkedHashSet<String> merged = new LinkedHashSet<>();
        if (targetedSwapGroup && recallTerms != null) {
            // 定向换款若用户同时指定了新目标词（如“换成另一款无糖茶”），优先保留非噪声目标词再补原品类词。
            for (String raw : recallTerms) {
                String valid = sanitizeRecallTerm(raw);
                if (valid != null && !NON_PRODUCT_TERMS.contains(valid)) {
                    merged.add(valid);
                    if (merged.size() >= MAX_RECALL_TERMS) break;
                }
            }
        }
        int maxDepth = 0;
        for (List<String> group : termGroups) {
            if (group.size() > maxDepth) {
                maxDepth = group.size();
            }
        }
        // 按诉求分组轮询选词，保证 4 品类及以上组合在 8 词 SQL 上限内每个品类都能拿到核心词与首选同义词/分类码。
        for (int depth = 0; depth < maxDepth && merged.size() < MAX_RECALL_TERMS; depth++) {
            for (List<String> group : termGroups) {
                if (depth < group.size()) {
                    String valid = sanitizeRecallTerm(group.get(depth));
                    if (valid != null) {
                        merged.add(valid);
                        if (merged.size() >= MAX_RECALL_TERMS) break;
                    }
                }
            }
        }
        if (!targetedSwapGroup && recallTerms != null && merged.size() < MAX_RECALL_TERMS) {
            for (String raw : recallTerms) {
                String valid = sanitizeRecallTerm(raw);
                if (valid != null && !NON_PRODUCT_TERMS.contains(valid)) {
                    merged.add(valid);
                    if (merged.size() >= MAX_RECALL_TERMS) break;
                }
            }
        }
        return merged.isEmpty() ? (recallTerms == null ? List.of() : recallTerms) : List.copyOf(merged);
    }

    private static List<String> extractEnumeratedItems(String safeQuestion) {
        if (safeQuestion == null || safeQuestion.isBlank()) return List.of();
        LinkedHashSet<String> items = new LinkedHashSet<>();
        for (String sentence : CLAUSE_SENTENCE_SPLIT.split(safeQuestion)) {
            if (sentence == null || sentence.isBlank()) continue;
            if (!ENUMERATION_SPLIT.matcher(sentence).find()) continue;
            String withoutBudget = BUDGET_NOISE_PATTERN.matcher(sentence).replaceAll(" ");
            String[] parts = ENUMERATION_SPLIT.split(withoutBudget);
            if (parts.length < 2) continue;
            List<String> sentenceItems = new ArrayList<>();
            for (String rawPart : parts) {
                String cleaned = cleanClauseToken(rawPart);
                if (cleaned != null) {
                    sentenceItems.add(cleaned);
                }
            }
            if (sentenceItems.size() >= 2) {
                items.addAll(sentenceItems);
            }
        }
        return List.copyOf(items);
    }

    private static List<String> extractCompoundCategoryKeywords(String safeQuestion) {
        if (safeQuestion == null || safeQuestion.isBlank()) return List.of();
        List<String> matched = new ArrayList<>();
        String remaining = safeQuestion;
        for (String keyword : COMPOUND_CATEGORY_KEYWORDS) {
            if (remaining.contains(keyword)) {
                matched.add(keyword);
                remaining = remaining.replace(keyword, " ");
            }
        }
        return List.copyOf(matched);
    }

    private static List<String> extractDistinctProductTerms(List<String> recallTerms) {
        List<String> cleaned = new ArrayList<>();
        for (String raw : recallTerms) {
            String term = sanitizeRecallTerm(raw);
            if (term != null && !NON_PRODUCT_TERMS.contains(term) && !cleaned.contains(term)) {
                cleaned.add(term);
            }
        }
        List<String> distinct = new ArrayList<>();
        for (String candidate : cleaned) {
            boolean coveredByLonger = false;
            for (String other : cleaned) {
                if (other.length() > candidate.length() && other.contains(candidate)) {
                    coveredByLonger = true;
                    break;
                }
            }
            if (!coveredByLonger) {
                distinct.add(candidate);
            }
        }
        return distinct;
    }

    private static List<String> extractTermsFromPriorTitles(List<String> titles) {
        LinkedHashSet<String> terms = new LinkedHashSet<>();
        for (String rawTitle : titles) {
            if (rawTitle == null || rawTitle.isBlank()) continue;
            String stripped = rawTitle.replaceAll("[（(][^）)]*[）)]", "").trim();
            String whole = sanitizeRecallTerm(stripped);
            if (whole != null) terms.add(whole);
            if (stripped.length() >= 3) {
                String suffix2 = sanitizeRecallTerm(stripped.substring(stripped.length() - 2));
                if (suffix2 != null && !NON_PRODUCT_TERMS.contains(suffix2)) terms.add(suffix2);
            }
            for (String keyword : COMPOUND_CATEGORY_KEYWORDS) {
                if (stripped.contains(keyword)) {
                    for (String expanded : CATEGORY_EXPANSIONS.getOrDefault(keyword, List.of(keyword))) {
                        String valid = sanitizeRecallTerm(expanded);
                        if (valid != null) terms.add(valid);
                    }
                }
            }
            if (stripped.matches(".*(?:饼|干|茶|水|饮|奶|面包|糖|糕|果|面|肉|薯|豆|酥).*")) {
                terms.add("food");
                terms.add("食品饮料");
            }
        }
        return terms.stream().limit(MAX_RECALL_TERMS).toList();
    }

    private static void addExpandedGroup(List<List<String>> groups, Set<String> seenKeys, String rawItem) {
        if (groups.size() >= MAX_CLAUSE_GROUPS) return;
        String clean = sanitizeRecallTerm(rawItem);
        if (clean == null || NON_PRODUCT_TERMS.contains(clean)) return;
        LinkedHashSet<String> expanded = new LinkedHashSet<>();
        List<String> directExpansion = CATEGORY_EXPANSIONS.get(clean);
        if (directExpansion != null) {
            for (String candidate : directExpansion) {
                String valid = sanitizeRecallTerm(candidate);
                if (valid != null) expanded.add(valid);
            }
        } else {
            expanded.add(clean);
            // 对 3~8 字复合商品名（如“无籽青提”“全麦面包”“原味酸奶”），补入核心尾词或命中的品类同义词，提高精准度与防饿死能力
            for (String keyword : COMPOUND_CATEGORY_KEYWORDS) {
                if (clean.contains(keyword) && !clean.equals(keyword)) {
                    String validKw = sanitizeRecallTerm(keyword);
                    if (validKw != null) expanded.add(validKw);
                }
            }
            if (expanded.size() == 1 && clean.length() >= 4 && clean.length() <= 8 && isPureCjk(clean)) {
                String tail = clean.substring(clean.length() - 2);
                if (!NON_PRODUCT_TERMS.contains(tail)) {
                    expanded.add(tail);
                }
            }
        }
        List<String> bounded = expanded.stream().limit(MAX_RECALL_TERMS).toList();
        if (bounded.isEmpty()) return;
        String key = String.join("|", bounded);
        if (seenKeys.add(key)) {
            groups.add(bounded);
        }
    }

    private static String cleanClauseToken(String raw) {
        if (raw == null || raw.isBlank()) return null;
        String cleaned = raw.replaceAll("[「」“”\"《》（()）\\s]", "").trim();
        cleaned = LEADING_INTENT_PATTERN.matcher(cleaned).replaceFirst("");
        cleaned = TRAILING_FILLER_PATTERN.matcher(cleaned).replaceFirst("");
        cleaned = LEADING_INTENT_PATTERN.matcher(cleaned).replaceFirst("");
        String valid = sanitizeRecallTerm(cleaned);
        if (valid == null || NON_PRODUCT_TERMS.contains(valid)) return null;
        return valid;
    }

    private static String sanitizeRecallTerm(String raw) {
        if (raw == null) return null;
        String stripped = raw.strip().toLowerCase(Locale.ROOT);
        if (stripped.length() < 2 || stripped.length() > 20) return null;
        return VALID_RECALL_TERM.matcher(stripped).matches() ? stripped : null;
    }

    private static boolean isPureCjk(String text) {
        for (int i = 0; i < text.length(); i++) {
            if (Character.UnicodeScript.of(text.charAt(i)) != Character.UnicodeScript.HAN) {
                return false;
            }
        }
        return true;
    }

    /**
     * 多轮增量加购（如携带早餐 uiState 时“再加一款水果，总价别超25元”或“加瓶水”）候选保席重排：
     * 1) 已勾选/保留的画布 SKU 固定排在最前，确保实时价格与库存复验命中；
     * 2) 匹配本轮新增品类（如 category_code='fruit'）或新增词元的候选紧随其后保席进入前排 shortlist，绝不被历史轮次品类淹没；
     * 3) 其余召回候选保持原有 RRF 融合相对顺序置后，不丢弃任何可售商品。
     */
    private static List<AiOfferVO> prioritizeAdditionCandidates(
        List<AiOfferVO> candidates,
        Map<String, SkuOfferVO> offerBySku,
        Set<String> pinnedSkuIds,
        AdditionRecallIntent additionIntent
    ) {
        Map<String, AiOfferVO> candidateBySku = new LinkedHashMap<>(candidates.size() * 2);
        for (AiOfferVO candidate : candidates) {
            candidateBySku.putIfAbsent(candidate.skuId(), candidate);
        }
        List<AiOfferVO> pinned = new ArrayList<>();
        Set<String> placed = new HashSet<>();
        for (String pinnedId : pinnedSkuIds) {
            AiOfferVO matched = candidateBySku.get(pinnedId);
            if (matched != null && placed.add(pinnedId)) {
                pinned.add(matched);
            }
        }
        List<String> nonCodeTerms = additionIntent
            .additionTerms()
            .stream()
            .filter(t -> !KNOWN_CATEGORY_CODES.contains(t))
            .toList();
        List<AiOfferVO> directTermMatches = new ArrayList<>();
        List<AiOfferVO> categoryMatches = new ArrayList<>();
        List<AiOfferVO> remaining = new ArrayList<>();

        for (AiOfferVO candidate : candidates) {
            if (placed.contains(candidate.skuId())) continue;
            String haystack = (
                (candidate.title() == null ? "" : candidate.title()) +
                " " +
                (candidate.specKey() == null ? "" : candidate.specKey()) +
                " " +
                (candidate.description() == null ? "" : candidate.description())
            ).toLowerCase(Locale.ROOT);
            SkuOfferVO rawOffer = offerBySku.get(candidate.skuId());
            String categoryCode = rawOffer != null && rawOffer.categoryCode() != null ? rawOffer.categoryCode().strip().toLowerCase(Locale.ROOT) : "";
            boolean matchesDirect = !nonCodeTerms.isEmpty() && matchesAnyTerm(haystack, nonCodeTerms);
            boolean matchesCategory = !categoryCode.isEmpty() && additionIntent.additionCategoryCodes().contains(categoryCode);
            if (matchesDirect) {
                directTermMatches.add(candidate);
            } else if (matchesCategory) {
                categoryMatches.add(candidate);
            } else {
                remaining.add(candidate);
            }
        }
        if (directTermMatches.isEmpty() && categoryMatches.isEmpty() && pinned.isEmpty()) {
            return candidates;
        }
        List<AiOfferVO> ordered = new ArrayList<>(candidates.size());
        int frontPinnedCount = Math.min(pinned.size(), SHORTLIST_PINNED_FRONT_CAP);
        for (int i = 0; i < frontPinnedCount; i++) {
            ordered.add(pinned.get(i));
        }
        ordered.addAll(directTermMatches);
        ordered.addAll(categoryMatches);
        for (int i = frontPinnedCount; i < pinned.size(); i++) {
            ordered.add(pinned.get(i));
        }
        ordered.addAll(remaining);
        return List.copyOf(ordered);
    }

    /**
     * 多品类组合请求在单次 SQL 召回后，按诉求分组在内存中轮询交错排布候选报价：
     * 避免单一高分品类独占前部席位，同时支持 category_code 归桶，并把其余候选作为独立对等桶参与轮询，不丢弃任何候选。
     */
    private static List<AiOfferVO> diversifyByTermGroups(List<AiOfferVO> candidates, Map<String, SkuOfferVO> offerBySku, List<List<String>> termGroups) {
        List<List<AiOfferVO>> buckets = new ArrayList<>(termGroups.size() + 1);
        for (int i = 0; i < termGroups.size(); i++) {
            buckets.add(new ArrayList<>());
        }
        List<AiOfferVO> categoryOnlyBucket = new ArrayList<>();
        for (AiOfferVO candidate : candidates) {
            SkuOfferVO rawOffer = offerBySku == null ? null : offerBySku.get(candidate.skuId());
            String catCode = rawOffer != null && rawOffer.categoryCode() != null ? rawOffer.categoryCode().strip() : "";
            String haystack = (
                (candidate.title() == null ? "" : candidate.title()) +
                " " +
                (candidate.specKey() == null ? "" : candidate.specKey()) +
                " " +
                (candidate.description() == null ? "" : candidate.description()) +
                (catCode.isEmpty() ? "" : " " + catCode)
            ).toLowerCase(Locale.ROOT);
            int matchedGroup = -1;
            for (int i = 0; i < termGroups.size(); i++) {
                if (matchesAnyTerm(haystack, termGroups.get(i))) {
                    matchedGroup = i;
                    break;
                }
            }
            if (matchedGroup >= 0) {
                buckets.get(matchedGroup).add(candidate);
            } else {
                categoryOnlyBucket.add(candidate);
            }
        }
        if (!categoryOnlyBucket.isEmpty()) {
            buckets.add(categoryOnlyBucket);
        }
        int maxDepth = 0;
        for (List<AiOfferVO> bucket : buckets) {
            if (bucket.size() > maxDepth) {
                maxDepth = bucket.size();
            }
        }
        List<AiOfferVO> interleaved = new ArrayList<>(candidates.size());
        for (int depth = 0; depth < maxDepth; depth++) {
            for (List<AiOfferVO> bucket : buckets) {
                if (depth < bucket.size()) {
                    interleaved.add(bucket.get(depth));
                }
            }
        }
        return List.copyOf(interleaved);
    }

    private static boolean matchesAnyTerm(String haystackLower, List<String> terms) {
        for (String term : terms) {
            if (term != null && !term.isEmpty() && haystackLower.contains(term)) {
                return true;
            }
        }
        return false;
    }

    private record AdditionRecallIntent(boolean additionRequested, List<List<String>> groups, List<String> additionTerms, Set<String> additionCategoryCodes) {
        static final AdditionRecallIntent NONE = new AdditionRecallIntent(false, List.of(), List.of(), Set.of());

        boolean active() {
            return additionRequested && (!groups.isEmpty() || !additionTerms.isEmpty() || !additionCategoryCodes.isEmpty());
        }
    }

    private record LexicalRecallPlan(List<String> effectiveTerms, List<List<String>> termGroups, boolean multiCategoryBundle) {}

    private record PriorAdjustment(
        Set<String> excludedSkuIds,
        Set<String> retainedPriorSkuIds,
        List<String> targetedTitles,
        boolean targetedSwap,
        long cheaperThan
    ) {
        static final PriorAdjustment NONE = new PriorAdjustment(Set.of(), Set.of(), List.of(), false, Long.MAX_VALUE);
    }

    private static boolean matchesItemTitle(String mention, String titleLower) {
        if (mention == null || mention.length() < 2 || titleLower == null || titleLower.isBlank()) return false;
        String strippedTitle = titleLower.replaceAll("[（(][^）)]*[）)]", "").replaceAll("\\s+", "");
        String strippedMention = mention.replaceAll("[（(][^）)]*[）)]", "").replaceAll("\\s+", "");
        if (strippedMention.length() < 2 || strippedTitle.isEmpty()) return false;
        return strippedTitle.contains(strippedMention) || strippedMention.contains(strippedTitle);
    }

    private static List<ProductCandidateSnapshot> sanitizeSnapshots(List<ProductCandidateSnapshot> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        List<ProductCandidateSnapshot> result = new ArrayList<>(raw.size());
        for (ProductCandidateSnapshot snapshot : raw) {
            if (snapshot == null || snapshot.productId() == null || snapshot.productId().isBlank()) continue;
            List<String> cleanSkus =
                snapshot.activeSkuIds() == null
                    ? List.of()
                    : snapshot
                          .activeSkuIds()
                          .stream()
                          .filter(sku -> sku != null && !sku.isBlank())
                          .toList();
            result.add(new ProductCandidateSnapshot(snapshot.productId(), cleanSkus));
        }
        return result;
    }

    private static List<SemanticProductRankVO> sanitizeSemanticRanks(List<SemanticProductRankVO> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        List<SemanticProductRankVO> result = new ArrayList<>(raw.size());
        for (SemanticProductRankVO rank : raw) {
            if (rank == null || rank.productId() == null || rank.rank() <= 0) {
                continue;
            }
            String productId = rank.productId();
            if (productId.isBlank() || productId.length() > 64 || !productId.equals(productId.strip()) || hasControlChar(productId)) {
                continue;
            }
            result.add(rank);
        }
        return result;
    }

    private static long safeAvailableStock(StockVO stock, String offerMerchantId) {
        if (stock == null || stock.onHand() < 0 || stock.reserved() < 0) return 0L;
        if (stock.merchantId() != null && !offerMerchantId.equals(stock.merchantId())) return 0L;
        return Math.max(0L, stock.onHand() - stock.reserved());
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    /** 兜底过滤下架商品、停用规格及异常报价，确保候选快照只保留可售 SKU。 */
    private static List<SkuOfferVO> filterSellableOffers(List<SkuOfferVO> rawOffers) {
        if (rawOffers == null || rawOffers.isEmpty()) return List.of();
        List<SkuOfferVO> valid = new ArrayList<>(rawOffers.size());
        Set<String> seenSkus = new HashSet<>();
        for (SkuOfferVO offer : rawOffers) {
            if (
                offer == null ||
                offer.skuId() == null ||
                offer.skuId().isBlank() ||
                offer.merchantId() == null ||
                offer.merchantId().isBlank() ||
                offer.priceCent() <= 0 ||
                offer.productStatusEnum() != ProductStatusEnumVO.PUBLISHED ||
                offer.skuStatusEnum() != SkuStatusEnumVO.ACTIVE ||
                !seenSkus.add(offer.skuId())
            ) {
                continue;
            }
            valid.add(offer);
        }
        return valid;
    }

    private static Map<String, StockVO> indexStocks(List<StockVO> rawStocks) {
        if (rawStocks == null || rawStocks.isEmpty()) return Map.of();
        Map<String, StockVO> stocks = new HashMap<>(Math.max(8, rawStocks.size() * 2));
        for (StockVO stock : rawStocks) {
            if (stock != null && stock.skuId() != null && !stock.skuId().isBlank()) {
                stocks.putIfAbsent(stock.skuId(), stock);
            }
        }
        return stocks;
    }

    private Future<VectorSyncModels.SemanticSearchResult> submitSemanticRecall(String query) {
        if (query == null || query.isBlank()) return null;
        ExecutorService executor = activeExecutor();
        if (executor == null || executor.isShutdown()) return null;
        Map<String, String> parentMdc = MDC.getCopyOfContextMap();
        Callable<VectorSyncModels.SemanticSearchResult> task = () -> {
            Map<String, String> previousMdc = MDC.getCopyOfContextMap();
            try {
                if (parentMdc == null || parentMdc.isEmpty()) MDC.clear();
                else MDC.setContextMap(parentMdc);
                VectorSyncModels.SemanticSearchResult res = engine.semanticProductSearch(query, SEMANTIC_RECALL_LIMIT);
                return res == null ? new VectorSyncModels.SemanticSearchResult(List.of(), "EXACT", null) : res;
            } finally {
                if (previousMdc == null || previousMdc.isEmpty()) MDC.clear();
                else MDC.setContextMap(previousMdc);
            }
        };
        try {
            return executor.submit(task);
        } catch (RejectedExecutionException rejected) {
            recordProductSemanticDegradation("AI_UNAVAILABLE", FailureDiagnostics.describe(rejected), "pool_rejected");
            return null;
        }
    }

    private SemanticRecallOutcome awaitSemanticRecall(String query, Future<VectorSyncModels.SemanticSearchResult> future, long deadlineNanos, long timeoutMs) {
        if (query == null || query.isBlank()) {
            return new SemanticRecallOutcome(List.of(), null, false, null);
        }
        if (future == null) {
            return new SemanticRecallOutcome(List.of(), null, true, "AI_UNAVAILABLE");
        }
        try {
            final VectorSyncModels.SemanticSearchResult result;
            if (future.isDone()) {
                result = future.get();
            } else {
                long remainingNanos = deadlineNanos - System.nanoTime();
                if (remainingNanos <= 0L) {
                    future.cancel(true);
                    String reason = "milvus".equalsIgnoreCase(configuredVectorBackend) ? "MILVUS_TIMEOUT" : "AI_UNAVAILABLE";
                    recordProductSemanticDegradation(reason, "TimeoutBudgetExceeded", "timeout_budget");
                    return new SemanticRecallOutcome(List.of(), null, true, reason);
                }
                result = future.get(remainingNanos, TimeUnit.NANOSECONDS);
            }
            if (result == null) {
                return new SemanticRecallOutcome(List.of(), null, false, null);
            }
            VectorMetaVO meta = result.vectorMeta();
            boolean degraded = meta != null && meta.degraded();
            String reason = meta != null ? meta.degradeReason() : null;
            IVectorTelemetryPort telemetry = this.vectorTelemetry;
            if (telemetry != null) {
                String cfg = meta != null ? meta.configuredBackend() : configuredVectorBackend;
                String eff = meta != null ? meta.effectiveBackend() : cfg;
                telemetry.recordVectorSearch("product", cfg, eff, degraded, "ok");
                if (degraded && reason != null && !reason.isBlank()) {
                    telemetry.recordVectorFallback("product", reason);
                }
            }
            if (degraded) {
                log.warn(
                    "product_semantic_recall_degraded semantic_degraded=true configured_backend={} effective_backend={} degrade_reason={} fallback_validated={}",
                    meta.configuredBackend(),
                    meta.effectiveBackend(),
                    reason,
                    meta.fallbackValidated()
                );
            }
            return new SemanticRecallOutcome(result.ranks(), meta, degraded, reason);
        } catch (TimeoutException timeout) {
            future.cancel(true);
            String reason = "milvus".equalsIgnoreCase(configuredVectorBackend) ? "MILVUS_TIMEOUT" : "AI_UNAVAILABLE";
            recordProductSemanticDegradation(reason, FailureDiagnostics.describe(timeout), "timeout");
            return new SemanticRecallOutcome(List.of(), null, true, reason);
        } catch (CancellationException cancelled) {
            recordProductSemanticDegradation("AI_UNAVAILABLE", FailureDiagnostics.describe(cancelled), "cancelled");
            return new SemanticRecallOutcome(List.of(), null, true, "AI_UNAVAILABLE");
        } catch (InterruptedException interrupted) {
            future.cancel(true);
            Thread.currentThread().interrupt();
            recordProductSemanticDegradation("AI_UNAVAILABLE", FailureDiagnostics.describe(interrupted), "interrupted");
            return new SemanticRecallOutcome(List.of(), null, true, "AI_UNAVAILABLE");
        } catch (ExecutionException execution) {
            Throwable cause = execution.getCause();
            if (cause instanceof AppException appEx) {
                if (!appEx.isOperationalFailure()) throw appEx;
                String reason = appEx instanceof VectorSyncModels.VectorUnavailableException vecEx ? vecEx.vectorErrorCode() : "AI_UNAVAILABLE";
                recordProductSemanticDegradation(reason, FailureDiagnostics.describe(appEx), "http_503_or_unavailable");
                return new SemanticRecallOutcome(List.of(), null, true, reason);
            }
            if (cause instanceof Error error) throw error;
            // 向量检索依赖的运行期异常统一显式记录降级并回退词面召回，绝不静默伪装为 0 命中。
            recordProductSemanticDegradation("AI_UNAVAILABLE", FailureDiagnostics.describe(cause), "runtime_error");
            return new SemanticRecallOutcome(List.of(), null, true, "AI_UNAVAILABLE");
        }
    }

    private void recordProductSemanticDegradation(String rawReason, String diagnostic, String stage) {
        String safeReason = VectorSyncModels.sanitizeErrorCode(rawReason);
        IVectorTelemetryPort telemetry = this.vectorTelemetry;
        if (telemetry != null) {
            telemetry.recordVectorSearch("product", configuredVectorBackend, "lexical_only", true, "error");
            telemetry.recordVectorFallback("product", safeReason);
        }
        log.warn(
            "商品语义召回显式降级 semantic_degraded=true configured_backend={} degrade_reason={} stage={} diagnostic={}",
            configuredVectorBackend,
            safeReason,
            stage,
            diagnostic
        );
    }

    private record SemanticRecallOutcome(List<SemanticProductRankVO> ranks, VectorMetaVO vectorMeta, boolean degraded, String degradeReason) {}

    /** 语义候选按商品轮询，避免单个商品的多个 SKU 挤占前 12 个候选。 */
    private List<String> semanticSkuOrder(List<SkuOfferVO> offers, List<SemanticProductRankVO> ranks, Set<String> semanticProductIds) {
        Map<String, Integer> rankByProduct = ranks.stream().collect(Collectors.toMap(SemanticProductRankVO::productId, SemanticProductRankVO::rank, Math::min));
        Map<String, List<SkuOfferVO>> byProduct = offers
            .stream()
            .filter(o -> o.productId() != null && semanticProductIds.contains(o.productId()))
            .sorted(Comparator.comparing(SkuOfferVO::skuId))
            .collect(Collectors.groupingBy(SkuOfferVO::productId, LinkedHashMap::new, Collectors.toList()));
        List<String> productOrder = byProduct
            .keySet()
            .stream()
            .sorted(Comparator.comparingInt((String id) -> rankByProduct.getOrDefault(id, Integer.MAX_VALUE)).thenComparing(id -> id))
            .toList();
        List<String> result = new ArrayList<>();
        for (int offset = 0; ; offset++) {
            boolean added = false;
            for (String productId : productOrder) {
                List<SkuOfferVO> productOffers = byProduct.get(productId);
                if (offset < productOffers.size()) {
                    result.add(productOffers.get(offset).skuId());
                    added = true;
                }
            }
            if (!added) return List.copyOf(result);
        }
    }

    public record CandidateSnapshot(
        List<AiOfferVO> candidates,
        List<ProposalItemVO> quotes,
        Map<String, Long> available,
        List<String> semanticSkuIds,
        List<String> excludeSkuIds,
        Map<String, String> categoryCodeBySku,
        boolean semanticDegraded,
        String semanticDegradeReason,
        VectorMetaVO productVectorMeta
    ) {
        public CandidateSnapshot {
            candidates = List.copyOf(candidates);
            quotes = List.copyOf(quotes);
            available = Map.copyOf(available);
            semanticSkuIds = List.copyOf(semanticSkuIds);
            excludeSkuIds = excludeSkuIds == null ? List.of() : List.copyOf(excludeSkuIds);
            categoryCodeBySku = categoryCodeBySku == null ? Map.of() : Map.copyOf(categoryCodeBySku);
            if (productVectorMeta != null && productVectorMeta.degraded()) {
                semanticDegraded = true;
                if (semanticDegradeReason == null || semanticDegradeReason.isBlank()) {
                    semanticDegradeReason = productVectorMeta.degradeReason();
                }
            }
        }

        public CandidateSnapshot(
            List<AiOfferVO> candidates,
            List<ProposalItemVO> quotes,
            Map<String, Long> available,
            List<String> semanticSkuIds,
            List<String> excludeSkuIds,
            Map<String, String> categoryCodeBySku
        ) {
            this(candidates, quotes, available, semanticSkuIds, excludeSkuIds, categoryCodeBySku, false, null, null);
        }

        public CandidateSnapshot(
            List<AiOfferVO> candidates,
            List<ProposalItemVO> quotes,
            Map<String, Long> available,
            List<String> semanticSkuIds,
            List<String> excludeSkuIds
        ) {
            this(candidates, quotes, available, semanticSkuIds, excludeSkuIds, Map.of(), false, null, null);
        }

        public CandidateSnapshot(List<AiOfferVO> candidates, List<ProposalItemVO> quotes, Map<String, Long> available, List<String> semanticSkuIds) {
            this(candidates, quotes, available, semanticSkuIds, List.of(), Map.of(), false, null, null);
        }
    }
}
