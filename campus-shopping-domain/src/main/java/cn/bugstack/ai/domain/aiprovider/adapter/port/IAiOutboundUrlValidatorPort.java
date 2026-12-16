package cn.bugstack.ai.domain.aiprovider.adapter.port;

/** 外部 AI 供应商地址与代理 SSRF 防护端口（由基础设施层执行完整 URI 解析与内网/元数据 IP 拦截）。 */
public interface IAiOutboundUrlValidatorPort {
    void validateBaseUrl(String baseUrl);

    void validateOptionalProxyUrl(String proxyUrl);
}
