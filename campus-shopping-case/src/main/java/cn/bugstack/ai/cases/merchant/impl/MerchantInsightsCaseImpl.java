package cn.bugstack.ai.cases.merchant.impl;

import cn.bugstack.ai.cases.merchant.IMerchantInsightsCase;
import cn.bugstack.ai.cases.merchant.model.MerchantInsightsSnapshot;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupStatusEnumVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderStatusEnumVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 商户经营智能洞察只读用例：组合领域只读能力与窗口期 SKU 销量 SQL 聚合，
 * 按确定性规则输出经营健康等级、补货紧急度 Top 10、扫描截断标识与可执行建议。
 */
@Service
@Transactional(readOnly = true)
public class MerchantInsightsCaseImpl implements IMerchantInsightsCase {

    private static final Logger log = LoggerFactory.getLogger(MerchantInsightsCaseImpl.class);

    public static final String HEALTH_HEALTHY = "HEALTHY";
    public static final String HEALTH_WATCH = "WATCH";
    public static final String HEALTH_ACTION_REQUIRED = "ACTION_REQUIRED";

    public static final String URGENCY_CRITICAL = "CRITICAL";
    public static final String URGENCY_LOW = "LOW";
    public static final String URGENCY_WATCH = "WATCH";

    private static final ZoneId BUSINESS_ZONE = ZoneId.of("Asia/Shanghai");
    private static final int MIN_DAYS = 1;
    private static final int MAX_DAYS = 30;
    private static final int PAGE_SIZE = 100;
    private static final int MAX_SCAN_PAGES = 50;
    private static final int STOCK_BATCH_SIZE = 1000;
    private static final int TOP_ALERT_LIMIT = 10;
    private static final long LOW_STOCK_THRESHOLD = 10L;
    private static final long WATCH_STOCK_THRESHOLD = 20L;
    private static final long TARGET_COVER_DAYS = 7L;
    private static final long ZERO_STOCK_MIN_RESTOCK = 10L;
    private static final long LOW_STOCK_TARGET_BUFFER = 20L;

    private final IAccessService access;
    private final IMerchantService merchants;
    private final ICatalogReadService catalog;
    private final IInventoryService inventory;
    private final IOrderQueryService orders;
    private final IAfterSaleQueryService afterSales;
    private final Clock clock;

    public MerchantInsightsCaseImpl(
        IAccessService access,
        IMerchantService merchants,
        ICatalogReadService catalog,
        IInventoryService inventory,
        IOrderQueryService orders,
        IAfterSaleQueryService afterSales,
        Clock clock
    ) {
        this.access = access;
        this.merchants = merchants;
        this.catalog = catalog;
        this.inventory = inventory;
        this.orders = orders;
        this.afterSales = afterSales;
        this.clock = clock;
    }

