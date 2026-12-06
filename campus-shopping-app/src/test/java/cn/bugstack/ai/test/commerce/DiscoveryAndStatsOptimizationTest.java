package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryCaseImpl;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryRankingPolicy;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.trading.impl.OrderQueryCaseImpl;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.test.util.ReflectionTestUtils;

/** 发现页投影缓存、校园时段柔和重排、共购/同店去重及经营统计 RBAC-first 短 TTL 缓存验证。 */
class DiscoveryAndStatsOptimizationTest {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> current;
        private final ZoneId zone;

        private MutableClock(Instant initial, ZoneId zone) {
            this.current = new AtomicReference<>(initial);
            this.zone = zone;
        }

        void advance(Duration delta) {
            current.updateAndGet(now -> now.plus(delta));
        }

        @Override
        public ZoneId getZone() {
            return zone;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return new MutableClock(current.get(), zone);
        }

        @Override
        public Instant instant() {
            return current.get();
        }
    }

    private ProductReadModel product(
        String id,
        String merchantId,
        String title,
        String description,
        String category,
        String specKey,
        String status,
        long stock
    ) {
        var aggregate = new ProductAggregate(
            id,
            merchantId,
            "store-" + merchantId,
            title,
            description,
            category,
            "",
            status,
            0,
            List.of(new ProductSkuEntity("sku-" + id, specKey, 800, "ACTIVE", 0))
        );
        return ProductReadModel.from(
            aggregate,
            "校园自提店-" + merchantId,
            Map.of("sku-" + id, new StockVO(merchantId, "store-" + merchantId, "sku-" + id, stock, 0L, 0L)),
            List.of()
        );
    }

    private ProductReadModel sellable(String id, String merchantId, String title, String description, String category) {
        return product(id, merchantId, title, description, category, "标准装", "PUBLISHED", 10L);
    }

    private OperationsStatisticsVO stats(Instant start, Instant end, long totalOrders, long completedAmountCent) {
        return new OperationsStatisticsVO(start, end, "Asia/Shanghai", end, totalOrders, totalOrders, 0L, completedAmountCent, List.of(), List.of(), List.of());
    }

    @Test
    void hotAndAnonymousProjectionsAvoidRedundantCteScansButAlwaysRehydrateLiveCatalogTruth() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var clock = new MutableClock(ZonedDateTime.of(2026, 12, 6, 10, 45, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC);

        var p1 = sellable("p1", "m1", "经典笔记本", "通用商品", "daily");
        var p2 = sellable("p2", "m1", "校园抽纸", "通用商品", "daily");
        var p3ZeroStock = product("p3", "m1", "无库存商品", "已售罄", "daily", "单件", "PUBLISHED", 0L);

        when(catalogRead.hotProductIds()).thenReturn(List.of("p1", "p2", "p3"));
        when(catalogRead.homeRecommendationIds(null, List.of())).thenReturn(List.of("p1", "p2", "p3"));
        when(catalogQuery.publicByIds(List.of("p1", "p2", "p3")))
            .thenReturn(List.of(p1, p2, p3ZeroStock))
            // 第二次水化模拟 p1 刚下架（publicByIds 不再返回）且 p3 仍无库存。
            .thenReturn(List.of(p2, p3ZeroStock))
            .thenReturn(List.of(p2));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);

        var first = useCase.home(null);
        assertEquals(
            List.of("p1", "p2"),
            first
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p1", "p2"),
            first
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // 10s 内命中投影缓存，不重复执行热榜/冷启动 CTE，但仍实时调用 publicByIds 过滤掉已下架的 p1 与零库存的 p3。
        clock.advance(Duration.ofSeconds(10));
        var second = useCase.home(null);
        assertEquals(
            List.of("p2"),
            second
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p2"),
            second
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogRead, times(1)).hotProductIds();
        verify(catalogRead, times(1)).homeRecommendationIds(null, List.of());
        verify(catalogQuery, times(2)).publicByIds(List.of("p1", "p2", "p3"));

        // 超过 15s TTL 后自动过期回源。
        clock.advance(Duration.ofSeconds(5));
        when(catalogRead.hotProductIds()).thenReturn(List.of("p2"));
        when(catalogRead.homeRecommendationIds(null, List.of())).thenReturn(List.of("p2"));
        when(catalogQuery.publicByIds(List.of("p2"))).thenReturn(List.of(p2));

        var third = useCase.home(null);
        assertEquals(
            List.of("p2"),
            third
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogRead, times(2)).hotProductIds();
        verify(catalogRead, times(2)).homeRecommendationIds(null, List.of());

        // 显式失效投影后，即使仍在 TTL 内也立即回源。
        useCase.invalidateDiscoveryProjections();
        useCase.home(null);
        verify(catalogRead, times(3)).hotProductIds();
        verify(catalogRead, times(3)).homeRecommendationIds(null, List.of());
    }

    @Test
    void loggedInFavoritesFootprintsAndItemCfRecommendationsNeverLeakAcrossUsers() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var redis = mock(ICampusRedisPort.class);
        // 早八时段：验证登录用户显式 ItemCF 首推不会被时段微调打乱，且用户私有数据绝不跨用户复用。
        var clock = new MutableClock(ZonedDateTime.of(2026, 12, 6, 8, 30, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC);

        var pen = sellable("p-pen", "m1", "考试速干中性笔", "黑色碳素书写", "stationery");
        var coffee = sellable("p-coffee", "m1", "冰萃美式黑咖啡", "早八提神早餐咖啡", "drink");
        var lamp = sellable("p-lamp", "m1", "护眼学习台灯", "宿舍书桌台灯", "daily");
        var soldOut = product("p-soldout", "m1", "售罄笔记本", "缺货文具", "stationery", "B5", "PUBLISHED", 0L);

        when(redis.topHotKeywords(10)).thenReturn(List.of("咖啡"));
        when(redis.topSellingProductIds(8)).thenReturn(List.of());
        when(catalogRead.hotProductIds()).thenReturn(List.of("p-pen", "p-coffee"));

        when(catalogRead.favoriteProductIds("u1", 100)).thenReturn(List.of("p-pen"));
        when(redis.recentFootprintProductIds("u1", 8)).thenReturn(List.of("p-lamp"));
        when(catalogRead.homeRecommendationIds("u1", List.of("p-lamp"))).thenReturn(List.of("p-soldout", "p-pen", "p-coffee"));

        when(catalogRead.favoriteProductIds("u2", 100)).thenReturn(List.of("p-coffee"));
        when(redis.recentFootprintProductIds("u2", 8)).thenReturn(List.of("p-coffee"));
        when(catalogRead.homeRecommendationIds("u2", List.of("p-coffee"))).thenReturn(List.of("p-lamp"));

        when(catalogQuery.publicByIds(anyList())).thenReturn(List.of(pen, coffee, lamp, soldOut));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);
        ReflectionTestUtils.setField(useCase, "redisHub", redis);

        var u1Snap = useCase.home("u1");
        clock.advance(Duration.ofSeconds(2));
        var u2Snap = useCase.home("u2");

        // 公开热榜共享 15s 投影缓存，早八时段咖啡柔和上浮。
        verify(catalogRead, times(1)).hotProductIds();
        assertEquals(
            List.of("p-coffee", "p-pen"),
            u1Snap
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // u1 的个性化推荐过滤掉零库存 p-soldout，但严格保持 ItemCF 顺序 [p-pen, p-coffee] 不被早八咖啡覆盖。
        assertEquals(List.of("p-pen"), u1Snap.favoriteProductIds());
        assertEquals(
            List.of("p-lamp"),
            u1Snap
                .recentProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p-pen", "p-coffee"),
            u1Snap
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // u2 完全拿到自己的收藏、足迹与个性化推荐，零串号。
        assertEquals(List.of("p-coffee"), u2Snap.favoriteProductIds());
        assertEquals(
            List.of("p-coffee"),
            u2Snap
                .recentProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p-lamp"),
            u2Snap
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogRead, times(1)).homeRecommendationIds("u1", List.of("p-lamp"));
        verify(catalogRead, times(1)).homeRecommendationIds("u2", List.of("p-coffee"));
    }

    @Test
    void hotBlendingCombinesMysqlAndRedisTrendingWhileFilteringUnavailableRedisEntries() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var redis = mock(ICampusRedisPort.class);
        var clock = Clock.fixed(ZonedDateTime.of(2026, 12, 6, 4, 0, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC);

        var stable = sellable("p-stable", "m1", "经典商品A", "常青", "daily");
        var steady = sellable("p-steady", "m1", "热销商品B", "双榜命中", "daily");
        var surge = sellable("p-surge", "m1", "飙升新品C", "实时飙升", "daily");
        var soldOutRedis = product("p-soldout-redis", "m1", "Redis残留零库存", "已售罄", "daily", "默认", "PUBLISHED", 0L);

        when(catalogRead.hotProductIds()).thenReturn(List.of("p-stable", "p-steady"));
        when(catalogRead.homeRecommendationIds(null, List.of())).thenReturn(List.of("p-stable"));
        when(redis.topHotKeywords(10)).thenReturn(List.of());
        when(redis.topSellingProductIds(8)).thenReturn(List.of("p-steady", "p-unpublished-redis", "p-soldout-redis", "p-surge"));
        // publicByIds 不会返回已下架的 p-unpublished-redis，返回零库存的 p-soldout-redis 由策略过滤。
        when(catalogQuery.publicByIds(anyList())).thenReturn(List.of(stable, steady, surge, soldOutRedis));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);
        ReflectionTestUtils.setField(useCase, "redisHub", redis);

        var snap = useCase.home(null);
        List<String> hotIds = snap
            .hotProducts()
            .stream()
            .map(m -> m.product().getId())
            .toList();
        assertEquals(List.of("p-steady", "p-stable", "p-surge"), hotIds);
        assertFalse(hotIds.contains("p-unpublished-redis"));
        assertFalse(hotIds.contains("p-soldout-redis"));
    }

    @Test
    void campusDaypartSoftRankingIsDeterministicAcrossAllWindowsAndRespectsSellability() {
        var coffee = sellable("p-coffee", "m1", "12h低温冰萃美式黑咖啡", "早八急救提神", "drink");
        var lunchMeal = sellable("p-lunch", "m1", "鸡胸肉轻食午餐便当", "低脂饱腹午饭套餐", "food");
        var studyLamp = sellable("p-lamp", "m1", "国AA级护眼学习台灯", "宿舍熄灯自习神器", "daily");
        var lateNoodles = sellable("p-noodles", "m1", "日式浓汤豚骨泡面杯面", "深夜赶论文治愈夜宵", "food");
        var soldOutCoffee = product("p-coffee-soldout", "m1", "现磨早餐牛奶咖啡", "已售罄", "drink", "大杯", "PUBLISHED", 0L);
        var unpublishedMeal = product("p-meal-unpub", "m1", "下架午餐套餐", "已下架", "food", "单份", "UNPUBLISHED", 20L);

        List<ProductReadModel> candidates = List.of(coffee, lunchMeal, studyLamp, lateNoodles, soldOutCoffee, unpublishedMeal);

        // 早晨 08:30（验证 UTC 时钟同样按 Asia/Shanghai 正确映射）
        var morningPolicy = new DiscoveryRankingPolicy(Clock.fixed(Instant.parse("2026-12-06T00:30:00Z"), ZoneOffset.UTC));
        assertEquals(DiscoveryRankingPolicy.CampusDaypart.MORNING, morningPolicy.currentDaypart());
        var morningRanked = morningPolicy.rerankWithDaypart(candidates, 8);
        assertEquals("p-coffee", morningRanked.get(0).product().getId());
        assertEquals(4, morningRanked.size());

        // 午间 12:30
        var lunchPolicy = new DiscoveryRankingPolicy(Clock.fixed(ZonedDateTime.of(2026, 12, 6, 12, 30, 0, 0, SHANGHAI).toInstant(), SHANGHAI));
        assertEquals(DiscoveryRankingPolicy.CampusDaypart.LUNCH, lunchPolicy.currentDaypart());
        var lunchRanked = lunchPolicy.rerankWithDaypart(candidates, 8);
        assertEquals("p-lunch", lunchRanked.get(0).product().getId());
        assertEquals(4, lunchRanked.size());

        // 自习时段 16:00
        var studyPolicy = new DiscoveryRankingPolicy(Clock.fixed(ZonedDateTime.of(2026, 12, 6, 16, 0, 0, 0, SHANGHAI).toInstant(), SHANGHAI));
        assertEquals(DiscoveryRankingPolicy.CampusDaypart.STUDY, studyPolicy.currentDaypart());
        var studyRanked = studyPolicy.rerankWithDaypart(candidates, 8);
        assertEquals("p-lamp", studyRanked.get(0).product().getId());
        assertEquals(4, studyRanked.size());

        // 夜宵时段 22:30 与跨午夜 01:15
        var lateEveningPolicy = new DiscoveryRankingPolicy(Clock.fixed(ZonedDateTime.of(2026, 12, 6, 22, 30, 0, 0, SHANGHAI).toInstant(), SHANGHAI));
        var postMidnightPolicy = new DiscoveryRankingPolicy(Clock.fixed(ZonedDateTime.of(2026, 12, 7, 1, 15, 0, 0, SHANGHAI).toInstant(), SHANGHAI));
        assertEquals(DiscoveryRankingPolicy.CampusDaypart.LATE_NIGHT, lateEveningPolicy.currentDaypart());
        assertEquals(DiscoveryRankingPolicy.CampusDaypart.LATE_NIGHT, postMidnightPolicy.currentDaypart());
        assertEquals("p-noodles", lateEveningPolicy.rerankWithDaypart(candidates, 8).get(0).product().getId());
        assertEquals("p-noodles", postMidnightPolicy.rerankWithDaypart(candidates, 8).get(0).product().getId());

        // 非高峰时段 04:00 与 10:45 严格维持原始可售顺序
        for (var offPeakTime : List.of(
            ZonedDateTime.of(2026, 12, 6, 4, 0, 0, 0, SHANGHAI).toInstant(),
            ZonedDateTime.of(2026, 12, 6, 10, 45, 0, 0, SHANGHAI).toInstant()
        )) {
            var offPeakPolicy = new DiscoveryRankingPolicy(Clock.fixed(offPeakTime, SHANGHAI));
            assertEquals(DiscoveryRankingPolicy.CampusDaypart.OFF_PEAK, offPeakPolicy.currentDaypart());
            assertEquals(
                List.of("p-coffee", "p-lunch", "p-lamp", "p-noodles"),
                offPeakPolicy
                    .rerankWithDaypart(candidates, 8)
                    .stream()
                    .map(m -> m.product().getId())
                    .toList()
            );
        }
    }

    @Test
    void recommendationsDeduplicateCoPurchaseAndSameStoreAndRevalidateCachedStoreIds() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var redis = mock(ICampusRedisPort.class);
        var clock = new MutableClock(Instant.parse("2026-12-06T06:00:00Z"), ZoneOffset.UTC);

        var p1 = sellable("p1", "m1", "目标商品", "描述", "food");
        var p2 = sellable("p2", "m1", "共购同店商品", "描述", "food");
        var p3 = sellable("p3", "m2", "跨店共购商品", "描述", "drink");
        var p4 = sellable("p4", "m1", "同店热销商品A", "描述", "food");
        var p5 = sellable("p5", "m1", "同店热销商品B", "描述", "food");
        var pZero = product("p-zero", "m1", "零库存商品", "售罄", "food", "单件", "PUBLISHED", 0L);

        when(catalogQuery.detail("p1")).thenReturn(p1);
        when(catalogQuery.detail("p4")).thenReturn(p4);
        when(redis.coPurchasedProductIds("p1", 12)).thenReturn(List.of("p1", "p2", "p2", "p-unpub", "p-zero", "p3"));
        when(redis.coPurchasedProductIds("p4", 12)).thenReturn(List.of());
        when(catalogQuery.publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC")).thenReturn(List.of(p1, p2, p4, pZero, p5));
        when(catalogQuery.publicByIds(List.of("p2", "p-unpub", "p-zero", "p3"))).thenReturn(List.of(p2, pZero, p3));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);
        ReflectionTestUtils.setField(useCase, "redisHub", redis);

        var first = useCase.recommendations("p1");
        assertEquals(
            List.of("p2", "p3"),
            first
                .boughtTogether()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        // 同店热销排除目标商品 p1、零库存 p-zero，并去除已在 boughtTogether 中的 p2。
        assertEquals(
            List.of("p4", "p5"),
            first
                .sameStoreHot()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogQuery, times(1)).publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC");

        // 10s 内同店另一商品 p4 命中 20s 同店投影缓存，但仍经 publicByIds 实时水化：此时 p5 刚下架会被立刻过滤。
        clock.advance(Duration.ofSeconds(10));
        when(catalogQuery.publicByIds(List.of("p1", "p2", "p5"))).thenReturn(List.of(p1, p2));
        var second = useCase.recommendations("p4");
        assertEquals(
            List.of("p1", "p2"),
            second
                .sameStoreHot()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogQuery, times(1)).publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC");

        // 超过 20s TTL 后重新回源销量排序。
        clock.advance(Duration.ofSeconds(11));
        useCase.recommendations("p4");
        verify(catalogQuery, times(2)).publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC");
    }

    @Test
    void operationsStatisticsEnforcesLiveRbacBeforeCacheHitAndIsolatesScopes() {
        var orders = mock(IOrderQueryService.class);
        var access = mock(IAccessService.class);
        var clock = new MutableClock(Instant.parse("2026-12-06T08:00:00Z"), ZoneOffset.UTC);

        Instant end = Instant.parse("2026-12-06T08:00:00Z");
        Instant start = end.atZone(SHANGHAI).minusDays(7).toInstant();
        var m1Stats = stats(start, end, 12, 12000);
        var m2Stats = stats(start, end, 3, 3000);
        var platformStats = stats(start, end, 99, 99000);
        var merchantNamedPlatformStats = stats(start, end, 5, 5000);

        when(orders.operationsStatistics(eq("m1"), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(m1Stats);
        when(orders.operationsStatistics(eq("m2"), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(m2Stats);
        when(orders.operationsStatistics(isNull(), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(platformStats);
        when(orders.operationsStatistics(eq("PLATFORM"), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(merchantNamedPlatformStats);

        var query = new OrderQueryCaseImpl(
            orders,
            mock(IAfterSaleQueryService.class),
            mock(IFulfillmentService.class),
            mock(IOrderEventService.class),
            mock(IMerchantService.class),
            access,
            mock(IUserAccountService.class),
            clock
        );

        // 1. 授权用户 u1 预热 m1 缓存；u2 在 15s 内复用缓存但必须实时通过 RBAC 校验。
        assertEquals(12, query.operationsStatistics("u1", "m1", 7, null).totalOrders());
        clock.advance(Duration.ofSeconds(5));
        assertEquals(12, query.operationsStatistics("u2", "m1", 7, null).totalOrders());
        verify(orders, times(1)).operationsStatistics(eq("m1"), any(), any(), any(), eq("Asia/Shanghai"));
        verify(access).requirePermission("u1", "m1", "dashboard.read");
        verify(access).requirePermission("u2", "m1", "dashboard.read");

        // 2. 撤销 u1 权限后，即使 m1 缓存仍有效，也必须立刻拒绝，绝不返回缓存快照。
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("u1", "m1", "dashboard.read");
        assertEquals("A0006", assertThrows(AppException.class, () -> query.operationsStatistics("u1", "m1", 7, null)).getCode());

        // 3. 跨商户（m2）、平台（null）以及名为 "PLATFORM" 的商户互不串读。
        assertEquals(3, query.operationsStatistics("u-m2", "m2", 7, null).totalOrders());
        assertEquals(99, query.operationsStatistics("admin-1", null, 7, null).totalOrders());
        assertEquals(5, query.operationsStatistics("u-plat-merchant", "PLATFORM", 7, null).totalOrders());

        // 4. 平台管理员被撤权后同样立刻拒绝。
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("revoked-admin");
        assertEquals("A0006", assertThrows(AppException.class, () -> query.operationsStatistics("revoked-admin", null, 7, null)).getCode());
    }

    @Test
    void operationsStatisticsSupportsBypassInvalidationTtlExpiryAndBoundedLruEviction() {
        var orders = mock(IOrderQueryService.class);
        var access = mock(IAccessService.class);
        var clock = new MutableClock(Instant.parse("2026-12-06T08:00:00Z"), ZoneOffset.UTC);

        Instant fixedEnd = Instant.parse("2026-12-05T16:00:00Z");
        Instant fixedStart = fixedEnd.atZone(SHANGHAI).minusDays(7).toInstant();
        var v1 = stats(fixedStart, fixedEnd, 10, 10000);
        var v2 = stats(fixedStart, fixedEnd, 15, 15000);
        var v3 = stats(fixedStart, fixedEnd, 20, 20000);

        when(orders.operationsStatistics(eq("m1"), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(v1, v2, v3, v3);

        var query = new OrderQueryCaseImpl(
            orders,
            mock(IAfterSaleQueryService.class),
            mock(IFulfillmentService.class),
            mock(IOrderEventService.class),
            mock(IMerchantService.class),
            access,
            mock(IUserAccountService.class),
            clock
        );

        // 等价时区表示（Z 与 +08:00）归一化到同一 periodStart/periodEnd，命中缓存。
        assertEquals(10, query.operationsStatistics("u1", "m1", 7, "2026-12-05T16:00:00Z").totalOrders());
        assertEquals(10, query.operationsStatistics("u1", "m1", 7, "2026-12-06T00:00:00+08:00").totalOrders());
        verify(orders, times(1)).operationsStatistics(eq("m1"), eq(fixedStart), eq(fixedEnd), any(), eq("Asia/Shanghai"));

        // 显式 bypassCache=true 立即回源刷新，后续读取看到最新值。
        assertEquals(15, query.operationsStatistics("u1", "m1", 7, "2026-12-05T16:00:00Z", true).totalOrders());
        assertEquals(15, query.operationsStatistics("u1", "m1", 7, "2026-12-05T16:00:00Z").totalOrders());
        verify(orders, times(2)).operationsStatistics(eq("m1"), eq(fixedStart), eq(fixedEnd), any(), eq("Asia/Shanghai"));

        // 显式失效指定商户缓存后立刻回源。
        query.invalidateOperationsStatistics("m1");
        assertEquals(20, query.operationsStatistics("u1", "m1", 7, "2026-12-05T16:00:00Z").totalOrders());
        verify(orders, times(3)).operationsStatistics(eq("m1"), eq(fixedStart), eq(fixedEnd), any(), eq("Asia/Shanghai"));

        // 超过 15s TTL 后自动过期回源。
        clock.advance(Duration.ofSeconds(15));
        query.operationsStatistics("u1", "m1", 7, "2026-12-05T16:00:00Z");
        verify(orders, times(4)).operationsStatistics(eq("m1"), eq(fixedStart), eq(fixedEnd), any(), eq("Asia/Shanghai"));

        // 清空全部缓存后验证 128 项有界 LRU 淘汰：写入 m-0..m-127 后再写入 m-128..m-255，m-0 必须已被淘汰并重新回源。
        query.invalidateOperationsStatistics();
        when(orders.operationsStatistics(startsWith("m-"), any(), any(), any(), eq("Asia/Shanghai"))).thenReturn(v1);
        for (int i = 0; i < 128; i++) {
            query.operationsStatistics("u-lru", "m-" + i, 7, null);
        }
        // m-0 仍在 128 容量内，命中缓存。
        query.operationsStatistics("u-lru", "m-0", 7, null);
        verify(orders, times(1)).operationsStatistics(eq("m-0"), any(), any(), any(), eq("Asia/Shanghai"));

        // 再插入 128 个新商户（m-128..m-255），触发 LRU 淘汰 m-0。
        for (int i = 128; i < 256; i++) {
            query.operationsStatistics("u-lru", "m-" + i, 7, null);
        }
        query.operationsStatistics("u-lru", "m-0", 7, null);
        verify(orders, times(2)).operationsStatistics(eq("m-0"), any(), any(), any(), eq("Asia/Shanghai"));
    }

    @Test
    void inactiveSkuWithPositiveStockDoesNotPassSellabilityCheck() {
        var aggregate = new ProductAggregate(
            "p-mixed-sku",
            "m1",
            "store-m1",
            "多规格咖啡",
            "测试SKU状态过滤",
            "drink",
            "",
            "PUBLISHED",
            0,
            List.of(new ProductSkuEntity("sku-inactive", "旧规格", 900, "INACTIVE", 0), new ProductSkuEntity("sku-active-zero", "新规格", 900, "ACTIVE", 0))
        );
        var model = ProductReadModel.from(
            aggregate,
            "校园门店",
            Map.of(
                "sku-inactive",
                new StockVO("m1", "store-m1", "sku-inactive", 50L, 0L, 0L),
                "sku-active-zero",
                new StockVO("m1", "store-m1", "sku-active-zero", 5L, 5L, 0L)
            ),
            List.of()
        );
        assertFalse(DiscoveryRankingPolicy.isSellable(model));
    }

    @Test
    void springContainerWiresCasesCleanlyWithAndWithoutClockBean() {
        for (boolean registerClockBean : List.of(true, false)) {
            try (var ctx = new AnnotationConfigApplicationContext()) {
                ctx.registerBean(ICatalogReadService.class, () -> mock(ICatalogReadService.class));
                ctx.registerBean(ICatalogQueryCase.class, () -> mock(ICatalogQueryCase.class));
                ctx.registerBean(IUserAccountService.class, () -> mock(IUserAccountService.class));
                ctx.registerBean(IAccessService.class, () -> mock(IAccessService.class));
                ctx.registerBean(IOrderQueryService.class, () -> mock(IOrderQueryService.class));
                ctx.registerBean(IAfterSaleQueryService.class, () -> mock(IAfterSaleQueryService.class));
                ctx.registerBean(IFulfillmentService.class, () -> mock(IFulfillmentService.class));
                ctx.registerBean(IOrderEventService.class, () -> mock(IOrderEventService.class));
                ctx.registerBean(IMerchantService.class, () -> mock(IMerchantService.class));
                if (registerClockBean) {
                    ctx.registerBean(Clock.class, () -> Clock.fixed(Instant.parse("2026-12-06T08:00:00Z"), ZoneOffset.UTC));
                }
                ctx.register(DiscoveryCaseImpl.class, OrderQueryCaseImpl.class);
                ctx.refresh();
                assertNotNull(ctx.getBean(DiscoveryCaseImpl.class));
                assertNotNull(ctx.getBean(OrderQueryCaseImpl.class));
            }
        }
    }

    @Test
    void sameStoreHotProjectionEnforcesBounded256LruCapacity() {
        var clock = new MutableClock(Instant.parse("2026-12-06T08:00:00Z"), ZoneOffset.UTC);
        var policy = new DiscoveryRankingPolicy(clock);

        for (int i = 0; i < 256; i++) {
            policy.putSameStoreHotIds("m-" + i, List.of("p-" + i));
        }
        assertEquals(List.of("p-0"), policy.getCachedSameStoreHotIds("m-0").orElseThrow());

        // 再写入 256 个新商户，m-0 必须被 LRU 淘汰，确保缓存严格有界。
        for (int i = 256; i < 512; i++) {
            policy.putSameStoreHotIds("m-" + i, List.of("p-" + i));
        }
        assertTrue(policy.getCachedSameStoreHotIds("m-0").isEmpty());
        assertEquals(List.of("p-511"), policy.getCachedSameStoreHotIds("m-511").orElseThrow());
    }

    @Test
    void invalidationDuringInFlightLoadNeverResurrectsStaleDiscoveryOrStatsCache() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var clock = new MutableClock(ZonedDateTime.of(2026, 12, 6, 10, 45, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC);

        var pOld = sellable("p-old", "m1", "旧商品", "描述", "daily");
        var pNew = sellable("p-new", "m1", "新商品", "描述", "daily");
        var discovery = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);

        var hotLoads = new AtomicInteger();
        when(catalogRead.hotProductIds()).thenAnswer(inv -> {
            if (hotLoads.incrementAndGet() == 1) {
                discovery.invalidateDiscoveryProjections();
                return List.of("p-old");
            }
            return List.of("p-new");
        });
        var anonLoads = new AtomicInteger();
        when(catalogRead.homeRecommendationIds(null, List.of())).thenAnswer(inv -> {
            if (anonLoads.incrementAndGet() == 1) {
                discovery.invalidateDiscoveryProjections();
                return List.of("p-old");
            }
            return List.of("p-new");
        });
        when(catalogQuery.publicByIds(List.of("p-old"))).thenReturn(List.of(pOld));
        when(catalogQuery.publicByIds(List.of("p-new"))).thenReturn(List.of(pNew));

        // 第一次回源期间触发失效：返回当次快照，但绝不写入旧缓存；第二次调用必须重新回源拿到 p-new。
        assertEquals(
            List.of("p-old"),
            discovery
                .home(null)
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p-new"),
            discovery
                .home(null)
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogRead, times(2)).hotProductIds();
        verify(catalogRead, times(2)).homeRecommendationIds(null, List.of());

        // 同店热销回源期间触发失效，同样不得将旧列表写入同店缓存。
        when(catalogQuery.detail("p-old")).thenReturn(pOld);
        var storeLoads = new AtomicInteger();
        when(catalogQuery.publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC")).thenAnswer(inv -> {
            if (storeLoads.incrementAndGet() == 1) {
                discovery.invalidateDiscoveryProjections();
                return List.of(pOld);
            }
            return List.of(pOld, pNew);
        });
        assertTrue(discovery.recommendations("p-old").sameStoreHot().isEmpty());
        assertEquals(
            List.of("p-new"),
            discovery
                .recommendations("p-old")
                .sameStoreHot()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogQuery, times(2)).publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC");

        // 经营统计回源期间触发失效，不得回填旧统计快照。
        var orders = mock(IOrderQueryService.class);
        Instant end = clock.instant();
        Instant start = end.atZone(SHANGHAI).minusDays(7).toInstant();
        var staleStats = stats(start, end, 1, 100);
        var freshStats = stats(start, end, 9, 900);
        var query = new OrderQueryCaseImpl(
            orders,
            mock(IAfterSaleQueryService.class),
            mock(IFulfillmentService.class),
            mock(IOrderEventService.class),
            mock(IMerchantService.class),
            access,
            accounts,
            clock
        );
        var statsLoads = new AtomicInteger();
        when(orders.operationsStatistics(eq("m1"), any(), any(), any(), eq("Asia/Shanghai"))).thenAnswer(inv -> {
            if (statsLoads.incrementAndGet() == 1) {
                query.invalidateOperationsStatistics("m1");
                return staleStats;
            }
            return freshStats;
        });

        assertEquals(1, query.operationsStatistics("u1", "m1", 7, null).totalOrders());
        assertEquals(9, query.operationsStatistics("u1", "m1", 7, null).totalOrders());
        verify(orders, times(2)).operationsStatistics(eq("m1"), any(), any(), any(), eq("Asia/Shanghai"));
    }
}
