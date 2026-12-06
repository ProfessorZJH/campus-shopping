package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.cases.merchant.IMerchantAdmissionCase;
import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.cases.merchant.impl.MerchantAdmissionCaseImpl;
import cn.bugstack.ai.cases.merchant.impl.WorkspaceQueryCaseImpl;
import cn.bugstack.ai.cases.merchant.model.WorkspaceSnapshot;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantRoleVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IRoleService;
import cn.bugstack.ai.domain.identity.service.impl.RoleServiceImpl;
import cn.bugstack.ai.domain.merchant.adapter.port.IStoreImagePort;
import cn.bugstack.ai.domain.merchant.adapter.repository.IMerchantApplicationRepository;
import cn.bugstack.ai.domain.merchant.adapter.repository.IMerchantRepository;
import cn.bugstack.ai.domain.merchant.model.aggregate.MerchantApplicationAggregate;
import cn.bugstack.ai.domain.merchant.model.entity.AdmissionCommandEntity;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantApplicationStatusEnumVO;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantApplicationService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.merchant.service.MerchantApplicationServiceImpl;
import cn.bugstack.ai.domain.merchant.service.impl.MerchantServiceImpl;
import cn.bugstack.ai.trigger.http.MerchantApplicationController;
import cn.bugstack.ai.trigger.http.RoleController;
import cn.bugstack.ai.trigger.http.WorkspaceController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * Wave 4 Track 4C 加固测试：商户入驻状态机与控制字符边界、自定义角色 RBAC 治理与租户隔离、工作台查询收口。
 */
class MerchantAdmissionAndRbacHardeningTest {

    private static final String CUSTOM_ROLE = "R0123456789ab";
    private static final List<String> CONTROL_SAMPLES = List.of("正常\r\n注入", "前置\0空字节", "\u0085C1控制", "尾随\u009f控制", "制表\t字符", "\r\n");
    private final ObjectMapper mapper = new ObjectMapper();

    private static AdmissionCommandEntity validAdmission() {
        return new AdmissionCommandEntity("校园文具店", "stationery", "张三", "13800000000", "图书馆一层店", "图书馆东门");
    }

    private static MerchantVO merchant(String id, String applicationId, String status) {
        return new MerchantVO(id, applicationId, "校园文具店", "stationery", status, "s-" + id, "图书馆一层店", "图书馆东门", "简介", "08:00-20:00", "");
    }

    private static void assertCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    // ----------------------------------------------------------------
    // 1. 商户入驻生命周期、状态机与控制字符拒绝
    // ----------------------------------------------------------------

