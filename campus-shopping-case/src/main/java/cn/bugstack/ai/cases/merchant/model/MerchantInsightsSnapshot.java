package cn.bugstack.ai.cases.merchant.model;

import java.time.Instant;
import java.util.List;

/** 商户经营健康度与补货洞察只读快照（全量字段来自服务端确定性计算）。 */
public record MerchantInsightsSnapshot(
    String merchantId,
    String merchantName,
    int windowDays,
    Instant generatedAt,
    String healthStatus,
    long totalOrders,
    long paidOrders,
    long completedOrders,
    long refundedOrders,
    Double refundRate,
    long completedAmountCent,
    long pendingPickupCount,
    long readyPickupCount,
    long openAfterSaleCount,
    int activeSkuCount,
    int zeroStockSkuCount,
    int lowStockSkuCount,
    List<RestockAlert> restockAlerts,
    List<String> actionHints,
    boolean truncated
) {
    public MerchantInsightsSnapshot {
        restockAlerts = List.copyOf(restockAlerts == null ? List.of() : restockAlerts);
        actionHints = List.copyOf(actionHints == null ? List.of() : actionHints);
    }

    public MerchantInsightsSnapshot(
        String merchantId,
        String merchantName,
        int windowDays,
        Instant generatedAt,
        String healthStatus,
        long totalOrders,
        long paidOrders,
        long completedOrders,
        long refundedOrders,
        Double refundRate,
        long completedAmountCent,
        long pendingPickupCount,
        long readyPickupCount,
        long openAfterSaleCount,
        int activeSkuCount,
        int zeroStockSkuCount,
        int lowStockSkuCount,
        List<RestockAlert> restockAlerts,
        List<String> actionHints
    ) {
        this(
            merchantId,
            merchantName,
            windowDays,
            generatedAt,
            healthStatus,
            totalOrders,
            paidOrders,
            completedOrders,
            refundedOrders,
            refundRate,
            completedAmountCent,
            pendingPickupCount,
            readyPickupCount,
            openAfterSaleCount,
            activeSkuCount,
            zeroStockSkuCount,
            lowStockSkuCount,
            restockAlerts,
            actionHints,
            false
        );
    }

    /** 单条在售 SKU 补货紧急度告警快照。 */
    public record RestockAlert(
        String skuId,
        String productId,
        String productTitle,
        String specKey,
        long available,
        long recentSoldQuantity,
        Double estimatedDaysOfCover,
        long suggestedRestockQuantity,
        String urgency
    ) {}
}
