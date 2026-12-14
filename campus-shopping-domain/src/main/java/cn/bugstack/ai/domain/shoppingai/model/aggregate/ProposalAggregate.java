package cn.bugstack.ai.domain.shoppingai.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

/** 建议确认幂等状态；已确认结果可重放，但不能更换选择再次加购。 */
public final class ProposalAggregate {

    private final ProposalVO original;
    private final String owner;
    private final Instant expiresAt;
    private ProposalStatusEnumVO status;
    private String selectionHash;

    /** 从完整提案快照恢复领域身份和冻结的商品选择范围。 */
    public ProposalAggregate(ProposalVO proposal) {
        this.original = Objects.requireNonNull(proposal);
        this.owner = Objects.requireNonNull(proposal.userId());
        this.expiresAt = Objects.requireNonNull(proposal.expiresAt());
        this.status = proposal.state();
        this.selectionHash = proposal.selectionHash();
    }

    /** 创建身份、归属和冻结商品快照统一在领域入口建立。 */
    public static ProposalVO create(String owner, String conversation, List<ProposalItemVO> items, Instant expiresAt, Instant now) {
        require(owner != null && !owner.isBlank() && conversation != null && !conversation.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        require(expiresAt != null && expiresAt.isAfter(now) && !expiresAt.isAfter(now.plusSeconds(1800)), ResponseCode.ILLEGAL_PARAMETER);
        require(items != null && !items.isEmpty() && items.size() <= RecommendationPolicy.MAX_PROPOSAL_SKUS, ResponseCode.ILLEGAL_PARAMETER);
        var ids = new HashSet<String>();
        for (var item : items) {
            require(
                item != null &&
                    item.skuId() != null &&
                    !item.skuId().isBlank() &&
                    ids.add(item.skuId()) &&
                    item.merchantId() != null &&
                    !item.merchantId().isBlank() &&
                    item.priceCent() > 0 &&
                    item.quoteVersion() >= 0 &&
                    item.quantity() >= 1 &&
                    item.quantity() <= 99,
                ResponseCode.ILLEGAL_PARAMETER
            );
        }
        return new ProposalVO(UUID.randomUUID().toString(), owner, conversation, ProposalStatusEnumVO.PENDING.getCode(), List.copyOf(items), null, expiresAt);
    }

    public boolean confirm(String actor, List<String> ids, Instant now) {
        return confirm(actor, ids, Map.of(), now);
    }

    /** 确认提案并支持可选按 SKU 覆盖加购数量；相同选择与数量幂等重放，变更选择或数量拒绝并返回 G0003。 */
    public boolean confirm(String actor, List<String> ids, Map<String, Integer> itemQuantities, Instant now) {
        require(owner.equals(actor), ResponseCode.AUTH_FORBIDDEN);
        require(
            ids != null && !ids.isEmpty() && ids.stream().allMatch(s -> s != null && !s.isBlank()) && new HashSet<>(ids).size() == ids.size(),
            ResponseCode.ILLEGAL_PARAMETER
        );
        validateItemQuantities(itemQuantities);
        String choiceHash = computeSelectionHash(ids, itemQuantities);
        if (status == ProposalStatusEnumVO.CONFIRMED) {
            if (!choiceHash.equals(selectionHash)) {
                throw new AppException(ResponseCode.REQUEST_CONFLICT.getCode(), "该推荐方案已确认加入购物车，不能更改所选商品；如需调整请前往购物车或重新提问");
            }
            return false;
        }
        require(ids.size() <= original.items().size(), ResponseCode.ILLEGAL_PARAMETER);
        Set<String> allowed = original.items().stream().map(ProposalItemVO::skuId).collect(Collectors.toSet());
        require(allowed.containsAll(ids), ResponseCode.ILLEGAL_PARAMETER);
        require(status == ProposalStatusEnumVO.PENDING, ResponseCode.STATE_CONFLICT);
        require(now.isBefore(expiresAt), ResponseCode.PROPOSAL_EXPIRED);
        status = ProposalStatusEnumVO.CONFIRMED;
        selectionHash = choiceHash;
        return true;
    }

    private static void validateItemQuantities(Map<String, Integer> itemQuantities) {
        if (itemQuantities == null || itemQuantities.isEmpty()) return;
        require(itemQuantities.size() <= 20, ResponseCode.ILLEGAL_PARAMETER);
        for (Map.Entry<String, Integer> entry : itemQuantities.entrySet()) {
            require(
                entry != null &&
                    entry.getKey() != null &&
                    !entry.getKey().isBlank() &&
                    entry.getValue() != null &&
                    entry.getValue() >= 1 &&
                    entry.getValue() <= 99,
                ResponseCode.ILLEGAL_PARAMETER
            );
        }
    }

    private String computeSelectionHash(List<String> ids, Map<String, Integer> itemQuantities) {
        if (itemQuantities == null || itemQuantities.isEmpty()) {
            return Fingerprints.of(ids.toArray());
        }
        Map<String, ProposalItemVO> proposedBySku = new HashMap<>(Math.max(4, original.items().size() * 2));
        for (ProposalItemVO item : original.items()) {
            if (item != null && item.skuId() != null) {
                proposedBySku.putIfAbsent(item.skuId(), item);
            }
        }
        boolean hasOverride = false;
        Object[] pairs = new Object[ids.size()];
        for (int i = 0; i < ids.size(); i++) {
            String sku = ids.get(i);
            ProposalItemVO proposed = proposedBySku.get(sku);
            int defaultQty = proposed != null ? proposed.quantity() : 1;
            Integer requested = itemQuantities.get(sku);
            int effectiveQty = requested != null ? requested : defaultQty;
            if (requested != null && (proposed == null || effectiveQty != defaultQty)) {
                hasOverride = true;
            }
            pairs[i] = sku + ":" + effectiveQty;
        }
        // 未覆盖任何默认数量时维持历史 selectionHash 协议，保证存量已确认提案重放兼容。
        return hasOverride ? Fingerprints.of(pairs) : Fingerprints.of(ids.toArray());
    }

    public void reject(String actor) {
        require(owner.equals(actor), ResponseCode.AUTH_FORBIDDEN);
        if (status == ProposalStatusEnumVO.REJECTED) return;
        require(status == ProposalStatusEnumVO.PENDING, ResponseCode.STATE_CONFLICT);
        status = ProposalStatusEnumVO.REJECTED;
    }

    public String getStatus() {
        return status.getCode();
    }

    public ProposalStatusEnumVO state() {
        return status;
    }

    public String getSelectionHash() {
        return selectionHash;
    }

    /**
     * 从已确认提案的冻结商品快照与 selectionHash 确定性还原实际确认加购的 SKU 子集及数量（零新增 DDL）。
     * 若提案未处于 CONFIRMED 状态，或测试替身写入了非真实指纹占位符，则返回 Optional.empty() 保持向后兼容。
     */
    public static Optional<List<ProposalItemVO>> resolveConfirmedItems(ProposalVO proposal) {
        if (
            proposal == null ||
            proposal.state() != ProposalStatusEnumVO.CONFIRMED ||
            proposal.items() == null ||
            proposal.items().isEmpty() ||
            proposal.items().size() > RecommendationPolicy.MAX_PROPOSAL_SKUS
        ) {
            return Optional.empty();
        }
        String targetHash = proposal.selectionHash();
        if (targetHash == null || targetHash.length() != 64) {
            return Optional.empty();
        }
        List<ProposalItemVO> items = proposal.items();
        int n = items.size();
        Integer[] sortedBoxed = new Integer[n];
        for (int i = 0; i < n; i++) {
            ProposalItemVO item = items.get(i);
            if (item == null || item.skuId() == null || item.skuId().isBlank()) {
                return Optional.empty();
            }
            sortedBoxed[i] = i;
        }
        java.util.Arrays.sort(sortedBoxed, Comparator.comparing(idx -> items.get(idx).skuId()));
        int[] sortedOrder = new int[n];
        for (int i = 0; i < n; i++) {
            sortedOrder[i] = sortedBoxed[i];
        }

        int totalMasks = (1 << n) - 1;
        // 1. 优先匹配默认推荐数量下的任意非空勾选子集（覆盖全部 N <= 10 的常规勾选确认）。
        for (int mask = totalMasks; mask >= 1; mask--) {
            int k = Integer.bitCount(mask);
            Object[] sortedIds = new Object[k];
            int sPos = 0;
            for (int rank = 0; rank < n; rank++) {
                int idx = sortedOrder[rank];
                if ((mask & (1 << idx)) != 0) {
                    sortedIds[sPos++] = items.get(idx).skuId();
                }
            }
            if (targetHash.equals(Fingerprints.of(sortedIds))) {
                return Optional.of(projectSubset(items, mask, null));
            }
            Object[] naturalIds = new Object[k];
            int nPos = 0;
            boolean sameOrder = true;
            for (int idx = 0; idx < n; idx++) {
                if ((mask & (1 << idx)) != 0) {
                    String sku = items.get(idx).skuId();
                    if (!sku.equals(sortedIds[nPos])) sameOrder = false;
                    naturalIds[nPos++] = sku;
                }
            }
            if (!sameOrder && targetHash.equals(Fingerprints.of(naturalIds))) {
                return Optional.of(projectSubset(items, mask, null));
            }
        }

        // 2a. 单 SKU 确认且修改了数量（覆盖 1..99 全量合法数量）。
        for (int i = 0; i < n; i++) {
            ProposalItemVO item = items.get(i);
            String prefix = item.skuId() + ":";
            for (int q = RecommendationPolicy.MIN_SKU_QUANTITY; q <= RecommendationPolicy.MAX_SKU_QUANTITY; q++) {
                if (q == item.quantity()) continue;
                if (targetHash.equals(Fingerprints.of(prefix + q))) {
                    return Optional.of(List.of(withQuantity(item, q)));
                }
            }
        }

        // 2b. 多 SKU 勾选且调整了其中 1 款商品的数量（1..20）。
        if (n <= 7) {
            for (int mask = totalMasks; mask >= 1; mask--) {
                if (Integer.bitCount(mask) < 2) continue;
                for (int changedIdx = 0; changedIdx < n; changedIdx++) {
                    if ((mask & (1 << changedIdx)) == 0) continue;
                    int defaultQty = items.get(changedIdx).quantity();
                    for (int q = 1; q <= 20; q++) {
                        if (q == defaultQty) continue;
                        if (matchesOverriddenMask(items, sortedOrder, mask, changedIdx, q, targetHash)) {
                            return Optional.of(projectSubset(items, mask, Map.of(items.get(changedIdx).skuId(), q)));
                        }
                    }
                }
            }
        }

        // 2c. 2~3 款商品同时调整数量（1..8 / 1..5）。
        for (int a = 0; a < n; a++) {
            for (int b = a + 1; b < n; b++) {
                int first = items.get(a).skuId().compareTo(items.get(b).skuId()) <= 0 ? a : b;
                int second = first == a ? b : a;
                String p1 = items.get(first).skuId() + ":";
                String p2 = items.get(second).skuId() + ":";
                for (int q1 = 1; q1 <= 8; q1++) {
                    String tok1 = p1 + q1;
                    for (int q2 = 1; q2 <= 8; q2++) {
                        if (q1 == items.get(first).quantity() && q2 == items.get(second).quantity()) continue;
                        if (targetHash.equals(Fingerprints.of(tok1, p2 + q2))) {
                            int mask = (1 << a) | (1 << b);
                            return Optional.of(projectSubset(items, mask, Map.of(items.get(first).skuId(), q1, items.get(second).skuId(), q2)));
                        }
                    }
                }
            }
        }
        if (n <= 6) {
            for (int a = 0; a < n; a++) {
                for (int b = a + 1; b < n; b++) {
                    for (int c = b + 1; c < n; c++) {
                        int[] triple = new int[] { a, b, c };
                        Integer[] boxed = new Integer[] { a, b, c };
                        java.util.Arrays.sort(boxed, Comparator.comparing(idx -> items.get(idx).skuId()));
                        String p0 = items.get(boxed[0]).skuId() + ":";
                        String p1 = items.get(boxed[1]).skuId() + ":";
                        String p2 = items.get(boxed[2]).skuId() + ":";
                        for (int q0 = 1; q0 <= 5; q0++) {
                            String t0 = p0 + q0;
                            for (int q1 = 1; q1 <= 5; q1++) {
                                String t1 = p1 + q1;
                                for (int q2 = 1; q2 <= 5; q2++) {
                                    if (
                                        q0 == items.get(boxed[0]).quantity() && q1 == items.get(boxed[1]).quantity() && q2 == items.get(boxed[2]).quantity()
                                    ) continue;
                                    if (targetHash.equals(Fingerprints.of(t0, t1, p2 + q2))) {
                                        int mask = (1 << triple[0]) | (1 << triple[1]) | (1 << triple[2]);
                                        return Optional.of(
                                            projectSubset(
                                                items,
                                                mask,
                                                Map.of(items.get(boxed[0]).skuId(), q0, items.get(boxed[1]).skuId(), q1, items.get(boxed[2]).skuId(), q2)
                                            )
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        return Optional.empty();
    }

    private static boolean matchesOverriddenMask(List<ProposalItemVO> items, int[] sortedOrder, int mask, int changedIdx, int newQty, String targetHash) {
        int k = Integer.bitCount(mask);
        Object[] sortedPairs = new Object[k];
        int pos = 0;
        for (int rank = 0; rank < items.size(); rank++) {
            int idx = sortedOrder[rank];
            if ((mask & (1 << idx)) != 0) {
                ProposalItemVO item = items.get(idx);
                int qty = idx == changedIdx ? newQty : item.quantity();
                sortedPairs[pos++] = item.skuId() + ":" + qty;
            }
        }
        if (targetHash.equals(Fingerprints.of(sortedPairs))) return true;
        Object[] naturalPairs = new Object[k];
        int nPos = 0;
        boolean same = true;
        for (int idx = 0; idx < items.size(); idx++) {
            if ((mask & (1 << idx)) != 0) {
                ProposalItemVO item = items.get(idx);
                int qty = idx == changedIdx ? newQty : item.quantity();
                String pair = item.skuId() + ":" + qty;
                if (!pair.equals(sortedPairs[nPos])) same = false;
                naturalPairs[nPos++] = pair;
            }
        }
        return !same && targetHash.equals(Fingerprints.of(naturalPairs));
    }

    private static List<ProposalItemVO> projectSubset(List<ProposalItemVO> items, int mask, Map<String, Integer> qtyOverrides) {
        List<ProposalItemVO> out = new ArrayList<>(Integer.bitCount(mask));
        for (int i = 0; i < items.size(); i++) {
            if ((mask & (1 << i)) != 0) {
                ProposalItemVO item = items.get(i);
                int qty = qtyOverrides != null && qtyOverrides.containsKey(item.skuId()) ? qtyOverrides.get(item.skuId()) : item.quantity();
                out.add(withQuantity(item, qty));
            }
        }
        return List.copyOf(out);
    }

    private static ProposalItemVO withQuantity(ProposalItemVO item, int quantity) {
        if (item.quantity() == quantity) return item;
        return new ProposalItemVO(
            item.skuId(),
            item.merchantId(),
            item.title(),
            item.specKey(),
            item.priceCent(),
            item.quoteVersion(),
            quantity,
            item.imageUrl(),
            item.productId(),
            item.reason(),
            item.available()
        );
    }
}
