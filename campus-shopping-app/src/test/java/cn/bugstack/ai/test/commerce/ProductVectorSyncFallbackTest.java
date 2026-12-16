package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.identity.impl.PlatformGovernanceCaseImpl;
import cn.bugstack.ai.cases.identity.model.PlatformGovernanceSnapshot;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.service.IMerchantApplicationService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.port.VectorTelemetryService;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.gateway.dto.AiGatewayDTO;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 2 VectorSyncCompensator 分布式协调与单实例兜底路径测试（替代原 ProductVectorSyncFallbackTest）：
 * 1. 验证多实例 Redis 锁协调模式下唤醒与批量排空完整闭环；
 * 2. 验证单实例无 IAiResourceRepository 模式下依然正常执行补偿，且任何下游异常绝不推进 lastSuccess（遵守 AGENTS.md 约束）。
 */
class ProductVectorSyncFallbackTest {

    private static byte[] unitVector4d() {
        ByteBuffer buf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        buf.putFloat(0.0f).putFloat(1.0f).putFloat(0.0f).putFloat(0.0f);
        return buf.array();
    }

    private static ProductVectorStateVO pendingRow(String id) {
        String text = "商品 测试商品-" + id;
        return new ProductVectorStateVO(
            id,
            "m-1",
            "daily",
            true,
            1L,
            0L,
            0L,
            VectorSyncModels.sha256Hex(text),
            "",
            text,
            "{\"minPriceCent\":100,\"attributes\":{}}",
            "",
            0,
            null,
            0.0d,
            ProductVectorStateVO.STATUS_PENDING,
            "lease-tok",
            null,
            0,
            null,
            "",
            null
        );
    }

    @Test
    void coordinatedCompensationDrainsPendingRowsAndClearsWakeupFlag() {
        IVectorSyncRepository repo = mock(IVectorSyncRepository.class);
        IAiEnginePort ai = mock(IAiEnginePort.class);
        IAiResourceRepository resources = mock(IAiResourceRepository.class);
        when(resources.coordinateVectorSync(any())).thenAnswer(inv -> {
            ((Runnable) inv.getArgument(0)).run();
            return true;
        });

        byte[] vec = unitVector4d();
        ProductVectorStateVO row = pendingRow("p002099");
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(row))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb-v2@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p002099", 1L, row.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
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

        VectorSyncCompensator comp = new VectorSyncCompensator(repo, ai);
        ReflectionTestUtils.setField(comp, "resources", resources);

        for (int i = 0; i < 2100; i++) {
            comp.onProductCatalogChanged(new ProductCatalogChangedEvent(String.format("p%06d", i), "BULK_UPDATE"));
        }
        assertTrue(comp.hasPendingWakeup());
        assertEquals(2100L, comp.afterCommitTriggers());

