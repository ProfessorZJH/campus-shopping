package cn.bugstack.ai.test.identity;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.config.ProductionSecurityGuard;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

class ProductionSecurityGuardTest {

    private MockEnvironment safe() {
        return new MockEnvironment()
            .withProperty("server.servlet.session.cookie.secure", "true")
            .withProperty("spring.datasource.url", "jdbc:mysql://mysql:3306/campus?sslMode=VERIFY_IDENTITY")
            .withProperty("campus.redis.enabled", "true")
            .withProperty("campus.redis.security-password", "test-only-security")
            .withProperty("campus.redis.cache-password", "test-only-cache")
            .withProperty("campus.redis.namespace", "cs:production")
            .withProperty("campus.ai.secret.master-key", "M4st3r#K3y_Prod_AiPr0v1der_9xQ7wL2nR8vT5");
    }

    @Test
    void productionRequiresTlsSecureCookieAndAuthenticatedRedis() {
        assertDoesNotThrow(() -> ProductionSecurityGuard.validate(safe()));
        for (String property : new String[] { "server.servlet.session.cookie.secure", "campus.redis.enabled" }) {
            assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(safe().withProperty(property, "false")));
        }
        for (String property : new String[] { "campus.redis.security-password", "campus.redis.cache-password", "campus.redis.namespace" }) {
            assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(safe().withProperty(property, "")));
        }
    }

    @Test
    void conflictingOrAmbiguousDatabasePropertiesCannotWeakenTls() {
        for (String suffix : new String[] {
            "useSSL=false",
            "sslMode=REQUIRED",
            "sslMode=VERIFY_CA",
            "sslMode=VERIFY_IDENTITY&sslmode=DISABLED",
            "sslMode=VERIFY_IDENTITY&allowPublicKeyRetrieval=true",
            "sslMode=VERIFY_IDENTITY&useSSL=false",
        }) {
            assertThrows(IllegalStateException.class, () ->
                ProductionSecurityGuard.validate(safe().withProperty("spring.datasource.url", "jdbc:mysql://mysql/campus?" + suffix))
            );
        }
    }

    @Test
    void productionRequiresStrongNonPlaceholderAiSecretMasterKeyWithoutLeakingIt() {
        for (String badMasterKey : new String[] {
            "",
            "   ",
            "short-master-key-under-32-chars",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "changeme-master-key-0123456789abcdef",
            "dev-key-master-secret-0123456789abcdef",
        }) {
            IllegalStateException ex = assertThrows(
                IllegalStateException.class,
                () -> ProductionSecurityGuard.validate(safe().withProperty("campus.ai.secret.master-key", badMasterKey)),
                "弱或占位符 AI_SECRET_MASTER_KEY 必须被拒绝"
            );
            String trimmed = badMasterKey.trim();
            if (trimmed.length() >= 4) {
                assertFalse(ex.getMessage().contains(trimmed), "异常消息绝不能回显 AI_SECRET_MASTER_KEY 明文");
            }
        }
    }
}
