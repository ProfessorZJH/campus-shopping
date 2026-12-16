package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.dto.*;
import cn.bugstack.ai.api.dto.AdmissionResponseDTO;
import cn.bugstack.ai.api.dto.AfterSaleResponseDTO;
import cn.bugstack.ai.api.dto.CartResponseDTO;
import cn.bugstack.ai.api.dto.ImageResponseDTO;
import cn.bugstack.ai.api.dto.InvitationResponseDTO;
import cn.bugstack.ai.api.dto.MembershipResponseDTO;
import cn.bugstack.ai.api.dto.MerchantResponseDTO;
import cn.bugstack.ai.api.dto.OrderEventResponseDTO;
import cn.bugstack.ai.api.dto.OrderItemResponseDTO;
import cn.bugstack.ai.api.dto.OrderResponseDTO;
import cn.bugstack.ai.api.dto.PickupResponseDTO;
import cn.bugstack.ai.api.dto.ProductResponseDTO;
import cn.bugstack.ai.api.dto.SkuResponseDTO;
import cn.bugstack.ai.api.dto.StatisticsResponseDTO;
import cn.bugstack.ai.api.dto.StockResponseDTO;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.ProductSnapshot;
import cn.bugstack.ai.cases.trading.model.CartItemReadModel;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductImageVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.merchant.model.aggregate.MerchantApplicationAggregate;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderEventVO;
import cn.bugstack.ai.domain.trading.model.valobj.TradingStatsVO;

/** 对外字段白名单映射；不输出密码摘要、自提摘要、数据库 PO。 */
public final class ApiViews {

    private ApiViews() {}

    public static MerchantResponseDTO merchant(MerchantVO m) {
        return MerchantResponseDTO.builder()
            .merchantId(m.id())
            .name(m.name())
            .category(m.category())
            .status(m.status())
            .storeId(m.storeId())
            .storeName(m.storeName())
            .location(m.location())
            .description(m.description())
            .businessHours(m.businessHours())
            .imageUrl(m.imageUrl())
            .build();
    }

    public static AdmissionResponseDTO admission(MerchantApplicationAggregate a) {
        var d = a.getDetails();
        return AdmissionResponseDTO.builder()
            .applicationId(a.getApplicationId())
            .merchantName(a.getMerchantName())
            .category(d == null ? null : d.category())
            .contactName(d == null ? null : d.contactName())
            .contactPhone(d == null ? null : d.contactPhone())
            .storeName(d == null ? null : d.storeName())
            .location(d == null ? null : d.location())
            .status(a.getStatus().name())
            .rejectionReason(a.getRejectionReason())
            .merchantId(a.getOpenedMerchantId())
            .build();
    }

    public static MembershipResponseDTO membership(MembershipVO m) {
        return MembershipResponseDTO.builder().merchantId(m.merchantId()).userId(m.userId()).role(m.role()).status(m.status()).build();
    }

    public static InvitationResponseDTO invitation(InvitationVO i) {
        return InvitationResponseDTO.builder()
            .id(i.id())
            .merchantId(i.merchantId())
            .targetUserId(i.targetUserId())
            .status(i.status())
            .expiresAt(i.expiresAt())
            .build();
    }

    public static ProductResponseDTO product(ProductReadModel model) {
        ProductSnapshot p = model.product();
        return ProductResponseDTO.builder()
            .productId(p.getId())
            .merchantName(model.merchantName())
            .merchantStoreName(model.merchantStoreName())
            .merchantLocation(model.merchantLocation())
            .merchantId(p.getMerchantId())
            .storeId(p.getStoreId())
            .title(p.getTitle())
            .description(p.getDescription())
            .categoryCode(p.getCategoryCode())
            .imageUrl(p.getImageUrl())
            .images(model.images().stream().map(ApiViews::image).toList())
            .status(p.getStatus())
            .version(p.getVersion())
            .attributes(productAttributes(p.getAttributes()))
            .skus(
                p
                    .getSkus()
                    .stream()
                    .map(s -> {
                        return SkuResponseDTO.builder()
                            .skuId(s.id())
                            .specKey(s.specKey())
                            .priceCent(s.priceCent())
                            .quoteVersion(p.getVersion())
                            .status(s.status())
                            .available(model.availableBySku().get(s.id()))
                            .specAttributes(SkuSpecAttributesVO.nonNull(s.specAttributes()).toMap())
                            .build();
                    })
                    .toList()
            )
            .build();
    }

    public static ProductAttributesDTO productAttributes(ProductAttributesVO vo) {
        ProductAttributesVO safe = ProductAttributesVO.nonNull(vo);
        return ProductAttributesDTO.builder()
            .flavor(safe.flavor())
            .sugarLevel(safe.sugarLevel())
            .caffeine(safe.caffeine())
            .dietaryTags(safe.dietaryTags())
            .scenarios(safe.scenarios())
            .traits(safe.traits())
            .tags(safe.tags())
            .brand(safe.brand())
            .build();
    }

    private static ImageResponseDTO image(ProductImageVO image) {
        return ImageResponseDTO.builder().imageId(image.imageId()).provider(image.provider()).url(image.url()).sortOrder(image.sortOrder()).build();
    }

