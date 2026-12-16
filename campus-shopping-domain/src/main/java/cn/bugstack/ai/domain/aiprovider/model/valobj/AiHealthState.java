package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.Locale;

/** 数据面节点或 API Key 的实时运行健康态枚举。 */
public enum AiHealthState {
    HEALTHY,
    COOLDOWN,
    EXHAUSTED,
    CIRCUIT_OPEN,
    DISABLED,
    UNKNOWN;

    public static AiHealthState fromCodeSafe(String raw) {
        if (raw == null || raw.isBlank()) {
            return UNKNOWN;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiHealthState value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        return UNKNOWN;
    }
}
