package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.DocumentUploadRequestDTO;
import cn.bugstack.ai.cases.shoppingai.impl.KnowledgeCaseImpl;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IKnowledgeRepository;
import cn.bugstack.ai.domain.shoppingai.model.aggregate.KnowledgePublicationAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.impl.KnowledgeServiceImpl;
import cn.bugstack.ai.trigger.http.KnowledgeController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 知识生命周期韧性、租约恢复、上传边界校验与权限隔离回归测试。 */
class KnowledgeLifecycleResilienceTest {

    private InMemoryKnowledgeRepository repository;
    private KnowledgeServiceImpl knowledgeService;
    private IAiEnginePort engine;
    private IAccessService access;
    private IUserAccountService accounts;
    private IMerchantService merchants;
    private KnowledgeEgressPolicy egress;
    private KnowledgeCaseImpl knowledgeCase;
    private KnowledgeController controller;

    @BeforeEach
    void setUp() {
        repository = new InMemoryKnowledgeRepository(Instant.parse("2026-12-06T12:00:00Z"));
        knowledgeService = new KnowledgeServiceImpl(repository);
        engine = mock(IAiEnginePort.class);
        access = mock(IAccessService.class);
        accounts = mock(IUserAccountService.class);
        merchants = mock(IMerchantService.class);
        egress = new KnowledgeEgressPolicy("", "");
        knowledgeCase = new KnowledgeCaseImpl(knowledgeService, engine, access, accounts, merchants, egress);
        controller = new KnowledgeController();
        ReflectionTestUtils.setField(controller, "knowledge", knowledgeCase);

        when(merchants.find("merchant-a")).thenReturn(
            new MerchantVO("merchant-a", "app-a", "文具店A", "stationery", "ACTIVE", "store-a", "门店A", "", "", "", "")
        );
        when(merchants.find("merchant-b")).thenReturn(
            new MerchantVO("merchant-b", "app-b", "文具店B", "stationery", "ACTIVE", "store-b", "门店B", "", "", "", "")
        );
    }

    @Test
    void expiredLeaseCanBeTakenOverWhileActiveLeaseBlocksConcurrentIndexing() {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "售后手册", "PUBLIC");
        KnowledgeDocumentVO doc = knowledgeService.createDocument(null, base.id(), "退货指南", "七天无理由退货规则");

        // 模拟前一次索引在半途崩溃：持有 PENDING 租约且尚未过期
        KnowledgeIndexAttemptVO crashedAttempt = knowledgeService.beginIndex(doc.id());
        assertEquals("PENDING", knowledgeService.document(doc.id()).indexStatus());

        // 租约仍有效（300秒 < 600秒）时，并发重复索引必须被 STATE_CONFLICT 拒绝且不触达 Python
        repository.advanceSeconds(300);
        AppException conflict = assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", doc.id()));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), conflict.getCode());
        verifyNoInteractions(engine);

        // 租约过期（601秒 > 600秒）后，重试应使用全新 index_attempt 接管并顺利完成 READY
        repository.advanceSeconds(301);
        KnowledgeDocumentVO recovered = knowledgeCase.index("owner-a", doc.id());
        assertEquals("READY", recovered.indexStatus());
        assertEquals("", recovered.error());
        verify(engine, times(1)).index(doc.id(), "退货指南", "七天无理由退货规则", 1, true);

