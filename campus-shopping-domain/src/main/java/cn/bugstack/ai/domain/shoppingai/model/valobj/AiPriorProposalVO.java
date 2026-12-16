package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.ArrayList;
import java.util.List;

/** 多轮导购上下文中的上一份提案摘要（只读投影，用于定向换款与保留其余搭配）。 */
public record AiPriorProposalVO(String proposalId, long totalPriceCent, List<Item> items) {
    public AiPriorProposalVO {
        proposalId = proposalId == null ? "" : proposalId.trim();
        totalPriceCent = Math.max(0L, totalPriceCent);
        items = items == null ? List.of() : List.copyOf(items);
    }

    public record Item(String skuId, String title, String specKey, long priceCent, String merchantId) {
        public Item {
            skuId = skuId == null ? "" : skuId.trim();
            title = title == null ? "" : title.trim();
            specKey = specKey == null ? "" : specKey.trim();
            priceCent = Math.max(0L, priceCent);
            merchantId = merchantId == null ? "" : merchantId.trim();
        }
    }

    public static AiPriorProposalVO from(ProposalVO proposal) {
        if (proposal == null || proposal.items() == null || proposal.items().isEmpty()) return null;
        List<Item> summaryItems = new ArrayList<>(proposal.items().size());
        long total = 0L;
        for (ProposalItemVO item : proposal.items()) {
            if (item == null || item.skuId() == null || item.skuId().isBlank()) continue;
            long price = Math.max(0L, item.priceCent());
            int qty = Math.max(1, item.quantity());
            total += price * qty;
            summaryItems.add(new Item(item.skuId(), item.title(), item.specKey(), price, item.merchantId()));
        }
        if (summaryItems.isEmpty()) return null;
        return new AiPriorProposalVO(proposal.id(), total, summaryItems);
    }
}