    @Override
    public MerchantInsightsSnapshot insights(String actor, String merchantId, int days) {
        Checks.require(actor != null && !actor.isBlank(), ResponseCode.AUTH_UNAUTHENTICATED);
        String cleanMerchantId = Checks.text(merchantId, "商户编号", 64);
        // 权限复验严格使用路径中的 merchantId，且先于商户存在性读取，避免越权探测。
        if (access.isAdmin(actor)) {
            access.requireAdmin(actor);
        } else {
            access.requirePermission(actor, cleanMerchantId, MerchantPermissions.DASHBOARD_READ);
        }
        Checks.require(days >= MIN_DAYS && days <= MAX_DAYS, ResponseCode.ILLEGAL_PARAMETER);

        MerchantVO merchant = merchants.find(cleanMerchantId);
        Instant generatedAt = clock.instant();
        Instant windowStart = generatedAt.atZone(BUSINESS_ZONE).minusDays(days).toInstant();

        // 1. 窗口期订单与退款核心统计（沿用经营趋势统计的权威 SQL 聚合口径）
        OperationsStatisticsVO stats = orders.operationsStatistics(cleanMerchantId, windowStart, generatedAt, generatedAt, BUSINESS_ZONE.getId());
        long totalOrders = stats == null ? 0L : stats.totalOrders();
        long paidOrders = stats == null ? 0L : stats.paidOrders();
        long refundedOrders = stats == null ? 0L : stats.refundedOrders();
        long completedAmountCent = stats == null ? 0L : stats.completedAmountCent();
        long completedOrders =
            stats == null || stats.statuses() == null
                ? 0L
                : stats
                      .statuses()
                      .stream()
                      .filter(s -> s != null && OrderStatusEnumVO.COMPLETED.getCode().equals(s.status()))
                      .mapToLong(OperationsStatisticsVO.Status::orderCount)
                      .sum();
        Double refundRate = paidOrders <= 0L ? null : round4((double) refundedOrders / (double) paidOrders);

        // 2. 实时履约与未完结售后积压计数
        long pendingPickupCount =
            orders.countOrdersByPickupState(null, cleanMerchantId, OrderStatusEnumVO.PAID.getCode(), "", PickupStatusEnumVO.WAIT_PREP.getCode()) +
            orders.countOrdersByPickupState(null, cleanMerchantId, OrderStatusEnumVO.PAID.getCode(), "", PickupStatusEnumVO.PREPARING.getCode());
        long readyPickupCount = orders.countOrdersByPickupState(
            null,
            cleanMerchantId,
            OrderStatusEnumVO.PAID.getCode(),
            "",
            PickupStatusEnumVO.READY.getCode()
        );
        long openAfterSaleCount =
            afterSales.countAfterSales(null, cleanMerchantId, AfterSaleStatusEnumVO.REQUESTED.getCode()) +
            afterSales.countAfterSales(null, cleanMerchantId, AfterSaleStatusEnumVO.DISPUTED.getCode());

        // 3. 在售商品激活 SKU、实时可售库存与窗口期实销速率（销量走 MySQL 白名单聚合，消除订单扫描上限截断）
        ActiveSkuScanResult activeSkuScan = loadActiveSkus(cleanMerchantId);
        List<ActiveSkuRef> activeSkus = activeSkuScan.activeSkus();
        Map<String, Long> availableBySku = loadAvailableStock(cleanMerchantId, activeSkus);
        Map<String, Long> recentSoldBySku = activeSkus.isEmpty() ? Map.of() : loadRecentSoldBySku(cleanMerchantId, windowStart, generatedAt);

        int zeroStockSkuCount = 0;
        int lowStockSkuCount = 0;
        int shortCoverNonLowSkuCount = 0;
        boolean anyShortCover = false;
        List<MerchantInsightsSnapshot.RestockAlert> candidateAlerts = new ArrayList<>();

        for (ActiveSkuRef sku : activeSkus) {
            long available = availableBySku.getOrDefault(sku.skuId(), 0L);
            long recentSold = recentSoldBySku.getOrDefault(sku.skuId(), 0L);
            if (available == 0L) {
                zeroStockSkuCount++;
            } else if (available <= LOW_STOCK_THRESHOLD) {
                lowStockSkuCount++;
            }

            Double estimatedDaysOfCover = recentSold <= 0L ? null : round2(((double) available * (double) days) / (double) recentSold);
            boolean coverAtMost1Day = recentSold > 0L && available * (long) days <= recentSold;
            boolean coverAtMost3Days = recentSold > 0L && available * (long) days <= recentSold * 3L;
            boolean coverAtMost7Days = recentSold > 0L && available * (long) days <= recentSold * TARGET_COVER_DAYS;

            if (coverAtMost3Days) {
                anyShortCover = true;
                if (available > LOW_STOCK_THRESHOLD) {
                    shortCoverNonLowSkuCount++;
                }
            }

            String urgency = classifyUrgency(available, coverAtMost1Day, coverAtMost3Days, coverAtMost7Days);
            if (urgency != null) {
                long suggestedRestock = computeSuggestedRestock(available, recentSold, days);
                candidateAlerts.add(
                    new MerchantInsightsSnapshot.RestockAlert(
                        sku.skuId(),
                        sku.productId(),
                        sku.productTitle(),
                        sku.specKey(),
                        available,
                        recentSold,
                        estimatedDaysOfCover,
                        suggestedRestock,
                        urgency
                    )
                );
            }
        }

        List<MerchantInsightsSnapshot.RestockAlert> topAlerts = candidateAlerts
            .stream()
            .sorted(
                Comparator.comparingInt((MerchantInsightsSnapshot.RestockAlert a) -> urgencyRank(a.urgency()))
                    .thenComparingLong(MerchantInsightsSnapshot.RestockAlert::available)
                    .thenComparing(MerchantInsightsSnapshot.RestockAlert::estimatedDaysOfCover, Comparator.nullsLast(Comparator.naturalOrder()))
                    .thenComparing(Comparator.comparingLong(MerchantInsightsSnapshot.RestockAlert::recentSoldQuantity).reversed())
                    .thenComparing(MerchantInsightsSnapshot.RestockAlert::skuId)
            )
            .limit(TOP_ALERT_LIMIT)
            .toList();

        // 4. 确定性健康等级判定（使用精确整数交叉乘比较，消除浮点舍入边界漂移）
        boolean highRefundAction = paidOrders >= 3L && refundedOrders * 100L >= paidOrders * 15L;
        boolean watchRefund = paidOrders > 0L && refundedOrders * 100L >= paidOrders * 8L;
        String healthStatus;
        if (zeroStockSkuCount > 0 || highRefundAction || openAfterSaleCount >= 3L) {
            healthStatus = HEALTH_ACTION_REQUIRED;
        } else if (lowStockSkuCount > 0 || anyShortCover || watchRefund) {
            healthStatus = HEALTH_WATCH;
        } else {
            healthStatus = HEALTH_HEALTHY;
        }

        // 5. 基于真实指标生成确定性中文可执行建议
        List<String> actionHints = buildActionHints(
            days,
            totalOrders,
            paidOrders,
            refundedOrders,
            pendingPickupCount,
            readyPickupCount,
            openAfterSaleCount,
            activeSkus.size(),
            zeroStockSkuCount,
            lowStockSkuCount,
            shortCoverNonLowSkuCount,
            highRefundAction,
            watchRefund
        );

        return new MerchantInsightsSnapshot(
            merchant.id(),
            merchant.name() == null ? "" : merchant.name(),
            days,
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
            activeSkus.size(),
            zeroStockSkuCount,
            lowStockSkuCount,
            topAlerts,
            actionHints,
            activeSkuScan.truncated()
        );
    }

