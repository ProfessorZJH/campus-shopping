package cn.bugstack.ai.config;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.springframework.beans.factory.config.BeanFactoryPostProcessor;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Profile;
import org.springframework.core.env.Environment;

/** 生产安全参数在创建服务前校验；错误消息不包含连接串或凭据。 */
@Configuration
@Profile("prod")
public class ProductionSecurityGuard {

    private static final String DEFAULT_LOCAL_AI_URL = "http://127.0.0.1:8100";
    private static final int MIN_AI_SERVICE_KEY_LENGTH = 24;
    private static final int MIN_ADMIN_PASSWORD_LENGTH = 12;
    private static final int MIN_DISTINCT_SECRET_CHARS = 6;

    private static final Set<String> EXACT_PLACEHOLDER_SECRETS = Set.of(
        "test",
        "dev",
        "prod",
        "local",
        "demo",
        "changeme",
        "default",
        "secret",
        "password",
        "dev-key",
        "dev_key",
        "devkey",
        "test-key",
        "test_key",
        "testkey"
    );

    private static final List<String> WEAK_AI_KEY_PATTERNS = List.of(
        "changeme",
        "placeholder",
        "dev-key",
        "dev_key",
        "devkey",
        "test-key",
        "test_key",
        "testkey",
        "replace-me",
        "replaceme",
        "dummy",
        "sample",
        "example",
        "password",
        "qwerty",
        "12345678",
        "abcdefgh",
        "自行生成"
    );

    private static final List<String> WEAK_PASSWORD_PATTERNS = List.of(
        "changeme",
        "password",
        "123456",
        "qwerty",
        "admin123",
        "placeholder",
        "example",
        "default"
    );

    @Bean
    public static BeanFactoryPostProcessor productionSecurityValidation(Environment environment) {
        return beanFactory -> validate(environment);
    }

