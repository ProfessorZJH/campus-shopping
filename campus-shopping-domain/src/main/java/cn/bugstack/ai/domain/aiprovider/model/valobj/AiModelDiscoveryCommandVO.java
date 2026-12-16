package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** 内部上游模型列表发现指令值对象；覆写 toString 防止明文 apiKey 与自定义头值进入日志。 */
public record AiModelDiscoveryCommandVO(
    AiProtocol protocol,
    String baseUrl,
    String egressProxyUrl,
    String apiKey,
    Map<String, String> extraHeaders,
    AiProviderEndpointPathsVO endpointPaths,
    int timeoutMs
) {
    public AiModelDiscoveryCommandVO {
        protocol = protocol == null ? AiProtocol.OPENAI_COMPAT : protocol;
        egressProxyUrl = egressProxyUrl == null ? "" : egressProxyUrl;
        extraHeaders = extraHeaders == null || extraHeaders.isEmpty() ? Map.of() : Collections.unmodifiableMap(new LinkedHashMap<>(extraHeaders));
        endpointPaths = endpointPaths == null ? AiProviderEndpointPathsVO.empty() : endpointPaths;
    }

    @Override
    public String toString() {
        return (
            "AiModelDiscoveryCommandVO[protocol=" +
            protocol +
            ", baseUrl=" +
            baseUrl +
            ", headerCount=" +
            extraHeaders.size() +
            ", timeoutMs=" +
            timeoutMs +
            ", apiKey=***]"
        );
    }
}
