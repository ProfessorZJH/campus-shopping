package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Locale;

/** 供应商模型目录条目来源枚举（自动发现或管理员手动添加）。 */
public enum AiModelSource {
    DISCOVERED,
    MANUAL;

    public static AiModelSource fromCodeOrDefault(String raw, AiModelSource fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback == null ? DISCOVERED : fallback;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiModelSource value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的模型目录来源类型");
    }
}
