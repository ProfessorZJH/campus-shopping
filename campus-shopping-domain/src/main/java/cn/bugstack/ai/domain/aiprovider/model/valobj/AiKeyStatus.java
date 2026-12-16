package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Locale;

/** 单条 API Key 池条目生命周期状态枚举。 */
public enum AiKeyStatus {
    ACTIVE,
    DISABLED,
    EXHAUSTED;

    public static AiKeyStatus fromCodeOrDefault(String raw, AiKeyStatus fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiKeyStatus value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的密钥状态");
    }
}
