package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.cases.identity.IPlatformGovernanceCase;
import cn.bugstack.ai.cases.identity.impl.PlatformGovernanceCaseImpl;
import cn.bugstack.ai.cases.identity.model.PlatformGovernanceSnapshot;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.domain.merchant.service.IMerchantApplicationService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.trigger.http.ApiProtocolExceptionResolver;
import cn.bugstack.ai.trigger.http.PlatformGovernanceController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * 覆盖平台运营治理总览只读用例与 HTTP 契约：
 * 1. 真实 AccessServiceImpl 鉴权与错误优先级（未登录 A0004 / 停用账号 A0003 / 非管理员 A0006 均先于 days 参数校验）；
 * 2. days 窗口默认 7 天与 1..30 边界校验；
 * 3. HEALTHY / ATTENTION / CRITICAL 健康等级判定与所有 CRITICAL 触发条件；
 * 4. 风险告警排序（severity HIGH > MEDIUM > LOW, count DESC, code ASC）、知识库文档去重与空平台零 NPE；
 * 5. MockMvc HTTP 契约字段集合与 api_response_rules.py 1:1 对齐。
 */
class PlatformGovernanceCaseTest {

    private static final Instant FIXED_NOW = Instant.parse("2026-11-15T10:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);

    private static KnowledgeDocumentVO doc(String id, String baseId, String indexStatus) {
        return new KnowledgeDocumentVO(id, "root-" + id, baseId, "文档-" + id, null, "PUBLIC", 1, "DRAFT", indexStatus, "", "", FIXED_NOW);
    }

    private static void stubAllZeros(
        IMerchantService merchants,
        IMerchantApplicationService applications,
        ICatalogReadService catalog,
        IAfterSaleQueryService afterSales,
        IKnowledgeService knowledge
    ) {
        when(merchants.count(false)).thenReturn(0L);
        when(merchants.count(true)).thenReturn(0L);
        when(applications.count(isNull(), eq("SUBMITTED"))).thenReturn(0L);
        when(catalog.count(isNull(), eq(""), isNull(), eq(false))).thenReturn(0L);
        when(catalog.count(isNull(), eq(""), isNull(), eq(true))).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), isNull(), eq("REQUESTED"))).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), isNull(), eq("DISPUTED"))).thenReturn(0L);
        when(knowledge.bases()).thenReturn(List.of());
    }

    @Test
    void enforcesAdminRbacAndErrorPrecedenceBeforeDaysValidation() {
        IAccessRepository accessRepo = mock(IAccessRepository.class);
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAccessService realAccess = new AccessServiceImpl(accessRepo, roleRepo, accounts, FIXED_CLOCK);

        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);

        when(accessRepo.isAdmin("admin-1")).thenReturn(true);
        when(accessRepo.isAdmin("admin-disabled")).thenReturn(true);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("admin-disabled");
        when(accessRepo.isAdmin("consumer-1")).thenReturn(false);
        when(accessRepo.isAdmin("merchant-owner-1")).thenReturn(false);

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(realAccess, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);

        // 1. 启用状态的平台管理员可正常访问，且 days=null 默认 7 天
        PlatformGovernanceSnapshot ok = useCase.overview("admin-1", null);
        assertEquals(7, ok.windowDays());
        assertEquals(FIXED_NOW, ok.generatedAt());
        assertEquals("HEALTHY", ok.healthLevel());

        // 2. 未登录（null / 空串 / 空白）-> A0004，且即使 days 非法也必须先返回 A0004
        clearInvocations(accessRepo, accounts, merchants, applications, catalog, afterSales, knowledge);
        for (String blankActor : Arrays.asList(null, "", "   ")) {
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> useCase.overview(blankActor, 7)).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> useCase.overview(blankActor, 999)).getCode());
            assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> useCase.overview(blankActor, -1)).getCode());
        }
        verifyNoInteractions(accessRepo, accounts, merchants, applications, catalog, afterSales, knowledge);

        // 3. 已停用管理员 -> A0003，严格先于非法 days 校验
        clearInvocations(merchants, applications, catalog, afterSales, knowledge);
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(), assertThrows(AppException.class, () -> useCase.overview("admin-disabled", 0)).getCode());
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(), assertThrows(AppException.class, () -> useCase.overview("admin-disabled", 31)).getCode());
        verifyNoInteractions(merchants, applications, catalog, afterSales, knowledge);

        // 4. 普通消费者与商户店主非平台管理员 -> A0006，严格先于非法 days 校验
        for (String nonAdmin : List.of("consumer-1", "merchant-owner-1")) {
            clearInvocations(merchants, applications, catalog, afterSales, knowledge);
            assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> useCase.overview(nonAdmin, 7)).getCode());
            assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> useCase.overview(nonAdmin, 0)).getCode());
            assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> useCase.overview(nonAdmin, 31)).getCode());
            verifyNoInteractions(merchants, applications, catalog, afterSales, knowledge);
        }
    }

    @Test
    void validatesWindowDaysBoundsForAuthorizedAdmin() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);

        for (int invalid : List.of(0, -1, -30, 31, 365)) {
            AppException ex = assertThrows(AppException.class, () -> useCase.overview("admin-1", invalid));
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), ex.getCode());
        }
        verifyNoInteractions(merchants, applications, catalog, afterSales, knowledge);

        assertEquals(1, useCase.overview("admin-1", 1).windowDays());
        assertEquals(7, useCase.overview("admin-1", null).windowDays());
        assertEquals(30, useCase.overview("admin-1", 30).windowDays());
    }

    @Test
    void handlesEmptyPlatformAndNullKnowledgeBasesWithZeroNpes() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(knowledge.bases()).thenReturn(null);

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);
        PlatformGovernanceSnapshot snap = useCase.overview("admin-1", null);

        assertEquals(7, snap.windowDays());
        assertEquals(FIXED_NOW, snap.generatedAt());
        assertEquals("HEALTHY", snap.healthLevel());
        assertEquals(0L, snap.totalMerchants());
        assertEquals(0L, snap.activeMerchants());
        assertEquals(0L, snap.suspendedMerchants());
        assertEquals(0L, snap.pendingApplications());
        assertEquals(0L, snap.totalProducts());
        assertEquals(0L, snap.publishedProducts());
        assertEquals(0L, snap.openAfterSales());
        assertEquals(0L, snap.platformReviewAfterSales());
        assertEquals(0L, snap.failedKnowledgeDocs());
        assertEquals(0L, snap.indexingKnowledgeDocs());
        assertTrue(snap.riskAlerts().isEmpty());
        assertFalse(snap.actionHints().isEmpty());
        assertTrue(snap.actionHints().size() <= 6);
    }

    @Test
    void classifiesHealthyAttentionAndAllCriticalConditionsAccurately() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);

        // 1. HEALTHY：正常营业商户与已上架商品，无待审、无未结售后、无异常知识文档
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(merchants.count(false)).thenReturn(6L);
        when(merchants.count(true)).thenReturn(6L);
        when(catalog.count(null, "", null, false)).thenReturn(40L);
        when(catalog.count(null, "", null, true)).thenReturn(35L);
        when(knowledge.bases()).thenReturn(List.of(new KnowledgeBaseVO("kb-1", "平台规则", null, "PUBLIC")));
        when(knowledge.documents("kb-1", 1, 100)).thenReturn(List.of(doc("d-ready", "kb-1", "READY")));

        PlatformGovernanceSnapshot healthy = useCase.overview("admin-1", 14);
        assertEquals("HEALTHY", healthy.healthLevel());
        assertEquals(6L, healthy.totalMerchants());
        assertEquals(6L, healthy.activeMerchants());
        assertEquals(0L, healthy.suspendedMerchants());
        assertEquals(40L, healthy.totalProducts());
        assertEquals(35L, healthy.publishedProducts());
        assertTrue(healthy.riskAlerts().isEmpty());
        assertTrue(healthy.actionHints().get(0).contains("近 14 日"));

        // 2. ATTENTION：1/3 商户停用（<50%）+ 2 份失败知识文档（<3）+ 待审入驻 + 待商户售后 + 索引中文档，无平台争议
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(merchants.count(false)).thenReturn(3L);
        when(merchants.count(true)).thenReturn(2L);
        when(applications.count(null, "SUBMITTED")).thenReturn(2L);
        when(afterSales.countAfterSales(null, null, "REQUESTED")).thenReturn(1L);
        when(afterSales.countAfterSales(null, null, "DISPUTED")).thenReturn(0L);
        when(knowledge.bases()).thenReturn(List.of(new KnowledgeBaseVO("kb-1", "平台规则", null, "PUBLIC")));
        when(knowledge.documents("kb-1", 1, 100)).thenReturn(
            List.of(doc("d-f1", "kb-1", "FAILED"), doc("d-f2", "kb-1", "FAILED"), doc("d-p1", "kb-1", "PENDING"))
        );

        PlatformGovernanceSnapshot attention = useCase.overview("admin-1", 7);
        assertEquals("ATTENTION", attention.healthLevel());
        assertEquals(1L, attention.suspendedMerchants());
        assertEquals(2L, attention.pendingApplications());
        assertEquals(1L, attention.openAfterSales());
        assertEquals(0L, attention.platformReviewAfterSales());
        assertEquals(2L, attention.failedKnowledgeDocs());
        assertEquals(1L, attention.indexingKnowledgeDocs());
        assertEquals(5, attention.riskAlerts().size());
        // MEDIUM count=2 按 code ASC（KNOWLEDGE_INDEX_FAILURES < PENDING_APPLICATIONS），随后 MEDIUM count=1，
        // 最后 LOW count=1 按 code ASC（OPEN_AFTER_SALES < STALE_INDEXING_DOCS）
        assertEquals(
            List.of("KNOWLEDGE_INDEX_FAILURES", "PENDING_APPLICATIONS", "SUSPENDED_MERCHANTS", "OPEN_AFTER_SALES", "STALE_INDEXING_DOCS"),
            attention.riskAlerts().stream().map(PlatformGovernanceSnapshot.RiskAlert::code).toList()
        );
        assertEquals(
            List.of("MEDIUM", "MEDIUM", "MEDIUM", "LOW", "LOW"),
            attention.riskAlerts().stream().map(PlatformGovernanceSnapshot.RiskAlert::severity).toList()
        );

        // 3a. CRITICAL 条件一：platformReviewAfterSales > 0
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(afterSales.countAfterSales(null, null, "DISPUTED")).thenReturn(1L);
        PlatformGovernanceSnapshot criticalByDispute = useCase.overview("admin-1", 7);
        assertEquals("CRITICAL", criticalByDispute.healthLevel());
        assertEquals(1L, criticalByDispute.openAfterSales());
        assertEquals(1L, criticalByDispute.platformReviewAfterSales());
        assertEquals("PLATFORM_DISPUTES", criticalByDispute.riskAlerts().get(0).code());
        assertEquals("HIGH", criticalByDispute.riskAlerts().get(0).severity());
        assertEquals("/admin/disputes", criticalByDispute.riskAlerts().get(0).targetRoute());

        // 3b. CRITICAL 条件二：failedKnowledgeDocs >= 3（含跨知识库与重复 docId 去重）
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(knowledge.bases()).thenReturn(
            Arrays.asList(new KnowledgeBaseVO("kb-1", "库1", null, "PUBLIC"), null, new KnowledgeBaseVO("kb-2", "库2", "m-1", "MERCHANT_INTERNAL"))
        );
        KnowledgeDocumentVO dupFail = doc("d-fail-1", "kb-1", "FAILED");
        when(knowledge.documents("kb-1", 1, 100)).thenReturn(Arrays.asList(dupFail, dupFail, doc("d-fail-2", "kb-1", "FAILED"), null));
        when(knowledge.documents("kb-2", 1, 100)).thenReturn(List.of(doc("d-fail-3", "kb-2", "FAILED")));
        PlatformGovernanceSnapshot criticalByKnowledge = useCase.overview("admin-1", 7);
        assertEquals("CRITICAL", criticalByKnowledge.healthLevel());
        assertEquals(3L, criticalByKnowledge.failedKnowledgeDocs());
        assertEquals("KNOWLEDGE_INDEX_FAILURES", criticalByKnowledge.riskAlerts().get(0).code());
        assertEquals("HIGH", criticalByKnowledge.riskAlerts().get(0).severity());
        assertEquals("/admin/knowledge", criticalByKnowledge.riskAlerts().get(0).targetRoute());

        // 3c. CRITICAL 条件三：totalMerchants > 0 且 suspendedMerchants * 2 >= totalMerchants（边界 1/2 = 50%）
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        when(merchants.count(false)).thenReturn(2L);
        when(merchants.count(true)).thenReturn(1L);
        PlatformGovernanceSnapshot criticalBySuspended = useCase.overview("admin-1", 7);
        assertEquals("CRITICAL", criticalBySuspended.healthLevel());
        assertEquals(1L, criticalBySuspended.suspendedMerchants());
        assertEquals("SUSPENDED_MERCHANTS", criticalBySuspended.riskAlerts().get(0).code());
        assertEquals("HIGH", criticalBySuspended.riskAlerts().get(0).severity());
        assertEquals("/admin/merchants", criticalBySuspended.riskAlerts().get(0).targetRoute());
    }

    @Test
    void sortsAlertsBySeverityDescCountDescCodeAscAndCapsHintsAtSix() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);

        when(merchants.count(false)).thenReturn(4L);
        when(merchants.count(true)).thenReturn(1L); // suspended = 3 (HIGH, count=3)
        when(applications.count(null, "SUBMITTED")).thenReturn(5L); // MEDIUM, count=5
        when(catalog.count(null, "", null, false)).thenReturn(20L);
        when(catalog.count(null, "", null, true)).thenReturn(12L);
        when(afterSales.countAfterSales(null, null, "REQUESTED")).thenReturn(2L); // LOW, count=2
        when(afterSales.countAfterSales(null, null, "DISPUTED")).thenReturn(4L); // HIGH, count=4
        when(knowledge.bases()).thenReturn(List.of(new KnowledgeBaseVO("kb-1", "库1", null, "PUBLIC")));
        when(knowledge.documents("kb-1", 1, 100)).thenReturn(
            List.of(
                doc("f-1", "kb-1", "FAILED"),
                doc("f-2", "kb-1", "FAILED"),
                doc("f-3", "kb-1", "FAILED"), // HIGH, count=3 (ties SUSPENDED_MERCHANTS -> KNOWLEDGE_INDEX_FAILURES < SUSPENDED_MERCHANTS)
                doc("p-1", "kb-1", "PENDING"),
                doc("p-2", "kb-1", "PENDING"),
                doc("p-3", "kb-1", "PENDING") // LOW, count=3 (higher than OPEN_AFTER_SALES count=2)
            )
        );

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);
        PlatformGovernanceSnapshot snap = useCase.overview("admin-1", 7);

        assertEquals("CRITICAL", snap.healthLevel());
        assertEquals(6, snap.riskAlerts().size());
        assertEquals(
            List.of("PLATFORM_DISPUTES", "KNOWLEDGE_INDEX_FAILURES", "SUSPENDED_MERCHANTS", "PENDING_APPLICATIONS", "STALE_INDEXING_DOCS", "OPEN_AFTER_SALES"),
            snap.riskAlerts().stream().map(PlatformGovernanceSnapshot.RiskAlert::code).toList()
        );
        assertEquals(
            List.of("HIGH", "HIGH", "HIGH", "MEDIUM", "LOW", "LOW"),
            snap.riskAlerts().stream().map(PlatformGovernanceSnapshot.RiskAlert::severity).toList()
        );
        Map<String, String> expectedRoutes = Map.of(
            "PLATFORM_DISPUTES",
            "/admin/disputes",
            "KNOWLEDGE_INDEX_FAILURES",
            "/admin/knowledge",
            "SUSPENDED_MERCHANTS",
            "/admin/merchants",
            "PENDING_APPLICATIONS",
            "/admin/applications",
            "STALE_INDEXING_DOCS",
            "/admin/knowledge",
            "OPEN_AFTER_SALES",
            "/admin/disputes"
        );
        for (PlatformGovernanceSnapshot.RiskAlert alert : snap.riskAlerts()) {
            assertEquals(expectedRoutes.get(alert.code()), alert.targetRoute(), "告警跳转路由必须对应真实管理后台路由: " + alert.code());
        }
        assertEquals(6, snap.actionHints().size());
    }

    @Test
    void controllerHttpContractMatchesApiResponseRulesAndHandlesErrors() throws Exception {
        IPlatformGovernanceCase governanceCase = mock(IPlatformGovernanceCase.class);
        PlatformGovernanceController controller = new PlatformGovernanceController();
        ReflectionTestUtils.setField(controller, "platformGovernanceCase", governanceCase);

        ObjectMapper mapper = new ObjectMapper();
        mapper.registerModule(new JavaTimeModule());
        mapper.disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();

        PlatformGovernanceSnapshot snapshot = new PlatformGovernanceSnapshot(
            7,
            FIXED_NOW,
            "CRITICAL",
            10L,
            8L,
            2L,
            3L,
            120L,
            95L,
            5L,
            2L,
            1L,
            2L,
            List.of(
                new PlatformGovernanceSnapshot.RiskAlert(
                    "PLATFORM_DISPUTES",
                    "HIGH",
                    "待平台裁决争议售后",
                    2L,
                    "当前有 2 笔售后争议单等待平台最终裁决，请优先处理以保障交易履约体验",
                    "/admin/disputes"
                )
            ),
            List.of("优先裁决 2 笔平台争议售后单，缩短交易纠纷响应时长")
        );

        when(governanceCase.overview("admin-1", null)).thenReturn(snapshot);
        when(governanceCase.overview("admin-1", 14)).thenReturn(
            new PlatformGovernanceSnapshot(
                14,
                FIXED_NOW,
                "HEALTHY",
                10L,
                10L,
                0L,
                0L,
                120L,
                120L,
                0L,
                0L,
                0L,
                0L,
                List.of(),
                List.of("近 14 日平台商户经营、商品上架、售后履约与知识索引整体健康，请继续保持常态巡检")
            )
        );
        when(governanceCase.overview("admin-disabled", null)).thenThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED));
        when(governanceCase.overview("consumer-1", null)).thenThrow(new AppException(ResponseCode.AUTH_FORBIDDEN));
        when(governanceCase.overview("admin-1", 0)).thenThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER));
        when(governanceCase.overview("admin-1", -1)).thenThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER));
        when(governanceCase.overview("admin-1", 31)).thenThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER));

        Principal admin = () -> "admin-1";
        MvcResult ok = mockMvc
            .perform(get("/api/v1/admin/governance/overview").principal(admin))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.windowDays").value(7))
            .andExpect(jsonPath("$.data.generatedAt").value("2026-11-15T10:00:00Z"))
            .andExpect(jsonPath("$.data.healthLevel").value("CRITICAL"))
            .andExpect(jsonPath("$.data.totalMerchants").value(10))
            .andExpect(jsonPath("$.data.platformReviewAfterSales").value(2))
            .andReturn();

        JsonNode root = mapper.readTree(ok.getResponse().getContentAsString());
        JsonNode data = root.get("data");
        Set<String> expectedTopFields = Set.of(
            "windowDays",
            "generatedAt",
            "healthLevel",
            "totalMerchants",
            "activeMerchants",
            "suspendedMerchants",
            "pendingApplications",
            "totalProducts",
            "publishedProducts",
            "openAfterSales",
            "platformReviewAfterSales",
            "failedKnowledgeDocs",
            "indexingKnowledgeDocs",
            "riskAlerts",
            "actionHints"
        );
        Set<String> actualTopFields = new HashSet<>();
        data.fieldNames().forEachRemaining(actualTopFields::add);
        assertEquals(expectedTopFields, actualTopFields, "PlatformGovernanceOverviewResponseDTO 字段集合必须与 api_response_rules.py 完全一致");

        JsonNode alert = data.get("riskAlerts").get(0);
        Set<String> expectedAlertFields = Set.of("code", "severity", "title", "count", "detail", "targetRoute");
        Set<String> actualAlertFields = new HashSet<>();
        alert.fieldNames().forEachRemaining(actualAlertFields::add);
        assertEquals(expectedAlertFields, actualAlertFields, "GovernanceRiskAlertResponseDTO 字段集合必须与 api_response_rules.py 完全一致");

        // 显式 days=14
        mockMvc
            .perform(get("/api/v1/admin/governance/overview").param("days", "14").principal(admin))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.windowDays").value(14))
            .andExpect(jsonPath("$.data.healthLevel").value("HEALTHY"));

        // 未登录（无 Principal）-> A0004, data=null
        mockMvc
            .perform(get("/api/v1/admin/governance/overview"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 停用账号 -> A0003, data=null
        mockMvc
            .perform(get("/api/v1/admin/governance/overview").principal(() -> "admin-disabled"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 非管理员 -> A0006, data=null
        mockMvc
            .perform(get("/api/v1/admin/governance/overview").principal(() -> "consumer-1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 非法窗口范围（0 / -1 / 31）-> HTTP 200 + 0002, data=null
        for (String badDays : List.of("0", "-1", "31")) {
            mockMvc
                .perform(get("/api/v1/admin/governance/overview").param("days", badDays).principal(admin))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()))
                .andExpect(jsonPath("$.data").isEmpty());
        }

        // 非整数 days 查询参数 -> HTTP 400 + 0002, data=null
        mockMvc
            .perform(get("/api/v1/admin/governance/overview").param("days", "abc").principal(admin))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());
    }

    @Test
    void enforcesBoundedKnowledgePaginationStopsOnStagnantPagesAndDeduplicatesBases() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);

        // 1. 单库多页扫描 + 重复知识库去重 + null 文档页零 NPE
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);
        KnowledgeBaseVO base1 = new KnowledgeBaseVO("kb-multi", "多页库", null, "PUBLIC");
        KnowledgeBaseVO baseNull = new KnowledgeBaseVO("kb-null", "空返回库", null, "PUBLIC");
        when(knowledge.bases()).thenReturn(List.of(base1, base1, baseNull));
        List<KnowledgeDocumentVO> fullPage1 = new ArrayList<>();
        for (int i = 0; i < 100; i++) {
            fullPage1.add(doc("p1-" + i, "kb-multi", i < 2 ? "FAILED" : "READY"));
        }
        when(knowledge.documents("kb-multi", 1, 100)).thenReturn(fullPage1);
        when(knowledge.documents("kb-multi", 2, 100)).thenReturn(List.of(doc("p2-0", "kb-multi", "FAILED"), doc("p2-1", "kb-multi", "PENDING")));
        when(knowledge.documents("kb-null", 1, 100)).thenReturn(null);

        PlatformGovernanceSnapshot multiSnap = useCase.overview("admin-1", 7);
        assertEquals(3L, multiSnap.failedKnowledgeDocs());
        assertEquals(1L, multiSnap.indexingKnowledgeDocs());
        verify(knowledge, times(1)).documents("kb-multi", 1, 100);
        verify(knowledge, times(1)).documents("kb-multi", 2, 100);
        verify(knowledge, never()).documents("kb-multi", 3, 100);
        verify(knowledge, times(1)).documents("kb-null", 1, 100);

        // 2. 停滞重复页保护：第 2 页全部为已见文档时立即终止，不空转至 20 页上限
        reset(knowledge);
        when(knowledge.bases()).thenReturn(List.of(new KnowledgeBaseVO("kb-stagnant", "停滞库", null, "PUBLIC")));
        List<KnowledgeDocumentVO> repeatedPage = new ArrayList<>();
        for (int i = 0; i < 100; i++) {
            repeatedPage.add(doc("dup-" + i, "kb-stagnant", i == 0 ? "FAILED" : "READY"));
        }
        when(knowledge.documents(eq("kb-stagnant"), anyInt(), eq(100))).thenReturn(repeatedPage);
        PlatformGovernanceSnapshot stagnantSnap = useCase.overview("admin-1", 7);
        assertEquals(1L, stagnantSnap.failedKnowledgeDocs());
        verify(knowledge, times(2)).documents(eq("kb-stagnant"), anyInt(), eq(100));

        // 3. 单库页数硬上限（20 页）与全局总页数硬上限（100 页），杜绝无限分页循环
        reset(knowledge);
        List<KnowledgeBaseVO> manyBases = new ArrayList<>();
        for (int b = 0; b < 8; b++) {
            manyBases.add(new KnowledgeBaseVO("kb-" + b, "库-" + b, null, "PUBLIC"));
        }
        when(knowledge.bases()).thenReturn(manyBases);
        AtomicInteger totalCalls = new AtomicInteger();
        when(knowledge.documents(anyString(), anyInt(), eq(100))).thenAnswer(inv -> {
            totalCalls.incrementAndGet();
            String baseId = inv.getArgument(0);
            int page = inv.getArgument(1);
            List<KnowledgeDocumentVO> batch = new ArrayList<>(100);
            for (int i = 0; i < 100; i++) {
                batch.add(doc(baseId + "-p" + page + "-" + i, baseId, i == 0 ? "PENDING" : "READY"));
            }
            return batch;
        });

        PlatformGovernanceSnapshot cappedSnap = useCase.overview("admin-1", 7);
        assertEquals(100, totalCalls.get(), "全局文档扫描必须严格受限于 MAX_TOTAL_DOC_PAGES=100");
        assertEquals(100L, cappedSnap.indexingKnowledgeDocs());
        verify(knowledge, times(20)).documents(eq("kb-0"), anyInt(), eq(100));
        verify(knowledge, never()).documents(eq("kb-5"), anyInt(), eq(100));
    }

    @Test
    void guardsAgainstNegativeCountsInconsistentSubsetsOverflowAndSnapshotNullElements() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);

        // 1. 负数与子集大于全集的瞬时并发读漂移防护
        when(merchants.count(false)).thenReturn(4L);
        when(merchants.count(true)).thenReturn(10L);
        when(applications.count(null, "SUBMITTED")).thenReturn(-3L);
        when(catalog.count(null, "", null, false)).thenReturn(8L);
        when(catalog.count(null, "", null, true)).thenReturn(20L);
        when(afterSales.countAfterSales(null, null, "REQUESTED")).thenReturn(-1L);
        when(afterSales.countAfterSales(null, null, "DISPUTED")).thenReturn(-2L);
        when(knowledge.bases()).thenReturn(List.of());

        PlatformGovernanceSnapshot clamped = useCase.overview("admin-1", 7);
        assertEquals(4L, clamped.totalMerchants());
        assertEquals(4L, clamped.activeMerchants());
        assertEquals(0L, clamped.suspendedMerchants());
        assertEquals(0L, clamped.pendingApplications());
        assertEquals(8L, clamped.totalProducts());
        assertEquals(8L, clamped.publishedProducts());
        assertEquals(0L, clamped.openAfterSales());
        assertEquals(0L, clamped.platformReviewAfterSales());
        assertEquals("HEALTHY", clamped.healthLevel());

        // 2. 长整型溢出防护：totalMerchants=Long.MAX_VALUE & active=0 不因 *2 溢出；openAfterSales 饱和加法不溢出
        when(merchants.count(false)).thenReturn(Long.MAX_VALUE);
        when(merchants.count(true)).thenReturn(0L);
        when(afterSales.countAfterSales(null, null, "REQUESTED")).thenReturn(Long.MAX_VALUE);
        when(afterSales.countAfterSales(null, null, "DISPUTED")).thenReturn(5L);

        PlatformGovernanceSnapshot overflowSafe = useCase.overview("admin-1", 7);
        assertEquals("CRITICAL", overflowSafe.healthLevel());
        assertEquals(Long.MAX_VALUE, overflowSafe.suspendedMerchants());
        assertEquals(Long.MAX_VALUE, overflowSafe.openAfterSales());
        assertTrue(
            overflowSafe
                .riskAlerts()
                .stream()
                .anyMatch(a -> "SUSPENDED_MERCHANTS".equals(a.code()) && "HIGH".equals(a.severity())),
            "半数及以上商户停用判定不得因长整型乘法溢出降级为 MEDIUM"
        );

        // 3. Snapshot 紧凑构造器过滤 null 列表与 null 元素，零 NPE
        PlatformGovernanceSnapshot nullSafeSnap = new PlatformGovernanceSnapshot(
            7,
            null,
            "HEALTHY",
            0L,
            0L,
            0L,
            0L,
            0L,
            0L,
            0L,
            0L,
            0L,
            0L,
            Arrays.asList((PlatformGovernanceSnapshot.RiskAlert) null),
            Arrays.asList((String) null, "保持巡检")
        );
        assertTrue(nullSafeSnap.riskAlerts().isEmpty());
        assertEquals(List.of("保持巡检"), nullSafeSnap.actionHints());
    }

    @Test
    void neverLeaksPiiSecretsOrStackTracesInAlertsHintsOrControllerErrors() throws Exception {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);

        when(knowledge.bases()).thenReturn(List.of(new KnowledgeBaseVO("kb-sec", "sk-live-secret-99999", null, "PLATFORM_INTERNAL")));
        when(knowledge.documents("kb-sec", 1, 100)).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "doc-sec-1",
                    "root-sec-1",
                    "kb-sec",
                    "13800138000 ops@campus-secret.edu",
                    null,
                    "PLATFORM_INTERNAL",
                    1,
                    "DRAFT",
                    "FAILED",
                    "password=SuperSecretPassword123",
                    "java.sql.SQLException: Access denied for user root@10.0.0.1",
                    FIXED_NOW
                )
            )
        );

        PlatformGovernanceCaseImpl useCase = new PlatformGovernanceCaseImpl(access, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);
        PlatformGovernanceSnapshot snap = useCase.overview("admin-1", 7);

        List<String> sensitiveTokens = List.of("sk-live", "13800138000", "campus-secret.edu", "SuperSecretPassword", "SQLException", "10.0.0.1");
        StringBuilder exposedText = new StringBuilder();
        for (PlatformGovernanceSnapshot.RiskAlert alert : snap.riskAlerts()) {
            exposedText.append(alert.code()).append('|').append(alert.title()).append('|').append(alert.detail()).append('|').append(alert.targetRoute());
        }
        for (String hint : snap.actionHints()) {
            exposedText.append('|').append(hint);
        }
        for (String secret : sensitiveTokens) {
            assertFalse(exposedText.toString().contains(secret), "治理告警与建议绝不能泄露敏感内容: " + secret);
        }

        // Controller 捕获未预期系统异常时不得泄露堆栈、连接串或密码
        IPlatformGovernanceCase brokenCase = mock(IPlatformGovernanceCase.class);
        when(brokenCase.overview("admin-1", 7)).thenThrow(new RuntimeException("jdbc:mysql://root:TopSecretDbPwd@10.0.0.2/prod\n\tat cn.bugstack.Internal"));
        PlatformGovernanceController controller = new PlatformGovernanceController();
        ReflectionTestUtils.setField(controller, "platformGovernanceCase", brokenCase);
        ObjectMapper mapper = new ObjectMapper();
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();

        MvcResult errRes = mockMvc
            .perform(
                get("/api/v1/admin/governance/overview")
                    .param("days", "7")
                    .principal(() -> "admin-1")
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.UN_ERROR.getCode()))
            .andExpect(jsonPath("$.data").isEmpty())
            .andReturn();
        String body = errRes.getResponse().getContentAsString();
        assertFalse(body.contains("TopSecretDbPwd"));
        assertFalse(body.contains("jdbc:mysql"));
        assertFalse(body.contains("cn.bugstack.Internal"));
    }

    @Test
    void controllerWiredWithRealCaseEnforcesEndToEndAdminRbacPrecedence() throws Exception {
        IAccessRepository accessRepo = mock(IAccessRepository.class);
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAccessService realAccess = new AccessServiceImpl(accessRepo, roleRepo, accounts, FIXED_CLOCK);

        IMerchantService merchants = mock(IMerchantService.class);
        IMerchantApplicationService applications = mock(IMerchantApplicationService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        IKnowledgeService knowledge = mock(IKnowledgeService.class);
        stubAllZeros(merchants, applications, catalog, afterSales, knowledge);

        when(accessRepo.isAdmin("admin-1")).thenReturn(true);
        when(accessRepo.isAdmin("admin-disabled")).thenReturn(true);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("admin-disabled");
        when(accessRepo.isAdmin("consumer-1")).thenReturn(false);

        PlatformGovernanceCaseImpl realCase = new PlatformGovernanceCaseImpl(realAccess, merchants, applications, catalog, afterSales, knowledge, FIXED_CLOCK);
        PlatformGovernanceController controller = new PlatformGovernanceController();
        ReflectionTestUtils.setField(controller, "platformGovernanceCase", realCase);

        ObjectMapper mapper = new ObjectMapper();
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();

        // 未登录 + 非法 days=999 -> A0004，不触达业务数据
        mockMvc
            .perform(get("/api/v1/admin/governance/overview").param("days", "999"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 空白 Principal + 非法 days=-5 -> A0004，不触达业务数据
        mockMvc
            .perform(
                get("/api/v1/admin/governance/overview")
                    .param("days", "-5")
                    .principal(() -> "   ")
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 停用账号 + 非法 days=0 -> A0003，不触达业务数据
        mockMvc
            .perform(
                get("/api/v1/admin/governance/overview")
                    .param("days", "0")
                    .principal(() -> "admin-disabled")
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 非管理员 + 非法 days=31 -> A0006，不触达业务数据
        mockMvc
            .perform(
                get("/api/v1/admin/governance/overview")
                    .param("days", "31")
                    .principal(() -> "consumer-1")
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        verifyNoInteractions(merchants, applications, catalog, afterSales, knowledge);

        // 合法管理员 + 空串 days= -> 默认 7 天，返回 0000
        mockMvc
            .perform(
                get("/api/v1/admin/governance/overview")
                    .param("days", "")
                    .principal(() -> "admin-1")
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.windowDays").value(7))
            .andExpect(jsonPath("$.data.generatedAt").value("2026-11-15T10:00:00Z"))
            .andExpect(jsonPath("$.data.healthLevel").value("HEALTHY"));
    }
}
