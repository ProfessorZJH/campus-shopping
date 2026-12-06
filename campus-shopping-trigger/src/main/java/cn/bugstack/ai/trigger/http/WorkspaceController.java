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
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.*;
import java.util.function.Supplier;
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
            var snapshot = workspaceQuery.workspace(trustedActor(principal));
            List<MembershipVO> safeMemberships = snapshot == null || snapshot.memberships() == null
                ? List.of()
                : snapshot.memberships().stream().filter(Objects::nonNull).toList();
            var safeMerchants = snapshot == null || snapshot.merchants() == null
                ? List.<MerchantResponseDTO>of()
                : snapshot.merchants().stream().filter(Objects::nonNull).map(ApiViews::merchant).toList();
            Map<String, Set<String>> safePermissions = snapshot == null || snapshot.merchantPermissions() == null ? Map.of() : snapshot.merchantPermissions();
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
            return ApiViews.invitation(access.invite(actor, scopedMerchantId, required(request).getUsername()));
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
            access.accept(trustedActor(principal), id);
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
            access.revoke(actor, scopedMerchantId, userId);
            return null;
        });
    }

    private static String trustedActor(Principal principal) {
        String actor = actor(principal);
        require(!actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        return actor;
    }

    private static String cleanMerchantId(String merchantId) {
        require(merchantId != null && !merchantId.isBlank() && !hasControlChar(merchantId), ResponseCode.AUTH_FORBIDDEN);
        return merchantId.strip();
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
