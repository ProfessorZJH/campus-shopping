package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeChunkVectorVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorIndexMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorRuntimeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.lang.Nullable;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

/**
 * 权威向量投影三阶段零长锁定时补偿器（ADR-026，替代 ProductVectorSyncJob + AsyncOutbox* + ai_sync_checkpoint）：
 * 1. Phase 1 短事务（REQUIRES_NEW + FOR UPDATE SKIP LOCKED）签发 120s 租约并立即释放行锁；
 * 2. Phase 2 零事务远程执行 Embedding / Milvus Upsert / Delete / Invalidate（EMBEDDED 状态零重复调用 Embedding）；
 * 3. Phase 3 短事务（REQUIRES_NEW）严格按 (product_id, source_version, content_hash, lease_token) 乐观锁 CAS 落库或指数退避；
 * 4. 每次心跳通过 /v1/vectors/runtime 自动感知 Embedding 模型/维度漂移并推进无混维重建。
 */
@Slf4j
@Component
@ConditionalOnProperty(name = "campus.ai.vector.sync-enabled", havingValue = "true")
public class VectorSyncCompensator {

    public static final int DEFAULT_BATCH_SIZE = 32;
    public static final int DEFAULT_LEASE_SECONDS = 120;
    public static final int DEFAULT_MAX_BATCHES_PER_TICK = 16;
    private static final int BASE_BACKOFF_SECONDS = 5;
    private static final int MAX_BACKOFF_SECONDS = 300;
    private static final long SHUTDOWN_WAIT_MS = 2000L;

    private final IVectorSyncRepository vectorSync;
    private final IAiEnginePort engine;

    @Autowired(required = false)
    private IAiResourceRepository resources;

    @Autowired(required = false)
    private IKnowledgeService knowledgeState;

    @Autowired(required = false)
    private KnowledgeEgressPolicy egressPolicy;

    @Autowired(required = false)
    private Clock clock = Clock.systemUTC();

    @Autowired(required = false)
    private ObjectMapper mapper = new ObjectMapper();

    @Value("${campus.ai.vector.backend:exact}")
    private volatile String configuredBackend = "exact";

    @Value("${campus.jobs.enabled:true}")
    private volatile boolean jobsEnabled = true;

    @Value("${campus.ai.vector.async-wakeup-enabled:false}")
    private volatile boolean asyncWakeupEnabled = false;

    private volatile int batchSize = DEFAULT_BATCH_SIZE;
    private volatile int leaseSeconds = DEFAULT_LEASE_SECONDS;
    private volatile int maxBatchesPerTick = DEFAULT_MAX_BATCHES_PER_TICK;
    private volatile boolean jitterEnabled = true;

    private volatile Instant lastSuccess;
    private volatile Instant lastFailure;
    private volatile Thread activeThread;
    private volatile ExecutorService wakeupExecutor;

    private final Object runMonitor = new Object();
    private final Object wakeupLock = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean stopping = new AtomicBoolean(false);
    private final AtomicBoolean wakeupPending = new AtomicBoolean(false);
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong syncedProducts = new AtomicLong();
    private final AtomicLong deletedProducts = new AtomicLong();
    private final AtomicLong syncedDocuments = new AtomicLong();
    private final AtomicLong overlapSkips = new AtomicLong();
    private final AtomicLong afterCommitTriggers = new AtomicLong();

    @Autowired
    public VectorSyncCompensator(IVectorSyncRepository vectorSync, IAiEnginePort engine) {
        this.vectorSync = Objects.requireNonNull(vectorSync, "vectorSync must not be null");
        this.engine = Objects.requireNonNull(engine, "engine must not be null");
    }

    public Instant lastSuccess() {
        return lastSuccess;
    }

    public Instant lastFailure() {
        return lastFailure;
    }

    public long failures() {
        return failures.get();
    }

    public long syncedProducts() {
        return syncedProducts.get();
    }

    public long deletedProducts() {
        return deletedProducts.get();
    }

    public long syncedDocuments() {
        return syncedDocuments.get();
    }

    public long overlapSkips() {
        return overlapSkips.get();
    }

    public long afterCommitTriggers() {
        return afterCommitTriggers.get();
    }

    public boolean isRunning() {
        return running.get();
    }

    public boolean isStopping() {
        return stopping.get();
    }

    public boolean hasPendingWakeup() {
        return wakeupPending.get();
    }

    public void setConfiguredBackend(String backend) {
        this.configuredBackend = backend == null || backend.isBlank() ? "exact" : backend.strip();
    }

    public void setBatchSize(int batchSize) {
        this.batchSize = Math.max(1, Math.min(batchSize, 64));
    }

    public void setLeaseSeconds(int leaseSeconds) {
        this.leaseSeconds = Math.max(5, Math.min(leaseSeconds, 600));
    }

    public void setJitterEnabled(boolean jitterEnabled) {
        this.jitterEnabled = jitterEnabled;
    }

