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
        String normalizedActor = requireActor(actor);
        String scopedMerchantId = requireMerchantId(merchantId);
        access.requirePermission(normalizedActor, scopedMerchantId, MerchantPermissions.ROLE_MANAGE);
        List<MerchantRoleVO> result = new ArrayList<>();
        result.add(new MerchantRoleVO("OWNER", "经营者", MerchantPermissions.OWNER, true));
        result.add(new MerchantRoleVO("CLERK", "店员", MerchantPermissions.CLERK, true));
        List<MerchantRoleVO> custom = roles.customRoles(scopedMerchantId);
        if (custom != null) {
            for (MerchantRoleVO role : custom) {
                if (
                    role == null ||
                    role.builtin() ||
                    role.code() == null ||
                    role.code().isBlank() ||
                    hasControlChar(role.code()) ||
                    isBuiltinRoleCode(role.code()) ||
                    role.name() == null ||
                    role.name().isBlank() ||
                    hasControlChar(role.name())
                ) {
                    continue;
                }
                result.add(new MerchantRoleVO(role.code().strip(), role.name().strip(), sanitizeCustomPermissions(role.permissions()), false));
            }
        }
        return List.copyOf(result);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public MerchantRoleVO saveRole(String actor, String merchantId, String code, String name, Set<String> requested) {
        String normalizedActor = requireActor(actor);
        String scopedMerchantId = requireMerchantId(merchantId);
        access.requirePermission(normalizedActor, scopedMerchantId, MerchantPermissions.ROLE_MANAGE);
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
            roles.createRole(scopedMerchantId, roleCode, label, permissions);
        } else {
            MerchantRoleVO existing = roles.customRole(scopedMerchantId, roleCode, true);
            require(existing != null && !existing.builtin() && roleCode.equals(existing.code()), ResponseCode.NOT_FOUND);
            roles.updateRole(scopedMerchantId, roleCode, label, permissions);
        }
        access.audit(normalizedActor, creating ? "ROLE_CREATED" : "ROLE_CHANGED", roleCode, scopedMerchantId, label);
        return new MerchantRoleVO(roleCode, label, permissions, false);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public void deleteRole(String actor, String merchantId, String code) {
        String normalizedActor = requireActor(actor);
        String scopedMerchantId = requireMerchantId(merchantId);
        access.requirePermission(normalizedActor, scopedMerchantId, MerchantPermissions.ROLE_MANAGE);
        require(code != null && !hasControlChar(code), ResponseCode.ILLEGAL_PARAMETER);
        require(!isBuiltinRoleCode(code), ResponseCode.AUTH_FORBIDDEN);
        require(code.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
        MerchantRoleVO existing = roles.customRole(scopedMerchantId, code, true);
        require(existing != null && !existing.builtin() && code.equals(existing.code()), ResponseCode.NOT_FOUND);
        require(roles.countRoleMembers(scopedMerchantId, code) == 0, ResponseCode.STATE_CONFLICT);
        roles.deleteRole(scopedMerchantId, code);
        access.audit(normalizedActor, "ROLE_DELETED", code, scopedMerchantId, "删除未分配的角色");
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public void assignRole(String actor, String merchantId, String targetUserId, String roleCode) {
        String normalizedActor = requireActor(actor);
        String scopedMerchantId = requireMerchantId(merchantId);
        access.requirePermission(normalizedActor, scopedMerchantId, MerchantPermissions.ROLE_MANAGE);
        String normalizedTarget = cleanTargetUserId(targetUserId);
        require(!normalizedActor.equals(normalizedTarget), ResponseCode.AUTH_FORBIDDEN);
        require(roleCode != null && !roleCode.isBlank() && !hasControlChar(roleCode), ResponseCode.ILLEGAL_PARAMETER);
        require(!isOwnerRoleCode(roleCode), ResponseCode.AUTH_FORBIDDEN);
        if (!"CLERK".equals(roleCode)) {
            require(roleCode.matches("R[a-f0-9]{12}"), ResponseCode.ILLEGAL_PARAMETER);
            MerchantRoleVO custom = roles.customRole(scopedMerchantId, roleCode, true);
            require(custom != null && !custom.builtin() && roleCode.equals(custom.code()), ResponseCode.NOT_FOUND);
        }
        MembershipVO member = members.member(normalizedTarget, scopedMerchantId, true);
        require(
            member != null &&
                normalizedTarget.equals(member.userId()) &&
                scopedMerchantId.equals(member.merchantId()) &&
                member.state() == MembershipStatusEnumVO.ACTIVE &&
                member.role() != null &&
                !member.role().isBlank() &&
                !isOwnerRoleCode(member.role()),
            ResponseCode.AUTH_FORBIDDEN
        );
        roles.assignRole(scopedMerchantId, normalizedTarget, roleCode);
        access.audit(normalizedActor, "MEMBER_ROLE_CHANGED", normalizedTarget, scopedMerchantId, "设置角色 " + roleCode);
    }

    private static String requireActor(String actor) {
        require(actor != null && !actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        String normalized = actor.strip();
        require(normalized.length() <= 64, ResponseCode.AUTH_UNAUTHENTICATED);
        return normalized;
    }

    private static String requireMerchantId(String merchantId) {
        require(merchantId != null && !merchantId.isBlank() && !hasControlChar(merchantId), ResponseCode.AUTH_FORBIDDEN);
        String normalized = merchantId.strip();
        require(normalized.length() <= 64, ResponseCode.AUTH_FORBIDDEN);
        return normalized;
    }

    private static String cleanTargetUserId(String targetUserId) {
        require(targetUserId != null && !targetUserId.isBlank() && !hasControlChar(targetUserId), ResponseCode.ILLEGAL_PARAMETER);
        String normalized = targetUserId.strip();
        require(normalized.length() <= 64, ResponseCode.ILLEGAL_PARAMETER);
        return normalized;
    }

    private static boolean isOwnerRoleCode(String code) {
        return "OWNER".equalsIgnoreCase(code.strip());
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
