package cn.bugstack.ai.domain.aiprovider.service.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProtocol;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderPresetVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingStrategy;
import cn.bugstack.ai.domain.aiprovider.service.IAiProviderDomainService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;

/** AI 供应商与按能力槽位路由纯领域规则实现；URL 深层 URI/IP 解析留给基础设施端口。 */
@Service
public class AiProviderDomainServiceImpl implements IAiProviderDomainService {

    private static final int MAX_NAME_LEN = 80;
    private static final int MAX_PRESET_CODE_LEN = 32;
    private static final int MAX_REMARK_LEN = 255;
    private static final int MAX_LABEL_LEN = 64;
    private static final int MAX_MODEL_LEN = 128;
    private static final int MAX_URL_LEN = 512;
    private static final int MIN_API_KEY_LEN = 4;
    private static final int MAX_API_KEY_LEN = 512;

    private static final int DEFAULT_CONNECT_TIMEOUT_MS = 8000;
    private static final int MIN_CONNECT_TIMEOUT_MS = 500;
    private static final int MAX_CONNECT_TIMEOUT_MS = 60000;

    private static final int DEFAULT_READ_TIMEOUT_MS = 60000;
    private static final int MIN_READ_TIMEOUT_MS = 1000;
    private static final int MAX_READ_TIMEOUT_MS = 300000;

    private static final int DEFAULT_PROBE_TIMEOUT_MS = 10000;
    private static final int MIN_PROBE_TIMEOUT_MS = 1000;
    private static final int MAX_PROBE_TIMEOUT_MS = 30000;

    private static final int DEFAULT_WEIGHT = 100;
    private static final int MIN_WEIGHT = 1;
    private static final int MAX_WEIGHT = 1000;

    private static final int DEFAULT_PRIORITY = 10;
    private static final int MIN_PRIORITY = 1;
    private static final int MAX_PRIORITY = 1000;

    private static final int DEFAULT_MAX_ATTEMPTS = 3;
    private static final int MIN_MAX_ATTEMPTS = 1;
    private static final int MAX_MAX_ATTEMPTS = 10;

    private static final int DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 15000;
    private static final int MIN_FIRST_TOKEN_TIMEOUT_MS = 1000;
    private static final int MAX_FIRST_TOKEN_TIMEOUT_MS = 120000;

    private static final int DEFAULT_CB_FAILURE_THRESHOLD = 3;
    private static final int MIN_CB_FAILURE_THRESHOLD = 1;
    private static final int MAX_CB_FAILURE_THRESHOLD = 20;

    private static final int DEFAULT_CB_COOLDOWN_SECONDS = 20;
    private static final int MIN_CB_COOLDOWN_SECONDS = 5;
    private static final int MAX_CB_COOLDOWN_SECONDS = 3600;

    private static final int MIN_EMBEDDING_DIMENSIONS = 64;
    private static final int MAX_EMBEDDING_DIMENSIONS = 4096;

    private static final int MAX_EXTRA_HEADERS = 16;
    private static final int MAX_HEADER_NAME_LEN = 64;
    private static final int MAX_HEADER_VALUE_LEN = 256;
    private static final int MAX_ENDPOINT_PATH_LEN = 160;
    private static final int MAX_MODEL_CONTEXT_LENGTH = 10_000_000;

    private static final int DEFAULT_DISCOVER_TIMEOUT_MS = 12000;
    private static final int MIN_DISCOVER_TIMEOUT_MS = 1000;
    private static final int MAX_DISCOVER_TIMEOUT_MS = 30000;

    private static final int DEFAULT_PLAYGROUND_TIMEOUT_MS = 20000;
    private static final int MIN_PLAYGROUND_TIMEOUT_MS = 1000;
    private static final int MAX_PLAYGROUND_TIMEOUT_MS = 60000;

    private static final int DEFAULT_PLAYGROUND_MAX_TOKENS = 256;
    private static final int MIN_PLAYGROUND_MAX_TOKENS = 16;
    private static final int MAX_PLAYGROUND_MAX_TOKENS = 2048;

