package cn.bugstack.ai.api.dto;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 单条在售规格补货紧急度告警响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class RestockAlertResponseDTO {

    private String skuId;
    private String productId;
    private String productTitle;
    private String specKey;
    private Long available;
    private Long recentSoldQuantity;
    private Double estimatedDaysOfCover;
    private Long suggestedRestockQuantity;
    private String urgency;
}
