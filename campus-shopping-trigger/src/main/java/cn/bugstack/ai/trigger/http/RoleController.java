package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.*;
import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.api.IRoleApi;
import cn.bugstack.ai.api.dto.PermissionResponseDTO;
import cn.bugstack.ai.api.dto.RoleAssignmentRequestDTO;
import cn.bugstack.ai.api.dto.RoleRequestDTO;
import cn.bugstack.ai.api.dto.RoleResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantRoleVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IRoleService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.*;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.*;

/** 自定义角色管理入口：请求不能传任意 permissions 之外的权限事实。 */
@Slf4j
@RestController
@RequestMapping("/api/v1/merchants/{merchantId}/rbac")
public class RoleController implements IRoleApi {

    @Resource
    private IRoleService roleService;

    @Resource
    private IAccessService authorization;

    @Override
    @GetMapping("/permissions")
    public Response<List<PermissionResponseDTO>> permissions(@PathVariable("merchantId") String merchantId, Principal principal) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            authorization.requirePermission(actor, scopedMerchantId, MerchantPermissions.ROLE_MANAGE);
            return MerchantPermissions.LABELS.entrySet()
                .stream()
                .sorted(Map.Entry.comparingByKey())
                .map(e -> PermissionResponseDTO.builder().code(e.getKey()).label(e.getValue()).grantable(MerchantPermissions.isGrantable(e.getKey())).build())
                .toList();
        });
    }

    @Override
    @GetMapping("/roles")
    public Response<List<RoleResponseDTO>> roles(@PathVariable("merchantId") String merchantId, Principal principal) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            List<MerchantRoleVO> list = roleService.roles(actor, scopedMerchantId);
            return list == null ? List.of() : list.stream().filter(Objects::nonNull).map(this::view).toList();
        });
    }

    @Override
    @PostMapping("/roles")
    public Response<RoleResponseDTO> createRole(@PathVariable("merchantId") String merchantId, @RequestBody RoleRequestDTO request, Principal principal) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            return view(
                roleService.saveRole(
                    actor,
                    scopedMerchantId,
                    null,
                    request == null ? null : request.getName(),
                    request == null ? null : request.getPermissions()
                )
            );
        });
    }

    @Override
    @PutMapping("/roles/{code}")
    public Response<RoleResponseDTO> updateRole(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("code") String code,
        @RequestBody RoleRequestDTO request,
        Principal principal
    ) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            return view(
                roleService.saveRole(
                    actor,
                    scopedMerchantId,
                    code == null ? "" : code,
                    request == null ? null : request.getName(),
                    request == null ? null : request.getPermissions()
                )
            );
        });
    }

    @Override
    @DeleteMapping("/roles/{code}")
    public Response<Void> deleteRole(@PathVariable("merchantId") String merchantId, @PathVariable("code") String code, Principal principal) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            roleService.deleteRole(actor, scopedMerchantId, code);
            return null;
        });
    }

    @Override
    @PutMapping("/members/{userId}/role")
    public Response<Void> assign(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("userId") String userId,
        @RequestBody RoleAssignmentRequestDTO request,
        Principal principal
    ) {
        return exec(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            roleService.assignRole(actor, scopedMerchantId, userId, request == null ? null : request.getRoleCode());
            return null;
        });
    }

    private RoleResponseDTO view(MerchantRoleVO role) {
        Set<String> safePermissions =
            role.permissions() == null ? Set.of() : role.permissions().stream().filter(Objects::nonNull).collect(Collectors.toUnmodifiableSet());
        return RoleResponseDTO.builder().code(role.code()).name(role.name()).permissions(safePermissions).builtin(role.builtin()).build();
    }

    private static String trustedActor(Principal principal) {
        String actor = actor(principal);
        require(!actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        String normalized = actor.strip();
        require(normalized.length() <= 64, ResponseCode.AUTH_UNAUTHENTICATED);
        return normalized;
    }

    private static String cleanMerchantId(String merchantId) {
        require(merchantId != null && !merchantId.isBlank() && !hasControlChar(merchantId), ResponseCode.AUTH_FORBIDDEN);
        String normalized = merchantId.strip();
        require(normalized.length() <= 64, ResponseCode.AUTH_FORBIDDEN);
        return normalized;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private <T> Response<T> exec(Supplier<T> job) {
        try {
            return ApiResponses.success(job.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
