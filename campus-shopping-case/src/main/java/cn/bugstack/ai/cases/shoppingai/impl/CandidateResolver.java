package cn.bugstack.ai.cases.shoppingai.impl;

import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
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
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.DisposableBean;

/** 只负责把召回结果解析为经过 Java 事实复核的候选快照，不负责会话或事务编排。 */
public final class CandidateResolver implements AutoCloseable, DisposableBean {

    private static final Logger log = LoggerFactory.getLogger(CandidateResolver.class);
    private static final Pattern REPLACE_PATTERN = Pattern.compile("换一个|换一款|还有别的|类似的");
    private static final Pattern CHEAPER_PATTERN = Pattern.compile("便宜点|便宜一些|更便宜");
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
        Checks.require(recall != null, ResponseCode.ILLEGAL_PARAMETER);
        String safeQuestion = question == null ? "" : question;
        List<String> recallTerms = recall.terms() == null ? List.of() : recall.terms();

        // 词面召回（MySQL 全量公开商品）与可选语义召回（Python/Milvus）并发扇出：
        // 语义路使用有界超时与独立守护线程（透传 MDC），超时/不可用/池满/向量异常时优雅降级纯词面召回，最终 RRF 融合顺序保持确定性一致。
        long startedNanos = System.nanoTime();
        long timeoutMs = this.semanticTimeoutMs;
        long semanticDeadlineNanos = startedNanos + TimeUnit.MILLISECONDS.toNanos(timeoutMs);

        Future<List<SemanticProductRankVO>> semanticFuture = submitSemanticRecall(recall.query());
        List<ProductCandidateSnapshot> lexical;
        try {
            List<ProductCandidateSnapshot> recalled = catalog.candidateRecall(recallTerms, LEXICAL_RECALL_LIMIT);
            lexical = sanitizeSnapshots(recalled);
        } catch (RuntimeException | Error failure) {
            if (semanticFuture != null) semanticFuture.cancel(true);
            throw failure;
        }

        List<SemanticProductRankVO> semanticRanks = sanitizeSemanticRanks(awaitSemanticRecall(semanticFuture, semanticDeadlineNanos, timeoutMs));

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
        List<String> ids = RecommendationPolicy.sampleSkus(products.stream().map(ProductCandidateSnapshot::activeSkuIds).toList());
        List<SkuOfferVO> offers = filterSellableOffers(catalog.availableOffers(ids));
        Map<String, StockVO> stocks = indexStocks(inventory.stocks(ids));
        List<AiOfferVO> candidates = offers
            .stream()
            .map(o -> {
                long availableQty = safeAvailableStock(stocks.get(o.skuId()), o.merchantId());
                return new AiOfferVO(o.skuId(), o.merchantId(), o.title(), o.specKey(), o.description(), o.priceCent(), availableQty);
            })
            .filter(o -> o.available() > 0)
            .toList();

        Set<String> excludedSkuIds = new HashSet<>();
        long cheaperThan = Long.MAX_VALUE;
        if (prior != null && prior.items() != null && !prior.items().isEmpty()) {
            if (REPLACE_PATTERN.matcher(safeQuestion).find()) {
                for (ProposalItemVO item : prior.items()) {
                    if (item != null && item.skuId() != null) excludedSkuIds.add(item.skuId());
                }
            }
            if (CHEAPER_PATTERN.matcher(safeQuestion).find()) {
                for (ProposalItemVO item : prior.items()) {
                    if (item != null && item.priceCent() > 0) cheaperThan = Math.min(cheaperThan, item.priceCent());
                }
            }
        }
        final long cheaperLimit = cheaperThan;
        candidates = candidates
            .stream()
            .filter(o -> !excludedSkuIds.contains(o.skuId()) && o.priceCent() < cheaperLimit)
            .toList();
        Set<String> candidateIds = candidates.stream().map(AiOfferVO::skuId).collect(Collectors.toSet());
        offers = offers
            .stream()
            .filter(o -> candidateIds.contains(o.skuId()))
            .toList();

