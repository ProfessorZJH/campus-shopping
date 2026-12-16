package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** 内部探活指令值对象；覆写 toString 防止明文 apiKey 与自定义头值意外落入任何日志或异常栈。 */
public record AiProviderProbeCommandVO(
    AiCapability capability,
    AiProtocol protocol,
    String baseUrl,
    String egressProxyUrl,
    String apiKey,
    String model,
    Integer dimensions,
    Map<String, String> extraHeaders,
    AiProviderEndpointPathsVO endpointPaths,
    AiProviderCompatOptionsVO compatOptions,
    int timeoutMs
) {
    public AiProviderProbeCommandVO {
        extraHeaders = extraHeaders == null || extraHeaders.isEmpty() ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(extraHeaders));
        endpointPaths = endpointPaths == null ? AiProviderEndpointPathsVO.empty() : endpointPaths;
        compatOptions = compatOptions == null ? AiProviderCompatOptionsVO.defaults() : compatOptions;
    }

    @Override
    public String toString() {
        return (
            "AiProviderProbeCommandVO[capability=" +
            capability +
            ", protocol=" +
            protocol +
            ", baseUrl=" +
            baseUrl +
            ", model=" +
            model +
            ", dimensions=" +
            dimensions +
            ", timeoutMs=" +
            timeoutMs +
            ", apiKey=***]"
        );
    }
}
