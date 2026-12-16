package cn.bugstack.ai.infrastructure.adapter.port;

import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiOutboundUrlValidatorPort;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

/**
 * 外部 AI 供应商 Base URL 与代理 URL 的 SSRF 与协议安全守卫。
 * 强制拒绝内嵌凭据、查询参数、片段、路径穿越、云元数据/内网保留网段及非受信任明文 HTTP。
 */
@Component
public class AiOutboundUrlGuard implements IAiOutboundUrlValidatorPort {

    private static final int MAX_URL_LENGTH = 512;
    private static final Pattern PATH_TRAVERSAL = Pattern.compile("(?i)(?:\\.\\.|%2e%2e|%2f\\.\\.|\\.\\.%2f)");
    private static final Pattern PURE_DECIMAL_HOST = Pattern.compile("^\\d+$");
    private static final Pattern HEX_OR_OCTAL_IPV4 = Pattern.compile("^(?:0x[0-9a-f]+|0[0-7]+)(?:\\.(?:0x[0-9a-f]+|0[0-7]+|\\d+))*$", Pattern.CASE_INSENSITIVE);
    private static final Set<String> METADATA_HOSTNAMES = Set.of("metadata", "metadata.google.internal", "metadata.goog", "instance-data", "169.254.169.254");

    private final Set<String> trustedHttpHosts;

    @Autowired
    public AiOutboundUrlGuard(@Value("${campus.ai.outbound.trusted-http-hosts:}") String trustedHttpHostsRaw) {
        this.trustedHttpHosts = parseHostSet(trustedHttpHostsRaw);
    }

    public AiOutboundUrlGuard(Set<String> trustedHttpHosts) {
        this.trustedHttpHosts = trustedHttpHosts == null ? Set.of() : Set.copyOf(trustedHttpHosts);
    }

