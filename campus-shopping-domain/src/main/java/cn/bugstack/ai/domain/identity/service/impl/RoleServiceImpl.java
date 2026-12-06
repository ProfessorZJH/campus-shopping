package cn.bugstack.ai.domain.identity.service.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipStatusEnumVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissionEnumVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantRoleVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IRoleService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 商户角色治理领域服务。
 * 只有经营者可执行角色管理；动态角色码必须留在数据库，不能硬编码成枚举。
 * 角色权限更新后，下一次授权检查必须使用数据库实时权限，而不是会话缓存。
 */
@Service
public class RoleServiceImpl implements IRoleService {

    private final IRoleRepository roles;
    private final IAccessRepository members;
    private final IAccessService access;

    public RoleServiceImpl(IRoleRepository roles, IAccessRepository members, IAccessService access) {
        this.roles = roles;
        this.members = members;
        this.access = access;
    }

    @Override
    public List<MerchantRoleVO> roles(String actor, String merchantId) {
        requireActorAndMerchant(actor, merchantId);
        access.requirePermission(actor, merchantId, MerchantPermissions.ROLE_MANAGE);
        List<MerchantRoleVO> result = new ArrayList<>();
        result.add(new MerchantRoleVO("OWNER", "经营者", MerchantPermissions.OWNER, true));
        result.add(new MerchantRoleVO("CLERK", "店员", MerchantPermissions.CLERK, true));
        List<MerchantRoleVO> custom = roles.customRoles(merchantId);
        if (custom != null) {
            for (MerchantRoleVO role : custom) {
                if (role == null || role.builtin() || role.code() == null || isBuiltinRoleCode(role.code())) {
                    continue;
                }
                result.add(new MerchantRoleVO(role.code(), role.name(), sanitizeCustomPermissions(role.permissions()), false));
            }
        }
        return List.copyOf(result);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public MerchantRoleVO saveRole(String actor, String merchantId, String code, String name, Set<String> requested) {
        requireActorAndMerchant(actor, merchantId);
        access.requirePermission(actor, merchantId, MerchantPermissions.ROLE_MANAGE);
        boolean creating = code == null;
        if (!creating) {
            require(!hasControlChar(code), ResponseCode.ILLEGAL_PARAMETER);
            require(!isBuiltinRoleCode(code), ResponseCode.AUTH_FORBIDDEN);
            require(code.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
        }
        require(name != null && !hasControlChar(name), ResponseCode.ILLEGAL_PARAMETER);
        String label = Checks.text(name, "角色名称", 40);
        Set<String> permissions = MerchantPermissionEnumVO.validateGrant(requested);
        require(permissions.stream().noneMatch(MerchantPermissions.PROTECTED::contains), ResponseCode.AUTH_FORBIDDEN);
        String roleCode = creating ? "R" + UUID.randomUUID().toString().replace("-", "").substring(0, 12) : code;
        require(roleCode.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
        if (creating) {
            roles.createRole(merchantId, roleCode, label, permissions);
        } else {
            MerchantRoleVO existing = roles.customRole(merchantId, roleCode, true);
            require(existing != null && !existing.builtin() && roleCode.equals(existing.code()), ResponseCode.NOT_FOUND);
            roles.updateRole(merchantId, roleCode, label, permissions);
        }
        access.audit(actor, creating ? "ROLE_CREATED" : "ROLE_CHANGED", roleCode, merchantId, label);
        return new MerchantRoleVO(roleCode, label, permissions, false);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public void deleteRole(String actor, String merchantId, String code) {
        requireActorAndMerchant(actor, merchantId);
        access.requirePermission(actor, merchantId, MerchantPermissions.ROLE_MANAGE);
        require(code != null && !hasControlChar(code), ResponseCode.ILLEGAL_PARAMETER);
        require(!isBuiltinRoleCode(code), ResponseCode.AUTH_FORBIDDEN);
        require(code.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
        MerchantRoleVO existing = roles.customRole(merchantId, code, true);
        require(existing != null && !existing.builtin() && code.equals(existing.code()), ResponseCode.NOT_FOUND);
        require(roles.countRoleMembers(merchantId, code) == 0, ResponseCode.STATE_CONFLICT);
        roles.deleteRole(merchantId, code);
        access.audit(actor, "ROLE_DELETED", code, merchantId, "删除未分配的角色");
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public void assignRole(String actor, String merchantId, String targetUserId, String roleCode) {
        requireActorAndMerchant(actor, merchantId);
        access.requirePermission(actor, merchantId, MerchantPermissions.ROLE_MANAGE);
        require(targetUserId != null && !targetUserId.isBlank() && !hasControlChar(targetUserId), ResponseCode.ILLEGAL_PARAMETER);
        require(!actor.equals(targetUserId), ResponseCode.AUTH_FORBIDDEN);
        require(roleCode != null && !roleCode.isBlank() && !hasControlChar(roleCode), ResponseCode.ILLEGAL_PARAMETER);
        require(!"OWNER".equalsIgnoreCase(roleCode.strip()), ResponseCode.AUTH_FORBIDDEN);
        if (!"CLERK".equals(roleCode)) {
            require(roleCode.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
            MerchantRoleVO custom = roles.customRole(merchantId, roleCode, true);
            require(custom != null && !custom.builtin() && roleCode.equals(custom.code()), ResponseCode.NOT_FOUND);
        }
        MembershipVO member = members.member(targetUserId, merchantId, true);
        require(
            member != null &&
                targetUserId.equals(member.userId()) &&
                merchantId.equals(member.merchantId()) &&
                member.state() == MembershipStatusEnumVO.ACTIVE &&
                !"OWNER".equals(member.role()),
            ResponseCode.AUTH_FORBIDDEN
        );
        roles.assignRole(merchantId, targetUserId, roleCode);
        access.audit(actor, "MEMBER_ROLE_CHANGED", targetUserId, merchantId, "设置角色 " + roleCode);
    }

    private static void requireActorAndMerchant(String actor, String merchantId) {
        require(actor != null && !actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        require(merchantId != null && !merchantId.isBlank() && !hasControlChar(merchantId), ResponseCode.AUTH_FORBIDDEN);
    }

    private static boolean isBuiltinRoleCode(String code) {
        String normalized = code.strip();
        return "OWNER".equalsIgnoreCase(normalized) || "CLERK".equalsIgnoreCase(normalized);
    }

    private static Set<String> sanitizeCustomPermissions(Set<String> raw) {
        if (raw == null || raw.isEmpty()) return Set.of();
        Set<String> allowed = new HashSet<>();
        for (String permission : raw) {
            if (permission != null && MerchantPermissions.isGrantable(permission)) {
                allowed.add(permission);
            }
        }
        return Set.copyOf(allowed);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
