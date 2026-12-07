package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.IDiscoveryCase;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryCaseImpl;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.merchant.IMerchantInsightsCase;
import cn.bugstack.ai.cases.merchant.impl.MerchantInsightsCaseImpl;
import cn.bugstack.ai.cases.merchant.model.MerchantInsightsSnapshot;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.adapter.repository.IOrderRepository;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.domain.trading.service.impl.OrderServiceImpl;
import cn.bugstack.ai.infrastructure.adapter.repository.OrderRepository;
import cn.bugstack.ai.infrastructure.dao.ITradingDao;
import cn.bugstack.ai.infrastructure.dao.po.SkuSoldQuantityPO;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.ApiProtocolExceptionResolver;
import cn.bugstack.ai.trigger.http.DiscoveryController;
import cn.bugstack.ai.trigger.http.MerchantInsightsController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.redisson.api.RBatch;
import org.redisson.api.RScoredSortedSetAsync;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Phase 0 轨道 P0-3 专项回归测试：
 * 1. CR-04：经营诊断窗口期 SKU 实销下推 SQL 聚合（消除 5,000 单静默截断）与在售 SKU 翻页截断显式标记 `truncated`；
 * 2. CR-05：停止对非幂等 `ZINCRBY` 热销榜写入提交异步重试（单次 best-effort + 本地兜底，防止销量翻倍）；
 * 3. CR-10：收藏单品点查端点 `GET /api/v1/products/{productId}/favorite` 与 `home()`/`favorites()` 公开可见性口径统一。
 */
class InsightsRetryAndFavoriteConsistencyTest {

    private static final Instant FIXED_NOW = Instant.parse("2026-12-07T04:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);

    @AfterEach
    void cleanupTransactionSynchronization() {
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.clearSynchronization();
        }
    }

    private static MerchantVO merchant(String id, String status) {
        return new MerchantVO(id, "app-" + id, "校园测试店-" + id, "drink", status, "store-" + id, "一店", "图书馆东门", "简介", "08:00-22:00", "");
    }

    private static ProductAggregate product(String id, String merchantId, String status, String skuId, String skuStatus) {
        return new ProductAggregate(
            id,
            merchantId,
            "store-" + merchantId,
            "商品-" + id,
            "描述",
            "drink",
            "",
            status,
            1L,
            List.of(new ProductSkuEntity(skuId, "标准装", 1200L, skuStatus, 1L))
        );
    }

    private static ProductReadModel readModel(String id, String merchantId, String status, String skuStatus, long available) {
        String skuId = "sku-" + id;
        return ProductReadModel.from(
            product(id, merchantId, status, skuId, skuStatus),
            "校园测试店",
            Map.of(skuId, new StockVO(merchantId, "store-" + merchantId, skuId, available, 0L, 1L)),
            List.of()
        );
    }

    private static ObjectMapper jsonMapper() {
        ObjectMapper mapper = new ObjectMapper();
        mapper.registerModule(new JavaTimeModule());
        mapper.disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        return mapper;
    }

    // ==================== CR-04: SQL SKU 销量聚合与在售 SKU 扫描截断标识 ====================

