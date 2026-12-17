package cn.bugstack.ai.infrastructure.redis;

import org.redisson.api.RedissonClient;

/**
 * 单 Redis 7.4 客户端门面（ADR-026）：
 * 持有唯一 {@link RedissonClient} 实例；{@link #security()} 与 {@link #cache()} 为兼容委托方法，
 * {@link #close()} 仅关闭底层客户端一次，杜绝重复 shutdown。
 */
public record RedisClients(RedissonClient client, String namespace) implements AutoCloseable {
    /** 过渡兼容构造器：统一收敛至非空单实例客户端。 */
    @Deprecated
    public RedisClients(RedissonClient security, RedissonClient cache, String namespace) {
        this(security != null ? security : cache, namespace);
    }

    @Deprecated
    public RedissonClient security() {
        return client;
    }

    @Deprecated
    public RedissonClient cache() {
        return client;
    }

    @Override
    public void close() {
        if (client != null) {
            client.shutdown();
        }
    }
}
