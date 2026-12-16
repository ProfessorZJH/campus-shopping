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
            .withProperty("campus.redis.password", "test-only-single-redis-secret")
            .withProperty("campus.redis.namespace", "cs:production");
    }

    @Test
    void productionRequiresTlsSecureCookieSingleAuthenticatedRedisAndIsolatedNamespace() {
        assertDoesNotThrow(() -> ProductionSecurityGuard.validate(safe()));
        for (String property : new String[] { "server.servlet.session.cookie.secure", "campus.redis.enabled" }) {
            assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(safe().withProperty(property, "false")));
        }
        for (String property : new String[] { "campus.redis.password", "campus.redis.namespace" }) {
            assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(safe().withProperty(property, "")));
        }
        assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(safe().withProperty("campus.redis.namespace", "cs:dev")));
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
}
