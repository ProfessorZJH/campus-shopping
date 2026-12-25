package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Campus Buyer Agent v5 真相先锁（Draft-First, Narrate-Second）领域组装与复验策略：
 * 1. 复核每款候选 SKU 在售状态、实时库存、单品数量、单提案上限（<=10 SKU / <=50 件）与防溢出预算上限；
 * 2. 任意一项不满足时返回逐项结构化拒绝明细（供模型在开讲正文前自愈重搜）；
 * 3. 全量通过后分配确定性 1-based 槽位与不可变 draftHash，确保正文、卡片、Intelligent UI 与落库提案唯一事实源一致。
 */
public final class ArtifactDraftAssembler {

    private static final int MAX_TITLE_CHARS = 60;
    private static final int MAX_BADGE_CHARS = 12;
    private static final int MAX_REASON_CHARS = 120;
    private static final int MAX_COMPARE_DIMS = 6;
    private static final int MAX_DIM_CHARS = 24;

    private static final Pattern DISALLOWED_CONTROL = Pattern.compile("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]");
    private static final Pattern UNSAFE_MARKUP = Pattern.compile("(?is)<\\s*/?\\s*(?:script|iframe|object|embed|style|svg|img|a)\\b|javascript:|on\\w+\\s*=");
    private static final Pattern FAKE_EXECUTION = Pattern.compile("已下单|已付款|已支付|已扣款|已退款|已自动加购|已完成下单");
    private static final Pattern BADGE_CURRENCY = Pattern.compile("(?i)[¥￥$€£]\\s*\\d|\\d+(?:\\.\\d+)?\\s*(?:元|块|毛|角|分|rmb|cny)");

    public record RequestedDraftItem(String skuId, int quantity, String badge, String reason) {}

    public record Rejection(String skuId, String code, String message) {}

    public record VerifiedSlot(int slot, ProposalItemVO item, long availableStock, String badge, String reason) {}

    public record VerificationOutcome(
        boolean locked,
        String draftHash,
        long totalCent,
        Long budgetCent,
        Long remainingBudgetCent,
        boolean sameStore,
        List<VerifiedSlot> slots,
        List<Rejection> rejections
    ) {}

    private ArtifactDraftAssembler() {}

