package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** 能力槽位实时路由演练指令值对象；覆写 toString 防止提示词、文档与图片载荷落入日志。 */
public record AiPlaygroundRequestVO(
    AiCapability capability,
    String prompt,
    String secondText,
    List<String> documents,
    String imageBase64,
    boolean simulatePrimaryFailure,
    int maxTokens,
    int timeoutMs
) {
    public AiPlaygroundRequestVO {
        prompt = prompt == null ? "" : prompt;
        secondText = secondText == null ? "" : secondText;
        documents = documents == null ? List.of() : List.copyOf(documents);
        imageBase64 = imageBase64 == null ? "" : imageBase64;
    }

    @Override
    public String toString() {
        return (
            "AiPlaygroundRequestVO[capability=" +
            capability +
            ", simulatePrimaryFailure=" +
            simulatePrimaryFailure +
            ", maxTokens=" +
            maxTokens +
            ", timeoutMs=" +
            timeoutMs +
            ", documentCount=" +
            documents.size() +
            "]"
        );
    }
}
