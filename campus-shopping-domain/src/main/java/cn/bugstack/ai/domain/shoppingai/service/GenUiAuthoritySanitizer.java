package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * GenUI-X 领域权威门控与结构净化器（纯领域类，零 Spring/基础设施依赖）：
 * 1. 冻结 L1/L2/L3 合法组件白名单与 9 个安全交互动作白名单，拦截未注册或高危组件与越权动作；
 * 2. 拦截原型污染键（__proto__ / constructor / prototype）、危险 URL 协议、控制字符、XSS 片段及敏感诊断泄露；
 * 3. 强制执行节点数（2000）、树深度（16）、单节点属性数（32）与字符串长度（2048）硬上限；
 * 4. 剥离模型自填的价格、库存、报价版本、商户名、图片地址与 commitReady，严格由 Java 实时报价水合 sku:*，
 *    流式阶段强制 commitReady=false，仅在已持久化 PENDING 提案到位后才允许设为 true。
 */
public final class GenUiAuthoritySanitizer {

    public static final int DEFAULT_MAX_NODES = 2000;
    public static final int DEFAULT_MAX_DEPTH = 16;
    public static final int DEFAULT_MAX_PROPS = 32;
    public static final int DEFAULT_MAX_STRING_LEN = 2048;

    private static final int MAX_NESTED_DEPTH = 6;
    private static final int MAX_LIST_ITEMS = 64;
    private static final int MAX_PATH_LEN = 128;

    /** 冻结的 L1/L2/L3 组件白名单，与 Python 协议层保持一致。 */
    public static final Set<String> ALLOWED_COMPONENTS = Set.of(
        // L1 基础排版与文本原语
        "Text",
        "Markdown",
        "Heading",
        "Row",
        "Column",
        "Stack",
        "Grid",
        "Card",
        "Divider",
        "Caption",
        "Spacer",
        "ResponsiveBox",
        // L2 通用展示、图表与表单组件
        "Image",
        "MediaText",
        "Carousel",
        "DataTable",
        "Chart",
        "Metric",
        "Timeline",
        "Slider",
        "RadioGroup",
        "CheckboxGroup",
        "DynamicForm",
        "Calculator",
        "EvidenceCitation",
        // L3 校园智能导购领域组件
        "ProductCard",
        "ProductList",
        "ProductComparison",
        "BudgetChart",
        "ShoppingPlan",
        "ShoppingChecklist",
        "ClarificationForm",
        "SceneAnalysis",
        "ProposalConfirmation",
        "ActionBar"
    );

    /** 冻结的 9 个前端安全交互动作白名单。 */
    public static final Set<String> ALLOWED_ACTIONS = Set.of(
        "toggle_sku",
        "confirm_proposal",
        "reject_proposal",
        "clarify_submit",
        "refine_query",
        "open_product",
        "open_cart",
        "open_orders",
        "copy_text"
    );

    public static final Set<String> FORBIDDEN_KEYS = Set.of("__proto__", "constructor", "prototype");

    public static final Set<String> STRIPPED_AUTHORITY_PROPS = Set.of(
        "priceCent",
        "price",
        "available",
        "stock",
        "quoteVersion",
        "merchantName",
        "imageUrl",
        "commitReady"
    );

    private static final Set<String> STRIPPED_AUTHORITY_NORMALIZED = Set.of(
        "pricecent",
        "price_cent",
        "unitpricecent",
        "unit_price_cent",
        "price",
        "available",
        "stock",
        "quoteversion",
        "quote_version",
        "merchantname",
        "merchant_name",
        "imageurl",
        "image_url",
        "commitready",
        "commit_ready"
    );
    private static final int MAX_CHILDREN_PER_NODE = 64;
    private static final Pattern PII_DETECT_PATTERN = Pattern.compile(
        "(?:(?<![0-9])1[3-9][0-9]{9}(?![0-9])|(?<![0-9])[1-9][0-9]{16}[0-9Xx](?![0-9])|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})"
    );

    private static final Set<String> ALLOWED_OPS = Set.of("set_root", "upsert_node", "patch_props", "remove_node", "upsert_data");
    private static final Set<String> URL_PROP_KEYS = Set.of("src", "href", "url", "link", "image", "avatar", "iconurl", "poster", "actionurl");
    private static final Set<String> ACTION_PROP_KEYS = Set.of("action", "actiontype", "onaction", "onclick", "actions", "primaryaction", "secondaryaction");

