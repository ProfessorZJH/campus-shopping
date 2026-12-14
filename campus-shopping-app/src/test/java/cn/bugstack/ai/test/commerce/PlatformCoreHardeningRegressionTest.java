package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.ICatalogCase;
import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.model.ProductPage;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockMovementVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO;
import cn.bugstack.ai.infrastructure.adapter.repository.AccessRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.InventoryRepository;
import cn.bugstack.ai.infrastructure.dao.IAccessDao;
import cn.bugstack.ai.infrastructure.dao.IInventoryDao;
import cn.bugstack.ai.infrastructure.dao.ITradingDao;
import cn.bugstack.ai.infrastructure.dao.po.OrderPO;
import cn.bugstack.ai.trigger.http.CatalogController;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.http.RequestCorrelationFilter;
import java.sql.Connection;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.apache.ibatis.session.SqlSession;
import org.apache.ibatis.session.SqlSessionFactory;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * 平台核心后端加固回归测试：
 * 1) 买家 REFUNDED 订单分页同时返回已退款订单与进行中售后订单（REQUESTED/DISPUTED），商户/平台侧仍严格按订单状态筛选；
 * 2) sys_audit 与 inv_stock_movement 显式写入 UTC Instant（无 +8h 偏移，to=now() 可立即查回）；
 * 3) CatalogController 零结果搜索不污染 hotKeywords，有结果才记录；reviews limit<=0 回退默认 20 且上限 100；
 * 4) RequestCorrelationFilter 跳过静态前端资源路由指标采集，保留关联响应头。
 */
class PlatformCoreHardeningRegressionTest {

    @Test
    void buyerRefundedOrdersPageIncludesActiveAfterSaleRequestsWhileMerchantRemainsStrict() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", "");
        Instant t1 = Instant.parse("2026-12-13T10:00:00Z");
        Instant t2 = Instant.parse("2026-12-13T10:05:00Z");
        Instant t3 = Instant.parse("2026-12-13T10:10:00Z");
        Instant t4 = Instant.parse("2026-12-13T10:15:00Z");
        Instant t5 = Instant.parse("2026-12-13T10:20:00Z");
        try (Connection conn = ds.getConnection(); var stmt = conn.createStatement()) {
            stmt.execute(
                "CREATE TABLE trd_order (" +
                    "id VARCHAR(36) PRIMARY KEY, buyer_id VARCHAR(36) NOT NULL, merchant_id VARCHAR(36) NOT NULL, " +
                    "store_id VARCHAR(36) NOT NULL, pickup_store_name VARCHAR(128) DEFAULT '', pickup_location VARCHAR(255) DEFAULT '', " +
                    "total_cent BIGINT NOT NULL, status VARCHAR(32) NOT NULL, deadline DATETIME(3) NOT NULL, " +
                    "version BIGINT NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL, buyer_remark VARCHAR(255) DEFAULT '', " +
                    "pickup_slot VARCHAR(64) DEFAULT 'IMMEDIATE', payment_channel VARCHAR(32) DEFAULT '', payment_trade_no VARCHAR(64) DEFAULT '')"
            );
            stmt.execute(
                "CREATE TABLE trd_order_item (" +
                    "order_id VARCHAR(36) NOT NULL, sku_id VARCHAR(36) NOT NULL, title VARCHAR(128) NOT NULL, " +
                    "spec_key VARCHAR(64) NOT NULL, image_url VARCHAR(255) DEFAULT '', unit_price_cent BIGINT NOT NULL, quantity INT NOT NULL)"
            );
            stmt.execute(
                "CREATE TABLE trd_after_sale (" +
                    "id VARCHAR(36) PRIMARY KEY, order_id VARCHAR(36) NOT NULL, buyer_id VARCHAR(36) NOT NULL, " +
                    "merchant_id VARCHAR(36) NOT NULL, status VARCHAR(32) NOT NULL, reason VARCHAR(255) NOT NULL, " +
                    "decision_reason VARCHAR(255) DEFAULT '', created_at DATETIME(3) NOT NULL, evidence_image_url VARCHAR(255) DEFAULT '')"
            );

            insertOrder(conn, "o-refunded", "buyer-1", "m-1", "REFUNDED", t1);
            insertOrder(conn, "o-requested", "buyer-1", "m-1", "PAID", t2);
            insertOrder(conn, "o-disputed", "buyer-1", "m-1", "PAID", t3);
            insertOrder(conn, "o-paid-plain", "buyer-1", "m-1", "PAID", t4);
            insertOrder(conn, "o-other-buyer", "buyer-2", "m-1", "PAID", t5);

            insertAfterSale(conn, "as-1", "o-requested", "buyer-1", "m-1", "REQUESTED", t2);
            insertAfterSale(conn, "as-2", "o-disputed", "buyer-1", "m-1", "DISPUTED", t3);
            insertAfterSale(conn, "as-3", "o-other-buyer", "buyer-2", "m-1", "REQUESTED", t5);
        }

