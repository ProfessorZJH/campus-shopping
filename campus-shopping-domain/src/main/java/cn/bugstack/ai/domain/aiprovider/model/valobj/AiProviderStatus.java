package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Locale;

/** AI 供应商启停状态枚举。 */
public enum AiProviderStatus {
    ENABLED,
    DISABLED;

    public static AiProviderStatus fromCodeOrDefault(String raw, AiProviderStatus fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiProviderStatus value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的供应商状态");
    }
}
