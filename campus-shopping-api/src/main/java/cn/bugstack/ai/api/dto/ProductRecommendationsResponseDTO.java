package cn.bugstack.ai.api.dto;

import java.util.List;
import java.util.Map;
import lombok.*;

/** 商品详情页关联推荐：大家还买了 + 同店热销 + 可解释推荐理由。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ProductRecommendationsResponseDTO {

    private List<ProductResponseDTO> boughtTogether;
    private List<ProductResponseDTO> sameStoreHot;

    @Builder.Default
    private Map<String, RecommendationReasonDTO> recommendationReasons = Map.of();
}