        SqlSessionFactory factory = buildSessionFactory(ds, "mybatis/mapper/itradingdao_mapper.xml");
        try (SqlSession session = factory.openSession()) {
            ITradingDao dao = session.getMapper(ITradingDao.class);

            // 买家查询 state=REFUNDED 应同时返回已退款订单和存在 trd_after_sale（REQUESTED/DISPUTED）的本人订单
            List<OrderPO> buyerRefunded = dao.orders("buyer-1", null, "REFUNDED", Instant.EPOCH, 0, 10, "");
            long buyerRefundedTotal = dao.countOrders("buyer-1", null, "REFUNDED", Instant.EPOCH, "");
            assertEquals(3L, buyerRefundedTotal);
            assertEquals(List.of("o-disputed", "o-requested", "o-refunded"), buyerRefunded.stream().map(OrderPO::getId).toList());

            // 买家查询 state=PAID 仍精确匹配 PAID 状态订单
            List<OrderPO> buyerPaid = dao.orders("buyer-1", null, "PAID", Instant.EPOCH, 0, 10, "");
            long buyerPaidTotal = dao.countOrders("buyer-1", null, "PAID", Instant.EPOCH, "");
            assertEquals(3L, buyerPaidTotal);
            assertEquals(List.of("o-paid-plain", "o-disputed", "o-requested"), buyerPaid.stream().map(OrderPO::getId).toList());

            // 商户查询 state=REFUNDED 仍保持严格按 trd_order.status='REFUNDED' 筛选（商户有独立售后队列）
            List<OrderPO> merchantRefunded = dao.orders(null, "m-1", "REFUNDED", Instant.EPOCH, 0, 10, "");
            long merchantRefundedTotal = dao.countOrders(null, "m-1", "REFUNDED", Instant.EPOCH, "");
            assertEquals(1L, merchantRefundedTotal);
            assertEquals(List.of("o-refunded"), merchantRefunded.stream().map(OrderPO::getId).toList());
        }
    }

    @Test
    void auditAndStockMovementInsertsExplicitlyPersistUtcCreatedAtWithoutTimezoneDrift() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", "");
        try (Connection conn = ds.getConnection(); var stmt = conn.createStatement()) {
            // 故意省略 created_at 的 DEFAULT，验证 INSERT 语句必须显式写入 #{createdAt}，不会依赖数据库本地时区默认值
            stmt.execute(
                "CREATE TABLE sys_audit (" +
                    "id VARCHAR(36) PRIMARY KEY, actor_user_id VARCHAR(36) NOT NULL, action VARCHAR(80) NOT NULL, " +
                    "target_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(36), detail VARCHAR(1000) NOT NULL, " +
                    "created_at DATETIME(3) NOT NULL)"
            );
            stmt.execute(
                "CREATE TABLE inv_stock_movement (" +
                    "id VARCHAR(36) PRIMARY KEY, merchant_id VARCHAR(36) NOT NULL, store_id VARCHAR(36) NOT NULL, " +
                    "sku_id VARCHAR(36) NOT NULL, type VARCHAR(32) NOT NULL, quantity INT NOT NULL, " +
                    "biz_key VARCHAR(128) NOT NULL, created_at DATETIME(3) NOT NULL)"
            );
        }

        Instant fixedAuditInstant = Instant.parse("2026-12-13T10:53:00.123Z");
        Instant fixedStockInstant = Instant.parse("2026-12-13T10:53:01.456Z");

        SqlSessionFactory factory = buildSessionFactory(ds, "mybatis/mapper/iaccessdao_mapper.xml", "mybatis/mapper/iinventorydao_mapper.xml");
        try (SqlSession session = factory.openSession(true)) {
            IAccessDao accessDao = session.getMapper(IAccessDao.class);
            AccessRepository accessRepository = new AccessRepository();
            ReflectionTestUtils.setField(accessRepository, "accsessDao", accessDao);
            ReflectionTestUtils.setField(accessRepository, "clock", Clock.fixed(fixedAuditInstant, ZoneOffset.UTC));

            accessRepository.audit("admin-1", "MERCHANT_APPROVED", "m-1", "m-1", "审核通过");
            List<AuditLogVO> logs = accessRepository.auditLogs(
                "m-1",
                "MERCHANT_APPROVED",
                "m-1",
                fixedAuditInstant.minusSeconds(1),
                fixedAuditInstant,
                null,
                null,
                10
            );
            assertEquals(1, logs.size(), "to=now() 必须立即命中刚写入的 UTC 审计记录");
            assertEquals(fixedAuditInstant, logs.get(0).createdAt());

            IInventoryDao inventoryDao = session.getMapper(IInventoryDao.class);
            InventoryRepository inventoryRepository = new InventoryRepository();
            ReflectionTestUtils.setField(inventoryRepository, "dao", inventoryDao);
            ReflectionTestUtils.setField(inventoryRepository, "clock", Clock.fixed(fixedStockInstant, ZoneOffset.UTC));

            StockVO stock = new StockVO("m-1", "s-1", "sku-1", 10L, 0L, 1L);
            inventoryRepository.movement(stock, "REPLENISH", 10, "replenish-key-1");
            List<StockMovementVO> movements = inventoryRepository.movements("m-1", 0, 10);
            assertEquals(1, movements.size());
            assertEquals(fixedStockInstant, movements.get(0).createdAt());
        }
    }

    @Test
    void catalogControllerSkipsHotKeywordOnZeroResultsAndClampsReviewLimitCleanly() {
        CatalogController controller = new CatalogController();
        ICatalogCase catalogCase = mock(ICatalogCase.class);
        ICatalogQueryCase catalogQuery = mock(ICatalogQueryCase.class);
        IOrderQueryCase orderQuery = mock(IOrderQueryCase.class);
        ICampusRedisPort redisHub = mock(ICampusRedisPort.class);
        ReflectionTestUtils.setField(controller, "catalogCase", catalogCase);
        ReflectionTestUtils.setField(controller, "catalogQuery", catalogQuery);
        ReflectionTestUtils.setField(controller, "orderQuery", orderQuery);
        ReflectionTestUtils.setField(controller, "redisHub", redisHub);

        // 1. 零结果搜索（total == 0）不得写入热搜词
        when(catalogQuery.publicPage(null, "火星飞船", null, null, null, 1, 20, "NEWEST")).thenReturn(new ProductPage(List.of(), 0L));
        var emptyResp = controller.productPage(null, "火星飞船", null, null, null, 1, 20, "NEWEST");
        assertEquals("0000", emptyResp.getCode());
        assertEquals(0L, emptyResp.getData().total());
        verify(redisHub, never()).recordSearchKeyword(anyString());

        // 2. 有结果搜索（total > 0）写入去首尾空白后的热搜词
        ProductAggregate sample = new ProductAggregate(
            "p-1",
            "m-1",
            "s-1",
            "无糖乌龙茶",
            "清爽解腻",
            "drink",
            "",
            "PUBLISHED",
            0,
            List.of(new ProductSkuEntity("sku-1", "500ml", 550, "ACTIVE", 0))
        );
        ProductReadModel readModel = new ProductReadModel(sample, "二食堂", Map.of("sku-1", 12L), List.of());
        when(catalogQuery.publicPage(null, "  乌龙茶  ", null, null, null, 1, 20, "NEWEST")).thenReturn(new ProductPage(List.of(readModel), 1L));
        var hitResp = controller.productPage(null, "  乌龙茶  ", null, null, null, 1, 20, "NEWEST");
        assertEquals("0000", hitResp.getCode());
        assertEquals(1L, hitResp.getData().total());
        verify(redisHub, times(1)).recordSearchKeyword("乌龙茶");

        // 3. 商品评价 limit <= 0 回退默认 20，超大 limit 钳制到 100
        OrderReviewVO rev = new OrderReviewVO("r-1", "o-1", "p-1", "m-1", "u-1", "同学A", 5, "口感好", "非常好喝", Instant.parse("2026-12-13T10:00:00Z"));
        when(orderQuery.productReviews(eq("p-1"), anyInt())).thenReturn(List.of(rev));

        var zeroLimit = controller.reviews("p-1", 0);
        assertEquals("0000", zeroLimit.getCode());
        assertEquals("p-1", zeroLimit.getData().getProductId());
        assertEquals(5.0, zeroLimit.getData().getAverageRating());
        assertEquals(1L, zeroLimit.getData().getTotalCount());

        var negLimit = controller.reviews("p-1", -15);
        assertEquals("0000", negLimit.getCode());

        var hugeLimit = controller.reviews("p-1", 999);
        assertEquals("0000", hugeLimit.getCode());

        verify(orderQuery, times(2)).productReviews("p-1", 20);
        verify(orderQuery, times(1)).productReviews("p-1", 100);
    }

    @Test
    void requestCorrelationFilterSkipsStaticFrontendAssetsAndRecordsApiRoutesOnly() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        RequestCorrelationFilter filter = new RequestCorrelationFilter(registry);

        for (String asset : List.of(
            "/",
            "/index.html",
            "/chunks/Guide.js",
            "/src/styles/consumer.css",
            "/images/hero.png",
            "/vendor/vue.js",
            "/ui.bundle.js",
            "/favicon.ico"
        )) {
            MockHttpServletRequest req = new MockHttpServletRequest("GET", asset);
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, (r, s) -> ((MockHttpServletResponse) s).setStatus(200));
            assertNotNull(res.getHeader("X-Request-ID"));
            assertNotNull(res.getHeader("traceparent"));
        }

        var beforeApi = registry.snapshot();
        assertEquals(0L, beforeApi.totalRequests());
        assertEquals(0L, beforeApi.inFlightRequests());
        assertTrue(beforeApi.routes().isEmpty());

        MockHttpServletRequest apiReq = new MockHttpServletRequest("GET", "/api/v1/products/page");
        MockHttpServletResponse apiRes = new MockHttpServletResponse();
        filter.doFilter(apiReq, apiRes, (r, s) -> ((MockHttpServletResponse) s).setStatus(200));

        var afterApi = registry.snapshot();
        assertEquals(1L, afterApi.totalRequests());
        assertEquals(1, afterApi.routes().size());
        assertEquals("/api/v1/products/page", afterApi.routes().get(0).route());
    }

    private static SqlSessionFactory buildSessionFactory(DriverManagerDataSource ds, String... mapperLocations) throws Exception {
        SqlSessionFactoryBean factoryBean = new SqlSessionFactoryBean();
        factoryBean.setDataSource(ds);
        ClassPathResource[] resources = new ClassPathResource[mapperLocations.length];
        for (int i = 0; i < mapperLocations.length; i++) {
            resources[i] = new ClassPathResource(mapperLocations[i]);
        }
        factoryBean.setMapperLocations(resources);
        var cfg = new org.apache.ibatis.session.Configuration();
        cfg.setMapUnderscoreToCamelCase(true);
        factoryBean.setConfiguration(cfg);
        SqlSessionFactory factory = factoryBean.getObject();
        assertNotNull(factory);
        return factory;
    }

    private static void insertOrder(Connection conn, String id, String buyerId, String merchantId, String status, Instant createdAt) throws Exception {
        try (
            var ps = conn.prepareStatement(
                "INSERT INTO trd_order(id,buyer_id,merchant_id,store_id,total_cent,status,deadline,version,created_at) VALUES(?,?,?,'s-1',1200,?,?,0,?)"
            )
        ) {
            ps.setString(1, id);
            ps.setString(2, buyerId);
            ps.setString(3, merchantId);
            ps.setString(4, status);
            ps.setTimestamp(5, Timestamp.from(createdAt.plusSeconds(900)));
            ps.setTimestamp(6, Timestamp.from(createdAt));
            ps.executeUpdate();
        }
    }

    private static void insertAfterSale(Connection conn, String id, String orderId, String buyerId, String merchantId, String status, Instant createdAt)
        throws Exception {
        try (
            var ps = conn.prepareStatement(
                "INSERT INTO trd_after_sale(id,order_id,buyer_id,merchant_id,status,reason,decision_reason,created_at) VALUES(?,?,?,?,?,'商品问题','',?)"
            )
        ) {
            ps.setString(1, id);
            ps.setString(2, orderId);
            ps.setString(3, buyerId);
            ps.setString(4, merchantId);
            ps.setString(5, status);
            ps.setTimestamp(6, Timestamp.from(createdAt));
            ps.executeUpdate();
        }
    }
}