        // 崩溃旧任务苏醒后回写必须被拒绝，不能覆盖 READY
        assertFalse(knowledgeService.completeIndex(crashedAttempt, false, "旧任务迟到失败"));
        assertEquals("READY", knowledgeService.document(doc.id()).indexStatus());
    }

    @Test
    void staleAttemptCompletionIsRejectedAndNeverOverwritesNewerAttempt() {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "售后手册", "PUBLIC");
        KnowledgeDocumentVO doc = knowledgeService.createDocument(null, base.id(), "保修规则", "一年质保说明");

        AtomicBoolean firstAttempt = new AtomicBoolean(true);
        AtomicReference<KnowledgeDocumentVO> takeoverResult = new AtomicReference<>();
        doAnswer(invocation -> {
            if (firstAttempt.compareAndSet(true, false)) {
                // 第一次慢调用期间租约过期，且新任务已完成接管并写入 READY
                repository.advanceSeconds(601);
                takeoverResult.set(knowledgeCase.index("owner-a", doc.id()));
            }
            return null;
        })
            .when(engine)
            .index(eq(doc.id()), anyString(), anyString(), eq(1), eq(true));

        AppException staleConflict = assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", doc.id()));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), staleConflict.getCode());
        assertNotNull(takeoverResult.get());
        assertEquals("READY", takeoverResult.get().indexStatus());
        assertEquals("READY", knowledgeService.document(doc.id()).indexStatus());
        assertEquals("", knowledgeService.document(doc.id()).error());

        // 同理，迟到的失败回调也必须返回 STATE_CONFLICT，不能将已接管的新版本覆盖为 FAILED
        KnowledgeDocumentVO doc2 = knowledgeService.createDocument(null, base.id(), "配送规则", "当日达说明");
        AtomicBoolean slowFailAttempt = new AtomicBoolean(true);
        doAnswer(invocation -> {
            if (slowFailAttempt.compareAndSet(true, false)) {
                repository.advanceSeconds(601);
                knowledgeCase.index("owner-a", doc2.id());
                throw new AppException(ResponseCode.AI_UNAVAILABLE, new IllegalStateException("https://secret:token@ai.internal/index"));
            }
            return null;
        })
            .when(engine)
            .index(eq(doc2.id()), anyString(), anyString(), eq(1), eq(true));

        AppException staleFailConflict = assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", doc2.id()));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), staleFailConflict.getCode());
        assertEquals("READY", knowledgeService.document(doc2.id()).indexStatus());
    }

    @Test
    void pythonIndexingFailureRecordsSanitizedDiagnosticAndPreservesPublishedSibling() {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "门店政策", "PUBLIC");
        KnowledgeDocumentVO v1 = knowledgeService.createDocument(null, base.id(), "营业时间 v1", "每日 08:00-22:00 营业");
        KnowledgeDocumentVO readyV1 = knowledgeCase.index("owner-a", v1.id());
        assertEquals("READY", readyV1.indexStatus());
        knowledgeCase.publish("owner-a", v1.id());
        assertEquals("PUBLISHED", knowledgeService.document(v1.id()).status());
        assertEquals(v1.id(), repository.activeDocumentId(v1.rootId()));

        // 上传同根新版本 v2，Python 索引失败并携带敏感 URL / API Key / 下游响应体
        byte[] v2Bytes = "每日 09:00-23:00 营业".getBytes(StandardCharsets.UTF_8);
        when(engine.extract("hours-v2.txt", "text/plain", v2Bytes)).thenReturn("每日 09:00-23:00 营业");
        doThrow(
            new AppException(
                ResponseCode.AI_UNAVAILABLE,
                new IllegalStateException("POST https://user:secret@qdrant.internal:6333/v1/index?key=sk-live-99999 body={\"token\":\"top-secret\"}")
            )
        )
            .when(engine)
            .index(anyString(), eq("营业时间 v2"), eq("每日 09:00-23:00 营业"), eq(2), eq(true));

        KnowledgeDocumentVO v2 = knowledgeCase.upload("owner-a", base.id(), v1.rootId(), "营业时间 v2", "hours-v2.txt", "text/plain", v2Bytes);
        assertEquals("FAILED", v2.indexStatus());
        assertEquals("DRAFT", v2.status());
        assertEquals("索引构建失败，可检查服务配置后重试", v2.error());
        assertTrue(v2.error().length() <= 500);
        assertFalse(v2.error().contains("https://"));
        assertFalse(v2.error().contains("qdrant.internal"));
        assertFalse(v2.error().contains("sk-live-99999"));
        assertFalse(v2.error().contains("top-secret"));
        assertFalse(v2.error().contains("secret"));
        assertFalse(v2.error().contains("at "));
        assertFalse(v2.error().contains(".java:"));
        assertFalse(v2.error().contains("cn.bugstack.ai"));

        // 原已发布版本 v1 与 active 指针毫发无损
        KnowledgeDocumentVO stillPublishedV1 = knowledgeService.document(v1.id());
        assertEquals("PUBLISHED", stillPublishedV1.status());
        assertEquals("READY", stillPublishedV1.indexStatus());
        assertEquals(v1.id(), repository.activeDocumentId(v1.rootId()));

        // 失败的 v2 严禁发布
        AppException publishFailed = assertThrows(AppException.class, () -> knowledgeCase.publish("owner-a", v2.id()));
        assertEquals(ResponseCode.KNOWLEDGE_NOT_READY.getCode(), publishFailed.getCode());
        assertEquals(v1.id(), repository.activeDocumentId(v1.rootId()));

        // 非预期 RuntimeException 也必须只落库安全提示、不泄露堆栈/凭据并释放租约
        doThrow(new RuntimeException("Bearer sk-runtime-secret https://internal-embed.local/api"))
            .when(engine)
            .index(eq(v2.id()), eq("营业时间 v2"), eq("每日 09:00-23:00 营业"), eq(2), eq(true));
        assertThrows(RuntimeException.class, () -> knowledgeCase.index("owner-a", v2.id()));
        KnowledgeDocumentVO afterRuntime = knowledgeService.document(v2.id());
        assertEquals("FAILED", afterRuntime.indexStatus());
        assertEquals("索引构建失败，可检查服务配置后重试", afterRuntime.error());
        assertTrue(afterRuntime.error().length() <= 500);
        assertFalse(afterRuntime.error().contains("sk-runtime-secret"));
        assertFalse(afterRuntime.error().contains("internal-embed.local"));
        assertFalse(afterRuntime.error().contains("at "));
        assertFalse(afterRuntime.error().contains(".java:"));
        assertFalse(afterRuntime.error().contains("cn.bugstack.ai"));
        assertNull(repository.currentAttempt(v2.id()));

        // 领域层直接回写错误时也必须过滤控制字符且截断不破坏 UTF-16 代理对
        KnowledgeIndexAttemptVO sanitizeAttempt = knowledgeService.beginIndex(v2.id());
        String rawError = "\r\n " + "x".repeat(499) + "😀";
        assertTrue(knowledgeService.completeIndex(sanitizeAttempt, false, rawError));
        KnowledgeDocumentVO sanitizedDoc = knowledgeService.document(v2.id());
        assertEquals("x".repeat(499), sanitizedDoc.error());
        assertFalse(Character.isHighSurrogate(sanitizedDoc.error().charAt(sanitizedDoc.error().length() - 1)));
    }

    @Test
    void fakePdfNulBytesInvalidUtf8AndUnsafeFilenamesAreRejectedBeforePython() {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "上传校验库", "PUBLIC");

        // 伪造 PDF（ZIP / EXE / ELF / 纯文本改后缀）
        byte[] zipBytes = new byte[] { 'P', 'K', 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08 };
        byte[] exeBytes = new byte[] { 'M', 'Z', (byte) 0x90, 0x00, 0x03, 0x00, 0x00, 0x00 };
        byte[] elfBytes = new byte[] { 0x7F, 'E', 'L', 'F', 0x02, 0x01, 0x01, 0x00 };
        byte[] plainAsPdf = "not a real pdf document".getBytes(StandardCharsets.UTF_8);

        for (byte[] fakePdf : List.of(zipBytes, exeBytes, elfBytes, plainAsPdf)) {
            assertEquals(
                ResponseCode.UPLOAD_INVALID.getCode(),
                assertThrows(AppException.class, () ->
                    knowledgeCase.upload("owner-a", base.id(), null, "伪造PDF", "guide.pdf", "application/pdf", fakePdf)
                ).getCode()
            );
            DocumentUploadRequestDTO req = DocumentUploadRequestDTO.builder()
                .title("伪造PDF")
                .filename("guide.pdf")
                .contentType("application/pdf")
                .base64(Base64.getEncoder().encodeToString(fakePdf))
                .build();
            AppException uploadEx = assertThrows(AppException.class, () -> controller.upload(base.id(), req, principal("owner-a")));
            assertEquals(ResponseCode.UPLOAD_INVALID.getCode(), uploadEx.getCode());
            assertEquals(422, uploadEx.getHttpStatus());
        }

        // .txt / .md 中包含 NUL 字节
        byte[] nulTxt = "正常前半段\0隐藏二进制".getBytes(StandardCharsets.UTF_8);
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.upload("owner-a", base.id(), null, "含NUL文本", "rules.txt", "text/plain", nulTxt)).getCode()
        );
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.upload("owner-a", base.id(), null, "含NUL文档", "rules.md", "text/markdown", nulTxt)).getCode()
        );

        // 非法 UTF-8 字节序列、纯空白文本、超长 100001 字符文本
        byte[] invalidUtf8 = new byte[] { (byte) 0xFF, (byte) 0xFE, 0x41, 0x42 };
        byte[] blankTxt = "   \r\n\t  ".getBytes(StandardCharsets.UTF_8);
        byte[] oversizedTxt = "a".repeat(100_001).getBytes(StandardCharsets.UTF_8);
        for (byte[] badText : List.of(invalidUtf8, blankTxt, oversizedTxt)) {
            assertEquals(
                ResponseCode.UPLOAD_INVALID.getCode(),
                assertThrows(AppException.class, () -> knowledgeCase.upload("owner-a", base.id(), null, "坏文本", "rules.txt", "text/plain", badText)).getCode()
            );
        }

        // 路径穿越、非法后缀、裸后缀、边缘控制字符与矛盾 MIME
        byte[] validTxt = "合规校园规则正文".getBytes(StandardCharsets.UTF_8);
        for (String badFilename : List.of(
            "../rules.txt",
            "dir/rules.txt",
            "dir\\rules.txt",
            ".pdf",
            "script.sh",
            "page.html",
            "rules\0.txt",
            "\r\nrules.txt",
            "rules.txt\n"
        )) {
            assertEquals(
                ResponseCode.UPLOAD_INVALID.getCode(),
                assertThrows(AppException.class, () ->
                    knowledgeCase.upload("owner-a", base.id(), null, "非法文件名", badFilename, "text/plain", validTxt)
                ).getCode()
            );
        }
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.upload("owner-a", base.id(), null, "错误MIME", "rules.txt", "text/html", validTxt)).getCode()
        );
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () ->
                knowledgeCase.upload("owner-a", base.id(), null, "CRLF头注入MIME", "rules.txt", "text/plain\r\n", validTxt)
            ).getCode()
        );
        byte[] oversizedFile = new byte[2_000_001];
        oversizedFile[0] = '%';
        oversizedFile[1] = 'P';
        oversizedFile[2] = 'D';
        oversizedFile[3] = 'F';
        oversizedFile[4] = '-';
        oversizedFile[5] = '1';
        oversizedFile[6] = '.';
        oversizedFile[7] = '4';
        assertEquals(
            ResponseCode.UPLOAD_INVALID.getCode(),
            assertThrows(AppException.class, () ->
                knowledgeCase.upload("owner-a", base.id(), null, "超大PDF", "big.pdf", "application/pdf", oversizedFile)
            ).getCode()
        );

        // 全程零调用 Python，且文档配额零泄露/零扣减
        verifyNoInteractions(engine);
        assertEquals(0, repository.reservedDocuments("merchant-a"));
        assertEquals(0L, repository.reservedBytes("merchant-a"));

        // 合法 %PDF-1.4 与带 BOM 的 UTF-8 .md 放行并成功索引
        byte[] validPdf = "%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF".getBytes(StandardCharsets.US_ASCII);
        when(engine.extract("manual.pdf", "application/pdf", validPdf)).thenReturn("PDF 抽取正文内容");
        KnowledgeDocumentVO pdfDoc = knowledgeCase.upload("owner-a", base.id(), null, "合法PDF", "manual.pdf", "application/pdf", validPdf);
        assertEquals("READY", pdfDoc.indexStatus());

        byte[] bomMd = "\uFEFF# 校园自提指南\n凭取货码领取".getBytes(StandardCharsets.UTF_8);
        when(engine.extract("guide.md", "text/markdown", bomMd)).thenReturn("# 校园自提指南\n凭取货码领取");
        KnowledgeDocumentVO mdDoc = knowledgeCase.upload("owner-a", base.id(), null, "合法MD", "guide.md", "text/markdown", bomMd);
        assertEquals("READY", mdDoc.indexStatus());
        assertEquals(2, repository.reservedDocuments("merchant-a"));
    }

    @Test
    void crossMerchantUnauthorizedClerkAndDisabledAccountMutationsAreStrictlyDenied() {
        // merchant-a 的内部知识库与文档
        KnowledgeBaseVO merchantBase = knowledgeCase.createBase("owner-a", "merchant-a", "商户A内部SOP", "MERCHANT_INTERNAL");
        KnowledgeDocumentVO doc = knowledgeService.createDocument(null, merchantBase.id(), "内部规范", "仅本店可见");
        knowledgeCase.index("owner-a", doc.id());
        // 验证内部知识库默认禁止外发（KnowledgeEgressPolicy 严格隔离）
        verify(engine).index(doc.id(), "内部规范", "仅本店可见", 1, false);

        // 1) 跨商户（owner-b 操作 merchant-a 知识库）全部拒绝 AUTH_FORBIDDEN (A0006)
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission(eq("owner-b"), eq("merchant-a"), anyString());
        byte[] validTxt = "合规文本".getBytes(StandardCharsets.UTF_8);
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-b", "merchant-a", "越权建库", "PUBLIC")).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () ->
                knowledgeCase.upload("owner-b", merchantBase.id(), null, "越权上传", "a.txt", "text/plain", validTxt)
            ).getCode()
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> knowledgeCase.index("owner-b", doc.id())).getCode());
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> knowledgeCase.publish("owner-b", doc.id())).getCode());
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> knowledgeCase.withdraw("owner-b", doc.id())).getCode());

        // 2) 非管理员试图创建或修改平台知识库拒绝 AUTH_FORBIDDEN (A0006)
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("owner-a");
        when(access.isAdmin("admin-1")).thenReturn(true);
        KnowledgeBaseVO platformBase = knowledgeCase.createBase("admin-1", null, "平台内部规则", "PLATFORM_INTERNAL");
        KnowledgeDocumentVO platformDoc = knowledgeService.createDocument(null, platformBase.id(), "平台规范", "仅平台管理员可见");
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.createBase("owner-a", null, "商户冒充平台", "PLATFORM_INTERNAL")).getCode()
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), assertThrows(AppException.class, () -> knowledgeCase.index("owner-a", platformDoc.id())).getCode());

        // 3) 仅具备 knowledge.read 的店员可读不可写（写操作拒绝 AUTH_FORBIDDEN）
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("clerk-readonly", "merchant-a", "knowledge.manage");
        assertDoesNotThrow(() -> knowledgeCase.document("clerk-readonly", doc.id()));
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.publish("clerk-readonly", doc.id())).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.withdraw("clerk-readonly", doc.id())).getCode()
        );

        // 4) 已停用账号直接拒绝 AUTH_ACCOUNT_DISABLED (A0003)
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-user");
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.index("disabled-user", doc.id())).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> knowledgeCase.publish("disabled-user", doc.id())).getCode()
        );

        // 5) HTTP 入口上传时先执行鉴权，未授权/已停用账号不能先触发领域文件解析校验
        DocumentUploadRequestDTO fakePdfRequest = DocumentUploadRequestDTO.builder()
            .title("伪造PDF")
            .filename("fake.pdf")
            .contentType("application/pdf")
            .base64(Base64.getEncoder().encodeToString("not a pdf".getBytes(StandardCharsets.UTF_8)))
            .build();
        AppException forbiddenUpload = assertThrows(AppException.class, () -> controller.upload(merchantBase.id(), fakePdfRequest, principal("owner-b")));
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), forbiddenUpload.getCode());
        assertEquals(403, forbiddenUpload.getHttpStatus());
        AppException disabledUpload = assertThrows(AppException.class, () -> controller.upload(merchantBase.id(), fakePdfRequest, principal("disabled-user")));
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(), disabledUpload.getCode());
        assertEquals(403, disabledUpload.getHttpStatus());
    }

    @Test
    void publishAndWithdrawTransitionsEnforceReadyLatestAndTransactionBoundaries() throws Exception {
        KnowledgeBaseVO base = knowledgeCase.createBase("owner-a", "merchant-a", "版本流转库", "PUBLIC");
        KnowledgeDocumentVO v1 = knowledgeService.createDocument(null, base.id(), "手册 v1", "第一版正文");

        // 1) PENDING 状态禁止发布
        assertEquals(ResponseCode.KNOWLEDGE_NOT_READY.getCode(), assertThrows(AppException.class, () -> knowledgeCase.publish("owner-a", v1.id())).getCode());

        // 2) FAILED 状态禁止发布
        KnowledgeIndexAttemptVO failedAttempt = knowledgeService.beginIndex(v1.id());
        assertTrue(knowledgeService.completeIndex(failedAttempt, false, "模拟失败"));
        assertEquals(ResponseCode.KNOWLEDGE_NOT_READY.getCode(), assertThrows(AppException.class, () -> knowledgeCase.publish("owner-a", v1.id())).getCode());

        // 3) READY 且为最新版本可发布
        knowledgeCase.index("owner-a", v1.id());
        knowledgeCase.publish("owner-a", v1.id());
        assertEquals(v1.id(), repository.activeDocumentId(v1.rootId()));

        // 4) 新版本 v2 创建并 READY 后，旧版本 v1 不能覆盖最新指针，撤回旧版本不影响已发布的 v2
        KnowledgeDocumentVO v2 = knowledgeService.createDocument(v1.rootId(), base.id(), "手册 v2", "第二版正文");
        knowledgeCase.index("owner-a", v2.id());
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), assertThrows(AppException.class, () -> knowledgeCase.publish("owner-a", v1.id())).getCode());
        knowledgeCase.publish("owner-a", v2.id());
        assertEquals(v2.id(), repository.activeDocumentId(v1.rootId()));
        assertEquals("WITHDRAWN", knowledgeService.document(v1.id()).status());

        knowledgeCase.withdraw("owner-a", v1.id());
        assertEquals(v2.id(), repository.activeDocumentId(v1.rootId()));

        knowledgeCase.withdraw("owner-a", v2.id());
        assertNull(repository.activeDocumentId(v1.rootId()));
        assertEquals("WITHDRAWN", knowledgeService.document(v2.id()).status());

        // 5) 事务边界不变量：Python 远程调用入口必须为 Propagation.NEVER，租约领取与完成必须为独立短事务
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
        assertNotNull(KnowledgeServiceImpl.class.getMethod("beginIndex", String.class).getAnnotation(Transactional.class));
        assertNotNull(
            KnowledgeServiceImpl.class.getMethod("completeIndex", KnowledgeIndexAttemptVO.class, boolean.class, String.class).getAnnotation(Transactional.class)
        );
    }

    private static Principal principal(String user) {
        return () -> user;
    }

    /** 忠实模拟 MySQL iaidao_mapper.xml 租约、版本根指针与配额行为的内存仓储替身。 */
    private static final class InMemoryKnowledgeRepository implements IKnowledgeRepository {

        private static final class RootState {

            final String id;
            final String baseId;
            int versionCounter;
            String activeDocumentId;

            RootState(String id, String baseId) {
                this.id = id;
                this.baseId = baseId;
            }
        }

        private static final class DocState {

            final String id;
            final String rootId;
            final String baseId;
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

            DocState(String id, String rootId, String baseId, int version, String title, String content, Instant createdAt) {
                this.id = id;
                this.rootId = rootId;
                this.baseId = baseId;
                this.version = version;
                this.title = title;
                this.content = content;
                this.createdAt = createdAt;
            }
        }

        private Instant now;
        private final Map<String, KnowledgeBaseVO> bases = new LinkedHashMap<>();
        private final Map<String, RootState> roots = new HashMap<>();
        private final Map<String, DocState> docs = new LinkedHashMap<>();
        private final Map<String, Integer> docCounts = new HashMap<>();
        private final Map<String, Long> contentBytes = new HashMap<>();

        InMemoryKnowledgeRepository(Instant start) {
            this.now = start;
        }

        void advanceSeconds(long seconds) {
            this.now = this.now.plusSeconds(seconds);
        }

        String activeDocumentId(String rootId) {
            RootState r = roots.get(rootId);
            return r == null ? null : r.activeDocumentId;
        }

        String currentAttempt(String docId) {
            DocState d = docs.get(docId);
            return d == null ? null : d.indexAttempt;
        }

        int reservedDocuments(String owner) {
            return docCounts.getOrDefault(owner, 0);
        }

        long reservedBytes(String owner) {
            return contentBytes.getOrDefault(owner, 0L);
        }

        private String ownerOf(String baseId) {
            KnowledgeBaseVO b = bases.get(baseId);
            if (b == null) throw new AppException(ResponseCode.NOT_FOUND);
            return b.merchantId() == null ? "__platform__" : b.merchantId();
        }

        @Override
        public void createBase(KnowledgeBaseVO base, String actor) {
            bases.put(base.id(), base);
        }

        @Override
        public List<KnowledgeBaseVO> bases() {
            return new ArrayList<>(bases.values());
        }

        @Override
        public KnowledgeBaseVO base(String id) {
            return bases.get(id);
        }

        @Override
        public KnowledgeDocumentVO createDocument(String id, String root, String base, String title, String content) {
            String rootId = root;
            if (rootId == null) {
                rootId = UUID.randomUUID().toString();
                roots.put(rootId, new RootState(rootId, base));
            }
            RootState r = roots.get(rootId);
            if (r == null || !r.baseId.equals(base)) {
                throw new AppException(ResponseCode.NOT_FOUND);
            }
            r.versionCounter++;
            DocState d = new DocState(id, rootId, base, r.versionCounter, title, content, now);
            docs.put(id, d);
            return toVO(d);
        }

        @Override
        public KnowledgeDocumentVO document(String id) {
            DocState d = docs.get(id);
            return d == null ? null : toVO(d);
        }

        @Override
        public List<KnowledgeDocumentVO> documents(String base, int offset, int size) {
            return docs
                .values()
                .stream()
                .filter(d -> d.baseId.equals(base))
                .skip(offset)
                .limit(size)
                .map(this::toVO)
                .toList();
        }

        @Override
        public List<KnowledgeScopeVO> visibleScope(List<String> baseIds) {
            return docs
                .values()
                .stream()
                .filter(d -> baseIds.contains(d.baseId) && "PUBLISHED".equals(d.status) && "READY".equals(d.indexStatus))
                .filter(d -> d.id.equals(roots.get(d.rootId).activeDocumentId))
                .map(d -> {
                    KnowledgeBaseVO b = bases.get(d.baseId);
                    return new KnowledgeScopeVO(d.id, d.title, b.visibility(), b.id(), b.merchantId());
                })
                .toList();
        }

        @Override
        public List<KnowledgeDocumentVO> documentsByIds(List<String> ids) {
            return ids
                .stream()
                .map(docs::get)
                .filter(d -> d != null)
                .map(this::toVO)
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
            for (DocState d : docs.values()) {
                counts.merge(d.indexStatus, 1L, Long::sum);
            }
            return java.util.Map.copyOf(counts);
        }

        @Override
        public void reserveDocumentQuota(String base, long bytes, int maxDocuments, long maxBytes) {
            String owner = ownerOf(base);
            int currentCount = docCounts.getOrDefault(owner, 0);
            long currentBytes = contentBytes.getOrDefault(owner, 0L);
            if (currentCount >= maxDocuments || currentBytes > maxBytes - bytes) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            docCounts.put(owner, currentCount + 1);
            contentBytes.put(owner, currentBytes + bytes);
        }

        @Override
        public void reserveIndexQuota(String id, int maxPerMinute, int maxConcurrent) {
            DocState doc = docs.get(id);
            if (doc == null) throw new AppException(ResponseCode.NOT_FOUND);
            String owner = ownerOf(doc.baseId);
            long active = docs
                .values()
                .stream()
                .filter(d -> owner.equals(ownerOf(d.baseId)) && d.indexAttempt != null && d.indexExpiresAt != null && d.indexExpiresAt.isAfter(now))
                .count();
            if (active >= maxConcurrent) {
                throw new AppException(ResponseCode.STATE_CONFLICT);
            }
        }

        @Override
        public void beginIndex(String id, String attempt) {
            DocState d = docs.get(id);
            if (d == null) throw new AppException(ResponseCode.NOT_FOUND);
            boolean claimable = d.indexAttempt == null || d.indexExpiresAt == null || !d.indexExpiresAt.isAfter(now);
            if (!claimable) {
                throw new AppException(ResponseCode.STATE_CONFLICT);
            }
            d.indexStatus = "PENDING";
            d.indexAttempt = attempt;
            d.indexVersion = d.version;
            d.indexExpiresAt = now.plusSeconds(600);
            d.error = "";
        }

        @Override
        public boolean completeIndex(KnowledgeIndexAttemptVO attempt, String status, String error) {
            DocState d = docs.get(attempt.documentId());
            if (d == null) return false;
            boolean matches =
                attempt.token().equals(d.indexAttempt) &&
                "PENDING".equals(d.indexStatus) &&
                Integer.valueOf(d.version).equals(d.indexVersion) &&
                d.indexExpiresAt != null &&
                d.indexExpiresAt.isAfter(now);
            if (!matches) return false;
            d.indexStatus = status;
            d.error = error == null ? "" : error;
            d.indexAttempt = null;
            d.indexExpiresAt = null;
            d.indexVersion = null;
            return true;
        }

        @Override
        public KnowledgePublicationAggregate lockPublication(String id) {
            DocState d = docs.get(id);
            if (d == null) throw new AppException(ResponseCode.NOT_FOUND);
            RootState r = roots.get(d.rootId);
            return new KnowledgePublicationAggregate(toVO(d), r.versionCounter, r.activeDocumentId);
        }

        @Override
        public void savePublication(KnowledgePublicationAggregate publication) {
            DocState d = docs.get(publication.document().id());
            RootState r = roots.get(publication.document().rootId());
            if (
                publication.previousActiveId() != null &&
                !publication.previousActiveId().equals(publication.activeId()) &&
                "PUBLISHED".equals(publication.status())
            ) {
                docs.get(publication.previousActiveId()).status = "WITHDRAWN";
            }
            d.status = publication.status();
            r.activeDocumentId = publication.activeId();
        }

        private KnowledgeDocumentVO toVO(DocState d) {
            KnowledgeBaseVO b = bases.get(d.baseId);
            return new KnowledgeDocumentVO(
                d.id,
                d.rootId,
                d.baseId,
                d.title,
                b.merchantId(),
                b.visibility(),
                d.version,
                d.status,
                d.indexStatus,
                d.content,
                d.error,
                d.createdAt
            );
        }
    }
}
