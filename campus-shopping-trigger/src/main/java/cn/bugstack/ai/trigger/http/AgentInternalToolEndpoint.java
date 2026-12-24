package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolGateway;
import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * 内部 Agent Tool RPC 独立协议端点（受 AgentInternalToolAuthFilter 独占保护，不纳入公开 OpenAPI Controller）：
 * 仅做协议路由与受验 TurnCapabilityClaims 提取，绝不信任请求体自报身份或权限范围。
 */
@RestController
@RequestMapping("/internal/v1/ai/tools")
public class AgentInternalToolEndpoint {

    @Resource
    private AgentToolGateway toolGateway;

    @PostMapping("/search-catalog")
    public SearchCatalogResponse searchCatalog(@RequestBody SearchCatalogRequest request, HttpServletRequest httpRequest) {
        return toolGateway.searchCatalog(requireClaims(httpRequest), request);
    }

    @PostMapping("/get-sku-details")
    public GetSkuDetailsResponse getSkuDetails(@RequestBody GetSkuDetailsRequest request, HttpServletRequest httpRequest) {
        return toolGateway.getSkuDetails(requireClaims(httpRequest), request);
    }

    @PostMapping("/search-policy")
    public SearchPolicyResponse searchPolicy(@RequestBody SearchPolicyRequest request, HttpServletRequest httpRequest) {
        return toolGateway.searchPolicy(requireClaims(httpRequest), request);
    }

    @PostMapping("/get-user-context")
    public GetUserContextResponse getUserContext(@RequestBody GetUserContextRequest request, HttpServletRequest httpRequest) {
        return toolGateway.getUserContext(requireClaims(httpRequest), request);
    }

    @PostMapping("/simulate-cart-plan")
    public SimulateCartPlanResponse simulateCartPlan(@RequestBody SimulateCartPlanRequest request, HttpServletRequest httpRequest) {
        return toolGateway.simulateCartPlan(requireClaims(httpRequest), request);
    }

    @PostMapping("/commit-recommendation-draft")
    public CommitDraftResponse commitRecommendationDraft(@RequestBody CommitDraftRequest request, HttpServletRequest httpRequest) {
        return toolGateway.commitRecommendationDraft(requireClaims(httpRequest), request);
    }

    private static TurnCapabilityTokenService.Claims requireClaims(HttpServletRequest request) {
        Object attr = request == null ? null : request.getAttribute(AgentInternalToolAuthFilter.ATTR_TURN_CLAIMS);
        if (!(attr instanceof TurnCapabilityTokenService.Claims claims)) {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }
        return claims;
    }
}
