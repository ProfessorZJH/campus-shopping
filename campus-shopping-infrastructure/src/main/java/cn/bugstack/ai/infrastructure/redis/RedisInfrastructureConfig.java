package cn.bugstack.ai.infrastructure.redis;

import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Set;
import lombok.extern.slf4j.Slf4j;
import org.redisson.Redisson;
import org.redisson.api.RedissonClient;
import org.redisson.config.Config;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 显式单 Redis 连接配置（ADR-026），不借助 Starter 自动创建额外的连接工厂。 */
@Slf4j
@Configuration
@ConditionalOnProperty(name = "campus.redis.enabled", havingValue = "true", matchIfMissing = true)
public class RedisInfrastructureConfig {

    private static final String DEFAULT_LOCAL_REDIS_ADDRESS = "redis://127.0.0.1:6379";

    @Bean(destroyMethod = "close")
    public RedisClients redisClients(
        @Value("${campus.redis.address:}") String address,
        @Value("${campus.redis.username:}") String username,
        @Value("${campus.redis.password:}") String password,
        @Value("${campus.redis.security-address:}") String legacySecurityAddress,
        @Value("${campus.redis.security-username:}") String legacySecurityUsername,
        @Value("${campus.redis.security-password:}") String legacySecurityPassword,
        @Value("${campus.redis.namespace:cs:dev}") String namespace
    ) {
        if (namespace == null || !namespace.matches("[a-zA-Z0-9:_-]{3,80}")) {
            throw new IllegalArgumentException("Redis namespace 无效");
        }
        String resolvedAddress = resolveAddress(address, legacySecurityAddress);
        String resolvedUsername = firstNonBlank(username, legacySecurityUsername);
        String resolvedPassword = firstNonBlank(password, legacySecurityPassword);
        return new RedisClients(client(resolvedAddress, resolvedUsername, resolvedPassword), namespace);
    }

    static String resolveAddress(String address, String legacySecurityAddress) {
        if (address != null && !address.isBlank()) {
            return address.trim();
        }
        if (legacySecurityAddress != null && !legacySecurityAddress.isBlank()) {
            log.warn("redis_legacy_security_address_fallback message=请尽快迁移至单一 REDIS_ADDRESS / campus.redis.address 配置");
            return legacySecurityAddress.trim();
        }
        return DEFAULT_LOCAL_REDIS_ADDRESS;
    }

    private static String firstNonBlank(String primary, String legacyFallback) {
        if (primary != null && !primary.isBlank()) {
            return primary;
        }
        if (legacyFallback != null && !legacyFallback.isBlank()) {
            return legacyFallback;
        }
        return "";
    }

    public static RedissonClient client(String address, String username, String password) {
        if (address == null || address.isBlank()) {
            throw new IllegalArgumentException("Redis 地址不可为空");
        }
        URI uri = URI.create(address.trim());
        if (!Set.of("redis", "rediss").contains(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null) {
            throw new IllegalArgumentException("Redis 地址须使用 redis/rediss，凭据单独配置");
        }
        if ("redis".equals(uri.getScheme()) && !privateHost(uri.getHost())) {
            throw new IllegalArgumentException("公网 Redis 必须使用 TLS");
        }
        Config config = new Config();
        config.setLazyInitialization(true);
        config.setThreads(2).setNettyThreads(2);
        var server = config
            .useSingleServer()
            .setAddress(address.trim())
            .setDatabase(0)
            .setConnectTimeout(800)
            .setTimeout(800)
            .setRetryAttempts(0)
            .setConnectionMinimumIdleSize(1)
            .setConnectionPoolSize(8)
            .setSubscriptionConnectionMinimumIdleSize(1)
            .setSubscriptionConnectionPoolSize(2);
        String safeUsername = username == null ? "" : username;
        String safePassword = password == null ? "" : password;
        if (!safeUsername.isBlank()) server.setUsername(safeUsername);
        if (!safePassword.isBlank()) server.setPassword(safePassword);
        return Redisson.create(config);
    }

    private static boolean privateHost(String host) {
        if (Set.of("localhost", "redis", "redis-security", "redis-cache").contains(host) || host.endsWith(".internal") || host.endsWith(".svc.cluster.local")) {
            return true;
        }
        try {
            InetAddress address = InetAddress.getByName(host);
            return address.isLoopbackAddress() || address.isSiteLocalAddress();
        } catch (UnknownHostException ignored) {
            return false;
        }
    }
}
