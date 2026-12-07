package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * AI SSE v2 独立 reset 协议与 Java 零延迟尾窗快检测试套件：
 * 覆盖 AiSseStreamParser（标准 event: reset + 兼容旧 delta.reset）、ShoppingAiTurnCoordinator（跨分片敏感窗中断与终态对账）、
 * 以及 AiStreamEndpoint（schemaVersion=2、单调 seq、revision 严格递增、proposal_preview SNAPSHOT 标记）。
 */
class AiStreamResetProtocolTest {

    private static final String SERVICE_KEY = "p0-1-ai-stream-reset-test-key-24chars";
    private final List<HttpServer> servers = new ArrayList<>();
    private final List<AiStreamEndpoint> endpoints = new ArrayList<>();

    @AfterEach
    void tearDown() {
        for (AiStreamEndpoint endpoint : endpoints) {
            try {
                endpoint.stop();
            } catch (RuntimeException ignored) {}
        }
        endpoints.clear();
        for (HttpServer server : servers) {
            try {
                server.stop(0);
            } catch (RuntimeException ignored) {}
        }
        servers.clear();
    }

    @Test
    void gatewayAndPortParseStandardEventResetAndLegacyDeltaReset() throws Exception {
        AtomicReference<String> sseBody = new AtomicReference<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(server);
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                byte[] bytes = sseBody.get().getBytes(StandardCharsets.UTF_8);
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, bytes.length);
                try (OutputStream out = exchange.getResponseBody()) {
                    out.write(bytes);
                }
            }
        });
        server.start();

        AiGatewayService gateway = new AiGatewayService();
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());

        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);
        assertTrue(port.supportsStreamReset());

        AiQueryEntity query = new AiQueryEntity("推荐护眼台灯", List.of(), List.of(), List.of(), "护眼台灯", List.of(), List.of());

        // 1. 标准 SSE v2 event: reset
        sseBody.set(
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
                "event: delta\ndata: {\"schemaVersion\":2,\"revision\":1,\"text\":\"前半段安全正文\"}\n\n" +
                "event: reset\ndata: {\"schemaVersion\":2,\"revision\":2,\"reason\":\"FAKE_EXECUTION_BLOCKED\",\"clearPreview\":true,\"replacementText\":\"已替换为安全核验文案\"}\n\n" +
                "event: completed\ndata: {\"answer\":\"已替换为安全核验文案\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"护眼台灯\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"latencyMs\":12}\n\n"
        );
        List<String> v2Deltas = new ArrayList<>();
        List<AiStreamResetVO> v2Resets = new ArrayList<>();
        AiAnswerVO v2Answer = port.queryStream(query, bytes -> {}, v2Deltas::add, preview -> {}, v2Resets::add);
        assertEquals("已替换为安全核验文案", v2Answer.answer());
        assertEquals(List.of("前半段安全正文"), v2Deltas);
        assertEquals(1, v2Resets.size());
        assertEquals("FAKE_EXECUTION_BLOCKED", v2Resets.get(0).reason());
        assertTrue(v2Resets.get(0).clearPreview());
        assertEquals("已替换为安全核验文案", v2Resets.get(0).replacementText());
        assertEquals(2, v2Resets.get(0).revision());

        // 2. 向后兼容旧版 Python delta(reset=true) 帧
        sseBody.set(
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
                "event: delta\ndata: {\"text\":\"旧草稿\"}\n\n" +
                "event: delta\ndata: {\"text\":\"兼容回滚文案\",\"reset\":true}\n\n" +
                "event: completed\ndata: {\"answer\":\"兼容回滚文案\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"护眼台灯\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"latencyMs\":9}\n\n"
        );
        List<String> legacyDeltas = new ArrayList<>();
        List<AiStreamResetVO> legacyResets = new ArrayList<>();
        AiAnswerVO legacyAnswer = port.queryStream(query, bytes -> {}, legacyDeltas::add, preview -> {}, legacyResets::add);
        assertEquals("兼容回滚文案", legacyAnswer.answer());
        assertEquals(List.of("旧草稿"), legacyDeltas);
        assertEquals(1, legacyResets.size());
        assertEquals("LEGACY_DELTA_RESET", legacyResets.get(0).reason());
        assertTrue(legacyResets.get(0).clearPreview());
        assertEquals("兼容回滚文案", legacyResets.get(0).replacementText());
    }

    @Test
    void turnCoordinatorCrossChunkSensitiveTailAbortsStreamEmitsResetAndLogsSanitizedWarning() {
        Logger coordinatorLogger = (Logger) LoggerFactory.getLogger("cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiTurnCoordinator");
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        coordinatorLogger.addAppender(appender);
        try {
            var conversations = mock(IConversationService.class);
            var proposals = mock(IProposalService.class);
            var engine = mock(IAiEnginePort.class);
            var knowledge = mock(IKnowledgeCase.class);
            var catalog = mock(ICatalogService.class);
            var inventory = mock(IInventoryService.class);
            var accounts = mock(IUserAccountService.class);
            var turns = mock(IConversationTurnCase.class);
            Clock fixedClock = Clock.fixed(Instant.parse("2026-12-07T03:00:00Z"), ZoneOffset.UTC);

            var turn = new ConversationTurnVO("conv-tail-guard", "buyer-1", "tok-guard-1");
            when(conversations.beginTurn("buyer-1", "conv-tail-guard", "推荐护眼台灯")).thenReturn(turn);
            when(conversations.turnStatus("buyer-1", "conv-tail-guard")).thenReturn(new ConversationTurnStatusVO("conv-tail-guard", "RUNNING", null));
            when(conversations.messages("buyer-1", "conv-tail-guard", 12)).thenReturn(List.of());
            when(proposals.proposals("buyer-1", "conv-tail-guard")).thenReturn(List.of());
            when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
            when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("护眼台灯", List.of("护眼台灯")));
            when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
            when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-lamp", List.of("sku-lamp"))));
            when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
            when(catalog.availableOffers(List.of("sku-lamp"))).thenReturn(
                List.of(new SkuOfferVO("sku-lamp", "p-lamp", "m-1", "s-1", "宿舍护眼台灯", "白色", 4900L, 1L, "PUBLISHED", "ACTIVE", "", "三档调光"))
            );
            when(inventory.stocks(List.of("sku-lamp"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-lamp", 5L, 0L, 1L)));
            when(engine.supportsStreamReset()).thenReturn(true);

            String secretToken = "sk-never-log-secret-998877";
            doAnswer(inv -> {
                @SuppressWarnings("unchecked")
                Consumer<String> deltaCb = inv.getArgument(2);
                deltaCb.accept("推荐这款护眼台灯，调试片段 Bear");
                deltaCb.accept("er " + secretToken + " 泄露");
                deltaCb.accept("中断后不应再透传的尾段");
                return new AiAnswerVO(
                    "推荐这款护眼台灯，调试片段 Bearer " + secretToken,
                    "LLM",
                    "LOCAL_CHAR_NGRAM_DEMO",
                    "护眼台灯",
                    "",
                    List.of(),
                    List.of(new AiRecommendationVO("sku-lamp", 1, "光线柔和")),
                    15
                );
            })
                .when(engine)
                .queryStream(any(), any(), any(), any(), any());

            ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
                conversations,
                proposals,
                engine,
                knowledge,
                catalog,
                inventory,
                accounts,
                fixedClock,
                turns,
                mock(IProposalConfirmationCase.class),
                new KnowledgeEgressPolicy("", "")
            );
            useCase.start();
            try {
                List<String> forwardedDeltas = new ArrayList<>();
                List<AiStreamResetVO> forwardedResets = new ArrayList<>();
                var result = useCase.chatStream(
                    "buyer-1",
                    "conv-tail-guard",
                    "推荐护眼台灯",
                    id -> {},
                    stage -> {},
                    forwardedDeltas::add,
                    items -> {},
                    forwardedResets::add,
                    bytes -> {}
                );

                assertEquals(List.of("推荐这款护眼台灯，调试片段 Bear"), forwardedDeltas, "命中跨分片敏感规则后必须立刻中断后续增量透传");
                assertEquals(1, forwardedResets.size());
                assertEquals("JAVA_STREAM_GUARD_ABORTED", forwardedResets.get(0).reason());
                assertTrue(forwardedResets.get(0).clearPreview());
                assertEquals(result.answer().answer(), forwardedResets.get(0).replacementText());
                assertFalse(result.answer().answer().contains(secretToken));

                List<String> logs = appender.list.stream().map(ILoggingEvent::getFormattedMessage).toList();
                assertTrue(logs.stream().anyMatch(m -> m.contains("ai_stream_gate_bypass_triggered")), "应记录 ai_stream_gate_bypass_triggered 告警日志");
                assertTrue(logs.stream().noneMatch(m -> m.contains(secretToken)), "告警日志严禁打印敏感正文");
            } finally {
                useCase.stop();
            }
        } finally {
            coordinatorLogger.detachAppender(appender);
        }
    }

    @Test
    void aiStreamEndpointEmitsV2EnvelopeWithMonotonicSeqRevisionBumpOnResetAndSnapshotPreview() throws Exception {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-07T03:00:00Z"), ZoneOffset.UTC);

        var turn = new ConversationTurnVO("conv-v2-ep", "buyer-1", "tok-ep-1");
        when(conversations.beginTurn("buyer-1", "conv-v2-ep", "推荐乌龙茶")).thenReturn(turn);
        when(conversations.turnStatus("buyer-1", "conv-v2-ep")).thenReturn(new ConversationTurnStatusVO("conv-v2-ep", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-v2-ep", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-v2-ep")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("乌龙茶", List.of("乌龙茶")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 600L, 1L, "PUBLISHED", "ACTIVE", "", "无糖茶饮"))
        );
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 4L, 0L, 1L)));
        when(engine.supportsStreamReset()).thenReturn(true);

        // 下游先发预览与草稿，随后终态 buildSafeAnswer 将其覆盖（mode=LOCAL_FALLBACK），触发 Java 端 reset 事件
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            previewCb.accept(new AiProposalPreviewVO(List.of(new AiRecommendationVO("sku-tea", 1, "低糖解腻")), "preview"));
            deltaCb.accept("未复核的旧模型草稿");
            return new AiAnswerVO(
                "未复核的旧模型草稿",
                "LOCAL_FALLBACK",
                "LOCAL_CHAR_NGRAM_DEMO",
                "乌龙茶",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-tea", 1, "低糖解腻")),
                10
            );
        })
            .when(engine)
            .queryStream(any(), any(), any(), any(), any());

        ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
            conversations,
            proposals,
            engine,
            knowledge,
            catalog,
            inventory,
            accounts,
            fixedClock,
            turns,
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        useCase.start();
        try {
            CapturingSseEmitter emitter = new CapturingSseEmitter(120_000L);
            AiStreamEndpoint endpoint = new AiStreamEndpoint(useCase, 2, 4, 5, 4) {
                @Override
                protected SseEmitter createEmitter(long timeoutMs) {
                    return emitter;
                }
            };
            endpoints.add(endpoint);

            ChatRequestDTO req = new ChatRequestDTO();
            req.setConversationId("conv-v2-ep");
            req.setQuestion("推荐乌龙茶");
            endpoint.stream(req, () -> "buyer-1");
            assertTrue(emitter.done.await(5, TimeUnit.SECONDS), "SSE 流应在超时前完成");

            assertFalse(emitter.frames.isEmpty());
            long prevSeq = 0L;
            int resetIdx = -1;
            int previewIdx = -1;
            for (int i = 0; i < emitter.frames.size(); i++) {
                CapturedFrame frame = emitter.frames.get(i);
                assertEquals(2, frame.envelope.get("schemaVersion"), "每帧均须携带 schemaVersion=2");
                long seq = ((Number) frame.envelope.get("seq")).longValue();
                assertTrue(seq > prevSeq, "seq 必须严格单调递增");
                prevSeq = seq;
                if ("proposal_preview".equals(frame.name)) previewIdx = i;
                if ("reset".equals(frame.name)) resetIdx = i;
            }
            assertTrue(previewIdx >= 0, "应发出 proposal_preview 事件");
            assertTrue(resetIdx > previewIdx, "应发出独立 reset 事件");

            @SuppressWarnings("unchecked")
            Map<String, Object> previewData = (Map<String, Object>) emitter.frames.get(previewIdx).envelope.get("data");
            assertEquals(true, previewData.get("preview"));
            assertEquals("SNAPSHOT", previewData.get("verificationStage"));
            assertEquals(false, previewData.get("commitReady"));
            assertFalse(((List<?>) previewData.get("items")).isEmpty());

            CapturedFrame resetFrame = emitter.frames.get(resetIdx);
            assertEquals(1, emitter.frames.get(previewIdx).envelope.get("revision"));
            assertEquals(2, resetFrame.envelope.get("revision"), "reset 事件信封 revision 必须严格 +1");
            @SuppressWarnings("unchecked")
            Map<String, Object> resetData = (Map<String, Object>) resetFrame.envelope.get("data");
            assertEquals(true, resetData.get("clearPreview"));
            assertEquals("FINAL_ANSWER_RECONCILED", resetData.get("reason"));
            assertTrue(String.valueOf(resetData.get("replacementText")).contains("无糖乌龙茶"));

            CapturedFrame lastFrame = emitter.frames.get(emitter.frames.size() - 1);
            assertEquals("completed", lastFrame.name);
            assertEquals(2, lastFrame.envelope.get("revision"), "completed 事件应沿用 reset 后的新 revision");
        } finally {
            useCase.stop();
        }
    }

    private record CapturedFrame(String name, Map<String, Object> envelope) {}

    private static final class CapturingSseEmitter extends SseEmitter {

        final List<CapturedFrame> frames = new CopyOnWriteArrayList<>();
        final CountDownLatch done = new CountDownLatch(1);
        final AtomicBoolean completed = new AtomicBoolean(false);

        CapturingSseEmitter(long timeout) {
            super(timeout);
        }

        @Override
        @SuppressWarnings("unchecked")
        public void send(SseEventBuilder builder) {
            String eventName = "";
            Map<String, Object> envelope = null;
            for (var part : builder.build()) {
                Object data = part.getData();
                if (data instanceof String text) {
                    for (String line : text.split("\r?\n")) {
                        if (line.startsWith("event:")) {
                            eventName = line.substring("event:".length()).trim();
                        }
                    }
                } else if (data instanceof Map<?, ?> map) {
                    envelope = (Map<String, Object>) map;
                }
            }
            if (envelope != null) {
                frames.add(new CapturedFrame(eventName, envelope));
            }
        }

        @Override
        public void complete() {
            completed.set(true);
            done.countDown();
            super.complete();
        }
    }
}