    @Test
    void admissionSubmissionRejectsControlCharsBeforeStripAcrossAllFieldsAndIdempotencyKey() {
        var repo = mock(IMerchantApplicationRepository.class);
        var merchants = mock(IMerchantRepository.class);
        var service = new MerchantApplicationServiceImpl(repo, merchants);

        for (String bad : CONTROL_SAMPLES) {
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity(bad, "stationery", "张三", "13800000000", "一号店", "东门")
                    )
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity("校园店", bad, "张三", "13800000000", "一号店", "东门")
                    )
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity("校园店", "stationery", bad, "13800000000", "一号店", "东门")
                    )
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity("校园店", "stationery", "张三", bad, "一号店", "东门")
                    )
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity("校园店", "stationery", "张三", "13800000000", bad, "东门")
                    )
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () ->
                    MerchantApplicationAggregate.submitDetailed(
                        "a1",
                        "u1",
                        new AdmissionCommandEntity("校园店", "stationery", "张三", "13800000000", "一号店", bad)
                    )
            );
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.submitDetailed("u1", validAdmission(), bad));
        }

        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> MerchantApplicationAggregate.submitDetailed("a1", "u1", null));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.submitDetailed("u1", validAdmission(), "k".repeat(65)));
        verifyNoInteractions(repo, merchants);
    }

    @Test
    void storeProfileAndAdminReasonsRejectControlCharsBeforeLockOrWrite() {
        var merchantRepo = mock(IMerchantRepository.class);
        var images = mock(IStoreImagePort.class);
        var merchantService = new MerchantServiceImpl(merchantRepo, images);

        for (String bad : CONTROL_SAMPLES) {
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", bad, "门店", "东门", "简介", "09:00-18:00", "/media/a.png")
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", "店名", bad, "东门", "简介", "09:00-18:00", "/media/a.png")
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", "店名", "门店", bad, "简介", "09:00-18:00", "/media/a.png")
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", "店名", "门店", "东门", bad, "09:00-18:00", "/media/a.png")
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", "店名", "门店", "东门", "简介", bad, "/media/a.png")
            );
            assertCode(
                ResponseCode.ILLEGAL_PARAMETER,
                () -> merchantService.updateProfile("m1", "店名", "门店", "东门", "简介", "09:00-18:00", bad)
            );
        }
        verifyNoInteractions(merchantRepo, images);

        var appRepo = mock(IMerchantApplicationRepository.class);
        var appService = new MerchantApplicationServiceImpl(appRepo, merchantRepo);
        var access = mock(IAccessService.class);
        var admission = new MerchantAdmissionCaseImpl(appService, merchantService, access);

        for (String bad : CONTROL_SAMPLES) {
            MerchantApplicationAggregate pending = MerchantApplicationAggregate.submitDetailed("app-1", "applicant", validAdmission());
            when(appRepo.lock("app-1")).thenReturn(pending);
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> admission.reject("admin", "app-1", bad));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> admission.setActive("admin", "m1", false, bad));
        }
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> admission.setActive("admin", "m1", false, "   "));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> admission.setActive("admin", "m1", false, "x".repeat(501)));
        verify(appRepo, never()).saveReview(any());
        verify(merchantRepo, never()).setStatus(anyString(), anyString());
        verify(access, never()).audit(anyString(), anyString(), anyString(), any(), anyString());
    }

    @Test
    void admissionStateMachineEnforcesTerminalImmutabilityIdempotentReplayAndAtomicApproval() {
        var appRepo = mock(IMerchantApplicationRepository.class);
        var merchantRepo = mock(IMerchantRepository.class);
        var appService = new MerchantApplicationServiceImpl(appRepo, merchantRepo);
        var merchantService = new MerchantServiceImpl(merchantRepo, mock(IStoreImagePort.class));
        var access = mock(IAccessService.class);
        var admission = new MerchantAdmissionCaseImpl(appService, merchantService, access);

        // 1. 首次审核通过：原子创建商户 + 授予申请人 OWNER + 记录审计日志
        MerchantApplicationAggregate submitted = MerchantApplicationAggregate.submitDetailed("app-1", "student-1", validAdmission());
        when(appRepo.lock("app-1")).thenReturn(submitted);
        MerchantVO opened = admission.approve("admin-1", "app-1");
        assertNotNull(opened);
        assertEquals("app-1", opened.applicationId());
        assertEquals(MerchantApplicationStatusEnumVO.APPROVED, submitted.getStatus());
        verify(appRepo).saveReview(submitted);
        verify(merchantRepo).save(opened);
        verify(access).grantInitialOwner(opened.id(), "student-1", "app-1");
        verify(access).audit("admin-1", "MERCHANT_APPROVED", "app-1", opened.id(), "审核通过并原子开通");

        // 2. 已通过申请的幂等重放返回完全一致的已开通商户，不重复写库
        when(merchantRepo.find(opened.id(), false)).thenReturn(opened);
        MerchantVO replayed = appService.approveAndOpen("app-1", "admin-2");
        assertEquals(opened.id(), replayed.id());
        verify(merchantRepo, times(1)).save(any());

        // 3. 终态 APPROVED 不能反转为 REJECTED
        assertCode(ResponseCode.MERCHANT_ALREADY_REVIEWED, () -> admission.reject("admin-2", "app-1", "事后反悔"));

        // 4. 终态 REJECTED 不能反转为 APPROVED（即使老记录资料不完整也必须返回已审核冲突）或再次 REJECTED
        MerchantApplicationAggregate rejectedLegacy = MerchantApplicationAggregate.restoreDetailed(
            "app-2",
            "student-2",
            "老店",
            MerchantApplicationStatusEnumVO.REJECTED,
            "admin-1",
            "资质不符",
            null,
            null,
            1L
        );
        when(appRepo.lock("app-2")).thenReturn(rejectedLegacy);
        assertCode(ResponseCode.MERCHANT_ALREADY_REVIEWED, () -> admission.approve("admin-2", "app-2"));
        assertCode(ResponseCode.MERCHANT_ALREADY_REVIEWED, () -> admission.reject("admin-2", "app-2", "重复驳回"));

        // 5. 申请人不能自审自己
        MerchantApplicationAggregate selfApp = MerchantApplicationAggregate.submitDetailed("app-3", "admin-1", validAdmission());
        when(appRepo.lock("app-3")).thenReturn(selfApp);
        assertCode(ResponseCode.MERCHANT_SELF_REVIEW_FORBIDDEN, () -> admission.approve("admin-1", "app-3"));
        assertCode(ResponseCode.MERCHANT_SELF_REVIEW_FORBIDDEN, () -> admission.reject("admin-1", "app-3", "自驳"));

        // 6. 同用户同幂等键重复提交：一致载荷返回同一申请，不同载荷返回 M0001
        MerchantApplicationAggregate existing = MerchantApplicationAggregate.submitDetailed("app-dup", "u1", validAdmission());
        when(appRepo.findByApplicantAndRequestKey("u1", "idem-1")).thenReturn(Optional.of(existing));
        MerchantApplicationAggregate dup = appService.submitDetailed(" u1 ", validAdmission(), " idem-1 ");
        assertEquals("app-dup", dup.getApplicationId());
        assertCode(
            ResponseCode.MERCHANT_REQUEST_CONFLICT,
            () ->
                appService.submitDetailed(
                    "u1",
                    new AdmissionCommandEntity("另一家店", "stationery", "张三", "13800000000", "图书馆一层店", "图书馆东门"),
                    "idem-1"
                )
        );
    }

    @Test
    void adminReviewAndMerchantStateEnforceRequireAdminBeforeParameterValidation() throws Exception {
        var admission = mock(IMerchantAdmissionCase.class);
        var access = mock(IAccessService.class);
        var controller = new MerchantApplicationController();
        ReflectionTestUtils.setField(controller, "admission", admission);
        ReflectionTestUtils.setField(controller, "access", access);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("buyer-1");

        // 未登录访问管理员审核/停用接口（即使请求体缺失必填字段），先返回 A0004
        mvc.perform(post("/api/v1/admin/merchant-applications/app-1/review").contentType(MediaType.APPLICATION_JSON).content("{}"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0004"));
        mvc.perform(post("/api/v1/admin/merchants/m1/state").contentType(MediaType.APPLICATION_JSON).content("{}"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0004"));

        // 非管理员携带非法空参数，仍必须先被 requireAdmin 拦截为 A0006
        mvc.perform(
            post("/api/v1/admin/merchant-applications/app-1/review")
                .principal(() -> "buyer-1")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{}")
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0006"));
        mvc.perform(
            post("/api/v1/admin/merchants/m1/state")
                .principal(() -> "buyer-1")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{}")
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0006"));

        verifyNoInteractions(admission);

        // 管理员携带空白主体同样按未认证拦截
        mvc.perform(
            post("/api/v1/admin/merchants/m1/state")
                .principal(() -> "   ")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"active\":false,\"reason\":\"违规\"}")
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0004"));
    }

    // ----------------------------------------------------------------
    // 2. 自定义角色 RBAC 治理不变量、内置不可变与跨商户隔离
    // ----------------------------------------------------------------

    @Test
    void builtinRolesAreStrictlyImmutableAndProtectedPermissionsAreNeverGrantable() {
        var roleRepo = mock(IRoleRepository.class);
        var memberRepo = mock(IAccessRepository.class);
        var access = mock(IAccessService.class);
        var service = new RoleServiceImpl(roleRepo, memberRepo, access);

        // 内置角色不可重命名、不可修改权限、不可删除、不可通过 RBAC 授予 OWNER
        for (String builtin : List.of("OWNER", "CLERK", "owner", "clerk", " OWNER ", " CLERK ")) {
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.saveRole("owner", "m1", builtin, "篡改名称", Set.of("product.read")));
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.deleteRole("owner", "m1", builtin));
        }
        for (String ownerVariant : List.of("OWNER", "owner", " OWNER ")) {
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.assignRole("owner", "m1", "clerk-1", ownerVariant));
        }

        // 受保护治理权限永不可授予自定义角色
        for (String protectedPerm : MerchantPermissions.PROTECTED) {
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.saveRole("owner", "m1", null, "越权", Set.of("product.read", protectedPerm)));
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.saveRole("owner", "m1", CUSTOM_ROLE, "越权更新", Set.of("product.read", protectedPerm)));
        }

        // 写权限必须携带对应读权限；缺失前置读权限必须拒绝
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "写商品", Set.of("product.write")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "补货", Set.of("stock.replenish")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "备货", Set.of("order.prepare")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "核销", Set.of("pickup.verify")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "统计", Set.of("dashboard.read")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "审售后", Set.of("aftersale.review")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "管知识", Set.of("knowledge.manage")));

        // 角色名/编码控制字符、空值、超长及空 actor/merchantId 全链路 fail-closed
        for (String bad : CONTROL_SAMPLES) {
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, bad, Set.of("product.read")));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", bad, "正常名", Set.of("product.read")));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.deleteRole("owner", "m1", bad));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.assignRole("owner", "m1", "clerk-1", bad));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.assignRole("owner", "m1", bad, "CLERK"));
        }
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", null, "名".repeat(41), Set.of("product.read")));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.saveRole("owner", "m1", "   ", "空白更新码", Set.of("product.read")));
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> service.roles(null, "m1"));
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> service.roles("   ", "m1"));
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> service.roles("owner\n", "m1"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.roles("owner", null));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.roles("owner", "  "));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.roles("owner", "m1\r\n"));

        verifyNoInteractions(roleRepo, memberRepo);
    }

    @Test
    void customRolesEnforceStrictMerchantTenantIsolationAndSanitizeReadProjection() {
        var roleRepo = mock(IRoleRepository.class);
        var memberRepo = mock(IAccessRepository.class);
        var access = mock(IAccessService.class);
        var service = new RoleServiceImpl(roleRepo, memberRepo, access);

        MerchantRoleVO m1Role = new MerchantRoleVO(CUSTOM_ROLE, "商品专员", Set.of("product.read", "product.write"), false);
        when(roleRepo.customRole("m1", CUSTOM_ROLE, true)).thenReturn(m1Role);
        when(roleRepo.customRole("m2", CUSTOM_ROLE, true)).thenReturn(null);

        // m1 的自定义角色绝不可在 m2 内编辑、删除或分配
        assertCode(ResponseCode.NOT_FOUND, () -> service.saveRole("owner", "m2", CUSTOM_ROLE, "跨店修改", Set.of("product.read")));
        assertCode(ResponseCode.NOT_FOUND, () -> service.deleteRole("owner", "m2", CUSTOM_ROLE));
        assertCode(ResponseCode.NOT_FOUND, () -> service.assignRole("owner", "m2", "clerk-2", CUSTOM_ROLE));
        verify(roleRepo, never()).updateRole(anyString(), anyString(), anyString(), anySet());
        verify(roleRepo, never()).deleteRole(anyString(), anyString());
        verify(roleRepo, never()).assignRole(anyString(), anyString(), anyString());

        // 不可篡改自己、已撤销成员或 OWNER 成员角色
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.assignRole("owner", "m1", "owner", "CLERK"));
        when(memberRepo.member("revoked-u", "m1", true)).thenReturn(new MembershipVO("m1", "revoked-u", "CLERK", "REVOKED"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.assignRole("owner", "m1", "revoked-u", CUSTOM_ROLE));
        when(memberRepo.member("other-owner", "m1", true)).thenReturn(new MembershipVO("m1", "other-owner", "OWNER", "ACTIVE"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.assignRole("owner", "m1", "other-owner", CUSTOM_ROLE));
        when(memberRepo.member("clerk-1", "m1", true)).thenReturn(new MembershipVO("m2", "clerk-1", "CLERK", "ACTIVE"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> service.assignRole("owner", "m1", "clerk-1", CUSTOM_ROLE));

        // 读取列表时纵深过滤受保护权限与伪造内置角色
        when(roleRepo.customRoles("m1")).thenReturn(
            Arrays.asList(
                null,
                new MerchantRoleVO("OWNER", "伪造经营者", Set.of("role.manage"), false),
                new MerchantRoleVO(CUSTOM_ROLE, "脏数据角色", Set.of("product.read", "role.manage", "team.manage", "store.manage"), false)
            )
        );
        List<MerchantRoleVO> listed = service.roles("owner", "m1");
        assertEquals(3, listed.size());
        assertEquals(Set.of("product.read"), listed.get(2).permissions());
    }

    @Test
    void roleControllerEnforcesAuthBeforeValidationAndBlocksBuiltinMutationOverHttp() throws Exception {
        var roleRepo = mock(IRoleRepository.class);
        var memberRepo = mock(IAccessRepository.class);
        var access = mock(IAccessService.class);
        IRoleService roleService = new RoleServiceImpl(roleRepo, memberRepo, access);
        var controller = new RoleController();
        ReflectionTestUtils.setField(controller, "roleService", roleService);
        ReflectionTestUtils.setField(controller, "authorization", access);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("clerk", "m1", MerchantPermissions.ROLE_MANAGE);

        // 未授权调用者即使 roleCode 为 null，也先返回 A0006
        mvc.perform(
            put("/api/v1/merchants/m1/rbac/members/u2/role")
                .principal(() -> "clerk")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"roleCode\":null}")
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0006"));

        // 内置角色编辑/删除返回 A0006
        byte[] validRoleJson = mapper.writeValueAsBytes(Map.of("name", "尝试覆盖", "permissions", List.of("product.read")));
        mvc.perform(
            put("/api/v1/merchants/m1/rbac/roles/OWNER")
                .principal(() -> "owner")
                .contentType(MediaType.APPLICATION_JSON)
                .content(validRoleJson)
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0006"));
        mvc.perform(delete("/api/v1/merchants/m1/rbac/roles/CLERK").principal(() -> "owner"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("A0006"));

        // PUT /roles/{空白} 绝不退化为创建角色
        mvc.perform(
            put("/api/v1/merchants/m1/rbac/roles/   ")
                .principal(() -> "owner")
                .contentType(MediaType.APPLICATION_JSON)
                .content(validRoleJson)
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0002"));

        verify(roleRepo, never()).createRole(anyString(), anyString(), anyString(), anySet());
        verify(roleRepo, never()).updateRole(anyString(), anyString(), anyString(), anySet());
        verify(roleRepo, never()).deleteRole(anyString(), anyString());
    }

    // ----------------------------------------------------------------
    // 3. 工作台查询与控制器隔离：停用/未登录/空集/撤销权限剥离/跨用户邀请过滤
    // ----------------------------------------------------------------

    @Test
    void workspaceQueryEnforcesAuthDisabledNullSafetyStrippedMerchantMatchingAndRevokedIsolation() {
        var access = mock(IAccessService.class);
        var merchants = mock(IMerchantService.class);
        var query = new WorkspaceQueryCaseImpl(access, merchants);

        // 1. 未认证或含控制字符 actor fail-closed
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> query.workspace(null));
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> query.workspace("  "));
        assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> query.workspace("u1\r\n"));
        verifyNoInteractions(access, merchants);

        // 2. 停用账号在 memberships 阶段即被拦截为 A0003，不触发商户查询
        when(access.memberships("disabled")).thenThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED));
        assertCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> query.workspace("disabled"));
        verifyNoInteractions(merchants);

        // 3. null 或空成员关系安全返回空快照并保留平台管理员标识
        when(access.memberships("admin-only")).thenReturn(null);
        when(access.isAdmin("admin-only")).thenReturn(true);
        WorkspaceSnapshot emptySnap = query.workspace("admin-only");
        assertTrue(emptySnap.platformAdmin());
        assertTrue(emptySnap.memberships().isEmpty());
        assertTrue(emptySnap.merchants().isEmpty());
        assertTrue(emptySnap.merchantPermissions().isEmpty());
        verifyNoInteractions(merchants);

        // 4. 撤销成员、他人的成员与脏权限映射绝不泄露任何写权限；带空格的 merchantId 规范匹配
        List<MembershipVO> mixed = Arrays.asList(
            null,
            new MembershipVO(" m1 ", "u1", "CLERK", "ACTIVE"),
            new MembershipVO("m-revoked", "u1", "OWNER", "REVOKED"),
            new MembershipVO("m-other-user", "u2", "OWNER", "ACTIVE")
        );
        when(access.memberships("u1")).thenReturn(mixed);
        when(access.isAdmin("u1")).thenReturn(false);
        when(merchants.findAll(List.of("m1"))).thenReturn(List.of(merchant("m1", "a1", "ACTIVE")));
        when(access.workspacePermissions(eq("u1"), anyList())).thenReturn(
            Map.of(
                " m1 ",
                Set.of("product.read"),
                "m-revoked",
                Set.of("product.write", "order.prepare", "store.manage"),
                "m-other-user",
                Set.of("role.manage")
            )
        );

        WorkspaceSnapshot snap = query.workspace("u1");
        assertEquals(List.of("m1"), snap.memberships().stream().map(MembershipVO::merchantId).toList());
        assertEquals(List.of("m1"), snap.merchants().stream().map(MerchantVO::id).toList());
        assertEquals(Set.of("m1"), snap.merchantPermissions().keySet());
        assertEquals(Set.of("product.read"), snap.merchantPermissions().get("m1"));
        assertFalse(snap.merchantPermissions().containsKey("m-revoked"));
        assertFalse(snap.merchantPermissions().containsKey("m-other-user"));
    }

    @Test
    void workspaceControllerIsolatesCrossUserInvitationsHandlesNullsAndRejectsInvalidPrincipals() throws Exception {
        var access = mock(IAccessService.class);
        var workspaceQuery = mock(IWorkspaceQueryCase.class);
        var controller = new WorkspaceController();
        ReflectionTestUtils.setField(controller, "access", access);
        ReflectionTestUtils.setField(controller, "workspaceQuery", workspaceQuery);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        // 未登录 / 空白主体拦截
        mvc.perform(get("/api/v1/workspace")).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("A0004"));
        mvc.perform(get("/api/v1/invitations").principal(() -> "  ")).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("A0004"));

        // 空快照安全序列化
        when(workspaceQuery.workspace("u1")).thenReturn(new WorkspaceSnapshot(false, null, null, null));
        mvc.perform(get("/api/v1/workspace").principal(() -> "u1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.memberships").isArray())
            .andExpect(jsonPath("$.data.memberships").isEmpty())
            .andExpect(jsonPath("$.data.merchants").isEmpty());

        // 邀请列表 null 安全 & 零跨用户邀请泄露
        when(access.invitations("u1", 1, 100)).thenReturn(null);
        mvc.perform(get("/api/v1/invitations").principal(() -> "u1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data").isEmpty());

        Instant exp = Instant.parse("2026-12-10T00:00:00Z");
        when(access.invitations("u1", 1, 100)).thenReturn(
            Arrays.asList(
                null,
                new InvitationVO("inv-mine", "m1", "u1", "PENDING", exp),
                new InvitationVO("inv-foreign", "m2", "u2", "PENDING", exp)
            )
        );
        mvc.perform(get("/api/v1/invitations").principal(() -> "u1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.length()").value(1))
            .andExpect(jsonPath("$.data[0].id").value("inv-mine"))
            .andExpect(jsonPath("$.data[0].targetUserId").value("u1"));

        // 成员列表规范化 merchantId 并过滤错店记录
        when(access.members("owner", "m1")).thenReturn(
            Arrays.asList(new MembershipVO("m1", "clerk-1", "CLERK", "ACTIVE"), new MembershipVO("m2", "clerk-2", "CLERK", "ACTIVE"))
        );
        mvc.perform(get("/api/v1/merchants/ m1 /members").principal(() -> "owner"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.length()").value(1))
            .andExpect(jsonPath("$.data[0].merchantId").value("m1"));
    }
}
