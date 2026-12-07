package cn.bugstack.ai.infrastructure.redis;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BiConsumer;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.redisson.api.RTopic;
import org.redisson.client.codec.StringCodec;

/**
 * 实时事件 Pub/Sub 代理与本地扇出协作者（redis-cache）：
 * 在事务提交后发布脱敏不可变快照（兼容 null 字段值、剔除敏感凭据键），
 * Redis RTopic 广播异常时立即本地扇出并提交有界异步补偿；单订阅方异常严格隔离，绝不影响其他健康订阅方。
 */
@Slf4j
final class RedisRealtimeBrokerSupport {

    private static final int MAX_SANITIZE_DEPTH = 4;

    private final Supplier<RedisClients> redisSupplier;
    private final ObjectMapper mapper;
    private final RedisAsyncRetrySupport retrySupport;
    private final AtomicLong degradedRedisFallbacks;

    private final CopyOnWriteArrayList<ListenerRegistration> localListeners = new CopyOnWriteArrayList<>();
    private final AtomicBoolean shuttingDown = new AtomicBoolean(false);
    private final Object topicLock = new Object();
    private final AtomicInteger topicListenerId = new AtomicInteger(-1);
    private volatile RTopic subscribedTopic;

    private final AtomicLong droppedPayloads = new AtomicLong();
    private final AtomicLong sanitizedPayloads = new AtomicLong();
    private final AtomicLong listenerFailures = new AtomicLong();

    RedisRealtimeBrokerSupport(
        Supplier<RedisClients> redisSupplier,
        ObjectMapper mapper,
        RedisAsyncRetrySupport retrySupport,
        AtomicLong degradedRedisFallbacks
    ) {
        this.redisSupplier = redisSupplier;
        this.mapper = mapper;
        this.retrySupport = retrySupport;
        this.degradedRedisFallbacks = degradedRedisFallbacks;
    }

    int activeSubscriberCount() {
        return localListeners.size();
    }

    long droppedPayloads() {
        return droppedPayloads.get();
    }

    long sanitizedPayloads() {
        return sanitizedPayloads.get();
    }

    long listenerFailures() {
        return listenerFailures.get();
    }

    void publishAfterCommit(String channelKey, Map<String, Object> payload) {
        if (channelKey == null || channelKey.isBlank() || payload == null || shuttingDown.get()) {
            droppedPayloads.incrementAndGet();
            return;
        }
        SanitizeOutcome outcome = sanitizeMap(payload, 0);
        if (outcome.sanitized()) {
            sanitizedPayloads.incrementAndGet();
        }
        Map<String, Object> safePayload = outcome.payload();
        retrySupport.afterCommit(() -> publishNow(channelKey, safePayload));
    }

    AutoCloseable subscribe(BiConsumer<String, Map<String, Object>> listener) {
        Objects.requireNonNull(listener);
        if (shuttingDown.get()) {
            return () -> {};
        }
        ListenerRegistration registration = new ListenerRegistration(listener);
        localListeners.add(registration);
        if (shuttingDown.get()) {
            localListeners.remove(registration);
            return () -> {};
        }
        ensureTopicSubscribed();
        AtomicBoolean closed = new AtomicBoolean(false);
        return () -> {
            if (closed.compareAndSet(false, true)) {
                localListeners.remove(registration);
            }
        };
    }

    void shutdown() {
        shuttingDown.set(true);
        int id;
        RTopic topic;
        synchronized (topicLock) {
            id = topicListenerId.getAndSet(-1);
            topic = subscribedTopic;
            subscribedTopic = null;
        }
        if (id >= 0 && topic != null) {
            try {
                topic.removeListener(id);
            } catch (RuntimeException ignored) {
                // 停机阶段忽略 Redis 连接已关闭导致的监听器移除异常。
            }
        }
        localListeners.clear();
    }

    private void publishNow(String channelKey, Map<String, Object> payload) {
        if (shuttingDown.get()) {
            droppedPayloads.incrementAndGet();
            return;
        }
        RedisClients redis = redisSupplier.get();
        if (redis != null) {
            try {
                long receivers = publishToRedis(redis, channelKey, payload);
                if (!localListeners.isEmpty() && topicListenerId.get() < 0) {
                    // 此前订阅阶段 Redis 暂不可用导致未挂接 RTopic；既然发布已恢复，先本地保底投递再自愈订阅。
                    dispatchLocal(channelKey, payload);
                    ensureTopicSubscribed();
                    return;
                }
                if (receivers > 0 || topicListenerId.get() >= 0) return;
            } catch (Exception error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_realtime_publish_degraded error={}", error.getClass().getSimpleName());
                dispatchLocal(channelKey, payload);
                retrySupport.enqueue("realtime_publish", () -> retryPublish(channelKey, payload));
                return;
            }
        }
        dispatchLocal(channelKey, payload);
    }

    private long publishToRedis(RedisClients redis, String channelKey, Map<String, Object> payload) throws Exception {
        Map<String, Object> envelope = new LinkedHashMap<>();
        envelope.put("channelKey", channelKey);
        envelope.put("payload", payload);
        RTopic topic = redis.cache().getTopic(redis.namespace() + ":topic:rt", StringCodec.INSTANCE);
        return topic.publish(mapper.writeValueAsString(envelope));
    }

