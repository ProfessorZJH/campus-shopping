package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.api.dto.DocumentUploadRequestDTO;
import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryCaseImpl;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryRankingPolicy;
import cn.bugstack.ai.cases.catalog.impl.ProductVectorMutationSupport;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.ProductSnapshot;
import cn.bugstack.ai.cases.shoppingai.impl.KnowledgeCaseImpl;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IKnowledgeRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.aggregate.KnowledgePublicationAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.impl.KnowledgeServiceImpl;
import cn.bugstack.ai.trigger.http.KnowledgeController;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.PreDestroy;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.stream.IntStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Wave 5C + Wave 2 综合安全与韧性回归测试：
 * 1. Knowledge ACL 严密隔离、鉴权先于载荷校验、控制字符清洗、版本链不变量与 index_attempt 栅栏；
 * 2. VectorSyncCompensator + ProductVectorMutationSupport 失败绝不推进成功时间、重入互斥、批次封顶、日志零泄露与优雅停机；
 * 3. DiscoveryRankingPolicy 数值安全/防溢出/稳定破平与 DiscoveryCaseImpl 停业商户/下架商品拦截及降级。
 */
class KnowledgeVectorSyncAndDiscoveryHardeningTest {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");

    private InMemoryKnowledgeRepo knowledgeRepo;
    private KnowledgeServiceImpl knowledgeService;
    private IAiEnginePort engine;
    private IAccessService access;
    private IUserAccountService accounts;
    private IMerchantService merchants;
    private KnowledgeCaseImpl knowledgeCase;
    private KnowledgeController knowledgeController;

    @BeforeEach
    void setUp() {
        knowledgeRepo = new InMemoryKnowledgeRepo(Instant.parse("2026-12-06T12:00:00Z"));
        knowledgeService = new KnowledgeServiceImpl(knowledgeRepo);
        engine = mock(IAiEnginePort.class);
        access = mock(IAccessService.class);
        accounts = mock(IUserAccountService.class);
        merchants = mock(IMerchantService.class);
        knowledgeCase = new KnowledgeCaseImpl(knowledgeService, engine, access, accounts, merchants, new KnowledgeEgressPolicy("", ""));
        knowledgeController = new KnowledgeController();
        ReflectionTestUtils.setField(knowledgeController, "knowledge", knowledgeCase);

        when(merchants.find("merchant-a")).thenReturn(activeMerchant("merchant-a"));
        when(merchants.find("merchant-b")).thenReturn(activeMerchant("merchant-b"));
        when(access.isAdmin("admin-1")).thenReturn(true);
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("owner-a");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("owner-b");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("buyer-1");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission(eq("owner-b"), eq("merchant-a"), anyString());
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission(eq("owner-b"), eq("missing-merchant"), anyString());
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission(eq("buyer-1"), anyString(), anyString());
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission(eq("clerk-read"), eq("merchant-a"), eq("knowledge.manage"));
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-user");
    }

