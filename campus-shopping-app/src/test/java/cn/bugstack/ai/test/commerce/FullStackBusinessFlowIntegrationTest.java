package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.Application;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

/**
 * 全栈真实 Spring Boot 业务主链路端到端集成测试套件：
 * 1. 全量加载真实 Spring Security 过滤链、Session + CSRF 令牌轮换、Controller、Case、Domain 与 MyBatis Mapper；
 * 2. 同时兼容默认内存 H2（MySQL 模式）与隔离真实 MySQL 8.0.31（`MYSQL_TEST_URL` -> `campus_shopping_it`）；
 * 3. 完整覆盖：注册入驻审批 -> 类目/多规格建品补货发布 -> 公开目录与首页发现 -> 加购结算模拟支付 ->
 *    备货就绪签发 6 位自提码核销 -> 真实订单评价 -> 商户经营洞察闭环；
 * 4. 完整覆盖：售后退款申请 -> 商户驳回 -> 买家申诉平台争议 -> 平台治理总览高危告警联动 ->
 *    平台裁决同意退款释放库存与取消自提 -> 平台只读审计查询与敏感凭据零泄露；
 * 5. 完整覆盖：跨租户越权、非管理员访问、匿名未认证、缺失 CSRF 及伪造 PDF 魔数上传的安全拦截边界。
 */
@SpringBootTest(
    classes = Application.class,
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
        "campus.jobs.enabled=false",
        "campus.bootstrap.enabled=false",
        "campus.redis.enabled=false",
        "campus.security.rate-limit-enabled=false",
        "campus.ai.product-sync.enabled=false",
        "campus.ai.vector.sync-enabled=false",
        "server.servlet.session.cookie.secure=false",
    }
)
@AutoConfigureMockMvc
@Import(FullStackBusinessFlowIntegrationTest.H2MysqlDialectShimConfig.class)
public class FullStackBusinessFlowIntegrationTest {

    private static final String TEST_PASSWORD = "Wave4-E2E-Password-2026!";
    private static final Pattern CREATE_TABLE_PATTERN = Pattern.compile("(?is)CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+(\\w+)\\s*\\((.*)\\)\\s*$");
    private static final Pattern UNIQUE_KEY_ITEM_PATTERN = Pattern.compile("(?is)^\\s*UNIQUE\\s+KEY\\s+(\\w+)\\s*(\\(.*\\))\\s*$");
    private static final Pattern PLAIN_KEY_ITEM_PATTERN = Pattern.compile("(?is)^\\s*KEY\\s+\\w+\\s*\\(.*\\)\\s*$");

    private static final List<String> CLEANUP_TABLES = List.of(
        "ai_proposal",
        "ai_message_citation",
        "ai_message",
        "ai_conversation",
        "ai_document",
        "ai_document_root",
        "ai_knowledge_usage",
        "ai_product_vector",
        "ai_knowledge_chunk",
        "ai_knowledge_base",
        "ful_pickup_verification",
        "ful_pickup_task",
        "trd_order_review",
        "trd_order_event",
        "trd_refund",
        "trd_after_sale",
        "trd_payment",
        "trd_order_item",
        "trd_order",
        "trd_checkout_request",
        "trd_cart_item",
        "trd_cart_owner",
        "inv_stock_movement",
        "inv_reservation",
        "inv_stock_balance",
        "cat_product_favorite",
        "cat_sku",
        "cat_product_image",
        "cat_product_image_upload",
        "cat_product",
        "iam_invitation",
        "iam_merchant_membership",
        "iam_merchant_role_permission",
        "iam_merchant_role",
        "iam_platform_role",
        "sys_audit",
        "mer_store",
        "mer_merchant",
        "mer_application",
        "iam_user"
    );

    private static Path tempUploadDir;
    private static String h2JdbcUrl;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper mapper;

    @Autowired
    private JdbcTemplate jdbc;

    @Autowired
    private DataSource dataSource;

    @Autowired
    private IAccessService accessService;

    /**
     * 仅在默认 H2 模式下生效的方言兼容适配：H2 2.2 会把无 AS 的 `DATE_FORMAT(...) day,` 误解析为 INTERVAL DAY 单位，
     * 而在真实 MySQL 8.0.31（设置 `MYSQL_TEST_URL`）下直接透传原 DataSource，不做任何改写。
     */
    @TestConfiguration
    static class H2MysqlDialectShimConfig {

        @Bean
        static BeanPostProcessor h2MysqlAliasShimPostProcessor() {
            return new BeanPostProcessor() {
                @Override
                public Object postProcessAfterInitialization(Object bean, String beanName) {
                    if (h2JdbcUrl == null || !(bean instanceof DataSource ds)) {
                        return bean;
                    }
                    return Proxy.newProxyInstance(DataSource.class.getClassLoader(), new Class<?>[] { DataSource.class }, (proxy, method, args) -> {
                        Object result;
                        try {
                            result = method.invoke(ds, args);
                        } catch (InvocationTargetException ex) {
                            throw ex.getTargetException();
                        }
                        if ("getConnection".equals(method.getName()) && result instanceof Connection conn) {
                            return wrapH2Connection(conn);
                        }
                        return result;
                    });
                }
            };
        }

        private static Connection wrapH2Connection(Connection delegate) {
            return (Connection) Proxy.newProxyInstance(Connection.class.getClassLoader(), new Class<?>[] { Connection.class }, (proxy, method, args) -> {
                Object[] forwarded = args;
                if ("prepareStatement".equals(method.getName()) && args != null && args.length > 0 && args[0] instanceof String sql && sql.contains(") day,")) {
                    forwarded = args.clone();
                    forwarded[0] = sql.replace(") day,", ") AS day,");
                }
                try {
                    return method.invoke(delegate, forwarded);
                } catch (InvocationTargetException ex) {
                    throw ex.getTargetException();
                }
            });
        }
    }

