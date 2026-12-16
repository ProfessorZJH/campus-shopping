package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.LinkedHashMap;
import java.util.Map;

/** AI 供应商相对端点路径覆写值对象（空字符串表示遵循标准 OpenAI 兼容默认路径）。 */
public record AiProviderEndpointPathsVO(String chatPath, String embeddingPath, String rerankPath, String modelsPath) {
    private static final AiProviderEndpointPathsVO EMPTY = new AiProviderEndpointPathsVO("", "", "", "");

    public AiProviderEndpointPathsVO {
        chatPath = chatPath == null ? "" : chatPath;
        embeddingPath = embeddingPath == null ? "" : embeddingPath;
        rerankPath = rerankPath == null ? "" : rerankPath;
        modelsPath = modelsPath == null ? "" : modelsPath;
    }

    public static AiProviderEndpointPathsVO empty() {
        return EMPTY;
    }

    public Map<String, String> toNonEmptyMap() {
        Map<String, String> out = new LinkedHashMap<>();
        if (!chatPath.isEmpty()) {
            out.put("chatPath", chatPath);
        }
        if (!embeddingPath.isEmpty()) {
            out.put("embeddingPath", embeddingPath);
        }
        if (!rerankPath.isEmpty()) {
            out.put("rerankPath", rerankPath);
        }
        if (!modelsPath.isEmpty()) {
            out.put("modelsPath", modelsPath);
        }
        return out;
    }

    public Map<String, String> toFullMap() {
        Map<String, String> out = new LinkedHashMap<>();
        out.put("chatPath", chatPath);
        out.put("embeddingPath", embeddingPath);
        out.put("rerankPath", rerankPath);
        out.put("modelsPath", modelsPath);
        return out;
    }
}
