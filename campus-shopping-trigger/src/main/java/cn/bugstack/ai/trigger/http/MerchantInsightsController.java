package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.api.IMerchantInsightsApi;
import cn.bugstack.ai.api.dto.MerchantInsightsResponseDTO;
import cn.bugstack.ai.api.dto.RestockAlertResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.merchant.IMerchantInsightsCase;
import cn.bugstack.ai.cases.merchant.model.MerchantInsightsSnapshot;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** 商户经营智能洞察只读 HTTP 入口；所有权限复验与确定性指标计算均留在用例与领域层。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class MerchantInsightsController implements IMerchantInsightsApi {

    @Resource
    private IMerchantInsightsCase merchantInsightsCase;

    @Override
    @GetMapping("/merchants/{merchantId}/insights")
    public Response<MerchantInsightsResponseDTO> merchantInsights(
        @PathVariable("merchantId") String merchantId,
        @RequestParam(defaultValue = "7") int days,
        Principal principal
    ) {
        return execute(() -> toDto(merchantInsightsCase.insights(actor(principal), merchantId, days)));
    }

    private static MerchantInsightsResponseDTO toDto(MerchantInsightsSnapshot snapshot) {
        return MerchantInsightsResponseDTO.builder()
            .merchantId(snapshot.merchantId())
            .merchantName(snapshot.merchantName())
            .windowDays(snapshot.windowDays())
            .generatedAt(snapshot.generatedAt())
            .healthStatus(snapshot.healthStatus())
            .totalOrders(snapshot.totalOrders())
            .paidOrders(snapshot.paidOrders())
            .completedOrders(snapshot.completedOrders())
            .refundedOrders(snapshot.refundedOrders())
            .refundRate(snapshot.refundRate())
            .completedAmountCent(snapshot.completedAmountCent())
            .pendingPickupCount(snapshot.pendingPickupCount())
            .readyPickupCount(snapshot.readyPickupCount())
            .openAfterSaleCount(snapshot.openAfterSaleCount())
            .activeSkuCount(snapshot.activeSkuCount())
            .zeroStockSkuCount(snapshot.zeroStockSkuCount())
            .lowStockSkuCount(snapshot.lowStockSkuCount())
            .restockAlerts(snapshot.restockAlerts().stream().map(MerchantInsightsController::toAlertDto).toList())
            .actionHints(snapshot.actionHints())
            .truncated(snapshot.truncated())
            .build();
    }

    private static RestockAlertResponseDTO toAlertDto(MerchantInsightsSnapshot.RestockAlert alert) {
        return RestockAlertResponseDTO.builder()
            .skuId(alert.skuId())
            .productId(alert.productId())
            .productTitle(alert.productTitle())
            .specKey(alert.specKey())
            .available(alert.available())
            .recentSoldQuantity(alert.recentSoldQuantity())
            .estimatedDaysOfCover(alert.estimatedDaysOfCover())
            .suggestedRestockQuantity(alert.suggestedRestockQuantity())
            .urgency(alert.urgency())
            .build();
    }

    private <T> Response<T> execute(Supplier<T> action) {
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