    @DynamicPropertySource
    static void configureDatabaseAndUploads(DynamicPropertyRegistry registry) {
        try {
            tempUploadDir = Files.createTempDirectory("campus-w4-e2e-uploads-");
        } catch (IOException e) {
            throw new IllegalStateException("无法创建隔离上传目录", e);
        }
        registry.add("campus.uploads", () -> tempUploadDir.toString());

        String mysqlUrl = System.getenv("MYSQL_TEST_URL");
        if (mysqlUrl != null && !mysqlUrl.isBlank()) {
            if (!mysqlUrl.matches("jdbc:mysql://[^/]+/(?:campus_shopping_it|campus_v4_it_[a-z0-9]{4,16})(?:\\?.*)?")) {
                throw new IllegalStateException("真实 MySQL 集成测试仅允许连接专用隔离库 campus_shopping_it 或 campus_v4_it_<rand>");
            }
            String mysqlUser = System.getenv("MYSQL_TEST_USERNAME");
            String mysqlPass = System.getenv("MYSQL_TEST_PASSWORD");
            if (mysqlUser == null || mysqlPass == null) {
                throw new IllegalStateException("已设置 MYSQL_TEST_URL 但缺少 MYSQL_TEST_USERNAME / MYSQL_TEST_PASSWORD");
            }
            registry.add("spring.datasource.url", () -> mysqlUrl);
            registry.add("spring.datasource.username", () -> mysqlUser);
            registry.add("spring.datasource.password", () -> mysqlPass);
            registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
            registry.add("spring.sql.init.mode", () -> "always");
            registry.add("spring.sql.init.schema-locations", () -> "classpath:schema.sql");
            registry.add("spring.sql.init.data-locations", () -> "classpath:data.sql");
            registry.add("campus.database.validate-schema", () -> "false");
            return;
        }

        h2JdbcUrl =
            "jdbc:h2:mem:campus_w4_e2e_" +
            UUID.randomUUID().toString().replace("-", "") +
            ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;CASE_INSENSITIVE_IDENTIFIERS=TRUE;NON_KEYWORDS=DAY;DB_CLOSE_DELAY=-1";
        initializeH2Schema(h2JdbcUrl);
        registry.add("spring.datasource.url", () -> h2JdbcUrl);
        registry.add("spring.datasource.username", () -> "sa");
        registry.add("spring.datasource.password", () -> "");
        registry.add("spring.datasource.driver-class-name", () -> "org.h2.Driver");
        registry.add("spring.sql.init.mode", () -> "never");
        registry.add("campus.database.validate-schema", () -> "false");
    }

    @AfterAll
    static void cleanTempUploads() {
        if (tempUploadDir != null && Files.exists(tempUploadDir)) {
            try (var walk = Files.walk(tempUploadDir)) {
                walk.sorted(Comparator.reverseOrder()).forEach(path -> {
                    try {
                        Files.deleteIfExists(path);
                    } catch (IOException ignored) {}
                });
            } catch (IOException ignored) {}
        }
    }

    /** H2 MySQL 模式兼容函数：等价模拟 MySQL `CONVERT_TZ(dt, '+00:00', '+08:00')`。 */
    public static Timestamp h2ConvertTz(Timestamp timestamp, String fromOffset, String toOffset) {
        if (timestamp == null) {
            return null;
        }
        ZoneOffset from = ZoneOffset.of(fromOffset);
        ZoneOffset to = ZoneOffset.of(toOffset);
        LocalDateTime converted = timestamp.toLocalDateTime().atOffset(from).withOffsetSameInstant(to).toLocalDateTime();
        return Timestamp.valueOf(converted);
    }

    /** H2 MySQL 模式兼容函数：支持经营趋势 SQL 所用的 `%Y-%m-%d` 日期格式化。 */
    public static String h2DateFormat(Timestamp timestamp, String pattern) {
        if (timestamp == null) {
            return null;
        }
        if ("%Y-%m-%d".equals(pattern)) {
            return timestamp.toLocalDateTime().format(DateTimeFormatter.ISO_LOCAL_DATE);
        }
        String javaPattern = pattern.replace("%Y", "yyyy").replace("%m", "MM").replace("%d", "dd").replace("%H", "HH").replace("%i", "mm").replace("%s", "ss");
        return timestamp.toLocalDateTime().format(DateTimeFormatter.ofPattern(javaPattern));
    }

    private static void initializeH2Schema(String jdbcUrl) {
        String rawSchema = readClasspathText("schema.sql");
        String rawData = readClasspathText("data.sql");
        try (Connection conn = DriverManager.getConnection(jdbcUrl, "sa", ""); Statement stmt = conn.createStatement()) {
            registerH2MysqlFunctionsIfNeeded(stmt);
            for (String ddl : translateMysqlSchemaForH2(rawSchema)) {
                stmt.execute(ddl);
            }
            for (String dml : splitSqlStatements(rawData)) {
                stmt.execute(dml);
            }
        } catch (SQLException e) {
            throw new IllegalStateException("初始化 H2 全量业务表结构失败: " + e.getMessage(), e);
        }
    }

    private static void registerH2MysqlFunctionsIfNeeded(Statement stmt) throws SQLException {
        try {
            stmt.executeQuery("SELECT CONVERT_TZ(CURRENT_TIMESTAMP, '+00:00', '+08:00')").close();
        } catch (SQLException missing) {
            stmt.execute(
                "CREATE ALIAS IF NOT EXISTS CONVERT_TZ DETERMINISTIC FOR \"" + FullStackBusinessFlowIntegrationTest.class.getName() + ".h2ConvertTz\""
            );
        }
        try {
            stmt.executeQuery("SELECT DATE_FORMAT(CURRENT_TIMESTAMP, '%Y-%m-%d')").close();
        } catch (SQLException missing) {
            stmt.execute(
                "CREATE ALIAS IF NOT EXISTS DATE_FORMAT DETERMINISTIC FOR \"" + FullStackBusinessFlowIntegrationTest.class.getName() + ".h2DateFormat\""
            );
        }
    }

