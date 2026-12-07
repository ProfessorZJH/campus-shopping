package cn.bugstack.ai.cases.trading.impl;

import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.*;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderEventVO;
import cn.bugstack.ai.domain.trading.model.valobj.TradingStatsVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.*;
import java.time.format.DateTimeParseException;
import java.util.*;
import java.util.stream.Collectors;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 每页固定批量加载，权限检查先于批量明细读取；同事务保持一致读快照。 */
@Service
@Transactional(readOnly = true)
public class OrderQueryCaseImpl implements IOrderQueryCase {

    private static final Duration PLATFORM_ORDER_WINDOW = Duration.ofDays(365);
    private static final ZoneId STATISTICS_ZONE = ZoneId.of("Asia/Shanghai");
    private static final Duration OPERATIONS_STATS_CACHE_TTL = Duration.ofSeconds(15);
    private static final int MAX_OPERATIONS_STATS_CACHE_ENTRIES = 128;
    private static final String SCOPE_PLATFORM = "PLATFORM";
    private static final String SCOPE_MERCHANT = "MERCHANT";

    private record OperationsStatsCacheKey(
        String scopeType,
        String scopeId,
        int periodDays,
        Instant periodStart,
        Instant periodEnd,
        String timezone,
        boolean rollingNow
    ) {}

    private record CachedOperationsStats(OperationsStatisticsVO snapshot, Instant expiresAt) {}

    private final IOrderQueryService orders;
    private final IAfterSaleQueryService afterSales;
    private final IFulfillmentService fulfillment;
    private final IOrderEventService events;
    private final IMerchantService merchants;
    private final IAccessService access;
    private final IUserAccountService accounts;
    private final Clock clock;
    private final Object statsCacheLock = new Object();
    private final LinkedHashMap<OperationsStatsCacheKey, CachedOperationsStats> operationsStatsCache;
    private long statsInvalidationVersion;

    public OrderQueryCaseImpl(
        IOrderQueryService orders,
        IAfterSaleQueryService afterSales,
        IFulfillmentService fulfillment,
        IOrderEventService events,
        IMerchantService merchants,
        IAccessService access,
        IUserAccountService accounts
    ) {
        this(orders, afterSales, fulfillment, events, merchants, access, accounts, Clock.systemUTC());
    }

