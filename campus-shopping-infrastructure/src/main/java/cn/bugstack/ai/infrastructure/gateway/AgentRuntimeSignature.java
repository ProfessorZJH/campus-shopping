package cn.bugstack.ai.infrastructure.gateway;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** 内部请求签名；原始 capability 只参与调用，不进入日志或持久化。 */
public final class AgentRuntimeSignature {

    private static final int HEX_SIGNATURE_LENGTH = 64;

    private AgentRuntimeSignature() {}

    public static String canonical(String runId, String requestId, double turnExpiresAt) {
        if (!isValidCanonicalPart(runId) || !isValidCanonicalPart(requestId) || !Double.isFinite(turnExpiresAt) || turnExpiresAt <= 0.0) {
            throw new IllegalArgumentException("invalid runtime signature input");
        }
        return runId + "|" + requestId + "|" + String.format(java.util.Locale.ROOT, "%.6f", turnExpiresAt);
    }

    public static String hmacSha256(String serviceKey, String runId, String requestId, double turnExpiresAt) {
        return HexFormat.of().formatHex(hmacSha256Bytes(serviceKey, runId, requestId, turnExpiresAt));
    }

    /** 严格校验标准 64 位小写十六进制 HMAC-SHA256 摘要，拒绝空白、截断、大写或非十六进制畸形签名。 */
    public static boolean isValidHexSignature(String signature) {
        if (signature == null || signature.length() != HEX_SIGNATURE_LENGTH) return false;
        for (int i = 0; i < HEX_SIGNATURE_LENGTH; i++) {
            char ch = signature.charAt(i);
            boolean hex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f');
            if (!hex) return false;
        }
        return true;
    }

    /** 基于固定 32 字节摘要执行常量时间签名校验；任意非法参数或畸形签名均安全返回 false。 */
    public static boolean verify(String serviceKey, String runId, String requestId, double turnExpiresAt, String providedSignature) {
        if (
            serviceKey == null ||
            serviceKey.isBlank() ||
            !isValidCanonicalPart(runId) ||
            !isValidCanonicalPart(requestId) ||
            !Double.isFinite(turnExpiresAt) ||
            turnExpiresAt <= 0.0 ||
            !isValidHexSignature(providedSignature)
        ) {
            return false;
        }
        byte[] expectedBytes = hmacSha256Bytes(serviceKey, runId, requestId, turnExpiresAt);
        byte[] providedBytes = HexFormat.of().parseHex(providedSignature);
        return MessageDigest.isEqual(expectedBytes, providedBytes);
    }

    /** 校验两个十六进制 HMAC-SHA256 签名；两侧都必须满足严格 64 位小写十六进制格式后按 32 字节常量时间比较。 */
    public static boolean verifyHexDigest(String expectedHex, String providedHex) {
        if (!isValidHexSignature(expectedHex) || !isValidHexSignature(providedHex)) return false;
        return MessageDigest.isEqual(HexFormat.of().parseHex(expectedHex), HexFormat.of().parseHex(providedHex));
    }

    public static boolean constantTimeEquals(String expected, String actual) {
        if (expected == null || actual == null || expected.isEmpty() || actual.isEmpty()) return false;
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), actual.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] hmacSha256Bytes(String serviceKey, String runId, String requestId, double turnExpiresAt) {
        if (serviceKey == null || serviceKey.isBlank()) {
            throw new IllegalArgumentException("invalid service key");
        }
        String payload = canonical(runId, requestId, turnExpiresAt);
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(serviceKey.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        } catch (Exception error) {
            throw new IllegalStateException("runtime signature unavailable", error);
        }
    }

    private static boolean isValidCanonicalPart(String value) {
        if (value == null || value.isBlank()) return false;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            // 禁止分隔符和控制字符进入规范串，避免不同 runId/requestId 拼接后产生碰撞。
            if (ch == '|' || ch == '\r' || ch == '\n' || ch == '\0') return false;
        }
        return true;
    }
}
