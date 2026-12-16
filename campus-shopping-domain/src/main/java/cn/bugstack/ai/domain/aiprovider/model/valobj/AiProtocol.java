package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Locale;

/** AI 供应商上游接口协议枚举（Phase 1 统一为 OpenAI 兼容协议）。 */
public enum AiProtocol {
    OPENAI_COMPAT;

    public static AiProtocol fromCodeOrDefault(String raw, AiProtocol fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback;
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiProtocol value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的供应商协议类型");
    }
}
