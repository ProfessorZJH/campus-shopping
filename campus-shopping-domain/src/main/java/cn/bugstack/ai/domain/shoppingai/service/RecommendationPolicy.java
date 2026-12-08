package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** 导购纯规则（ADR-02）：排名融合、跨商品规格配额与 6 条零 NLP 正则结构化交易护栏（在售/去重/数量库存/单提案上限/预算实算/权威快照）。 */
public final class RecommendationPolicy {

    public static final int MIN_SKU_QUANTITY = 1;
    public static final int MAX_SKU_QUANTITY = 99;
    public static final int MAX_PROPOSAL_SKUS = 10;
    public static final int MAX_PROPOSAL_TOTAL_QTY = 50;

    private RecommendationPolicy() {}

    public static List<String> fuse(List<String> lexical, List<String> semantic) {
        Map<String, Integer> ranks = new HashMap<>();
        for (int i = 0; i < semantic.size(); i++) ranks.putIfAbsent(semantic.get(i), i + 1);
        return fuse(lexical, ranks);
    }

    public static List<String> fuse(List<String> lexical, Map<String, Integer> semanticRanks) {
        Map<String, Double> scores = new HashMap<>();
        Set<String> seen = new HashSet<>();
        for (int rank = 0; rank < lexical.size(); rank++) {
            String id = lexical.get(rank);
            if (seen.add(id)) scores.merge(id, 1.0 / (61 + rank), Double::sum);
        }
        for (var entry : semanticRanks.entrySet()) {
            if (entry.getValue() >= 1) scores.merge(entry.getKey(), 1.0 / (60 + entry.getValue()), Double::sum);
        }
        return scores
            .entrySet()
            .stream()
            .sorted(Comparator.<Map.Entry<String, Double>>comparingDouble(Map.Entry::getValue).reversed().thenComparing(Map.Entry::getKey))
            .limit(200)
            .map(Map.Entry::getKey)
            .toList();
    }

    public static List<String> sampleSkus(List<List<String>> products) {
        List<String> result = new ArrayList<>();
        for (int position = 0; position < 20 && result.size() < 300; position++) {
            for (var skus : products) {
                if (position < skus.size()) result.add(skus.get(position));
                if (result.size() == 300) break;
            }
        }
        return List.copyOf(result);
    }

    public static List<ProposalItemVO> select(List<AiRecommendationVO> recommendations, List<ProposalItemVO> quotes, Map<String, Long> available) {
        return select(recommendations, quotes, available, null);
    }

    /**
     * ADR-02 零 NLP 正则结构化交易护栏：
     * 1. SKU 必须存在于 Java 实时可售报价快照（上架/活跃/正常营业商户、正价且非负 quoteVersion）；
     * 2. SKU 严格去重；
     * 3. 单品数量锁定 1..99 且不超过实时可售库存；
     * 4. 单提案结构上限：至多 10 个不同 SKU、总件数至多 50 件（废除旧单品截断，完整支持多品组合提案）；
     * 5. 若提供显式结构化 budgetMaxCent，以 MySQL 实时单价防溢出重算累计总价不得超预算；
     * 6. 价格、版本、商户归属与商品元数据全部回填 Java 权威快照，绝不信任模型返回值。
     */
    public static List<ProposalItemVO> select(
        List<AiRecommendationVO> recommendations,
        List<ProposalItemVO> quotes,
        Map<String, Long> available,
        Long budgetMaxCent
    ) {
        if (recommendations == null || recommendations.isEmpty() || quotes == null || quotes.isEmpty()) return List.of();
        if (budgetMaxCent != null && budgetMaxCent < 0L) return List.of();
        Map<String, ProposalItemVO> allowed = new HashMap<>();
        for (ProposalItemVO quote : quotes) {
            if (quote != null && quote.skuId() != null) allowed.put(quote.skuId(), quote);
        }
        List<ProposalItemVO> result = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        long spent = 0L;
        int totalQuantity = 0;
        for (AiRecommendationVO recommendation : recommendations) {
            if (result.size() >= MAX_PROPOSAL_SKUS) break;
            if (recommendation == null || recommendation.skuId() == null) continue;
            ProposalItemVO quote = allowed.get(recommendation.skuId());
            int qty = recommendation.quantity();
            if (
                quote == null ||
                quote.merchantId() == null ||
                quote.merchantId().isBlank() ||
                quote.priceCent() <= 0L ||
                quote.quoteVersion() < 0L ||
                seen.contains(quote.skuId()) ||
                qty < MIN_SKU_QUANTITY ||
                qty > MAX_SKU_QUANTITY ||
                totalQuantity + qty > MAX_PROPOSAL_TOTAL_QTY ||
                available == null ||
                available.getOrDefault(quote.skuId(), 0L) < qty
            ) continue;
            long nextSpent = spent;
            if (budgetMaxCent != null) {
                try {
                    long lineTotal = Math.multiplyExact(quote.priceCent(), (long) qty);
                    nextSpent = Math.addExact(spent, lineTotal);
                } catch (ArithmeticException overflow) {
                    continue;
                }
                if (nextSpent > budgetMaxCent) continue;
            }
            seen.add(quote.skuId());
            spent = nextSpent;
            totalQuantity += qty;
            result.add(
                new ProposalItemVO(
                    quote.skuId(),
                    quote.merchantId(),
                    quote.title(),
                    quote.specKey(),
                    quote.priceCent(),
                    quote.quoteVersion(),
                    qty,
                    quote.imageUrl(),
                    quote.productId(),
                    cleanReason(recommendation.reason())
                )
            );
        }
        return List.copyOf(result);
    }

    private static String cleanReason(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String trimmed = raw.trim();
        return trimmed.length() <= 120 ? trimmed : trimmed.substring(0, 120);
    }
}
