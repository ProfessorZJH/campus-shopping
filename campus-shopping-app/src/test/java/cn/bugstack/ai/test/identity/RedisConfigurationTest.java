package cn.bugstack.ai.test.identity;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.infrastructure.redis.RedisInfrastructureConfig;
import org.junit.jupiter.api.Test;
import org.redisson.api.RedissonClient;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

/** ADR-026 单 Redis 配置契约、公网明文拒绝、旧配置只读回退与单次 close 校验。 */
class RedisConfigurationTest {

    @Test
    void singleRedisContextCreatesUnifiedClientAndSupportsTransitionalFallback() {
        ApplicationContextRunner runner = new ApplicationContextRunner().withUserConfiguration(RedisInfrastructureConfig.class);

        runner.withPropertyValues("campus.redis.address=redis://127.0.0.1:6379", "campus.redis.namespace=cs:test:w2").run(context -> {
            assertNull(context.getStartupFailure());
            RedisClients clients = context.getBean(RedisClients.class);
            assertNotNull(clients.client());
            assertSame(clients.client(), clients.security());
            assertSame(clients.client(), clients.cache());
            assertEquals("cs:test:w2", clients.namespace());
        });

        runner
            .withPropertyValues("campus.redis.address=", "campus.redis.security-address=redis://127.0.0.1:6379", "campus.redis.namespace=cs:legacy")
            .run(context -> {
                assertNull(context.getStartupFailure());
                assertEquals("cs:legacy", context.getBean(RedisClients.class).namespace());
            });

        runner
            .withPropertyValues("campus.redis.address=redis://127.0.0.1:6379", "campus.redis.namespace=bad namespace!")
            .run(context -> assertNotNull(context.getStartupFailure()));
    }

    @Test
    void rejectsPublicPlaintextAndEmbeddedCredentialsWhileAllowingLoopbackComposeAndTls() {
        assertThrows(IllegalArgumentException.class, () -> RedisInfrastructureConfig.client("redis://8.8.8.8:6379", "", ""));
        assertThrows(IllegalArgumentException.class, () -> RedisInfrastructureConfig.client("redis://user:secret@127.0.0.1:6379", "", ""));
        assertThrows(IllegalArgumentException.class, () -> RedisInfrastructureConfig.client("http://127.0.0.1:6379", "", ""));

        RedissonClient local = RedisInfrastructureConfig.client("redis://127.0.0.1:6379", "", "");
        local.shutdown();
        RedissonClient compose = RedisInfrastructureConfig.client("redis://redis:6379", "", "");
        compose.shutdown();
        RedissonClient tlsPublic = RedisInfrastructureConfig.client("rediss://8.8.8.8:6379", "", "secret");
        tlsPublic.shutdown();
    }

    @Test
    void redisClientsCloseShutsDownUnderlyingClientExactlyOnce() {
        RedissonClient mockClient = mock(RedissonClient.class);
        RedisClients clients = new RedisClients(mockClient, "cs:test");
        clients.close();
        verify(mockClient, times(1)).shutdown();
    }
}
