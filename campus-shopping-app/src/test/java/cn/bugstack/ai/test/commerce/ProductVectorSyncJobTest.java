package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

/** Wave 2 VectorSyncCompensator 基础同步、删除驱逐、下游故障不推进成功时间与分批续跑回归测试。 */
class ProductVectorSyncJobTest {

    private static byte[] unitVector4d() {
        ByteBuffer buf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        buf.putFloat(1.0f).putFloat(0.0f).putFloat(0.0f).putFloat(0.0f);
        return buf.array();
    }

    private static ProductVectorStateVO pendingProduct(String id, boolean active, long version) {
        String text = "商品 测试商品-" + id;
        String hash = VectorSyncModels.sha256Hex(text);
        return new ProductVectorStateVO(
            id,
            "merchant",
            "daily",
            active,
            version,
            0L,
            0L,
            hash,
            "",
            text,
            "{\"minPriceCent\":100,\"attributes\":{}}",
            "",
            0,
            null,
            0.0d,
            active ? ProductVectorStateVO.STATUS_PENDING : ProductVectorStateVO.STATUS_PENDING_DELETE,
            "lease-1",
            null,
            0,
            null,
            "",
            null
        );
    }

    private static IAiResourceRepository resources() {
        var resources = mock(IAiResourceRepository.class);
        when(resources.coordinateVectorSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        return resources;
    }

    private static VectorSyncCompensator compensator(IVectorSyncRepository repo, IAiEnginePort ai) {
        var comp = new VectorSyncCompensator(repo, ai);
        ReflectionTestUtils.setField(comp, "resources", resources());
        comp.setJitterEnabled(false);
        return comp;
    }

    @Test
    void embedsActiveProductsAndInvalidatesPendingDeleteRows() {
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var live = pendingProduct("live", true, 1L);
        var offline = pendingProduct("offline", false, 2L);
        byte[] vec = unitVector4d();

        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(live, offline))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "test-emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("live", 1L, live.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            repo.completeProductVectorCas(
                eq("live"),
                eq(1L),
                eq(live.contentHash()),
                anyString(),
                eq("test-emb@4d"),
                eq(4),
                eq(vec),
                eq(1.0d),
                eq(false),
                eq("SYNCED")
            )
        ).thenReturn(true);
        when(repo.completeProductDeleteCas(eq("offline"), eq(2L), anyString(), eq(false))).thenReturn(true);

        var comp = compensator(repo, ai);
        assertTrue(comp.runCoordinated());
        verify(ai).embedVectors(eq("passage"), argThat(items -> items.size() == 1 && "live".equals(items.get(0).id())));
        verify(ai).invalidateProductVectors(argThat(items -> items.size() == 1 && "offline".equals(items.get(0).productId())));
        assertEquals(1L, comp.syncedProducts());
        assertEquals(1L, comp.deletedProducts());
        assertNotNull(comp.lastSuccess());
    }

    @Test
    void repositoryClaimFailureNeverTouchesRemoteEngineAndNextTickCanRetry() {
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var offline = pendingProduct("offline", false, 3L);

        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenThrow(new IllegalStateException("db dependency detail"))
            .thenReturn(List.of(offline))
            .thenReturn(List.of());
        when(repo.completeProductDeleteCas(eq("offline"), eq(3L), anyString(), eq(false))).thenReturn(true);

        var comp = compensator(repo, ai);
        assertFalse(comp.runCoordinated());
        verify(ai, never()).embedVectors(anyString(), anyList());
        verify(ai, never()).invalidateProductVectors(anyList());
        assertNull(comp.lastSuccess());
        assertNotNull(comp.lastFailure());

        assertTrue(comp.runCoordinated());
        verify(ai).invalidateProductVectors(argThat(items -> items.size() == 1 && "offline".equals(items.get(0).productId())));
        assertNotNull(comp.lastSuccess());
        assertNull(comp.lastFailure());
    }

    @Test
    void downstreamFailureDoesNotAdvanceSuccessAndRetryRecovers() {
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var live = pendingProduct("live", true, 1L);
        byte[] vec = unitVector4d();

        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(live))
            .thenReturn(List.of(live))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList()))
            .thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE))
            .thenReturn(
                new VectorSyncModels.EmbedBatchResult(
                    "test-emb@4d",
                    4,
                    List.of(new VectorSyncModels.EmbeddedVector("live", 1L, live.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
                )
            );
        when(
            repo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        var comp = compensator(repo, ai);
        assertFalse(comp.runCoordinated());
        assertNull(comp.lastSuccess());
        assertNotNull(comp.lastFailure());
        verify(repo).failProductVectorCas(eq("live"), eq(1L), anyString(), eq(5), eq("EMBEDDING_UNAVAILABLE"));

        assertTrue(comp.runCoordinated());
        assertNotNull(comp.lastSuccess());
        assertNull(comp.lastFailure());
    }

    @Test
    void drainsMultipleClaimBatchesAcrossRestartsAndReplaysFailedBatch() {
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        byte[] vec = unitVector4d();
        AtomicInteger cursor = new AtomicInteger(0);

        when(repo.claimDueProductVectors(eq(32), anyString(), anyInt())).thenAnswer(inv -> {
            int start = cursor.get();
            if (start >= 100) return List.of();
            int end = Math.min(start + 32, 100);
            List<ProductVectorStateVO> out = new ArrayList<>(end - start);
            for (int i = start; i < end; i++) {
                out.add(pendingProduct(String.format("p%06d", i), true, 1L));
            }
            cursor.set(end);
            return out;
        });

        AtomicBoolean failRun = new AtomicBoolean(true);
        when(ai.embedVectors(eq("passage"), anyList())).thenAnswer(inv -> {
            if (failRun.get()) {
                cursor.set(0);
                throw new VectorSyncModels.VectorUnavailableException("EMBEDDING_RATE_LIMITED", true);
            }
            List<VectorSyncModels.EmbedItem> items = inv.getArgument(1);
            List<VectorSyncModels.EmbeddedVector> vectors = items
                .stream()
                .map(it -> new VectorSyncModels.EmbeddedVector(it.id(), it.sourceVersion(), it.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
                .toList();
            return new VectorSyncModels.EmbedBatchResult("test-emb@4d", 4, vectors);
        });
        when(
            repo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        var firstAttempt = compensator(repo, ai);
        assertFalse(firstAttempt.runCoordinated());
        assertNull(firstAttempt.lastSuccess());

        failRun.set(false);
        var restarted = compensator(repo, ai);
        assertTrue(restarted.runCoordinated());
        assertEquals(100L, restarted.syncedProducts());
        assertNotNull(restarted.lastSuccess());
    }
}