    private static String readClasspathText(String location) {
        try (InputStream in = new ClassPathResource(location).getInputStream()) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new IllegalStateException("读取类路径 SQL 资源失败: " + location, e);
        }
    }

    private static List<String> splitSqlStatements(String rawSql) {
        StringBuilder stripped = new StringBuilder();
        for (String line : rawSql.split("\\R")) {
            String trimmed = line.stripLeading();
            if (trimmed.startsWith("--") || trimmed.isEmpty()) {
                continue;
            }
            stripped.append(line).append('\n');
        }
        List<String> statements = new ArrayList<>();
        for (String part : stripped.toString().split(";")) {
            String candidate = part.strip();
            if (!candidate.isEmpty()) {
                statements.add(candidate);
            }
        }
        return statements;
    }

    private static List<String> translateMysqlSchemaForH2(String rawSchema) {
        List<String> translated = new ArrayList<>();
        for (String stmt : splitSqlStatements(rawSchema)) {
            String upper = stmt.toUpperCase();
            if (upper.startsWith("SET @") || upper.contains("@CAMPUS_NEW_SCHEMA")) {
                continue;
            }
            String adapted = stmt
                .replaceAll("(?i)\\bENGINE\\s*=\\s*InnoDB(?:\\s+DEFAULT\\s+CHARSET\\s*=\\s*\\w+)?(?:\\s+COLLATE\\s*=\\s*\\w+)?", "")
                .replaceAll("(?i)\\bCHARACTER\\s+SET\\s+\\w+(?:\\s+COLLATE\\s+\\w+)?", "")
                .replaceAll("(?i)\\bON\\s+UPDATE\\s+CURRENT_TIMESTAMP(?:\\(\\d+\\))?", "")
                .replaceAll("(?i)\\bTINYINT\\s+UNSIGNED\\b", "INT")
                .replaceAll("(?i)\\bJSON\\b", "TEXT")
                .strip();

            Matcher createMatcher = CREATE_TABLE_PATTERN.matcher(adapted);
            if (createMatcher.matches()) {
                String tableName = createMatcher.group(1);
                String body = createMatcher.group(2);
                List<String> keptItems = new ArrayList<>();
                for (String item : splitTopLevelCommaItems(body)) {
                    String trimmed = item.strip();
                    if (trimmed.isEmpty() || PLAIN_KEY_ITEM_PATTERN.matcher(trimmed).matches()) {
                        continue;
                    }
                    Matcher ukMatcher = UNIQUE_KEY_ITEM_PATTERN.matcher(trimmed);
                    if (ukMatcher.matches()) {
                        String cols = ukMatcher.group(2).replaceAll("(?i)\\b(?:ASC|DESC)\\b", "");
                        keptItems.add("CONSTRAINT " + ukMatcher.group(1) + " UNIQUE " + cols);
                    } else {
                        keptItems.add(trimmed);
                    }
                }
                translated.add("CREATE TABLE IF NOT EXISTS " + tableName + " (" + String.join(", ", keptItems) + ")");
            } else {
                translated.add(adapted);
            }
        }
        return translated;
    }

    private static List<String> splitTopLevelCommaItems(String body) {
        List<String> items = new ArrayList<>();
        int depth = 0;
        int start = 0;
        for (int i = 0; i < body.length(); i++) {
            char ch = body.charAt(i);
            if (ch == '(') {
                depth++;
            } else if (ch == ')') {
                depth--;
            } else if (ch == ',' && depth == 0) {
                items.add(body.substring(start, i));
                start = i + 1;
            }
        }
        items.add(body.substring(start));
        return items;
    }

    @BeforeEach
    void isolateTestDatabaseState() throws SQLException {
        try (Connection conn = dataSource.getConnection()) {
            String url = conn.getMetaData().getURL();
            boolean safeTestDb =
                url != null &&
                (url.startsWith("jdbc:h2:mem:") || url.matches("jdbc:mysql://[^/]+/(?:campus_shopping_it|campus_v4_it_[a-z0-9]{4,16})(?:\\?.*)?"));
            if (!safeTestDb) {
                throw new IllegalStateException("拒绝在非专用测试数据库上执行清理: " + url);
            }
        }
        for (String table : CLEANUP_TABLES) {
            jdbc.update("DELETE FROM " + table);
        }
        jdbc.update("DELETE FROM cat_category WHERE code NOT IN ('food','fruit','stationery','daily','digital')");
        jdbc.update("INSERT INTO ai_knowledge_quota(id, used_count) VALUES('global', 0) ON DUPLICATE KEY UPDATE used_count = 0");
        for (String dml : splitSqlStatements(readClasspathText("data.sql"))) {
            jdbc.update(dml);
        }
    }

    private static final class SessionClient {

        MockHttpSession session;
        String csrfToken;
        String userId;

        SessionClient(MockHttpSession session, String csrfToken, String userId) {
            this.session = session;
            this.csrfToken = csrfToken;
            this.userId = userId;
        }
    }

    private SessionClient fetchCsrf(MockHttpSession existingSession, String existingUserId) throws Exception {
        MockHttpServletRequestBuilder req = get("/api/v1/auth/csrf");
        if (existingSession != null) {
            req.session(existingSession);
        }
        MvcResult res = mvc.perform(req).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("0000")).andReturn();
        MockHttpSession nextSession = (MockHttpSession) res.getRequest().getSession(false);
        assertNotNull(nextSession, "CSRF 端点必须绑定有效 HttpSession");
        JsonNode root = mapper.readTree(res.getResponse().getContentAsString(StandardCharsets.UTF_8));
        String token = root.at("/data/token").asText();
        assertFalse(token.isBlank(), "CSRF token 不能为空");
        return new SessionClient(nextSession, token, existingUserId);
    }

    private SessionClient registerAndLogin(String username, String displayName) throws Exception {
        SessionClient anonymous = fetchCsrf(null, null);
        JsonNode registerRes = postJson(
            anonymous,
            "/api/v1/auth/register",
            null,
            Map.of("username", username, "password", TEST_PASSWORD, "displayName", displayName),
            201
        );
        assertEquals("0000", registerRes.path("code").asText(), registerRes.toString());
        String registeredUserId = registerRes.at("/data/userId").asText();
        assertFalse(registeredUserId.isBlank());

        MvcResult loginMvc = mvc
            .perform(
                post("/api/v1/auth/login")
                    .session(anonymous.session)
                    .header("X-CSRF-TOKEN", anonymous.csrfToken)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(mapper.writeValueAsString(Map.of("username", username, "password", TEST_PASSWORD)))
            )
            .andExpect(status().isOk())
            .andReturn();
        JsonNode loginBody = mapper.readTree(loginMvc.getResponse().getContentAsString(StandardCharsets.UTF_8));
        assertEquals("0000", loginBody.path("code").asText(), loginBody.toString());
        assertEquals(registeredUserId, loginBody.at("/data/userId").asText());
        assertFalse(loginBody.path("data").has("passwordHash"), "登录响应严禁返回密码摘要");

        MockHttpSession rotatedSession = (MockHttpSession) loginMvc.getRequest().getSession(false);
        assertNotNull(rotatedSession, "登录成功后必须持有轮换后的会话");
        return fetchCsrf(rotatedSession, registeredUserId);
    }

    private JsonNode getJson(SessionClient client, String uri) throws Exception {
        return getJson(client, uri, 200);
    }

    private JsonNode getJson(SessionClient client, String uri, int expectedStatus) throws Exception {
        MockHttpServletRequestBuilder req = get(uri);
        if (client != null && client.session != null) {
            req.session(client.session);
        }
        MvcResult res = mvc.perform(req).andExpect(status().is(expectedStatus)).andReturn();
        return mapper.readTree(res.getResponse().getContentAsString(StandardCharsets.UTF_8));
    }

    private JsonNode postJson(SessionClient client, String uri, String idempotencyKey, Object payload) throws Exception {
        return postJson(client, uri, idempotencyKey, payload, 200);
    }

    private JsonNode postJson(SessionClient client, String uri, String idempotencyKey, Object payload, int expectedStatus) throws Exception {
        MockHttpServletRequestBuilder req = post(uri).session(client.session).header("X-CSRF-TOKEN", client.csrfToken).contentType(MediaType.APPLICATION_JSON);
        if (idempotencyKey != null) {
            req.header("Idempotency-Key", idempotencyKey);
        }
        if (payload != null) {
            req.content(mapper.writeValueAsString(payload));
        }
        MvcResult res = mvc.perform(req).andExpect(status().is(expectedStatus)).andReturn();
        return mapper.readTree(res.getResponse().getContentAsString(StandardCharsets.UTF_8));
    }

    private String approveNewMerchantOverHttp(SessionClient adminClient, SessionClient ownerClient, String suffix, String storeLabel) throws Exception {
        Map<String, Object> applyPayload = new LinkedHashMap<>();
        applyPayload.put("merchantName", storeLabel + "_" + suffix);
        applyPayload.put("category", "校园茶饮");
        applyPayload.put("contactName", "陈店长");
        applyPayload.put("contactPhone", "13900002222");
        applyPayload.put("storeName", storeLabel + "自提点");
        applyPayload.put("location", "学生活动中心一层");

        String appIdempotencyKey = "app-" + suffix + "-" + UUID.randomUUID().toString().replace("-", "").substring(0, 8);
        JsonNode submitRes = postJson(ownerClient, "/api/v1/merchant-applications", appIdempotencyKey, applyPayload, 201);
        assertEquals("0000", submitRes.path("code").asText(), submitRes.toString());
        assertEquals("SUBMITTED", submitRes.at("/data/status").asText());
        String applicationId = submitRes.at("/data/applicationId").asText();
        assertFalse(applicationId.isBlank());

        JsonNode reviewRes = postJson(
            adminClient,
            "/api/v1/admin/merchant-applications/" + applicationId + "/review",
            null,
            Map.of("approved", true, "reason", "证照核验通过")
        );
        assertEquals("0000", reviewRes.path("code").asText(), reviewRes.toString());
        assertEquals("ACTIVE", reviewRes.at("/data/status").asText());
        String merchantId = reviewRes.at("/data/merchantId").asText();
        assertFalse(merchantId.isBlank());
        return merchantId;
    }

    @Test
    void flow1FullCommerceLifecycleFromRegistrationToPickupReviewAndMerchantInsights() throws Exception {
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
        SessionClient adminClient = registerAndLogin("w4admin_" + suffix, "平台管理员");
        accessService.bootstrapAdmin(adminClient.userId);
        SessionClient merchantClient = registerAndLogin("w4owner_" + suffix, "茶饮店主");
        SessionClient buyerClient = registerAndLogin("w4buyer_" + suffix, "同学买家");

        // 1. 提交入驻申请并由平台管理员通过真实 HTTP 审核开通
        String merchantId = approveNewMerchantOverHttp(adminClient, merchantClient, suffix, "轻舟鲜茶");

        // 2. 平台维护专属类目，商户创建多规格商品、补货并上架
        String categoryCode = "tea_" + suffix;
        JsonNode categoryRes = postJson(
            adminClient,
            "/api/v1/admin/categories",
            null,
            Map.of("code", categoryCode, "name", "现萃茶饮_" + suffix, "active", true)
        );
        assertEquals("0000", categoryRes.path("code").asText(), categoryRes.toString());

        JsonNode categoriesList = getJson(null, "/api/v1/categories");
        assertEquals("0000", categoriesList.path("code").asText());
        assertTrue(containsFieldValue(categoriesList.path("data"), "code", categoryCode), "公开类目列表应包含新建类目: " + categoryCode);

        String productTitle = "桂花冻顶乌龙_" + suffix;
        Map<String, Object> createProductReq = new LinkedHashMap<>();
        createProductReq.put("title", productTitle);
        createProductReq.put("description", "台湾高山乌龙现泡，低糖清爽适合自习提神");
        createProductReq.put("categoryCode", categoryCode);
        createProductReq.put("imageUrl", "");
        createProductReq.put("skus", List.of(Map.of("specKey", "中杯三分糖少冰", "priceCent", 1200L), Map.of("specKey", "大杯无糖去冰", "priceCent", 1600L)));
        JsonNode createdProduct = postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/products", null, createProductReq, 201);
        assertEquals("0000", createdProduct.path("code").asText(), createdProduct.toString());
        String productId = createdProduct.at("/data/productId").asText();
        assertEquals("DRAFT", createdProduct.at("/data/status").asText());
        assertEquals(2, createdProduct.at("/data/skus").size());

        String skuMediumId = findSkuIdBySpec(createdProduct.at("/data/skus"), "中杯三分糖少冰");
        String skuLargeId = findSkuIdBySpec(createdProduct.at("/data/skus"), "大杯无糖去冰");

        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks/" + skuMediumId + "/replenish", "rep-m-" + suffix, Map.of("quantity", 30))
                .path("code")
                .asText()
        );
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks/" + skuLargeId + "/replenish", "rep-l-" + suffix, Map.of("quantity", 25))
                .path("code")
                .asText()
        );

        JsonNode publishRes = postJson(
            merchantClient,
            "/api/v1/merchants/" + merchantId + "/products/" + productId + "/publish",
            null,
            Map.of("published", true)
        );
        assertEquals("0000", publishRes.path("code").asText(), publishRes.toString());

        // 3. 公开商品目录与首页发现榜单均返回已上架有货商品
        JsonNode publicPage = getJson(null, "/api/v1/products/page?q=" + productTitle + "&category=" + categoryCode);
        assertEquals("0000", publicPage.path("code").asText(), publicPage.toString());
        assertEquals(1L, publicPage.at("/data/total").asLong());
        assertEquals(productId, publicPage.at("/data/items/0/productId").asText());

        JsonNode publicDetail = getJson(buyerClient, "/api/v1/products/" + productId);
        assertEquals("0000", publicDetail.path("code").asText(), publicDetail.toString());
        assertEquals("PUBLISHED", publicDetail.at("/data/status").asText());
        long quoteVersion = publicDetail.at("/data/version").asLong();

        JsonNode anonHome = getJson(null, "/api/v1/discovery/home");
        assertEquals("0000", anonHome.path("code").asText(), anonHome.toString());
        assertTrue(containsFieldValue(anonHome.at("/data/recommendedProducts"), "productId", productId), "匿名发现首页推荐区应返回已上架有库存商品");

        // 4. 买家加购两款规格 -> 校验实时购物车 -> 下单锁库并清空购物车 -> 模拟微信支付
        assertEquals(
            "0000",
            postJson(buyerClient, "/api/v1/cart", null, Map.of("skuId", skuMediumId, "quantity", 2))
                .path("code")
                .asText()
        );
        assertEquals(
            "0000",
            postJson(buyerClient, "/api/v1/cart", null, Map.of("skuId", skuLargeId, "quantity", 1))
                .path("code")
                .asText()
        );

        JsonNode cartBeforeCheckout = getJson(buyerClient, "/api/v1/cart");
        assertEquals("0000", cartBeforeCheckout.path("code").asText());
        assertEquals(2, cartBeforeCheckout.path("data").size());

        Map<String, Object> checkoutReq = new LinkedHashMap<>();
        checkoutReq.put("merchantId", merchantId);
        checkoutReq.put("buyerRemark", "下课后自提，多给一根吸管");
        checkoutReq.put("pickupSlot", "IMMEDIATE");
        checkoutReq.put(
            "items",
            List.of(
                Map.of("skuId", skuMediumId, "quantity", 2, "expectedPriceCent", 1200L, "expectedVersion", quoteVersion),
                Map.of("skuId", skuLargeId, "quantity", 1, "expectedPriceCent", 1600L, "expectedVersion", quoteVersion)
            )
        );
        JsonNode checkoutRes = postJson(buyerClient, "/api/v1/orders", "chk-flow1-" + suffix, checkoutReq, 201);
        assertEquals("0000", checkoutRes.path("code").asText(), checkoutRes.toString());
        String orderId = checkoutRes.at("/data/orderId").asText();
        assertEquals("PENDING_PAYMENT", checkoutRes.at("/data/status").asText());
        assertEquals(4000L, checkoutRes.at("/data/totalCent").asLong());

        JsonNode cartAfterCheckout = getJson(buyerClient, "/api/v1/cart");
        assertEquals(0, cartAfterCheckout.path("data").size(), "结算建单后已购条目必须原子移出购物车");

        JsonNode payRes = postJson(buyerClient, "/api/v1/orders/" + orderId + "/pay?channel=WECHAT_PAY", null, null);
        assertEquals("0000", payRes.path("code").asText(), payRes.toString());
        assertEquals("PAID", payRes.at("/data/status").asText());
        assertEquals("WAIT_PREP", payRes.at("/data/pickup/status").asText());

        // 5. 商户推进备货与待自提 -> 买家签发 6 位动态自提码 -> 商户凭 6 位核销码快捷核销出库
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/orders/" + orderId + "/prepare", null, null)
                .path("code")
                .asText()
        );
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/orders/" + orderId + "/ready", null, null)
                .path("code")
                .asText()
        );

        JsonNode tokenRes = postJson(buyerClient, "/api/v1/orders/" + orderId + "/pickup-token", null, null);
        assertEquals("0000", tokenRes.path("code").asText(), tokenRes.toString());
        String pinCode = tokenRes.at("/data/pinCode").asText();
        String qrPayload = tokenRes.at("/data/qrPayload").asText();
        assertTrue(pinCode.matches("\\d{6}"), "自提短码必须为 6 位数字: " + pinCode);
        assertTrue(qrPayload.startsWith("CS1|" + orderId + "|"), "扫码载荷前缀不合法: " + qrPayload);

        JsonNode verifyRes = postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/pickups/quick-verify", null, Map.of("token", pinCode));
        assertEquals("0000", verifyRes.path("code").asText(), verifyRes.toString());
        assertEquals("COMPLETED", verifyRes.at("/data/status").asText());
        assertEquals("COMPLETED", verifyRes.at("/data/pickup/status").asText());

        // 核验库存实扣：30 -> 28（reserved=0），25 -> 24（reserved=0）
        JsonNode stocksAfterVerify = getJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks");
        assertEquals("0000", stocksAfterVerify.path("code").asText());
        JsonNode mediumStock = findNodeByField(stocksAfterVerify.path("data"), "skuId", skuMediumId);
        JsonNode largeStock = findNodeByField(stocksAfterVerify.path("data"), "skuId", skuLargeId);
        assertEquals(28L, mediumStock.path("onHand").asLong());
        assertEquals(0L, mediumStock.path("reserved").asLong());
        assertEquals(28L, mediumStock.path("available").asLong());
        assertEquals(24L, largeStock.path("onHand").asLong());
        assertEquals(0L, largeStock.path("reserved").asLong());
        assertEquals(24L, largeStock.path("available").asLong());

        // 成交后发现首页热销榜也应实时命中该商品
        JsonNode homeAfterSale = getJson(null, "/api/v1/discovery/home");
        assertTrue(containsFieldValue(homeAfterSale.at("/data/hotProducts"), "productId", productId), "产生真实成交订单后发现首页热销榜应包含该商品");

        // 6. 买家对已完成订单提交真实评价，并核验公开评价汇总
        JsonNode reviewSubmit = postJson(
            buyerClient,
            "/api/v1/orders/" + orderId + "/reviews",
            null,
            Map.of("rating", 5, "tags", "茶香浓郁,核销极速", "content", "6位核销码秒提，冻顶乌龙回甘很棒！")
        );
        assertEquals("0000", reviewSubmit.path("code").asText(), reviewSubmit.toString());
        assertEquals(1, reviewSubmit.path("data").size());
        assertEquals(5, reviewSubmit.at("/data/0/rating").asInt());

        JsonNode publicReviews = getJson(null, "/api/v1/products/" + productId + "/reviews");
        assertEquals("0000", publicReviews.path("code").asText(), publicReviews.toString());
        assertEquals(1L, publicReviews.at("/data/totalCount").asLong());
        assertEquals(5.0, publicReviews.at("/data/averageRating").asDouble(), 0.001);

        // 7. 商户查询 7 日经营智能洞察：核验真实订单数、实付数、完成营收（4000 分）与零积压状态
        JsonNode insightsRes = getJson(merchantClient, "/api/v1/merchants/" + merchantId + "/insights?days=7");
        assertEquals("0000", insightsRes.path("code").asText(), insightsRes.toString());
        JsonNode insights = insightsRes.path("data");
        assertEquals(merchantId, insights.path("merchantId").asText());
        assertEquals(7, insights.path("windowDays").asInt());
        assertEquals(1L, insights.path("totalOrders").asLong());
        assertEquals(1L, insights.path("paidOrders").asLong());
        assertEquals(1L, insights.path("completedOrders").asLong());
        assertEquals(0L, insights.path("refundedOrders").asLong());
        assertEquals(0.0, insights.path("refundRate").asDouble(), 0.0001);
        assertEquals(4000L, insights.path("completedAmountCent").asLong());
        assertEquals(0L, insights.path("pendingPickupCount").asLong());
        assertEquals(0L, insights.path("readyPickupCount").asLong());
        assertEquals(0L, insights.path("openAfterSaleCount").asLong());
        assertEquals(2, insights.path("activeSkuCount").asInt());
    }

    @Test
    void flow2AfterSaleDisputePlatformGovernanceOverviewAndRedactedAuditTrail() throws Exception {
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
        SessionClient adminClient = registerAndLogin("w4govadmin_" + suffix, "平台治理员");
        accessService.bootstrapAdmin(adminClient.userId);
        SessionClient merchantClient = registerAndLogin("w4govowner_" + suffix, "烘焙店主");
        SessionClient buyerClient = registerAndLogin("w4govbuyer_" + suffix, "申诉买家");

        String merchantId = approveNewMerchantOverHttp(adminClient, merchantClient, suffix, "麦香烘焙");

        Map<String, Object> createProductReq = new LinkedHashMap<>();
        createProductReq.put("title", "低糖全麦贝果_" + suffix);
        createProductReq.put("description", "当日现烤手工贝果");
        createProductReq.put("categoryCode", "food");
        createProductReq.put("imageUrl", "");
        createProductReq.put("skus", List.of(Map.of("specKey", "原味2枚装", "priceCent", 1800L)));

        JsonNode created = postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/products", null, createProductReq, 201);
        assertEquals("0000", created.path("code").asText(), created.toString());
        String productId = created.at("/data/productId").asText();
        String skuId = created.at("/data/skus/0/skuId").asText();

        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks/" + skuId + "/replenish", "rep-f2-" + suffix, Map.of("quantity", 20))
                .path("code")
                .asText()
        );
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/products/" + productId + "/publish", null, Map.of("published", true))
                .path("code")
                .asText()
        );

        long quoteVersion = getJson(buyerClient, "/api/v1/products/" + productId)
            .at("/data/version")
            .asLong();

        // 第一单正常核销完成（消耗 1 件：剩余可售 19 件）
        JsonNode order1 = postJson(
            buyerClient,
            "/api/v1/orders",
            "chk-f2-1-" + suffix,
            Map.of(
                "merchantId",
                merchantId,
                "pickupSlot",
                "IMMEDIATE",
                "items",
                List.of(Map.of("skuId", skuId, "quantity", 1, "expectedPriceCent", 1800L, "expectedVersion", quoteVersion))
            ),
            201
        );
        assertEquals("0000", order1.path("code").asText(), order1.toString());
        String order1Id = order1.at("/data/orderId").asText();
        assertFalse(order1Id.isBlank());
        assertEquals(
            "0000",
            postJson(buyerClient, "/api/v1/orders/" + order1Id + "/pay", null, null)
                .path("code")
                .asText()
        );
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/orders/" + order1Id + "/ready", null, null)
                .path("code")
                .asText()
        );
        JsonNode order1TokenRes = postJson(buyerClient, "/api/v1/orders/" + order1Id + "/pickup-token", null, null);
        assertEquals("0000", order1TokenRes.path("code").asText(), order1TokenRes.toString());
        String order1Pin = order1TokenRes.at("/data/pinCode").asText();
        assertTrue(order1Pin.matches("\\d{6}"), "自提短码必须为 6 位数字: " + order1Pin);
        assertEquals(
            "0000",
            postJson(merchantClient, "/api/v1/merchants/" + merchantId + "/pickups/quick-verify", null, Map.of("token", order1Pin))
                .path("code")
                .asText()
        );

        // 第二单买家支付 3 件（此时 onHand=19, reserved=3, available=16）-> 发起退款 -> 商户驳回 -> 买家申诉 DISPUTED
        JsonNode order2 = postJson(
            buyerClient,
            "/api/v1/orders",
            "chk-f2-2-" + suffix,
            Map.of(
                "merchantId",
                merchantId,
                "pickupSlot",
                "IMMEDIATE",
                "items",
                List.of(Map.of("skuId", skuId, "quantity", 3, "expectedPriceCent", 1800L, "expectedVersion", quoteVersion))
            ),
            201
        );
        assertEquals("0000", order2.path("code").asText(), order2.toString());
        String order2Id = order2.at("/data/orderId").asText();
        assertEquals(
            "0000",
            postJson(buyerClient, "/api/v1/orders/" + order2Id + "/pay", null, null)
                .path("code")
                .asText()
        );

        JsonNode stockDuringDispute = findNodeByField(getJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks").path("data"), "skuId", skuId);
        assertEquals(19L, stockDuringDispute.path("onHand").asLong());
        assertEquals(3L, stockDuringDispute.path("reserved").asLong());
        assertEquals(16L, stockDuringDispute.path("available").asLong());

        JsonNode refundReq = postJson(
            buyerClient,
            "/api/v1/orders/" + order2Id + "/refunds",
            null,
            Map.of("reason", "临时实验课冲突无法到店取餐", "evidenceImageUrl", ""),
            201
        );
        assertEquals("0000", refundReq.path("code").asText(), refundReq.toString());
        assertEquals("REQUESTED", refundReq.at("/data/status").asText());

        JsonNode merchantReject = postJson(
            merchantClient,
            "/api/v1/merchants/" + merchantId + "/orders/" + order2Id + "/refund-decision",
            null,
            Map.of("approved", false, "reason", "门店认为临近取餐时段不予退单")
        );
        assertEquals("0000", merchantReject.path("code").asText(), merchantReject.toString());
        assertEquals(
            "REJECTED",
            getJson(buyerClient, "/api/v1/orders/" + order2Id)
                .at("/data/afterSale/status")
                .asText()
        );

        JsonNode appealRes = postJson(buyerClient, "/api/v1/orders/" + order2Id + "/appeal", null, null);
        assertEquals("0000", appealRes.path("code").asText(), appealRes.toString());
        assertEquals(
            "DISPUTED",
            getJson(buyerClient, "/api/v1/orders/" + order2Id)
                .at("/data/afterSale/status")
                .asText()
        );

        // 平台治理总览实时捕获 DISPUTED 争议单，健康度升为 CRITICAL 并产出 HIGH 级 PLATFORM_DISPUTES 告警指向 /admin/disputes
        JsonNode govDuringDispute = getJson(adminClient, "/api/v1/admin/governance/overview?days=7");
        assertEquals("0000", govDuringDispute.path("code").asText(), govDuringDispute.toString());
        JsonNode govData = govDuringDispute.path("data");
        assertEquals("CRITICAL", govData.path("healthLevel").asText());
        assertTrue(govData.path("platformReviewAfterSales").asLong() >= 1L);
        assertTrue(govData.path("openAfterSales").asLong() >= 1L);

        JsonNode disputeAlert = findNodeByField(govData.path("riskAlerts"), "code", "PLATFORM_DISPUTES");
        assertNotNull(disputeAlert, "平台治理总览必须包含 PLATFORM_DISPUTES 告警: " + govData);
        assertEquals("HIGH", disputeAlert.path("severity").asText());
        assertEquals("/admin/disputes", disputeAlert.path("targetRoute").asText());
        assertTrue(disputeAlert.path("count").asLong() >= 1L);

        // 平台管理员裁决同意退款（故意附带手机号与模拟令牌，验证审计查询端到端脱敏不泄露敏感凭据）
        String rawSensitiveToken = "leakProbeBearerSecret998877";
        String rawSkSecret = "sk-wave4AuditSecretKey123456";
        String decisionNote = "核实门店尚未开始备餐支持买家全额退款 联系电话13812345678 Bearer " + rawSensitiveToken + " " + rawSkSecret;

        JsonNode platformApprove = postJson(
            adminClient,
            "/api/v1/admin/orders/" + order2Id + "/refund-decision",
            null,
            Map.of("approved", true, "reason", decisionNote)
        );
        assertEquals("0000", platformApprove.path("code").asText(), platformApprove.toString());

        // 验证订单已退款、自提任务已取消、预占库存 3 件完整归还（onHand=19, reserved=0, available=19）
        JsonNode order2AfterRefund = getJson(buyerClient, "/api/v1/orders/" + order2Id);
        assertEquals("REFUNDED", order2AfterRefund.at("/data/status").asText());
        assertEquals("APPROVED", order2AfterRefund.at("/data/afterSale/status").asText());
        assertEquals("CANCELED", order2AfterRefund.at("/data/pickup/status").asText());

        JsonNode stockAfterRefund = findNodeByField(getJson(merchantClient, "/api/v1/merchants/" + merchantId + "/stocks").path("data"), "skuId", skuId);
        assertEquals(19L, stockAfterRefund.path("onHand").asLong());
        assertEquals(0L, stockAfterRefund.path("reserved").asLong());
        assertEquals(19L, stockAfterRefund.path("available").asLong());

        JsonNode govAfterResolve = getJson(adminClient, "/api/v1/admin/governance/overview?days=7");
        assertEquals("0000", govAfterResolve.path("code").asText(), govAfterResolve.toString());
        assertEquals(0L, govAfterResolve.at("/data/platformReviewAfterSales").asLong());

        // 核验平台只读审计日志记录与敏感信息脱敏闭环
        JsonNode auditPage = getJson(adminClient, "/api/v1/admin/audit-logs?action=REFUND_APPROVED&targetId=" + order2Id);
        assertEquals("0000", auditPage.path("code").asText(), auditPage.toString());
        String rawAuditJson = auditPage.toString();
        assertFalse(rawAuditJson.contains(rawSensitiveToken), "审计响应严禁泄露原始 Bearer 令牌");
        assertFalse(rawAuditJson.contains(rawSkSecret), "审计响应严禁泄露原始 sk- 密钥");
        assertFalse(rawAuditJson.contains("13812345678"), "审计响应严禁泄露完整手机号");

        JsonNode auditItems = auditPage.at("/data/items");
        assertEquals(1, auditItems.size());
        JsonNode refundAudit = auditItems.get(0);
        assertEquals("REFUND_APPROVED", refundAudit.path("action").asText());
        assertEquals(order2Id, refundAudit.path("targetId").asText());
        assertEquals(merchantId, refundAudit.path("merchantId").asText());
        assertEquals(adminClient.userId, refundAudit.path("actorUserId").asText());
        String sanitizedDetail = refundAudit.path("detail").asText();
        assertTrue(sanitizedDetail.contains("Bearer ***"), "Bearer 令牌应被脱敏: " + sanitizedDetail);
        assertTrue(sanitizedDetail.contains("sk-***"), "sk- 密钥应被脱敏: " + sanitizedDetail);
        assertTrue(sanitizedDetail.contains("138****5678"), "手机号应被掩码脱敏: " + sanitizedDetail);
    }

    @Test
    void flow3CrossTenantRbacUnauthenticatedAndMagicByteUploadEnforcement() throws Exception {
        String suffix = UUID.randomUUID().toString().replace("-", "").substring(0, 8);
        SessionClient adminClient = registerAndLogin("w4secadmin_" + suffix, "安全管理员");
        accessService.bootstrapAdmin(adminClient.userId);
        SessionClient merchantAClient = registerAndLogin("w4merchantA_" + suffix, "商户甲店主");
        SessionClient merchantBClient = registerAndLogin("w4merchantB_" + suffix, "商户乙店主");
        SessionClient buyerClient = registerAndLogin("w4plainbuyer_" + suffix, "普通消费者");

        String merchantAId = approveNewMerchantOverHttp(adminClient, merchantAClient, suffix, "甲号书屋");
        approveNewMerchantOverHttp(adminClient, merchantBClient, suffix, "乙号文创");

        // 1. 匿名未认证请求访问受保护管理与经营端点返回 HTTP 401 + A0004；写接口缺 CSRF 返回 HTTP 403 + A0005
        mvc.perform(get("/api/v1/admin/governance/overview"))
            .andExpect(status().isUnauthorized())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        mvc.perform(get("/api/v1/merchants/" + merchantAId + "/insights"))
            .andExpect(status().isUnauthorized())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        mvc.perform(post("/api/v1/cart").session(buyerClient.session).contentType(MediaType.APPLICATION_JSON).content("{\"skuId\":\"sku-1\",\"quantity\":1}"))
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_CSRF_INVALID.getCode()));

        // 2. 非管理员买家与普通店主调用平台治理总览及平台审计接口均返回 HTTP 403 + A0006（且鉴权优先于非法 days 参数）
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), getJson(buyerClient, "/api/v1/admin/governance/overview?days=7", 403).path("code").asText());
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), getJson(buyerClient, "/api/v1/admin/governance/overview?days=999", 403).path("code").asText());
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), getJson(merchantAClient, "/api/v1/admin/governance/overview?days=7", 403).path("code").asText());
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), getJson(buyerClient, "/api/v1/admin/audit-logs", 403).path("code").asText());

        // 3. 非成员消费者与跨商户店主（商户乙访问商户甲）调用商户洞察与商户审计均返回 HTTP 403 + A0006
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            getJson(buyerClient, "/api/v1/merchants/" + merchantAId + "/insights?days=7", 403)
                .path("code")
                .asText()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            getJson(merchantBClient, "/api/v1/merchants/" + merchantAId + "/insights?days=7", 403)
                .path("code")
                .asText()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            getJson(merchantBClient, "/api/v1/merchants/" + merchantAId + "/audit-logs", 403)
                .path("code")
                .asText()
        );

        // 4. 伪造魔数的非法 PDF 上传至知识库在领域入口即被干净拦截（HTTP 422 + UPLOAD_INVALID），不落库且绝不泄露堆栈帧
        JsonNode createBaseRes = postJson(
            merchantAClient,
            "/api/v1/knowledge/bases",
            null,
            Map.of("merchantId", merchantAId, "name", "甲店售后指南_" + suffix, "visibility", "PUBLIC"),
            201
        );
        assertEquals("0000", createBaseRes.path("code").asText(), createBaseRes.toString());
        String baseId = createBaseRes.at("/data/id").asText();
        assertFalse(baseId.isBlank());

        byte[] badMagicPdfBytes = "MZ_FAKE_EXECUTABLE_NOT_A_VALID_PDF_HEADER".getBytes(StandardCharsets.UTF_8);
        Map<String, Object> badUploadReq = new LinkedHashMap<>();
        badUploadReq.put("title", "伪造PDF魔数测试文档");
        badUploadReq.put("filename", "forged-handbook.pdf");
        badUploadReq.put("contentType", "application/pdf");
        badUploadReq.put("base64", Base64.getEncoder().encodeToString(badMagicPdfBytes));

        MvcResult uploadMvc = mvc
            .perform(
                post("/api/v1/knowledge/bases/" + baseId + "/documents")
                    .session(merchantAClient.session)
                    .header("X-CSRF-TOKEN", merchantAClient.csrfToken)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(mapper.writeValueAsString(badUploadReq))
            )
            .andExpect(status().isUnprocessableEntity())
            .andReturn();
        String rawUploadBody = uploadMvc.getResponse().getContentAsString(StandardCharsets.UTF_8);
        JsonNode uploadJson = mapper.readTree(rawUploadBody);

        assertEquals(ResponseCode.UPLOAD_INVALID.getCode(), uploadJson.path("code").asText(), rawUploadBody);
        assertFalse(rawUploadBody.contains("Exception"), "错误响应严禁泄露异常类名: " + rawUploadBody);
        assertFalse(rawUploadBody.contains("at cn.bugstack"), "错误响应严禁泄露 Java 堆栈帧: " + rawUploadBody);
        assertFalse(rawUploadBody.contains("MZ_FAKE_EXECUTABLE"), "错误响应严禁回显原始上传载荷: " + rawUploadBody);

        JsonNode docsAfterRejectedUpload = getJson(merchantAClient, "/api/v1/knowledge/bases/" + baseId + "/documents");
        assertEquals("0000", docsAfterRejectedUpload.path("code").asText());
        assertEquals(0, docsAfterRejectedUpload.path("data").size(), "被拦截的伪造 PDF 严禁产生脏文档记录");
    }

    private static String findSkuIdBySpec(JsonNode skusArray, String expectedSpec) {
        JsonNode matched = findNodeByField(skusArray, "specKey", expectedSpec);
        assertNotNull(matched, "未找到规格 " + expectedSpec + ": " + skusArray);
        return matched.path("skuId").asText();
    }

    private static boolean containsFieldValue(JsonNode arrayNode, String fieldName, String expectedValue) {
        return findNodeByField(arrayNode, fieldName, expectedValue) != null;
    }

    private static JsonNode findNodeByField(JsonNode arrayNode, String fieldName, String expectedValue) {
        if (arrayNode == null || !arrayNode.isArray()) {
            return null;
        }
        for (JsonNode item : arrayNode) {
            if (expectedValue.equals(item.path(fieldName).asText())) {
                return item;
            }
        }
        return null;
    }
}