    @Test
    void orderRepositoryAndServiceAggregateSoldQuantityBySkuAndValidateWindow() {
        ITradingDao dao = mock(ITradingDao.class);
        OrderRepository repo = new OrderRepository();
        ReflectionTestUtils.setField(repo, "dao", dao);

        Instant start = FIXED_NOW.minusSeconds(86400L * 7);
        when(dao.soldQuantityBySku("m-1", start, FIXED_NOW)).thenReturn(
            List.of(
                new SkuSoldQuantityPO("sku-a", 12000L),
                new SkuSoldQuantityPO("sku-b", 350L),
                new SkuSoldQuantityPO("sku-zero", 0L),
                new SkuSoldQuantityPO("sku-neg", -2L),
                new SkuSoldQuantityPO("   ", 50L),
                new SkuSoldQuantityPO("sku-null", null)
            )
        );

        Map<String, Long> repoResult = repo.soldQuantityBySku("m-1", start, FIXED_NOW);
        assertEquals(Map.of("sku-a", 12000L, "sku-b", 350L), repoResult);

        IOrderRepository mockRepo = mock(IOrderRepository.class);
        when(mockRepo.soldQuantityBySku("m-1", start, FIXED_NOW)).thenReturn(Map.of("sku-a", 12000L));
        OrderServiceImpl service = new OrderServiceImpl(mockRepo, FIXED_CLOCK);

        assertEquals(Map.of("sku-a", 12000L), service.soldQuantityBySku(" m-1 ", start, FIXED_NOW));
        // 空半开区间 [t, t) 直接返回空映射，不发冗余 SQL
        assertTrue(service.soldQuantityBySku("m-1", FIXED_NOW, FIXED_NOW).isEmpty());
        verify(mockRepo, times(1)).soldQuantityBySku("m-1", start, FIXED_NOW);

        // 非法参数边界拒绝
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> service.soldQuantityBySku(" ", start, FIXED_NOW)).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> service.soldQuantityBySku("m-1\n", start, FIXED_NOW)).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> service.soldQuantityBySku("m-1", null, FIXED_NOW)).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> service.soldQuantityBySku("m-1", FIXED_NOW, start)).getCode()
        );
    }

    @Test
    void merchantInsightsUsesSqlSalesAggregationAndReportsActiveSkuTruncationExplicitly() throws Exception {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);

        Instant windowStart = FIXED_NOW.atZone(ZoneId.of("Asia/Shanghai")).minusDays(7).toInstant();
        when(merchants.find("m-big")).thenReturn(merchant("m-big", "ACTIVE"));
        when(orders.operationsStatistics("m-big", windowStart, FIXED_NOW, FIXED_NOW, "Asia/Shanghai")).thenReturn(
            new OperationsStatisticsVO(windowStart, FIXED_NOW, "Asia/Shanghai", FIXED_NOW, 12000L, 12000L, 0L, 1200000L, List.of(), List.of(), List.of())
        );
        when(orders.countOrdersByPickupState(isNull(), eq("m-big"), eq("PAID"), eq(""), anyString())).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), eq("m-big"), anyString())).thenReturn(0L);
        // 超过 5,000 单的大体量销量（25,000 件）直接来自 SQL 聚合，绝不再截断
        when(orders.soldQuantityBySku("m-big", windowStart, FIXED_NOW)).thenReturn(Map.of("sku-1-0", 25000L));
        when(inventory.stocks(anyList())).thenAnswer(inv -> {
            List<String> batchIds = inv.getArgument(0);
            List<StockVO> stocks = new ArrayList<>(batchIds.size());
            for (String skuId : batchIds) {
                stocks.add(new StockVO("m-big", "store-m-big", skuId, "sku-1-0".equals(skuId) ? 100L : 500L, 0L, 1L));
            }
            return stocks;
        });

        // 1) 恰好 50 页满页（5,000 个在售商品），第 51 页为空 -> truncated 必须为 false
        when(catalog.searchManaged(eq("m-big"), eq(""), isNull(), eq("PUBLISHED"), anyInt(), eq(100))).thenAnswer(inv -> {
            int page = inv.getArgument(4);
            if (page > 50) return List.of();
            List<ProductAggregate> rows = new ArrayList<>(100);
            for (int i = 0; i < 100; i++) {
                String pid = "p-" + page + "-" + i;
                String skuId = "sku-" + page + "-" + i;
                rows.add(product(pid, "m-big", "PUBLISHED", skuId, "ACTIVE"));
            }
            return rows;
        });

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);
        MerchantInsightsSnapshot exactSnap = useCase.insights("owner-1", "m-big", 7);

        assertEquals(5000, exactSnap.activeSkuCount());
        assertFalse(exactSnap.truncated(), "恰好 50 页且第 51 页为空时不应误报截断");
        assertEquals(1, exactSnap.restockAlerts().size());
        assertEquals("sku-1-0", exactSnap.restockAlerts().get(0).skuId());
        assertEquals(25000L, exactSnap.restockAlerts().get(0).recentSoldQuantity());
        verify(orders, times(1)).soldQuantityBySku("m-big", windowStart, FIXED_NOW);
        verify(orders, never()).orders(any(), any(), any(), anyInt(), anyInt(), any(), any());

        // 2) 第 51 页仍存在更多商品（> 5,000） -> 必须显式返回 truncated = true，并通过 Controller 序列化给前端
        when(catalog.searchManaged(eq("m-big"), eq(""), isNull(), eq("PUBLISHED"), eq(51), eq(100))).thenReturn(
            List.of(product("p-51-0", "m-big", "PUBLISHED", "sku-51-0", "ACTIVE"))
        );
        MerchantInsightsSnapshot truncatedSnap = useCase.insights("owner-1", "m-big", 7);
        assertEquals(5000, truncatedSnap.activeSkuCount());
        assertTrue(truncatedSnap.truncated(), "第 50 页满页且存在后续商品时必须显式标记 truncated=true");

        IMerchantInsightsCase insightsCase = mock(IMerchantInsightsCase.class);
        when(insightsCase.insights("owner-1", "m-big", 7)).thenReturn(truncatedSnap);
        MerchantInsightsController controller = new MerchantInsightsController();
        ReflectionTestUtils.setField(controller, "merchantInsightsCase", insightsCase);
        ObjectMapper mapper = jsonMapper();
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();
        Principal owner = () -> "owner-1";
        mockMvc
            .perform(get("/api/v1/merchants/m-big/insights").principal(owner))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.truncated").value(true));
    }

    // ==================== CR-05: 停止非幂等 ZINCRBY 异步重试翻倍 ====================

    @Test
    void redisHotRankingNeverRetriesNonIdempotentZincrbyOnFailureAndPreservesAfterCommit() throws Exception {
        RedissonClient secClient = mock(RedissonClient.class);
        RedissonClient cacheClient = mock(RedissonClient.class);
        RBatch batch = mock(RBatch.class);
        @SuppressWarnings("unchecked")
        RScoredSortedSetAsync<String> asyncSet = mock(RScoredSortedSetAsync.class);
        when(cacheClient.createBatch()).thenReturn(batch);
        doReturn(asyncSet).when(batch).getScoredSortedSet(anyString(), eq(StringCodec.INSTANCE));

        AtomicInteger batchExecutions = new AtomicInteger();
        when(batch.execute()).thenAnswer(inv -> {
            batchExecutions.incrementAndGet();
            // 模拟网络超时（服务端可能已执行 ZINCRBY）
            throw new RuntimeException("simulated-redis-timeout-after-zincrby");
        });

        DefaultListableBeanFactory beans = new DefaultListableBeanFactory();
        beans.registerSingleton("redisClients", new RedisClients(secClient, cacheClient, "cs:test:cr05"));

        CampusRedisHub hub = new CampusRedisHub(beans.getBeanProvider(RedisClients.class), new ObjectMapper(), null, FIXED_CLOCK);
        hub.configureRetry(64, 3, 10L);
        try {
            // 1) 在活跃事务内调用时仅注册 afterCommit，提交前不写入 Redis；提交后单次 best-effort 写入且失败绝不重试
            TransactionSynchronizationManager.initSynchronization();
            hub.recordOrderPaid(List.of("p-hot-1", "p-hot-2"), Map.of("p-hot-1", "drink"), Map.of("p-hot-1", 5, "p-hot-2", 2));
            assertEquals(0, batchExecutions.get(), "数据库事务提交前不得提前累加 Redis 热销榜");

            for (TransactionSynchronization sync : TransactionSynchronizationManager.getSynchronizations()) {
                sync.afterCommit();
            }
            TransactionSynchronizationManager.clearSynchronization();

            // 等待远超 10ms 退避窗口，确认绝无二次 ZINCRBY 重试
            Thread.sleep(150L);

            assertEquals(1, batchExecutions.get(), "非幂等 ZINCRBY 失败后必须仅执行 1 次，严禁异步重试翻倍");
            assertEquals(0L, hub.asyncRetryQueued(), "sales_rank 绝不可入队 asyncRetry");
            assertEquals(0, hub.pendingAsyncRetries());
            assertEquals(1L, hub.degradedRedisFallbacks(), "Redis 写异常应累计降级计数");
            assertEquals(1L, hub.hotRankingFallbackHits(), "热销榜写入降级应累计 fallbackHits");

            // 单次批次内 p-hot-1 写入总榜+日榜+类目榜(3个key)、p-hot-2 写入总榜+日榜(2个key)；绝无重试导致的 6 次/4 次翻倍
            verify(cacheClient, times(1)).createBatch();
            verify(asyncSet, times(3)).addScoreAsync("p-hot-1", 5);
            verify(asyncSet, times(2)).addScoreAsync("p-hot-2", 2);
            when(cacheClient.getScoredSortedSet(anyString(), eq(StringCodec.INSTANCE))).thenThrow(new RuntimeException("redis-still-down"));
            assertEquals(List.of("p-hot-1", "p-hot-2"), hub.topSellingProductIds(5));
        } finally {
            hub.shutdown();
        }
    }

    // ==================== CR-10: 收藏单品点查与 home()/favorites() 口径统一 ====================

    @Test
    void discoverySupportsSingleProductFavoriteLookupAndAlignsHomeFavoritesVisibility() throws Exception {
        ICatalogReadService catalogRead = mock(ICatalogReadService.class);
        ICatalogQueryCase catalogQuery = mock(ICatalogQueryCase.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);

        when(merchants.findAll(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            List<MerchantVO> found = new ArrayList<>();
            if (ids.contains("m-active")) found.add(merchant("m-active", "ACTIVE"));
            if (ids.contains("m-suspended")) found.add(merchant("m-suspended", "SUSPENDED"));
            return found;
        });

        ProductReadModel activeInHot = readModel("p-active", "m-active", "PUBLISHED", "ACTIVE", 10L);
        ProductReadModel extraActiveZeroStock = readModel("p-extra-fav", "m-active", "PUBLISHED", "ACTIVE", 0L);
        ProductReadModel unpublished = readModel("p-unpub", "m-active", "UNPUBLISHED", "ACTIVE", 10L);
        ProductReadModel suspendedMerchant = readModel("p-suspended", "m-suspended", "PUBLISHED", "ACTIVE", 10L);
        ProductReadModel inactiveSku = readModel("p-inactive-sku", "m-active", "PUBLISHED", "INACTIVE", 10L);

        when(catalogRead.hotProductIds()).thenReturn(List.of("p-active"));
        when(catalogRead.homeRecommendationIds("u-1", List.of())).thenReturn(List.of("p-active"));
        when(catalogRead.favoriteProductIds("u-1", 100)).thenReturn(List.of("p-active", "p-unpub", "p-suspended", "p-inactive-sku", "p-extra-fav"));
        when(catalogQuery.publicByIds(anyList())).thenReturn(List.of(activeInHot, extraActiveZeroStock, unpublished, suspendedMerchant, inactiveSku));
        when(catalogRead.isFavorited("u-1", "p-101")).thenReturn(true);
        when(catalogRead.isFavorited("u-1", "p-102")).thenReturn(false);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("u-disabled");

        DiscoveryCaseImpl useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, FIXED_CLOCK);
        ReflectionTestUtils.setField(useCase, "merchants", merchants);

        // 1) 单品点查直达 isFavorited（突破 MAX_FAVORITE_IDS=100 截断）并校验账户激活与 ID 合法性
        assertTrue(useCase.isFavorited("u-1", " p-101 "));
        assertFalse(useCase.isFavorited("u-1", "p-102"));
        verify(catalogRead, never()).favoriteProductIds("u-1", 100);
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> useCase.isFavorited("u-disabled", "p-101")).getCode()
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> useCase.isFavorited("u-1", "p\nbad")).getCode());

        // 2) home().favoriteProductIds() 与 favorites() 口径严格一致：均过滤下架/停业商户/停用规格商品并保留在售（含临时售罄）可见商品
        var homeSnap = useCase.home("u-1");
        List<String> favoriteListIds = useCase
            .favorites("u-1")
            .stream()
            .map(m -> m.product().getId())
            .toList();
        assertEquals(List.of("p-active", "p-extra-fav"), favoriteListIds);
        assertEquals(favoriteListIds, homeSnap.favoriteProductIds(), "home() 与 favorites() 的公开商品过滤口径必须完全一致");

        // 3) 当热榜/推荐 + 额外收藏总 ID 超过 100 时，分批水化绝不截断用户收藏 ID
        List<String> manyRecs = new ArrayList<>();
        for (int i = 1; i <= 32; i++) manyRecs.add("p-rec-" + i);
        List<String> manyFavs = new ArrayList<>();
        for (int i = 1; i <= 85; i++) manyFavs.add("p-fav-" + i);
        when(catalogRead.homeRecommendationIds("u-heavy", List.of())).thenReturn(manyRecs);
        when(catalogRead.favoriteProductIds("u-heavy", 100)).thenReturn(manyFavs);
        when(catalogQuery.publicByIds(anyList())).thenAnswer(inv -> {
            List<String> batch = inv.getArgument(0);
            return batch
                .stream()
                .map(id -> readModel(id, "m-active", "PUBLISHED", "ACTIVE", 5L))
                .toList();
        });
        var heavySnap = useCase.home("u-heavy");
        assertEquals(85, heavySnap.favoriteProductIds().size(), "总候选 ID 超过 100 时不得截断用户收藏列表");
        assertEquals("p-fav-85", heavySnap.favoriteProductIds().get(84));

        // 4) Controller GET /api/v1/products/{productId}/favorite HTTP 契约校验
        IDiscoveryCase mockCase = mock(IDiscoveryCase.class);
        when(mockCase.isFavorited("u-1", "p-101")).thenReturn(true);
        when(mockCase.isFavorited("u-1", "p-102")).thenReturn(false);
        when(mockCase.isFavorited("u-1", "bad-id")).thenThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER));

        DiscoveryController controller = new DiscoveryController();
        ReflectionTestUtils.setField(controller, "discovery", mockCase);
        ObjectMapper mapper = jsonMapper();
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();

        Principal user = () -> "u-1";
        mockMvc
            .perform(get("/api/v1/products/p-101/favorite").principal(user))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.productId").value("p-101"))
            .andExpect(jsonPath("$.data.favorited").value(true));

        mockMvc
            .perform(get("/api/v1/products/p-102/favorite").principal(user))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.productId").value("p-102"))
            .andExpect(jsonPath("$.data.favorited").value(false));

        mockMvc
            .perform(get("/api/v1/products/p-101/favorite"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        mockMvc
            .perform(get("/api/v1/products/bad-id/favorite").principal(user))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());
    }
}