    private ActiveSkuScanResult loadActiveSkus(String merchantId) {
        List<ActiveSkuRef> activeSkus = new ArrayList<>();
        Set<String> seenSkuIds = new HashSet<>();
        boolean reachedPageLimit = false;
        for (int page = 1; page <= MAX_SCAN_PAGES; page++) {
            List<ProductAggregate> products = catalog.searchManaged(merchantId, "", null, ProductStatusEnumVO.PUBLISHED.getCode(), page, PAGE_SIZE);
            if (products == null || products.isEmpty()) break;
            for (ProductAggregate product : products) {
                if (
                    product == null ||
                    product.state() != ProductStatusEnumVO.PUBLISHED ||
                    !merchantId.equals(product.getMerchantId()) ||
                    product.getSkus() == null
                ) {
                    continue;
                }
                for (ProductSkuEntity sku : product.getSkus()) {
                    if (sku != null && sku.id() != null && !sku.id().isBlank() && sku.state() == SkuStatusEnumVO.ACTIVE && seenSkuIds.add(sku.id())) {
                        activeSkus.add(new ActiveSkuRef(sku.id(), product.getId(), product.getTitle(), sku.specKey()));
                    }
                }
            }
            if (products.size() < PAGE_SIZE) break;
            if (page == MAX_SCAN_PAGES) {
                reachedPageLimit = true;
            }
        }
        boolean truncated = false;
        if (reachedPageLimit) {
            List<ProductAggregate> probe = catalog.searchManaged(merchantId, "", null, ProductStatusEnumVO.PUBLISHED.getCode(), MAX_SCAN_PAGES + 1, PAGE_SIZE);
            truncated = probe != null && !probe.isEmpty();
            if (truncated) {
                log.warn(
                    "merchant_insights_active_sku_scan_truncated merchantId={} maxScanPages={} pageSize={} scannedActiveSkus={}",
                    merchantId,
                    MAX_SCAN_PAGES,
                    PAGE_SIZE,
                    activeSkus.size()
                );
            }
        }
        return new ActiveSkuScanResult(activeSkus, truncated);
    }

    private Map<String, Long> loadAvailableStock(String merchantId, List<ActiveSkuRef> activeSkus) {
        if (activeSkus.isEmpty()) return Map.of();
        List<String> skuIds = activeSkus.stream().map(ActiveSkuRef::skuId).distinct().toList();
        Map<String, Long> availableBySku = new HashMap<>(skuIds.size() * 2);
        for (int start = 0; start < skuIds.size(); start += STOCK_BATCH_SIZE) {
            List<String> batchIds = skuIds.subList(start, Math.min(start + STOCK_BATCH_SIZE, skuIds.size()));
            List<StockVO> stocks = inventory.stocks(batchIds);
            if (stocks == null) continue;
            for (StockVO stock : stocks) {
                if (stock != null && stock.skuId() != null && merchantId.equals(stock.merchantId())) {
                    availableBySku.put(stock.skuId(), Math.max(0L, stock.onHand() - stock.reserved()));
                }
            }
        }
        return availableBySku;
    }