    private static final Pattern NODE_ID_PATTERN = Pattern.compile("^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$");
    private static final Pattern SURFACE_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_.:-]{1,128}$");
    private static final Pattern PROP_KEY_PATTERN = Pattern.compile("^[A-Za-z_][A-Za-z0-9_.-]{0,63}$");
    private static final Pattern SKU_ID_PATTERN = Pattern.compile("^[A-Za-z0-9_.:-]{1,64}$");
    private static final Pattern DISALLOWED_CONTROL_PATTERN = Pattern.compile(
        "[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F\\uD800-\\uDFFF\\uFEFF\\u200B-\\u200D\\u202A-\\u202E\\u2066-\\u2069]"
    );
    private static final Pattern XSS_DETECT_PATTERN = Pattern.compile(
        "(?is)(?:<\\s*/?\\s*(?:script|iframe|object|embed|form|svg|math|style|link|meta|base)\\b" +
            "|\\bon[a-z]{2,20}\\s*=" +
            "|(?:javascript|vbscript)\\s*:" +
            "|data\\s*:\\s*text/html)"
    );
    private static final Pattern SENSITIVE_DIAGNOSTIC_PATTERN = Pattern.compile(
        "(?is)(?:" +
            "bearer\\s+[a-z0-9._\\-+/=]{4,}" +
            "|(?:^|[^a-z0-9])sk-[a-z0-9_\\-]{6,}" +
            "|\\bx-service-key\\b" +
            "|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|authorization)\\s*[:=]" +
            "|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb|amqps?|wss?|ftp)://\\S+" +
            "|[a-z][a-z0-9+.\\-]*://[^\\s/@]+:[^\\s/@]+@\\S+" +
            "|jdbc:[a-z0-9_:\\-/]+" +
            "|\\b(?:127\\.0\\.0\\.1|localhost):\\d+" +
            "|traceback\\s*\\(most recent call last\\)" +
            "|file\\s+\"[^\"]+\\.py\",\\s*line\\s+\\d+" +
            "|\\bcaused by:" +
            "|\\bat\\s+[a-z0-9_.$]+\\([a-z0-9_.$]+\\.java:\\d+\\)" +
            "|\\b(?:java|javax|jakarta|org\\.springframework|org\\.apache|com\\.mysql|" +
            "cn\\.bugstack|org\\.redisson|io\\.lettuce|com\\.zaxxer|org\\.mybatis)\\.[a-z0-9_.$]+(?:exception|error)\\b" +
            "|\\b(?:select\\s+.+\\s+from|insert\\s+into|update\\s+\\S+\\s+set|delete\\s+from)\\b" +
            "|\\bhttp/\\d(?:\\.\\d)?\\s+[45]\\d\\d\\b" +
            "|\"(?:error|detail|stack|trace)\"\\s*:" +
            ")"
    );

    private final int maxNodes;
    private final int maxDepth;
    private final int maxProps;
    private final int maxStringLen;

    private final Set<String> knownNodeIds = new HashSet<>();
    private final Map<String, List<String>> childrenByNode = new HashMap<>();
    private final Map<String, Set<String>> parentsByNode = new HashMap<>();
    private final Set<String> overDepthBlockedIds = new HashSet<>();
    private String rootId;
    private boolean lastPatchBlockedSensitive;

    public GenUiAuthoritySanitizer() {
        this(DEFAULT_MAX_NODES, DEFAULT_MAX_DEPTH, DEFAULT_MAX_PROPS, DEFAULT_MAX_STRING_LEN);
    }

    public GenUiAuthoritySanitizer(int maxNodes, int maxDepth, int maxProps, int maxStringLen) {
        this.maxNodes = Math.max(1, maxNodes);
        this.maxDepth = Math.max(1, maxDepth);
        this.maxProps = Math.max(1, maxProps);
        this.maxStringLen = Math.max(32, maxStringLen);
    }

    /** 清空单轮会话累计追踪的节点与拓扑深度状态。 */
    public void reset() {
        knownNodeIds.clear();
        childrenByNode.clear();
        parentsByNode.clear();
        overDepthBlockedIds.clear();
        rootId = null;
        lastPatchBlockedSensitive = false;
    }

    public int trackedNodeCount() {
        return knownNodeIds.size();
    }

    public boolean lastPatchBlockedSensitive() {
        return lastPatchBlockedSensitive;
    }

    /** Java 实时可售报价权威快照，用于水合 sku:* 数据模型。 */
    public record AuthoritativeQuote(
        String skuId,
        String productId,
        String merchantId,
        String merchantName,
        String title,
        String specKey,
        long priceCent,
        long quoteVersion,
        long available,
        String imageUrl,
        Map<String, String> attributes
    ) {
        public AuthoritativeQuote {
            imageUrl = imageUrl == null ? "" : imageUrl;
            attributes = attributes == null ? Map.of() : Map.copyOf(attributes);
        }

        public AuthoritativeQuote(
            String skuId,
            String productId,
            String merchantId,
            String title,
            String specKey,
            long priceCent,
            long quoteVersion,
            long available,
            String imageUrl
        ) {
            this(skuId, productId, merchantId, "", title, specKey, priceCent, quoteVersion, available, imageUrl, Map.of());
        }

        public static AuthoritativeQuote from(ProposalItemVO quote, long available, Map<String, String> attributes) {
            if (quote == null) return null;
            return new AuthoritativeQuote(
                quote.skuId(),
                quote.productId(),
                quote.merchantId(),
                "",
                quote.title(),
                quote.specKey(),
                quote.priceCent(),
                quote.quoteVersion(),
                available,
                quote.imageUrl(),
                attributes
            );
        }

        public boolean isSellable() {
            return (
                skuId != null &&
                !skuId.isBlank() &&
                merchantId != null &&
                !merchantId.isBlank() &&
                !hasAnyControlChar(merchantId) &&
                priceCent > 0 &&
                quoteVersion >= 0 &&
                available > 0
            );
        }
    }

    /** 将报价列表与实时库存/属性索引为权威报价映射表。 */
    public static Map<String, AuthoritativeQuote> buildLiveQuoteMap(List<ProposalItemVO> quotes, Map<String, Long> availableBySku, List<AiOfferVO> offers) {
        if ((quotes == null || quotes.isEmpty()) && (offers == null || offers.isEmpty())) {
            return Map.of();
        }
        Map<String, Map<String, String>> attrBySku = new HashMap<>();
        if (offers != null) {
            for (AiOfferVO offer : offers) {
                if (offer != null && offer.skuId() != null && offer.attributes() != null && !offer.attributes().isEmpty()) {
                    attrBySku.putIfAbsent(offer.skuId(), offer.attributes());
                }
            }
        }
        Map<String, AuthoritativeQuote> result = new LinkedHashMap<>();
        if (quotes != null) {
            for (ProposalItemVO quote : quotes) {
                if (quote == null || quote.skuId() == null || quote.skuId().isBlank()) continue;
                long avail = availableBySku == null ? 0L : Math.max(0L, availableBySku.getOrDefault(quote.skuId(), 0L));
                AuthoritativeQuote auth = AuthoritativeQuote.from(quote, avail, attrBySku.getOrDefault(quote.skuId(), Map.of()));
                if (auth != null && auth.isSellable()) {
                    result.putIfAbsent(quote.skuId(), auth);
                }
            }
        }
        return Collections.unmodifiableMap(result);
    }

    /** 仅当存在已持久化、非空且状态为 PENDING 的提案时才允许开放提交确认。 */
    public static boolean isCommitReady(ProposalVO proposal) {
        return (
            proposal != null &&
            proposal.id() != null &&
            !proposal.id().isBlank() &&
            "PENDING".equals(proposal.status()) &&
            proposal.items() != null &&
            !proposal.items().isEmpty()
        );
    }

    /** 仅允许单斜杠站内相对路径或公网 https:// 地址，拦截 javascript:/data:/vbscript:/http:///localhost。 */
    public static boolean isSafeUrl(String rawUrl) {
        if (rawUrl == null) return false;
        if (DISALLOWED_CONTROL_PATTERN.matcher(rawUrl).find() || hasAnyControlChar(rawUrl)) return false;
        String cleaned = rawUrl.trim();
        if (cleaned.isEmpty()) return false;
        for (int i = 0; i < cleaned.length(); i++) {
            if (Character.isWhitespace(cleaned.charAt(i))) return false;
        }
        if (cleaned.startsWith("/")) {
            return !cleaned.startsWith("//") && !cleaned.startsWith("/\\");
        }
        String lower = cleaned.toLowerCase(Locale.ROOT);
        if (!lower.startsWith("https://")) {
            return false;
        }
        String rest = cleaned.substring(8);
        int cut = rest.length();
        for (char sep : new char[] { '/', '?', '#' }) {
            int idx = rest.indexOf(sep);
            if (idx >= 0 && idx < cut) cut = idx;
        }
        String hostPort = rest.substring(0, cut);
        if (hostPort.isEmpty() || hostPort.contains("@")) return false;
        String hostLower = hostPort.toLowerCase(Locale.ROOT);
        return !hostLower.startsWith("localhost") && !hostLower.startsWith("127.0.0.1") && !hostLower.startsWith("[::1]");
    }

    /** 净化单帧 ui_patch 并执行权威报价水合与 commitReady 门控；全帧被丢弃且非 reset/final 时返回 null。 */
    public Map<String, Object> sanitizePatch(
        Map<String, Object> rawPatch,
        Map<String, AuthoritativeQuote> liveQuotes,
        ProposalVO verifiedProposal,
        boolean finalPatch
    ) {
        lastPatchBlockedSensitive = false;
        if (rawPatch == null) return null;

        Map<String, AuthoritativeQuote> quotes = liveQuotes == null ? Map.of() : liveQuotes;
        boolean commitReady = finalPatch && isCommitReady(verifiedProposal);

        boolean reset = Boolean.TRUE.equals(rawPatch.get("reset"));
        if (reset) {
            reset();
        }

        String surfaceId = sanitizeSurfaceId(asString(rawPatch.get("surfaceId")));
        int revision = Math.max(1, asInt(rawPatch.get("revision"), 1));
        Integer baseRevision = rawPatch.containsKey("baseRevision") ? Math.max(0, asInt(rawPatch.get("baseRevision"), 0)) : null;

        List<Map<String, Object>> sanitizedOps = new ArrayList<>();
        Set<String> hydratedSkuIds = new LinkedHashSet<>();
        Set<String> referencedSkuIds = new LinkedHashSet<>();
        boolean sawProposalData = false;

        Object rawOpsObj = rawPatch.get("ops");
        if (rawOpsObj instanceof List<?> rawOps) {
            for (Object entry : rawOps) {
                if (!(entry instanceof Map<?, ?> opMap) || containsForbiddenKey(opMap)) continue;
                String opName = asString(opMap.get("op"));
                if (opName == null || !ALLOWED_OPS.contains(opName)) continue;

                switch (opName) {
                    case "set_root" -> {
                        String targetRoot = asValidNodeId(opMap.get("rootId") != null ? opMap.get("rootId") : opMap.get("id"));
                        if (targetRoot == null || overDepthBlockedIds.contains(targetRoot)) continue;
                        this.rootId = targetRoot;
                        Map<String, Object> out = new LinkedHashMap<>();
                        out.put("op", "set_root");
                        out.put("rootId", targetRoot);
                        sanitizedOps.add(out);
                    }
                    case "remove_node" -> {
                        String id = asValidNodeId(opMap.get("id"));
                        if (id == null) continue;
                        removeTrackedNode(id);
                        Map<String, Object> out = new LinkedHashMap<>();
                        out.put("op", "remove_node");
                        out.put("id", id);
                        sanitizedOps.add(out);
                    }
                    case "upsert_node" -> {
                        Map<String, Object> nodeOp = sanitizeUpsertNode(opMap, quotes, commitReady, referencedSkuIds);
                        if (nodeOp != null) sanitizedOps.add(nodeOp);
                    }
                    case "patch_props" -> {
                        Map<String, Object> patchOp = sanitizePatchProps(opMap, quotes, commitReady, referencedSkuIds);
                        if (patchOp != null) sanitizedOps.add(patchOp);
                    }
                    case "upsert_data" -> {
                        String rawPath = asString(opMap.get("path") != null ? opMap.get("path") : opMap.get("key"));
                        String cleanPath = sanitizeDataPath(rawPath);
                        if (cleanPath == null) continue;
                        if (cleanPath.startsWith("sku:")) {
                            String skuId = cleanPath.substring(4);
                            AuthoritativeQuote quote = quotes.get(skuId);
                            if (quote == null || !quote.isSellable()) continue;
                            hydratedSkuIds.add(skuId);
                            Map<String, Object> out = new LinkedHashMap<>();
                            out.put("op", "upsert_data");
                            out.put("path", cleanPath);
                            out.put("value", buildAuthoritativeSkuValue(quote));
                            sanitizedOps.add(out);
                        } else if (cleanPath.startsWith("proposal:")) {
                            sawProposalData = true;
                            Map<String, Object> proposalVal = buildAuthoritativeProposalValue(
                                surfaceId,
                                revision,
                                opMap.get("value"),
                                quotes,
                                verifiedProposal,
                                commitReady
                            );
                            Map<String, Object> out = new LinkedHashMap<>();
                            out.put("op", "upsert_data");
                            out.put("path", cleanPath);
                            out.put("value", proposalVal);
                            sanitizedOps.add(out);
                        } else {
                            Object cleanVal = sanitizeNestedValue(opMap.get("value"), 0, commitReady, quotes, referencedSkuIds, false);
                            if (cleanVal instanceof Map<?, ?>) {
                                Map<String, Object> out = new LinkedHashMap<>();
                                out.put("op", "upsert_data");
                                out.put("path", cleanPath);
                                out.put("value", cleanVal);
                                sanitizedOps.add(out);
                            }
                        }
                    }
                    default -> {
                    }
                }
            }
        }

        // 将所有被组件引用但未在本次增量中显式携带的合法 SKU 严格水合到 DataModel
        List<Map<String, Object>> injectedSkuOps = new ArrayList<>();
        for (String skuId : referencedSkuIds) {
            if (hydratedSkuIds.contains(skuId)) continue;
            AuthoritativeQuote quote = quotes.get(skuId);
            if (quote != null && quote.isSellable()) {
                hydratedSkuIds.add(skuId);
                Map<String, Object> op = new LinkedHashMap<>();
                op.put("op", "upsert_data");
                op.put("path", "sku:" + skuId);
                op.put("value", buildAuthoritativeSkuValue(quote));
                injectedSkuOps.add(op);
            }
        }
        if (!injectedSkuOps.isEmpty()) {
            injectedSkuOps.addAll(sanitizedOps);
            sanitizedOps = injectedSkuOps;
        }

        // 终态或已有商品引用/已核验提案时，强制注入或覆写 proposal:<surfaceId> 数据模型与 commitReady 状态
        if (!sawProposalData && (finalPatch || verifiedProposal != null || !referencedSkuIds.isEmpty())) {
            Map<String, Object> proposalOp = new LinkedHashMap<>();
            proposalOp.put("op", "upsert_data");
            proposalOp.put("path", "proposal:" + surfaceId);
            proposalOp.put("value", buildAuthoritativeProposalValue(surfaceId, revision, null, quotes, verifiedProposal, commitReady));
            sanitizedOps.add(proposalOp);
        }

        if (sanitizedOps.isEmpty() && !reset && !finalPatch) {
            return null;
        }

        Map<String, Object> result = new LinkedHashMap<>();
        result.put("surfaceId", surfaceId);
        result.put("revision", revision);
        if (baseRevision != null) {
            result.put("baseRevision", baseRevision);
        }
        result.put("reset", reset);
        result.put("final", finalPatch);
        result.put("ops", Collections.unmodifiableList(sanitizedOps));
        return Collections.unmodifiableMap(result);
    }

    /** 构造并净化终态权威 ui_patch（final=true），确保价格、引用、提案编号与 commitReady 严格以 Java 落库结果为准。 */
    public Map<String, Object> buildFinalAuthoritativePatch(
        String surfaceId,
        int revision,
        String safeAnswer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        Map<String, AuthoritativeQuote> liveQuotes,
        ProposalVO verifiedProposal,
        boolean resetSurface
    ) {
        String cleanSurface = sanitizeSurfaceId(surfaceId);
        boolean commitReady = isCommitReady(verifiedProposal);
        List<Map<String, Object>> ops = new ArrayList<>();
        List<String> rootChildren = new ArrayList<>();

        Map<String, AuthoritativeQuote> effectiveQuotes = new LinkedHashMap<>(liveQuotes == null ? Map.of() : liveQuotes);
        if (items != null) {
            for (ProposalItemVO item : items) {
                if (item == null || item.skuId() == null || item.skuId().isBlank()) continue;
                effectiveQuotes.computeIfAbsent(item.skuId(), k -> AuthoritativeQuote.from(item, item.quantity(), Map.of()));
            }
        }

        if (items != null) {
            for (ProposalItemVO item : items) {
                if (item == null || item.skuId() == null) continue;
                AuthoritativeQuote q = effectiveQuotes.get(item.skuId());
                if (q != null && q.isSellable()) {
                    Map<String, Object> dataOp = new LinkedHashMap<>();
                    dataOp.put("op", "upsert_data");
                    dataOp.put("path", "sku:" + item.skuId());
                    dataOp.put("value", buildAuthoritativeSkuValue(q));
                    ops.add(dataOp);
                }
            }
        }

        List<Map<String, Object>> safeCitations = new ArrayList<>();
        if (citations != null) {
            for (int i = 0; i < citations.size() && i < 4; i++) {
                AiCitationVO cit = citations.get(i);
                if (cit == null || cit.documentId() == null || cit.documentId().isBlank()) continue;
                String docId = cit.documentId().trim();
                String citPath = "citation:" + docId;
                Map<String, Object> citVal = new LinkedHashMap<>();
                citVal.put("documentId", docId);
                citVal.put("chunkId", cit.chunkId());
                citVal.put("title", cit.title());
                citVal.put("documentVersion", cit.documentVersion());
                citVal.put("ordinal", cit.ordinal());
                citVal.put("score", cit.score());
                ops.add(Map.of("op", "upsert_data", "path", citPath, "value", citVal));

                Map<String, Object> citRef = new LinkedHashMap<>();
                citRef.put("docRef", citPath);
                citRef.put("documentId", docId);
                citRef.put("chunkId", cit.chunkId());
                citRef.put("idx", i);
                safeCitations.add(citRef);
            }
        }

        ops.add(
            Map.of(
                "op",
                "upsert_data",
                "path",
                "proposal:" + cleanSurface,
                "value",
                buildAuthoritativeProposalValue(cleanSurface, revision, null, effectiveQuotes, verifiedProposal, commitReady)
            )
        );

        String cleanAnswer = sanitizeTextString(safeAnswer);
        if (cleanAnswer != null && !cleanAnswer.isBlank()) {
            ops.add(upsertNodeOp("answer_markdown", "Markdown", Map.of("text", cleanAnswer), List.of()));
            rootChildren.add("answer_markdown");
        }

        if (items != null && !items.isEmpty()) {
            List<String> cardIds = new ArrayList<>();
            for (int i = 0; i < items.size(); i++) {
                ProposalItemVO item = items.get(i);
                if (item == null || item.skuId() == null) continue;
                String cardId = "product_card_" + i;
                Map<String, Object> cardProps = new LinkedHashMap<>();
                cardProps.put("skuRef", "sku:" + item.skuId());
                cardProps.put("skuId", item.skuId());
                cardProps.put("quantity", item.quantity());
                if (item.reason() != null && !item.reason().isBlank()) {
                    cardProps.put("reason", item.reason());
                }
                ops.add(upsertNodeOp(cardId, "ProductCard", cardProps, List.of()));
                cardIds.add(cardId);
            }
            if (!cardIds.isEmpty()) {
                ops.add(upsertNodeOp("product_list", "ProductList", Map.of("title", "已校验商品方案", "layout", "grid"), cardIds));
                rootChildren.add("product_list");
            }
        }

        if (!safeCitations.isEmpty()) {
            List<String> citIds = new ArrayList<>();
            for (Map<String, Object> cit : safeCitations) {
                String nodeId = "citation_" + cit.get("idx");
                Map<String, Object> citProps = new LinkedHashMap<>();
                citProps.put("docRef", cit.get("docRef"));
                citProps.put("documentId", cit.get("documentId"));
                if (cit.get("chunkId") != null) citProps.put("chunkId", cit.get("chunkId"));
                ops.add(upsertNodeOp(nodeId, "EvidenceCitation", citProps, List.of()));
                citIds.add(nodeId);
            }
            ops.add(upsertNodeOp("citation_list", "Column", Map.of("gap", "sm"), citIds));
            rootChildren.add("citation_list");
        }

        if (items != null && !items.isEmpty()) {
            Map<String, Object> confirmProps = new LinkedHashMap<>();
            confirmProps.put("proposalRef", "proposal:" + cleanSurface);
            confirmProps.put("status", verifiedProposal != null ? verifiedProposal.status() : "PREVIEW");
            if (verifiedProposal != null && verifiedProposal.id() != null) {
                confirmProps.put("proposalId", verifiedProposal.id());
            }
            confirmProps.put("notice", "确认后只加入购物车，不会自动下单或付款。");
            ops.add(upsertNodeOp("proposal_confirm", "ProposalConfirmation", confirmProps, List.of()));
            rootChildren.add("proposal_confirm");

            Map<String, Object> confirmAction = new LinkedHashMap<>();
            confirmAction.put("type", "confirm_proposal");
            confirmAction.put("label", "确认加入购物车");
            confirmAction.put("disabled", !commitReady);
            Map<String, Object> cartAction = new LinkedHashMap<>();
            cartAction.put("type", "open_cart");
            cartAction.put("label", "查看购物车");
            ops.add(upsertNodeOp("action_bar", "ActionBar", Map.of("actions", List.of(confirmAction, cartAction)), List.of()));
            rootChildren.add("action_bar");
        }

        ops.add(upsertNodeOp("root", "Column", Map.of("gap", "md"), rootChildren));
        ops.add(Map.of("op", "set_root", "rootId", "root"));

        Map<String, Object> rawFinal = new LinkedHashMap<>();
        rawFinal.put("surfaceId", cleanSurface);
        rawFinal.put("revision", Math.max(1, revision));
        rawFinal.put("reset", resetSurface);
        rawFinal.put("ops", ops);
        return sanitizePatch(rawFinal, effectiveQuotes, verifiedProposal, true);
    }

    private Map<String, Object> sanitizeUpsertNode(Map<?, ?> opMap, Map<String, AuthoritativeQuote> quotes, boolean commitReady, Set<String> referencedSkuIds) {
        String id = asValidNodeId(opMap.get("id"));
        if (id == null || overDepthBlockedIds.contains(id)) return null;

        String compType = asString(opMap.get("type") != null ? opMap.get("type") : opMap.get("component"));
        if (compType == null || !ALLOWED_COMPONENTS.contains(compType)) {
            return null;
        }

        boolean isNew = !knownNodeIds.contains(id);
        if (isNew && knownNodeIds.size() >= maxNodes) {
            return null;
        }

        int currentDepth = computeNodeDepth(id);
        if (currentDepth > maxDepth) {
            overDepthBlockedIds.add(id);
            return null;
        }

        Map<?, ?> rawProps = opMap.get("props") instanceof Map<?, ?> map ? map : Map.of();
        List<String> extractedChildren = null;
        if (rawProps.get("children") instanceof List<?> propChildren) {
            extractedChildren = sanitizeChildrenList(propChildren, id);
        }

        Map<String, Object> cleanProps = sanitizeNodeProps(rawProps, compType, quotes, commitReady, referencedSkuIds);
        if (cleanProps == null) {
            return null;
        }

        List<String> rawChildren = null;
        if (opMap.get("children") instanceof List<?> topChildren) {
            rawChildren = sanitizeChildrenList(topChildren, id);
        } else if (extractedChildren != null) {
            rawChildren = extractedChildren;
        } else {
            rawChildren = List.of();
        }

        List<String> boundedChildren = applyDepthGuardToChildren(id, currentDepth, rawChildren);
        knownNodeIds.add(id);
        linkParentChildren(id, boundedChildren);

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("op", "upsert_node");
        out.put("id", id);
        out.put("type", compType);
        out.put("props", Collections.unmodifiableMap(cleanProps));
        out.put("children", Collections.unmodifiableList(boundedChildren));
        return out;
    }

    private Map<String, Object> sanitizePatchProps(Map<?, ?> opMap, Map<String, AuthoritativeQuote> quotes, boolean commitReady, Set<String> referencedSkuIds) {
        String id = asValidNodeId(opMap.get("id"));
        if (id == null || overDepthBlockedIds.contains(id)) return null;
        if (!(opMap.get("props") instanceof Map<?, ?> rawProps) || containsForbiddenKey(rawProps)) return null;

        List<String> extractedChildren = null;
        if (rawProps.get("children") instanceof List<?> propChildren) {
            extractedChildren = sanitizeChildrenList(propChildren, id);
        }

        Map<String, Object> cleanProps = sanitizeNodeProps(rawProps, null, quotes, commitReady, referencedSkuIds);
        if (cleanProps == null) return null;

        if (extractedChildren != null) {
            int depth = computeNodeDepth(id);
            List<String> bounded = applyDepthGuardToChildren(id, depth, extractedChildren);
            linkParentChildren(id, bounded);
            cleanProps.put("children", Collections.unmodifiableList(bounded));
        }

        if (cleanProps.isEmpty()) return null;

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("op", "patch_props");
        out.put("id", id);
        out.put("props", Collections.unmodifiableMap(cleanProps));
        return out;
    }

    private Map<String, Object> sanitizeNodeProps(
        Map<?, ?> rawProps,
        String compType,
        Map<String, AuthoritativeQuote> quotes,
        boolean commitReady,
        Set<String> referencedSkuIds
    ) {
        if (containsForbiddenKey(rawProps)) {
            // 仅剔除非法原型污染键，保留其余安全属性继续校验
        }
        Map<String, Object> clean = new LinkedHashMap<>();
        for (Map.Entry<?, ?> entry : rawProps.entrySet()) {
            if (!(entry.getKey() instanceof String rawKey)) continue;
            String key = rawKey.trim();
            if (FORBIDDEN_KEYS.contains(key)) continue;
            if (!PROP_KEY_PATTERN.matcher(key).matches()) continue;
            String lowKey = key.toLowerCase(Locale.ROOT);
            if (STRIPPED_AUTHORITY_PROPS.contains(key) || STRIPPED_AUTHORITY_NORMALIZED.contains(lowKey)) {
                continue;
            }
            if ("children".equals(key)) continue;

            if (clean.size() >= maxProps) {
                break;
            }

            Object rawVal = entry.getValue();
            if (ACTION_PROP_KEYS.contains(lowKey)) {
                Object safeAct = sanitizeActionValue(rawVal, commitReady, quotes, referencedSkuIds);
                if (safeAct != null) {
                    clean.put(key, safeAct);
                }
                continue;
            }
            if (URL_PROP_KEYS.contains(lowKey)) {
                if (rawVal instanceof String strUrl && isSafeUrl(strUrl)) {
                    String trimmed = strUrl.trim();
                    clean.put(key, trimmed.length() <= maxStringLen ? trimmed : trimmed.substring(0, maxStringLen));
                }
                continue;
            }
            if (("sku".equals(lowKey) || "skuref".equals(lowKey) || "skuid".equals(lowKey)) && rawVal instanceof String rawSku) {
                String skuId = extractSkuId(rawSku);
                if (skuId == null || !quotes.containsKey(skuId)) {
                    if ("ProductCard".equals(compType)) {
                        return null;
                    }
                    continue;
                }
                referencedSkuIds.add(skuId);
                clean.put(key, "skuref".equals(lowKey) ? "sku:" + skuId : skuId);
                continue;
            }
            if ("skurefs".equals(lowKey) && rawVal instanceof List<?> rawRefs) {
                List<String> safeRefs = new ArrayList<>();
                for (Object item : rawRefs) {
                    if (safeRefs.size() >= MAX_LIST_ITEMS) break;
                    if (item instanceof String s) {
                        String skuId = extractSkuId(s);
                        if (skuId != null && quotes.containsKey(skuId)) {
                            referencedSkuIds.add(skuId);
                            safeRefs.add("sku:" + skuId);
                        }
                    }
                }
                clean.put(key, Collections.unmodifiableList(safeRefs));
                continue;
            }

            Object safeVal = sanitizeNestedValue(rawVal, 0, commitReady, quotes, referencedSkuIds, true);
            if (safeVal != null) {
                clean.put(key, safeVal);
            }
        }
        return clean;
    }

    private Object sanitizeActionValue(Object rawVal, boolean commitReady, Map<String, AuthoritativeQuote> quotes, Set<String> referencedSkuIds) {
        if (rawVal instanceof String strAct) {
            String act = strAct.trim();
            if (!ALLOWED_ACTIONS.contains(act)) return null;
            if (!commitReady && ("confirm_proposal".equals(act) || "reject_proposal".equals(act))) {
                return null;
            }
            return act;
        }
        if (rawVal instanceof Map<?, ?> mapAct) {
            if (containsForbiddenKey(mapAct)) return null;
            Object rawType = mapAct.get("type") != null ? mapAct.get("type") : mapAct.get("action") != null ? mapAct.get("action") : mapAct.get("name");
            if (!(rawType instanceof String typeStr)) return null;
            String act = typeStr.trim();
            if (!ALLOWED_ACTIONS.contains(act)) return null;
            Object cleaned = sanitizeNestedValue(mapAct, 0, commitReady, quotes, referencedSkuIds, true);
            if (!(cleaned instanceof Map<?, ?> cleanedMap)) return null;
            @SuppressWarnings("unchecked")
            Map<String, Object> copy = new LinkedHashMap<>((Map<String, Object>) cleanedMap);
            if ("confirm_proposal".equals(act) && !commitReady) {
                copy.put("disabled", true);
            }
            return Collections.unmodifiableMap(copy);
        }
        if (rawVal instanceof List<?> listAct) {
            List<Object> safeList = new ArrayList<>();
            for (Object item : listAct) {
                if (safeList.size() >= MAX_LIST_ITEMS) break;
                Object safeItem = sanitizeActionValue(item, commitReady, quotes, referencedSkuIds);
                if (safeItem != null) {
                    safeList.add(safeItem);
                }
            }
            return safeList.isEmpty() ? null : Collections.unmodifiableList(safeList);
        }
        return null;
    }

    private Object sanitizeNestedValue(
        Object value,
        int depth,
        boolean commitReady,
        Map<String, AuthoritativeQuote> quotes,
        Set<String> referencedSkuIds,
        boolean stripAuthorityProps
    ) {
        if (depth > MAX_NESTED_DEPTH || value == null) return null;
        if (value instanceof Boolean) return value;
        if (value instanceof Integer || value instanceof Long) return value;
        if (value instanceof Double d) return Double.isFinite(d) ? d : null;
        if (value instanceof Float f) return Float.isFinite(f) ? f : null;
        if (value instanceof Number n) return n;
        if (value instanceof String s) return sanitizeTextString(s);
        if (value instanceof List<?> list) {
            List<Object> out = new ArrayList<>();
            for (Object item : list) {
                if (out.size() >= MAX_LIST_ITEMS) break;
                Object sv = sanitizeNestedValue(item, depth + 1, commitReady, quotes, referencedSkuIds, stripAuthorityProps);
                if (sv != null) out.add(sv);
            }
            return Collections.unmodifiableList(out);
        }
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> out = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!(entry.getKey() instanceof String rawKey)) continue;
                String key = rawKey.trim();
                if (FORBIDDEN_KEYS.contains(key)) continue;
                if (!PROP_KEY_PATTERN.matcher(key).matches()) continue;
                String lowKey = key.toLowerCase(Locale.ROOT);
                if (stripAuthorityProps && (STRIPPED_AUTHORITY_PROPS.contains(key) || STRIPPED_AUTHORITY_NORMALIZED.contains(lowKey))) {
                    continue;
                }
                if (out.size() >= maxProps) break;

                Object rawV = entry.getValue();
                if (ACTION_PROP_KEYS.contains(lowKey)) {
                    Object safeAct = sanitizeActionValue(rawV, commitReady, quotes, referencedSkuIds);
                    if (safeAct != null) out.put(key, safeAct);
                    continue;
                }
                if (URL_PROP_KEYS.contains(lowKey)) {
                    if (rawV instanceof String strUrl && isSafeUrl(strUrl)) {
                        String trimmed = strUrl.trim();
                        out.put(key, trimmed.length() <= maxStringLen ? trimmed : trimmed.substring(0, maxStringLen));
                    }
                    continue;
                }
                if (("skuref".equals(lowKey) || "skuid".equals(lowKey)) && rawV instanceof String rawSku) {
                    String skuId = extractSkuId(rawSku);
                    if (skuId != null && quotes.containsKey(skuId)) {
                        referencedSkuIds.add(skuId);
                        out.put(key, "skuref".equals(lowKey) ? "sku:" + skuId : skuId);
                    }
                    continue;
                }
                Object sv = sanitizeNestedValue(rawV, depth + 1, commitReady, quotes, referencedSkuIds, stripAuthorityProps);
                if (sv != null) out.put(key, sv);
            }
            return Collections.unmodifiableMap(out);
        }
        return null;
    }

    private String sanitizeTextString(String value) {
        if (value == null) return null;
        if (DISALLOWED_CONTROL_PATTERN.matcher(value).find()) {
            return null;
        }
        if (XSS_DETECT_PATTERN.matcher(value).find()) {
            return null;
        }
        if (SENSITIVE_DIAGNOSTIC_PATTERN.matcher(value).find() || PII_DETECT_PATTERN.matcher(value).find()) {
            lastPatchBlockedSensitive = true;
            return null;
        }
        if (!value.isBlank() && !ShoppingAnswerPolicy.isSafeNaturalAnswer(value)) {
            lastPatchBlockedSensitive = true;
            return null;
        }
        return value.length() <= maxStringLen ? value : value.substring(0, maxStringLen);
    }

    private List<String> sanitizeChildrenList(List<?> rawChildren, String parentId) {
        List<String> out = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        int cap = Math.min(maxNodes, MAX_CHILDREN_PER_NODE);
        for (Object item : rawChildren) {
            if (out.size() >= cap) break;
            if (!(item instanceof String rawCid)) continue;
            String cid = asValidNodeId(rawCid);
            if (cid == null || cid.equals(parentId) || !seen.add(cid)) continue;
            out.add(cid);
        }
        return out;
    }

    private List<String> applyDepthGuardToChildren(String parentId, int parentDepth, List<String> candidates) {
        if (candidates.isEmpty()) return List.of();
        if (parentDepth >= maxDepth) {
            overDepthBlockedIds.addAll(candidates);
            return List.of();
        }
        Map<String, Integer> heightMemo = new HashMap<>();
        List<String> allowed = new ArrayList<>(candidates.size());
        for (String cid : candidates) {
            // 严格单父树不变量：禁止多父菱形 DAG 造成指数级遍历 DoS 或前端 DOM 爆炸。
            Set<String> existingParents = parentsByNode.get(cid);
            if (existingParents != null && !existingParents.isEmpty() && !(existingParents.size() == 1 && existingParents.contains(parentId))) {
                continue;
            }
            if (wouldCreateCycle(parentId, cid)) continue;
            int childSubtreeHeight = measureSubtreeHeight(cid, new HashSet<>(), heightMemo);
            if (parentDepth + childSubtreeHeight > maxDepth) {
                overDepthBlockedIds.add(cid);
                continue;
            }
            allowed.add(cid);
        }
        return allowed;
    }

    private int computeNodeDepth(String targetId) {
        int maxAncestorDepth = 1;
        Set<String> visited = new HashSet<>();
        Deque<String> stack = new ArrayDeque<>();
        stack.push(targetId);
        // 反向沿已知父链路向上估算距根或顶层祖先的深度
        Map<String, Integer> dist = new HashMap<>();
        dist.put(targetId, 1);
        while (!stack.isEmpty()) {
            String cur = stack.pop();
            int curDist = dist.getOrDefault(cur, 1);
            if (curDist > maxAncestorDepth) {
                maxAncestorDepth = curDist;
            }
            if (!visited.add(cur) || curDist > maxDepth + 2) continue;
            for (String parent : parentsByNode.getOrDefault(cur, Set.of())) {
                int nextDist = curDist + 1;
                if (nextDist > dist.getOrDefault(parent, 0)) {
                    dist.put(parent, nextDist);
                    stack.push(parent);
                }
            }
        }
        return maxAncestorDepth;
    }

    private int measureSubtreeHeight(String nodeId, Set<String> visiting, Map<String, Integer> memo) {
        Integer cached = memo.get(nodeId);
        if (cached != null) return cached;
        if (!visiting.add(nodeId)) return 1;
        int best = 1;
        for (String cid : childrenByNode.getOrDefault(nodeId, List.of())) {
            best = Math.max(best, 1 + measureSubtreeHeight(cid, visiting, memo));
        }
        visiting.remove(nodeId);
        memo.put(nodeId, best);
        return best;
    }

    private boolean wouldCreateCycle(String parentId, String childId) {
        if (parentId.equals(childId)) return true;
        Set<String> visited = new HashSet<>();
        Deque<String> q = new ArrayDeque<>();
        q.add(childId);
        while (!q.isEmpty()) {
            String cur = q.poll();
            if (parentId.equals(cur)) return true;
            if (!visited.add(cur)) continue;
            q.addAll(childrenByNode.getOrDefault(cur, List.of()));
        }
        return false;
    }

    private void linkParentChildren(String parentId, List<String> newChildren) {
        List<String> previous = childrenByNode.put(parentId, List.copyOf(newChildren));
        if (previous != null) {
            for (String oldChild : previous) {
                Set<String> parents = parentsByNode.get(oldChild);
                if (parents != null) parents.remove(parentId);
            }
        }
        for (String child : newChildren) {
            parentsByNode.computeIfAbsent(child, k -> new HashSet<>()).add(parentId);
        }
    }

    private void removeTrackedNode(String id) {
        knownNodeIds.remove(id);
        overDepthBlockedIds.remove(id);
        if (id.equals(rootId)) rootId = null;
        List<String> oldChildren = childrenByNode.remove(id);
        if (oldChildren != null) {
            for (String cid : oldChildren) {
                Set<String> parents = parentsByNode.get(cid);
                if (parents != null) parents.remove(id);
            }
        }
        Set<String> oldParents = parentsByNode.remove(id);
        if (oldParents != null) {
            for (String pid : oldParents) {
                List<String> siblings = childrenByNode.get(pid);
                if (siblings != null) {
                    childrenByNode.put(
                        pid,
                        siblings
                            .stream()
                            .filter(c -> !id.equals(c))
                            .toList()
                    );
                }
            }
        }
    }

    private Map<String, Object> buildAuthoritativeSkuValue(AuthoritativeQuote quote) {
        Map<String, Object> val = new LinkedHashMap<>();
        val.put("skuId", quote.skuId());
        if (quote.productId() != null && !quote.productId().isBlank()) {
            val.put("productId", quote.productId());
        }
        val.put("merchantId", quote.merchantId());
        if (quote.merchantName() != null && !quote.merchantName().isBlank()) {
            String cleanMerchant = sanitizeTextString(quote.merchantName());
            if (cleanMerchant != null) val.put("merchantName", cleanMerchant);
        }
        val.put("title", safeBoundedText(quote.title(), 200));
        val.put("specKey", safeBoundedText(quote.specKey(), 200));
        val.put("priceCent", quote.priceCent());
        val.put("quoteVersion", quote.quoteVersion());
        val.put("available", quote.available());
        val.put("imageUrl", isSafeUrl(quote.imageUrl()) ? quote.imageUrl().trim() : "");
        if (!quote.attributes().isEmpty()) {
            Map<String, String> cleanAttrs = new LinkedHashMap<>();
            quote.attributes().forEach((k, v) -> {
                if (k != null && !FORBIDDEN_KEYS.contains(k) && PROP_KEY_PATTERN.matcher(k).matches() && v != null) {
                    String cv = sanitizeTextString(v);
                    if (cv != null) cleanAttrs.put(k, cv);
                }
            });
            if (!cleanAttrs.isEmpty()) val.put("attributes", Collections.unmodifiableMap(cleanAttrs));
        }
        return Collections.unmodifiableMap(val);
    }

    private Map<String, Object> buildAuthoritativeProposalValue(
        String surfaceId,
        int revision,
        Object rawValue,
        Map<String, AuthoritativeQuote> quotes,
        ProposalVO verifiedProposal,
        boolean commitReady
    ) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("surfaceId", surfaceId);
        out.put("revision", revision);
        out.put("commitReady", commitReady);

        if (commitReady && verifiedProposal != null) {
            out.put("proposalId", verifiedProposal.id());
            out.put("status", verifiedProposal.status());
            if (verifiedProposal.expiresAt() != null) {
                out.put("expiresAt", verifiedProposal.expiresAt().toString());
            }
            long totalCent = 0L;
            List<Map<String, Object>> itemRows = new ArrayList<>();
            for (ProposalItemVO item : verifiedProposal.items()) {
                if (item == null) continue;
                long unitPrice = item.priceCent();
                AuthoritativeQuote live = quotes.get(item.skuId());
                if (live != null && live.priceCent() > 0) {
                    unitPrice = live.priceCent();
                }
                totalCent += unitPrice * item.quantity();
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("skuId", item.skuId());
                row.put("quantity", item.quantity());
                row.put("priceCent", unitPrice);
                row.put("quoteVersion", item.quoteVersion());
                if (item.reason() != null && !item.reason().isBlank()) {
                    String cleanReason = sanitizeTextString(item.reason());
                    if (cleanReason != null) row.put("reason", cleanReason);
                }
                itemRows.add(Collections.unmodifiableMap(row));
            }
            out.put("totalCent", totalCent);
            out.put("recommendations", Collections.unmodifiableList(itemRows));
            return Collections.unmodifiableMap(out);
        }

        // 流式阶段仅透传非交易类安全字段（如 budgetCent），禁止沿用模型伪造的 commitReady / status / totalCent
        if (rawValue instanceof Map<?, ?> rawMap && rawMap.get("budgetCent") instanceof Number budgetNum) {
            long budget = budgetNum.longValue();
            if (budget > 0 && budget <= 100_000_000L) {
                out.put("budgetCent", budget);
            }
        }
        return Collections.unmodifiableMap(out);
    }

    private Map<String, Object> upsertNodeOp(String id, String type, Map<String, Object> props, List<String> children) {
        Map<String, Object> op = new LinkedHashMap<>();
        op.put("op", "upsert_node");
        op.put("id", id);
        op.put("type", type);
        op.put("props", props);
        op.put("children", children);
        return op;
    }

    private String sanitizeSurfaceId(String raw) {
        if (raw == null || raw.isBlank() || hasAnyControlChar(raw)) return "default";
        String trimmed = raw.trim();
        return SURFACE_ID_PATTERN.matcher(trimmed).matches() ? trimmed : "default";
    }

    private String sanitizeDataPath(String rawPath) {
        if (rawPath == null || rawPath.isBlank()) return null;
        String trimmed = rawPath.trim();
        if (trimmed.length() > MAX_PATH_LEN || FORBIDDEN_KEYS.contains(trimmed)) return null;
        if (hasAnyControlChar(trimmed) || DISALLOWED_CONTROL_PATTERN.matcher(trimmed).find()) return null;
        if (XSS_DETECT_PATTERN.matcher(trimmed).find() || SENSITIVE_DIAGNOSTIC_PATTERN.matcher(trimmed).find()) return null;
        return trimmed;
    }

    private String safeBoundedText(String value, int limit) {
        if (value == null) return "";
        String cleaned = DISALLOWED_CONTROL_PATTERN.matcher(value).replaceAll("").trim();
        if (XSS_DETECT_PATTERN.matcher(cleaned).find() || SENSITIVE_DIAGNOSTIC_PATTERN.matcher(cleaned).find()) {
            return "";
        }
        return cleaned.length() <= limit ? cleaned : cleaned.substring(0, limit);
    }

    private static String extractSkuId(String raw) {
        if (raw == null || raw.isBlank()) return null;
        String s = raw.trim();
        if (s.startsWith("$sku:")) s = s.substring(5);
        else if (s.startsWith("sku:")) s = s.substring(4);
        else if (s.startsWith("$")) s = s.substring(1);
        return SKU_ID_PATTERN.matcher(s).matches() ? s : null;
    }

    private static String asValidNodeId(Object raw) {
        if (!(raw instanceof String s)) return null;
        String trimmed = s.trim();
        if (FORBIDDEN_KEYS.contains(trimmed) || hasAnyControlChar(trimmed)) return null;
        return NODE_ID_PATTERN.matcher(trimmed).matches() ? trimmed : null;
    }

    private static boolean containsForbiddenKey(Map<?, ?> map) {
        for (Object key : map.keySet()) {
            if (key instanceof String s && FORBIDDEN_KEYS.contains(s.trim())) {
                return true;
            }
        }
        return false;
    }

    private static String asString(Object raw) {
        return raw instanceof String s ? s : null;
    }

    private static int asInt(Object raw, int fallback) {
        return raw instanceof Number n ? n.intValue() : fallback;
    }

    private static boolean hasAnyControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
