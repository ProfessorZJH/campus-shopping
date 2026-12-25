package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiStreamResetVO;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * AiSseStreamParser / AiGatewayService 历史 SSE reset 帧解析兼容性测试；
 * Agent v5 已由真相先锁（commit_recommendation_draft）彻底取代运行期 event: reset 回滚（见 ADR-028 与 AgentV5EndToEndAndRedTeamTest）。
 */
class AiStreamResetProtocolTest {

    private static final String SERVICE_KEY = "p0-1-ai-stream-reset-test-key-24chars";
    private final List<HttpServer> servers = new ArrayList<>();

    @AfterEach
    void tearDown() {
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
}