    /**
     * 严格复验推荐草稿清单；若存在任何不合法/缺货/超预算项则拒绝锁定并返回精确反馈，
     * 通过后复用 RecommendationPolicy.select 再次兜底校验并生成确定性槽位与 draftHash。
     */
    public static VerificationOutcome verifyAndLock(
        List<RequestedDraftItem> requested,
        List<ProposalItemVO> liveQuotes,
        Map<String, Long> liveAvailable,
        Long budgetCent
    ) {
        if (requested == null || requested.isEmpty()) {
            return new VerificationOutcome(
                false,
                "",
                0L,
                budgetCent,
                budgetCent,
                true,
                List.of(),
                List.of(new Rejection("", "EMPTY_DRAFT", "推荐草稿至少包含 1 款在售商品"))
            );
        }
        if (budgetCent != null && budgetCent <= 0L) {
            return new VerificationOutcome(
                false,
                "",
                0L,
                budgetCent,
                0L,
                true,
                List.of(),
                List.of(new Rejection("", "INVALID_BUDGET", "预算上限必须大于 0 分"))
            );
        }

        Map<String, ProposalItemVO> quoteBySku = new HashMap<>();
        if (liveQuotes != null) {
            for (ProposalItemVO q : liveQuotes) {
                if (q != null && q.skuId() != null) {
                    quoteBySku.put(q.skuId(), q);
                }
            }
        }

        List<Rejection> rejections = new ArrayList<>();
        List<AiRecommendationVO> candidateRecs = new ArrayList<>();
        Map<String, String> badgeBySku = new HashMap<>();
        Set<String> seen = new HashSet<>();
        long runningTotal = 0L;
        int runningQty = 0;

        for (RequestedDraftItem req : requested) {
            if (req == null || req.skuId() == null || req.skuId().isBlank()) {
                rejections.add(new Rejection("", "INVALID_SKU", "存在空 SKU 编号"));
                continue;
            }
            String skuId = req.skuId().trim();
            if (!seen.add(skuId)) {
                rejections.add(new Rejection(skuId, "DUPLICATE_SKU", "同一方案中 SKU 重复"));
                continue;
            }
            if (candidateRecs.size() >= RecommendationPolicy.MAX_PROPOSAL_SKUS) {
                rejections.add(new Rejection(skuId, "PROPOSAL_SKU_LIMIT", "单方案最多包含 10 款不同 SKU"));
                continue;
            }
            if (req.quantity() < RecommendationPolicy.MIN_SKU_QUANTITY || req.quantity() > RecommendationPolicy.MAX_SKU_QUANTITY) {
                rejections.add(new Rejection(skuId, "INVALID_QUANTITY", "单品数量须在 1 至 99 之间"));
                continue;
            }
            ProposalItemVO quote = quoteBySku.get(skuId);
            if (quote == null || quote.merchantId() == null || quote.merchantId().isBlank() || quote.priceCent() <= 0L || quote.quoteVersion() < 0L) {
                rejections.add(new Rejection(skuId, "UNAVAILABLE_OR_OFFLINE", "商品已下架、非在售或门店暂未营业"));
                continue;
            }
            long avail = liveAvailable == null ? 0L : liveAvailable.getOrDefault(skuId, 0L);
            if (avail <= 0L) {
                rejections.add(new Rejection(skuId, "OUT_OF_STOCK", "商品当前已售罄，请重搜替代品"));
                continue;
            }
            if (avail < req.quantity()) {
                rejections.add(new Rejection(skuId, "INSUFFICIENT_STOCK", "实时可售库存仅剩 " + avail + " 件，不足请求数量 " + req.quantity()));
                continue;
            }
            if (runningQty + req.quantity() > RecommendationPolicy.MAX_PROPOSAL_TOTAL_QTY) {
                rejections.add(new Rejection(skuId, "PROPOSAL_QTY_LIMIT", "单方案商品总件数不能超过 50 件"));
                continue;
            }
            long lineTotal;
            long nextTotal;
            try {
                lineTotal = Math.multiplyExact(quote.priceCent(), (long) req.quantity());
                nextTotal = Math.addExact(runningTotal, lineTotal);
            } catch (ArithmeticException ex) {
                rejections.add(new Rejection(skuId, "PRICE_OVERFLOW", "金额计算溢出"));
                continue;
            }
            if (budgetCent != null && nextTotal > budgetCent) {
                rejections.add(new Rejection(skuId, "EXCEEDS_BUDGET", "加入该商品后合计 " + formatYuan(nextTotal) + " 超出预算上限 " + formatYuan(budgetCent)));
                continue;
            }
            runningTotal = nextTotal;
            runningQty += req.quantity();
            String safeReason = sanitizeReason(req.reason(), quote.specKey());
            badgeBySku.put(skuId, sanitizeBadge(req.badge()));
            candidateRecs.add(new AiRecommendationVO(skuId, req.quantity(), safeReason));
        }

        if (!rejections.isEmpty()) {
            return new VerificationOutcome(
                false,
                "",
                runningTotal,
                budgetCent,
                budgetCent == null ? null : Math.max(0L, budgetCent - runningTotal),
                false,
                List.of(),
                List.copyOf(rejections)
            );
        }

        // 双重保险：复用既有的 6 条交易护栏 RecommendationPolicy.select 复验
        List<ProposalItemVO> selected = RecommendationPolicy.select(candidateRecs, liveQuotes, liveAvailable, budgetCent);
        if (selected.size() != candidateRecs.size()) {
            return new VerificationOutcome(
                false,
                "",
                runningTotal,
                budgetCent,
                null,
                false,
                List.of(),
                List.of(new Rejection("", "POLICY_REJECTED", "草稿未通过交易护栏复验，请重新核对库存与预算"))
            );
        }

        List<VerifiedSlot> slots = new ArrayList<>(selected.size());
        Set<String> merchants = new HashSet<>();
        long verifiedTotal = 0L;
        for (int i = 0; i < selected.size(); i++) {
            ProposalItemVO item = selected.get(i);
            verifiedTotal = Math.addExact(verifiedTotal, Math.multiplyExact(item.priceCent(), (long) item.quantity()));
            merchants.add(item.merchantId());
            long avail = liveAvailable == null ? 0L : liveAvailable.getOrDefault(item.skuId(), 0L);
            slots.add(new VerifiedSlot(i + 1, item, avail, badgeBySku.getOrDefault(item.skuId(), ""), item.reason()));
        }
        String draftHash = computeDraftHash(slots, budgetCent);
        Long remaining = budgetCent == null ? null : Math.max(0L, budgetCent - verifiedTotal);
        return new VerificationOutcome(true, draftHash, verifiedTotal, budgetCent, remaining, merchants.size() <= 1, List.copyOf(slots), List.of());
    }

