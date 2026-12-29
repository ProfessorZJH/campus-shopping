package cn.bugstack.ai.infrastructure.redis;

import org.redisson.api.RedissonClient;

/**
 * 单 Redis 7.4 客户端门面（ADR-026）：
 * 持有唯一 {@link RedissonClient} 实例；{@link #close()} 仅关闭底层客户端一次，杜绝重复 shutdown。
 */
public record RedisClients(RedissonClient client, String namespace) implements AutoCloseable {
    @Override
    public void close() {
        if (client != null) {
            client.shutdown();
        }
    }
}
