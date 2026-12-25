package cn.bugstack.ai.cases.shoppingai.agent;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 轮次级短期能力令牌服务（HMAC-SHA256）：
 * 绑定 (actor, conversationId, turnToken, knowledgeFingerprint, expiresAt)，
 * 供 Python Agent Runtime 回调 Java 内部只读/草稿工具网关时证明身份与轮次活性，绝不信任请求体自报身份。
 */
@Component
public class TurnCapabilityTokenService {

    private static final String HMAC_ALG = "HmacSHA256";
    private static final String VERSION_PREFIX = "v1";
    private static final Duration DEFAULT_TTL = Duration.ofSeconds(600);
    private static final int MAX_TOKEN_CHARS = 2048;

    public record Claims(String actor, String conversationId, String turnToken, String knowledgeFingerprint, Instant expiresAt) {}

    private final byte[] signingKey;
    private final Clock clock;

    @Autowired
    public TurnCapabilityTokenService(
        @Value("${campus.ai.agent.capability-secret:}") String capabilitySecret,
        @Value("${campus.ai.service-key:}") String serviceKey,
        Clock clock
    ) {
        this(resolveSigningKey(capabilitySecret, serviceKey), clock);
    }

    public TurnCapabilityTokenService(byte[] signingKey, Clock clock) {
        if (signingKey == null || signingKey.length < 16) {
            throw new IllegalArgumentException("capability signing key must be at least 16 bytes");
        }
        this.signingKey = signingKey.clone();
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    private static byte[] resolveSigningKey(String capabilitySecret, String serviceKey) {
        String candidate = capabilitySecret != null && !capabilitySecret.isBlank() ? capabilitySecret.trim() : serviceKey == null ? "" : serviceKey.trim();
        if (!candidate.isEmpty()) {
            try {
                return MessageDigest.getInstance("SHA-256").digest(("campus-agent-cap-v1:" + candidate).getBytes(StandardCharsets.UTF_8));
            } catch (GeneralSecurityException ex) {
                throw new IllegalStateException(ex);
            }
        }
        byte[] ephemeral = new byte[32];
        new SecureRandom().nextBytes(ephemeral);
        return ephemeral;
    }

    public String issue(String actor, String conversationId, String turnToken, String knowledgeFingerprint) {
        return issue(actor, conversationId, turnToken, knowledgeFingerprint, DEFAULT_TTL);
    }

    public String issue(String actor, String conversationId, String turnToken, String knowledgeFingerprint, Duration ttl) {
        String cleanActor = requireCleanField(actor);
        String cleanConv = requireCleanField(conversationId);
        String cleanTurn = requireCleanField(turnToken);
        String cleanFp = requireCleanField(knowledgeFingerprint);
        Duration effectiveTtl = ttl == null || ttl.isNegative() || ttl.isZero() ? DEFAULT_TTL : ttl;
        long expEpochMillis = clock.instant().plus(effectiveTtl).toEpochMilli();
        String canonical = String.join("|", VERSION_PREFIX, cleanActor, cleanConv, cleanTurn, cleanFp, Long.toString(expEpochMillis));
        String encodedPayload = Base64.getUrlEncoder().withoutPadding().encodeToString(canonical.getBytes(StandardCharsets.UTF_8));
        String encodedSig = Base64.getUrlEncoder().withoutPadding().encodeToString(sign(encodedPayload));
        return encodedPayload + "." + encodedSig;
    }

    public Claims verify(String rawToken) {
        if (rawToken == null || rawToken.isBlank() || rawToken.length() > MAX_TOKEN_CHARS) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        int dot = rawToken.indexOf('.');
        if (dot <= 0 || dot >= rawToken.length() - 1 || rawToken.indexOf('.', dot + 1) >= 0) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        String encodedPayload = rawToken.substring(0, dot);
        String encodedSig = rawToken.substring(dot + 1);
        byte[] actualSig;
        byte[] payloadBytes;
        try {
            actualSig = Base64.getUrlDecoder().decode(encodedSig);
            payloadBytes = Base64.getUrlDecoder().decode(encodedPayload);
        } catch (IllegalArgumentException ex) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        byte[] expectedSig = sign(encodedPayload);
        if (!MessageDigest.isEqual(expectedSig, actualSig)) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        String canonical = new String(payloadBytes, StandardCharsets.UTF_8);
        String[] parts = canonical.split("\\|", -1);
        if (parts.length != 6 || !VERSION_PREFIX.equals(parts[0])) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        long expMillis;
        try {
            expMillis = Long.parseLong(parts[5]);
        } catch (NumberFormatException ex) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        Instant expiresAt = Instant.ofEpochMilli(expMillis);
        if (!expiresAt.isAfter(clock.instant())) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        String actor = validateParsedField(parts[1]);
        String conversationId = validateParsedField(parts[2]);
        String turnToken = validateParsedField(parts[3]);
        String fingerprint = validateParsedField(parts[4]);
        return new Claims(actor, conversationId, turnToken, fingerprint, expiresAt);
    }

    /** 除校验 HMAC 与有效期外，实时校验会话轮次仍处于 RUNNING 状态（已取消或已结束立即拒止）。 */
    public Claims verifyActiveTurn(String rawToken, IConversationService conversations) {
        Claims claims = verify(rawToken);
        if (conversations == null) {
            throw new AppException(ResponseCode.AUTH_FORBIDDEN);
        }
        ConversationTurnStatusVO status = conversations.turnStatus(claims.actor(), claims.conversationId());
        if (status == null || !"RUNNING".equals(status.status())) {
            throw new AppException(ResponseCode.AUTH_FORBIDDEN);
        }
        return claims;
    }

    private byte[] sign(String payload) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALG);
            mac.init(new SecretKeySpec(signingKey, HMAC_ALG));
            return mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static String requireCleanField(String raw) {
        if (raw == null || raw.isBlank() || raw.contains("|") || hasControlChar(raw)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        return raw.trim();
    }

    private static String validateParsedField(String raw) {
        if (raw == null || raw.isBlank() || hasControlChar(raw)) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        return raw;
    }

    private static boolean hasControlChar(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c < 0x20 || c == 0x7F) return true;
        }
        return false;
    }
}