        List<String> semanticSkuIds = semanticSkuOrder(offers, semanticRanks, semanticProductIds);
        List<ProposalItemVO> quotes = offers
            .stream()
            .map(o -> new ProposalItemVO(o.skuId(), o.merchantId(), o.title(), o.specKey(), o.priceCent(), o.version(), 1, o.imageUrl(), o.productId()))
            .toList();
        Map<String, Long> available = new HashMap<>(Math.max(8, candidates.size() * 2));
        candidates.forEach(c -> available.put(c.skuId(), c.available()));
        return new CandidateSnapshot(candidates, quotes, available, semanticSkuIds);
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

    private Future<List<SemanticProductRankVO>> submitSemanticRecall(String query) {
        if (query == null || query.isBlank()) return null;
        ExecutorService executor = activeExecutor();
        if (executor == null || executor.isShutdown()) return null;
        Map<String, String> parentMdc = MDC.getCopyOfContextMap();
        Callable<List<SemanticProductRankVO>> task = () -> {
            Map<String, String> previousMdc = MDC.getCopyOfContextMap();
            try {
                if (parentMdc == null || parentMdc.isEmpty()) MDC.clear();
                else MDC.setContextMap(parentMdc);
                List<SemanticProductRankVO> ranks = engine.semanticProductRanks(query, SEMANTIC_RECALL_LIMIT);
                return ranks == null ? List.of() : ranks;
            } finally {
                if (previousMdc == null || previousMdc.isEmpty()) MDC.clear();
                else MDC.setContextMap(previousMdc);
            }
        };
        try {
            return executor.submit(task);
        } catch (RejectedExecutionException rejected) {
            log.warn("商品语义召回线程池繁忙降级 diagnostic={}", FailureDiagnostics.describe(rejected));
            return null;
        }
    }

    private List<SemanticProductRankVO> awaitSemanticRecall(Future<List<SemanticProductRankVO>> future, long deadlineNanos, long timeoutMs) {
        if (future == null) return List.of();
        try {
            if (future.isDone()) {
                List<SemanticProductRankVO> ranks = future.get();
                return ranks == null ? List.of() : ranks;
            }
            long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0L) {
                future.cancel(true);
                log.warn("商品语义召回超时降级 timeoutMs={} diagnostic=TimeoutBudgetExceeded", timeoutMs);
                return List.of();
            }
            List<SemanticProductRankVO> ranks = future.get(remainingNanos, TimeUnit.NANOSECONDS);
            return ranks == null ? List.of() : ranks;
        } catch (TimeoutException timeout) {
            future.cancel(true);
            log.warn("商品语义召回超时降级 timeoutMs={} diagnostic={}", timeoutMs, FailureDiagnostics.describe(timeout));
            return List.of();
        } catch (CancellationException cancelled) {
            log.warn("商品语义召回已取消降级 diagnostic={}", FailureDiagnostics.describe(cancelled));
            return List.of();
        } catch (InterruptedException interrupted) {
            future.cancel(true);
            Thread.currentThread().interrupt();
            log.warn("商品语义召回被中断降级 diagnostic={}", FailureDiagnostics.describe(interrupted));
            return List.of();
        } catch (ExecutionException execution) {
            Throwable cause = execution.getCause();
            if (cause instanceof AppException appEx) {
                if (!appEx.isOperationalFailure()) throw appEx;
                log.warn("商品语义召回降级 diagnostic={}", FailureDiagnostics.describe(appEx));
                return List.of();
            }
            if (cause instanceof Error error) throw error;
            // 向量检索依赖的运行期异常统一安全降级为纯词面召回，不中断导购轮次。
            log.warn("商品语义召回运行期故障降级 diagnostic={}", FailureDiagnostics.describe(cause));
            return List.of();
        }
    }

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

    public record CandidateSnapshot(List<AiOfferVO> candidates, List<ProposalItemVO> quotes, Map<String, Long> available, List<String> semanticSkuIds) {
        public CandidateSnapshot {
            candidates = List.copyOf(candidates);
            quotes = List.copyOf(quotes);
            available = Map.copyOf(available);
            semanticSkuIds = List.copyOf(semanticSkuIds);
        }
    }
}
