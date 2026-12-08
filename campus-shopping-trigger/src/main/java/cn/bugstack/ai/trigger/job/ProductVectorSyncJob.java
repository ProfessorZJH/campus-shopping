package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAsyncOutboxRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxPayload;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskTypeEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.PreDestroy;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.event.TransactionPhase;
import org.springframework.transaction.event.TransactionalEventListener;

/** 事件驱动增量同步与周期全量核对并存；实时复核数据库公开状态后再写入或删除向量索引。 */
@Slf4j
@Component
@ConditionalOnProperty(name = "campus.ai.product-sync.enabled", havingValue = "true")
public class ProductVectorSyncJob {

    private static final int BATCH_SIZE = 40;
    private static final int MAX_PAGES_PER_RUN = 100;
    private static final int MAX_DIRTY_QUEUE_SIZE = 2048;
    private static final int MAX_INCREMENTAL_RETRIES = 3;
    private static final int MAX_PRODUCT_ID_LENGTH = 64;

    private volatile Instant lastSuccess;
    private volatile Instant lastFailure;

    public Instant lastSuccess() {
        return lastSuccess;
    }

    public Instant lastFailure() {
        return lastFailure;
    }

    public long failures() {
        return failures.get();
    }

    public long incrementalSynced() {
        return incrementalSynced.get();
    }

    public long overlapSkips() {
        return overlapSkips.get();
    }

    public boolean isStopping() {
        return stopping.get();
    }

    public int pendingDirtyCount() {
        synchronized (dirtyLock) {
            return dirtyProductIds.size();
        }
    }

    public boolean isFullSweepRequested() {
        return fullSweepRequested.get();
    }

    private final ICatalogService catalog;
    private final IAiEnginePort ai;
    private final AtomicLong failures = new AtomicLong();
    private final AtomicLong incrementalSynced = new AtomicLong();
    private final AtomicLong overlapSkips = new AtomicLong();
    private final AtomicBoolean fullSweepRequested = new AtomicBoolean(false);
    private final AtomicBoolean drainInProgress = new AtomicBoolean(false);
    private final AtomicBoolean refreshInProgress = new AtomicBoolean(false);
    private final AtomicBoolean stopping = new AtomicBoolean(false);
    private final Object dirtyLock = new Object();
    private final LinkedHashSet<String> dirtyProductIds = new LinkedHashSet<>();
    private final HashMap<String, Integer> dirtyRetryCounts = new HashMap<>();

    public ProductVectorSyncJob(ICatalogService catalog, IAiEnginePort ai) {
        this.catalog = catalog;
        this.ai = ai;
    }

    /** 容器停机时停止接受新批次并清理内存队列与重试计数，防止遗留悬挂后台状态。 */
    @PreDestroy
    public void stop() {
        if (!stopping.compareAndSet(false, true)) {
            return;
        }
        int droppedPending;
        synchronized (dirtyLock) {
            droppedPending = dirtyProductIds.size();
            dirtyProductIds.clear();
            dirtyRetryCounts.clear();
        }
        fullSweepRequested.set(false);
        log.info(
            "product_vector_sync_stopping dropped_pending={} drain_in_progress={} refresh_in_progress={}",
            droppedPending,
            drainInProgress.get(),
            refreshInProgress.get()
        );
    }

    @Autowired(required = false)
    private IAsyncOutboxRepository outbox;

    /** 商品写事务提交前持久化 PRODUCT_VECTOR_SYNC Outbox 任务，进程崩溃不丢失增量同步信号。 */
    @TransactionalEventListener(phase = TransactionPhase.BEFORE_COMMIT, fallbackExecution = true)
    public void persistOutboxOnProductCatalogChanged(ProductCatalogChangedEvent event) {
        if (event == null || stopping.get() || outbox == null) {
            return;
        }
        if (!isSafeProductId(event.productId())) {
            return;
        }
        String normalizedId = event.productId().strip();
        try {
            String payloadJson = AsyncOutboxPayload.encode(Map.of("productId", normalizedId));
            outbox.enqueueIfAbsentActive(AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(), normalizedId, normalizedId, payloadJson, 5);
        } catch (RuntimeException e) {
            if (org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()) {
                throw e;
            }
            log.warn("product_vector_outbox_enqueue_failed productId={} diagnostic={}", normalizedId, FailureDiagnostics.describe(e));
            fullSweepRequested.set(true);
        }
    }

