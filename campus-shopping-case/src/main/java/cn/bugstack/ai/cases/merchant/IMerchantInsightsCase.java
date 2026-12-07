package cn.bugstack.ai.cases.merchant;

import cn.bugstack.ai.cases.merchant.model.MerchantInsightsSnapshot;

/** 商户经营智能洞察只读用例，基于真实交易、库存与售后数据计算健康度与补货建议。 */
public interface IMerchantInsightsCase {
    /**
     * 计算指定商户在最近 {@code days} 天（1～30）内的经营洞察快照。
     * 仅允许平台管理员或具备该商户 {@code dashboard.read} 实时权限的成员访问。
     */
    MerchantInsightsSnapshot insights(String actor, String merchantId, int days);
}
