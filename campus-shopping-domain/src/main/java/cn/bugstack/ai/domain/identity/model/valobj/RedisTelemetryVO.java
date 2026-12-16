package cn.bugstack.ai.domain.identity.model.valobj;

import java.util.List;

/** 单 Redis 7.4 运行态遥测快照（ADR-026，保留 securityConnected/cacheConnected 兼容字段；仅平台管理员可见，不含任何凭据或用户隐私）。 */
public record RedisTelemetryVO(
    boolean redisEnabled,
    boolean securityConnected,
    boolean cacheConnected,
    String namespace,
    long crawlerBlockedCount,
    long rateLimitedCount,
    long orderBrushBlockedCount,
    long pinLockoutCount,
    long displayCacheFailures,
    List<String> topHotKeywords,
    List<String> topSellingProductIds,
    int activeRealtimeSubscribers,
    long delayedExpiryQueueSize
) {}
