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
        accounts.requireActive(actor);
        return page(actor, null, state, page, size, "");
    }

    public OrderPage merchant(String actor, String merchant, String state, int page, int size, String q) {
        access.requirePermission(actor, merchant, "order.read");
        return page(null, merchant, state, page, size, q);
    }

    @Override
    public OrderPage merchant(String actor, String merchant, String state, int page, int size, String q, String pickupState) {
        access.requirePermission(actor, merchant, "order.read");
        return page(null, merchant, state, page, size, q, pickupState);
    }

    public OrderPage platform(String actor, String state, int page, int size, String q) {
        access.requireAdmin(actor);
        Instant since = clock.instant().minus(PLATFORM_ORDER_WINDOW);
        return new OrderPage(views(orders.orders(null, null, state, page, size, q, since)), orders.countOrders(null, null, state, q, since));
    }

    private OrderPage page(String buyer, String merchant, String state, int page, int size, String q) {
        return page(buyer, merchant, state, page, size, q, "");
    }

    private OrderPage page(String buyer, String merchant, String state, int page, int size, String q, String pickupState) {
        if (pickupState == null || pickupState.isBlank()) {
            return new OrderPage(views(orders.orders(buyer, merchant, state, page, size, q)), orders.countOrders(buyer, merchant, state, q));
        }
        return new OrderPage(
            views(orders.ordersByPickupState(buyer, merchant, state, page, size, q, pickupState)),
            orders.countOrdersByPickupState(buyer, merchant, state, q, pickupState)
        );
    }

    public OrderReadModel detail(String actor, String id) {
        accounts.requireActive(actor);
        OrderAggregate order = orders.order(id);
        if (!actor.equals(order.getBuyerId()) && !access.isAdmin(actor)) access.requirePermission(actor, order.getMerchantId(), "order.read");
        return view(order);
    }

    public OrderReadModel view(OrderAggregate order) {
        return views(List.of(order)).get(0);
    }

    public TradingStatsVO statistics(String actor, String merchant) {
        if (merchant == null) access.requireAdmin(actor);
        else access.requirePermission(actor, merchant, "dashboard.read");
        return orders.statistics(merchant);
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
        if (merchant == null) access.requireAdmin(actor);
        else access.requirePermission(actor, merchant, "dashboard.read");
        Checks.require(periodDays == 7 || periodDays == 30, ResponseCode.ILLEGAL_PARAMETER);
        boolean rollingNow = to == null || to.isBlank();
        Instant now = clock.instant();
        Instant end;
        try {
            end = rollingNow ? now : parseStatisticsEnd(to);
        } catch (DateTimeParseException e) {
            throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        Checks.require(!end.isAfter(now.plusSeconds(5)), ResponseCode.ILLEGAL_PARAMETER);
        Instant start = end.atZone(STATISTICS_ZONE).minusDays(periodDays).toInstant();

        String scopeType = merchant == null ? SCOPE_PLATFORM : SCOPE_MERCHANT;
        String scopeId = merchant == null ? SCOPE_PLATFORM : merchant;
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
        OperationsStatisticsVO fresh = orders.operationsStatistics(merchant, start, end, now, STATISTICS_ZONE.getId());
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
        String scopeType = merchantOrNull == null ? SCOPE_PLATFORM : SCOPE_MERCHANT;
        String scopeId = merchantOrNull == null ? SCOPE_PLATFORM : merchantOrNull;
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
        access.requirePermission(actor, merchant, "aftersale.read");
        return afterSales.afterSales(null, merchant, state, page, size);
    }

    @Override
    public long countMerchantAfterSales(String actor, String merchant, String state) {
        access.requirePermission(actor, merchant, "aftersale.read");
        return afterSales.countAfterSales(null, merchant, state);
    }

    /** 售后审阅者只需 aftersale.read 即可读取该订单的真实处理历程，不扩大到订单详情。 */
    @Override
    public List<OrderEventVO> merchantAfterSaleHistory(String actor, String merchant, String orderId) {
        access.requirePermission(actor, merchant, "aftersale.read");
        OrderAggregate order = orders.order(orderId);
        Checks.require(order != null && merchant.equals(order.getMerchantId()), ResponseCode.NOT_FOUND);
        Checks.require(!afterSales.afterSalesByOrders(List.of(orderId)).isEmpty(), ResponseCode.NOT_FOUND);
        return events.events(orderId);
    }

    @Override
    public List<AfterSaleVO> platformAfterSales(String actor, String state, int page, int size) {
        access.requireAdmin(actor);
        return afterSales.afterSales(null, null, state, page, size);
    }

    @Override
    public long countPlatformAfterSales(String actor, String state) {
        access.requireAdmin(actor);
        return afterSales.countAfterSales(null, null, state);
    }

    @Override
    public List<cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO> productReviews(String productId, int limit) {
        return orders.reviewsByProduct(productId, Math.max(1, Math.min(limit, 100)));
    }

    private List<OrderReadModel> views(List<OrderAggregate> page) {
        if (page.isEmpty()) return List.of();
        var ids = page.stream().map(OrderAggregate::getId).toList();
        var pickups = fulfillment
            .pickupsByOrders(ids)
            .stream()
            .collect(Collectors.toMap(PickupVO::orderId, p -> p));
        var refunds = afterSales
            .afterSalesByOrders(ids)
            .stream()
            .collect(Collectors.toMap(AfterSaleVO::orderId, a -> a));
        var names = merchants
            .findAll(page.stream().map(OrderAggregate::getMerchantId).distinct().toList())
            .stream()
            .collect(Collectors.toMap(MerchantVO::id, MerchantVO::name));
        var timelines = events.eventsByOrders(ids);
        Set<String> reviewed = orders.reviewedOrderIds(ids);
        return page
            .stream()
            .map(o -> {
                String name = names.get(o.getMerchantId());
                if (name == null) throw new IllegalStateException("订单所属商户丢失");
                return new OrderReadModel(
                    o,
                    name,
                    pickups.get(o.getId()),
                    refunds.get(o.getId()),
                    timelines.getOrDefault(o.getId(), List.of()),
                    reviewed != null && reviewed.contains(o.getId())
                );
            })
            .toList();
    }
}