    @PreDestroy
    public void stop() {
        ExecutorService exec;
        synchronized (wakeupLock) {
            stopping.set(true);
            wakeupPending.set(false);
            exec = wakeupExecutor;
            wakeupExecutor = null;
        }
        if (exec != null) {
            exec.shutdownNow();
        }
        boolean wasInterrupted = Thread.currentThread().isInterrupted();
        if (wasInterrupted) {
            return;
        }
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(SHUTDOWN_WAIT_MS);
        synchronized (runMonitor) {
            while (running.get() && activeThread != Thread.currentThread()) {
                long remainingNanos = deadlineNanos - System.nanoTime();
                if (remainingNanos <= 0L) {
                    break;
                }
                try {
                    TimeUnit.NANOSECONDS.timedWait(runMonitor, remainingNanos);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
    }

    /** 定时补偿轮询入口（受多实例 Redis 互斥锁保护，任何协调故障均安全捕获且绝不推进 lastSuccess）。 */
    @Scheduled(fixedDelayString = "${campus.ai.vector.poll-ms:5000}", initialDelayString = "${campus.ai.vector.initial-delay-ms:3000}")
    public void poll() {
        if (!jobsEnabled || stopping.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        runCoordinated();
    }

    /** 公开协调执行入口：若配置 IAiResourceRepository 则经分布式锁互斥执行，否则单实例直接执行。 */
    public boolean runCoordinated() {
        if (stopping.get() || Thread.currentThread().isInterrupted()) {
            return false;
        }
        if (resources == null) {
            return compensateOnce();
        }
        try {
            final boolean[] ran = { false };
            boolean acquired = resources.coordinateVectorSync(() -> ran[0] = compensateOnce());
            return acquired && ran[0];
        } catch (RuntimeException error) {
            recordFailure();
            log.warn("vector_sync_coordination_failed diagnostic={}", FailureDiagnostics.describe(error));
            return false;
        }
    }

    /** 商品写事务提交后标记待补偿信号（回滚事务绝不触发），可选异步唤醒后台补偿。 */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    public void onProductCatalogChanged(ProductCatalogChangedEvent event) {
        if (stopping.get() || event == null || !isSafeId(event.productId())) {
            return;
        }
        wakeupPending.set(true);
        afterCommitTriggers.incrementAndGet();
        if (jobsEnabled && asyncWakeupEnabled) {
            scheduleAsyncWakeup();
        }
    }

    /** 下架/强制下架/商户停业提交后立即 best-effort 通知 Python 驱逐内存与 Milvus 向量（t≈0ms 即时失效）。 */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    public void onProductVectorInvalidation(VectorSyncModels.ProductVectorInvalidationEvent event) {
        if (stopping.get() || event == null || event.items().isEmpty()) {
            return;
        }
        List<VectorSyncModels.ProductDeleteItem> validItems = event
            .items()
            .stream()
            .filter(it -> it != null && isSafeId(it.productId()))
            .toList();
        if (validItems.isEmpty()) {
            return;
        }
        wakeupPending.set(true);
        try {
            engine.invalidateProductVectors(validItems);
        } catch (RuntimeException error) {
            log.warn("vector_product_immediate_invalidate_degraded count={} diagnostic={}", validItems.size(), FailureDiagnostics.describe(error));
        }
    }

    /** 知识版本撤稿提交后立即 best-effort 通知 Python 清理对应文档向量缓存。 */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    public void onKnowledgeVectorInvalidation(VectorSyncModels.KnowledgeVectorInvalidationEvent event) {
        if (stopping.get() || event == null || !isSafeId(event.documentId())) {
            return;
        }
        try {
            engine.deleteKnowledgeVectors(event.documentId().strip());
        } catch (RuntimeException error) {
            log.warn("vector_knowledge_immediate_delete_degraded diagnostic={}", FailureDiagnostics.describe(error));
        }
    }

    /** 执行单轮三阶段向量补偿；线程安全防重入，所有远程 I/O 均在数据库事务之外执行。 */
    public boolean compensateOnce() {
        if (stopping.get() || Thread.currentThread().isInterrupted()) {
            return false;
        }
        if (!running.compareAndSet(false, true)) {
            overlapSkips.incrementAndGet();
            return false;
        }
        activeThread = Thread.currentThread();
        wakeupPending.set(false);
        try {
            RuntimeContext rtCtx = probeRuntimeAndDetectDrift();
            boolean tickFailed = rtCtx.probeFailed();

            if (!stopping.get() && !Thread.currentThread().isInterrupted()) {
                boolean productFailed = compensateProducts(rtCtx);
                tickFailed = tickFailed || productFailed;
            } else {
                tickFailed = true;
            }

            if (!stopping.get() && !Thread.currentThread().isInterrupted()) {
                boolean knowledgeFailed = compensateKnowledge(rtCtx);
                tickFailed = tickFailed || knowledgeFailed;
            } else {
                tickFailed = true;
            }

            if (!stopping.get() && !Thread.currentThread().isInterrupted()) {
                checkRebuildConvergence();
            }

            if (tickFailed) {
                recordFailure();
                return false;
            }
            lastSuccess = effectiveClock().instant();
            lastFailure = null;
            return true;
        } finally {
            activeThread = null;
            running.set(false);
            synchronized (runMonitor) {
                runMonitor.notifyAll();
            }
        }
    }

    private RuntimeContext probeRuntimeAndDetectDrift() {
        String backend = normalizeBackend(configuredBackend);
        VectorRuntimeVO runtime = null;
        boolean probeFailed = false;
        try {
            runtime = engine.vectorRuntime();
        } catch (UnsupportedOperationException ignored) {
            // 仅局部打桩 embed/upsert 的单测替身未实现 vectorRuntime，保持兼容。
        } catch (RuntimeException error) {
            probeFailed = true;
            log.warn("vector_runtime_probe_failed diagnostic={}", FailureDiagnostics.describe(error));
        }

        String activeModel = "";
        int activeDim = 0;
        if (runtime != null) {
            backend = normalizeBackend(runtime.configuredBackend());
            if (runtime.embeddingConfigured() && !runtime.embeddingModel().isBlank() && runtime.embeddingDim() > 0) {
                activeModel = runtime.embeddingModel();
                activeDim = runtime.embeddingDim();
                reconcileScopeDrift(VectorIndexMetaVO.SCOPE_PRODUCT, activeModel, activeDim, runtime.productCollection());
                reconcileScopeDrift(VectorIndexMetaVO.SCOPE_KNOWLEDGE, activeModel, activeDim, runtime.knowledgeCollection());
            }
        }
        if (activeModel.isBlank() || activeDim <= 0) {
            VectorIndexMetaVO productMeta = vectorSync.findIndexMeta(VectorIndexMetaVO.SCOPE_PRODUCT);
            if (productMeta != null && !productMeta.activeModel().isBlank() && productMeta.activeDim() > 0) {
                activeModel = productMeta.activeModel();
                activeDim = productMeta.activeDim();
            }
        }
        return new RuntimeContext(backend, "milvus".equalsIgnoreCase(backend), activeModel, activeDim, probeFailed);
    }

    private void reconcileScopeDrift(String scope, String runtimeModel, int runtimeDim, String collection) {
        VectorIndexMetaVO meta = vectorSync.findIndexMeta(scope);
        if (meta == null || meta.activeModel().isBlank() || meta.activeDim() <= 0) {
            vectorSync.initializeIndexMetaIfBlank(scope, runtimeModel, runtimeDim, collection);
            return;
        }
        if (!runtimeModel.equals(meta.activeModel()) || runtimeDim != meta.activeDim()) {
            log.warn(
                "vector_index_drift_detected scope={} prev_model={} prev_dim={} next_model={} next_dim={}",
                scope,
                meta.activeModel(),
                meta.activeDim(),
                runtimeModel,
                runtimeDim
            );
            vectorSync.beginIndexRebuild(scope, runtimeModel, runtimeDim, collection);
        }
    }

    private void checkRebuildConvergence() {
        for (String scope : List.of(VectorIndexMetaVO.SCOPE_PRODUCT, VectorIndexMetaVO.SCOPE_KNOWLEDGE)) {
            VectorIndexMetaVO meta = vectorSync.findIndexMeta(scope);
            if (meta != null && VectorIndexMetaVO.REBUILD_REBUILDING.equals(meta.rebuildStatus()) && !meta.activeModel().isBlank() && meta.activeDim() > 0) {
                vectorSync.completeIndexRebuildIfConverged(scope, meta.activeModel(), meta.activeDim());
            }
        }
    }

    private boolean compensateProducts(RuntimeContext rtCtx) {
        boolean anyFailed = false;
        int effectiveBatch = Math.max(1, Math.min(batchSize, 64));
        int maxRounds = Math.max(1, maxBatchesPerTick);

        for (int round = 0; round < maxRounds; round++) {
            if (stopping.get() || Thread.currentThread().isInterrupted()) {
                return true;
            }
            String leaseToken = UUID.randomUUID().toString();
            List<ProductVectorStateVO> claimed = vectorSync.claimDueProductVectors(effectiveBatch, leaseToken, leaseSeconds);
            if (claimed == null || claimed.isEmpty()) {
                break;
            }

            List<ProductVectorStateVO> toDelete = new ArrayList<>();
            List<ProductVectorStateVO> readyVectors = new ArrayList<>();
            List<ProductVectorStateVO> needEmbed = new ArrayList<>();

            for (ProductVectorStateVO row : claimed) {
                if (row == null || !isSafeId(row.productId())) {
                    continue;
                }
                if (!row.active() || ProductVectorStateVO.STATUS_PENDING_DELETE.equals(row.syncStatus())) {
                    toDelete.add(row);
                } else if (row.hasReadyVector(rtCtx.activeModel(), rtCtx.activeDim())) {
                    readyVectors.add(row);
                } else {
                    needEmbed.add(row);
                }
            }

            if (!toDelete.isEmpty()) {
                anyFailed = processProductDeletes(toDelete, leaseToken, rtCtx.milvusMode()) || anyFailed;
            }
            if (!readyVectors.isEmpty()) {
                anyFailed = processReadyProductVectors(readyVectors, leaseToken, rtCtx.milvusMode()) || anyFailed;
            }
            if (!needEmbed.isEmpty()) {
                anyFailed = processProductsNeedingEmbedding(needEmbed, leaseToken, rtCtx) || anyFailed;
            }

            if (claimed.size() < effectiveBatch) {
                break;
            }
        }
        return anyFailed;
    }

    private boolean processProductDeletes(List<ProductVectorStateVO> toDelete, String leaseToken, boolean milvusMode) {
        List<VectorSyncModels.ProductDeleteItem> items = toDelete
            .stream()
            .map(r -> new VectorSyncModels.ProductDeleteItem(r.productId(), r.sourceVersion()))
            .toList();
        try {
            if (milvusMode) {
                engine.deleteProductVectors(items);
            } else {
                engine.invalidateProductVectors(items);
            }
            for (ProductVectorStateVO row : toDelete) {
                if (vectorSync.completeProductDeleteCas(row.productId(), row.sourceVersion(), leaseToken, milvusMode)) {
                    deletedProducts.incrementAndGet();
                }
            }
            return false;
        } catch (RuntimeException error) {
            String code = extractErrorCode(error, "MILVUS_UNAVAILABLE");
            log.warn("vector_product_delete_failed count={} error_code={} diagnostic={}", toDelete.size(), code, FailureDiagnostics.describe(error));
            for (ProductVectorStateVO row : toDelete) {
                vectorSync.failProductVectorCas(row.productId(), row.sourceVersion(), leaseToken, computeBackoffSeconds(row.retryCount()), code);
            }
            return true;
        }
    }

    private boolean processReadyProductVectors(List<ProductVectorStateVO> readyRows, String leaseToken, boolean milvusMode) {
        if (!milvusMode) {
            for (ProductVectorStateVO row : readyRows) {
                boolean updated = vectorSync.completeProductVectorCas(
                    row.productId(),
                    row.sourceVersion(),
                    row.contentHash(),
                    leaseToken,
                    row.embeddingModel(),
                    row.embeddingDim(),
                    row.vectorBlob(),
                    row.vectorNorm(),
                    false,
                    ProductVectorStateVO.STATUS_SYNCED
                );
                if (updated) {
                    syncedProducts.incrementAndGet();
                }
            }
            return false;
        }

        Map<ModelDimKey, List<ProductVectorStateVO>> byModel = new LinkedHashMap<>();
        for (ProductVectorStateVO row : readyRows) {
            byModel.computeIfAbsent(new ModelDimKey(row.embeddingModel(), row.embeddingDim()), ignored -> new ArrayList<>()).add(row);
        }

        boolean anyFailed = false;
        for (Map.Entry<ModelDimKey, List<ProductVectorStateVO>> entry : byModel.entrySet()) {
            ModelDimKey key = entry.getKey();
            List<ProductVectorStateVO> group = entry.getValue();
            List<ProductVectorStateVO> validRows = new ArrayList<>(group.size());
            List<VectorSyncModels.ProductUpsertItem> upsertItems = new ArrayList<>(group.size());
            for (ProductVectorStateVO row : group) {
                VectorSyncModels.ProductUpsertItem item = toUpsertItem(row, VectorSyncModels.encodeBase64(row.vectorBlob()), row.vectorNorm());
                if (item == null) {
                    anyFailed = true;
                    vectorSync.failProductVectorCas(
                        row.productId(),
                        row.sourceVersion(),
                        leaseToken,
                        computeBackoffSeconds(row.retryCount()),
                        "FALLBACK_PRECHECK_FAILED"
                    );
                } else {
                    validRows.add(row);
                    upsertItems.add(item);
                }
            }
            if (upsertItems.isEmpty()) {
                continue;
            }
            try {
                engine.upsertProductVectors(key.model(), key.dim(), upsertItems);
                for (ProductVectorStateVO row : validRows) {
                    boolean updated = vectorSync.completeProductVectorCas(
                        row.productId(),
                        row.sourceVersion(),
                        row.contentHash(),
                        leaseToken,
                        key.model(),
                        key.dim(),
                        row.vectorBlob(),
                        row.vectorNorm(),
                        true,
                        ProductVectorStateVO.STATUS_SYNCED
                    );
                    if (updated) {
                        syncedProducts.incrementAndGet();
                    }
                }
            } catch (RuntimeException error) {
                anyFailed = true;
                String code = extractErrorCode(error, "MILVUS_UNAVAILABLE");
                log.warn(
                    "vector_product_milvus_upsert_failed stage=reuse_embedded count={} error_code={} diagnostic={}",
                    validRows.size(),
                    code,
                    FailureDiagnostics.describe(error)
                );
                for (ProductVectorStateVO row : validRows) {
                    vectorSync.failProductVectorCas(row.productId(), row.sourceVersion(), leaseToken, computeBackoffSeconds(row.retryCount()), code);
                }
            }
        }
        return anyFailed;
    }

    private boolean processProductsNeedingEmbedding(List<ProductVectorStateVO> needEmbed, String leaseToken, RuntimeContext rtCtx) {
        List<VectorSyncModels.EmbedItem> embedItems = needEmbed
            .stream()
            .map(r -> new VectorSyncModels.EmbedItem(r.productId(), r.sourceVersion(), r.contentHash(), r.indexText()))
            .toList();

        final VectorSyncModels.EmbedBatchResult embedResult;
        try {
            embedResult = engine.embedVectors("passage", embedItems);
        } catch (RuntimeException error) {
            String code = extractErrorCode(error, "EMBEDDING_UNAVAILABLE");
            log.warn("vector_product_embed_failed count={} error_code={} diagnostic={}", needEmbed.size(), code, FailureDiagnostics.describe(error));
            for (ProductVectorStateVO row : needEmbed) {
                vectorSync.failProductVectorCas(row.productId(), row.sourceVersion(), leaseToken, computeBackoffSeconds(row.retryCount()), code);
            }
            return true;
        }

        if (
            embedResult == null ||
            embedResult.vectors() == null ||
            embedResult.embeddingModel() == null ||
            embedResult.embeddingModel().isBlank() ||
            embedResult.embeddingDim() <= 0
        ) {
            for (ProductVectorStateVO row : needEmbed) {
                vectorSync.failProductVectorCas(
                    row.productId(),
                    row.sourceVersion(),
                    leaseToken,
                    computeBackoffSeconds(row.retryCount()),
                    "EMBEDDING_UNAVAILABLE"
                );
            }
            return true;
        }

        String model = embedResult.embeddingModel().strip();
        int dim = embedResult.embeddingDim();
        if (rtCtx.activeModel().isBlank() || rtCtx.activeDim() <= 0) {
            vectorSync.initializeIndexMetaIfBlank(VectorIndexMetaVO.SCOPE_PRODUCT, model, dim, "");
        }

        Map<String, VectorSyncModels.EmbeddedVector> byId = new LinkedHashMap<>();
        for (VectorSyncModels.EmbeddedVector ev : embedResult.vectors()) {
            if (ev != null && ev.id() != null) {
                byId.put(ev.id(), ev);
            }
        }

        boolean anyFailed = false;
        if (!rtCtx.milvusMode()) {
            for (ProductVectorStateVO row : needEmbed) {
                VectorSyncModels.EmbeddedVector ev = byId.get(row.productId());
                if (!matchesExpectedVersion(row, ev)) {
                    anyFailed = true;
                    vectorSync.failProductVectorCas(
                        row.productId(),
                        row.sourceVersion(),
                        leaseToken,
                        computeBackoffSeconds(row.retryCount()),
                        "EMBEDDING_UPSTREAM_ERROR"
                    );
                    continue;
                }
                boolean updated = vectorSync.completeProductVectorCas(
                    row.productId(),
                    row.sourceVersion(),
                    row.contentHash(),
                    leaseToken,
                    model,
                    dim,
                    ev.vectorBlob(),
                    ev.vectorNorm(),
                    false,
                    ProductVectorStateVO.STATUS_SYNCED
                );
                if (updated) {
                    syncedProducts.incrementAndGet();
                }
            }
            return anyFailed;
        }

        // Milvus 模式：先以乐观锁将新生成向量持久化为 EMBEDDED（保持租约）；若并发更新已推进 source_version 则自动跳过旧向量推送。
        List<PersistedEmbeddedProduct> persisted = new ArrayList<>(needEmbed.size());
        for (ProductVectorStateVO row : needEmbed) {
            VectorSyncModels.EmbeddedVector ev = byId.get(row.productId());
            if (!matchesExpectedVersion(row, ev)) {
                anyFailed = true;
                vectorSync.failProductVectorCas(
                    row.productId(),
                    row.sourceVersion(),
                    leaseToken,
                    computeBackoffSeconds(row.retryCount()),
                    "EMBEDDING_UPSTREAM_ERROR"
                );
                continue;
            }
            boolean casOk = vectorSync.persistProductEmbeddedKeepLeaseCas(
                row.productId(),
                row.sourceVersion(),
                row.contentHash(),
                leaseToken,
                model,
                dim,
                ev.vectorBlob(),
                ev.vectorNorm()
            );
            if (casOk) {
                persisted.add(new PersistedEmbeddedProduct(row, ev));
            }
        }

        if (persisted.isEmpty()) {
            return anyFailed;
        }

        List<PersistedEmbeddedProduct> validPersisted = new ArrayList<>(persisted.size());
        List<VectorSyncModels.ProductUpsertItem> upsertItems = new ArrayList<>(persisted.size());
        for (PersistedEmbeddedProduct p : persisted) {
            String vecBase64 =
                p.ev().vectorBase64() != null && !p.ev().vectorBase64().isBlank() ? p.ev().vectorBase64() : VectorSyncModels.encodeBase64(p.ev().vectorBlob());
            VectorSyncModels.ProductUpsertItem item = toUpsertItem(p.row(), vecBase64, p.ev().vectorNorm());
            if (item == null) {
                anyFailed = true;
                vectorSync.failProductVectorCas(
                    p.row().productId(),
                    p.row().sourceVersion(),
                    leaseToken,
                    computeBackoffSeconds(p.row().retryCount()),
                    "FALLBACK_PRECHECK_FAILED"
                );
            } else {
                validPersisted.add(p);
                upsertItems.add(item);
            }
        }
        if (upsertItems.isEmpty()) {
            return anyFailed;
        }

        try {
            engine.upsertProductVectors(model, dim, upsertItems);
            for (PersistedEmbeddedProduct p : validPersisted) {
                boolean updated = vectorSync.completeProductVectorCas(
                    p.row().productId(),
                    p.row().sourceVersion(),
                    p.row().contentHash(),
                    leaseToken,
                    model,
                    dim,
                    p.ev().vectorBlob(),
                    p.ev().vectorNorm(),
                    true,
                    ProductVectorStateVO.STATUS_SYNCED
                );
                if (updated) {
                    syncedProducts.incrementAndGet();
                }
            }
        } catch (RuntimeException error) {
            anyFailed = true;
            String code = extractErrorCode(error, "MILVUS_UNAVAILABLE");
            log.warn(
                "vector_product_milvus_upsert_failed stage=post_embed count={} error_code={} diagnostic={}",
                validPersisted.size(),
                code,
                FailureDiagnostics.describe(error)
            );
            for (PersistedEmbeddedProduct p : validPersisted) {
                vectorSync.failProductVectorCas(p.row().productId(), p.row().sourceVersion(), leaseToken, computeBackoffSeconds(p.row().retryCount()), code);
            }
        }
        return anyFailed;
    }

    private boolean compensateKnowledge(RuntimeContext rtCtx) {
        int effectiveBatch = Math.max(1, Math.min(batchSize, 64));
        List<VectorSyncModels.KnowledgeCompensateTarget> dueDocs = vectorSync.findDueKnowledgeCompensations(effectiveBatch);
        if (dueDocs == null || dueDocs.isEmpty()) {
            return false;
        }

        boolean anyFailed = false;
        for (VectorSyncModels.KnowledgeCompensateTarget target : dueDocs) {
            if (stopping.get() || Thread.currentThread().isInterrupted()) {
                return true;
            }
            if (target == null || !isSafeId(target.documentId())) {
                continue;
            }
            boolean external = egressPolicy != null && egressPolicy.allows(target.visibility(), target.baseId(), target.merchantId());

            if (rtCtx.milvusMode() && external && canReuseKnowledgeChunksForMilvus(target, rtCtx)) {
                List<KnowledgeChunkVectorVO> existingChunks = vectorSync.findDocumentChunks(target.documentId());
                if (!existingChunks.isEmpty()) {
                    anyFailed = pushExistingKnowledgeChunksToMilvus(target, existingChunks) || anyFailed;
                    continue;
                }
            }

            anyFailed = embedAndPersistKnowledgeDocument(target, external, rtCtx) || anyFailed;
        }
        return anyFailed;
    }

    private boolean canReuseKnowledgeChunksForMilvus(VectorSyncModels.KnowledgeCompensateTarget target, RuntimeContext rtCtx) {
        if (target.embeddingModel() == null || target.embeddingModel().isBlank() || target.embeddingDim() <= 0) {
            return false;
        }
        if (VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(target.embeddingModel())) {
            return false;
        }
        if (!rtCtx.activeModel().isBlank() && !rtCtx.activeModel().equals(target.embeddingModel())) {
            return false;
        }
        if (rtCtx.activeDim() > 0 && rtCtx.activeDim() != target.embeddingDim()) {
            return false;
        }
        return "PENDING".equals(target.milvusSyncStatus()) || "FAILED".equals(target.milvusSyncStatus());
    }

    private boolean pushExistingKnowledgeChunksToMilvus(VectorSyncModels.KnowledgeCompensateTarget target, List<KnowledgeChunkVectorVO> chunks) {
        List<VectorSyncModels.KnowledgeUpsertItem> items = chunks
            .stream()
            .map(c ->
                new VectorSyncModels.KnowledgeUpsertItem(
                    c.chunkId(),
                    c.documentId(),
                    c.rootId(),
                    c.baseId(),
                    c.merchantId(),
                    c.visibility(),
                    c.documentVersion(),
                    c.sourceVersion(),
                    c.ordinal(),
                    c.title(),
                    c.body(),
                    c.contentHash(),
                    true,
                    c.active(),
                    VectorSyncModels.encodeBase64(c.vectorBlob()),
                    c.vectorNorm()
                )
            )
            .toList();
        try {
            engine.upsertKnowledgeVectors(target.embeddingModel(), target.embeddingDim(), items);
            vectorSync.markKnowledgeMilvusSynced(target.documentId(), target.version());
            syncedDocuments.incrementAndGet();
            return false;
        } catch (RuntimeException error) {
            String code = extractErrorCode(error, "MILVUS_UNAVAILABLE");
            log.warn("vector_knowledge_milvus_upsert_failed stage=reuse_chunks error_code={} diagnostic={}", code, FailureDiagnostics.describe(error));
            vectorSync.markKnowledgeSyncFailed(target.documentId(), target.version(), true, computeBackoffSeconds(target.retryCount()), code);
            return true;
        }
    }

    private boolean embedAndPersistKnowledgeDocument(VectorSyncModels.KnowledgeCompensateTarget target, boolean external, RuntimeContext rtCtx) {
        KnowledgeIndexAttemptVO attempt = null;
        if (knowledgeState != null) {
            try {
                attempt = knowledgeState.beginIndex(target.documentId());
            } catch (RuntimeException conflict) {
                log.debug("vector_knowledge_claim_skipped diagnostic={}", FailureDiagnostics.describe(conflict));
                return false;
            }
            if (attempt == null) {
                return false;
            }
        }

        final VectorSyncModels.KnowledgeChunkEmbedResult embedResult;
        try {
            embedResult = engine.chunkEmbedKnowledge(target.documentId(), target.version(), target.title(), target.content(), external);
        } catch (RuntimeException error) {
            String code = extractErrorCode(error, "EMBEDDING_UNAVAILABLE");
            log.warn("vector_knowledge_chunk_embed_failed error_code={} diagnostic={}", code, FailureDiagnostics.describe(error));
            if (attempt != null && knowledgeState != null) {
                knowledgeState.completeIndex(attempt, false, "索引构建失败，可检查服务配置后重试");
            }
            vectorSync.markKnowledgeSyncFailed(target.documentId(), target.version(), false, computeBackoffSeconds(target.retryCount()), code);
            return true;
        }

        if (
            embedResult == null ||
            embedResult.chunks() == null ||
            embedResult.chunks().isEmpty() ||
            embedResult.embeddingModel() == null ||
            embedResult.embeddingModel().isBlank() ||
            embedResult.embeddingDim() <= 0
        ) {
            log.warn("vector_knowledge_chunk_embed_invalid document_id={} version={}", target.documentId(), target.version());
            if (attempt != null && knowledgeState != null) {
                knowledgeState.completeIndex(attempt, false, "索引构建失败，可检查服务配置后重试");
            }
            vectorSync.markKnowledgeSyncFailed(
                target.documentId(),
                target.version(),
                false,
                computeBackoffSeconds(target.retryCount()),
                "EMBEDDING_UPSTREAM_ERROR"
            );
            return true;
        }

        if (
            external && (rtCtx.activeModel().isBlank() || rtCtx.activeDim() <= 0) && !VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(embedResult.embeddingModel())
        ) {
            vectorSync.initializeIndexMetaIfBlank(VectorIndexMetaVO.SCOPE_KNOWLEDGE, embedResult.embeddingModel(), embedResult.embeddingDim(), "");
        }

        boolean docActive = "PUBLISHED".equals(target.status());
        boolean needMilvus = rtCtx.milvusMode() && external && !VectorSyncModels.LOCAL_INTERNAL_MODEL.equals(embedResult.embeddingModel());
        String milvusSyncStatus = needMilvus ? "PENDING" : "NOT_REQUIRED";
        String chunkSyncStatus = needMilvus ? "EMBEDDED" : "SYNCED";
        boolean markReadyImmediately = !needMilvus;

        KnowledgeDocumentVO docSnapshot = new KnowledgeDocumentVO(
            target.documentId(),
            target.rootId(),
            target.baseId(),
            target.title(),
            target.merchantId(),
            target.visibility(),
            target.version(),
            target.status(),
            target.indexStatus(),
            target.content(),
            "",
            effectiveClock().instant()
        );

        List<KnowledgeChunkVectorVO> chunkVOs = embedResult
            .chunks()
            .stream()
            .map(c ->
                new KnowledgeChunkVectorVO(
                    c.chunkId(),
                    target.documentId(),
                    target.rootId(),
                    target.baseId(),
                    target.merchantId(),
                    target.visibility(),
                    target.version(),
                    target.version(),
                    c.ordinal(),
                    c.title(),
                    c.body(),
                    c.contentHash(),
                    external,
                    docActive,
                    embedResult.embeddingModel(),
                    embedResult.embeddingDim(),
                    c.vectorBlob(),
                    c.vectorNorm(),
                    chunkSyncStatus,
                    0,
                    null,
                    "",
                    null
                )
            )
            .toList();

        boolean saved = vectorSync.saveKnowledgeChunksAtomically(
            docSnapshot,
            attempt == null ? null : attempt.token(),
            VectorSyncModels.sha256Hex(target.content()),
            docActive,
            external,
            embedResult.embeddingModel(),
            embedResult.embeddingDim(),
            chunkVOs,
            milvusSyncStatus,
            chunkSyncStatus,
            markReadyImmediately
        );
        if (!saved) {
            if (attempt != null && knowledgeState != null) {
                boolean released = knowledgeState.completeIndex(attempt, false, "索引版本已变更，等待重新同步");
                if (released) {
                    vectorSync.markKnowledgeSyncFailed(
                        target.documentId(),
                        target.version(),
                        false,
                        computeBackoffSeconds(target.retryCount()),
                        "FALLBACK_PRECHECK_FAILED"
                    );
                }
            }
            return false;
        }

        if (!needMilvus) {
            syncedDocuments.incrementAndGet();
            return false;
        }

        List<VectorSyncModels.KnowledgeUpsertItem> upsertItems = embedResult
            .chunks()
            .stream()
            .map(c ->
                new VectorSyncModels.KnowledgeUpsertItem(
                    c.chunkId(),
                    target.documentId(),
                    target.rootId(),
                    target.baseId(),
                    target.merchantId(),
                    target.visibility(),
                    target.version(),
                    target.version(),
                    c.ordinal(),
                    c.title(),
                    c.body(),
                    c.contentHash(),
                    true,
                    docActive,
                    c.vectorBase64() != null && !c.vectorBase64().isBlank() ? c.vectorBase64() : VectorSyncModels.encodeBase64(c.vectorBlob()),
                    c.vectorNorm()
                )
            )
            .toList();

        try {
            engine.upsertKnowledgeVectors(embedResult.embeddingModel(), embedResult.embeddingDim(), upsertItems);
            vectorSync.markKnowledgeMilvusSynced(target.documentId(), target.version());
            syncedDocuments.incrementAndGet();
            return false;
        } catch (RuntimeException error) {
            String code = extractErrorCode(error, "MILVUS_UNAVAILABLE");
            log.warn("vector_knowledge_milvus_upsert_failed stage=post_embed error_code={} diagnostic={}", code, FailureDiagnostics.describe(error));
            if (attempt != null && knowledgeState != null) {
                knowledgeState.completeIndex(attempt, false, "索引构建失败，可检查服务配置后重试");
            }
            vectorSync.markKnowledgeSyncFailed(target.documentId(), target.version(), true, computeBackoffSeconds(target.retryCount()), code);
            return true;
        }
    }

    /** 计算指数退避秒数：min(300s, 5s * 2^retryCount)，默认附加 ±15% 随机抖动。 */
    public int computeBackoffSeconds(int retryCount) {
        int shift = Math.max(0, Math.min(retryCount, 8));
        long base = Math.min(MAX_BACKOFF_SECONDS, (long) BASE_BACKOFF_SECONDS << shift);
        if (!jitterEnabled) {
            return (int) Math.max(1L, base);
        }
        double factor = 0.85d + ThreadLocalRandom.current().nextDouble(0.30d);
        long jittered = Math.round(base * factor);
        return (int) Math.max(1L, Math.min(MAX_BACKOFF_SECONDS, jittered));
    }

    @Nullable
    private VectorSyncModels.ProductUpsertItem toUpsertItem(ProductVectorStateVO row, String vectorBase64, double vectorNorm) {
        ParsedFilterMeta meta = parseFilterMeta(row.productId(), row.sourceVersion(), row.filterMetaJson());
        if (meta == null) {
            return null;
        }
        return new VectorSyncModels.ProductUpsertItem(
            row.productId(),
            row.merchantId(),
            row.categoryCode(),
            row.active(),
            row.sourceVersion(),
            row.contentHash(),
            meta.minPriceCent(),
            meta.attributes(),
            vectorBase64,
            vectorNorm > 0.0d ? vectorNorm : 1.0d,
            row.indexText()
        );
    }

    @Nullable
    private ParsedFilterMeta parseFilterMeta(String productId, long sourceVersion, @Nullable String rawJson) {
        if (rawJson == null || rawJson.isBlank()) {
            return new ParsedFilterMeta(0L, Map.of());
        }
        ObjectMapper effectiveMapper = mapper == null ? new ObjectMapper() : mapper;
        try {
            JsonNode root = effectiveMapper.readTree(rawJson);
            if (root == null || !root.isObject()) {
                log.warn("vector_product_filter_meta_corrupted product_id={} source_version={} reason=non_object_json", productId, sourceVersion);
                return null;
            }
            long minPrice = Math.max(0L, root.path("minPriceCent").asLong(0L));
            Map<String, String> attrs = new LinkedHashMap<>();
            JsonNode attrNode = root.get("attributes");
            if (attrNode != null && attrNode.isObject()) {
                var fields = attrNode.fields();
                while (fields.hasNext()) {
                    var f = fields.next();
                    if (f.getKey() != null && !f.getKey().isBlank() && f.getValue() != null && !f.getValue().isNull()) {
                        JsonNode valNode = f.getValue();
                        String textVal;
                        if (valNode.isArray()) {
                            List<String> items = new ArrayList<>();
                            for (JsonNode elem : valNode) {
                                if (elem != null && !elem.isNull()) {
                                    String itemText = elem.asText("").strip();
                                    if (!itemText.isEmpty()) items.add(itemText);
                                }
                            }
                            textVal = String.join(",", items);
                        } else {
                            textVal = valNode.asText("").strip();
                        }
                        if (!textVal.isEmpty() && attrs.size() < 32) {
                            attrs.put(f.getKey().strip(), textVal);
                        }
                    }
                }
            }
            return new ParsedFilterMeta(minPrice, Map.copyOf(attrs));
        } catch (Exception error) {
            log.warn(
                "vector_product_filter_meta_corrupted product_id={} source_version={} diagnostic={}",
                productId,
                sourceVersion,
                FailureDiagnostics.describe(error)
            );
            return null;
        }
    }

    private void scheduleAsyncWakeup() {
        ExecutorService exec = ensureWakeupExecutor();
        if (exec == null || exec.isShutdown()) {
            return;
        }
        try {
            exec.execute(() -> {
                if (!stopping.get() && wakeupPending.get()) {
                    runCoordinated();
                }
            });
        } catch (RejectedExecutionException ignored) {
            // 单线程队列已有待执行唤醒，无需重复投递。
        }
    }

    private ExecutorService ensureWakeupExecutor() {
        synchronized (wakeupLock) {
            if (stopping.get()) {
                return null;
            }
            if (wakeupExecutor == null) {
                wakeupExecutor = Executors.newSingleThreadExecutor(r -> {
                    Thread t = new Thread(r, "vector-sync-wakeup");
                    t.setDaemon(true);
                    return t;
                });
            }
            return wakeupExecutor;
        }
    }

    private void recordFailure() {
        failures.incrementAndGet();
        lastFailure = effectiveClock().instant();
    }

    private Clock effectiveClock() {
        return clock == null ? Clock.systemUTC() : clock;
    }

    private static boolean matchesExpectedVersion(ProductVectorStateVO row, @Nullable VectorSyncModels.EmbeddedVector ev) {
        if (ev == null || ev.vectorBlob() == null || ev.vectorBlob().length == 0) {
            return false;
        }
        if (ev.sourceVersion() > 0L && ev.sourceVersion() != row.sourceVersion()) {
            return false;
        }
        if (ev.contentHash() != null && !ev.contentHash().isBlank() && !ev.contentHash().equals(row.contentHash())) {
            return false;
        }
        return true;
    }

    private static String extractErrorCode(RuntimeException error, String fallbackCode) {
        if (error instanceof VectorSyncModels.VectorUnavailableException vecEx) {
            return vecEx.vectorErrorCode();
        }
        if (error instanceof AppException) {
            return VectorSyncModels.sanitizeErrorCode(fallbackCode);
        }
        return VectorSyncModels.sanitizeErrorCode(fallbackCode);
    }

    private static String normalizeBackend(String raw) {
        return "milvus".equalsIgnoreCase(raw == null ? "" : raw.strip()) ? "milvus" : "exact";
    }

    private static boolean isSafeId(@Nullable String id) {
        if (id == null) return false;
        String trimmed = id.strip();
        if (trimmed.isEmpty() || trimmed.length() > 64) return false;
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isISOControl(trimmed.charAt(i))) return false;
        }
        return true;
    }

    private record RuntimeContext(String backend, boolean milvusMode, String activeModel, int activeDim, boolean probeFailed) {}

    private record ModelDimKey(String model, int dim) {}

    private record PersistedEmbeddedProduct(ProductVectorStateVO row, VectorSyncModels.EmbeddedVector ev) {}

    private record ParsedFilterMeta(long minPriceCent, Map<String, String> attributes) {}
}