    @Override
    public void validateBaseUrl(String baseUrl) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "供应商 Base URL 不能为空");
        }
        validateUrl(baseUrl, "Base URL");
    }

    @Override
    public void validateOptionalProxyUrl(String proxyUrl) {
        if (proxyUrl == null || proxyUrl.isBlank()) {
            return;
        }
        validateUrl(proxyUrl, "代理地址");
    }

    private void validateUrl(String raw, String fieldLabel) {
        String trimmed = raw.trim();
        if (trimmed.length() > MAX_URL_LENGTH) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 长度超出限制");
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char ch = trimmed.charAt(i);
            if (Character.isISOControl(ch) || Character.isWhitespace(ch) || ch == '\\' || ch == '*') {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 包含非法字符");
            }
        }
        if (PATH_TRAVERSAL.matcher(trimmed).find()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止包含路径穿越片段");
        }
        URI uri;
        try {
            uri = URI.create(trimmed);
        } catch (IllegalArgumentException e) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 格式无效");
        }
        String scheme = uri.getScheme();
        if (scheme == null || (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme))) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 仅允许 https 或受信任回环 http 协议");
        }
        if (uri.getRawUserInfo() != null || uri.getUserInfo() != null) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止内嵌账号密码凭据");
        }
        if (uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止包含查询参数或片段标识");
        }
        int port = uri.getPort();
        if (port != -1 && (port < 1 || port > 65535)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 端口范围无效");
        }
        String rawHost = uri.getHost();
        if (rawHost == null || rawHost.isBlank()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 必须指定合法主机名");
        }
        String host = stripIpv6Brackets(rawHost).toLowerCase(Locale.ROOT);
        if (host.endsWith(".")) {
            host = host.substring(0, host.length() - 1);
        }
        if (
            host.isEmpty() ||
            host.contains("%") ||
            METADATA_HOSTNAMES.contains(host) ||
            host.endsWith(".internal") ||
            host.endsWith(".local") ||
            host.endsWith(".localhost")
        ) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止指向云元数据或内部保留域名");
        }
        if (PURE_DECIMAL_HOST.matcher(host).matches() || HEX_OR_OCTAL_IPV4.matcher(host).matches()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止使用模糊数字/八进制/十六进制 IP 写法");
        }

        boolean loopback = isLoopbackHost(host);
        boolean trustedHttp = trustedHttpHosts.contains(host);
        if ("http".equalsIgnoreCase(scheme) && !loopback && !trustedHttp) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 非回环/非白名单地址必须使用 HTTPS");
        }

        if (isIpLiteral(host)) {
            InetAddress parsed = parseIpLiteral(host);
            if (parsed == null) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " IP 地址无效");
            }
            if (!loopback && isForbiddenAddress(parsed)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), fieldLabel + " 禁止指向内网、保留或云元数据地址");
            }
        }
    }

    private static boolean isLoopbackHost(String host) {
        if ("localhost".equals(host) || "::1".equals(host) || "0:0:0:0:0:0:0:1".equals(host)) {
            return true;
        }
        String[] octets = host.split("\\.", -1);
        if (octets.length != 4 || !"127".equals(octets[0])) {
            return false;
        }
        for (int i = 1; i < 4; i++) {
            if (!octets[i].matches("\\d{1,3}") || Integer.parseInt(octets[i]) > 255) {
                return false;
            }
        }
        return true;
    }

    private static boolean isIpLiteral(String host) {
        if (host.contains(":")) {
            return true;
        }
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4) {
            return false;
        }
        for (String part : parts) {
            if (!part.matches("\\d{1,3}")) {
                return false;
            }
        }
        return true;
    }

    private static InetAddress parseIpLiteral(String host) {
        try {
            return InetAddress.getByName(host);
        } catch (UnknownHostException e) {
            return null;
        }
    }

    private static boolean isForbiddenAddress(InetAddress address) {
        if (address.isAnyLocalAddress() || address.isLinkLocalAddress() || address.isSiteLocalAddress() || address.isMulticastAddress()) {
            return true;
        }
        byte[] raw = address.getAddress();
        if (address instanceof Inet4Address && raw.length == 4) {
            return isForbiddenIpv4(raw[0] & 0xFF, raw[1] & 0xFF, raw[2] & 0xFF, raw[3] & 0xFF);
        }
        if (address instanceof Inet6Address && raw.length == 16) {
            int first = raw[0] & 0xFF;
            int second = raw[1] & 0xFF;
            // fc00::/7 (Unique Local Address) 与 fe80::/10 (Link-Local) 与 0::/96 / ::ffff:0:0/96 映射地址
            if ((first & 0xFE) == 0xFC) {
                return true;
            }
            if (first == 0xFE && (second & 0xC0) == 0x80) {
                return true;
            }
            // AWS/GCP IPv6 metadata fd00:ec2::254 已包含在 fc00::/7；检查 IPv4-mapped IPv6
            boolean ipv4Mapped = true;
            for (int i = 0; i < 10; i++) {
                if (raw[i] != 0) {
                    ipv4Mapped = false;
                    break;
                }
            }
            if (ipv4Mapped && (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF) {
                return isForbiddenIpv4(raw[12] & 0xFF, raw[13] & 0xFF, raw[14] & 0xFF, raw[15] & 0xFF);
            }
        }
        return false;
    }

    private static boolean isForbiddenIpv4(int a, int b, int c, int d) {
        if (a == 0 || a == 10 || a == 127) {
            return true;
        }
        if (a == 169 && b == 254) {
            return true;
        }
        if (a == 172 && b >= 16 && b <= 31) {
            return true;
        }
        if (a == 192 && b == 168) {
            return true;
        }
        if (a == 100 && b >= 64 && b <= 127) {
            return true;
        }
        if (a == 192 && b == 0 && c == 0) {
            return true;
        }
        if (a == 198 && (b == 18 || b == 19)) {
            return true;
        }
        return a >= 224;
    }

    private static String stripIpv6Brackets(String host) {
        return host.startsWith("[") && host.endsWith("]") && host.length() > 2 ? host.substring(1, host.length() - 1) : host;
    }

    private static Set<String> parseHostSet(String raw) {
        if (raw == null || raw.isBlank()) {
            return Set.of();
        }
        Set<String> set = new LinkedHashSet<>();
        Arrays.stream(raw.split(","))
            .map(String::trim)
            .map(s -> s.toLowerCase(Locale.ROOT))
            .filter(s -> !s.isEmpty())
            .forEach(set::add);
        return Set.copyOf(set);
    }
}
