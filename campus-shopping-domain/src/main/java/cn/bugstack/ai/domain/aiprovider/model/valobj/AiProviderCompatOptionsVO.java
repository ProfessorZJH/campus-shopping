package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.LinkedHashMap;
import java.util.Map;

/** AI 供应商协议兼容选项值对象（精排适配器、Token 上限参数与 JSON/流式用量开关）。 */
public record AiProviderCompatOptionsVO(String rerankAdapter, String tokenParam, boolean supportsJsonMode, boolean supportsStreamUsage) {
    public static final String RERANK_OPENAI_COMPAT = "OPENAI_COMPAT";
    public static final String RERANK_DASHSCOPE = "DASHSCOPE";
    public static final String TOKEN_PARAM_AUTO = "AUTO";
    public static final String TOKEN_PARAM_MAX_COMPLETION_TOKENS = "MAX_COMPLETION_TOKENS";
    public static final String TOKEN_PARAM_MAX_TOKENS = "MAX_TOKENS";

    private static final AiProviderCompatOptionsVO DEFAULTS = new AiProviderCompatOptionsVO(RERANK_OPENAI_COMPAT, TOKEN_PARAM_AUTO, true, true);

    public AiProviderCompatOptionsVO {
        rerankAdapter = rerankAdapter == null || rerankAdapter.isBlank() ? RERANK_OPENAI_COMPAT : rerankAdapter;
        tokenParam = tokenParam == null || tokenParam.isBlank() ? TOKEN_PARAM_AUTO : tokenParam;
    }

    public static AiProviderCompatOptionsVO defaults() {
        return DEFAULTS;
    }

    public Map<String, Object> toMap() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("rerankAdapter", rerankAdapter);
        out.put("tokenParam", tokenParam);
        out.put("supportsJsonMode", supportsJsonMode);
        out.put("supportsStreamUsage", supportsStreamUsage);
        return out;
    }
}