    private static final Pattern PRESET_CODE_PATTERN = Pattern.compile("^[a-z0-9_-]{1,32}$");
    private static final Pattern HEADER_NAME_PATTERN = Pattern.compile("^[A-Za-z0-9-]+$");
    private static final Pattern URL_SCHEME_PATTERN = Pattern.compile("^https?://[^\\s]+$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PATH_TRAVERSAL_PATTERN = Pattern.compile("(?i)(?:\\.\\.|%2e%2e)");

    private static final Set<String> FORBIDDEN_HEADER_NAMES = Set.of(
        "authorization",
        "host",
        "cookie",
        "set-cookie",
        "content-length",
        "transfer-encoding",
        "connection",
        "traceparent",
        "tracestate",
        "x-forwarded-for",
        "x-real-ip",
        "proxy-authorization"
    );

    private static final Set<String> ALLOWED_MODEL_CAPABILITY_TAGS = Set.of("CHAT_MAIN", "CHAT_FAST", "REASONING", "VISION", "EMBEDDING", "RERANKER");

    private static final List<AiProviderPresetVO> PRESETS = List.of(
        new AiProviderPresetVO(
            "deepseek",
            "DeepSeek",
            AiProtocol.OPENAI_COMPAT,
            "https://api.deepseek.com/v1",
            List.of("deepseek-chat", "deepseek-reasoner"),
            List.of(),
            List.of(),
            List.of(),
            "高性价比国产主力对话与推理模型（OpenAI 兼容）"
        ),
        new AiProviderPresetVO(
            "qwen",
            "通义千问 (DashScope)",
            AiProtocol.OPENAI_COMPAT,
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            List.of("qwen-plus", "qwen-turbo", "qwen-max"),
            List.of("text-embedding-v3"),
            List.of("qwen-vl-plus", "qwen-vl-max"),
            List.of(),
            "阿里云百炼 DashScope OpenAI 兼容端点，覆盖对话、向量与多模态识图"
        ),
        new AiProviderPresetVO(
            "siliconflow",
            "硅基流动 (SiliconFlow)",
            AiProtocol.OPENAI_COMPAT,
            "https://api.siliconflow.cn/v1",
            List.of("deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-72B-Instruct"),
            List.of("BAAI/bge-m3", "BAAI/bge-large-zh-v1.5"),
            List.of("Qwen/Qwen2.5-VL-72B-Instruct"),
            List.of("BAAI/bge-reranker-v2-m3"),
            "一站式开源模型云服务，支持对话、向量 Embedding、识图与 Reranker 精排"
        ),
        new AiProviderPresetVO(
            "openrouter",
            "OpenRouter",
            AiProtocol.OPENAI_COMPAT,
            "https://openrouter.ai/api/v1",
            List.of("openai/gpt-4o-mini", "deepseek/deepseek-chat", "anthropic/claude-3.5-sonnet"),
            List.of(),
            List.of("openai/gpt-4o-mini", "google/gemini-2.0-flash-001"),
            List.of(),
            "多模型聚合路由网关（OpenAI 兼容）"
        ),
        new AiProviderPresetVO(
            "openai",
            "OpenAI",
            AiProtocol.OPENAI_COMPAT,
            "https://api.openai.com/v1",
            List.of("gpt-4o-mini", "gpt-4o"),
            List.of("text-embedding-3-small", "text-embedding-3-large"),
            List.of("gpt-4o-mini", "gpt-4o"),
            List.of(),
            "OpenAI 官方标准接口，支持对话、向量与多模态视觉"
        ),
        new AiProviderPresetVO(
            "gemini_openai",
            "Gemini (OpenAI 兼容)",
            AiProtocol.OPENAI_COMPAT,
            "https://generativelanguage.googleapis.com/v1beta/openai",
            List.of("gemini-2.5-flash", "gemini-2.5-pro"),
            List.of("text-embedding-004"),
            List.of("gemini-2.5-flash"),
            List.of(),
            "Google Gemini OpenAI 兼容模式，支持高并发快推理与多模态识图"
        ),
        new AiProviderPresetVO(
            "zhipu",
            "智谱 GLM",
            AiProtocol.OPENAI_COMPAT,
            "https://open.bigmodel.cn/api/paas/v4",
            List.of("glm-4-flash", "glm-4-plus"),
            List.of("embedding-3"),
            List.of("glm-4v-flash", "glm-4v-plus"),
            List.of(),
            "智谱开放平台 GLM 系列（OpenAI 兼容）"
        ),
        new AiProviderPresetVO(
            "custom",
            "自定义 OpenAI 兼容",
            AiProtocol.OPENAI_COMPAT,
            "",
            List.of(),
            List.of(),
            List.of(),
            List.of(),
            "自建网关、vLLM、OneAPI 或其他标准 OpenAI 兼容服务"
        )
    );

    @Override
    public List<AiProviderPresetVO> presets() {
        return PRESETS;
    }

    @Override
    public String normalizeProviderName(String raw) {
        String value = normalizeSingleLine(raw, MAX_NAME_LEN, true);
        require(!value.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        return value;
    }

    @Override
    public String normalizePresetCode(String raw) {
        if (raw == null || raw.isBlank()) {
            return "custom";
        }
        String normalized = raw.trim().toLowerCase(Locale.ROOT);
        require(normalized.length() <= MAX_PRESET_CODE_LEN && PRESET_CODE_PATTERN.matcher(normalized).matches(), ResponseCode.ILLEGAL_PARAMETER);
        return normalized;
    }

    @Override
    public String normalizeRemark(String raw) {
        return normalizeSingleLine(raw, MAX_REMARK_LEN, false);
    }

    @Override
    public String normalizeKeyLabel(String raw, String fallback) {
        if (raw == null || raw.isBlank()) {
            return fallback == null || fallback.isBlank() ? "主密钥" : fallback;
        }
        return normalizeSingleLine(raw, MAX_LABEL_LEN, true);
    }

    @Override
    public String normalizeModelName(String raw) {
        String value = normalizeSingleLine(raw, MAX_MODEL_LEN, true);
        require(!value.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        for (int i = 0; i < value.length(); i++) {
            if (Character.isWhitespace(value.charAt(i))) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "上游模型名称不能包含空白字符");
            }
        }
        return value;
    }

    @Override
    public String validateUrlShape(String raw, boolean required) {
        if (raw == null || raw.isBlank()) {
            if (required) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "供应商地址不能为空");
            }
            return "";
        }
        String trimmed = raw.trim();
        require(trimmed.length() <= MAX_URL_LEN, ResponseCode.ILLEGAL_PARAMETER);
        require(!hasControlChar(trimmed), ResponseCode.ILLEGAL_PARAMETER);
        require(URL_SCHEME_PATTERN.matcher(trimmed).matches(), ResponseCode.ILLEGAL_PARAMETER);
        require(!trimmed.contains("?") && !trimmed.contains("#") && !trimmed.contains("\\"), ResponseCode.ILLEGAL_PARAMETER);
        require(!PATH_TRAVERSAL_PATTERN.matcher(trimmed).find(), ResponseCode.ILLEGAL_PARAMETER);
        int schemeIdx = trimmed.indexOf("://");
        int pathIdx = trimmed.indexOf('/', schemeIdx + 3);
        String authority = pathIdx >= 0 ? trimmed.substring(schemeIdx + 3, pathIdx) : trimmed.substring(schemeIdx + 3);
        // 禁止在 URL 权限段内嵌账号密码（user:pass@host），避免凭据泄入配置和日志。
        require(!authority.isEmpty() && !authority.contains("@"), ResponseCode.ILLEGAL_PARAMETER);
        return trimmed.endsWith("/") ? trimmed.substring(0, trimmed.length() - 1) : trimmed;
    }

    @Override
    public String normalizePlainApiKey(String raw) {
        require(raw != null && !raw.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        String trimmed = raw.trim();
        require(trimmed.length() >= MIN_API_KEY_LEN && trimmed.length() <= MAX_API_KEY_LEN, ResponseCode.ILLEGAL_PARAMETER);
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (Character.isISOControl(c) || Character.isWhitespace(c)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "API Key 不能包含空白或控制字符");
            }
        }
        return trimmed;
    }

    @Override
    public String maskApiKey(String rawPlainApiKey) {
        if (rawPlainApiKey == null) {
            return "****";
        }
        String trimmed = rawPlainApiKey.trim();
        if (trimmed.length() < 8) {
            return "****";
        }
        return trimmed.substring(0, 3) + "****" + trimmed.substring(trimmed.length() - 4);
    }

    @Override
    public int normalizeConnectTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_CONNECT_TIMEOUT_MS : raw;
        require(val >= MIN_CONNECT_TIMEOUT_MS && val <= MAX_CONNECT_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeReadTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_READ_TIMEOUT_MS : raw;
        require(val >= MIN_READ_TIMEOUT_MS && val <= MAX_READ_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeProbeTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_PROBE_TIMEOUT_MS : raw;
        require(val >= MIN_PROBE_TIMEOUT_MS && val <= MAX_PROBE_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeWeight(Integer raw) {
        int val = raw == null ? DEFAULT_WEIGHT : raw;
        require(val >= MIN_WEIGHT && val <= MAX_WEIGHT, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizePriority(Integer raw) {
        int val = raw == null ? DEFAULT_PRIORITY : raw;
        require(val >= MIN_PRIORITY && val <= MAX_PRIORITY, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeMaxAttempts(Integer raw) {
        int val = raw == null ? DEFAULT_MAX_ATTEMPTS : raw;
        require(val >= MIN_MAX_ATTEMPTS && val <= MAX_MAX_ATTEMPTS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeFirstTokenTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_FIRST_TOKEN_TIMEOUT_MS : raw;
        require(val >= MIN_FIRST_TOKEN_TIMEOUT_MS && val <= MAX_FIRST_TOKEN_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeCbFailureThreshold(Integer raw) {
        int val = raw == null ? DEFAULT_CB_FAILURE_THRESHOLD : raw;
        require(val >= MIN_CB_FAILURE_THRESHOLD && val <= MAX_CB_FAILURE_THRESHOLD, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizeCbCooldownSeconds(Integer raw) {
        int val = raw == null ? DEFAULT_CB_COOLDOWN_SECONDS : raw;
        require(val >= MIN_CB_COOLDOWN_SECONDS && val <= MAX_CB_COOLDOWN_SECONDS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public Integer normalizeDimensions(AiCapability capability, Integer raw) {
        if (raw == null) {
            return null;
        }
        if (capability != AiCapability.EMBEDDING) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "仅 EMBEDDING 能力槽位支持配置向量维度 dimensions");
        }
        if (raw == 0 || (raw >= MIN_EMBEDDING_DIMENSIONS && raw <= MAX_EMBEDDING_DIMENSIONS)) {
            return raw;
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "EMBEDDING 向量维度必须为 0 或 64 至 4096 之间的整数");
    }

    @Override
    public void validateEmbeddingTargetDimensions(AiCapability capability, List<AiRouteTargetEntity> targets) {
        if (capability != AiCapability.EMBEDDING || targets == null || targets.isEmpty()) {
            return;
        }
        // 同一个 EMBEDDING 槽位中所有启用目标若显式指定非零维度，必须保持一致，避免 Milvus 向量空间错位。
        Integer expectedDim = null;
        for (AiRouteTargetEntity target : targets) {
            if (target == null || !target.enabled()) {
                continue;
            }
            Integer dim = target.dimensions();
            if (dim == null || dim == 0) {
                continue;
            }
            if (expectedDim == null) {
                expectedDim = dim;
            } else if (!expectedDim.equals(dim)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "同一 EMBEDDING 槽位内已启用目标的向量维度必须一致");
            }
        }
    }

    @Override
    public AiRoutingPolicyEntity defaultPolicy(AiCapability capability) {
        return new AiRoutingPolicyEntity(
            capability,
            AiRoutingStrategy.PRIORITY_FAILOVER,
            DEFAULT_MAX_ATTEMPTS,
            DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
            true,
            DEFAULT_CB_FAILURE_THRESHOLD,
            DEFAULT_CB_COOLDOWN_SECONDS,
            0L,
            null,
            List.of()
        );
    }

    @Override
    public Map<String, String> normalizeExtraHeaders(Map<String, String> raw) {
        if (raw == null || raw.isEmpty()) {
            return Map.of();
        }
        require(raw.size() <= MAX_EXTRA_HEADERS, ResponseCode.ILLEGAL_PARAMETER);
        Map<String, String> normalized = new LinkedHashMap<>(raw.size());
        Set<String> seenLower = new HashSet<>(raw.size());
        for (Map.Entry<String, String> entry : raw.entrySet()) {
            String rawKey = entry.getKey();
            String rawVal = entry.getValue();
            if (rawKey == null || rawVal == null) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "自定义请求头名称和值均不能为空");
            }
            // 先校验原始键与值中的控制/CRLF 字符，防止 trim 掩盖头部注入攻击。
            if (hasControlChar(rawKey) || hasControlChar(rawVal)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "自定义请求头严禁包含换行或控制字符");
            }
            String key = rawKey.trim();
            if (key.isEmpty() || key.length() > MAX_HEADER_NAME_LEN || !HEADER_NAME_PATTERN.matcher(key).matches()) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "自定义请求头名称仅支持字母、数字与连字符且最长 64 字符");
            }
            String lower = key.toLowerCase(Locale.ROOT);
            if (FORBIDDEN_HEADER_NAMES.contains(lower)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "禁止覆写安全保留请求头: " + key);
            }
            if (!seenLower.add(lower)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "自定义请求头存在大小写重复键: " + key);
            }
            if (rawVal.length() > MAX_HEADER_VALUE_LEN || !isPrintableAscii(rawVal)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "自定义请求头值仅支持可打印 ASCII 字符且最长 256 字符");
            }
            normalized.put(key, rawVal.trim());
        }
        return Collections.unmodifiableMap(normalized);
    }

    @Override
    public AiProviderEndpointPathsVO normalizeEndpointPaths(AiProviderEndpointPathsVO raw) {
        if (raw == null) {
            return AiProviderEndpointPathsVO.empty();
        }
        return new AiProviderEndpointPathsVO(
            normalizeRelativeEndpointPath(raw.chatPath()),
            normalizeRelativeEndpointPath(raw.embeddingPath()),
            normalizeRelativeEndpointPath(raw.rerankPath()),
            normalizeRelativeEndpointPath(raw.modelsPath())
        );
    }

    @Override
    public AiProviderCompatOptionsVO normalizeCompatOptions(AiProviderCompatOptionsVO raw) {
        if (raw == null) {
            return AiProviderCompatOptionsVO.defaults();
        }
        String rerank =
            raw.rerankAdapter() == null || raw.rerankAdapter().isBlank()
                ? AiProviderCompatOptionsVO.RERANK_OPENAI_COMPAT
                : raw.rerankAdapter().trim().toUpperCase(Locale.ROOT);
        if (!AiProviderCompatOptionsVO.RERANK_OPENAI_COMPAT.equals(rerank) && !AiProviderCompatOptionsVO.RERANK_DASHSCOPE.equals(rerank)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的精排协议适配器: " + rerank);
        }
        String tokenParam =
            raw.tokenParam() == null || raw.tokenParam().isBlank()
                ? AiProviderCompatOptionsVO.TOKEN_PARAM_AUTO
                : raw.tokenParam().trim().toUpperCase(Locale.ROOT);
        if (
            !AiProviderCompatOptionsVO.TOKEN_PARAM_AUTO.equals(tokenParam) &&
            !AiProviderCompatOptionsVO.TOKEN_PARAM_MAX_COMPLETION_TOKENS.equals(tokenParam) &&
            !AiProviderCompatOptionsVO.TOKEN_PARAM_MAX_TOKENS.equals(tokenParam)
        ) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的 Token 上限参数模式: " + tokenParam);
        }
        return new AiProviderCompatOptionsVO(rerank, tokenParam, raw.supportsJsonMode(), raw.supportsStreamUsage());
    }

    @Override
    public String normalizeModelDisplayName(String raw, String fallbackModelId) {
        if (raw == null || raw.isBlank()) {
            return fallbackModelId == null ? "" : fallbackModelId;
        }
        return normalizeSingleLine(raw, MAX_MODEL_LEN, true);
    }

    @Override
    public List<String> normalizeModelCapabilities(List<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return List.of("CHAT_MAIN");
        }
        LinkedHashSet<String> normalized = new LinkedHashSet<>();
        for (String item : raw) {
            if (item == null || item.isBlank()) {
                continue;
            }
            String tag = item.trim().toUpperCase(Locale.ROOT);
            if (!ALLOWED_MODEL_CAPABILITY_TAGS.contains(tag)) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "不支持的模型能力标签: " + tag);
            }
            normalized.add(tag);
        }
        if (normalized.isEmpty()) {
            return List.of("CHAT_MAIN");
        }
        return List.copyOf(normalized);
    }

    @Override
    public Integer normalizeModelSuggestedDimensions(Integer raw) {
        if (raw == null) {
            return null;
        }
        if (raw == 0 || (raw >= MIN_EMBEDDING_DIMENSIONS && raw <= MAX_EMBEDDING_DIMENSIONS)) {
            return raw;
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "模型建议向量维度必须为 0 或 64 至 4096 之间的整数");
    }

    @Override
    public Integer normalizeModelContextLength(Integer raw) {
        if (raw == null) {
            return null;
        }
        require(raw >= 1 && raw <= MAX_MODEL_CONTEXT_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        return raw;
    }

    @Override
    public int normalizeDiscoverTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_DISCOVER_TIMEOUT_MS : raw;
        require(val >= MIN_DISCOVER_TIMEOUT_MS && val <= MAX_DISCOVER_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizePlaygroundTimeoutMs(Integer raw) {
        int val = raw == null ? DEFAULT_PLAYGROUND_TIMEOUT_MS : raw;
        require(val >= MIN_PLAYGROUND_TIMEOUT_MS && val <= MAX_PLAYGROUND_TIMEOUT_MS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    @Override
    public int normalizePlaygroundMaxTokens(Integer raw) {
        int val = raw == null ? DEFAULT_PLAYGROUND_MAX_TOKENS : raw;
        require(val >= MIN_PLAYGROUND_MAX_TOKENS && val <= MAX_PLAYGROUND_MAX_TOKENS, ResponseCode.ILLEGAL_PARAMETER);
        return val;
    }

    private static String normalizeRelativeEndpointPath(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        if (hasControlChar(raw)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "端点相对路径不能包含控制字符");
        }
        if (raw.isBlank()) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.length() > MAX_ENDPOINT_PATH_LEN || !trimmed.startsWith("/")) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "端点相对路径必须以 / 开头且最长 160 字符");
        }
        if (
            trimmed.contains("://") ||
            trimmed.contains("?") ||
            trimmed.contains("#") ||
            trimmed.contains("\\") ||
            PATH_TRAVERSAL_PATTERN.matcher(trimmed).find()
        ) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "端点相对路径禁止包含协议头、路径穿越或查询参数");
        }
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "端点相对路径不能包含空白字符");
            }
        }
        return trimmed;
    }

    private static boolean isPrintableAscii(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c > 0x7e) {
                return false;
            }
        }
        return true;
    }

    private static String normalizeSingleLine(String raw, int maxLen, boolean required) {
        if (raw == null) {
            if (required) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            if (required) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            return "";
        }
        require(trimmed.length() <= maxLen && !hasControlChar(trimmed), ResponseCode.ILLEGAL_PARAMETER);
        return trimmed;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }
}
