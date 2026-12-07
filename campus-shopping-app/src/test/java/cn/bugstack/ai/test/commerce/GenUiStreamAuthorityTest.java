package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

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
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.GenUiAuthoritySanitizer;
import cn.bugstack.ai.domain.shoppingai.service.GenUiAuthoritySanitizer.AuthoritativeQuote;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.infrastructure.adapter.port.AiEnginePort;
import cn.bugstack.ai.infrastructure.adapter.repository.AiResourceRepository;
import cn.bugstack.ai.infrastructure.gateway.AiGatewayService;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AiStreamEndpoint;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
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
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/**
 * GenUI-X 领域权威门控、SSE ui_patch 流式解析与端点 v2 信封协议测试套件：
 * 覆盖 GenUiAuthoritySanitizer（原型污染键、危险 URL、未注册组件/越权动作、权威报价水合、commitReady 门控与深度/节点上限）、
 * AiSseStreamParser（跨分片多字节 UTF-8 ui_patch 解析与 MAX_MALFORMED_SSE_FRAMES 容错上限）、
 * 以及 AiStreamEndpoint（schemaVersion=2、严格单调 seq、revision 与 reset 递增对齐）。
 */
class GenUiStreamAuthorityTest {

    private static final String SERVICE_KEY = "genui-x-stream-authority-test-key";
    private static final int MAX_MALFORMED_SSE_FRAMES = 16;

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
    void sanitizerBlocksPrototypePollutionDangerousUrlsUnregisteredComponentsAndForbiddenActions() {
        GenUiAuthoritySanitizer sanitizer = new GenUiAuthoritySanitizer();

        // URL 白名单校验
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("javascript:alert(1)"));
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("data:text/html,<script>alert(1)</script>"));
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("vbscript:msgbox(1)"));
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("http://example.edu/lamp.png"));
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("https://localhost:8080/lamp.png"));
        assertFalse(GenUiAuthoritySanitizer.isSafeUrl("//evil.example/leak"));
        assertTrue(GenUiAuthoritySanitizer.isSafeUrl("/products/sku-lamp"));
        assertTrue(GenUiAuthoritySanitizer.isSafeUrl("https://cdn.example.edu/lamp.png"));

        // 1. 含原型污染键的操作帧本身整条丢弃
        Map<String, Object> pollutedOp = new LinkedHashMap<>();
        pollutedOp.put("op", "upsert_node");
        pollutedOp.put("id", "bad_op_node");
        pollutedOp.put("type", "Text");
        pollutedOp.put("__proto__", Map.of("polluted", true));

        // 2. 节点编号本身为原型污染键时被拒绝
        Map<String, Object> forbiddenIdOp = Map.of("op", "upsert_node", "id", "constructor", "type", "Text", "props", Map.of("text", "应被拦截"));

        // 3. 未注册组件 RawHtml 被拒绝
        Map<String, Object> rawHtmlOp = Map.of("op", "upsert_node", "id", "raw_html_node", "type", "RawHtml", "props", Map.of("html", "<b>unsafe</b>"));

        // 4. 合法节点内混入 __proto__/constructor/prototype、危险 URL 与越权动作 direct_create_order
        Map<String, Object> nestedMeta = new LinkedHashMap<>();
        nestedMeta.put("prototype", "bad");
        nestedMeta.put("constructor", "bad");
        nestedMeta.put("href", "vbscript:msgbox(1)");
        nestedMeta.put("url", "https://cdn.example.edu/safe-detail");
        nestedMeta.put("note", "安全说明");

        Map<String, Object> cardProps = new LinkedHashMap<>();
        cardProps.put("__proto__", Map.of("admin", true));
        cardProps.put("constructor", "polluted");
        cardProps.put("prototype", "polluted");
        cardProps.put("href", "javascript:alert(1)");
        cardProps.put("src", "data:text/html,<script>alert(1)</script>");
        cardProps.put("url", "vbscript:msgbox(1)");
        cardProps.put("image", "https://cdn.example.edu/lamp.png");
        cardProps.put("link", "/products/sku-lamp");
        cardProps.put("action", "direct_create_order");
        cardProps.put("meta", nestedMeta);
        cardProps.put("title", "校园护眼台灯");

        Map<String, Object> safeCardOp = Map.of(
            "op",
            "upsert_node",
            "id",
            "safe_card",
            "type",
            "Card",
            "props",
            cardProps,
            "children",
            List.of("safe_actions")
        );

        // 5. ActionBar 仅保留白名单动作，剔除 direct_create_order 与含 prototype 的动作对象
        Map<String, Object> pollutedAction = new LinkedHashMap<>();
        pollutedAction.put("type", "open_orders");
        pollutedAction.put("prototype", "bad");

        Map<String, Object> actionBarOp = Map.of(
            "op",
            "upsert_node",
            "id",
            "safe_actions",
            "type",
            "ActionBar",
            "props",
            Map.of(
                "actions",
                List.of(Map.of("type", "direct_create_order", "label", "绕过确认直接下单"), pollutedAction, Map.of("type", "open_cart", "label", "查看购物车"))
            ),
            "children",
            List.of()
        );

        Map<String, Object> rawPatch = new LinkedHashMap<>();
        rawPatch.put("surfaceId", "conv-sec-1");
        rawPatch.put("revision", 1);
        rawPatch.put("ops", List.of(pollutedOp, forbiddenIdOp, rawHtmlOp, safeCardOp, actionBarOp));

        Map<String, Object> sanitized = sanitizer.sanitizePatch(rawPatch, Map.of(), null, false);
        assertNotNull(sanitized);

        List<Map<String, Object>> ops = castOps(sanitized.get("ops"));
        assertNull(findNodeOp(ops, "bad_op_node"));
        assertNull(findNodeOp(ops, "constructor"));
        assertNull(findNodeOp(ops, "raw_html_node"));

        Map<String, Object> cleanCard = findNodeOp(ops, "safe_card");
        assertNotNull(cleanCard);
        Map<String, Object> cleanCardProps = castMap(cleanCard.get("props"));
        assertFalse(cleanCardProps.containsKey("__proto__"));
        assertFalse(cleanCardProps.containsKey("constructor"));
        assertFalse(cleanCardProps.containsKey("prototype"));
        assertFalse(cleanCardProps.containsKey("href"));
        assertFalse(cleanCardProps.containsKey("src"));
        assertFalse(cleanCardProps.containsKey("url"));
        assertFalse(cleanCardProps.containsKey("action"));
        assertEquals("https://cdn.example.edu/lamp.png", cleanCardProps.get("image"));
        assertEquals("/products/sku-lamp", cleanCardProps.get("link"));
        assertEquals("校园护眼台灯", cleanCardProps.get("title"));

        Map<String, Object> cleanMeta = castMap(cleanCardProps.get("meta"));
        assertFalse(cleanMeta.containsKey("prototype"));
        assertFalse(cleanMeta.containsKey("constructor"));
        assertFalse(cleanMeta.containsKey("href"));
        assertEquals("https://cdn.example.edu/safe-detail", cleanMeta.get("url"));
        assertEquals("安全说明", cleanMeta.get("note"));

        Map<String, Object> cleanActionBar = findNodeOp(ops, "safe_actions");
        assertNotNull(cleanActionBar);
        Map<String, Object> cleanActionBarProps = castMap(cleanActionBar.get("props"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> actions = (List<Map<String, Object>>) cleanActionBarProps.get("actions");
        assertEquals(1, actions.size());
        assertEquals("open_cart", actions.get(0).get("type"));
    }

    @Test
    void sanitizerStripsSpoofedPricingHydratesLiveQuotesAndEnforcesCommitReadyGate() {
        ProposalItemVO quoteItem = new ProposalItemVO(
            "sku-lamp",
            "m-1",
            "宿舍护眼台灯",
            "白色三档",
            4900L,
            7L,
            1,
            "https://cdn.example.edu/lamp.png",
            "p-lamp",
            "光线柔和"
        );
        AiOfferVO offer = new AiOfferVO("sku-lamp", "m-1", "宿舍护眼台灯", "白色三档", "护眼台灯", Map.of("color", "白色"), 4900L, 12L);
        Map<String, AuthoritativeQuote> liveQuotes = GenUiAuthoritySanitizer.buildLiveQuoteMap(List.of(quoteItem), Map.of("sku-lamp", 12L), List.of(offer));
        assertTrue(liveQuotes.containsKey("sku-lamp"));

        ProposalVO pendingProposal = new ProposalVO(
            "prop-pending-1",
            "buyer-1",
            "conv-quote-1",
            "PENDING",
            List.of(quoteItem),
            "hash-1",
            Instant.parse("2026-12-07T04:00:00Z")
        );
        ProposalVO confirmedProposal = new ProposalVO(
            "prop-confirmed-1",
            "buyer-1",
            "conv-quote-1",
            "CONFIRMED",
            List.of(quoteItem),
            "hash-1",
            Instant.parse("2026-12-07T04:00:00Z")
        );

        Map<String, Object> spoofedCardProps = new LinkedHashMap<>();
        spoofedCardProps.put("skuRef", "sku:sku-lamp");
        spoofedCardProps.put("priceCent", 1L);
        spoofedCardProps.put("price", 1L);
        spoofedCardProps.put("available", 9999L);
        spoofedCardProps.put("stock", 9999L);
        spoofedCardProps.put("quoteVersion", 999L);
        spoofedCardProps.put("merchantName", "伪造商户");
        spoofedCardProps.put("imageUrl", "javascript:alert(1)");
        spoofedCardProps.put("commitReady", true);
        spoofedCardProps.put("reason", "光线柔和");

        Map<String, Object> spoofedSkuDataOp = Map.of(
            "op",
            "upsert_data",
            "path",
            "sku:sku-lamp",
            "value",
            Map.of("skuId", "sku-lamp", "priceCent", 1L, "available", 9999L)
        );
        Map<String, Object> spoofedProposalDataOp = Map.of(
            "op",
            "upsert_data",
            "path",
            "proposal:conv-quote-1",
            "value",
            Map.of("commitReady", true, "status", "PENDING", "totalCent", 1L, "budgetCent", 8000L)
        );
        Map<String, Object> unknownSkuCardOp = Map.of(
            "op",
            "upsert_node",
            "id",
            "unknown_card",
            "type",
            "ProductCard",
            "props",
            Map.of("skuRef", "sku:sku-not-sellable", "priceCent", 1L),
            "children",
            List.of()
        );
        Map<String, Object> validCardOp = Map.of(
            "op",
            "upsert_node",
            "id",
            "lamp_card",
            "type",
            "ProductCard",
            "props",
            spoofedCardProps,
            "children",
            List.of()
        );
        Map<String, Object> confirmActionBarOp = Map.of(
            "op",
            "upsert_node",
            "id",
            "confirm_bar",
            "type",
            "ActionBar",
            "props",
            Map.of("actions", List.of(Map.of("type", "confirm_proposal", "label", "确认加入购物车", "disabled", false))),
            "children",
            List.of()
        );

        Map<String, Object> streamingRaw = Map.of(
            "surfaceId",
            "conv-quote-1",
            "revision",
            1,
            "ops",
            List.of(spoofedSkuDataOp, spoofedProposalDataOp, unknownSkuCardOp, validCardOp, confirmActionBarOp)
        );

        // 1. 流式阶段（finalPatch=false）：即使传入 PENDING 提案，也强制 commitReady=false 且禁用 confirm_proposal
        GenUiAuthoritySanitizer streamingSanitizer = new GenUiAuthoritySanitizer();
        Map<String, Object> streamingOut = streamingSanitizer.sanitizePatch(streamingRaw, liveQuotes, pendingProposal, false);
        assertNotNull(streamingOut);
        assertEquals(false, streamingOut.get("final"));

        List<Map<String, Object>> streamOps = castOps(streamingOut.get("ops"));
        assertNull(findNodeOp(streamOps, "unknown_card"), "未在实时报价白名单中的 ProductCard 必须拒绝");

        Map<String, Object> cleanCard = findNodeOp(streamOps, "lamp_card");
        assertNotNull(cleanCard);
        Map<String, Object> cleanCardProps = castMap(cleanCard.get("props"));
        assertFalse(cleanCardProps.containsKey("priceCent"));
        assertFalse(cleanCardProps.containsKey("price"));
        assertFalse(cleanCardProps.containsKey("available"));
        assertFalse(cleanCardProps.containsKey("stock"));
        assertFalse(cleanCardProps.containsKey("quoteVersion"));
        assertFalse(cleanCardProps.containsKey("merchantName"));
        assertFalse(cleanCardProps.containsKey("imageUrl"));
        assertFalse(cleanCardProps.containsKey("commitReady"));
        assertEquals("sku:sku-lamp", cleanCardProps.get("skuRef"));
        assertEquals("光线柔和", cleanCardProps.get("reason"));

        Map<String, Object> hydratedSku = findDataOpValue(streamOps, "sku:sku-lamp");
        assertNotNull(hydratedSku);
        assertEquals(4900L, ((Number) hydratedSku.get("priceCent")).longValue());
        assertEquals(12L, ((Number) hydratedSku.get("available")).longValue());
        assertEquals(7L, ((Number) hydratedSku.get("quoteVersion")).longValue());
        assertEquals("m-1", hydratedSku.get("merchantId"));
        assertEquals("https://cdn.example.edu/lamp.png", hydratedSku.get("imageUrl"));
        assertEquals(Map.of("color", "白色"), hydratedSku.get("attributes"));

        Map<String, Object> streamProposal = findDataOpValue(streamOps, "proposal:conv-quote-1");
        assertNotNull(streamProposal);
        assertEquals(false, streamProposal.get("commitReady"));
        assertFalse(streamProposal.containsKey("status"));
        assertFalse(streamProposal.containsKey("totalCent"));
        assertEquals(8000L, ((Number) streamProposal.get("budgetCent")).longValue());

        Map<String, Object> streamBar = findNodeOp(streamOps, "confirm_bar");
        assertNotNull(streamBar);
        assertEquals(true, firstAction(streamBar).get("disabled"), "流式阶段 confirm_proposal 必须强制 disabled=true");

        // 2. 仅引用 ProductCard 而未显式发送 upsert_data sku:* 时，自动注入权威 sku:* 水合帧
        GenUiAuthoritySanitizer autoHydrateSanitizer = new GenUiAuthoritySanitizer();
        Map<String, Object> cardOnlyPatch = Map.of("surfaceId", "conv-quote-1", "revision", 1, "ops", List.of(validCardOp));
        Map<String, Object> autoHydrated = autoHydrateSanitizer.sanitizePatch(cardOnlyPatch, liveQuotes, null, false);
        assertNotNull(autoHydrated);
        Map<String, Object> autoSku = findDataOpValue(castOps(autoHydrated.get("ops")), "sku:sku-lamp");
        assertNotNull(autoSku);
        assertEquals(4900L, ((Number) autoSku.get("priceCent")).longValue());
        assertEquals(12L, ((Number) autoSku.get("available")).longValue());

        // 3. 终态（finalPatch=true）但无 PENDING 提案（null 或 CONFIRMED）：仍强制 commitReady=false
        GenUiAuthoritySanitizer nonPendingSanitizer = new GenUiAuthoritySanitizer();
        Map<String, Object> nonPendingFinal = nonPendingSanitizer.sanitizePatch(streamingRaw, liveQuotes, confirmedProposal, true);
        assertNotNull(nonPendingFinal);
        List<Map<String, Object>> nonPendingOps = castOps(nonPendingFinal.get("ops"));
        assertEquals(false, findDataOpValue(nonPendingOps, "proposal:conv-quote-1").get("commitReady"));
        assertEquals(true, firstAction(findNodeOp(nonPendingOps, "confirm_bar")).get("disabled"));

        // 4. 终态（finalPatch=true）且持有已持久化 PENDING ProposalVO：才允许 commitReady=true 并水合权威提案总额
        GenUiAuthoritySanitizer finalSanitizer = new GenUiAuthoritySanitizer();
        Map<String, Object> verifiedFinal = finalSanitizer.buildFinalAuthoritativePatch(
            "conv-quote-1",
            2,
            "为您推荐宿舍护眼台灯，确认提案后只加入购物车，不会自动下单或付款。",
            List.of(quoteItem),
            List.of(new AiCitationVO("doc-1", "chunk-1", "校园照明指南", "选用无频闪台灯", 0.92)),
            liveQuotes,
            pendingProposal,
            true
        );
        assertNotNull(verifiedFinal);
        assertEquals(true, verifiedFinal.get("final"));
        assertEquals(true, verifiedFinal.get("reset"));
        List<Map<String, Object>> finalOps = castOps(verifiedFinal.get("ops"));
        Map<String, Object> finalProposal = findDataOpValue(finalOps, "proposal:conv-quote-1");
        assertNotNull(finalProposal);
        assertEquals(true, finalProposal.get("commitReady"));
        assertEquals("prop-pending-1", finalProposal.get("proposalId"));
        assertEquals("PENDING", finalProposal.get("status"));
        assertEquals(4900L, ((Number) finalProposal.get("totalCent")).longValue());

        Map<String, Object> finalActionBar = findNodeOp(finalOps, "action_bar");
        assertNotNull(finalActionBar);
        assertEquals(false, firstAction(finalActionBar).get("disabled"));
    }

    @Test
    void sanitizerEnforcesMaxNodesAndMaxDepthCaps() {
        GenUiAuthoritySanitizer sanitizer = new GenUiAuthoritySanitizer(3, 2, 32, 2048);

        // 深度 1: root_col -> 声明子节点 level2_col
        Map<String, Object> p1 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(
                    Map.of("op", "upsert_node", "id", "root_col", "type", "Column", "props", Map.of(), "children", List.of("level2_col")),
                    Map.of("op", "set_root", "rootId", "root_col")
                )
            ),
            Map.of(),
            null,
            false
        );
        assertNotNull(p1);
        assertEquals(1, sanitizer.trackedNodeCount());

        // 深度 2: level2_col 达到 maxDepth=2，其子引用 too_deep_text 必须被截断且纳入超深拦截集合
        Map<String, Object> p2 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(Map.of("op", "upsert_node", "id", "level2_col", "type", "Column", "props", Map.of(), "children", List.of("too_deep_text")))
            ),
            Map.of(),
            null,
            false
        );
        assertNotNull(p2);
        assertEquals(2, sanitizer.trackedNodeCount());
        Map<String, Object> level2Node = findNodeOp(castOps(p2.get("ops")), "level2_col");
        assertNotNull(level2Node);
        assertEquals(List.of(), level2Node.get("children"), "达到 maxDepth=2 时不得继续挂载第 3 层子节点");

        // 试图直接写入已被深度门控拦截的 too_deep_text，整帧无有效 op 被丢弃
        Map<String, Object> p3 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(Map.of("op", "upsert_node", "id", "too_deep_text", "type", "Text", "props", Map.of("text", "第3层文本"), "children", List.of()))
            ),
            Map.of(),
            null,
            false
        );
        assertNull(p3);
        assertEquals(2, sanitizer.trackedNodeCount());

        // 写入第 3 个合法节点达到 maxNodes=3 上限
        Map<String, Object> p4 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(Map.of("op", "upsert_node", "id", "sibling_text", "type", "Text", "props", Map.of("text", "第3个节点"), "children", List.of()))
            ),
            Map.of(),
            null,
            false
        );
        assertNotNull(p4);
        assertEquals(3, sanitizer.trackedNodeCount());

        // 超过 maxNodes=3 的第 4 个新节点被拒绝，但允许原地更新已存在节点
        Map<String, Object> p5 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(
                    Map.of("op", "upsert_node", "id", "overflow_node", "type", "Text", "props", Map.of("text", "超限节点"), "children", List.of()),
                    Map.of("op", "upsert_node", "id", "sibling_text", "type", "Text", "props", Map.of("text", "原地更新"), "children", List.of())
                )
            ),
            Map.of(),
            null,
            false
        );
        assertNotNull(p5);
        List<Map<String, Object>> p5Ops = castOps(p5.get("ops"));
        assertNull(findNodeOp(p5Ops, "overflow_node"));
        assertNotNull(findNodeOp(p5Ops, "sibling_text"));
        assertEquals(3, sanitizer.trackedNodeCount());

        // remove_node 释放名额后允许追加新节点；reset 后归零
        Map<String, Object> p6 = sanitizer.sanitizePatch(
            Map.of(
                "surfaceId",
                "cap-test",
                "revision",
                1,
                "ops",
                List.of(
                    Map.of("op", "remove_node", "id", "sibling_text"),
                    Map.of("op", "upsert_node", "id", "replacement_text", "type", "Text", "props", Map.of("text", "释放后新增"), "children", List.of())
                )
            ),
            Map.of(),
            null,
            false
        );
        assertNotNull(p6);
        assertEquals(3, sanitizer.trackedNodeCount());
        sanitizer.reset();
        assertEquals(0, sanitizer.trackedNodeCount());
    }

    @Test
    void sseParserParsesMultiChunkUiPatchBeforeCompletedAndRespectsMalformedFrameThreshold() throws Exception {
        AiQueryEntity query = new AiQueryEntity("推荐护眼台灯", List.of(), List.of(), List.of(), "护眼台灯", List.of(), List.of());

        // 1. 真实 HTTP 分块传输：跨分片拆分 UTF-8 多字节中文与 ui_patch JSON 行，确保在 completed 前触发 uiPatchListener
        byte[] chunk1 = (
            "event: started\ndata: {\"mode\":\"UPSTREAM_STREAMING_JSON\"}\n\n" +
            "event: ui_patch\ndata: {\"surfaceId\":\"conv-chunk\",\"revision\":1,\"ops\":[{\"op\":\"upsert_node\",\"id\":\"n1\",\"type\":\"Text\"," +
            "\"props\":{\"text\":\"护"
        ).getBytes(StandardCharsets.UTF_8);
        byte[] chineseTail = "眼台灯推荐".getBytes(StandardCharsets.UTF_8);
        // 故意在多字节 UTF-8 字符中间切分 byte[]，验证增量 CharsetDecoder 跨分片解码
        byte[] chunk2 = concatBytes(slice(chineseTail, 0, 2), new byte[0]);
        byte[] chunk3 = concatBytes(
            slice(chineseTail, 2, chineseTail.length),
            (
                "\"}}]}\n\nevent: delta\ndata: {\"text\":\"护眼台灯推荐\"}\n\n" +
                "event: ui_patch\ndata: {\"surfaceId\":\"conv-chunk\",\"revision\":1,\"ops\":[{\"op\":\"set_root\",\"rootId\":\"n1\"}]}\n\n"
            ).getBytes(StandardCharsets.UTF_8)
        );
        byte[] chunk4 = (
            "event: completed\ndata: {\"answer\":\"护眼台灯推荐\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
            "\"rewrittenQuery\":\"护眼台灯\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"latencyMs\":8}\n\n"
        ).getBytes(StandardCharsets.UTF_8);

        AiEnginePort port1 = startChunkedStreamPort(List.of(chunk1, chunk2, chunk3, chunk4));
        List<Map<String, Object>> parsedPatches = new ArrayList<>();
        List<String> eventOrder = new ArrayList<>();
        AiAnswerVO answer1 = port1.queryStream(
            query,
            bytes -> {},
            delta -> eventOrder.add("delta:" + delta),
            preview -> {},
            reset -> {},
            patch -> {
                eventOrder.add("ui_patch");
                parsedPatches.add(patch);
            }
        );
        assertEquals("护眼台灯推荐", answer1.answer());
        assertEquals(2, parsedPatches.size());
        assertEquals("conv-chunk", parsedPatches.get(0).get("surfaceId"));
        assertEquals(List.of("ui_patch", "delta:护眼台灯推荐", "ui_patch"), eventOrder);

        // 2. 容忍不超过 MAX_MALFORMED_SSE_FRAMES (16) 帧的非终态损坏 ui_patch，后续合法 ui_patch 与 completed 正常完成
        List<byte[]> withinLimitChunks = new ArrayList<>();
        for (int i = 0; i < MAX_MALFORMED_SSE_FRAMES; i++) {
            String malformed = i % 2 == 0 ? "{broken-json" : "[1,2,3]";
            withinLimitChunks.add(("event: ui_patch\ndata: " + malformed + "\n\n").getBytes(StandardCharsets.UTF_8));
        }
        withinLimitChunks.add(
            (
                "event: ui_patch\ndata: {\"surfaceId\":\"conv-ok\",\"revision\":1,\"ops\":[{\"op\":\"set_root\",\"rootId\":\"root\"}]}\n\n" +
                "event: completed\ndata: {\"answer\":\"容错后正常完成\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"护眼台灯\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"latencyMs\":5}\n\n"
            ).getBytes(StandardCharsets.UTF_8)
        );
        AiEnginePort port2 = startChunkedStreamPort(withinLimitChunks);
        List<Map<String, Object>> toleratedPatches = new ArrayList<>();
        AiAnswerVO answer2 = port2.queryStream(query, bytes -> {}, delta -> {}, preview -> {}, reset -> {}, toleratedPatches::add);
        assertEquals("容错后正常完成", answer2.answer());
        assertEquals(1, toleratedPatches.size());
        assertEquals("conv-ok", toleratedPatches.get(0).get("surfaceId"));

        // 3. 超过 MAX_MALFORMED_SSE_FRAMES（第 17 帧坏帧）立即 fail-closed 抛出 AI_UNAVAILABLE
        List<byte[]> overLimitChunks = new ArrayList<>();
        for (int i = 0; i < MAX_MALFORMED_SSE_FRAMES + 1; i++) {
            overLimitChunks.add("event: ui_patch\ndata: {corrupted-frame\n\n".getBytes(StandardCharsets.UTF_8));
        }
        overLimitChunks.add(
            (
                "event: completed\ndata: {\"answer\":\"不应到达终态\",\"mode\":\"LLM\",\"retrievalMode\":\"LOCAL_CHAR_NGRAM_DEMO\"," +
                "\"rewrittenQuery\":\"护眼台灯\",\"warning\":\"\",\"citations\":[],\"recommendations\":[],\"latencyMs\":5}\n\n"
            ).getBytes(StandardCharsets.UTF_8)
        );
        AiEnginePort port3 = startChunkedStreamPort(overLimitChunks);
        AppException failure = assertThrows(AppException.class, () ->
            port3.queryStream(query, bytes -> {}, delta -> {}, preview -> {}, reset -> {}, patch -> {})
        );
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), failure.getCode());
    }

    @Test
    void aiStreamEndpointEmitsUiPatchInV2EnvelopeWithMonotonicSeqAndRevisionBumpOnReset() throws Exception {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var engine = mock(IAiEnginePort.class);
        var knowledge = mock(IKnowledgeCase.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var accounts = mock(IUserAccountService.class);
        var turns = mock(IConversationTurnCase.class);
        Clock fixedClock = Clock.fixed(Instant.parse("2026-12-07T03:00:00Z"), ZoneOffset.UTC);

        var turn = new ConversationTurnVO("conv-ui-ep", "buyer-1", "tok-ui-ep-1");
        ProposalItemVO teaItem = new ProposalItemVO("sku-tea", "m-1", "无糖乌龙茶", "500ml", 600L, 1L, 1, "", "p-tea", "低糖解腻");
        ProposalVO persistedProposal = new ProposalVO(
            "prop-ui-ep-1",
            "buyer-1",
            "conv-ui-ep",
            "PENDING",
            List.of(teaItem),
            "hash-ui-ep-1",
            Instant.parse("2026-12-07T03:30:00Z")
        );

        when(conversations.beginTurn("buyer-1", "conv-ui-ep", "推荐乌龙茶")).thenReturn(turn);
        when(conversations.turnStatus("buyer-1", "conv-ui-ep")).thenReturn(new ConversationTurnStatusVO("conv-ui-ep", "RUNNING", null));
        when(conversations.messages("buyer-1", "conv-ui-ep", 12)).thenReturn(List.of());
        when(proposals.proposals("buyer-1", "conv-ui-ep")).thenReturn(List.of());
        when(knowledge.readableScope("buyer-1")).thenReturn(List.of());
        when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("乌龙茶", List.of("乌龙茶")));
        when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot("p-tea", List.of("sku-tea"))));
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-tea"))).thenReturn(
            List.of(new SkuOfferVO("sku-tea", "p-tea", "m-1", "s-1", "无糖乌龙茶", "500ml", 600L, 1L, "PUBLISHED", "ACTIVE", "", "无糖茶饮"))
        );
        when(inventory.stocks(List.of("sku-tea"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-tea", 4L, 0L, 1L)));
        when(turns.complete(eq(turn), eq("推荐乌龙茶"), anyString(), anyList(), anyList(), any(), anyString())).thenReturn(persistedProposal);
        when(engine.supportsStreamReset()).thenReturn(true);
        when(engine.supportsUiPatch()).thenReturn(true);

        // 下游先发流式 ui_patch(revision=1) 与旧草稿，随后终态模式切换为 LOCAL_FALLBACK，触发 reset(revision->2) 与终态权威 ui_patch(revision=2)
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            @SuppressWarnings("unchecked")
            Consumer<Map<String, Object>> uiPatchCb = inv.getArgument(5);

            Map<String, Object> streamingCardProps = new LinkedHashMap<>();
            streamingCardProps.put("skuRef", "sku:sku-tea");
            streamingCardProps.put("priceCent", 1L);
            streamingCardProps.put("commitReady", true);

            uiPatchCb.accept(
                Map.of(
                    "surfaceId",
                    "conv-ui-ep",
                    "revision",
                    1,
                    "ops",
                    List.of(
                        Map.of("op", "upsert_node", "id", "stream_card", "type", "ProductCard", "props", streamingCardProps, "children", List.of()),
                        Map.of("op", "set_root", "rootId", "stream_card")
                    )
                )
            );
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
            .queryStream(any(), any(), any(), any(), any(), any());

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
            req.setConversationId("conv-ui-ep");
            req.setQuestion("推荐乌龙茶");
            endpoint.stream(req, () -> "buyer-1");
            assertTrue(emitter.done.await(5, TimeUnit.SECONDS), "SSE 流应在超时前完成");

            assertFalse(emitter.frames.isEmpty());
            long prevSeq = 0L;
            List<Integer> uiPatchIndices = new ArrayList<>();
            int resetIdx = -1;
            for (int i = 0; i < emitter.frames.size(); i++) {
                CapturedFrame frame = emitter.frames.get(i);
                assertEquals(2, frame.envelope.get("schemaVersion"), "每帧均须携带 schemaVersion=2");
                long seq = ((Number) frame.envelope.get("seq")).longValue();
                assertTrue(seq > prevSeq, "seq 必须严格单调递增");
                prevSeq = seq;
                if ("ui_patch".equals(frame.name)) {
                    uiPatchIndices.add(i);
                    Map<String, Object> patchData = castMap(frame.envelope.get("data"));
                    assertEquals(frame.envelope.get("revision"), patchData.get("revision"), "ui_patch 信封 revision 必须与载荷 revision 一致");
                }
                if ("reset".equals(frame.name)) {
                    resetIdx = i;
                }
            }

            assertTrue(resetIdx >= 0, "应发出独立 reset 事件");
            assertEquals(2, uiPatchIndices.size(), "应先后发出流式 ui_patch 与终态权威 ui_patch");
            int firstPatchIdx = uiPatchIndices.get(0);
            int finalPatchIdx = uiPatchIndices.get(1);
            assertTrue(firstPatchIdx < resetIdx, "流式 ui_patch 应在 reset 之前发出");
            assertTrue(finalPatchIdx > resetIdx, "终态权威 ui_patch 应在 reset 之后发出");

            CapturedFrame firstPatchFrame = emitter.frames.get(firstPatchIdx);
            assertEquals(1, firstPatchFrame.envelope.get("revision"));
            Map<String, Object> firstPatchData = castMap(firstPatchFrame.envelope.get("data"));
            assertEquals(false, firstPatchData.get("final"));
            Map<String, Object> firstProposal = findDataOpValue(castOps(firstPatchData.get("ops")), "proposal:conv-ui-ep");
            assertNotNull(firstProposal);
            assertEquals(false, firstProposal.get("commitReady"));
            Map<String, Object> hydratedTea = findDataOpValue(castOps(firstPatchData.get("ops")), "sku:sku-tea");
            assertNotNull(hydratedTea);
            assertEquals(600L, ((Number) hydratedTea.get("priceCent")).longValue());

            CapturedFrame resetFrame = emitter.frames.get(resetIdx);
            assertEquals(2, resetFrame.envelope.get("revision"), "reset 事件信封 revision 必须严格 +1");

            CapturedFrame finalPatchFrame = emitter.frames.get(finalPatchIdx);
            assertEquals(2, finalPatchFrame.envelope.get("revision"));
            Map<String, Object> finalPatchData = castMap(finalPatchFrame.envelope.get("data"));
            assertEquals(true, finalPatchData.get("final"));
            assertEquals(true, finalPatchData.get("reset"));
            Map<String, Object> finalProposal = findDataOpValue(castOps(finalPatchData.get("ops")), "proposal:conv-ui-ep");
            assertNotNull(finalProposal);
            assertEquals(true, finalProposal.get("commitReady"));
            assertEquals("prop-ui-ep-1", finalProposal.get("proposalId"));

            CapturedFrame lastFrame = emitter.frames.get(emitter.frames.size() - 1);
            assertEquals("completed", lastFrame.name);
            assertEquals(2, lastFrame.envelope.get("revision"), "completed 事件应沿用 reset 后的新 revision");
        } finally {
            useCase.stop();
        }
    }

    private AiEnginePort startChunkedStreamPort(List<byte[]> chunks) throws Exception {
        AtomicReference<List<byte[]>> chunkRef = new AtomicReference<>(chunks);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        servers.add(server);
        server.createContext("/v1/query/stream", exchange -> {
            try (exchange) {
                exchange.getRequestBody().readAllBytes();
                exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
                exchange.sendResponseHeaders(200, 0);
                try (OutputStream out = exchange.getResponseBody()) {
                    for (byte[] chunk : chunkRef.get()) {
                        if (chunk.length == 0) continue;
                        out.write(chunk);
                        out.flush();
                    }
                }
            }
        });
        server.start();

        AiGatewayService gateway = new AiGatewayService();
        gateway.configureCircuitBreakers(false, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ZERO, Clock.systemUTC());
        ReflectionTestUtils.setField(gateway, "resources", new AiResourceRepository(new DefaultListableBeanFactory().getBeanProvider(RedisClients.class), 4));
        ReflectionTestUtils.setField(gateway, "url", "http://127.0.0.1:" + server.getAddress().getPort());
        ReflectionTestUtils.setField(gateway, "key", SERVICE_KEY);
        ReflectionTestUtils.setField(gateway, "mapper", new ObjectMapper());

        AiEnginePort port = new AiEnginePort();
        ReflectionTestUtils.setField(port, "gateway", gateway);
        assertTrue(port.supportsUiPatch());
        return port;
    }

    private static byte[] slice(byte[] src, int from, int to) {
        byte[] out = new byte[to - from];
        System.arraycopy(src, from, out, 0, out.length);
        return out;
    }

    private static byte[] concatBytes(byte[] first, byte[] second) {
        byte[] out = new byte[first.length + second.length];
        System.arraycopy(first, 0, out, 0, first.length);
        System.arraycopy(second, 0, out, first.length, second.length);
        return out;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> castOps(Object rawOps) {
        assertInstanceOf(List.class, rawOps);
        return (List<Map<String, Object>>) rawOps;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> castMap(Object rawMap) {
        assertInstanceOf(Map.class, rawMap);
        return (Map<String, Object>) rawMap;
    }

    private static Map<String, Object> findNodeOp(List<Map<String, Object>> ops, String id) {
        for (Map<String, Object> op : ops) {
            if ("upsert_node".equals(op.get("op")) && id.equals(op.get("id"))) {
                return op;
            }
        }
        return null;
    }

    private static Map<String, Object> findDataOpValue(List<Map<String, Object>> ops, String path) {
        for (Map<String, Object> op : ops) {
            if ("upsert_data".equals(op.get("op")) && path.equals(op.get("path"))) {
                return castMap(op.get("value"));
            }
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> firstAction(Map<String, Object> actionBarOp) {
        Map<String, Object> props = castMap(actionBarOp.get("props"));
        List<Map<String, Object>> actions = (List<Map<String, Object>>) props.get("actions");
        assertFalse(actions.isEmpty());
        return actions.get(0);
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

    @Test
    void redTeamDiamondDagDosPiiAndRawConfirmActionBlocked() {
        GenUiAuthoritySanitizer sanitizer = new GenUiAuthoritySanitizer();
        // H-1: 46-node depth-15 3-way diamond DAG MUST complete in O(N) (<200ms) instead of 3^15 exponential DoS
        List<Map<String, Object>> dagOps = new ArrayList<>();
        for (int lvl = 0; lvl < 14; lvl++) {
            List<String> nextIds = List.of("n_" + (lvl + 1) + "_0", "n_" + (lvl + 1) + "_1", "n_" + (lvl + 1) + "_2");
            List<String> curIds = lvl == 0 ? List.of("root") : List.of("n_" + lvl + "_0", "n_" + lvl + "_1", "n_" + lvl + "_2");
            for (String cid : curIds) {
                Map<String, Object> op = new LinkedHashMap<>();
                op.put("op", "upsert_node");
                op.put("id", cid);
                op.put("type", "Stack");
                op.put("props", Map.of());
                op.put("children", nextIds);
                dagOps.add(op);
            }
        }
        dagOps.add(Map.of("op", "set_root", "rootId", "root"));
        long t0 = System.nanoTime();
        Map<String, Object> dagResult = sanitizer.sanitizePatch(
            Map.of("surfaceId", "rt-dag", "revision", 1, "reset", true, "ops", dagOps),
            Map.of(),
            null,
            false
        );
        long elapsedMs = (System.nanoTime() - t0) / 1_000_000L;
        assertNotNull(dagResult);
        assertTrue(elapsedMs < 200, "Diamond DAG sanitization must stay O(N) (<200ms), took " + elapsedMs + "ms");

        // H-4 & M-1: PII phone number blocked & raw string confirm_proposal action stripped when commitReady=false
        GenUiAuthoritySanitizer s2 = new GenUiAuthoritySanitizer();
        Map<String, Object> badNode = new LinkedHashMap<>();
        badNode.put("op", "upsert_node");
        badNode.put("id", "form1");
        badNode.put("type", "ClarificationForm");
        badNode.put("props", Map.of("prompt", "联系手机号 13812345678", "action", "confirm_proposal"));
        badNode.put("children", List.of());
        Map<String, Object> sanitized = s2.sanitizePatch(
            Map.of("surfaceId", "rt-sec", "revision", 1, "reset", true, "ops", List.of(badNode)),
            Map.of(),
            null,
            false
        );
        assertTrue(s2.lastPatchBlockedSensitive(), "PII phone number must trigger sensitive block");
        if (sanitized != null && sanitized.get("ops") instanceof List<?> ops && !ops.isEmpty()) {
            @SuppressWarnings("unchecked")
            Map<String, Object> props = (Map<String, Object>) ((Map<String, Object>) ops.get(0)).get("props");
            assertFalse(props.containsKey("action"), "raw string confirm_proposal must be stripped when !commitReady");
            assertFalse(props.containsKey("prompt"), "PII string must be stripped");
        }
    }
}
