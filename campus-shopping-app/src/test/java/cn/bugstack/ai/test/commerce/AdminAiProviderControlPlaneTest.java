package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.api.dto.AiProviderCompatOptionsDTO;
import cn.bugstack.ai.api.dto.AiProviderEndpointPathsDTO;
import cn.bugstack.ai.api.dto.AiProviderKeyMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderListResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelCatalogResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelDiscoveryResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderModelUpsertRequestDTO;
import cn.bugstack.ai.api.dto.AiProviderMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderPresetResponseDTO;
import cn.bugstack.ai.api.dto.AiProviderProbeResponseDTO;
import cn.bugstack.ai.api.dto.AiRouteTargetRequestDTO;
import cn.bugstack.ai.api.dto.AiRouteTargetResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingMutationResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingObservabilityResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingOverviewResponseDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundRequestDTO;
import cn.bugstack.ai.api.dto.AiRoutingPlaygroundResponseDTO;
import cn.bugstack.ai.api.dto.AiSyncResultResponseDTO;
import cn.bugstack.ai.api.dto.BatchCreateAiProviderKeysRequestDTO;
import cn.bugstack.ai.api.dto.BatchCreateAiProviderKeysResponseDTO;
import cn.bugstack.ai.api.dto.CreateAiProviderKeyRequestDTO;
import cn.bugstack.ai.api.dto.CreateAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.DiscoverAiModelsRequestDTO;
import cn.bugstack.ai.api.dto.ProbeAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.ResetAiHealthRequestDTO;
import cn.bugstack.ai.api.dto.SaveAiProviderModelsRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiProviderKeyRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiProviderRequestDTO;
import cn.bugstack.ai.api.dto.UpdateAiRoutingPolicyRequestDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.aiprovider.impl.AdminAiProviderCaseImpl;
import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiProviderSyncPort;
import cn.bugstack.ai.domain.aiprovider.adapter.repository.IAiProviderRepository;
import cn.bugstack.ai.domain.aiprovider.model.aggregate.AiProviderAggregate;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderKeyEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiProviderModelEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRouteTargetEntity;
import cn.bugstack.ai.domain.aiprovider.model.entity.AiRoutingPolicyEntity;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiCapability;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiHealthState;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyRuntimeHealthVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiKeyStatus;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiModelDiscoveryResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundRequestVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiPlaygroundResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProtocol;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderCompatOptionsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderEndpointPathsVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeCommandVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiProviderProbeResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiResetHealthResultVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingObservabilityVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRoutingStrategy;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiRuntimeHealthSnapshotVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncAckVO;
import cn.bugstack.ai.domain.aiprovider.model.valobj.AiSyncSnapshotVO;
import cn.bugstack.ai.domain.aiprovider.service.impl.AiProviderDomainServiceImpl;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogPageVO;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.infrastructure.adapter.port.AiOutboundUrlGuard;
import cn.bugstack.ai.infrastructure.adapter.port.AiSecretCipher;
import cn.bugstack.ai.infrastructure.gateway.AiProviderGatewayAdapter;
import cn.bugstack.ai.trigger.http.AdminAiProviderController;
import cn.bugstack.ai.trigger.job.AiProviderSyncReconcilerJob;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.lang.reflect.Field;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

/**
 * 平台管理员 AI 供应商与能力路由控制面核心回归测试：
 * 覆盖 AES-256-GCM 加密/防篡改/脱敏、SSRF 防护、自定义请求头与路径安全校验、管理员鉴权、
 * 多 Key 池批量导入去重与轮换、模型发现合并保留手工覆写、实时演练、运行观测降级自愈、
 * EXHAUSTED 批量复位、null-safe EWMA/DISABLED 排除、定时快照核对以及 Java -> Python 内部 HTTP 契约联调。
 */
class AdminAiProviderControlPlaneTest {

    private static final String TEST_MASTER_KEY = "T3st_M4ster_K3y_AiPr0vider_ControlPlane_9876543210";
    private static final String ADMIN_USER = "admin-user-01";
    private static final String NORMAL_USER = "student-user-01";

    @Test
    void secretCipherRoundTripRandomIvTamperDetectionAndKeyMasking() {
        AiSecretCipher cipher = new AiSecretCipher(TEST_MASTER_KEY, "", true);
        String plain = "sk-deepseek-live-secret-9988a1b2";

        String ct1 = cipher.encrypt(plain);
        String ct2 = cipher.encrypt(plain);
        assertTrue(ct1.startsWith("v1:"), "密文须带 v1 版本前缀");
        assertNotEquals(ct1, ct2, "相同明文每次加密必须使用独立随机 IV");
        assertFalse(ct1.contains(plain), "密文不得包含明文");
        assertEquals(plain, cipher.decrypt(ct1));
        assertEquals(plain, cipher.decrypt(ct2));

        // 篡改密文字节必须触发 GCM 认证标签失败，且不泄露明文
        String[] parts = ct1.split(":");
        byte[] rawCt = Base64.getDecoder().decode(parts[2]);
        rawCt[0] ^= 0x01;
        String tampered = parts[0] + ":" + parts[1] + ":" + Base64.getEncoder().encodeToString(rawCt);
        AppException tamperEx = assertThrows(AppException.class, () -> cipher.decrypt(tampered));
        assertFalse(tamperEx.getMessage().contains(plain));

        // 错误主密钥解密必须失败
        AiSecretCipher otherCipher = new AiSecretCipher("Other_M4ster_K3y_AiPr0vider_ControlPlane_11223344", "", true);
        assertThrows(AppException.class, () -> otherCipher.decrypt(ct1));

        // 生产模式未配置主密钥必须拒绝初始化；开发模式允许确定性派生
        assertThrows(IllegalStateException.class, () -> new AiSecretCipher("", "dev-service-key-1234567890123456", true));
        AiSecretCipher dev1 = new AiSecretCipher("", "dev-service-key-1234567890123456", false);
        AiSecretCipher dev2 = new AiSecretCipher("", "dev-service-key-1234567890123456", false);
        assertEquals(plain, dev2.decrypt(dev1.encrypt(plain)));

        // 脱敏掩码算法验证
        AiProviderDomainServiceImpl domain = new AiProviderDomainServiceImpl();
        assertEquals("sk-****a1b2", domain.maskApiKey(plain));
        assertEquals("****", domain.maskApiKey("short7"));
        assertEquals("****", domain.maskApiKey(""));
    }

