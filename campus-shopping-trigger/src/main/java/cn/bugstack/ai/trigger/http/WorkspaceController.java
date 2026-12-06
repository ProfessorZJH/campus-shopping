package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.*;
import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.api.IWorkspaceApi;
import cn.bugstack.ai.api.dto.InvitationRequestDTO;
import cn.bugstack.ai.api.dto.InvitationResponseDTO;
import cn.bugstack.ai.api.dto.MembershipResponseDTO;
import cn.bugstack.ai.api.dto.MerchantResponseDTO;
import cn.bugstack.ai.api.dto.WorkspaceResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.merchant.IWorkspaceQueryCase;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipStatusEnumVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.*;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.*;

/** HTTP 入口只做协议转换、可信身份提取和响应封装。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class WorkspaceController implements IWorkspaceApi {

    @Resource
    private IAccessService access;

    @Resource
    private IWorkspaceQueryCase workspaceQuery;

    /** 返回当前工作台角色和商户范围。 */
    @Override
    @GetMapping("/workspace")
    public Response<WorkspaceResponseDTO> workspace(Principal principal) {
        return execute(() -> {
            String actor = trustedActor(principal);
            var snapshot = workspaceQuery.workspace(actor);
            List<MembershipVO> safeMemberships =
                snapshot == null || snapshot.memberships() == null
                    ? List.of()
                    : snapshot
                          .memberships()
                          .stream()
                          .filter(
                              item ->
                                  item != null &&
                                  actor.equals(item.userId()) &&
                                  item.state() == MembershipStatusEnumVO.ACTIVE &&
                                  item.merchantId() != null &&
                                  !item.merchantId().isBlank() &&
                                  !hasControlChar(item.merchantId()) &&
                                  item.role() != null &&
                                  !item.role().isBlank() &&
                                  !hasControlChar(item.role())
                          )
                          .toList();
            Set<String> activeMerchantIds = safeMemberships
                .stream()
                .map(item -> item.merchantId().strip())
                .collect(Collectors.toSet());
            var safeMerchants =
                snapshot == null || snapshot.merchants() == null || activeMerchantIds.isEmpty()
                    ? List.<MerchantResponseDTO>of()
                    : snapshot
                          .merchants()
                          .stream()
                          .filter(
                              item ->
                                  item != null &&
                                  item.id() != null &&
                                  !item.id().isBlank() &&
                                  !hasControlChar(item.id()) &&
                                  activeMerchantIds.contains(item.id().strip())
                          )
                          .map(ApiViews::merchant)
                          .toList();
            Map<String, Set<String>> safePermissions = sanitizePermissions(snapshot == null ? null : snapshot.merchantPermissions(), activeMerchantIds);
            return WorkspaceResponseDTO.builder()
                .platformAdmin(snapshot != null && snapshot.platformAdmin())
                .merchantPermissions(safePermissions)
                .memberships(safeMemberships.stream().map(ApiViews::membership).toList())
                .merchants(safeMerchants)
                .build();
        });
    }

    /** Owner 查询本商户成员。 */
    @Override
    @GetMapping("/merchants/{merchantId}/members")
    public Response<List<MembershipResponseDTO>> members(@PathVariable("merchantId") String merchantId, Principal principal) {
        return execute(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            List<MembershipVO> rows = access.members(actor, scopedMerchantId);
            if (rows == null || rows.isEmpty()) return List.of();
            return rows
                .stream()
                .filter(item -> item != null && scopedMerchantId.equals(item.merchantId()))
                .map(ApiViews::membership)
                .toList();
        });
    }

    /** 邀请已注册账号成为店员。 */
    @Override
    @PostMapping("/merchants/{merchantId}/invitations")
    public Response<InvitationResponseDTO> invite(
        @PathVariable("merchantId") String merchantId,
        @RequestBody InvitationRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            if (request == null || (request.getUsername() != null && hasControlChar(request.getUsername()))) {
                access.requireMember(actor, scopedMerchantId, true);
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            return ApiViews.invitation(access.invite(actor, scopedMerchantId, request.getUsername()));
        });
    }

    /** 查看本人收到的邀请。 */
    @Override
    @GetMapping("/invitations")
    public Response<List<InvitationResponseDTO>> invitations(
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "100") int size,
        Principal principal
    ) {
        return execute(() -> {
            String actor = trustedActor(principal);
            List<InvitationVO> rows = access.invitations(actor, page, size);
            if (rows == null || rows.isEmpty()) return List.of();
            return rows
                .stream()
                .filter(item -> item != null && actor.equals(item.targetUserId()))
                .map(ApiViews::invitation)
                .toList();
        });
    }

    /** 接受本人邀请。 */
    @Override
    @PostMapping("/invitations/{id}/accept")
    public Response<Void> accept(@PathVariable("id") String id, Principal principal) {
        return execute(() -> {
            String actor = trustedActor(principal);
            require(id == null || !hasControlChar(id), ResponseCode.ILLEGAL_PARAMETER);
            access.accept(actor, id == null ? null : id.strip());
            return null;
        });
    }

    /** 撤销本商户店员，后续请求立即复权。 */
    @Override
    @DeleteMapping("/merchants/{merchantId}/members/{userId}")
    public Response<Void> revoke(@PathVariable("merchantId") String merchantId, @PathVariable("userId") String userId, Principal principal) {
        return execute(() -> {
            String actor = trustedActor(principal);
            String scopedMerchantId = cleanMerchantId(merchantId);
            if (userId != null && hasControlChar(userId)) {
                access.requireMember(actor, scopedMerchantId, true);
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            access.revoke(actor, scopedMerchantId, userId == null ? null : userId.strip());
            return null;
        });
    }

    private static Map<String, Set<String>> sanitizePermissions(Map<String, Set<String>> raw, Set<String> activeMerchantIds) {
        if (raw == null || raw.isEmpty() || activeMerchantIds.isEmpty()) return Map.of();
        Map<String, Set<String>> merged = new LinkedHashMap<>();
        for (Map.Entry<String, Set<String>> entry : raw.entrySet()) {
            String rawKey = entry.getKey();
            if (rawKey == null || rawKey.isBlank() || hasControlChar(rawKey)) continue;
            String merchantId = rawKey.strip();
            if (!activeMerchantIds.contains(merchantId)) continue;
            Set<String> bucket = merged.computeIfAbsent(merchantId, ignored -> new HashSet<>());
            Set<String> perms = entry.getValue();
            if (perms == null || perms.isEmpty()) continue;
            for (String perm : perms) {
                if (perm != null && !perm.isBlank() && !hasControlChar(perm)) {
                    bucket.add(perm.strip());
                }
            }
        }
        Map<String, Set<String>> result = new LinkedHashMap<>();
        for (Map.Entry<String, Set<String>> entry : merged.entrySet()) {
            result.put(entry.getKey(), Set.copyOf(entry.getValue()));
        }
        return Map.copyOf(result);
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

    private <T> Response<T> execute(Supplier<T> action) {
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