    private boolean retryPublish(String channelKey, Map<String, Object> payload) {
        if (shuttingDown.get()) return false;
        RedisClients redis = redisSupplier.get();
        if (redis == null) return false;
        try {
            publishToRedis(redis, channelKey, payload);
            return true;
        } catch (Exception error) {
            return false;
        }
    }

    private void ensureTopicSubscribed() {
        if (shuttingDown.get() || topicListenerId.get() >= 0) return;
        RedisClients redis = redisSupplier.get();
        if (redis == null) return;
        synchronized (topicLock) {
            if (shuttingDown.get() || topicListenerId.get() >= 0) return;
            try {
                RTopic topic = redis.cache().getTopic(redis.namespace() + ":topic:rt", StringCodec.INSTANCE);
                int id = topic.addListener(String.class, this::onTopicMessage);
                subscribedTopic = topic;
                topicListenerId.set(id);
            } catch (RuntimeException error) {
                degradedRedisFallbacks.incrementAndGet();
                log.warn("redis_topic_subscribe_degraded error={}", error.getClass().getSimpleName());
            }
        }
    }

    private void onTopicMessage(CharSequence channel, String msg) {
        if (shuttingDown.get()) return;
        if (msg == null || msg.isBlank()) {
            droppedPayloads.incrementAndGet();
            return;
        }
        try {
            Map<String, Object> envelope = mapper.readValue(msg, new TypeReference<>() {});
            if (envelope == null) {
                droppedPayloads.incrementAndGet();
                return;
            }
            Object key = envelope.get("channelKey");
            Object payloadObj = envelope.get("payload");
            if (!(key instanceof String channelKey) || channelKey.isBlank() || !(payloadObj instanceof Map<?, ?> rawMap)) {
                droppedPayloads.incrementAndGet();
                return;
            }
            SanitizeOutcome outcome = sanitizeMap(rawMap, 0);
            if (outcome.sanitized()) {
                sanitizedPayloads.incrementAndGet();
            }
            dispatchLocal(channelKey, outcome.payload());
        } catch (Exception error) {
            droppedPayloads.incrementAndGet();
            log.debug("redis_realtime_message_dropped error={}", error.getClass().getSimpleName());
        }
    }

    private void dispatchLocal(String channelKey, Map<String, Object> payload) {
        for (ListenerRegistration registration : localListeners) {
            try {
                registration.listener.accept(channelKey, payload);
            } catch (RuntimeException error) {
                listenerFailures.incrementAndGet();
                log.debug("redis_realtime_listener_failed error={}", error.getClass().getSimpleName());
            }
        }
    }

    /** 构造允许 null 字段值的不可变快照并递归剔除敏感凭据键，防止 Map.copyOf 空指针及凭据进入广播通道。 */
    private static SanitizeOutcome sanitizeMap(Map<?, ?> source, int depth) {
        if (source == null || source.isEmpty()) {
            return new SanitizeOutcome(Map.of(), false);
        }
        if (depth > MAX_SANITIZE_DEPTH) {
            return new SanitizeOutcome(Map.of(), true);
        }
        boolean[] modified = { false };
        Map<String, Object> copy = new LinkedHashMap<>(source.size());
        source.forEach((rawKey, rawValue) -> {
            if (rawKey == null) {
                modified[0] = true;
                return;
            }
            String key = rawKey.toString();
            if (isSensitiveKey(key)) {
                modified[0] = true;
                return;
            }
            copy.put(key, sanitizeValue(rawValue, depth + 1, modified));
        });
        return new SanitizeOutcome(Collections.unmodifiableMap(copy), modified[0]);
    }

    private static Object sanitizeValue(Object value, int depth, boolean[] modified) {
        if (value == null) return null;
        if (value instanceof Map<?, ?> nested) {
            SanitizeOutcome nestedOutcome = sanitizeMap(nested, depth);
            if (nestedOutcome.sanitized()) {
                modified[0] = true;
            }
            return nestedOutcome.payload();
        }
        if (value instanceof Collection<?> collection) {
            if (depth > MAX_SANITIZE_DEPTH) {
                modified[0] = true;
                return List.of();
            }
            List<Object> copied = new ArrayList<>(collection.size());
            for (Object item : collection) {
                copied.add(sanitizeValue(item, depth + 1, modified));
            }
            return Collections.unmodifiableList(copied);
        }
        if (value instanceof Object[] array) {
            if (depth > MAX_SANITIZE_DEPTH) {
                modified[0] = true;
                return List.of();
            }
            List<Object> copied = new ArrayList<>(array.length);
            for (Object item : array) {
                copied.add(sanitizeValue(item, depth + 1, modified));
            }
            return Collections.unmodifiableList(copied);
        }
        return value;
    }

    private static boolean isSensitiveKey(String key) {
        String lower = key.toLowerCase(Locale.ROOT);
        return (
            lower.contains("secret") ||
            lower.contains("password") ||
            lower.contains("token") ||
            lower.contains("credential") ||
            lower.contains("authorization") ||
            lower.contains("cookie") ||
            lower.equals("pincode") ||
            lower.equals("pin_code")
        );
    }

    private record SanitizeOutcome(Map<String, Object> payload, boolean sanitized) {}

    private static final class ListenerRegistration {

        private final BiConsumer<String, Map<String, Object>> listener;

        private ListenerRegistration(BiConsumer<String, Map<String, Object>> listener) {
            this.listener = listener;
        }
    }
}
