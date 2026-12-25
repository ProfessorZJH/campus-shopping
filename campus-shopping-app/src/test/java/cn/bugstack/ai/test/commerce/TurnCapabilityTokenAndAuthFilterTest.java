package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.trigger.http.AgentInternalToolAuthFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

/** 验证轮次能力令牌 HMAC 签名/过期/篡改/取消拦截与内部工具鉴权过滤器 Fail-Closed 行为。 */
class TurnCapabilityTokenAndAuthFilterTest {

    private static final byte[] KEY = "0123456789abcdef0123456789abcdef".getBytes(StandardCharsets.UTF_8);

    @Test
    void issueAndVerifyValidTokenSucceeds() {
        Clock clock = Clock.fixed(Instant.parse("2026-12-24T10:00:00Z"), ZoneOffset.UTC);
        TurnCapabilityTokenService svc = new TurnCapabilityTokenService(KEY, clock);

        String token = svc.issue("u-1", "c-1", "t-1", "fp-abc", Duration.ofSeconds(300));
        TurnCapabilityTokenService.Claims claims = svc.verify(token);

        assertEquals("u-1", claims.actor());
        assertEquals("c-1", claims.conversationId());
        assertEquals("t-1", claims.turnToken());
        assertEquals("fp-abc", claims.knowledgeFingerprint());
        assertEquals(Instant.parse("2026-12-24T10:05:00Z"), claims.expiresAt());
    }

    @Test
    void rejectsForgedTamperedExpiredAndCancelledTokens() {
        Instant base = Instant.parse("2026-12-24T10:00:00Z");
        TurnCapabilityTokenService issuer = new TurnCapabilityTokenService(KEY, Clock.fixed(base, ZoneOffset.UTC));
        String token = issuer.issue("u-1", "c-1", "t-1", "fp-abc", Duration.ofSeconds(60));

        // 1. 伪造签名（不同密钥）
        TurnCapabilityTokenService otherKey = new TurnCapabilityTokenService(
            "fedcba9876543210fedcba9876543210".getBytes(StandardCharsets.UTF_8),
            Clock.fixed(base, ZoneOffset.UTC)
        );
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> otherKey.verify(token)).getCode());

        // 2. 跨用户篡改载荷
        String[] parts = token.split("\\.");
        String tamperedPayload = Base64.getUrlEncoder()
            .withoutPadding()
            .encodeToString(("v1|admin-999|c-1|t-1|fp-abc|" + base.plusSeconds(60).toEpochMilli()).getBytes(StandardCharsets.UTF_8));
        assertEquals(
            ResponseCode.AUTH_UNAUTHENTICATED.getCode(),
            assertThrows(AppException.class, () -> issuer.verify(tamperedPayload + "." + parts[1])).getCode()
        );

        // 3. 过期拒绝
        TurnCapabilityTokenService later = new TurnCapabilityTokenService(KEY, Clock.fixed(base.plusSeconds(61), ZoneOffset.UTC));
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> later.verify(token)).getCode());

        // 4. 轮次已取消、空闲或 turn_token 失配（旧轮令牌重放）均必须拒绝
        IConversationService conversations = mock(IConversationService.class);
        when(conversations.isTurnTokenActive("u-1", "c-1", "t-1")).thenReturn(false);
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> issuer.verifyActiveTurn(token, conversations)).getCode());

        // 即使会话正在 RUNNING 新轮次 t-2，旧轮次 t-1 的令牌仍必须被拒绝
        String turn2Token = issuer.issue("u-1", "c-1", "t-2", "fp-abc", Duration.ofSeconds(60));
        when(conversations.isTurnTokenActive("u-1", "c-1", "t-2")).thenReturn(true);
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> issuer.verifyActiveTurn(token, conversations)).getCode());
        assertEquals("u-1", issuer.verifyActiveTurn(turn2Token, conversations).actor());
        assertEquals("t-2", issuer.verifyActiveTurn(turn2Token, conversations).turnToken());
    }

    @Test
    void internalToolAuthFilterFailClosedAndBindsClaims() throws Exception {
        Clock clock = Clock.fixed(Instant.parse("2026-12-24T10:00:00Z"), ZoneOffset.UTC);
        TurnCapabilityTokenService svc = new TurnCapabilityTokenService(KEY, clock);
        IConversationService conversations = mock(IConversationService.class);
        when(conversations.isTurnTokenActive("u-42", "c-9", "t-9")).thenReturn(true);
        String validCap = svc.issue("u-42", "c-9", "t-9", "fp-1");

        AgentInternalToolAuthFilter filter = new AgentInternalToolAuthFilter("svc-secret-123", svc, conversations, new ObjectMapper());

        // 缺省或错误 X-Service-Key -> 401
        MockHttpServletRequest badKeyReq = new MockHttpServletRequest("POST", "/internal/v1/ai/tools/search-catalog");
        badKeyReq.addHeader("X-Service-Key", "wrong");
        badKeyReq.addHeader("X-Turn-Capability-Token", validCap);
        MockHttpServletResponse badKeyResp = new MockHttpServletResponse();
        filter.doFilter(badKeyReq, badKeyResp, new MockFilterChain());
        assertEquals(401, badKeyResp.getStatus());

        // 未配置密钥默认 Fail-Closed -> 401
        AgentInternalToolAuthFilter unconfigured = new AgentInternalToolAuthFilter("", svc, conversations, new ObjectMapper(), false);
        MockHttpServletRequest uncfgReq = new MockHttpServletRequest("POST", "/internal/v1/ai/tools/search-catalog");
        uncfgReq.addHeader("X-Turn-Capability-Token", validCap);
        MockHttpServletResponse uncfgResp = new MockHttpServletResponse();
        unconfigured.doFilter(uncfgReq, uncfgResp, new MockFilterChain());
        assertEquals(401, uncfgResp.getStatus());

        // 合法密钥 + 活跃令牌 -> 放行并绑定受验 Claims
        MockHttpServletRequest okReq = new MockHttpServletRequest("POST", "/internal/v1/ai/tools/search-catalog");
        okReq.addHeader("X-Service-Key", "svc-secret-123");
        okReq.addHeader("X-Turn-Capability-Token", validCap);
        MockHttpServletResponse okResp = new MockHttpServletResponse();
        AtomicReference<TurnCapabilityTokenService.Claims> captured = new AtomicReference<>();
        filter.doFilter(okReq, okResp, (req, res) ->
            captured.set((TurnCapabilityTokenService.Claims) req.getAttribute(AgentInternalToolAuthFilter.ATTR_TURN_CLAIMS))
        );
        assertEquals(200, okResp.getStatus());
        assertNotNull(captured.get());
        assertEquals("u-42", captured.get().actor());
        assertEquals("c-9", captured.get().conversationId());
    }
}