        assertTrue(comp.runCoordinated());
        verify(resources, times(1)).coordinateVectorSync(any());
        assertFalse(comp.hasPendingWakeup());
        assertNotNull(comp.lastSuccess());
        assertNull(comp.lastFailure());
    }

    @Test
    void singleInstanceModeWithoutResourcesExecutesCompensationAndPreservesLastSuccessOnError() {
        IVectorSyncRepository repo = mock(IVectorSyncRepository.class);
        IAiEnginePort ai = mock(IAiEnginePort.class);
        byte[] vec = unitVector4d();

        // resources 保持为 null，模拟单实例无 Redis 协调模式
        VectorSyncCompensator comp = new VectorSyncCompensator(repo, ai);
        comp.setJitterEnabled(false);

        ProductVectorStateVO baseRow = pendingRow("p-base");
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(baseRow))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb-v2@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-base", 1L, baseRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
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

        assertTrue(comp.runCoordinated());
        Instant baseline = comp.lastSuccess();
        assertNotNull(baseline);

        // 下游连续 4 次失败：每次指数退避记录失败，且 lastSuccess 严格保持 baseline 不变
        ProductVectorStateVO flakyRow = pendingRow("p-flaky");
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt())).thenReturn(List.of(flakyRow));
        when(ai.embedVectors(eq("passage"), anyList())).thenThrow(new VectorSyncModels.VectorUnavailableException("EMBEDDING_TIMEOUT", true));
        for (int attempt = 1; attempt <= 4; attempt++) {
            assertFalse(comp.runCoordinated());
            assertEquals(baseline, comp.lastSuccess(), "补偿失败绝不能推进 lastSuccess");
            assertNotNull(comp.lastFailure());
        }
        assertEquals(4L, comp.failures());

        // 下游恢复后单实例补偿恢复成功并清空 lastFailure
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(flakyRow))
            .thenReturn(List.of());
        doReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb-v2@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-flaky", 1L, flakyRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        )
            .when(ai)
            .embedVectors(eq("passage"), anyList());

        assertTrue(comp.runCoordinated());
        assertNull(comp.lastFailure());
        assertNotNull(comp.lastSuccess());
    }

    @Test
    void vectorMetaDegradationIsPropagatedLoggedMeteredAndSurfacedInGovernanceAlerts() {
        IVectorSyncRepository syncRepo = mock(IVectorSyncRepository.class);
        when(syncRepo.countProductVectorsByStatus()).thenReturn(Map.of("PENDING", 2L, "FAILED", 1L));
        when(syncRepo.countKnowledgeChunksByStatus()).thenReturn(Map.of("EMBEDDED", 3L));
        when(syncRepo.countAlertingProductSyncFailures(VectorTelemetryService.ALERT_RETRY_THRESHOLD)).thenReturn(3L);

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("vectorSyncRepo", syncRepo);
        VectorTelemetryService telemetry = new VectorTelemetryService(beans.getBeanProvider(IVectorSyncRepository.class));

        AiGatewayService gateway = mock(AiGatewayService.class);
        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);
        ReflectionTestUtils.setField(port, "vectorTelemetry", telemetry);

        AiGatewayDTO.VectorMeta milvusFallbackMeta = new AiGatewayDTO.VectorMeta(
            "milvus",
            "exact",
            "HNSW",
            "text-emb",
            1024,
            true,
            "MILVUS_UNAVAILABLE",
            true,
            42,
            15L
        );
        when(gateway.semanticProducts(any())).thenReturn(
            new AiGatewayDTO.ProductSearchResult(List.of("p-1"), "MILVUS_FALLBACK_EXACT", Map.of("p-1", 1), Map.of("p-1", 0.88), milvusFallbackMeta)
        );
        when(gateway.query(any())).thenReturn(
            new AiGatewayDTO.Answer(
                "已为您降级检索可用商品与规则。",
                "LLM",
                "BM25_DEGRADED",
                "拿铁",
                null,
                List.of(),
                List.of(),
                25L,
                null,
                false,
                List.of(),
                milvusFallbackMeta
            )
        );

        Logger portLogger = (Logger) LoggerFactory.getLogger(AiEnginePort.class);
        ListAppender<ILoggingEvent> capture = new ListAppender<>();
        capture.start();
        portLogger.addAppender(capture);
        try {
            VectorSyncModels.SemanticSearchResult productResult = port.semanticProductSearch("拿铁", 5);
            assertNotNull(productResult.vectorMeta());
            assertTrue(productResult.vectorMeta().degraded());
            assertEquals("MILVUS_UNAVAILABLE", productResult.vectorMeta().degradeReason());

            AiAnswerVO answer = port.query(new AiQueryEntity("推荐拿铁", List.of(), List.of(), List.of()));
            assertNotNull(answer.vectorMeta());
            assertTrue(answer.vectorMeta().degraded());
            assertEquals("MILVUS_UNAVAILABLE", answer.vectorMeta().degradeReason());
            assertTrue(
                capture.list
                    .stream()
                    .anyMatch(
                        e -> e.getFormattedMessage().contains("knowledge_vector_search_degraded") && e.getFormattedMessage().contains("MILVUS_UNAVAILABLE")
                    )
            );
        } finally {
            portLogger.detachAppender(capture);
            capture.stop();
        }

        // 手动记录产品降级指标并校验 Prometheus 指标输出绝不吞掉 vectorMeta 与 backlog
        telemetry.recordVectorSearch("product", "milvus", "exact", true, "ok");
        telemetry.recordVectorFallback("product", "MILVUS_UNAVAILABLE");

        DefaultListableBeanFactory obsBeans = new DefaultListableBeanFactory();
        obsBeans.registerSingleton("vectorTelemetry", telemetry);
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry(null, null, obsBeans.getBeanProvider(IVectorTelemetryPort.class));
        String prom = registry.renderPrometheus();
        assertTrue(prom.contains("campus_vector_search"));
        assertTrue(prom.contains("campus_vector_fallback"));
        assertTrue(prom.contains("MILVUS_UNAVAILABLE"));
        assertTrue(prom.contains("campus_vector_sync_backlog"));

        // 平台治理总览读取 alertingVectorSyncFailureCount 并生成 HIGH 告警与 CRITICAL 等级
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        when(knowledge.countDocumentsByIndexStatus()).thenReturn(Map.of());
        PlatformGovernanceCaseImpl governance = new PlatformGovernanceCaseImpl(
            access,
            merchants,
            applications,
            catalog,
            afterSales,
            knowledge,
            Clock.fixed(Instant.parse("2026-12-16T10:00:00Z"), ZoneOffset.UTC),
            telemetry
        );
        PlatformGovernanceSnapshot snap = governance.overview("admin-1", 7);
        assertEquals(PlatformGovernanceCaseImpl.HEALTH_CRITICAL, snap.healthLevel());
        assertTrue(
            snap
                .riskAlerts()
                .stream()
                .anyMatch(a -> PlatformGovernanceCaseImpl.ALERT_VECTOR_SYNC_FAILURES.equals(a.code()) && "HIGH".equals(a.severity()) && a.count() == 3L)
        );
    }
}
