package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 商户经营健康度与补货洞察快照响应；所有指标均由真实交易、库存与售后数据确定性计算。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class MerchantInsightsResponseDTO {

    private String merchantId;
    private String merchantName;
    private Integer windowDays;
    private Instant generatedAt;
    private String healthStatus;
    private Long totalOrders;
    private Long paidOrders;
    private Long completedOrders;
    private Long refundedOrders;
    private Double refundRate;
    private Long completedAmountCent;
    private Long pendingPickupCount;
    private Long readyPickupCount;
    private Long openAfterSaleCount;
    private Integer activeSkuCount;
    private Integer zeroStockSkuCount;
    private Integer lowStockSkuCount;
    private List<RestockAlertResponseDTO> restockAlerts;
    private List<String> actionHints;
    private Boolean truncated;
}
