package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.List;

/** 公开在售商品实时横向比价结果；所有价格、库存和经营资格均由 Java 侧从 MySQL 现查过滤。 */
public record AgentCompareOffersResultVO(
    String tool,
    String version,
    boolean readOnly,
    List<String> requestedProductIds,
    List<String> requestedSkuIds,
    Long lowestPriceCent,
    Long highestPriceCent,
    List<AgentCompareOfferItemVO> offers
) {
    public static final int MAX_OFFERS = 50;

    public AgentCompareOffersResultVO {
        require(AgentCompareOffersRequestVO.TOOL.equals(tool), ResponseCode.ILLEGAL_PARAMETER);
        require(AgentCompareOffersRequestVO.VERSION.equals(version), ResponseCode.ILLEGAL_PARAMETER);
        require(readOnly, ResponseCode.AUTH_FORBIDDEN);
        requestedProductIds = List.copyOf(requestedProductIds == null ? List.of() : requestedProductIds);
        requestedSkuIds = List.copyOf(requestedSkuIds == null ? List.of() : requestedSkuIds);
        int requestedTotal = requestedProductIds.size() + requestedSkuIds.size();
        require(requestedTotal >= 1 && requestedTotal <= AgentCompareOffersRequestVO.MAX_IDS, ResponseCode.ILLEGAL_PARAMETER);
        offers = List.copyOf(offers == null ? List.of() : offers);
        require(offers.size() <= MAX_OFFERS, ResponseCode.REQUEST_TOO_LARGE);
        if (offers.isEmpty()) {
            require(lowestPriceCent == null && highestPriceCent == null, ResponseCode.ILLEGAL_PARAMETER);
        } else {
            require(
                lowestPriceCent != null && highestPriceCent != null && lowestPriceCent > 0 && highestPriceCent >= lowestPriceCent,
                ResponseCode.ILLEGAL_PARAMETER
            );
        }
    }
}
