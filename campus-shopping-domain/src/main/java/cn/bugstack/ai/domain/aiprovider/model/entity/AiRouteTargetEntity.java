package cn.bugstack.ai.domain.aiprovider.model.entity;

import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import java.time.Instant;

/** 能力槽位下绑定的单个候选供应商及上游模型映射实体。 */
public record AiRouteTargetEntity(
    String targetId,
    AiCapability capability,
    String providerId,
    String upstreamModel,
    int priority,
    int weight,
    Integer dimensions,
    boolean enabled,
    Instant createdAt,
    Instant updatedAt
) {}
