package cn.bugstack.ai.domain.aiprovider.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.List;
import java.util.Locale;

/** 五类逻辑 AI 能力槽位枚举，相互独立路由避免单能力故障拖垮整站。 */
public enum AiCapability {
    CHAT_MAIN,
    CHAT_FAST,
    EMBEDDING,
    VISION,
    RERANKER;

    private static final List<AiCapability> ORDERED = List.of(CHAT_MAIN, CHAT_FAST, EMBEDDING, VISION, RERANKER);

    public static List<AiCapability> ordered() {
        return ORDERED;
    }

    public static AiCapability fromCode(String raw) {
        if (raw == null || raw.isBlank()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "能力槽位不能为空");
        }
        String normalized = raw.trim().toUpperCase(Locale.ROOT);
        for (AiCapability value : values()) {
            if (value.name().equals(normalized)) {
                return value;
            }
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的 AI 能力槽位");
    }
}