    @Test
    void platformInternalScopeStrictlyRequiresAdminAcrossAllOperationsAndReadableScope() {
        KnowledgeBaseVO platformBase = knowledgeCase.createBase("admin-1", null, "平台风控规则", "PLATFORM_INTERNAL");
        KnowledgeDocumentVO platformDoc = knowledgeService.createDocument(null, platformBase.id(), "风控手册 v1", "仅平台管理员可见");
        knowledgeCase.index("admin-1", platformDoc.id());
        knowledgeCase.publish("admin-1", platformDoc.id());

        // 非管理员即使携带自己的商户 ID，也严禁创建 PLATFORM_INTERNAL 知识库（先鉴权后校验）
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-a", "merchant-a", "企图越权\0", "PLATFORM_INTERNAL")).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-a", null, "", "INVALID")).getCode()
        );

        // 非管理员读写、上传、重建索引、发布、撤回平台内部库全部 AUTH_FORBIDDEN
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.documents("owner-a", platformBase.id(), -1, 9999)).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.countDocuments("owner-a", platformBase.id())).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.document("owner-a", platformDoc.id())).getCode()
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", platformDoc.id())).getCode());
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.publish("owner-a", platformDoc.id())).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.withdraw("owner-a", platformDoc.id())).getCode()
        );

        // HTTP 层提交畸形 Base64 上传至 PLATFORM_INTERNAL，也必须先返回 AUTH_FORBIDDEN 而非 UPLOAD_INVALID
        DocumentUploadRequestDTO badBase64Req = DocumentUploadRequestDTO.builder()
            .title("非法\r\n标题")
            .filename("../evil.sh")
            .contentType("text/html")
            .base64("!!!NOT-VALID-BASE64!!!")
            .build();
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(platformBase.id(), badBase64Req, principal("owner-a"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.document(platformDoc.id(), principal("owner-a"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.index(platformDoc.id(), principal("owner-a"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.publish(platformDoc.id(), principal("owner-a"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.withdraw(platformDoc.id(), principal("owner-a"))).getCode()
        );

        // 非管理员在 managedBases 与 readableScope 中完全不可见 PLATFORM_INTERNAL；管理员可见
        when(access.memberships("owner-a")).thenReturn(List.of(new MembershipVO("merchant-a", "owner-a", "OWNER", "ACTIVE")));
        when(access.workspacePermissions(eq("owner-a"), anyList())).thenReturn(Map.of("merchant-a", Set.of("knowledge.read")));
        assertTrue(
            knowledgeCase
                .managedBases("owner-a")
                .stream()
                .noneMatch(b -> b.id().equals(platformBase.id()))
        );
        assertTrue(
            knowledgeCase
                .readableScope("owner-a")
                .stream()
                .noneMatch(s -> s.id().equals(platformDoc.id()))
        );
        assertTrue(
            knowledgeCase
                .managedBases("admin-1")
                .stream()
                .anyMatch(b -> b.id().equals(platformBase.id()))
        );
        assertTrue(
            knowledgeCase
                .readableScope("admin-1")
                .stream()
                .anyMatch(s -> s.id().equals(platformDoc.id()))
        );
    }

    @Test
    void crossMerchantMerchantInternalFailsClosedBeforePayloadValidationOrExistenceLeakage() {
        KnowledgeBaseVO internalBase = knowledgeCase.createBase("owner-a", "merchant-a", "商户A内部SOP", "MERCHANT_INTERNAL");
        KnowledgeDocumentVO pendingDoc = knowledgeService.createDocument(null, internalBase.id(), "待索引草案", "敏感内部流程");

        // 1) 跨商户创建不存在商户的知识库：权限检查先于 merchants.find 与载荷校验，禁止探测商户存在性
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-b", "missing-merchant", "坏\0名", "BAD_VIS")).getCode()
        );
        verify(merchants, never()).find("missing-merchant");

        // 2) 跨商户携带畸形 Base64、空请求体、坏分页或未就绪文档发布，一律先拒绝 AUTH_FORBIDDEN
        DocumentUploadRequestDTO malformedReq = DocumentUploadRequestDTO.builder()
            .title("标题\0注入")
            .filename("../bad.exe")
            .contentType("application/octet-stream")
            .base64("not@base64!")
            .build();
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(internalBase.id(), malformedReq, principal("owner-b"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(internalBase.id(), null, principal("owner-b"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.documents(internalBase.id(), -5, 999, principal("owner-b"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.documentsPage(internalBase.id(), -5, 999, principal("owner-b"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.publish(pendingDoc.id(), principal("owner-b"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.withdraw(pendingDoc.id(), principal("owner-b"))).getCode()
        );

        // 3) 仅具备 knowledge.read 的店员即使携带坏载荷也不能绕过写权限先得到 UPLOAD_INVALID
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(internalBase.id(), malformedReq, principal("clerk-read"))).getCode()
        );

        // 4) 已停用账号即使携带畸形载荷或空引用也先返回 AUTH_ACCOUNT_DISABLED
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(internalBase.id(), malformedReq, principal("disabled-user"))).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.citationDocuments("disabled-user", null)).getCode()
        );

        // 5) 授权者提交畸形 Base64 在通过 ACL 后正确返回 UPLOAD_INVALID
        DocumentUploadRequestDTO authBadBase64 = DocumentUploadRequestDTO.builder()
            .title("合法标题")
            .filename("guide.txt")
            .contentType("text/plain")
            .base64("!!!invalid-base64!!!")
            .build();
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () -> knowledgeController.upload(internalBase.id(), authBadBase64, principal("owner-a"))).getCode()
        );

        // 6) 跨商户与无成员买家调用 readableScope / citationDocuments 严禁透出 MERCHANT_INTERNAL
        knowledgeCase.index("owner-a", pendingDoc.id());
        knowledgeCase.publish("owner-a", pendingDoc.id());
        when(access.memberships("buyer-1")).thenReturn(List.of());
        assertTrue(knowledgeCase.readableScope("buyer-1").isEmpty());
        assertEquals(
            ResponseCode.KNOWLEDGE_NOT_READY.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.citationDocuments("buyer-1", List.of(pendingDoc.id()))).getCode()
        );
        verify(engine, never()).extract(any(), any(), any());
    }

    @Test
    void staleIndexAttemptNeverOverwritesReadyOrNewerAttemptAndRemoteCallsNeverHoldTransaction() throws Exception {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "版本与租约库", "PUBLIC");
        KnowledgeDocumentVO doc = knowledgeService.createDocument(null, base.id(), "配送手册", "当日达服务说明");

        // 1) 第一次慢索引持有 attempt1，租约过期后被 attempt2 接管并完成 READY；迟到的 attempt1 无论成功或失败回写都必须被拒绝
        AtomicBoolean firstSlowCall = new AtomicBoolean(true);
        AtomicReference<KnowledgeDocumentVO> newerWinner = new AtomicReference<>();
        doAnswer(invocation -> {
            if (firstSlowCall.compareAndSet(true, false)) {
                knowledgeRepo.advanceSeconds(601);
                newerWinner.set(knowledgeCase.index("owner-a", doc.id()));
            }
            return null;
        })
            .when(engine)
            .index(eq(doc.id()), anyString(), anyString(), eq(1), eq(true));

        AppException staleSuccess = assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", doc.id()));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), staleSuccess.getCode());
        assertNotNull(newerWinner.get());
        assertEquals("READY", newerWinner.get().indexStatus());
        assertEquals("READY", knowledgeService.document(doc.id()).indexStatus());

        // 2) 直接用旧 token 调用 completeIndex（模拟异步回调迟到），既不能覆盖 READY，也不能覆盖新的 PENDING 租约
        KnowledgeIndexAttemptVO staleToken = new KnowledgeIndexAttemptVO(doc.id(), "stale-attempt-token");
        assertFalse(knowledgeService.completeIndex(staleToken, true, ""));
        assertFalse(knowledgeService.completeIndex(staleToken, false, "late error"));
        assertEquals("READY", knowledgeService.document(doc.id()).indexStatus());

        KnowledgeIndexAttemptVO activeAttempt = knowledgeService.beginIndex(doc.id());
        assertEquals("PENDING", knowledgeService.document(doc.id()).indexStatus());
        assertFalse(knowledgeService.completeIndex(staleToken, true, ""));
        assertEquals("PENDING", knowledgeService.document(doc.id()).indexStatus());
        assertTrue(knowledgeService.completeIndex(activeAttempt, true, ""));
        assertEquals("READY", knowledgeService.document(doc.id()).indexStatus());

        // 3) 证明远程 AI 入口方法严禁持有数据库事务
        Method uploadMethod = KnowledgeCaseImpl.class.getMethod(
            "upload",
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            String.class,
            byte[].class
        );
        Method indexMethod = KnowledgeCaseImpl.class.getMethod("index", String.class, String.class);
        assertEquals(Propagation.NEVER, uploadMethod.getAnnotation(Transactional.class).propagation());
        assertEquals(Propagation.NEVER, indexMethod.getAnnotation(Transactional.class).propagation());
    }

    @Test
    void knowledgeInputHygieneRejectsControlCharsOversizedBoundsAndPreservesVersionChain() {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "卫生校验库", "PUBLIC");

        // 控制字符与超长边界必须被拒绝
        for (String bad : List.of("bad\0text", "line1\nline2", "head\rtail", "\r\nleading", "trailing\n", "tab\tchar")) {
            assertEquals(
                ResponseCode.ILLEGAL_PARAMETER.getCode(),
                assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-a", "merchant-a", bad, "PUBLIC")).getCode()
            );
            assertEquals(
                ResponseCode.ILLEGAL_PARAMETER.getCode(),
                assertThrows(AppException.class, () ->
                    knowledgeCase.upload("owner-a", base.id(), null, bad, "ok.txt", "text/plain", "有效正文".getBytes(StandardCharsets.UTF_8))
                ).getCode()
            );
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> knowledgeCase.document("owner-a", bad)).getCode());
            assertEquals(
                ResponseCode.ILLEGAL_PARAMETER.getCode(),
                assertThrows(AppException.class, () -> knowledgeCase.citationDocuments("owner-a", List.of(bad))).getCode()
            );
        }
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.document("owner-a", "x".repeat(37))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-a", "merchant-a", "n".repeat(101), "PUBLIC")).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () ->
                knowledgeCase.upload("owner-a", base.id(), "r".repeat(37), "正常标题", "ok.txt", "text/plain", "正文".getBytes(StandardCharsets.UTF_8))
            ).getCode()
        );

        // 保留魔数校验：伪造 PDF 在调用 Python 前直接被 UPLOAD_INVALID 拦截
        byte[] fakePdf = "PK\003\004fake-zip-as-pdf".getBytes(StandardCharsets.UTF_8);
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () ->
                knowledgeCase.upload("owner-a", base.id(), null, "伪造PDF", "fake.pdf", "application/pdf", fakePdf)
            ).getCode()
        );
        verifyNoInteractions(engine);

        // 版本链 rootId 保持不变且版本号严格单调递增 (1 -> 2 -> 3)
        byte[] v1Bytes = "第一版正文".getBytes(StandardCharsets.UTF_8);
        byte[] v2Bytes = "第二版正文".getBytes(StandardCharsets.UTF_8);
        byte[] v3Bytes = "第三版正文".getBytes(StandardCharsets.UTF_8);
        when(engine.extract("v1.txt", "text/plain", v1Bytes)).thenReturn("第一版正文");
        when(engine.extract("v2.txt", "text/plain", v2Bytes)).thenReturn("第二版正文");
        when(engine.extract("v3.txt", "text/plain", v3Bytes)).thenReturn("第三版正文");

        KnowledgeDocumentVO v1 = knowledgeCase.upload("owner-a", base.id(), null, "手册 v1", "v1.txt", "text/plain", v1Bytes);
        KnowledgeDocumentVO v2 = knowledgeCase.upload("owner-a", base.id(), v1.rootId(), "手册 v2", "v2.txt", "text/plain", v2Bytes);
        KnowledgeDocumentVO v3 = knowledgeCase.upload("owner-a", base.id(), v1.rootId(), "手册 v3", "v3.txt", "text/plain", v3Bytes);
        assertEquals(1, v1.version());
        assertEquals(2, v2.version());
        assertEquals(3, v3.version());
        assertEquals(v1.rootId(), v2.rootId());
        assertEquals(v1.rootId(), v3.rootId());

        // 若仓储异常破坏版本链（非单调版本或篡改 rootId），领域服务必须抛出 STATE_CONFLICT
        IKnowledgeRepository brokenRepo = mock(IKnowledgeRepository.class);
        when(brokenRepo.base("b-1")).thenReturn(new KnowledgeBaseVO("b-1", "库", "merchant-a", "PUBLIC"));
        when(brokenRepo.createDocument(anyString(), eq("root-1"), eq("b-1"), eq("标题"), eq("正文"))).thenReturn(
            new KnowledgeDocumentVO("d-bad", "root-1", "b-1", "标题", "merchant-a", "PUBLIC", 1, "DRAFT", "PENDING", "正文", "", Instant.now())
        );
        KnowledgeServiceImpl strictService = new KnowledgeServiceImpl(brokenRepo);
        assertEquals(
            ResponseCode.STATE_CONFLICT.getCode(),
            assertThrows(AppException.class, () -> strictService.createDocument("root-1", "b-1", "标题", "正文")).getCode()
        );
    }

    @Test
    void productVectorSyncFailureAndPartialFailureNeverAdvanceLastSuccessAndNeverLeakSecrets() {
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var resources = mockResources();
        var comp = new VectorSyncCompensator(repo, ai);
        ReflectionTestUtils.setField(comp, "resources", resources);
        comp.setJitterEnabled(false);

        byte[] vec = unitVec4d();
        ProductVectorStateVO initRow = vectorRow("p-init", true, 1L);
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(initRow))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-init", 1L, initRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            repo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        // 先建立一次基线成功时间 T1
        comp.onProductCatalogChanged(new ProductCatalogChangedEvent("p-init", "PRODUCT_PUBLISHED"));
        assertTrue(comp.runCoordinated());
        Instant baselineSuccess = comp.lastSuccess();
        assertNotNull(baselineSuccess);
        assertNull(comp.lastFailure());

        var logger = (Logger) LoggerFactory.getLogger(VectorSyncCompensator.class);
        var capture = new ListAppender<ILoggingEvent>();
        capture.start();
        logger.addAppender(capture);
        try {
            // 1) 部分失败：p-live 嵌入落库成功，但 p-stale 驱逐抛携带密钥与下游正文的异常 -> 严禁更新 lastSuccess
            ProductVectorStateVO liveRow = vectorRow("p-live", true, 1L);
            ProductVectorStateVO staleRow = vectorRow("p-stale", false, 2L);
            when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
                .thenReturn(List.of(liveRow, staleRow))
                .thenReturn(List.of());
            when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
                new VectorSyncModels.EmbedBatchResult(
                    "emb@4d",
                    4,
                    List.of(new VectorSyncModels.EmbeddedVector("p-live", 1L, liveRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
                )
            );
            doThrow(new IllegalStateException("POST https://user:secret_pass@qdrant.internal/delete token=sk-secret-xyz"))
                .when(ai)
                .invalidateProductVectors(anyList());

            assertFalse(comp.runCoordinated());
            assertEquals(baselineSuccess, comp.lastSuccess());
            assertNotNull(comp.lastFailure());
            assertEquals(1L, comp.failures());
            assertEquals(2L, comp.syncedProducts());
            assertEquals(0L, comp.deletedProducts());

            // 2) 多批次补偿：第 1 批成功、第 2 批嵌入抛携带 Bearer 凭据异常 -> 严禁更新 lastSuccess
            List<ProductVectorStateVO> batch1 = IntStream.range(0, 32)
                .mapToObj(i -> vectorRow(String.format("p%04d", i), true, 1L))
                .toList();
            List<ProductVectorStateVO> batch2 = List.of(vectorRow("p0040", true, 1L));
            when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
                .thenReturn(batch1)
                .thenReturn(batch2);
            when(ai.embedVectors(eq("passage"), argThat(items -> items != null && items.size() == 32))).thenAnswer(inv -> {
                List<VectorSyncModels.EmbedItem> items = inv.getArgument(1);
                return new VectorSyncModels.EmbedBatchResult(
                    "emb@4d",
                    4,
                    items
                        .stream()
                        .map(it ->
                            new VectorSyncModels.EmbeddedVector(it.id(), it.sourceVersion(), it.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d)
                        )
                        .toList()
                );
            });
            when(ai.embedVectors(eq("passage"), argThat(items -> items != null && items.size() == 1))).thenThrow(
                new IllegalStateException("Bearer TOP_SECRET_KEY page2 body")
            );

            assertFalse(comp.runCoordinated());
            assertEquals(baselineSuccess, comp.lastSuccess());
            assertNotNull(comp.lastFailure());
            assertEquals(2L, comp.failures());

            // 3) 协调器本身抛异常也不得逃逸终止调度线程，且不得推进 lastSuccess
            doThrow(new IllegalStateException("redis://:REDIS_SECRET@internal:6379")).when(resources).coordinateVectorSync(any());
            assertDoesNotThrow(comp::runCoordinated);
            assertEquals(baselineSuccess, comp.lastSuccess());
            assertEquals(3L, comp.failures());

            for (ILoggingEvent event : capture.list) {
                assertNull(event.getThrowableProxy());
                String msg = event.getFormattedMessage();
                assertFalse(msg.contains("secret_pass"));
                assertFalse(msg.contains("sk-secret-xyz"));
                assertFalse(msg.contains("TOP_SECRET_KEY"));
                assertFalse(msg.contains("REDIS_SECRET"));
                assertFalse(msg.contains("qdrant.internal"));
            }
        } finally {
            logger.detachAppender(capture);
            capture.stop();
        }
    }

    @Test
    void productVectorSyncGuardsConcurrentOverlapCapsOversizedBatchesAndSupportsGracefulStop() throws Exception {
        // 1) 并发重入保护（compensateOnce 防重入）
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var comp = new VectorSyncCompensator(repo, ai);
        ReflectionTestUtils.setField(comp, "resources", mockResources());
        comp.setJitterEnabled(false);

        byte[] vec = unitVec4d();
        ProductVectorStateVO p1 = vectorRow("p-1", true, 1L);
        CountDownLatch inFlight = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicInteger claimCalls = new AtomicInteger();
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt())).thenAnswer(inv -> {
            if (claimCalls.incrementAndGet() == 1) {
                inFlight.countDown();
                assertTrue(release.await(5, TimeUnit.SECONDS));
                return List.of(p1);
            }
            return List.of();
        });
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-1", 1L, p1.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            repo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        var pool = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> firstRun = pool.submit(comp::compensateOnce);
            assertTrue(inFlight.await(5, TimeUnit.SECONDS));
            // 并发重叠触发必须立刻跳过而不是重叠领取
            assertFalse(comp.compensateOnce());
            assertEquals(1L, comp.overlapSkips());
            release.countDown();
            assertTrue(firstRun.get(5, TimeUnit.SECONDS));
            assertEquals(1L, comp.syncedProducts());
        } finally {
            pool.shutdownNow();
        }

        // 2) batchSize 封顶 <= 64、过滤控制字符 ID，且 ProductVectorMutationSupport 对 UNPUBLISHED 商品原子标记 is_active=false + PENDING_DELETE
        var capRepo = mock(IVectorSyncRepository.class);
        var capAi = mock(IAiEnginePort.class);
        var capComp = new VectorSyncCompensator(capRepo, capAi);
        capComp.setJitterEnabled(false);
        capComp.setBatchSize(999);

        ProductVectorStateVO validRow = vectorRow("p0040", true, 1L);
        ProductVectorStateVO badCtrlRow = vectorRow("bad\r\nid", true, 1L);
        ProductVectorStateVO unpubRow = vectorRow("p-unpub", false, 2L);
        AtomicInteger capClaimCalls = new AtomicInteger();
        when(capRepo.claimDueProductVectors(anyInt(), anyString(), anyInt())).thenAnswer(inv -> {
            int requested = inv.getArgument(0);
            assertTrue(requested <= 64, "单批领取上限严禁超过 64");
            if (capClaimCalls.incrementAndGet() == 1) {
                return List.of(validRow, badCtrlRow, unpubRow);
            }
            return List.of();
        });
        when(capAi.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p0040", 1L, validRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            capRepo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);
        when(capRepo.completeProductDeleteCas(eq("p-unpub"), eq(2L), anyString(), eq(false))).thenReturn(true);

        assertTrue(capComp.compensateOnce());
        verify(capAi).embedVectors(eq("passage"), argThat(items -> items.size() == 1 && "p0040".equals(items.get(0).id())));
        verify(capAi).invalidateProductVectors(argThat(items -> items.size() == 1 && "p-unpub".equals(items.get(0).productId())));
        assertNotNull(capComp.lastSuccess());

        var unpubAgg = aggregate("p-unpub", "m-1", "PUBLISHED", 100L, "ACTIVE");
        var draftAgg = aggregate("p-unpub", "m-1", "UNPUBLISHED", 100L, "ACTIVE");
        when(capRepo.upsertProductMutation(eq("p-unpub"), eq("m-1"), eq("daily"), eq(false), anyString(), anyString(), anyString())).thenReturn(unpubRow);
        List<VectorSyncModels.ProductVectorInvalidationEvent> invalidations = new ArrayList<>();
        ProductVectorStateVO recorded = ProductVectorMutationSupport.recordProductMutation(
            capRepo,
            ev -> {
                if (ev instanceof VectorSyncModels.ProductVectorInvalidationEvent inv) {
                    invalidations.add(inv);
                }
            },
            draftAgg,
            true
        );
        assertFalse(recorded.active());
        assertEquals(ProductVectorStateVO.STATUS_PENDING_DELETE, recorded.syncStatus());
        assertNotNull(unpubAgg);
        assertEquals(1, invalidations.size());

        // 3) 优雅停机 (@PreDestroy) 与线程中断处理：不留悬挂唤醒且中断不推进 lastSuccess
        Method stopMethod = VectorSyncCompensator.class.getMethod("stop");
        assertNotNull(stopMethod.getAnnotation(PreDestroy.class));

        var stopRepo = mock(IVectorSyncRepository.class);
        var stopAi = mock(IAiEnginePort.class);
        var stopComp = new VectorSyncCompensator(stopRepo, stopAi);
        ReflectionTestUtils.setField(stopComp, "resources", mockResources());
        stopComp.onProductCatalogChanged(new ProductCatalogChangedEvent("p-pending", "PRODUCT_UPDATED"));
        stopComp.onProductCatalogChanged(new ProductCatalogChangedEvent("bad\0id", "PRODUCT_UPDATED"));
        assertTrue(stopComp.hasPendingWakeup());
        assertEquals(1L, stopComp.afterCommitTriggers());
        stopComp.stop();
        assertTrue(stopComp.isStopping());
        assertFalse(stopComp.hasPendingWakeup());
        stopComp.onProductCatalogChanged(new ProductCatalogChangedEvent("p-after-stop", "PRODUCT_UPDATED"));
        assertFalse(stopComp.runCoordinated());
        assertFalse(stopComp.compensateOnce());
        assertEquals(1L, stopComp.afterCommitTriggers());
        verifyNoInteractions(stopRepo, stopAi);

        var interruptRepo = mock(IVectorSyncRepository.class);
        var interruptAi = mock(IAiEnginePort.class);
        var interruptComp = new VectorSyncCompensator(interruptRepo, interruptAi);
        ReflectionTestUtils.setField(interruptComp, "resources", mockResources());
        Thread.currentThread().interrupt();
        try {
            assertFalse(interruptComp.runCoordinated());
            assertNull(interruptComp.lastSuccess());
            verifyNoInteractions(interruptRepo, interruptAi);
        } finally {
            assertTrue(Thread.interrupted());
        }
    }

    @Test
    void discoveryRankingPolicyGuardsNanInfinityOverflowNullsControlCharsAndDeterministicTieBreaking() {
        // 1) NaN / +/-Infinity / 负分 / 加法溢出 / 极端下标与秩
        assertEquals(0.0d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(Double.NaN));
        assertEquals(0.0d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(Double.POSITIVE_INFINITY));
        assertEquals(0.0d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(Double.NEGATIVE_INFINITY));
        assertEquals(0.0d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(-0.0d));
        assertEquals(0.0d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(-123.45d));
        assertEquals(1.5d, DiscoveryRankingPolicy.sanitizeFiniteNonNegative(1.5d));

        assertEquals(Double.MAX_VALUE, DiscoveryRankingPolicy.safeAddScores(Double.MAX_VALUE, Double.MAX_VALUE));
        assertEquals(2.0d, DiscoveryRankingPolicy.safeAddScores(Double.NaN, 2.0d));
        assertEquals(0.0d, DiscoveryRankingPolicy.safeRrfContribution(Double.NaN, 0));
        assertEquals(0.0d, DiscoveryRankingPolicy.safeRrfContribution(Double.POSITIVE_INFINITY, 0));
        assertEquals(0.0d, DiscoveryRankingPolicy.safeRrfContribution(-1.0d, 0));
        assertTrue(Double.isFinite(DiscoveryRankingPolicy.safeRrfContribution(1.0d, Integer.MAX_VALUE)));
        assertTrue(Double.isFinite(DiscoveryRankingPolicy.safeRrfContribution(1.0d, Integer.MIN_VALUE)));
        assertTrue(Double.isFinite(DiscoveryRankingPolicy.safePositionDecay(Integer.MAX_VALUE)));
        assertEquals(1.0d, DiscoveryRankingPolicy.safePositionDecay(Integer.MIN_VALUE));

        // 2) rankIdsByScores 拦截 NaN / Inf / 负分 / null / 控制字符键，且平局严格按 productId 确定性收敛
        Map<String, Double> orderA = new LinkedHashMap<>();
        orderA.put("p-nan", Double.NaN);
        orderA.put("p-inf", Double.POSITIVE_INFINITY);
        orderA.put("p-neginf", Double.NEGATIVE_INFINITY);
        orderA.put("p-neg", -5.0d);
        orderA.put("p-null", null);
        orderA.put("p-tie-z", 0.5d);
        orderA.put("p-tie-a", 0.5d);
        orderA.put("p-tie-m", 0.5d);
        orderA.put("p-winner", 0.9d);
        orderA.put("p-ctrl\r\n", 99.0d);
        orderA.put("p-nul\0", 99.0d);

        Map<String, Double> orderB = new LinkedHashMap<>();
        orderB.put("p-tie-m", 0.5d);
        orderB.put("p-tie-a", 0.5d);
        orderB.put("p-winner", 0.9d);
        orderB.put("p-tie-z", 0.5d);
        orderB.put("p-neg", -5.0d);
        orderB.put("p-nan", Double.NaN);
        orderB.put("p-inf", Double.POSITIVE_INFINITY);
        orderB.put("p-neginf", Double.NEGATIVE_INFINITY);
        orderB.put("p-null", null);

        List<String> rankedA = DiscoveryRankingPolicy.rankIdsByScores(orderA, null, Integer.MAX_VALUE);
        List<String> rankedB = DiscoveryRankingPolicy.rankIdsByScores(orderB, null, Integer.MAX_VALUE);
        assertEquals(rankedA, rankedB);
        assertEquals("p-winner", rankedA.get(0));
        assertEquals(List.of("p-tie-a", "p-tie-m", "p-tie-z"), rankedA.subList(1, 4));
        assertFalse(rankedA.contains("p-ctrl\r\n"));
        assertFalse(rankedA.contains("p-nul\0"));

        // 3) 边界与类目控制字符校验
        assertEquals(0, DiscoveryRankingPolicy.clampLimit(-10, 100));
        assertEquals(0, DiscoveryRankingPolicy.clampLimit(10, 0));
        assertEquals(100, DiscoveryRankingPolicy.clampLimit(Integer.MAX_VALUE, 100));
        assertEquals(1, DiscoveryRankingPolicy.clampWindowDays(Integer.MIN_VALUE));
        assertEquals(1, DiscoveryRankingPolicy.clampWindowDays(0));
        assertEquals(90, DiscoveryRankingPolicy.clampWindowDays(Integer.MAX_VALUE));
        assertEquals("drink", DiscoveryRankingPolicy.normalizeCategory("  DRINK "));
        assertEquals("", DiscoveryRankingPolicy.normalizeCategory("drink\r\n"));
        assertEquals("", DiscoveryRankingPolicy.normalizeCategory("food\0"));
        assertEquals("", DiscoveryRankingPolicy.normalizeCategory("c".repeat(65)));

        // 4) 不可售校验拦截负价/零价、负库存、非 ACTIVE SKU、UNPUBLISHED 与控制字符 ID
        ProductReadModel zeroPrice = rawReadModel("p-zero-price", "m-1", "免费异常", "PUBLISHED", 0L, "ACTIVE", 10L);
        ProductReadModel negativePrice = rawReadModel("p-neg-price", "m-1", "负价异常", "PUBLISHED", -100L, "ACTIVE", 10L);
        ProductReadModel negativeStock = rawReadModel("p-neg-stock", "m-1", "负库存异常", "PUBLISHED", 500L, "ACTIVE", -2L);
        ProductReadModel ctrlId = rawReadModel("p-ctrl\n", "m-1", "控制字符商品", "PUBLISHED", 500L, "ACTIVE", 10L);
        ProductReadModel inactiveSku = readModel("p-inactive-sku", "m-1", "停用规格", "PUBLISHED", 500L, "INACTIVE", 10L);
        ProductReadModel unpublished = readModel("p-unpub", "m-1", "已下架", "UNPUBLISHED", 500L, "ACTIVE", 10L);
        ProductReadModel valid = readModel("p-valid", "m-1", "早八拿铁咖啡", "PUBLISHED", 1200L, "ACTIVE", 5L);

        assertFalse(DiscoveryRankingPolicy.isSellable(null));
        assertFalse(DiscoveryRankingPolicy.isSellable(zeroPrice));
        assertFalse(DiscoveryRankingPolicy.isSellable(negativePrice));
        assertFalse(DiscoveryRankingPolicy.isSellable(negativeStock));
        assertFalse(DiscoveryRankingPolicy.isSellable(ctrlId));
        assertFalse(DiscoveryRankingPolicy.isSellable(inactiveSku));
        assertFalse(DiscoveryRankingPolicy.isSellable(unpublished));
        assertTrue(DiscoveryRankingPolicy.isSellable(valid));

        var morningPolicy = new DiscoveryRankingPolicy(Clock.fixed(ZonedDateTime.of(2026, 12, 6, 8, 30, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC));
        List<ProductReadModel> reranked = morningPolicy.rerankWithDaypart(
            List.of(zeroPrice, negativePrice, negativeStock, ctrlId, inactiveSku, unpublished, valid),
            Integer.MAX_VALUE
        );
        assertEquals(
            List.of("p-valid"),
            reranked
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
    }

    @Test
    void discoveryCaseExcludesNonActiveMerchantsUnpublishedProductsInactiveSkusAndDegradesGracefully() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var discoveryAccounts = mock(IUserAccountService.class);
        var discoveryAccess = mock(IAccessService.class);
        var redis = mock(ICampusRedisPort.class);
        var discoveryMerchants = mock(IMerchantService.class);
        var clock = Clock.fixed(ZonedDateTime.of(2026, 12, 6, 10, 45, 0, 0, SHANGHAI).toInstant(), ZoneOffset.UTC);

        var activeGood = readModel("p-active", "m-active", "合规公开商品", "PUBLISHED", 800L, "ACTIVE", 10L);
        var suspendedMerchantProd = readModel("p-suspended-m", "m-suspended", "停业商户商品", "PUBLISHED", 800L, "ACTIVE", 10L);
        var missingMerchantProd = readModel("p-missing-m", "m-missing", "缺失商户商品", "PUBLISHED", 800L, "ACTIVE", 10L);
        var unpublishedProd = readModel("p-unpub", "m-active", "未上架商品", "UNPUBLISHED", 800L, "ACTIVE", 10L);
        var inactiveSkuProd = readModel("p-inactive-sku", "m-active", "停用规格商品", "PUBLISHED", 800L, "INACTIVE", 10L);

        when(discoveryMerchants.findAll(anyList())).thenAnswer(inv -> {
            List<String> requested = inv.getArgument(0);
            List<MerchantVO> found = new ArrayList<>();
            if (requested.contains("m-active")) found.add(activeMerchant("m-active"));
            if (requested.contains("m-suspended")) found.add(suspendedMerchant("m-suspended"));
            return found;
        });

        // 即使底层投影错误混入停业商户、未上架与停用 SKU，DiscoveryCaseImpl 必须逐项拦截
        when(catalogRead.hotProductIds()).thenReturn(List.of("p-active", "p-suspended-m", "p-missing-m", "p-unpub", "p-inactive-sku"));
        when(catalogRead.homeRecommendationIds("u-1", List.of("p-active", "p-suspended-m"))).thenReturn(
            List.of("p-suspended-m", "p-unpub", "p-inactive-sku", "p-active")
        );
        when(catalogRead.favoriteProductIds("u-1", 100)).thenReturn(List.of("p-active", "p-suspended-m", "p-unpub", "p-inactive-sku"));
        when(redis.topHotKeywords(10)).thenReturn(List.of("拿铁", "bad\r\nkw", "拿铁"));
        when(redis.topSellingProductIds(8)).thenReturn(List.of("p-suspended-m", "p-active"));
        when(redis.recentFootprintProductIds("u-1", 8)).thenReturn(List.of("p-active", "p-suspended-m"));
        when(catalogQuery.publicByIds(anyList())).thenReturn(List.of(activeGood, suspendedMerchantProd, missingMerchantProd, unpublishedProd, inactiveSkuProd));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, discoveryAccounts, discoveryAccess, clock);
        ReflectionTestUtils.setField(useCase, "redisHub", redis);
        ReflectionTestUtils.setField(useCase, "merchants", discoveryMerchants);

        var homeSnap = useCase.home("u-1");
        assertEquals(List.of("拿铁"), homeSnap.hotKeywords());
        assertEquals(
            List.of("p-active"),
            homeSnap
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p-active"),
            homeSnap
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p-active"),
            homeSnap
                .recentProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // favorites 同样严禁透出停业商户 / UNPUBLISHED / 停用 SKU
        var favs = useCase.favorites("u-1");
        assertEquals(
            List.of("p-active"),
            favs
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // recommendations 拒绝停业商户目标商品，并过滤同店热销中的停业/下架/停用规格商品
        when(catalogQuery.detail("p-suspended-m")).thenReturn(suspendedMerchantProd);
        assertEquals(ResponseCode.PRODUCT_UNAVAILABLE.getCode(), assertThrows(AppException.class, () -> useCase.recommendations("p-suspended-m")).getCode());

        var siblingActive = readModel("p-active-2", "m-active", "同店活跃商品", "PUBLISHED", 900L, "ACTIVE", 8L);
        when(catalogQuery.detail("p-active")).thenReturn(activeGood);
        when(redis.coPurchasedProductIds("p-active", 12)).thenThrow(new IllegalStateException("redis://:secret@down:6379"));
        when(catalogQuery.publicProductsSorted("m-active", "", null, null, null, 1, 7, "SALES_DESC")).thenReturn(
            List.of(activeGood, suspendedMerchantProd, unpublishedProd, inactiveSkuProd, siblingActive)
        );
        var recSnap = useCase.recommendations("p-active");
        assertTrue(recSnap.boughtTogether().isEmpty());
        assertEquals(
            List.of("p-active-2"),
            recSnap
                .sameStoreHot()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        // Redis 与热榜查询异常时，首页主流程优雅降级而非 500 崩溃
        when(redis.topHotKeywords(10)).thenThrow(new IllegalStateException("redis timeout"));
        when(redis.topSellingProductIds(8)).thenThrow(new IllegalStateException("redis timeout"));
        when(redis.recentFootprintProductIds("u-1", 8)).thenThrow(new IllegalStateException("redis timeout"));
        when(redis.telemetry()).thenThrow(new IllegalStateException("redis telemetry failed"));
        useCase.invalidateDiscoveryProjections();
        when(catalogRead.hotProductIds()).thenThrow(new IllegalStateException("hot ranking temporarily unavailable"));
        when(catalogRead.homeRecommendationIds("u-1", List.of())).thenReturn(List.of("p-active"));

        var degraded = useCase.home("u-1");
        assertTrue(degraded.hotKeywords().isEmpty());
        assertTrue(degraded.hotProducts().isEmpty());
        assertTrue(degraded.recentProducts().isEmpty());
        assertEquals(
            List.of("p-active"),
            degraded
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );

        var telemetry = useCase.redisTelemetry("admin-1");
        assertEquals("unavailable", telemetry.namespace());
        assertFalse(telemetry.cacheConnected());

        // 控制字符输入被 ILLEGAL_PARAMETER 拦截
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> useCase.home("u-1\r\n")).getCode());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> useCase.recommendations("p-active\0")).getCode());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> useCase.addFavorite("u-1", "p-active\n")).getCode());
    }

    @Test
    void productVectorSyncResetsInProgressOnErrorBreaksStalledInvalidCursorAndPreservesInterruptsOnStop() {
        // 1) compensateOnce 即使抛出 Error，也必须在 finally 中释放运行互斥标记且绝不推进 lastSuccess
        var repo = mock(IVectorSyncRepository.class);
        var ai = mock(IAiEnginePort.class);
        var comp = new VectorSyncCompensator(repo, ai);
        ReflectionTestUtils.setField(comp, "resources", mockResources());
        comp.setJitterEnabled(false);

        byte[] vec = unitVec4d();
        ProductVectorStateVO errRow = vectorRow("p-err", true, 1L);
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(errRow))
            .thenReturn(List.of());
        doThrow(new AssertionError("fatal_embed_error")).when(ai).embedVectors(eq("passage"), anyList());
        assertThrows(AssertionError.class, comp::compensateOnce);
        assertFalse(comp.isRunning());
        assertNull(comp.lastSuccess());
        assertEquals(0L, comp.overlapSkips());

        // Error 后互斥锁已释放，后续补偿可正常执行并成功推进
        reset(ai, repo);
        ProductVectorStateVO recoverRow = vectorRow("p-recover", true, 1L);
        when(repo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(recoverRow))
            .thenReturn(List.of());
        when(ai.embedVectors(eq("passage"), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb@4d",
                4,
                List.of(new VectorSyncModels.EmbeddedVector("p-recover", 1L, recoverRow.contentHash(), vec, VectorSyncModels.encodeBase64(vec), 1.0d))
            )
        );
        when(
            repo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);
        assertTrue(comp.compensateOnce());
        assertNotNull(comp.lastSuccess());
        assertEquals(0L, comp.overlapSkips());

        // 2) 整页均为非法控制字符 ID 时，安全过滤且立即收敛，绝不传给远程 AI 引擎
        var stallRepo = mock(IVectorSyncRepository.class);
        var stallAi = mock(IAiEnginePort.class);
        var stallComp = new VectorSyncCompensator(stallRepo, stallAi);
        ReflectionTestUtils.setField(stallComp, "resources", mockResources());
        stallComp.setJitterEnabled(false);
        List<ProductVectorStateVO> invalidFullPage = IntStream.range(0, 32)
            .mapToObj(i -> vectorRow("bad\r\nid-" + i, true, 1L))
            .toList();
        when(stallRepo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(invalidFullPage)
            .thenReturn(List.of());
        assertTrue(stallComp.compensateOnce());
        verify(stallAi, never()).embedVectors(anyString(), anyList());
        verify(stallAi, never()).invalidateProductVectors(anyList());

        // 3) @PreDestroy stop() 绝不吞掉当前线程中断标志
        Thread.currentThread().interrupt();
        try {
            stallComp.stop();
            assertTrue(stallComp.isStopping());
            assertTrue(Thread.currentThread().isInterrupted());
        } finally {
            assertTrue(Thread.interrupted());
        }
    }

    @Test
    void discoveryRankingAndSpringWiringHandleNullTieBreakValuesNullSkuIdsMerchantDeduplicationAndContextStartup() {
        // 1) tieBreakOrder 含显式 null 值及 Integer.MIN_VALUE / Integer.MAX_VALUE 时仍保持确定性且不抛 NPE / 比较器异常
        Map<String, Double> scores = new LinkedHashMap<>();
        scores.put("p-null-order", 0.5d);
        scores.put("p-min-order", 0.5d);
        scores.put("p-max-order", 0.5d);
        scores.put("p-nan", Double.NaN);
        scores.put("p-posinf", Double.POSITIVE_INFINITY);
        scores.put("p-neginf", Double.NEGATIVE_INFINITY);
        scores.put("p-zero", -0.0d);
        scores.put("p-huge", Double.MAX_VALUE);

        Map<String, Integer> tieBreakOrder = new HashMap<>();
        tieBreakOrder.put("p-null-order", null);
        tieBreakOrder.put("p-min-order", Integer.MIN_VALUE);
        tieBreakOrder.put("p-max-order", Integer.MAX_VALUE);

        List<String> ranked = DiscoveryRankingPolicy.rankIdsByScores(scores, tieBreakOrder, 20);
        assertEquals("p-huge", ranked.get(0));
        assertEquals("p-min-order", ranked.get(1));
        assertEquals(List.of("p-max-order", "p-null-order"), ranked.subList(2, 4));

        // 2) 空白 sku.id() 被安全拒绝，零库存商品可公开展示但不可售，Long.MAX_VALUE 价格/库存安全通过
        var blankSkuIdSnapshot = new ProductSnapshot(
            "p-blank-sku",
            "m-1",
            "store-1",
            "空白SKU编号",
            "描述",
            "drink",
            "",
            "PUBLISHED",
            0,
            List.of(new ProductSkuEntity("   ", "默认", 500L, "ACTIVE", 0))
        );
        var blankSkuModel = new ProductReadModel(blankSkuIdSnapshot, "门店", Map.of("   ", 10L), List.of());
        assertFalse(DiscoveryRankingPolicy.isSellable(blankSkuModel));
        assertFalse(DiscoveryRankingPolicy.isPubliclyVisible(blankSkuModel));

        var soldOutModel = readModel("p-sold-out", "m-1", "已售罄公开商品", "PUBLISHED", 500L, "ACTIVE", 0L);
        assertFalse(DiscoveryRankingPolicy.isSellable(soldOutModel));
        assertTrue(DiscoveryRankingPolicy.isPubliclyVisible(soldOutModel));

        var maxLongModel = rawReadModel("p-max-long", "m-1", "极大值安全商品", "PUBLISHED", Long.MAX_VALUE, "ACTIVE", Long.MAX_VALUE);
        assertTrue(DiscoveryRankingPolicy.isSellable(maxLongModel));
        assertTrue(DiscoveryRankingPolicy.isPubliclyVisible(maxLongModel));

        // 3) 多件同商户商品在商户活跃态复验前必须去重 merchantId，且带空白的 ID 不会漏匹配
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var discoveryAccounts = mock(IUserAccountService.class);
        var discoveryAccess = mock(IAccessService.class);
        var discoveryMerchants = mock(IMerchantService.class);
        when(catalogRead.hotProductIds()).thenReturn(List.of("p-1", "p-2", "p-3"));
        when(catalogRead.homeRecommendationIds(isNull(), anyList())).thenReturn(List.of());
        when(catalogQuery.publicByIds(anyList())).thenReturn(
            List.of(
                readModel("p-1", "m-dup", "商品1", "PUBLISHED", 500L, "ACTIVE", 5L),
                readModel("p-2", "m-dup", "商品2", "PUBLISHED", 600L, "ACTIVE", 5L),
                readModel("p-3", "m-dup", "商品3", "PUBLISHED", 700L, "ACTIVE", 5L)
            )
        );
        when(discoveryMerchants.findAll(List.of("m-dup"))).thenReturn(List.of(activeMerchant("m-dup")));

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, discoveryAccounts, discoveryAccess);
        ReflectionTestUtils.setField(useCase, "merchants", discoveryMerchants);
        var homeSnap = useCase.home(null);
        assertEquals(3, homeSnap.hotProducts().size());
        verify(discoveryMerchants, times(1)).findAll(List.of("m-dup"));

        // 4) Spring 容器无论是否注册 Clock Bean，均能唯一无歧义地完成 DiscoveryCaseImpl 构造注入
        for (boolean registerClock : List.of(false, true)) {
            try (var ctx = new AnnotationConfigApplicationContext()) {
                ctx.registerBean(ICatalogReadService.class, () -> mock(ICatalogReadService.class));
                ctx.registerBean(ICatalogQueryCase.class, () -> mock(ICatalogQueryCase.class));
                ctx.registerBean(IUserAccountService.class, () -> mock(IUserAccountService.class));
                ctx.registerBean(IAccessService.class, () -> mock(IAccessService.class));
                ctx.registerBean(IMerchantService.class, () -> mock(IMerchantService.class));
                if (registerClock) {
                    ctx.registerBean(Clock.class, () -> Clock.fixed(Instant.parse("2026-12-06T01:00:00Z"), ZoneOffset.UTC));
                }
                ctx.register(DiscoveryCaseImpl.class);
                ctx.refresh();
                assertNotNull(ctx.getBean(DiscoveryCaseImpl.class));
            }
        }
    }

    private static Principal principal(String user) {
        return () -> user;
    }

    private static MerchantVO activeMerchant(String id) {
        return new MerchantVO(id, "app-" + id, "正常门店-" + id, "daily", "ACTIVE", "store-" + id, "一食堂店", "一食堂", "", "", "");
    }

    private static MerchantVO suspendedMerchant(String id) {
        return new MerchantVO(id, "app-" + id, "停业门店-" + id, "daily", "SUSPENDED", "store-" + id, "停业店", "二食堂", "", "", "");
    }

    private static ProductAggregate aggregate(String id, String merchantId, String status, long priceCent, String skuStatus) {
        return new ProductAggregate(
            id,
            merchantId,
            "store-" + merchantId,
            "商品-" + id,
            "商品描述",
            "daily",
            "",
            status,
            0,
            List.of(new ProductSkuEntity("sku-" + id, "标准装", priceCent, skuStatus, 0))
        );
    }

    private static ProductReadModel readModel(
        String id,
        String merchantId,
        String title,
        String status,
        long priceCent,
        String skuStatus,
        long availableStock
    ) {
        var agg = new ProductAggregate(
            id,
            merchantId,
            "store-" + merchantId,
            title,
            "校园热卖",
            "drink",
            "",
            status,
            0,
            List.of(new ProductSkuEntity("sku-" + id, "常规", priceCent, skuStatus, 0))
        );
        return ProductReadModel.from(
            agg,
            "门店-" + merchantId,
            Map.of("sku-" + id, new StockVO(merchantId, "store-" + merchantId, "sku-" + id, availableStock, 0L, 0L)),
            List.of()
        );
    }

    private static ProductReadModel rawReadModel(
        String id,
        String merchantId,
        String title,
        String status,
        long priceCent,
        String skuStatus,
        long availableStock
    ) {
        var snapshot = new ProductSnapshot(
            id,
            merchantId,
            "store-" + merchantId,
            title,
            "校园热卖",
            "drink",
            "",
            status,
            0,
            List.of(new ProductSkuEntity("sku-" + id, "常规", priceCent, skuStatus, 0))
        );
        return new ProductReadModel(snapshot, "门店-" + merchantId, Map.of("sku-" + id, availableStock), List.of());
    }

    private static byte[] unitVec4d() {
        ByteBuffer buf = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        buf.putFloat(1.0f).putFloat(0.0f).putFloat(0.0f).putFloat(0.0f);
        return buf.array();
    }

    private static ProductVectorStateVO vectorRow(String id, boolean active, long version) {
        String text = "商品 " + id;
        return new ProductVectorStateVO(
            id,
            "m-1",
            "daily",
            active,
            version,
            0L,
            0L,
            VectorSyncModels.sha256Hex(text),
            "",
            text,
            "{\"minPriceCent\":100,\"attributes\":{}}",
            "",
            0,
            null,
            0.0d,
            active ? ProductVectorStateVO.STATUS_PENDING : ProductVectorStateVO.STATUS_PENDING_DELETE,
            "lease-1",
            null,
            0,
            null,
            "",
            null
        );
    }

    private static IAiResourceRepository mockResources() {
        var resources = mock(IAiResourceRepository.class);
        when(resources.coordinateProductSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        when(resources.coordinateVectorSync(any())).thenAnswer(call -> {
            ((Runnable) call.getArgument(0)).run();
            return true;
        });
        return resources;
    }

    /** 最小内存知识仓储，精确复现 index_attempt 600s 租约栅栏、版本链和可见范围查询。 */
    private static final class InMemoryKnowledgeRepo implements IKnowledgeRepository {

        private Instant now;
        private final Map<String, KnowledgeBaseVO> bases = new LinkedHashMap<>();
        private final Map<String, RootRow> roots = new HashMap<>();
        private final Map<String, DocRow> docs = new LinkedHashMap<>();

        private InMemoryKnowledgeRepo(Instant start) {
            this.now = start;
        }

        void advanceSeconds(long seconds) {
            this.now = this.now.plusSeconds(seconds);
        }

        @Override
        public void createBase(KnowledgeBaseVO base, String actor) {
            bases.put(base.id(), base);
        }

        @Override
        public List<KnowledgeBaseVO> bases() {
            return List.copyOf(bases.values());
        }

        @Override
        public KnowledgeBaseVO base(String id) {
            return bases.get(id);
        }

        @Override
        public KnowledgeDocumentVO createDocument(String id, String root, String baseId, String title, String content) {
            KnowledgeBaseVO base = bases.get(baseId);
            if (base == null) throw new AppException(ResponseCode.NOT_FOUND);
            String resolvedRoot = root;
            if (resolvedRoot == null) {
                resolvedRoot = UUID.randomUUID().toString();
                roots.put(resolvedRoot, new RootRow(resolvedRoot, baseId));
            }
            RootRow rootRow = roots.get(resolvedRoot);
            if (rootRow == null || !rootRow.baseId.equals(baseId)) throw new AppException(ResponseCode.NOT_FOUND);
            rootRow.versionCounter++;
            DocRow row = new DocRow(id, resolvedRoot, baseId, base.merchantId(), base.visibility(), rootRow.versionCounter, title, content, now);
            docs.put(id, row);
            return row.toVO();
        }

        @Override
        public KnowledgeDocumentVO document(String id) {
            DocRow row = docs.get(id);
            return row == null ? null : row.toVO();
        }

        @Override
        public List<KnowledgeDocumentVO> documents(String base, int offset, int size) {
            return docs
                .values()
                .stream()
                .filter(d -> d.baseId.equals(base))
                .skip(offset)
                .limit(size)
                .map(DocRow::toVO)
                .toList();
        }

        @Override
        public long countDocuments(String base) {
            return docs
                .values()
                .stream()
                .filter(d -> d.baseId.equals(base))
                .count();
        }

        @Override
        public java.util.Map<String, Long> countDocumentsByIndexStatus() {
            java.util.Map<String, Long> counts = new java.util.HashMap<>();
            for (DocRow d : docs.values()) {
                counts.merge(d.indexStatus, 1L, Long::sum);
            }
            return java.util.Map.copyOf(counts);
        }

        @Override
        public List<KnowledgeScopeVO> visibleScope(List<String> baseIds) {
            if (baseIds.isEmpty()) return List.of();
            return docs
                .values()
                .stream()
                .filter(d -> baseIds.contains(d.baseId))
                .filter(d -> "PUBLISHED".equals(d.status) && "READY".equals(d.indexStatus))
                .filter(d -> {
                    RootRow root = roots.get(d.rootId);
                    return root != null && d.id.equals(root.activeDocumentId);
                })
                .map(d -> new KnowledgeScopeVO(d.id, d.title, d.visibility, d.baseId, d.merchantId))
                .toList();
        }

        @Override
        public List<KnowledgeDocumentVO> documentsByIds(List<String> ids) {
            return ids.stream().map(docs::get).filter(java.util.Objects::nonNull).map(DocRow::toVO).toList();
        }

        @Override
        public void reserveDocumentQuota(String base, long bytes, int maxDocuments, long maxBytes) {}

        @Override
        public void reserveIndexQuota(String id, int maxPerMinute, int maxConcurrent) {
            if (!docs.containsKey(id)) throw new AppException(ResponseCode.NOT_FOUND);
        }

        @Override
        public void beginIndex(String id, String attempt) {
            DocRow row = docs.get(id);
            if (row == null) throw new AppException(ResponseCode.NOT_FOUND);
            boolean canClaim = row.indexAttempt == null || row.indexExpiresAt == null || !row.indexExpiresAt.isAfter(now);
            if (!canClaim) throw new AppException(ResponseCode.STATE_CONFLICT);
            row.indexStatus = "PENDING";
            row.indexAttempt = attempt;
            row.indexVersion = row.version;
            row.indexExpiresAt = now.plusSeconds(600);
            row.error = "";
        }

        @Override
        public boolean completeIndex(KnowledgeIndexAttemptVO attempt, String status, String error) {
            DocRow row = docs.get(attempt.documentId());
            if (row == null) return false;
            boolean match =
                attempt.token().equals(row.indexAttempt) &&
                "PENDING".equals(row.indexStatus) &&
                Integer.valueOf(row.version).equals(row.indexVersion) &&
                row.indexExpiresAt != null &&
                row.indexExpiresAt.isAfter(now);
            if (!match) return false;
            row.indexStatus = status;
            row.error = error;
            row.indexAttempt = null;
            row.indexExpiresAt = null;
            row.indexVersion = null;
            return true;
        }

        @Override
        public KnowledgePublicationAggregate lockPublication(String id) {
            DocRow row = docs.get(id);
            if (row == null) throw new AppException(ResponseCode.NOT_FOUND);
            RootRow root = roots.get(row.rootId);
            return new KnowledgePublicationAggregate(row.toVO(), root.versionCounter, root.activeDocumentId);
        }

        @Override
        public void savePublication(KnowledgePublicationAggregate publication) {
            DocRow row = docs.get(publication.document().id());
            if (
                publication.previousActiveId() != null &&
                !publication.previousActiveId().equals(publication.activeId()) &&
                "PUBLISHED".equals(publication.status())
            ) {
                docs.get(publication.previousActiveId()).status = "WITHDRAWN";
            }
            row.status = publication.status();
            roots.get(row.rootId).activeDocumentId = publication.activeId();
        }

        private static final class RootRow {

            final String id;
            final String baseId;
            int versionCounter;
            String activeDocumentId;

            private RootRow(String id, String baseId) {
                this.id = id;
                this.baseId = baseId;
            }
        }

        private static final class DocRow {

            final String id;
            final String rootId;
            final String baseId;
            final String merchantId;
            final String visibility;
            final int version;
            final String title;
            final String content;
            final Instant createdAt;
            String status = "DRAFT";
            String indexStatus = "PENDING";
            String indexAttempt;
            Instant indexExpiresAt;
            Integer indexVersion;
            String error = "";

            private DocRow(
                String id,
                String rootId,
                String baseId,
                String merchantId,
                String visibility,
                int version,
                String title,
                String content,
                Instant createdAt
            ) {
                this.id = id;
                this.rootId = rootId;
                this.baseId = baseId;
                this.merchantId = merchantId;
                this.visibility = visibility;
                this.version = version;
                this.title = title;
                this.content = content;
                this.createdAt = createdAt;
            }

            KnowledgeDocumentVO toVO() {
                return new KnowledgeDocumentVO(id, rootId, baseId, title, merchantId, visibility, version, status, indexStatus, content, error, createdAt);
            }
        }
    }
}