    public static void validate(Environment environment) {
        String rawCookieSecure = environment.getProperty("SESSION_COOKIE_SECURE");
        boolean fallbackCookieSecure = rawCookieSecure != null && Boolean.parseBoolean(rawCookieSecure.trim());
        boolean cookieSecure = environment.getProperty("server.servlet.session.cookie.secure", Boolean.class, fallbackCookieSecure);
        if (!cookieSecure || isExplicitFalse(rawCookieSecure)) {
            throw new IllegalStateException("生产环境必须启用 Secure Cookie");
        }

        String url = environment.getProperty("spring.datasource.url", "");
        var properties = new HashMap<String, String>();
        int query = url.indexOf('?');
        if (!url.matches("jdbc:mysql://[a-zA-Z0-9.\\-\\[\\]:]+/[a-zA-Z0-9_]+\\?.+") || query < 0) throw new IllegalStateException(
            "生产数据库必须使用单地址 MySQL 身份验证型 TLS"
        );
        for (String pair : url.substring(query + 1).split("&")) {
            String[] parts = pair.split("=", 2);
            if (parts.length != 2) throw new IllegalStateException("生产数据库连接属性无效");
            String key;
            String value;
            try {
                key = URLDecoder.decode(parts[0], StandardCharsets.UTF_8).toLowerCase(Locale.ROOT);
                value = URLDecoder.decode(parts[1], StandardCharsets.UTF_8);
            } catch (IllegalArgumentException error) {
                throw new IllegalStateException("生产数据库连接属性无效");
            }
            if (properties.putIfAbsent(key, value) != null) throw new IllegalStateException("生产数据库连接属性不可重复");
        }
        if (!"VERIFY_IDENTITY".equalsIgnoreCase(properties.get("sslmode")) || "true".equalsIgnoreCase(properties.get("allowpublickeyretrieval"))) {
            throw new IllegalStateException("生产数据库须配置 sslMode=VERIFY_IDENTITY 且禁止公钥自动检索");
        }
        if (properties.containsKey("usessl") || properties.containsKey("verifyservercertificate") || properties.containsKey("requiressl")) {
            throw new IllegalStateException("生产数据库不可混用旧 TLS 参数");
        }

        if (!environment.getProperty("campus.redis.enabled", Boolean.class, false)) throw new IllegalStateException("生产会话必须启用安全 Redis");
        String redisPassword = firstDefined(environment, "campus.redis.password", "REDIS_PASSWORD");
        if (redisPassword.isBlank()) {
            throw new IllegalStateException("生产 Redis 必须配置认证");
        }
        String namespace = environment.getProperty("campus.redis.namespace", "");
        if (namespace.isBlank() || "cs:dev".equals(namespace)) throw new IllegalStateException("生产 Redis 必须配置独立命名空间");

        if (boolProperty(environment, "campus.bootstrap.enabled", "BOOTSTRAP_ADMIN", false)) {
            String adminPassword = firstDefined(environment, "campus.bootstrap.password", "ADMIN_PASSWORD");
            if (!isStrongAdminPassword(adminPassword)) {
                throw new IllegalStateException("生产环境启用管理员受控初始化时须配置至少 12 位且包含多类字符的强密码");
            }
        }

        if (boolProperty(environment, "campus.ai.agent.allow-empty-service-key", "AI_AGENT_ALLOW_EMPTY_SERVICE_KEY", false)) {
            throw new IllegalStateException("生产环境严禁启用 AI_AGENT_ALLOW_EMPTY_SERVICE_KEY 空密钥放行");
        }

        String rawAiEnvUrl = environment.getProperty("AI_SERVICE_URL");
        String aiUrl = firstDefined(environment, "campus.ai.url", "AI_SERVICE_URL").trim();
        String aiKey = firstDefined(environment, "campus.ai.service-key", "AI_SERVICE_KEY");
        String capabilitySecret = firstDefined(environment, "campus.ai.agent.capability-secret", "AI_AGENT_CAPABILITY_SECRET");
        String javaToolBaseUrl = firstDefined(environment, "campus.ai.agent.java-tool-base-url", "AI_JAVA_TOOL_BASE_URL").trim();
        boolean requireTlsAi = boolProperty(environment, "campus.security.require-tls-ai", "CAMPUS_SECURITY_REQUIRE_TLS_AI", false);
        boolean aiFeaturesEnabled =
            boolProperty(environment, "campus.ai.vector.sync-enabled", "VECTOR_SYNC_ENABLED", false) ||
            boolProperty(environment, "campus.ai.product-sync.enabled", "AI_PRODUCT_VECTOR_SYNC_ENABLED", false);

        if (requireTlsAi && aiUrl.isEmpty()) {
            throw new IllegalStateException("启用严格 AI TLS 校验时必须配置合法的 AI_SERVICE_URL");
        }
        if (!aiUrl.isEmpty()) {
            validateAiServiceUrl(aiUrl, requireTlsAi);
        }
        if (!capabilitySecret.isEmpty() && !isStrongAiServiceKey(capabilitySecret)) {
            throw new IllegalStateException("生产环境配置 AI_AGENT_CAPABILITY_SECRET 时必须提供至少 24 位非占位的高强度密钥");
        }

        boolean explicitAiUrl = (rawAiEnvUrl != null && !rawAiEnvUrl.isBlank()) || (!aiUrl.isEmpty() && !DEFAULT_LOCAL_AI_URL.equalsIgnoreCase(aiUrl));
        boolean aiConfigured = !aiKey.isEmpty() || explicitAiUrl || requireTlsAi || aiFeaturesEnabled;
        if (aiConfigured && !isStrongAiServiceKey(aiKey)) {
            throw new IllegalStateException("生产环境配置 AI 服务时必须提供至少 24 位非占位的高强度 AI_SERVICE_KEY");
        }
        boolean agentRuntimePresent = aiConfigured || !aiUrl.isEmpty() || !javaToolBaseUrl.isEmpty();
        if (agentRuntimePresent && !isStrongAiServiceKey(capabilitySecret) && !isStrongAiServiceKey(aiKey)) {
            throw new IllegalStateException("生产环境启用 Agent 工具网关时必须配置至少 24 位高强度 AI_AGENT_CAPABILITY_SECRET 或 AI_SERVICE_KEY");
        }
    }