    public static String sanitizeTitle(String raw, String fallback) {
        String cleaned = cleanCopy(raw, MAX_TITLE_CHARS);
        return cleaned.isEmpty() ? fallback : cleaned;
    }

    public static String sanitizeBadge(String raw) {
        String cleaned = cleanCopy(raw, MAX_BADGE_CHARS);
        if (cleaned.isEmpty() || BADGE_CURRENCY.matcher(cleaned).find() || FAKE_EXECUTION.matcher(cleaned).find()) {
            return "";
        }
        return cleaned;
    }

    public static String sanitizeReason(String raw, String specKey) {
        String cleaned = cleanCopy(raw, MAX_REASON_CHARS);
        if (cleaned.length() < 2 || FAKE_EXECUTION.matcher(cleaned).find()) {
            String spec = specKey == null || specKey.isBlank() ? "现货规格" : specKey.trim();
            return "规格：" + spec + "；实时价格与库存已核验";
        }
        return cleaned;
    }

    public static List<String> sanitizeCompareDims(List<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        List<String> out = new ArrayList<>(Math.min(MAX_COMPARE_DIMS, raw.size()));
        Set<String> seen = new HashSet<>();
        for (String d : raw) {
            if (out.size() >= MAX_COMPARE_DIMS) break;
            String cleaned = cleanCopy(d, MAX_DIM_CHARS);
            if (!cleaned.isEmpty() && seen.add(cleaned)) {
                out.add(cleaned);
            }
        }
        return List.copyOf(out);
    }

    public static String formatYuan(long cent) {
        return cent % 100L == 0L ? "¥" + cent / 100L : String.format("¥%.2f", cent / 100.0);
    }

    private static String cleanCopy(String raw, int maxChars) {
        if (raw == null || raw.isBlank()) return "";
        String cleaned = DISALLOWED_CONTROL.matcher(raw).replaceAll("").trim().replaceAll("\\s+", " ");
        if (cleaned.isEmpty() || UNSAFE_MARKUP.matcher(cleaned).find()) return "";
        return cleaned.length() <= maxChars ? cleaned : cleaned.substring(0, maxChars).trim();
    }

    private static String computeDraftHash(List<VerifiedSlot> slots, Long budgetCent) {
        StringBuilder sb = new StringBuilder("draft-v5|");
        sb.append(budgetCent == null ? "none" : budgetCent);
        for (VerifiedSlot slot : slots) {
            ProposalItemVO it = slot.item();
            sb.append('|')
                .append(slot.slot())
                .append(':')
                .append(it.skuId())
                .append(':')
                .append(it.quantity())
                .append(':')
                .append(it.priceCent())
                .append(':')
                .append(it.quoteVersion());
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(sb.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
    }
}