    public static StockResponseDTO stock(StockVO s) {
        return StockResponseDTO.builder()
            .skuId(s.skuId())
            .storeId(s.storeId())
            .onHand(s.onHand())
            .reserved(s.reserved())
            .available(s.onHand() - s.reserved())
            .version(s.version())
            .build();
    }

    public static AfterSaleResponseDTO afterSale(AfterSaleVO a) {
        return a == null
            ? null
            : AfterSaleResponseDTO.builder()
                  .id(a.id())
                  .orderId(a.orderId())
                  .merchantId(a.merchantId())
                  .status(a.status())
                  .reason(a.reason())
                  .decisionReason(a.decisionReason())
                  .createdAt(a.createdAt())
                  .evidenceImageUrl(a.evidenceImageUrl() == null ? "" : a.evidenceImageUrl())
                  .build();
    }

    public static OrderEventResponseDTO orderEvent(OrderEventVO e) {
        return OrderEventResponseDTO.builder().eventId(e.id()).type(e.type()).occurredAt(e.occurredAt()).actorRole(e.actorRole()).reason(e.reason()).build();
    }

    public static ProductReviewResponseDTO review(cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO r) {
        return ProductReviewResponseDTO.builder()
            .id(r.id())
            .productId(r.productId())
            .buyerDisplayName(r.buyerName())
            .rating(r.rating())
            .tags(r.tags() == null ? "" : r.tags())
            .content(r.content())
            .createdAt(r.createdAt())
            .build();
    }

    public static OrderResponseDTO order(OrderReadModel model) {
        PickupVO p = model.pickup();
        AfterSaleVO a = model.afterSale();
        return OrderResponseDTO.builder()
            .orderId(model.orderId())
            .merchantName(model.merchantName())
            .buyerId(model.buyerId())
            .merchantId(model.merchantId())
            .storeId(model.storeId())
            .pickupStoreName(model.pickupStoreName())
            .pickupLocation(model.pickupLocation())
            .buyerRemark(model.buyerRemark())
            .pickupSlot(model.pickupSlot())
            .paymentChannel(model.paymentChannel())
            .paymentTradeNo(model.paymentTradeNo())
            .reviewed(model.reviewed())
            .status(model.status())
            .totalCent(model.totalCent())
            .deadline(model.deadline())
            .createdAt(model.createdAt())
            .items(
                model
                    .items()
                    .stream()
                    .map(i ->
                        OrderItemResponseDTO.builder()
                            .skuId(i.skuId())
                            .title(i.title())
                            .specKey(i.specKey())
                            .imageUrl(i.imageUrl())
                            .unitPriceCent(i.unitPriceCent())
                            .quantity(i.quantity())
                            .build()
                    )
                    .toList()
            )
            .pickup(
                p == null
                    ? null
                    : PickupResponseDTO.builder()
                          .status(p.status())
                          .expiresAt(p.expiresAt())
                          .pickupCode(p.pickupCode() == null ? "" : p.pickupCode())
                          .build()
            )
            .events(model.events().stream().map(ApiViews::orderEvent).toList())
            .afterSale(afterSale(a))
            .build();
    }

    public static CartResponseDTO cart(CartItemReadModel model) {
        var item = model.item();
        var offer = model.offer();
        return CartResponseDTO.builder()
            .merchantId(item.merchantId())
            .merchantName(model.merchantName())
            .skuId(item.skuId())
            .title(offer.title())
            .specKey(offer.specKey())
            .imageUrl(offer.imageUrl())
            .priceCent(offer.priceCent())
            .quoteVersion(offer.version())
            .quantity(item.quantity())
            .available(model.available())
            .sellable(model.sellable())
            .build();
    }

    public static StatisticsResponseDTO statistics(TradingStatsVO s) {
        return StatisticsResponseDTO.builder()
            .totalOrders(s.totalOrders())
            .pendingCount(s.pendingCount())
            .paidCount(s.paidCount())
            .completedCount(s.completedCount())
            .refundedCount(s.refundedCount())
            .completedAmountCent(s.completedAmountCent())
            .build();
    }

    public static OperationsStatisticsResponseDTO operationsStatistics(cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO s) {
        return OperationsStatisticsResponseDTO.builder()
            .periodStart(s.periodStart().toString())
            .periodEnd(s.periodEnd().toString())
            .timezone(s.timezone())
            .asOf(s.asOf().toString())
            .totalOrders(s.totalOrders())
            .paidOrders(s.paidOrders())
            .refundedOrders(s.refundedOrders())
            .completedAmountCent(s.completedAmountCent())
            .refundRate(s.paidOrders() == 0 ? null : (double) s.refundedOrders() / s.paidOrders())
            .trend(
                s
                    .trend()
                    .stream()
                    .map(x -> StatisticsTrendDTO.builder().day(x.day()).orderCount(x.orderCount()).build())
                    .toList()
            )
            .statuses(
                s
                    .statuses()
                    .stream()
                    .map(x -> StatisticsStatusDTO.builder().status(x.status()).orderCount(x.orderCount()).amountCent(x.amountCent()).build())
                    .toList()
            )
            .products(
                s
                    .products()
                    .stream()
                    .map(x -> StatisticsProductDTO.builder().productId(x.productId()).title(x.title()).quantity(x.quantity()).build())
                    .toList()
            )
            .metricNote("按订单创建时间分组；状态和完成金额为查询时事实；退款率仅代表模拟付款/整单退款，不代表真实资金结算")
            .build();
    }
}
