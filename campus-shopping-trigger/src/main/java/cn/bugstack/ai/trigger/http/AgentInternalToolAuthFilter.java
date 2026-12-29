package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;
import java.util.Locale;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 内部 Agent Tool RPC 鉴权过滤器（仅保护 /internal/v1/ai/tools/**）：
 * 1. 恒定时间校验 X-Service-Key（服务间共享密钥，未配置时默认 Fail-Closed）；
 * 2. 校验并解包 HMAC 签名的 X-Turn-Capability-Token 且实时核验对应会话轮次处于 RUNNING；
 * 3. 将受验的 TurnCapabilityClaims 绑定到请求属性与 SecurityContext，杜绝请求体自报用户身份或权限范围。
 */
public class AgentInternalToolAuthFilter extends OncePerRequestFilter {

    public static final String HEADER_SERVICE_KEY = "X-Service-Key";
    public static final String HEADER_TURN_CAPABILITY = "X-Turn-Capability-Token";
    public static final String ATTR_TURN_CLAIMS = "campus.ai.agent.turnClaims";
    public static final String PATH_PREFIX = "/internal/v1/ai/tools/";
    private static final String BASE_PATH = "/internal/v1/ai/tools";

    private final String expectedServiceKey;
    private final TurnCapabilityTokenService tokenService;
    private final IConversationService conversations;
    private final ObjectMapper mapper;
    private final boolean allowEmptyServiceKey;

    public AgentInternalToolAuthFilter(
        String expectedServiceKey,
        TurnCapabilityTokenService tokenService,
        IConversationService conversations,
        ObjectMapper mapper
    ) {
        this(expectedServiceKey, tokenService, conversations, mapper, false);
    }

    public AgentInternalToolAuthFilter(
        String expectedServiceKey,
        TurnCapabilityTokenService tokenService,
        IConversationService conversations,
        ObjectMapper mapper,
        boolean allowEmptyServiceKey
    ) {
        this.expectedServiceKey = expectedServiceKey == null ? "" : expectedServiceKey.trim();
        this.tokenService = tokenService;
        this.conversations = conversations;
        this.mapper = mapper;
        this.allowEmptyServiceKey = allowEmptyServiceKey;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        if (RequestPath.hasMalformedEncoding(request)) {
            // 畸形百分号编码、非法 UTF-8 或控制字符路径一律 Fail-Closed 进入内部鉴权过滤器阻断。
            return false;
        }
        String path = RequestPath.applicationPath(request).toLowerCase(Locale.ROOT);
        return !(BASE_PATH.equals(path) || path.startsWith(PATH_PREFIX));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain filterChain) throws ServletException, IOException {
        String suppliedKey = request.getHeader(HEADER_SERVICE_KEY);
        if (!isValidServiceKey(suppliedKey)) {
            ApiErrorWriter.write(mapper, response, ResponseCode.AUTH_UNAUTHENTICATED);
            return;
        }
        if (tokenService == null) {
            ApiErrorWriter.write(mapper, response, ResponseCode.SERVICE_UNAVAILABLE);
            return;
        }
        String rawCapToken = request.getHeader(HEADER_TURN_CAPABILITY);
        TurnCapabilityTokenService.Claims claims;
        try {
            claims = conversations != null ? tokenService.verifyActiveTurn(rawCapToken, conversations) : tokenService.verify(rawCapToken);
        } catch (AppException ex) {
            ResponseCode code = ResponseCode.AUTH_FORBIDDEN.getCode().equals(ex.getCode()) ? ResponseCode.AUTH_FORBIDDEN : ResponseCode.AUTH_UNAUTHENTICATED;
            ApiErrorWriter.write(mapper, response, code);
            return;
        }
        if (RequestPath.hasMalformedEncoding(request)) {
            ApiErrorWriter.write(mapper, response, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }
        request.setAttribute(ATTR_TURN_CLAIMS, claims);
        var auth = new UsernamePasswordAuthenticationToken(claims.actor(), null, List.of(new SimpleGrantedAuthority("ROLE_AGENT_TOOL_INTERNAL")));
        SecurityContextHolder.getContext().setAuthentication(auth);
        try {
            filterChain.doFilter(request, response);
        } finally {
            SecurityContextHolder.clearContext();
        }
    }

    private boolean isValidServiceKey(String supplied) {
        if (expectedServiceKey.isEmpty()) {
            return allowEmptyServiceKey;
        }
        if (supplied == null || supplied.isBlank()) {
            return false;
        }
        return MessageDigest.isEqual(expectedServiceKey.getBytes(StandardCharsets.UTF_8), supplied.trim().getBytes(StandardCharsets.UTF_8));
    }
}
