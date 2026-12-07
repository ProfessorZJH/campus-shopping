package cn.bugstack.ai.api;

import cn.bugstack.ai.api.dto.PlatformGovernanceOverviewResponseDTO;
import cn.bugstack.ai.api.response.Response;
import java.security.Principal;

/** 平台运营治理总览只读契约，由 Trigger 的 PlatformGovernanceController 实现。 */
public interface IPlatformGovernanceApi {
    /** 平台管理员查询全站商户、商品、售后争议与知识库索引健康治理总览。 */
    Response<PlatformGovernanceOverviewResponseDTO> overview(Integer days, Principal principal);
}
