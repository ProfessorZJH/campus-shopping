package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Locale;

/** 能力槽位选路与故障转移策略枚举。 */
public enum AiRoutingStrategy {
    PRIORITY_FAILOVER,
    WEIGHTED_ROUND_ROBIN,
    LOWEST_LATENCY,
    DRAIN_QUOTA;

    public static AiRoutingStrategy fromCodeOrDefault(String raw, AiRoutingStrategy fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiRoutingStrategy value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的路由策略");
    }
}