    @Test
    void outboundUrlGuardRejectsSsrfMetadataUserinfoNonLoopbackHttpAndTraversal() {
        AiOutboundUrlGuard guard = new AiOutboundUrlGuard(Set.of());

        List<String> forbiddenUrls = List.of(
            "http://169.254.169.254/latest/meta-data",
            "https://169.254.169.254/v1",
            "https://metadata.google.internal/v1",
            "https://user:pass@api.deepseek.com/v1",
            "http://user:pass@127.0.0.1:8080/v1",
            "http://api.deepseek.com/v1",
            "https://api.deepseek.com/v1/../secret",
            "https://api.deepseek.com/v1/%2e%2e/secret",
            "https://api.deepseek.com/v1?api_key=leak",
            "https://api.deepseek.com/v1#frag",
            "https://10.0.0.1/v1",
            "https://192.168.1.100/v1",
            "https://172.16.10.2/v1",
            "https://[::ffff:169.254.169.254]/v1",
            "https://0.0.0.0/v1",
            "https://2852039166/v1",
            "ftp://api.deepseek.com/v1"
        );
        for (String bad : forbiddenUrls) {
            AppException ex = assertThrows(AppException.class, () -> guard.validateBaseUrl(bad), "必须拦截高危地址: " + bad);
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), ex.getCode());
        }

        // 合法公网 HTTPS 与本机回环 HTTP 放行
        assertDoesNotThrow(() -> guard.validateBaseUrl("https://api.deepseek.com/v1"));
        assertDoesNotThrow(() -> guard.validateBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1"));
        assertDoesNotThrow(() -> guard.validateBaseUrl("http://127.0.0.1:11434/v1"));
        assertDoesNotThrow(() -> guard.validateOptionalProxyUrl(""));
        assertThrows(AppException.class, () -> guard.validateOptionalProxyUrl("http://169.254.169.254:80"));
    }

    @Test
    void customHeadersEndpointPathsAndCompatOptionsSecurityValidation() {
        AiProviderDomainServiceImpl domain = new AiProviderDomainServiceImpl();

        // 合法自定义头、相对路径与兼容选项
        Map<String, String> okHeaders = domain.normalizeExtraHeaders(Map.of("HTTP-Referer", "https://campus.local", "X-Title", "CampusShop"));
        assertEquals(2, okHeaders.size());
        AiProviderEndpointPathsVO okPaths = domain.normalizeEndpointPaths(
            new AiProviderEndpointPathsVO("/chat/completions", "/embeddings", "/api/v1/services/rerank/text-rerank/text-rerank", "/models")
        );
        assertEquals("/api/v1/services/rerank/text-rerank/text-rerank", okPaths.rerankPath());
        AiProviderCompatOptionsVO okCompat = domain.normalizeCompatOptions(new AiProviderCompatOptionsVO("dashscope", "max_completion_tokens", false, true));
        assertEquals("DASHSCOPE", okCompat.rerankAdapter());
        assertEquals("MAX_COMPLETION_TOKENS", okCompat.tokenParam());
        assertFalse(okCompat.supportsJsonMode());
        assertTrue(okCompat.supportsStreamUsage());

        // 拦截保留头与注入攻击
        for (String forbidden : List.of(
            "Authorization",
            "authorization",
            "Host",
            "Cookie",
            "Set-Cookie",
            "Content-Length",
            "Transfer-Encoding",
            "Connection",
            "Traceparent",
            "Tracestate",
            "X-Forwarded-For",
            "X-Real-IP",
            "Proxy-Authorization"
        )) {
            assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(Map.of(forbidden, "bad")), "必须拦截保留头: " + forbidden);
        }
        assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(Map.of("X-Test", "val\r\nX-Inject: 1")));
        assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(Map.of("X-Test", "val\n")));
        assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(Map.of("X-Test", "val\0")));
        assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(Map.of("Bad Header", "ok")));
        Map<String, String> dupCase = new LinkedHashMap<>();
        dupCase.put("X-Title", "a");
        dupCase.put("x-title", "b");
        assertThrows(AppException.class, () -> domain.normalizeExtraHeaders(dupCase));

        // 拦截非法路径
        for (String badPath : List.of("v1/chat", "/v1/../secret", "/v1/%2e%2e/x", "/v1/chat?k=1", "/v1/chat#frag", "https://evil.com/chat", "/v1/a b")) {
            assertThrows(
                AppException.class,
                () -> domain.normalizeEndpointPaths(new AiProviderEndpointPathsVO(badPath, "", "", "")),
                "必须拦截非法端点路径: " + badPath
            );
        }

        // 拦截非法兼容选项
        assertThrows(AppException.class, () -> domain.normalizeCompatOptions(new AiProviderCompatOptionsVO("UNKNOWN", "AUTO", true, true)));
        assertThrows(AppException.class, () -> domain.normalizeCompatOptions(new AiProviderCompatOptionsVO("OPENAI_COMPAT", "BAD_PARAM", true, true)));
    }

    @Test
    void controlPlaneEnforcesAdminAclEncryptionKeyRotationDeleteProtectionAuditHygieneAndDegradedSync() throws Exception {
        TestHarness h = new TestHarness();

        // 1. 未登录与非管理员调用必须全部被拒绝
        Response<List<AiProviderPresetResponseDTO>> unauthRes = h.controller.presets(null);
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), unauthRes.getCode());

        Response<AiProviderListResponseDTO> forbiddenList = h.controller.listProviders(principal(NORMAL_USER));
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), forbiddenList.getCode());
        assertNull(forbiddenList.getData());

        Response<AiProviderMutationResponseDTO> forbiddenCreate = h.controller.createProvider(
            CreateAiProviderRequestDTO.builder().name("非法创建").baseUrl("https://api.deepseek.com/v1").initialApiKey("sk-never-saved-1111").build(),
            principal(NORMAL_USER)
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), forbiddenCreate.getCode());

        // 2. 管理员创建供应商并附带初始 Key 与兼容扩展配置 -> 密文落库、永不回显明文、同步成功
        String initialSecret = "sk-deepseek-initial-secret-1111";
        Response<AiProviderMutationResponseDTO> created = h.controller.createProvider(
            CreateAiProviderRequestDTO.builder()
                .name("DeepSeek 主力")
                .presetCode("deepseek")
                .protocol("OPENAI_COMPAT")
                .baseUrl("https://api.deepseek.com/v1/")
                .connectTimeoutMs(8000)
                .readTimeoutMs(60000)
                .status("ENABLED")
                .remark("主对话供应商")
                .extraHeaders(Map.of("X-Title", "CampusShop"))
                .endpointPaths(AiProviderEndpointPathsDTO.builder().modelsPath("/models").build())
                .compatOptions(
                    AiProviderCompatOptionsDTO.builder()
                        .rerankAdapter("OPENAI_COMPAT")
                        .tokenParam("AUTO")
                        .supportsJsonMode(true)
                        .supportsStreamUsage(true)
                        .build()
                )
                .initialKeyLabel("主账号")
                .initialApiKey(initialSecret)
                .initialKeyWeight(100)
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), created.getCode());
        assertEquals("SYNCED", created.getData().getSyncStatus());
        assertEquals(1L, created.getData().getRevision());
        String providerId = created.getData().getProvider().getProviderId();
        assertEquals("https://api.deepseek.com/v1", created.getData().getProvider().getBaseUrl());
        assertEquals("CampusShop", created.getData().getProvider().getExtraHeaders().get("X-Title"));
        assertEquals("/models", created.getData().getProvider().getEndpointPaths().getModelsPath());
        assertEquals(1, created.getData().getProvider().getKeys().size());
        assertEquals("sk-****1111", created.getData().getProvider().getKeys().get(0).getKeyMask());
        assertTrue(created.getData().getProvider().getKeys().get(0).isHasKey());
        String key1Id = created.getData().getProvider().getKeys().get(0).getKeyId();
        String originalCiphertext = h.repo.findKeyById(providerId, key1Id).apiKeyCiphertext();
        assertTrue(originalCiphertext.startsWith("v1:"));
        assertFalse(originalCiphertext.contains(initialSecret));
        assertEquals(initialSecret, h.cipher.decrypt(originalCiphertext));

        // 3. 更新供应商基础信息必须保留原有 Key 密文不变
        Response<AiProviderMutationResponseDTO> updatedProvider = h.controller.updateProvider(
            providerId,
            UpdateAiProviderRequestDTO.builder()
                .name("DeepSeek 主力-更新")
                .presetCode("deepseek")
                .protocol("OPENAI_COMPAT")
                .baseUrl("https://api.deepseek.com/v1")
                .connectTimeoutMs(6000)
                .readTimeoutMs(50000)
                .status("ENABLED")
                .remark("备注更新")
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), updatedProvider.getCode());
        assertEquals(originalCiphertext, h.repo.findKeyById(providerId, key1Id).apiKeyCiphertext());
        // 未提交 extraHeaders 时应保持既有扩展头不丢失
        assertEquals("CampusShop", updatedProvider.getData().getProvider().getExtraHeaders().get("X-Title"));

        // 4. 追加第二条备用 Key（多 Key 池）并标记为 EXHAUSTED，先空 apiKey 更新保持密文不变，再轮换新 Key 自动复位为 ACTIVE
        String backupSecret = "sk-deepseek-backup-secret-2222";
        Response<AiProviderKeyMutationResponseDTO> addedKey = h.controller.createKey(
            providerId,
            CreateAiProviderKeyRequestDTO.builder().label("备用池1").apiKey(backupSecret).weight(80).status("EXHAUSTED").build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), addedKey.getCode());
        String key2Id = addedKey.getData().getKey().getKeyId();
        String backupCiphertext = h.repo.findKeyById(providerId, key2Id).apiKeyCiphertext();

        Response<AiProviderKeyMutationResponseDTO> metaOnlyUpdate = h.controller.updateKey(
            providerId,
            key2Id,
            UpdateAiProviderKeyRequestDTO.builder().label("备用池1-改名").apiKey("").weight(60).status("EXHAUSTED").build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), metaOnlyUpdate.getCode());
        assertEquals(backupCiphertext, h.repo.findKeyById(providerId, key2Id).apiKeyCiphertext(), "空白 apiKey 必须保持原密文不变");
        assertEquals("EXHAUSTED", metaOnlyUpdate.getData().getKey().getStatus());

        String rotatedSecret = "sk-deepseek-rotated-secret-3333";
        Response<AiProviderKeyMutationResponseDTO> rotatedRes = h.controller.updateKey(
            providerId,
            key2Id,
            UpdateAiProviderKeyRequestDTO.builder().label("备用池1-轮换").apiKey(rotatedSecret).weight(90).status("EXHAUSTED").build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), rotatedRes.getCode());
        assertEquals("ACTIVE", rotatedRes.getData().getKey().getStatus(), "轮换新密钥必须自动将 EXHAUSTED 复位为 ACTIVE");
        assertEquals("sk-****3333", rotatedRes.getData().getKey().getKeyMask());
        assertNotEquals(backupCiphertext, h.repo.findKeyById(providerId, key2Id).apiKeyCiphertext());
        assertEquals(rotatedSecret, h.cipher.decrypt(h.repo.findKeyById(providerId, key2Id).apiKeyCiphertext()));
        assertTrue(h.syncPort.resetCalls.get() >= 1, "轮换密钥必须触发 Python 健康复位");

        // 5. 配置 CHAT_MAIN 路由后，尝试删除仍被引用的供应商必须被拒绝（STATE_CONFLICT）
        Response<AiRoutingMutationResponseDTO> routeSaved = h.controller.updateRouting(
            "CHAT_MAIN",
            UpdateAiRoutingPolicyRequestDTO.builder()
                .strategy("PRIORITY_FAILOVER")
                .maxAttempts(3)
                .firstTokenTimeoutMs(12000)
                .fallbackToEnv(true)
                .cbFailureThreshold(3)
                .cbCooldownSeconds(20)
                .targets(
                    List.of(
                        AiRouteTargetRequestDTO.builder().providerId(providerId).upstreamModel("deepseek-chat").priority(10).weight(100).enabled(true).build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), routeSaved.getCode());
        long revAfterRoute = routeSaved.getData().getRevision();
        assertTrue(revAfterRoute > 1L);
        assertEquals(revAfterRoute, h.syncPort.lastSnapshot.get().revision());
        assertEquals(initialSecret, h.syncPort.lastSnapshot.get().providers().get(0).keys().get(0).apiKey());

        // EMBEDDING 维度冲突与非 EMBEDDING 槽位设置 dimensions 必须拦截
        Response<AiRoutingMutationResponseDTO> invalidDimCap = h.controller.updateRouting(
            "CHAT_MAIN",
            UpdateAiRoutingPolicyRequestDTO.builder()
                .strategy("PRIORITY_FAILOVER")
                .targets(
                    List.of(AiRouteTargetRequestDTO.builder().providerId(providerId).upstreamModel("deepseek-chat").dimensions(1024).enabled(true).build())
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), invalidDimCap.getCode());

        Response<AiRoutingMutationResponseDTO> mismatchEmbDim = h.controller.updateRouting(
            "EMBEDDING",
            UpdateAiRoutingPolicyRequestDTO.builder()
                .strategy("PRIORITY_FAILOVER")
                .targets(
                    List.of(
                        AiRouteTargetRequestDTO.builder().providerId(providerId).upstreamModel("emb-a").dimensions(1024).enabled(true).build(),
                        AiRouteTargetRequestDTO.builder().providerId(providerId).upstreamModel("emb-b").dimensions(1536).enabled(true).build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), mismatchEmbDim.getCode());

        // 被启用路由引用的供应商禁止删除
        Response<AiSyncResultResponseDTO> blockedDelete = h.controller.deleteProvider(providerId, principal(ADMIN_USER));
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), blockedDelete.getCode());

        // 6. 在线探活：已保存 Key 服务端解密探活并落库 lastProbe*；返回 detectedDimensions
        Response<AiProviderProbeResponseDTO> savedProbe = h.controller.probe(
            ProbeAiProviderRequestDTO.builder().capability("CHAT_MAIN").providerId(providerId).keyId(key1Id).model("deepseek-chat").timeoutMs(5000).build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), savedProbe.getCode());
        assertTrue(savedProbe.getData().isOk());
        assertEquals(initialSecret, h.syncPort.lastProbeCommand.get().apiKey());
        assertEquals("CampusShop", h.syncPort.lastProbeCommand.get().extraHeaders().get("X-Title"));
        assertEquals(Boolean.TRUE, h.repo.findKeyById(providerId, key1Id).lastProbeOk());
        assertEquals(200, h.repo.findKeyById(providerId, key1Id).lastProbeHttpStatus());

        // 7. 模拟 Python 重启（currentRevision=0）-> 查询列表或路由自动补推自愈
        h.syncPort.pythonRevision.set(0L);
        int pushBefore = h.syncPort.pushCalls.get();
        Response<AiRoutingOverviewResponseDTO> routingOverview = h.controller.getRouting(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), routingOverview.getCode());
        assertEquals(5, routingOverview.getData().getPolicies().size(), "必须固定顺序返回全部 5 类能力槽位");
        assertTrue(h.syncPort.pushCalls.get() > pushBefore, "检测到 Python revision=0 时必须自动重推快照");
        assertEquals("SYNCED", routingOverview.getData().getSyncStatus());

        // 8. 模拟 Python 同步失败 -> 写入仍安全持久化，接口降级返回 DEGRADED 不回滚
        h.syncPort.failSync.set(true);
        Response<AiRoutingMutationResponseDTO> degradedRoute = h.controller.updateRouting(
            "CHAT_MAIN",
            UpdateAiRoutingPolicyRequestDTO.builder()
                .strategy("WEIGHTED_ROUND_ROBIN")
                .maxAttempts(2)
                .firstTokenTimeoutMs(10000)
                .fallbackToEnv(true)
                .cbFailureThreshold(3)
                .cbCooldownSeconds(20)
                .targets(List.of())
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), degradedRoute.getCode());
        assertEquals("DEGRADED", degradedRoute.getData().getSyncStatus());
        assertEquals(AiRoutingStrategy.WEIGHTED_ROUND_ROBIN, h.repo.findRoutingPolicyWithTargets(AiCapability.CHAT_MAIN).strategy());

        // Python 不可达时查询列表依然成功并返回 DEGRADED + UNKNOWN
        Response<AiProviderListResponseDTO> degradedList = h.controller.listProviders(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), degradedList.getCode());
        assertEquals("DEGRADED", degradedList.getData().getSyncStatus());
        assertEquals("UNKNOWN", degradedList.getData().getItems().get(0).getKeys().get(0).getRuntimeHealth().getState());

        // 解除路由引用后允许删除供应商
        h.syncPort.failSync.set(false);
        Response<AiSyncResultResponseDTO> deleted = h.controller.deleteProvider(providerId, principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), deleted.getCode());
        assertEquals("SYNCED", deleted.getData().getSyncStatus());
        assertNull(h.repo.findProviderWithKeys(providerId));

        // 9. 手工复位健康接口与同步接口
        Response<AiSyncResultResponseDTO> resetRes = h.controller.resetHealth(
            "ALL",
            ResetAiHealthRequestDTO.builder().providerId("").keyId("").build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), resetRes.getCode());
        assertEquals("SYNCED", resetRes.getData().getSyncStatus());

        // 10. 审计日志零明文密钥红线断言
        assertFalse(h.access.auditDetails.isEmpty(), "变更操作必须产生审计记录");
        for (String detail : h.access.auditDetails) {
            assertFalse(detail.contains(initialSecret), "审计日志严禁泄露初始明文密钥: " + detail);
            assertFalse(detail.contains(backupSecret), "审计日志严禁泄露备用明文密钥: " + detail);
            assertFalse(detail.contains(rotatedSecret), "审计日志严禁泄露轮换明文密钥: " + detail);
        }
    }

    @Test
    void modelDiscoveryMergePreservesManualOverridesAndDraftDoesNotPersist() throws Exception {
        TestHarness h = new TestHarness();

        // 1. 草稿模式拉取模型：不写 DB，不写 sys_audit，返回 persisted=false
        String draftSecret = "sk-draft-ephemeral-secret-9999";
        int auditBeforeDraft = h.access.auditDetails.size();
        Response<AiProviderModelDiscoveryResponseDTO> draftRes = h.controller.discoverModels(
            DiscoverAiModelsRequestDTO.builder().protocol("OPENAI_COMPAT").baseUrl("https://api.siliconflow.cn/v1").apiKey(draftSecret).timeoutMs(8000).build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), draftRes.getCode());
        assertTrue(draftRes.getData().isOk());
        assertFalse(draftRes.getData().isPersisted());
        assertNull(draftRes.getData().getModelsSyncedAt());
        assertEquals(2, draftRes.getData().getModels().size());
        assertEquals(auditBeforeDraft, h.access.auditDetails.size(), "草稿发现绝不写审计日志");

        // 2. 创建已保存供应商并先手工保存一条 manualOverride=true 的模型和一条 source=MANUAL 模型
        String provSecret = "sk-sf-saved-secret-7777";
        String providerId = h.controller
            .createProvider(
                CreateAiProviderRequestDTO.builder()
                    .name("硅基流动")
                    .presetCode("siliconflow")
                    .baseUrl("https://api.siliconflow.cn/v1")
                    .initialApiKey(provSecret)
                    .build(),
                principal(ADMIN_USER)
            )
            .getData()
            .getProvider()
            .getProviderId();

        Response<AiProviderModelCatalogResponseDTO> savedCatalog = h.controller.saveProviderModels(
            providerId,
            SaveAiProviderModelsRequestDTO.builder()
                .models(
                    List.of(
                        AiProviderModelUpsertRequestDTO.builder()
                            .modelId("BAAI/bge-m3")
                            .displayName("自定义 BGE-M3")
                            .capabilities(List.of("EMBEDDING"))
                            .suggestedDimensions(1024)
                            .source("DISCOVERED")
                            .manualOverride(true)
                            .enabled(true)
                            .build(),
                        AiProviderModelUpsertRequestDTO.builder()
                            .modelId("deepseek-ai/DeepSeek-V3")
                            .displayName("DeepSeek-V3")
                            .capabilities(List.of("CHAT_MAIN"))
                            .source("DISCOVERED")
                            .manualOverride(false)
                            .enabled(false)
                            .build(),
                        AiProviderModelUpsertRequestDTO.builder()
                            .modelId("internal/custom-vlm")
                            .displayName("校内手工多模态")
                            .capabilities(List.of("VISION"))
                            .source("MANUAL")
                            .manualOverride(true)
                            .enabled(true)
                            .build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), savedCatalog.getCode());
        assertEquals(3, savedCatalog.getData().getTotalModelCount());
        assertEquals(2, savedCatalog.getData().getEnabledModelCount());

        // 重复 modelId 保存必须拦截
        Response<AiProviderModelCatalogResponseDTO> dupSave = h.controller.saveProviderModels(
            providerId,
            SaveAiProviderModelsRequestDTO.builder()
                .models(
                    List.of(
                        AiProviderModelUpsertRequestDTO.builder().modelId("dup-m").build(),
                        AiProviderModelUpsertRequestDTO.builder().modelId("dup-m").build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), dupSave.getCode());

        // 3. 对已保存供应商执行在线拉取：合并时保留 manualOverride=true、保留已有发现模型的 enabled=false、保留 source=MANUAL、并新增新模型
        h.syncPort.discoveredModels.set(
            List.of(
                new AiModelDiscoveryResultVO.DiscoveredModel("BAAI/bge-m3", "upstream-bge", "BAAI", List.of("CHAT_MAIN"), 512, 8192),
                new AiModelDiscoveryResultVO.DiscoveredModel(
                    "deepseek-ai/DeepSeek-V3",
                    "DeepSeek V3 Upstream",
                    "deepseek",
                    List.of("CHAT_MAIN", "CHAT_FAST"),
                    null,
                    65536
                ),
                new AiModelDiscoveryResultVO.DiscoveredModel("BAAI/bge-reranker-v2-m3", "BGE Reranker", "BAAI", List.of("RERANKER"), null, 8192)
            )
        );

        // 2.5 persist=false 仅预览获取上游清单（CC Switch 先获取再勾选模式）：安全解密已保存 Key 探测，但绝不提前写库覆盖现有目录
        int persistedCountBeforePreview = h.repo.findModelsByProviderId(providerId).size();
        int auditsBeforePreview = h.access.auditDetails.size();
        Response<AiProviderModelDiscoveryResponseDTO> previewRes = h.controller.discoverModels(
            DiscoverAiModelsRequestDTO.builder().providerId(providerId).persist(false).build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), previewRes.getCode());
        assertFalse(previewRes.getData().isPersisted(), "persist=false 不得落库");
        assertEquals(3, previewRes.getData().getModels().size(), "应返回上游实时发现的 3 个候选模型供勾选");
        assertEquals(provSecret, h.syncPort.lastDiscoveryCommand.get().apiKey());
        assertEquals(persistedCountBeforePreview, h.repo.findModelsByProviderId(providerId).size(), "persist=false 不得改动已保存目录");
        assertEquals(auditsBeforePreview, h.access.auditDetails.size(), "仅预览获取不写多余持久化审计");

        Response<AiProviderModelDiscoveryResponseDTO> syncRes = h.controller.discoverModels(
            DiscoverAiModelsRequestDTO.builder().providerId(providerId).build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), syncRes.getCode());
        assertTrue(syncRes.getData().isPersisted());
        assertNotNull(syncRes.getData().getModelsSyncedAt());
        assertEquals(provSecret, h.syncPort.lastDiscoveryCommand.get().apiKey());

        Map<String, AiProviderModelResponseDTO> byId = new LinkedHashMap<>();
        for (AiProviderModelResponseDTO m : syncRes.getData().getModels()) {
            byId.put(m.getModelId(), m);
        }
        assertEquals(4, byId.size(), "应包含 3 个发现模型 + 1 个保留的 MANUAL 模型");
        // manualOverride=true 的条目保留管理员覆写的名称、能力与维度，并补齐 contextLength
        assertEquals("自定义 BGE-M3", byId.get("BAAI/bge-m3").getDisplayName());
        assertEquals(List.of("EMBEDDING"), byId.get("BAAI/bge-m3").getCapabilities());
        assertEquals(1024, byId.get("BAAI/bge-m3").getSuggestedDimensions());
        assertEquals(8192, byId.get("BAAI/bge-m3").getContextLength());
        assertTrue(byId.get("BAAI/bge-m3").isManualOverride());
        // 非覆写的已发现条目刷新上游能力与名称，但保留管理员关闭的 enabled=false
        assertEquals("DeepSeek V3 Upstream", byId.get("deepseek-ai/DeepSeek-V3").getDisplayName());
        assertEquals(List.of("CHAT_MAIN", "CHAT_FAST"), byId.get("deepseek-ai/DeepSeek-V3").getCapabilities());
        assertFalse(byId.get("deepseek-ai/DeepSeek-V3").isEnabled());
        // 新发现条目默认启用
        assertTrue(byId.get("BAAI/bge-reranker-v2-m3").isEnabled());
        // 手工模型完整保留
        assertNotNull(byId.get("internal/custom-vlm"));
        assertEquals("MANUAL", byId.get("internal/custom-vlm").getSource());

        // 审计日志绝不泄露任何明文密钥
        for (String detail : h.access.auditDetails) {
            assertFalse(detail.contains(draftSecret));
            assertFalse(detail.contains(provSecret));
        }
    }

    @Test
    void batchCreateKeysDeduplicatesSingleTxRevisionAndZeroSecretAudit() throws Exception {
        TestHarness h = new TestHarness();
        String providerId = h.controller
            .createProvider(CreateAiProviderRequestDTO.builder().name("批量导入测试商").baseUrl("https://api.deepseek.com/v1").build(), principal(ADMIN_USER))
            .getData()
            .getProvider()
            .getProviderId();

        long revBefore = h.repo.currentRevision();
        int pushBefore = h.syncPort.pushCalls.get();
        String k1 = "sk-batch-unique-secret-aaaa";
        String k2 = "sk-batch-unique-secret-bbbb";

        Response<BatchCreateAiProviderKeysResponseDTO> batchRes = h.controller.batchCreateKeys(
            providerId,
            BatchCreateAiProviderKeysRequestDTO.builder()
                .items(
                    List.of(
                        CreateAiProviderKeyRequestDTO.builder().label("号1").apiKey(k1).weight(100).build(),
                        CreateAiProviderKeyRequestDTO.builder().label("号1重复").apiKey(k1).weight(100).build(),
                        CreateAiProviderKeyRequestDTO.builder().label("号2").apiKey(k2).weight(50).status("ACTIVE").build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), batchRes.getCode());
        assertEquals(2, batchRes.getData().getCreatedCount());
        assertEquals(1, batchRes.getData().getSkippedCount());
        assertEquals(2, batchRes.getData().getKeys().size());
        assertEquals(revBefore + 1, batchRes.getData().getRevision(), "批量导入必须只推进一次 revision");
        assertEquals(pushBefore + 1, h.syncPort.pushCalls.get(), "批量导入必须只推送一次快照");
        assertEquals("SYNCED", batchRes.getData().getSyncStatus());

        for (String detail : h.access.auditDetails) {
            assertFalse(detail.contains(k1), "审计日志绝不能包含批量导入明文 k1");
            assertFalse(detail.contains(k2), "审计日志绝不能包含批量导入明文 k2");
        }
        assertTrue(h.access.auditDetails.stream().anyMatch(d -> d.startsWith("AI_PROVIDER_KEYS_BATCH_CREATED|")));
    }

    @Test
    void playgroundObservabilityExhaustedResetNullSafeEwmaDisabledExclusionAndReconcilerJob() throws Exception {
        TestHarness h = new TestHarness();

        // 创建含 ACTIVE + DISABLED + EXHAUSTED 混合密钥的供应商
        String providerId = h.controller
            .createProvider(
                CreateAiProviderRequestDTO.builder()
                    .name("全链路主供应商")
                    .baseUrl("https://api.deepseek.com/v1")
                    .initialKeyLabel("主力号")
                    .initialApiKey("sk-main-active-1111")
                    .build(),
                principal(ADMIN_USER)
            )
            .getData()
            .getProvider()
            .getProviderId();
        String activeKeyId = h.repo.findProviderWithKeys(providerId).keys().get(0).keyId();
        String disabledKeyId = h.controller
            .createKey(
                providerId,
                CreateAiProviderKeyRequestDTO.builder().label("停用号").apiKey("sk-disabled-2222").status("DISABLED").build(),
                principal(ADMIN_USER)
            )
            .getData()
            .getKey()
            .getKeyId();
        String exhaustedKeyId = h.controller
            .createKey(
                providerId,
                CreateAiProviderKeyRequestDTO.builder().label("耗尽号").apiKey("sk-exhausted-3333").status("EXHAUSTED").build(),
                principal(ADMIN_USER)
            )
            .getData()
            .getKey()
            .getKeyId();

        h.controller.updateRouting(
            "CHAT_MAIN",
            UpdateAiRoutingPolicyRequestDTO.builder()
                .strategy("PRIORITY_FAILOVER")
                .targets(
                    List.of(
                        AiRouteTargetRequestDTO.builder().providerId(providerId).upstreamModel("deepseek-chat").priority(10).weight(100).enabled(true).build()
                    )
                )
                .build(),
            principal(ADMIN_USER)
        );

        // 1.0 双未采样（ewmaTtftMs=null）同 key 跨能力合并不得触发三元自动拆箱空指针（回归防线上 NPE）
        h.syncPort.healthKeys.set(
            List.of(
                new AiKeyRuntimeHealthVO(
                    "CHAT_MAIN",
                    providerId,
                    activeKeyId,
                    AiHealthState.HEALTHY,
                    0,
                    null,
                    "",
                    null,
                    0,
                    0,
                    0,
                    "CLOSED",
                    0,
                    0,
                    0,
                    0,
                    null,
                    null
                ),
                new AiKeyRuntimeHealthVO(
                    "CHAT_FAST",
                    providerId,
                    activeKeyId,
                    AiHealthState.HEALTHY,
                    0,
                    null,
                    "",
                    null,
                    0,
                    0,
                    0,
                    "CLOSED",
                    0,
                    0,
                    0,
                    0,
                    null,
                    null
                )
            )
        );
        Response<AiProviderListResponseDTO> bothNullList = h.controller.listProviders(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), bothNullList.getCode());
        assertNull(
            bothNullList
                .getData()
                .getItems()
                .get(0)
                .getKeys()
                .stream()
                .filter(k -> activeKeyId.equals(k.getKeyId()))
                .findFirst()
                .orElseThrow()
                .getRuntimeHealth()
                .getEwmaTtftMs(),
            "双未采样行合并必须保持 ewmaTtftMs=null 且不得抛 NPE"
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), h.controller.getRouting(principal(ADMIN_USER)).getCode());

        // 1. Null-safe ewmaTtftMs（0/null 不得覆盖真实延迟）& DISABLED 密钥排除（不得把目标误判为 HEALTHY）
        h.syncPort.healthKeys.set(
            List.of(
                new AiKeyRuntimeHealthVO(
                    "CHAT_MAIN",
                    providerId,
                    activeKeyId,
                    AiHealthState.COOLDOWN,
                    15,
                    320,
                    "RATE_LIMIT",
                    429,
                    10,
                    2,
                    1,
                    "CLOSED",
                    2,
                    100,
                    50,
                    150,
                    "2026-12-14T06:00:00Z",
                    "2026-12-14T06:01:00Z"
                ),
                // 同一个 key 在另一能力上报 ewmaTtftMs=0，合并后必须保持 320 而非 (320+0)/2=160
                new AiKeyRuntimeHealthVO(
                    "CHAT_FAST",
                    providerId,
                    activeKeyId,
                    AiHealthState.HEALTHY,
                    0,
                    0,
                    "",
                    200,
                    5,
                    0,
                    0,
                    "CLOSED",
                    0,
                    50,
                    25,
                    75,
                    "2026-12-14T06:02:00Z",
                    null
                ),
                // DISABLED 密钥即便带有 HEALTHY 或 DISABLED 与 10ms 延迟，也必须被 toRouteTargetView 彻底忽略
                new AiKeyRuntimeHealthVO(
                    "CHAT_MAIN",
                    providerId,
                    disabledKeyId,
                    AiHealthState.HEALTHY,
                    0,
                    10,
                    "",
                    200,
                    1,
                    0,
                    0,
                    "CLOSED",
                    0,
                    0,
                    0,
                    0,
                    null,
                    null
                )
            )
        );

        Response<AiProviderListResponseDTO> provList = h.controller.listProviders(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), provList.getCode());
        var activeKeyHealth = provList
            .getData()
            .getItems()
            .get(0)
            .getKeys()
            .stream()
            .filter(k -> activeKeyId.equals(k.getKeyId()))
            .findFirst()
            .orElseThrow()
            .getRuntimeHealth();
        assertEquals(320, activeKeyHealth.getEwmaTtftMs(), "未采样或 0 值绝不能拉低真实 EWMA 延迟");
        assertEquals(225L, activeKeyHealth.getTotalTokens());
        assertEquals("2026-12-14T06:02:00Z", activeKeyHealth.getLastSuccessAt());

        Response<AiRoutingOverviewResponseDTO> routing = h.controller.getRouting(principal(ADMIN_USER));
        AiRouteTargetResponseDTO target = routing.getData().getPolicies().get(0).getTargets().get(0);
        assertEquals("COOLDOWN", target.getHealthState(), "DISABLED 密钥绝不能遮蔽活跃密钥的 COOLDOWN 状态");
        assertEquals(320, target.getEwmaTtftMs(), "DISABLED 密钥的延迟不得污染路由目标聚合延迟");

        // 2. 复位 ALL 健康态必须同时恢复 DB 中所有 EXHAUSTED 密钥为 ACTIVE，且先推快照再复位 Python
        int pushBeforeReset = h.syncPort.pushCalls.get();
        Response<AiSyncResultResponseDTO> resetAll = h.controller.resetHealth(
            "ALL",
            ResetAiHealthRequestDTO.builder().providerId("").keyId("").build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), resetAll.getCode());
        assertEquals(AiKeyStatus.ACTIVE, h.repo.findKeyById(providerId, exhaustedKeyId).status(), "ALL 复位必须恢复 DB 中 EXHAUSTED 密钥");
        assertEquals(AiKeyStatus.DISABLED, h.repo.findKeyById(providerId, disabledKeyId).status(), "ALL 复位不得擅自启用人工 DISABLED 密钥");
        assertTrue(h.syncPort.pushCalls.get() > pushBeforeReset, "DB 恢复 EXHAUSTED 后必须先补推快照");

        // 3. 实时路由演练：验证参数转发、供应商名补齐以及零提示词写入 sys_audit
        String sensitivePrompt = "预算300元宿舍护眼台灯-隐私演练文本";
        int auditsBeforePlayground = h.access.auditDetails.size();
        Response<AiRoutingPlaygroundResponseDTO> playRes = h.controller.playground(
            "CHAT_MAIN",
            AiRoutingPlaygroundRequestDTO.builder().prompt(sensitivePrompt).simulatePrimaryFailure(true).maxTokens(128).timeoutMs(15000).build(),
            principal(ADMIN_USER)
        );
        assertEquals(ResponseCode.SUCCESS.getCode(), playRes.getCode());
        assertTrue(playRes.getData().isOk());
        assertTrue(h.syncPort.lastPlaygroundRequest.get().simulatePrimaryFailure());
        assertEquals(auditsBeforePlayground, h.access.auditDetails.size(), "路由演练绝不向 sys_audit 写入提示词或输出");
        for (String detail : h.access.auditDetails) {
            assertFalse(detail.contains(sensitivePrompt));
        }

        // 4. 运行观测：正常时补齐 DB providerName/keyLabel/keyMask，Python 不可达时优雅返回 DEGRADED 空遥测而非 500
        h.syncPort.observabilityPayload.set(
            new AiRoutingObservabilityVO(
                true,
                h.repo.currentRevision(),
                3600,
                new AiRoutingObservabilityVO.Summary(10, 9, 1, 2, 90.0, 280, 260, 450, 500, 300, 800, 1, 0, 0),
                List.of(new AiRoutingObservabilityVO.ErrorBreakdownItem("RATE_LIMIT", 1)),
                List.of(
                    new AiRoutingObservabilityVO.DegradedItem(
                        "CHAT_MAIN",
                        providerId,
                        "",
                        activeKeyId,
                        "",
                        "",
                        AiHealthState.COOLDOWN,
                        "CLOSED",
                        12,
                        "RATE_LIMIT",
                        429,
                        1
                    )
                ),
                List.of()
            )
        );
        Response<AiRoutingObservabilityResponseDTO> obsRes = h.controller.observability(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), obsRes.getCode());
        assertEquals("SYNCED", obsRes.getData().getSyncStatus());
        assertEquals("全链路主供应商", obsRes.getData().getDegradedItems().get(0).getProviderName());
        assertEquals("主力号", obsRes.getData().getDegradedItems().get(0).getKeyLabel());
        assertEquals("sk-****1111", obsRes.getData().getDegradedItems().get(0).getKeyMask());

        h.syncPort.failSync.set(true);
        Response<AiRoutingObservabilityResponseDTO> degradedObs = h.controller.observability(principal(ADMIN_USER));
        assertEquals(ResponseCode.SUCCESS.getCode(), degradedObs.getCode());
        assertEquals("DEGRADED", degradedObs.getData().getSyncStatus());
        assertEquals(0L, degradedObs.getData().getSummary().getTotalRequests());

        // 5. 定时快照核对任务：Python revision 滞后时自动补推，对齐时不重复推送
        h.syncPort.failSync.set(false);
        h.syncPort.pythonRevision.set(0L);
        AiProviderSyncReconcilerJob reconcilerJob = new AiProviderSyncReconcilerJob(h.useCase);
        int pushesBeforeReconcile = h.syncPort.pushCalls.get();
        reconcilerJob.reconcile();
        assertEquals(pushesBeforeReconcile + 1, h.syncPort.pushCalls.get(), "检测到 Python revision 滞后时核对任务必须自动补推");
        assertEquals(h.repo.currentRevision(), h.syncPort.pythonRevision.get());
        reconcilerJob.reconcile();
        assertEquals(pushesBeforeReconcile + 1, h.syncPort.pushCalls.get(), "版本已对齐时核对任务不得重复推送");
    }

    @Test
    void gatewayAdapterSpeaksExactSharedContractOverHttpWithServiceKey() throws Exception {
        String serviceKey = "svc-key-internal-test-0123456789abcdef";
        ObjectMapper mapper = new ObjectMapper();
        AtomicReference<String> seenServiceKey = new AtomicReference<>();
        AtomicReference<JsonNode> seenSnapshotBody = new AtomicReference<>();
        AtomicReference<JsonNode> seenProbeBody = new AtomicReference<>();
        AtomicReference<JsonNode> seenDiscoverBody = new AtomicReference<>();
        AtomicReference<JsonNode> seenPlaygroundBody = new AtomicReference<>();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/internal/providers/snapshot", exchange -> {
            seenServiceKey.set(exchange.getRequestHeaders().getFirst("X-Service-Key"));
            seenSnapshotBody.set(mapper.readTree(exchange.getRequestBody()));
            respondJson(exchange, 200, "{\"applied\":true,\"currentRevision\":7,\"providerCount\":1,\"activeCapabilities\":[\"CHAT_MAIN\"]}");
        });
        server.createContext("/v1/internal/providers/probe", exchange -> {
            seenProbeBody.set(mapper.readTree(exchange.getRequestBody()));
            respondJson(
                exchange,
                200,
                "{\"ok\":true,\"httpStatus\":200,\"ttftMs\":210,\"totalMs\":315,\"detectedDimensions\":1024,\"errorCategory\":\"\",\"safeMessage\":\"连接正常\"}"
            );
        });
        server.createContext("/v1/internal/providers/discover-models", exchange -> {
            seenDiscoverBody.set(mapper.readTree(exchange.getRequestBody()));
            respondJson(
                exchange,
                200,
                "{\"ok\":true,\"httpStatus\":200,\"totalMs\":280,\"errorCategory\":\"\",\"safeMessage\":\"已发现 1 个模型\",\"models\":[{\"modelId\":\"deepseek-chat\",\"displayName\":\"deepseek-chat\",\"ownedBy\":\"deepseek\",\"capabilities\":[\"CHAT_MAIN\"],\"suggestedDimensions\":null,\"contextLength\":65536}]}"
            );
        });
        server.createContext("/v1/internal/providers/playground", exchange -> {
            seenPlaygroundBody.set(mapper.readTree(exchange.getRequestBody()));
            respondJson(
                exchange,
                200,
                "{\"ok\":true,\"capability\":\"CHAT_MAIN\",\"strategy\":\"PRIORITY_FAILOVER\",\"winningProviderId\":\"p1\",\"winningProviderName\":\"DeepSeek\",\"winningKeyMask\":\"sk-****only\",\"winningModel\":\"deepseek-chat\",\"usedEnvFallback\":false,\"ttftMs\":180,\"totalMs\":620,\"tokensPerSec\":42.5,\"promptTokens\":12,\"completionTokens\":24,\"totalTokens\":36,\"outputPreview\":\"推荐台灯\",\"detectedDimensions\":null,\"embeddingSimilarity\":null,\"rerankResults\":[],\"errorCategory\":\"\",\"safeMessage\":\"演练成功\",\"hops\":[{\"attempt\":1,\"tierCode\":\"P1\",\"providerId\":\"p1\",\"providerName\":\"DeepSeek\",\"keyMask\":\"sk-****only\",\"model\":\"deepseek-chat\",\"ok\":true,\"httpStatus\":200,\"errorCategory\":\"\",\"safeMessage\":\"成功\",\"ttftMs\":180,\"totalMs\":620,\"simulated\":false}]}"
            );
        });
        server.createContext("/v1/internal/providers/observability", exchange -> {
            respondJson(
                exchange,
                200,
                "{\"revision\":7,\"windowSeconds\":3600,\"summary\":{\"totalRequests\":12,\"successRequests\":11,\"failedRequests\":1,\"failoverSuccessCount\":1,\"successRate\":91.7,\"avgTtftMs\":240,\"p50TtftMs\":220,\"p95TtftMs\":410,\"promptTokens\":1000,\"completionTokens\":500,\"totalTokens\":1500,\"activeCooldownCount\":0,\"circuitOpenCount\":0,\"exhaustedKeyCount\":0},\"errorBreakdown\":[{\"category\":\"RATE_LIMIT\",\"count\":1}],\"degradedItems\":[],\"recentEvents\":[{\"eventId\":\"evt-1\",\"timestamp\":\"2026-12-14T07:00:00Z\",\"capability\":\"CHAT_MAIN\",\"strategy\":\"PRIORITY_FAILOVER\",\"outcome\":\"OK\",\"failoverOccurred\":false,\"totalMs\":400,\"ttftMs\":200,\"promptTokens\":50,\"completionTokens\":30,\"winningProviderName\":\"DeepSeek\",\"winningKeyMask\":\"sk-****only\",\"winningModel\":\"deepseek-chat\",\"errorCategory\":\"\",\"attemptsCount\":1,\"hopsSummary\":\"DeepSeek(200)\"}]}"
            );
        });
        server.createContext("/v1/internal/providers/health", exchange -> {
            respondJson(
                exchange,
                200,
                "{\"currentRevision\":7,\"envFallbackCapabilities\":[\"CHAT_MAIN\"],\"keys\":[{\"capability\":\"CHAT_MAIN\",\"providerId\":\"p1\",\"keyId\":\"k1\",\"state\":\"HEALTHY\",\"cooldownRemainingSec\":0,\"ewmaTtftMs\":240,\"lastErrorCategory\":\"\",\"lastHttpStatus\":200,\"successCount\":5,\"failureCount\":0,\"failoverCount\":0,\"circuitState\":\"CLOSED\",\"failuresInWindow\":0,\"promptTokens\":120,\"completionTokens\":80,\"totalTokens\":200,\"lastSuccessAt\":\"2026-12-14T07:00:00Z\",\"lastFailureAt\":null}]}"
            );
        });
        server.createContext("/v1/internal/providers/reset-health", exchange -> {
            respondJson(exchange, 200, "{\"resetCount\":2,\"currentRevision\":7}");
        });
        server.start();
        try {
            AiProviderGatewayAdapter adapter = new AiProviderGatewayAdapter();
            setField(adapter, "baseUrl", "http://127.0.0.1:" + server.getAddress().getPort());
            setField(adapter, "serviceKey", serviceKey);
            setField(adapter, "mapper", mapper);
            setField(
                adapter,
                "resources",
                new IAiResourceRepository() {
                    @Override
                    public Permit acquire() {
                        return () -> {};
                    }

                    @Override
                    public String productSyncCursor() {
                        return "";
                    }

                    @Override
                    public void saveProductSyncCursor(String cursor) {}

                    @Override
                    public boolean coordinateProductSync(Runnable task) {
                        return false;
                    }
                }
            );

            assertTrue(adapter.isConfigured());
            AiSyncSnapshotVO snapshot = new AiSyncSnapshotVO(
                7L,
                List.of(
                    new AiSyncSnapshotVO.SnapshotProvider(
                        "p1",
                        "DeepSeek",
                        AiProtocol.OPENAI_COMPAT,
                        "https://api.deepseek.com/v1",
                        "",
                        8000,
                        60000,
                        true,
                        Map.of("X-Title", "CampusShop"),
                        new AiProviderEndpointPathsVO("", "", "/rerank", "/models"),
                        new AiProviderCompatOptionsVO("DASHSCOPE", "AUTO", true, true),
                        List.of(new AiSyncSnapshotVO.SnapshotKey("k1", "主号", "sk-internal-only", "sk-****only", 100, AiKeyStatus.ACTIVE))
                    )
                ),
                List.of(
                    new AiSyncSnapshotVO.SnapshotPolicy(
                        AiCapability.CHAT_MAIN,
                        AiRoutingStrategy.PRIORITY_FAILOVER,
                        3,
                        15000,
                        true,
                        3,
                        20,
                        List.of(new AiSyncSnapshotVO.SnapshotTarget("t1", "p1", "deepseek-chat", 10, 100, null, true))
                    )
                )
            );
            AiSyncAckVO ack = adapter.pushSnapshot(snapshot);
            assertEquals(serviceKey, seenServiceKey.get());
            assertTrue(ack.applied());
            assertEquals(7L, ack.currentRevision());
            assertEquals("CampusShop", seenSnapshotBody.get().path("providers").get(0).path("extraHeaders").path("X-Title").asText());
            assertEquals("DASHSCOPE", seenSnapshotBody.get().path("providers").get(0).path("compatOptions").path("rerankAdapter").asText());
            assertEquals("deepseek-chat", seenSnapshotBody.get().path("policies").get(0).path("targets").get(0).path("upstreamModel").asText());

            AiProviderProbeResultVO probeRes = adapter.probe(
                new AiProviderProbeCommandVO(
                    AiCapability.EMBEDDING,
                    AiProtocol.OPENAI_COMPAT,
                    "https://api.deepseek.com/v1",
                    "",
                    "sk-probe",
                    "BAAI/bge-m3",
                    1024,
                    Map.of("X-Title", "CampusShop"),
                    AiProviderEndpointPathsVO.empty(),
                    AiProviderCompatOptionsVO.defaults(),
                    5000
                )
            );
            assertTrue(probeRes.ok());
            assertEquals(1024, probeRes.detectedDimensions());
            assertEquals(1024, seenProbeBody.get().path("dimensions").asInt());

            AiModelDiscoveryResultVO discRes = adapter.discoverModels(
                new AiModelDiscoveryCommandVO(
                    AiProtocol.OPENAI_COMPAT,
                    "https://api.deepseek.com/v1",
                    "",
                    "sk-probe",
                    Map.of("X-Title", "CampusShop"),
                    new AiProviderEndpointPathsVO("", "", "", "/models"),
                    8000
                )
            );
            assertTrue(discRes.ok());
            assertEquals(1, discRes.models().size());
            assertEquals("/models", seenDiscoverBody.get().path("endpointPaths").path("modelsPath").asText());

            AiPlaygroundResultVO playRes = adapter.runPlayground(
                new AiPlaygroundRequestVO(AiCapability.CHAT_MAIN, "测试问题", "", List.of(), "", true, 128, 15000)
            );
            assertTrue(playRes.ok());
            assertEquals(36, playRes.totalTokens());
            assertEquals(1, playRes.hops().size());
            assertTrue(seenPlaygroundBody.get().path("simulatePrimaryFailure").asBoolean());

            AiRoutingObservabilityVO obs = adapter.fetchObservability();
            assertTrue(obs.reachable());
            assertEquals(7L, obs.revision());
            assertEquals(1500L, obs.summary().totalTokens());
            assertEquals(1, obs.recentEvents().size());

            AiRuntimeHealthSnapshotVO health = adapter.fetchHealth();
            assertTrue(health.reachable());
            assertEquals(7L, health.currentRevision());
            assertEquals(1, health.keys().size());
            assertEquals(AiHealthState.HEALTHY, health.keys().get(0).state());
            assertEquals(200L, health.keys().get(0).totalTokens());
            assertEquals("CLOSED", health.keys().get(0).circuitState());

            AiResetHealthResultVO reset = adapter.resetHealth("CHAT_MAIN", "", "");
            assertEquals(2, reset.resetCount());
            assertEquals(7L, reset.currentRevision());
        } finally {
            server.stop(0);
        }
    }

    private static void respondJson(com.sun.net.httpserver.HttpExchange exchange, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().add("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }

    private static Principal principal(String userId) {
        return () -> userId;
    }

    private static void setField(Object target, String name, Object value) throws Exception {
        Field field = target.getClass().getDeclaredField(name);
        field.setAccessible(true);
        field.set(target, value);
    }

    private static final class TestHarness {

        final StubAccessService access = new StubAccessService();
        final AiProviderDomainServiceImpl domain = new AiProviderDomainServiceImpl();
        final InMemoryAiProviderRepository repo = new InMemoryAiProviderRepository();
        final AiSecretCipher cipher = new AiSecretCipher(TEST_MASTER_KEY, "", true);
        final AiOutboundUrlGuard urlGuard = new AiOutboundUrlGuard(Set.of());
        final StubSyncPort syncPort = new StubSyncPort();
        final AdminAiProviderCaseImpl useCase = new AdminAiProviderCaseImpl(
            access,
            domain,
            repo,
            cipher,
            urlGuard,
            syncPort,
            null,
            Clock.fixed(Instant.parse("2026-12-14T06:00:00Z"), ZoneOffset.UTC)
        );
        final AdminAiProviderController controller = new AdminAiProviderController();

        TestHarness() throws Exception {
            setField(controller, "adminAiProviderCase", useCase);
        }
    }

    private static final class StubSyncPort implements IAiProviderSyncPort {

        final AtomicBoolean failSync = new AtomicBoolean(false);
        final AtomicLong pythonRevision = new AtomicLong(0L);
        final AtomicInteger pushCalls = new AtomicInteger(0);
        final AtomicInteger resetCalls = new AtomicInteger(0);
        final AtomicReference<AiSyncSnapshotVO> lastSnapshot = new AtomicReference<>();
        final AtomicReference<AiProviderProbeCommandVO> lastProbeCommand = new AtomicReference<>();
        final AtomicReference<AiModelDiscoveryCommandVO> lastDiscoveryCommand = new AtomicReference<>();
        final AtomicReference<AiPlaygroundRequestVO> lastPlaygroundRequest = new AtomicReference<>();
        final AtomicReference<List<AiKeyRuntimeHealthVO>> healthKeys = new AtomicReference<>(List.of());
        final AtomicReference<List<AiModelDiscoveryResultVO.DiscoveredModel>> discoveredModels = new AtomicReference<>(
            List.of(
                new AiModelDiscoveryResultVO.DiscoveredModel("deepseek-chat", "deepseek-chat", "deepseek", List.of("CHAT_MAIN"), null, 65536),
                new AiModelDiscoveryResultVO.DiscoveredModel("BAAI/bge-m3", "BAAI/bge-m3", "BAAI", List.of("EMBEDDING"), 1024, 8192)
            )
        );
        final AtomicReference<AiRoutingObservabilityVO> observabilityPayload = new AtomicReference<>(AiRoutingObservabilityVO.unreachable());

        @Override
        public boolean isConfigured() {
            return true;
        }

        @Override
        public AiSyncAckVO pushSnapshot(AiSyncSnapshotVO snapshot) {
            pushCalls.incrementAndGet();
            if (failSync.get()) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            lastSnapshot.set(snapshot);
            pythonRevision.set(snapshot.revision());
            return new AiSyncAckVO(true, snapshot.revision(), snapshot.providers().size(), List.of("CHAT_MAIN"));
        }

        @Override
        public AiProviderProbeResultVO probe(AiProviderProbeCommandVO command) {
            lastProbeCommand.set(command);
            Integer dims = command.capability() == AiCapability.EMBEDDING ? 1024 : null;
            return new AiProviderProbeResultVO(true, 200, 180, 260, dims, "", "连接正常");
        }

        @Override
        public AiModelDiscoveryResultVO discoverModels(AiModelDiscoveryCommandVO command) {
            lastDiscoveryCommand.set(command);
            if (failSync.get()) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            List<AiModelDiscoveryResultVO.DiscoveredModel> list = discoveredModels.get();
            return new AiModelDiscoveryResultVO(true, 200, 240, "", "已发现 " + list.size() + " 个模型", list);
        }

        @Override
        public AiPlaygroundResultVO runPlayground(AiPlaygroundRequestVO request) {
            lastPlaygroundRequest.set(request);
            if (failSync.get()) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            return new AiPlaygroundResultVO(
                true,
                request.capability(),
                "PRIORITY_FAILOVER",
                "p-win",
                "",
                "sk-****1111",
                "deepseek-chat",
                false,
                190,
                480,
                38.0,
                20,
                30,
                50,
                "演练预览文本",
                null,
                null,
                List.of(),
                "",
                "演练成功",
                List.of(new AiPlaygroundResultVO.Hop(1, "P1", "p-win", "", "sk-****1111", "deepseek-chat", true, 200, "", "成功", 190, 480, false))
            );
        }

        @Override
        public AiRoutingObservabilityVO fetchObservability() {
            if (failSync.get()) {
                return AiRoutingObservabilityVO.unreachable();
            }
            return observabilityPayload.get();
        }

        @Override
        public AiRuntimeHealthSnapshotVO fetchHealth() {
            if (failSync.get()) {
                return AiRuntimeHealthSnapshotVO.unreachable();
            }
            return new AiRuntimeHealthSnapshotVO(true, pythonRevision.get(), Set.of("CHAT_MAIN"), healthKeys.get());
        }

        @Override
        public AiResetHealthResultVO resetHealth(String capability, String providerId, String keyId) {
            resetCalls.incrementAndGet();
            if (failSync.get()) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            return new AiResetHealthResultVO(1, pythonRevision.get());
        }
    }

    private static final class InMemoryAiProviderRepository implements IAiProviderRepository {

        private final Map<String, AiProviderAggregate> providers = new LinkedHashMap<>();
        private final Map<String, Map<String, AiProviderKeyEntity>> keysByProvider = new LinkedHashMap<>();
        private final Map<String, List<AiProviderModelEntity>> modelsByProvider = new LinkedHashMap<>();
        private final Map<AiCapability, AiRoutingPolicyEntity> policies = new LinkedHashMap<>();
        private final Map<AiCapability, List<AiRouteTargetEntity>> targetsByCap = new LinkedHashMap<>();
        private long revision = 0L;

        @Override
        public List<AiProviderAggregate> findAllProvidersWithKeys() {
            return providers.keySet().stream().map(this::findProviderWithKeys).toList();
        }

        @Override
        public AiProviderAggregate findProviderWithKeys(String providerId) {
            AiProviderAggregate p = providers.get(providerId);
            if (p == null) return null;
            List<AiProviderKeyEntity> ks = new ArrayList<>(keysByProvider.getOrDefault(providerId, Map.of()).values());
            List<AiProviderModelEntity> ms = List.copyOf(modelsByProvider.getOrDefault(providerId, List.of()));
            return new AiProviderAggregate(
                p.providerId(),
                p.name(),
                p.presetCode(),
                p.protocol(),
                p.baseUrl(),
                p.egressProxyUrl(),
                p.connectTimeoutMs(),
                p.readTimeoutMs(),
                p.status(),
                p.remark(),
                p.extraHeaders(),
                p.endpointPaths(),
                p.compatOptions(),
                p.modelsSyncedAt(),
                p.createdAt(),
                p.updatedAt(),
                ks,
                ms
            );
        }

        @Override
        public boolean existsProviderByNameExcluding(String name, String excludeProviderId) {
            return providers
                .values()
                .stream()
                .anyMatch(p -> p.name().equals(name) && (excludeProviderId == null || !excludeProviderId.equals(p.providerId())));
        }

        @Override
        public void insertProvider(AiProviderAggregate provider) {
            providers.put(provider.providerId(), provider);
            keysByProvider.computeIfAbsent(provider.providerId(), k -> new LinkedHashMap<>());
            modelsByProvider.computeIfAbsent(provider.providerId(), k -> new ArrayList<>());
        }

        @Override
        public boolean updateProvider(AiProviderAggregate provider) {
            if (!providers.containsKey(provider.providerId())) return false;
            providers.put(provider.providerId(), provider);
            return true;
        }

        @Override
        public boolean deleteProvider(String providerId) {
            modelsByProvider.remove(providerId);
            return providers.remove(providerId) != null;
        }

        @Override
        public AiProviderKeyEntity findKeyById(String providerId, String keyId) {
            return keysByProvider.getOrDefault(providerId, Map.of()).get(keyId);
        }

        @Override
        public void insertKey(AiProviderKeyEntity key) {
            keysByProvider.computeIfAbsent(key.providerId(), k -> new LinkedHashMap<>()).put(key.keyId(), key);
        }

        @Override
        public boolean updateKey(AiProviderKeyEntity key) {
            Map<String, AiProviderKeyEntity> map = keysByProvider.get(key.providerId());
            if (map == null || !map.containsKey(key.keyId())) return false;
            map.put(key.keyId(), key);
            return true;
        }

        @Override
        public boolean updateKeyProbeResult(
            String providerId,
            String keyId,
            boolean ok,
            Integer httpStatus,
            Integer latencyMs,
            String error,
            Instant probedAt
        ) {
            AiProviderKeyEntity existing = findKeyById(providerId, keyId);
            if (existing == null) return false;
            keysByProvider
                .get(providerId)
                .put(
                    keyId,
                    new AiProviderKeyEntity(
                        existing.keyId(),
                        existing.providerId(),
                        existing.label(),
                        existing.apiKeyCiphertext(),
                        existing.keyMask(),
                        existing.weight(),
                        existing.status(),
                        ok,
                        httpStatus,
                        latencyMs,
                        error,
                        probedAt,
                        existing.createdAt(),
                        probedAt
                    )
                );
            return true;
        }

        @Override
        public boolean deleteKey(String providerId, String keyId) {
            Map<String, AiProviderKeyEntity> map = keysByProvider.get(providerId);
            return map != null && map.remove(keyId) != null;
        }

        @Override
        public int deleteKeysByProviderId(String providerId) {
            Map<String, AiProviderKeyEntity> removed = keysByProvider.remove(providerId);
            return removed == null ? 0 : removed.size();
        }

        @Override
        public List<AiProviderModelEntity> findModelsByProviderId(String providerId) {
            return List.copyOf(modelsByProvider.getOrDefault(providerId, List.of()));
        }

        @Override
        public void replaceProviderModels(String providerId, List<AiProviderModelEntity> models, Instant syncedAt, boolean updateSyncedAt) {
            modelsByProvider.put(providerId, new ArrayList<>(models));
            if (updateSyncedAt) {
                AiProviderAggregate p = providers.get(providerId);
                if (p != null) {
                    providers.put(
                        providerId,
                        new AiProviderAggregate(
                            p.providerId(),
                            p.name(),
                            p.presetCode(),
                            p.protocol(),
                            p.baseUrl(),
                            p.egressProxyUrl(),
                            p.connectTimeoutMs(),
                            p.readTimeoutMs(),
                            p.status(),
                            p.remark(),
                            p.extraHeaders(),
                            p.endpointPaths(),
                            p.compatOptions(),
                            syncedAt,
                            p.createdAt(),
                            syncedAt,
                            p.keys(),
                            models
                        )
                    );
                }
            }
        }

        @Override
        public int deleteModelsByProviderId(String providerId) {
            List<AiProviderModelEntity> removed = modelsByProvider.remove(providerId);
            return removed == null ? 0 : removed.size();
        }

        @Override
        public int restoreExhaustedKeysByProviderIds(List<String> providerIds, Instant now) {
            int count = 0;
            if (providerIds == null) return 0;
            for (String pid : providerIds) {
                Map<String, AiProviderKeyEntity> map = keysByProvider.get(pid);
                if (map == null) continue;
                for (Map.Entry<String, AiProviderKeyEntity> entry : map.entrySet()) {
                    AiProviderKeyEntity k = entry.getValue();
                    if (k.status() == AiKeyStatus.EXHAUSTED) {
                        entry.setValue(
                            new AiProviderKeyEntity(
                                k.keyId(),
                                k.providerId(),
                                k.label(),
                                k.apiKeyCiphertext(),
                                k.keyMask(),
                                k.weight(),
                                AiKeyStatus.ACTIVE,
                                k.lastProbeOk(),
                                k.lastProbeHttpStatus(),
                                k.lastProbeLatencyMs(),
                                k.lastProbeError(),
                                k.lastProbeAt(),
                                k.createdAt(),
                                now
                            )
                        );
                        count++;
                    }
                }
            }
            return count;
        }

        @Override
        public int restoreAllExhaustedKeys(Instant now) {
            return restoreExhaustedKeysByProviderIds(new ArrayList<>(keysByProvider.keySet()), now);
        }

        @Override
        public int countEnabledRouteTargetsByProvider(String providerId) {
            int count = 0;
            for (List<AiRouteTargetEntity> list : targetsByCap.values()) {
                for (AiRouteTargetEntity t : list) {
                    if (t.enabled() && providerId.equals(t.providerId())) count++;
                }
            }
            return count;
        }

        @Override
        public int deleteDisabledRouteTargetsByProvider(String providerId) {
            int removed = 0;
            for (Map.Entry<AiCapability, List<AiRouteTargetEntity>> entry : targetsByCap.entrySet()) {
                int before = entry.getValue().size();
                entry.getValue().removeIf(t -> !t.enabled() && providerId.equals(t.providerId()));
                removed += before - entry.getValue().size();
            }
            return removed;
        }

        @Override
        public List<AiRoutingPolicyEntity> findAllRoutingPoliciesWithTargets() {
            return policies.keySet().stream().map(this::findRoutingPolicyWithTargets).toList();
        }

        @Override
        public AiRoutingPolicyEntity findRoutingPolicyWithTargets(AiCapability capability) {
            AiRoutingPolicyEntity p = policies.get(capability);
            if (p == null) return null;
            List<AiRouteTargetEntity> ts = List.copyOf(targetsByCap.getOrDefault(capability, List.of()));
            return new AiRoutingPolicyEntity(
                p.capability(),
                p.strategy(),
                p.maxAttempts(),
                p.firstTokenTimeoutMs(),
                p.fallbackToEnv(),
                p.cbFailureThreshold(),
                p.cbCooldownSeconds(),
                p.revision(),
                p.updatedAt(),
                ts
            );
        }

        @Override
        public void upsertRoutingPolicy(AiRoutingPolicyEntity policy) {
            policies.put(policy.capability(), policy);
        }

        @Override
        public void replaceRouteTargets(AiCapability capability, List<AiRouteTargetEntity> targets) {
            targetsByCap.put(capability, new ArrayList<>(targets));
        }

        @Override
        public long currentRevision() {
            return revision;
        }

        @Override
        public long bumpGlobalRevision(Instant now) {
            revision++;
            return revision;
        }

        @Override
        public long saveRoutingPolicyWithTargets(AiRoutingPolicyEntity policy, List<AiRouteTargetEntity> targets, Instant now) {
            revision++;
            AiRoutingPolicyEntity saved = new AiRoutingPolicyEntity(
                policy.capability(),
                policy.strategy(),
                policy.maxAttempts(),
                policy.firstTokenTimeoutMs(),
                policy.fallbackToEnv(),
                policy.cbFailureThreshold(),
                policy.cbCooldownSeconds(),
                revision,
                now,
                targets
            );
            policies.put(policy.capability(), saved);
            targetsByCap.put(policy.capability(), new ArrayList<>(targets));
            return revision;
        }
    }

    private static final class StubAccessService implements IAccessService {

        final List<String> auditDetails = new ArrayList<>();

        @Override
        public boolean isAdmin(String userId) {
            return ADMIN_USER.equals(userId);
        }

        @Override
        public void requireAdmin(String userId) {
            if (userId == null || userId.isBlank()) {
                throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
            }
            if (!ADMIN_USER.equals(userId)) {
                throw new AppException(ResponseCode.AUTH_FORBIDDEN);
            }
        }

        @Override
        public void audit(String actor, String action, String target, String merchantId, String detail) {
            auditDetails.add(action + "|" + target + "|" + detail);
        }

        @Override
        public void requireMember(String userId, String merchantId, boolean ownerOnly) {}

        @Override
        public List<MembershipVO> memberships(String userId) {
            return List.of();
        }

        @Override
        public List<MembershipVO> members(String actor, String merchantId) {
            return List.of();
        }

        @Override
        public void grantInitialOwner(String merchantId, String userId, String applicationId) {}

        @Override
        public void bootstrapAdmin(String userId) {}

        @Override
        public InvitationVO invite(String actor, String merchantId, String username) {
            return null;
        }

        @Override
        public void accept(String actor, String invitationId) {}

        @Override
        public List<InvitationVO> invitations(String actor, int page, int size) {
            return List.of();
        }

        @Override
        public void revoke(String actor, String merchantId, String targetUserId) {}

        @Override
        public void requirePermission(String actor, String merchantId, String permission) {}

        @Override
        public Set<String> permissions(String actor, String merchantId) {
            return Set.of();
        }

        @Override
        public Map<String, Set<String>> workspacePermissions(String actor, List<MembershipVO> memberships) {
            return Map.of();
        }

        @Override
        public AuditLogPageVO adminAuditLogs(
            String actor,
            String merchantId,
            String action,
            String targetId,
            Instant from,
            Instant to,
            String cursor,
            int size
        ) {
            return null;
        }

        @Override
        public AuditLogPageVO merchantAuditLogs(
            String actor,
            String merchantId,
            String action,
            String targetId,
            Instant from,
            Instant to,
            String cursor,
            int size
        ) {
            return null;
        }
    }
}