    /** 未挂载持久化 Outbox 仓储时回退至事务后有界内存脏队列；挂载 Outbox 后由 AsyncOutboxWorker 持久消费。 */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    public void onProductCatalogChanged(ProductCatalogChangedEvent event) {
        if (event == null || stopping.get() || outbox != null) {
            return;
        }
        enqueueDirty(event.productId(), true);
    }

    @Scheduled(
        initialDelayString = "${campus.ai.product-sync.incremental-delay-ms:3000}",
        fixedDelayString = "${campus.ai.product-sync.incremental-delay-ms:3000}"
    )
    public void drainDirty() {
        if (stopping.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        if (!drainInProgress.compareAndSet(false, true)) {
            log.info("product_vector_incremental_sync_skipped reason=OVERLAPPING_RUN skip_total={}", overlapSkips.incrementAndGet());
            return;
        }
        boolean triggerFullSweep = false;
        try {
            List<String> ids = pollDirtyBatch(BATCH_SIZE);
            if (ids.isEmpty()) {
                // 脏队列排空后若已标记全量核对，无论是否挂载共享协调器均触发一次全量兜底扫描。
                triggerFullSweep = fullSweepRequested.get() && !stopping.get();
            } else {
                long started = System.nanoTime();
                String previous = MDC.get("requestId");
                MDC.put("requestId", UUID.randomUUID().toString());
                try {
                    syncIds(ids);
                    clearRetryCounts(ids);
                    incrementalSynced.addAndGet(ids.size());
                    lastSuccess = Instant.now();
                    lastFailure = null;
                    log.info(
                        "product_vector_incremental_sync_completed count={} pending={} duration_ms={}",
                        ids.size(),
                        pendingDirtyCount(),
                        (System.nanoTime() - started) / 1_000_000
                    );
                } catch (RuntimeException error) {
                    restoreInterruptIfNeeded(error);
                    lastFailure = Instant.now();
                    int requeued = requeueFailed(ids);
                    // 商品索引失败不得更新成功时间，且不打印下游异常正文，避免密钥或商品内容进入日志。
                    log.error(
                        "product_vector_incremental_sync_failed count={} requeued={} diagnostic={} failure_total={} duration_ms={} last_success={}",
                        ids.size(),
                        requeued,
                        FailureDiagnostics.describe(error),
                        failures.incrementAndGet(),
                        (System.nanoTime() - started) / 1_000_000,
                        lastSuccess
                    );
                } finally {
                    if (previous == null) MDC.remove("requestId");
                    else MDC.put("requestId", previous);
                }
            }
        } finally {
            drainInProgress.set(false);
        }
        if (triggerFullSweep && !stopping.get() && !Thread.currentThread().isInterrupted()) {
            refresh();
        }
    }

    @Scheduled(initialDelayString = "${campus.ai.product-sync.initial-delay-ms:60000}", fixedDelayString = "${campus.ai.product-sync.period-ms:600000}")
    public void refresh() {
        if (stopping.get() || Thread.currentThread().isInterrupted()) {
            return;
        }
        if (!refreshInProgress.compareAndSet(false, true)) {
            log.info("product_vector_sync_skipped reason=LOCAL_OVERLAP skip_total={}", overlapSkips.incrementAndGet());
            return;
        }
        try {
            if (resources == null) {
                refreshCoordinated();
            } else {
                resources.coordinateProductSync(this::refreshCoordinated);
            }
        } catch (RuntimeException error) {
            restoreInterruptIfNeeded(error);
            lastFailure = Instant.now();
            // 协调器或锁异常不得终止调度线程，也不得推进成功时间或泄露异常正文。
            log.error(
                "product_vector_sync_coordination_failed diagnostic={} failure_total={} last_success={}",
                FailureDiagnostics.describe(error),
                failures.incrementAndGet(),
                lastSuccess
            );
        } finally {
            refreshInProgress.set(false);
        }
    }

    @Resource
    private IAiResourceRepository resources;

    private void refreshCoordinated() {
        long started = System.nanoTime();
        String previous = MDC.get("requestId");
        MDC.put("requestId", UUID.randomUUID().toString());
        int scanned = 0;
        boolean resetForFullSweep = fullSweepRequested.compareAndSet(true, false);
        boolean cursorResetPending = resetForFullSweep;
        try {
            String cursor = resetForFullSweep ? "" : readCursor();
            if (resetForFullSweep) {
                saveCursor("");
                cursorResetPending = false;
            }
            for (int page = 1; page <= MAX_PAGES_PER_RUN; page++) {
                if (stopping.get() || Thread.currentThread().isInterrupted()) {
                    if (cursorResetPending) {
                        fullSweepRequested.set(true);
                    }
                    log.info("product_vector_sync_interrupted scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
                    return;
                }
                // 当前商品业务只做上下架，不物理删除目录行；全目录扫描也覆盖失效索引。
                List<String> rawIds = catalog.scanIdsAfter(cursor, BATCH_SIZE);
                if (rawIds == null) {
                    rawIds = List.of();
                }
                boolean reachedEnd = rawIds.size() < BATCH_SIZE;
                List<String> boundedRaw = rawIds;
                if (rawIds.size() > BATCH_SIZE) {
                    log.warn("product_vector_sync_batch_capped raw_size={} cap={}", rawIds.size(), BATCH_SIZE);
                    boundedRaw = rawIds.subList(0, BATCH_SIZE);
                }
                List<String> ids = sanitizeBatchIds(boundedRaw);
                if (!ids.isEmpty()) {
                    syncIds(ids);
                }
                scanned += ids.size();
                String nextCursor = lastCursorId(boundedRaw);
                if (nextCursor.isEmpty()) {
                    if (!reachedEnd) {
                        log.warn("product_vector_sync_cursor_stalled scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
                        return;
                    }
                } else {
                    if (nextCursor.equals(cursor) && !reachedEnd) {
                        log.warn("product_vector_sync_cursor_stalled scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
                        return;
                    }
                    cursor = nextCursor;
                    saveCursor(cursor);
                }
                if (reachedEnd) {
                    saveCursor("");
                    lastSuccess = Instant.now();
                    lastFailure = null;
                    log.info("product_vector_sync_completed scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
                    return;
                }
            }
            log.info("product_vector_sync_checkpoint scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
        } catch (RuntimeException error) {
            restoreInterruptIfNeeded(error);
            if (cursorResetPending && !stopping.get()) {
                fullSweepRequested.set(true);
            }
            lastFailure = Instant.now();
            // 不打印下游异常正文，避免 URL、密钥或商品内容进入日志。
            log.error(
                "product_vector_sync_failed scanned={} diagnostic={} failure_total={} duration_ms={} last_success={}",
                scanned,
                FailureDiagnostics.describe(error),
                failures.incrementAndGet(),
                (System.nanoTime() - started) / 1_000_000,
                lastSuccess
            );
        } finally {
            if (previous == null) MDC.remove("requestId");
            else MDC.put("requestId", previous);
        }
    }

    private void syncIds(List<String> rawIds) {
        List<String> sanitized = sanitizeBatchIds(rawIds);
        if (sanitized.isEmpty()) {
            return;
        }
        for (int start = 0; start < sanitized.size(); start += BATCH_SIZE) {
            if (stopping.get() || Thread.currentThread().isInterrupted()) {
                throw new IllegalStateException("vector_sync_interrupted");
            }
            List<String> chunk = sanitized.subList(start, Math.min(start + BATCH_SIZE, sanitized.size()));
            HashSet<String> chunkSet = new HashSet<>(chunk);
            var recalled = catalog.recallByIds(chunk);
            var active =
                recalled == null
                    ? List.<cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate>of()
                    : recalled
                          .stream()
                          .filter(
                              product ->
                                  product != null && product.getId() != null && "PUBLISHED".equals(product.getStatus()) && chunkSet.contains(product.getId())
                          )
                          .toList();
            var liveIds = new HashSet<>(
                active
                    .stream()
                    .map(product -> product.getId())
                    .toList()
            );
            var stale = chunk
                .stream()
                .filter(id -> !liveIds.contains(id))
                .toList();
            var batch = active
                .stream()
                .map(product -> {
                    var skus = product.getSkus();
                    List<String> activeSpecs =
                        skus == null
                            ? List.of()
                            : skus
                                  .stream()
                                  .filter(sku -> sku != null && "ACTIVE".equals(sku.status()) && sku.specKey() != null)
                                  .map(sku -> sku.specKey())
                                  .toList();
                    return new ProductIndexVO(
                        product.getId(),
                        product.getMerchantId(),
                        product.getTitle(),
                        product.getDescription(),
                        product.getCategoryCode(),
                        activeSpecs
                    );
                })
                .toList();
            if (!batch.isEmpty()) ai.indexProducts(batch);
            if (!stale.isEmpty()) ai.deleteProducts(stale);
        }
    }

    private String readCursor() {
        if (resources == null) {
            return "";
        }
        String value = resources.productSyncCursor();
        return value == null ? "" : value;
    }

    private void saveCursor(String cursor) {
        if (resources != null) {
            resources.saveProductSyncCursor(cursor == null ? "" : cursor);
        }
    }

    private static List<String> sanitizeBatchIds(List<String> rawIds) {
        if (rawIds == null || rawIds.isEmpty()) {
            return List.of();
        }
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (String id : rawIds) {
            if (isSafeProductId(id)) {
                unique.add(id.strip());
            }
        }
        return List.copyOf(unique);
    }

    private static String lastCursorId(List<String> rawIds) {
        if (rawIds == null || rawIds.isEmpty()) {
            return "";
        }
        for (int i = rawIds.size() - 1; i >= 0; i--) {
            String candidate = rawIds.get(i);
            if (isSafeProductId(candidate)) {
                return candidate.strip();
            }
        }
        return "";
    }

    private static boolean isSafeProductId(String productId) {
        if (productId == null || productId.isBlank() || containsControlChar(productId)) {
            return false;
        }
        return productId.strip().length() <= MAX_PRODUCT_ID_LENGTH;
    }

    private static boolean containsControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }

    private static void restoreInterruptIfNeeded(Throwable error) {
        Throwable current = error;
        for (int depth = 0; current != null && depth < 8; depth++, current = current.getCause()) {
            if (current instanceof InterruptedException) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private boolean enqueueDirty(String productId, boolean resetRetry) {
        if (stopping.get() || !isSafeProductId(productId)) {
            return false;
        }
        String normalizedId = productId.strip();
        boolean overflowed = false;
        synchronized (dirtyLock) {
            if (stopping.get()) {
                return false;
            }
            if (resetRetry) {
                dirtyRetryCounts.remove(normalizedId);
            }
            if (dirtyProductIds.contains(normalizedId)) {
                return true;
            }
            if (dirtyProductIds.size() >= MAX_DIRTY_QUEUE_SIZE) {
                overflowed = true;
            } else {
                dirtyProductIds.add(normalizedId);
                return true;
            }
        }
        if (overflowed && !stopping.get() && fullSweepRequested.compareAndSet(false, true)) {
            log.warn("product_vector_sync_dirty_overflow max_size={}", MAX_DIRTY_QUEUE_SIZE);
        }
        return false;
    }

    private List<String> pollDirtyBatch(int maxBatch) {
        synchronized (dirtyLock) {
            if (dirtyProductIds.isEmpty()) {
                return List.of();
            }
            List<String> batch = new ArrayList<>(Math.min(maxBatch, dirtyProductIds.size()));
            var iterator = dirtyProductIds.iterator();
            while (iterator.hasNext() && batch.size() < maxBatch) {
                batch.add(iterator.next());
                iterator.remove();
            }
            return batch;
        }
    }

    private void clearRetryCounts(List<String> ids) {
        synchronized (dirtyLock) {
            for (String id : ids) {
                dirtyRetryCounts.remove(id);
            }
        }
    }

    /** 失败批次按单品重试上限回队；超限或队列满时交由周期全量核对兜底，避免热队列死循环。 */
    private int requeueFailed(List<String> ids) {
        if (stopping.get()) {
            return 0;
        }
        int requeued = 0;
        boolean needFullSweep = false;
        synchronized (dirtyLock) {
            if (stopping.get()) {
                return 0;
            }
            for (String id : ids) {
                int nextRetry = dirtyRetryCounts.getOrDefault(id, 0) + 1;
                if (nextRetry > MAX_INCREMENTAL_RETRIES) {
                    dirtyRetryCounts.remove(id);
                    needFullSweep = true;
                    continue;
                }
                if (dirtyProductIds.contains(id)) {
                    dirtyRetryCounts.put(id, nextRetry);
                    requeued++;
                    continue;
                }
                if (dirtyProductIds.size() >= MAX_DIRTY_QUEUE_SIZE) {
                    dirtyRetryCounts.remove(id);
                    needFullSweep = true;
                    continue;
                }
                dirtyRetryCounts.put(id, nextRetry);
                dirtyProductIds.add(id);
                requeued++;
            }
        }
        if (needFullSweep && !stopping.get()) {
            fullSweepRequested.set(true);
        }
        return requeued;
    }
}