    private Map<String, Long> loadRecentSoldBySku(String merchantId, Instant windowStart, Instant generatedAt) {
        Map<String, Long> raw = orders.soldQuantityBySku(merchantId, windowStart, generatedAt);
        if (raw == null || raw.isEmpty()) return Map.of();
        Map<String, Long> soldBySku = new HashMap<>(raw.size() * 2);
        raw.forEach((skuId, quantity) -> {
            if (skuId != null && !skuId.isBlank() && quantity != null && quantity > 0L) {
                soldBySku.put(skuId, quantity);
            }
        });
        return soldBySku;
    }

    private static String classifyUrgency(long available, boolean coverAtMost1Day, boolean coverAtMost3Days, boolean coverAtMost7Days) {
        if (available == 0L || coverAtMost1Day) return URGENCY_CRITICAL;
        if (available <= LOW_STOCK_THRESHOLD || coverAtMost3Days) return URGENCY_LOW;
        if (available <= WATCH_STOCK_THRESHOLD || coverAtMost7Days) return URGENCY_WATCH;
        return null;
    }

    private static int urgencyRank(String urgency) {
        if (URGENCY_CRITICAL.equals(urgency)) return 0;
        if (URGENCY_LOW.equals(urgency)) return 1;
        return 2;
    }

    private static long computeSuggestedRestock(long available, long recentSoldQuantity, int days) {
        long targetCover = recentSoldQuantity > 0L ? (long) Math.ceil(((double) recentSoldQuantity * (double) TARGET_COVER_DAYS) / (double) days) : 0L;
        if (available == 0L) {
            return Math.max(ZERO_STOCK_MIN_RESTOCK, targetCover);
        }
        if (targetCover > available) {
            return targetCover - available;
        }
        return Math.max(1L, LOW_STOCK_TARGET_BUFFER - available);
    }

    private static List<String> buildActionHints(
        int days,
        long totalOrders,
        long paidOrders,
        long refundedOrders,
        long pendingPickupCount,
        long readyPickupCount,
        long openAfterSaleCount,
        int activeSkuCount,
        int zeroStockSkuCount,
        int lowStockSkuCount,
        int shortCoverNonLowSkuCount,
        boolean highRefundAction,
        boolean watchRefund
    ) {
        List<String> hints = new ArrayList<>();
        if (zeroStockSkuCount > 0) {
            hints.add("有 " + zeroStockSkuCount + " 个在售规格已售罄，建议优先补货");
        }
        if (lowStockSkuCount > 0) {
            hints.add("有 " + lowStockSkuCount + " 个在售规格处于低库存（1～10 件），建议及时安排补货");
        }
        if (shortCoverNonLowSkuCount > 0) {
            hints.add("有 " + shortCoverNonLowSkuCount + " 个热销规格预计可售天数不足 3 天，建议提前备货");
        }
        if (highRefundAction) {
            double pct = ((double) refundedOrders * 100.0) / (double) paidOrders;
            hints.add(String.format(Locale.ROOT, "近 %d 日退款率 %.1f%%，建议排查高频售后商品", days, pct));
        } else if (watchRefund) {
            double pct = ((double) refundedOrders * 100.0) / (double) paidOrders;
            hints.add(String.format(Locale.ROOT, "近 %d 日退款率 %.1f%%，建议关注履约与商品描述一致性", days, pct));
        }
        if (openAfterSaleCount > 0L) {
            hints.add("当前有 " + openAfterSaleCount + " 笔待处理或争议售后单，请及时响应");
        }
        if (pendingPickupCount > 0L) {
            hints.add("当前有 " + pendingPickupCount + " 笔已支付订单待备货或备货中，请尽快完成备货");
        }
        if (readyPickupCount > 0L) {
            hints.add("当前有 " + readyPickupCount + " 笔订单已备货完成待核销自提");
        }
        if (hints.isEmpty()) {
            if (activeSkuCount == 0 && totalOrders == 0L) {
                hints.add("门店暂无在售商品与近期订单，可先上架商品并维护库存");
            } else {
                hints.add("门店当前库存、履约与售后指标整体健康，请继续保持");
            }
        }
        return List.copyOf(hints);
    }

    private static double round2(double value) {
        return Math.round(value * 100.0) / 100.0;
    }

    private static double round4(double value) {
        return Math.round(value * 10000.0) / 10000.0;
    }

    private record ActiveSkuRef(String skuId, String productId, String productTitle, String specKey) {}

    private record ActiveSkuScanResult(List<ActiveSkuRef> activeSkus, boolean truncated) {}
}