    private static void validateAiServiceUrl(String aiUrl, boolean requireTlsAi) {
        if (aiUrl.contains("*")) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 禁止包含通配符");
        }
        URI uri;
        try {
            uri = URI.create(aiUrl);
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 格式无效");
        }
        String scheme = uri.getScheme();
        if (scheme == null || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 仅允许 http 或 https 协议");
        }
        if (uri.getUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 禁止内嵌凭据、查询参数或片段");
        }
        String host = uri.getHost();
        if (host == null || host.isBlank()) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 必须指定明确主机名");
        }
        String normalizedHost = stripIpv6Brackets(host).toLowerCase(Locale.ROOT);
        if ("0.0.0.0".equals(normalizedHost) || isUnspecifiedIpv6(normalizedHost)) {
            throw new IllegalStateException("生产 AI_SERVICE_URL 禁止使用未指定绑定地址");
        }
        if (requireTlsAi && !"https".equalsIgnoreCase(scheme) && !isLoopbackHost(normalizedHost)) {
            throw new IllegalStateException("严格 TLS 模式下非回环 AI_SERVICE_URL 必须启用 HTTPS");
        }
    }

    private static boolean isUnspecifiedIpv6(String normalizedHost) {
        return normalizedHost.contains(":") && normalizedHost.matches("[0:]+");
    }

    private static boolean isLoopbackHost(String normalizedHost) {
        if ("localhost".equals(normalizedHost) || "::1".equals(normalizedHost) || "0:0:0:0:0:0:0:1".equals(normalizedHost)) {
            return true;
        }
        String[] octets = normalizedHost.split("\\.", -1);
        if (octets.length != 4 || !"127".equals(octets[0])) {
            return false;
        }
        for (int i = 1; i < 4; i++) {
            if (!octets[i].matches("\\d{1,3}") || Integer.parseInt(octets[i]) > 255) {
                return false;
            }
        }
        return true;
    }

    private static boolean isExplicitFalse(String rawValue) {
        if (rawValue == null) {
            return false;
        }
        String normalized = rawValue.trim().toLowerCase(Locale.ROOT);
        return "false".equals(normalized) || "0".equals(normalized) || "no".equals(normalized) || "off".equals(normalized);
    }

    private static String stripIpv6Brackets(String host) {
        return host.startsWith("[") && host.endsWith("]") && host.length() > 2 ? host.substring(1, host.length() - 1) : host;
    }

    private static boolean isStrongAiServiceKey(String key) {
        return isStrongSecret(key, MIN_AI_SERVICE_KEY_LENGTH);
    }

    private static boolean isStrongSecret(String key, int minLength) {
        if (key == null || key.length() < minLength || !key.equals(key.trim())) {
            return false;
        }
        for (int i = 0; i < key.length(); i++) {
            if (Character.isWhitespace(key.charAt(i)) || Character.isISOControl(key.charAt(i))) {
                return false;
            }
        }
        if (key.chars().distinct().count() < MIN_DISTINCT_SECRET_CHARS) {
            return false;
        }
        String lower = key.toLowerCase(Locale.ROOT);
        if (EXACT_PLACEHOLDER_SECRETS.contains(lower)) {
            return false;
        }
        if (lower.startsWith("test-") || lower.startsWith("dev-") || lower.startsWith("demo-") || lower.endsWith("-test") || lower.endsWith("-dev")) {
            return false;
        }
        for (String weak : WEAK_AI_KEY_PATTERNS) {
            if (lower.contains(weak)) {
                return false;
            }
        }
        return true;
    }

    private static boolean isStrongAdminPassword(String password) {
        if (password == null || password.length() < MIN_ADMIN_PASSWORD_LENGTH || password.trim().length() < MIN_ADMIN_PASSWORD_LENGTH) {
            return false;
        }
        boolean hasUpper = false;
        boolean hasLower = false;
        boolean hasDigit = false;
        boolean hasSymbol = false;
        for (int i = 0; i < password.length(); i++) {
            char ch = password.charAt(i);
            if (Character.isISOControl(ch) || Character.isWhitespace(ch)) {
                return false;
            }
            if (ch >= 'A' && ch <= 'Z') {
                hasUpper = true;
            } else if (ch >= 'a' && ch <= 'z') {
                hasLower = true;
            } else if (ch >= '0' && ch <= '9') {
                hasDigit = true;
            } else {
                hasSymbol = true;
            }
        }
        int classes = (hasUpper ? 1 : 0) + (hasLower ? 1 : 0) + (hasDigit ? 1 : 0) + (hasSymbol ? 1 : 0);
        if (classes < 3 || password.chars().distinct().count() < MIN_DISTINCT_SECRET_CHARS) {
            return false;
        }
        String lower = password.toLowerCase(Locale.ROOT);
        if (EXACT_PLACEHOLDER_SECRETS.contains(lower)) {
            return false;
        }
        for (String weak : WEAK_PASSWORD_PATTERNS) {
            if (lower.contains(weak)) {
                return false;
            }
        }
        return true;
    }

    private static boolean boolProperty(Environment environment, String primaryKey, String envFallbackKey, boolean defaultValue) {
        Boolean primary = environment.getProperty(primaryKey, Boolean.class);
        if (primary != null) {
            return primary;
        }
        Boolean fallback = environment.getProperty(envFallbackKey, Boolean.class);
        return fallback != null ? fallback : defaultValue;
    }

    private static String firstDefined(Environment environment, String primaryKey, String envFallbackKey) {
        String primary = environment.getProperty(primaryKey);
        if (primary != null && !primary.isEmpty()) {
            return primary;
        }
        String fallback = environment.getProperty(envFallbackKey);
        if (fallback != null) {
            return fallback;
        }
        return primary != null ? primary : "";
    }
}
