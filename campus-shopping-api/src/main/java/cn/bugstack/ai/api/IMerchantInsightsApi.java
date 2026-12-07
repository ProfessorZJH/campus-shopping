package cn.bugstack.ai.api;

import cn.bugstack.ai.api.dto.MerchantInsightsResponseDTO;
import cn.bugstack.ai.api.response.Response;
import java.security.Principal;

/** 商户经营智能洞察只读契约，由 Trigger 的 MerchantInsightsController 实现。 */
public interface IMerchantInsightsApi {
    /** 查询指定商户近 N 日经营健康度、履约售后压力与补货建议。 */
    Response<MerchantInsightsResponseDTO> merchantInsights(String merchantId, int days, Principal principal);
}
