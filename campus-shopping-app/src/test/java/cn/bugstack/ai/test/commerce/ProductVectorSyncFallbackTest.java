package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.trigger.job.ProductVectorSyncJob;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * CR-11 ProductVectorSyncJob 脏队列排空全量兜底路径修复测试：
 * 1. 验证脏队列满（>2048）置位 fullSweepRequested 后，在排空时必定调用 refresh() 完成全量核对（含单实例无 resources 与多实例协调两种模式）；
 * 2. 验证单品增量重试超限置位 fullSweepRequested 后，排空时自动触发 refresh() 恢复索引；
 * 3. 验证增量或兜底全量同步发生异常时，绝不更新 lastSuccess（遵守 AGENTS.md 约束）。
 */
class ProductVectorSyncFallbackTest {

    private ProductAggregate publishedProduct(String id) {
        return new ProductAggregate(
            id,
            "m-1",
            "s-1",
            "测试商品-" + id,
            "",
            "daily",
            "",
            "PUBLISHED",
            0,
            List.of(new ProductSkuEntity("sku-" + id, "标准", 100L, "ACTIVE", 0))
        );
    }

    private IAiResourceRepository mockResources(String initialCursor) {
        IAiResourceRepository resources = mock(IAiResourceRepository.class);
        AtomicReference<String> cursor = new AtomicReference<>(initialCursor);
        when(resources.productSyncCursor()).thenAnswer(inv -> cursor.get());
        doAnswer(inv -> {
            cursor.set(inv.getArgument(0));
            return null;
        })
            .when(resources)
            .saveProductSyncCursor(anyString());
        when(resources.coordinateProductSync(any())).thenAnswer(inv -> {
            ((Runnable) inv.getArgument(0)).run();
            return true;
        });
        return resources;
    }

    @Test
    void dirtyQueueOverflowDrainingTriggersFullSweepRefreshWithCoordinator() {
        ICatalogService catalog = mock(ICatalogService.class);
        IAiEnginePort ai = mock(IAiEnginePort.class);
        IAiResourceRepository resources = mockResources("p000500");

        when(catalog.recallByIds(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            return ids.stream().map(this::publishedProduct).toList();
        });
        when(catalog.scanIdsAfter("", 40)).thenReturn(List.of("p002099"));

        ProductVectorSyncJob job = new ProductVectorSyncJob(catalog, ai);
        ReflectionTestUtils.setField(job, "resources", resources);

        // 压满 2048 脏队列并溢出，触发 fullSweepRequested=true
        for (int i = 0; i < 2100; i++) {
            job.onProductCatalogChanged(new ProductCatalogChangedEvent(String.format("p%06d", i), "BULK_UPDATE"));
        }
        assertEquals(2048, job.pendingDirtyCount());
        assertTrue(job.isFullSweepRequested());

        // 持续排空全部 2048 条脏记录（52 批，每批最多 40 条）
        while (job.pendingDirtyCount() > 0) {
            job.drainDirty();
        }
        assertEquals(0, job.pendingDirtyCount());
        assertTrue(job.isFullSweepRequested(), "增量批次尚未排空进入兜底分支前仍保持全量核对标记");
        verify(catalog, never()).scanIdsAfter(anyString(), anyInt());

        // 队列为空的下一轮 drainDirty() 必须命中全量兜底路径调用 refresh() 并重置游标与标记
        job.drainDirty();
        verify(resources, times(1)).coordinateProductSync(any());
        verify(catalog, times(1)).scanIdsAfter("", 40);
        verify(ai).indexProducts(argThat(items -> items.size() == 1 && "p002099".equals(items.get(0).productId())));
        assertFalse(job.isFullSweepRequested());
        assertEquals("", resources.productSyncCursor());
        assertNotNull(job.lastSuccess());
        assertNull(job.lastFailure());
    }

    @Test
    void singleInstanceModeWithoutResourcesAlsoTriggersFullSweepOnDrainAndPreservesLastSuccessOnError() {
        ICatalogService catalog = mock(ICatalogService.class);
        IAiEnginePort ai = mock(IAiEnginePort.class);

        // resources 保持为 null，模拟单实例无 Redis 协调模式
        ProductVectorSyncJob job = new ProductVectorSyncJob(catalog, ai);

        // 1. 先完成一次基线增量同步，建立 lastSuccess = baseline
        when(catalog.recallByIds(List.of("p-base"))).thenReturn(List.of(publishedProduct("p-base")));
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-base", "PRODUCT_PUBLISHED"));
        job.drainDirty();
        Instant baseline = job.lastSuccess();
        assertNotNull(baseline);

        // 2. 单品连续 4 次增量失败：超限移出脏队列并置位 fullSweepRequested=true，且绝不推进 lastSuccess
        when(catalog.recallByIds(List.of("p-flaky"))).thenReturn(List.of(publishedProduct("p-flaky")));
        doThrow(new IllegalStateException("downstream timeout")).when(ai).indexProducts(anyList());
        job.onProductCatalogChanged(new ProductCatalogChangedEvent("p-flaky", "PRODUCT_UPDATED"));
        for (int attempt = 1; attempt <= 4; attempt++) {
            job.drainDirty();
            assertEquals(baseline, job.lastSuccess(), "增量同步失败绝不能更新 lastSuccess");
            assertNotNull(job.lastFailure());
        }
        assertEquals(0, job.pendingDirtyCount());
        assertTrue(job.isFullSweepRequested());

        // 3. 脏队列排空触发单实例全量兜底 refresh()，若下游仍抛异常，lastSuccess 仍严格保持 baseline 不变
        when(catalog.scanIdsAfter("", 40)).thenReturn(List.of("p-flaky"));
        job.drainDirty();
        verify(catalog, times(1)).scanIdsAfter("", 40);
        assertEquals(baseline, job.lastSuccess(), "兜底全量同步异常时绝不能更新 lastSuccess");
        assertEquals(5L, job.failures());
        assertNotNull(job.lastFailure());

        // 4. 再次压满触发 fullSweepRequested 并恢复下游：空队列 drainDirty() 在单实例模式下成功完成全量兜底
        reset(ai);
        when(catalog.recallByIds(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            return ids.stream().map(this::publishedProduct).toList();
        });
        for (int i = 0; i < 2050; i++) {
            job.onProductCatalogChanged(new ProductCatalogChangedEvent(String.format("p-s-%04d", i), "BULK_UPDATE"));
        }
        assertTrue(job.isFullSweepRequested());
        while (job.pendingDirtyCount() > 0) {
            job.drainDirty();
        }
        job.drainDirty();
        verify(catalog, times(2)).scanIdsAfter("", 40);
        assertFalse(job.isFullSweepRequested());
        assertNull(job.lastFailure());
        assertNotNull(job.lastSuccess());
    }
}
