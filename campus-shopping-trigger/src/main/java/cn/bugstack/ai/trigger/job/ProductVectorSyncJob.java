package cn.bugstack.ai.trigger.job;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import lombok.extern.slf4j.Slf4j;
import org.slf4j.MDC;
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
    private static final int MAX_DIRTY_QUEUE_SIZE = 2048;
    private static final int MAX_INCREMENTAL_RETRIES = 3;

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
    private final AtomicBoolean fullSweepRequested = new AtomicBoolean(false);
    private final Object dirtyLock = new Object();
    private final LinkedHashSet<String> dirtyProductIds = new LinkedHashSet<>();
    private final HashMap<String, Integer> dirtyRetryCounts = new HashMap<>();

    public ProductVectorSyncJob(ICatalogService catalog, IAiEnginePort ai) {
        this.catalog = catalog;
        this.ai = ai;
    }

    /** 仅在商品写事务提交后入队脏商品 ID；队列满时降级标记全量核对，避免无界内存增长。 */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT, fallbackExecution = true)
    public void onProductCatalogChanged(ProductCatalogChangedEvent event) {
        if (event == null) {
            return;
        }
        enqueueDirty(event.productId(), true);
    }

    @Scheduled(
        initialDelayString = "${campus.ai.product-sync.incremental-delay-ms:3000}",
        fixedDelayString = "${campus.ai.product-sync.incremental-delay-ms:3000}"
    )
    public void drainDirty() {
        List<String> ids = pollDirtyBatch(BATCH_SIZE);
        if (ids.isEmpty()) {
            if (fullSweepRequested.get() && resources != null) {
                refresh();
            }
            return;
        }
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

    @Scheduled(initialDelayString = "${campus.ai.product-sync.initial-delay-ms:60000}", fixedDelayString = "${campus.ai.product-sync.period-ms:600000}")
    public void refresh() {
        resources.coordinateProductSync(this::refreshCoordinated);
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
            String cursor = resetForFullSweep ? "" : resources.productSyncCursor();
            if (resetForFullSweep) {
                resources.saveProductSyncCursor("");
                cursorResetPending = false;
            }
            for (int page = 1; page <= 100; page++) {
                // 当前商品业务只做上下架，不物理删除目录行；全目录扫描也覆盖失效索引。
                var ids = catalog.scanIdsAfter(cursor, BATCH_SIZE);
                if (!ids.isEmpty()) {
                    syncIds(ids);
                }
                scanned += ids.size();
                if (!ids.isEmpty()) {
                    cursor = ids.get(ids.size() - 1);
                    resources.saveProductSyncCursor(cursor);
                }
                if (ids.size() < BATCH_SIZE) {
                    resources.saveProductSyncCursor("");
                    lastSuccess = Instant.now();
                    lastFailure = null;
                    log.info("product_vector_sync_completed scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
                    return;
                }
            }
            log.info("product_vector_sync_checkpoint scanned={} duration_ms={}", scanned, (System.nanoTime() - started) / 1_000_000);
        } catch (RuntimeException error) {
            if (cursorResetPending) {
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

    private void syncIds(List<String> ids) {
        var active = catalog.recallByIds(ids);
        var liveIds = new HashSet<>(
            active
                .stream()
                .map(product -> product.getId())
                .toList()
        );
        var stale = ids
            .stream()
            .filter(id -> !liveIds.contains(id))
            .toList();
        var batch = active
            .stream()
            .map(product ->
                new ProductIndexVO(
                    product.getId(),
                    product.getMerchantId(),
                    product.getTitle(),
                    product.getDescription(),
                    product.getCategoryCode(),
                    product
                        .getSkus()
                        .stream()
                        .filter(sku -> "ACTIVE".equals(sku.status()))
                        .map(sku -> sku.specKey())
                        .toList()
                )
            )
            .toList();
        if (!batch.isEmpty()) ai.indexProducts(batch);
        if (!stale.isEmpty()) ai.deleteProducts(stale);
    }

    private boolean enqueueDirty(String productId, boolean resetRetry) {
        if (productId == null || productId.isBlank()) {
            return false;
        }
        boolean overflowed = false;
        synchronized (dirtyLock) {
            if (resetRetry) {
                dirtyRetryCounts.remove(productId);
            }
            if (dirtyProductIds.contains(productId)) {
                return true;
            }
            if (dirtyProductIds.size() >= MAX_DIRTY_QUEUE_SIZE) {
                overflowed = true;
            } else {
                dirtyProductIds.add(productId);
                return true;
            }
        }
        if (overflowed && fullSweepRequested.compareAndSet(false, true)) {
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
        int requeued = 0;
        boolean needFullSweep = false;
        synchronized (dirtyLock) {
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
        if (needFullSweep) {
            fullSweepRequested.set(true);
        }
        return requeued;
    }
}