    public OrderQueryCaseImpl(
        IOrderQueryService orders,
        IAfterSaleQueryService afterSales,
        IFulfillmentService fulfillment,
        IOrderEventService events,
        IMerchantService merchants,
        IAccessService access,
        IUserAccountService accounts,
        Clock clock
    ) {
        this.orders = orders;
        this.afterSales = afterSales;
        this.fulfillment = fulfillment;
        this.events = events;
        this.merchants = merchants;
        this.access = access;
        this.accounts = accounts;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.operationsStatsCache = new LinkedHashMap<>(64, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<OperationsStatsCacheKey, CachedOperationsStats> eldest) {
                return size() > MAX_OPERATIONS_STATS_CACHE_ENTRIES;
            }
        };
    }

    @Autowired
    public OrderQueryCaseImpl(
        IOrderQueryService orders,
        IAfterSaleQueryService afterSales,
        IFulfillmentService fulfillment,
        IOrderEventService events,
        IMerchantService merchants,
        IAccessService access,
        IUserAccountService accounts,
        ObjectProvider<Clock> clockProvider
    ) {
        this(
            orders,
            afterSales,
            fulfillment,
            events,
            merchants,
            access,
            accounts,
            clockProvider == null ? Clock.systemUTC() : clockProvider.getIfAvailable(Clock::systemUTC)
        );
    }

    public OrderPage mine(String actor, String state, int page, int size) {
        String cleanActor = requireActor(actor);
        accounts.requireActive(cleanActor);
        validatePageBounds(page, size);
        String cleanState = sanitizeState(state);
        return page(cleanActor, null, cleanState, page, size, "");
    }

    public OrderPage merchant(String actor, String merchant, String state, int page, int size, String q) {
        return merchant(actor, merchant, state, page, size, q, "");
    }

    @Override
    public OrderPage merchant(String actor, String merchant, String state, int page, int size, String q, String pickupState) {
        String cleanActor = requireActor(actor);
        String scopedMerchant = requireMerchantScope(merchant);
        access.requirePermission(cleanActor, scopedMerchant, "order.read");
        validatePageBounds(page, size);
        String cleanState = sanitizeState(state);
        String cleanQ = sanitizeQuery(q);
        String cleanPickupState = sanitizePickupState(pickupState);
        return page(null, scopedMerchant, cleanState, page, size, cleanQ, cleanPickupState);
    }

    public OrderPage platform(String actor, String state, int page, int size, String q) {
        String cleanActor = requireActor(actor);
        access.requireAdmin(cleanActor);
        validatePageBounds(page, size);
        String cleanState = sanitizeState(state);
        String cleanQ = sanitizeQuery(q);
        Instant since = clock.instant().minus(PLATFORM_ORDER_WINDOW);
        List<OrderAggregate> rows = orders.orders(null, null, cleanState, page, size, cleanQ, since);
        List<OrderAggregate> safeRows = rows == null ? List.of() : rows;
        enforceRowScope(safeRows, null, null);
        return new OrderPage(views(safeRows), orders.countOrders(null, null, cleanState, cleanQ, since));
    }

    private OrderPage page(String buyer, String merchant, String state, int page, int size, String q) {
        return page(buyer, merchant, state, page, size, q, "");
    }

    private OrderPage page(String buyer, String merchant, String state, int page, int size, String q, String pickupState) {
        List<OrderAggregate> rows;
        long total;
        if (pickupState == null || pickupState.isBlank()) {
            rows = orders.orders(buyer, merchant, state, page, size, q);
            total = orders.countOrders(buyer, merchant, state, q);
        } else {
            rows = orders.ordersByPickupState(buyer, merchant, state, page, size, q, pickupState);
            total = orders.countOrdersByPickupState(buyer, merchant, state, q, pickupState);
        }
        List<OrderAggregate> safeRows = rows == null ? List.of() : rows;
        enforceRowScope(safeRows, buyer, merchant);
        return new OrderPage(views(safeRows), total);
    }

    public OrderReadModel detail(String actor, String id) {
        String cleanActor = requireActor(actor);
        accounts.requireActive(cleanActor);
        String cleanOrderId = cleanId(id);
        OrderAggregate order = orders.order(cleanOrderId);
        Checks.require(order != null, ResponseCode.NOT_FOUND);
        if (!cleanActor.equals(order.getBuyerId()) && !access.isAdmin(cleanActor)) {
            access.requirePermission(cleanActor, order.getMerchantId(), "order.read");
        }
        return view(order);
    }

    public OrderReadModel view(OrderAggregate order) {
        Checks.require(order != null, ResponseCode.NOT_FOUND);
        return views(List.of(order)).get(0);
    }

    public TradingStatsVO statistics(String actor, String merchant) {
        String cleanActor = requireActor(actor);
        if (merchant == null) {
            access.requireAdmin(cleanActor);
            return orders.statistics(null);
        }
        String scopedMerchant = requireMerchantScope(merchant);
        access.requirePermission(cleanActor, scopedMerchant, "dashboard.read");
        return orders.statistics(scopedMerchant);
    }

    @Override
    public OperationsStatisticsVO operationsStatistics(String actor, String merchant, int periodDays, String to) {
        return operationsStatistics(actor, merchant, periodDays, to, false);
    }

    /**
     * 经营统计只读投影查询（15s 有界短 TTL，上限 128 项）。
     * 每次调用必须先执行实时 RBAC 鉴权，严禁缓存鉴权结论；缓存键严格区分平台/商户作用域、统计窗口与时区，杜绝跨商户串读。
     */
    public OperationsStatisticsVO operationsStatistics(String actor, String merchant, int periodDays, String to, boolean bypassCache) {
        String cleanActor = requireActor(actor);
        String scopedMerchant;
        if (merchant == null) {
            access.requireAdmin(cleanActor);
            scopedMerchant = null;
        } else {
            scopedMerchant = requireMerchantScope(merchant);
            access.requirePermission(cleanActor, scopedMerchant, "dashboard.read");
        }
        Checks.require(periodDays == 7 || periodDays == 30, ResponseCode.ILLEGAL_PARAMETER);
        Checks.require(to == null || (!hasControlChar(to) && to.length() <= 64), ResponseCode.ILLEGAL_PARAMETER);
        boolean rollingNow = to == null || to.isBlank();
        Instant now = clock.instant();
        Instant end;
        try {
            end = rollingNow ? now : parseStatisticsEnd(to.strip());
        } catch (DateTimeParseException e) {
            throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        Checks.require(!end.isAfter(now.plusSeconds(5)), ResponseCode.ILLEGAL_PARAMETER);
        Instant start = end.atZone(STATISTICS_ZONE).minusDays(periodDays).toInstant();

        String scopeType = scopedMerchant == null ? SCOPE_PLATFORM : SCOPE_MERCHANT;
        String scopeId = scopedMerchant == null ? SCOPE_PLATFORM : scopedMerchant;
        OperationsStatsCacheKey cacheKey = new OperationsStatsCacheKey(
            scopeType,
            scopeId,
            periodDays,
            rollingNow ? null : start,
            rollingNow ? null : end,
            STATISTICS_ZONE.getId(),
            rollingNow
        );
        if (!bypassCache) {
            OperationsStatisticsVO cached = readCachedOperationsStats(cacheKey, now);
            if (cached != null) {
                return cached;
            }
        }
        long expectedInvalidationVersion = currentStatsInvalidationVersion();

        // 在锁外执行聚合 SQL，避免阻塞其他商户或平台的缓存读写。
        OperationsStatisticsVO fresh = orders.operationsStatistics(scopedMerchant, start, end, now, STATISTICS_ZONE.getId());
        if (fresh != null) {
            storeCachedOperationsStats(cacheKey, fresh, now, expectedInvalidationVersion);
        }
        return fresh;
    }

    /** 清空全部经营统计只读快照缓存。 */
    @Transactional(propagation = Propagation.SUPPORTS)
    public void invalidateOperationsStatistics() {
        synchronized (statsCacheLock) {
            statsInvalidationVersion++;
            operationsStatsCache.clear();
        }
    }

    /** 按平台（merchantOrNull == null）或指定商户作用域清空经营统计缓存。 */
    @Transactional(propagation = Propagation.SUPPORTS)
    public void invalidateOperationsStatistics(String merchantOrNull) {
        String cleanMerchant = merchantOrNull == null ? null : merchantOrNull.strip();
        String scopeType = cleanMerchant == null ? SCOPE_PLATFORM : SCOPE_MERCHANT;
        String scopeId = cleanMerchant == null ? SCOPE_PLATFORM : cleanMerchant;
        synchronized (statsCacheLock) {
            statsInvalidationVersion++;
            operationsStatsCache.keySet().removeIf(key -> scopeType.equals(key.scopeType()) && scopeId.equals(key.scopeId()));
        }
    }

    private long currentStatsInvalidationVersion() {
        synchronized (statsCacheLock) {
            return statsInvalidationVersion;
        }
    }

    private OperationsStatisticsVO readCachedOperationsStats(OperationsStatsCacheKey key, Instant now) {
        synchronized (statsCacheLock) {
            CachedOperationsStats entry = operationsStatsCache.get(key);
            if (entry == null) {
                return null;
            }
            if (!now.isBefore(entry.expiresAt())) {
                operationsStatsCache.remove(key);
                return null;
            }
            return entry.snapshot();
        }
    }

    private void storeCachedOperationsStats(OperationsStatsCacheKey key, OperationsStatisticsVO snapshot, Instant now, long expectedInvalidationVersion) {
        synchronized (statsCacheLock) {
            if (statsInvalidationVersion != expectedInvalidationVersion) {
                return;
            }
            operationsStatsCache.put(key, new CachedOperationsStats(snapshot, now.plus(OPERATIONS_STATS_CACHE_TTL)));
        }
    }

    private Instant parseStatisticsEnd(String value) {
        try {
            return Instant.parse(value);
        } catch (DateTimeParseException ignored) {
            return OffsetDateTime.parse(value).toInstant();
        }
    }

    @Override
    public List<AfterSaleVO> merchantAfterSales(String actor, String merchant, String state, int page, int size) {
        String cleanActor = requireActor(actor);
        String scopedMerchant = requireMerchantScope(merchant);
        access.requirePermission(cleanActor, scopedMerchant, "aftersale.read");
        validatePageBounds(page, size);
        String cleanState = sanitizeState(state);
        List<AfterSaleVO> rows = afterSales.afterSales(null, scopedMerchant, cleanState, page, size);
        List<AfterSaleVO> safeRows = rows == null ? List.of() : rows;
        for (AfterSaleVO row : safeRows) {
            Checks.require(row != null && scopedMerchant.equals(row.merchantId()), ResponseCode.AUTH_FORBIDDEN);
        }
        return safeRows;
    }

    @Override
    public long countMerchantAfterSales(String actor, String merchant, String state) {
        String cleanActor = requireActor(actor);
        String scopedMerchant = requireMerchantScope(merchant);
        access.requirePermission(cleanActor, scopedMerchant, "aftersale.read");
        return afterSales.countAfterSales(null, scopedMerchant, sanitizeState(state));
    }

    /** 售后审阅者只需 aftersale.read 即可读取该订单的真实处理历程，不扩大到订单详情。 */
    @Override
    public List<OrderEventVO> merchantAfterSaleHistory(String actor, String merchant, String orderId) {
        String cleanActor = requireActor(actor);
        String scopedMerchant = requireMerchantScope(merchant);
        access.requirePermission(cleanActor, scopedMerchant, "aftersale.read");
        String cleanOrderId = cleanId(orderId);
        OrderAggregate order = orders.order(cleanOrderId);
        Checks.require(order != null && scopedMerchant.equals(order.getMerchantId()), ResponseCode.NOT_FOUND);
        List<AfterSaleVO> orderAfterSales = afterSales.afterSalesByOrders(List.of(cleanOrderId));
        boolean hasMerchantAfterSale =
            orderAfterSales != null &&
            orderAfterSales.stream().anyMatch(a -> a != null && cleanOrderId.equals(a.orderId()) && scopedMerchant.equals(a.merchantId()));
        Checks.require(hasMerchantAfterSale, ResponseCode.NOT_FOUND);
        List<OrderEventVO> rawEvents = events.events(cleanOrderId);
        if (rawEvents == null || rawEvents.isEmpty()) return List.of();
        return rawEvents
            .stream()
            .filter(e -> e != null && (e.orderId() == null || cleanOrderId.equals(e.orderId())))
            .toList();
    }

    @Override
    public List<AfterSaleVO> platformAfterSales(String actor, String state, int page, int size) {
        String cleanActor = requireActor(actor);
        access.requireAdmin(cleanActor);
        validatePageBounds(page, size);
        List<AfterSaleVO> rows = afterSales.afterSales(null, null, sanitizeState(state), page, size);
        return rows == null ? List.of() : rows;
    }

    @Override
    public long countPlatformAfterSales(String actor, String state) {
        String cleanActor = requireActor(actor);
        access.requireAdmin(cleanActor);
        return afterSales.countAfterSales(null, null, sanitizeState(state));
    }

    @Override
    public List<cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO> productReviews(String productId, int limit) {
        String cleanProductId = cleanId(productId);
        return orders.reviewsByProduct(cleanProductId, Math.max(1, Math.min(limit, 100)));
    }

    private List<OrderReadModel> views(List<OrderAggregate> page) {
        if (page == null || page.isEmpty()) return List.of();
        Map<String, OrderAggregate> ordersById = new HashMap<>(page.size() * 2);
        List<String> ids = new ArrayList<>(page.size());
        for (OrderAggregate o : page) {
            if (o != null && o.getId() != null) {
                ordersById.putIfAbsent(o.getId(), o);
                ids.add(o.getId());
            }
        }
        if (ids.isEmpty()) return List.of();
        var rawPickups = fulfillment.pickupsByOrders(ids);
        Map<String, PickupVO> pickups = new HashMap<>();
        if (rawPickups != null) {
            for (PickupVO p : rawPickups) {
                if (p != null && p.orderId() != null) {
                    OrderAggregate owner = ordersById.get(p.orderId());
                    PickupVO safePickup = owner == null ? null : sanitizePickupForReadView(owner, p);
                    if (safePickup != null) {
                        pickups.putIfAbsent(safePickup.orderId(), safePickup);
                    }
                }
            }
        }
        var rawRefunds = afterSales.afterSalesByOrders(ids);
        Map<String, AfterSaleVO> refunds = new HashMap<>();
        if (rawRefunds != null) {
            for (AfterSaleVO a : rawRefunds) {
                if (a != null && a.orderId() != null) {
                    OrderAggregate owner = ordersById.get(a.orderId());
                    AfterSaleVO safeRefund = owner == null ? null : sanitizeAfterSaleForReadView(owner, a);
                    if (safeRefund != null) {
                        refunds.putIfAbsent(safeRefund.orderId(), safeRefund);
                    }
                }
            }
        }
        var rawMerchants = merchants.findAll(page.stream().map(OrderAggregate::getMerchantId).distinct().toList());
        Map<String, String> names = new HashMap<>();
        if (rawMerchants != null) {
            for (MerchantVO m : rawMerchants) {
                if (m != null && m.id() != null) {
                    names.putIfAbsent(m.id(), m.name());
                }
            }
        }
        var timelines = events.eventsByOrders(ids);
        Map<String, List<OrderEventVO>> safeTimelines = timelines == null ? Map.of() : timelines;
        Set<String> reviewed = orders.reviewedOrderIds(ids);
        return page
            .stream()
            .map(o -> {
                String name = names.get(o.getMerchantId());
                if (name == null) throw new IllegalStateException("订单所属商户丢失");
                PickupVO pickup = sanitizePickupForReadView(o, pickups.get(o.getId()));
                AfterSaleVO refund = sanitizeAfterSaleForReadView(o, refunds.get(o.getId()));
                List<OrderEventVO> orderEvents = safeTimelines
                    .getOrDefault(o.getId(), List.of())
                    .stream()
                    .filter(e -> e != null && (e.orderId() == null || o.getId().equals(e.orderId())))
                    .toList();
                return new OrderReadModel(o, name, pickup, refund, orderEvents, reviewed != null && reviewed.contains(o.getId()));
            })
            .toList();
    }

    /** 只读视图剥离自提凭证摘要与 6 位码摘要，并二次校验归属订单/商户/买家，防止跨租户或敏感摘要泄露。 */
    private static PickupVO sanitizePickupForReadView(OrderAggregate order, PickupVO pickup) {
        if (pickup == null) {
            return null;
        }
        if (!order.getId().equals(pickup.orderId()) || !order.getMerchantId().equals(pickup.merchantId()) || !order.getBuyerId().equals(pickup.buyerId())) {
            return null;
        }
        String safeCode = pickup.pickupCode();
        if (safeCode != null && (hasControlChar(safeCode) || safeCode.length() > 16)) {
            safeCode = "";
        }
        return new PickupVO(
            pickup.id(),
            pickup.orderId(),
            pickup.merchantId(),
            pickup.storeId(),
            pickup.buyerId(),
            pickup.status(),
            null,
            pickup.expiresAt(),
            safeCode,
            null
        );
    }

    /** 二次校验售后记录与订单的租户归属一致，防止关联投影错配泄露跨商户或跨买家信息。 */
    private static AfterSaleVO sanitizeAfterSaleForReadView(OrderAggregate order, AfterSaleVO afterSale) {
        if (afterSale == null) {
            return null;
        }
        if (
            !order.getId().equals(afterSale.orderId()) ||
            !order.getMerchantId().equals(afterSale.merchantId()) ||
            !order.getBuyerId().equals(afterSale.buyerId())
        ) {
            return null;
        }
        return afterSale;
    }

    private static void enforceRowScope(List<OrderAggregate> rows, String expectedBuyer, String expectedMerchant) {
        for (OrderAggregate row : rows) {
            Checks.require(row != null, ResponseCode.AUTH_FORBIDDEN);
            if (expectedBuyer != null) {
                Checks.require(expectedBuyer.equals(row.getBuyerId()), ResponseCode.AUTH_FORBIDDEN);
            }
            if (expectedMerchant != null) {
                Checks.require(expectedMerchant.equals(row.getMerchantId()), ResponseCode.AUTH_FORBIDDEN);
            }
        }
    }

    private static String requireActor(String actor) {
        Checks.require(
            actor != null && actor.length() <= 128 && !actor.isBlank() && !hasControlChar(actor) && actor.strip().length() <= 64,
            ResponseCode.AUTH_UNAUTHENTICATED
        );
        return actor.strip();
    }

    private static String requireMerchantScope(String merchant) {
        Checks.require(merchant != null && !merchant.isBlank(), ResponseCode.AUTH_FORBIDDEN);
        Checks.require(merchant.length() <= 128 && !hasControlChar(merchant) && merchant.strip().length() <= 64, ResponseCode.ILLEGAL_PARAMETER);
        return merchant.strip();
    }

    private static String cleanId(String id) {
        Checks.require(id != null && id.length() <= 128 && !id.isBlank() && !hasControlChar(id) && id.strip().length() <= 64, ResponseCode.ILLEGAL_PARAMETER);
        return id.strip();
    }

    private static void validatePageBounds(int page, int size) {
        Checks.offset(page, size);
    }

    private static String sanitizeState(String state) {
        if (state == null) return null;
        Checks.require(state.length() <= 128 && !hasControlChar(state) && state.strip().length() <= 64, ResponseCode.ILLEGAL_PARAMETER);
        return state.strip();
    }

    private static String sanitizeQuery(String q) {
        if (q == null) return "";
        Checks.require(!hasControlChar(q) && q.length() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        return q.strip();
    }

    private static String sanitizePickupState(String pickupState) {
        if (pickupState == null) return "";
        Checks.require(pickupState.length() <= 64 && !hasControlChar(pickupState) && pickupState.strip().length() <= 32, ResponseCode.ILLEGAL_PARAMETER);
        return pickupState.strip();
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }
}
