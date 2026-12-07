package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.api.IAuditApi;
import cn.bugstack.ai.api.dto.AuditLogPageResponseDTO;
import cn.bugstack.ai.api.dto.AuditLogResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.identity.IAuditQueryCase;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogPageVO;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogVO;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** 审计日志只读查询 HTTP 入口；所有鉴权、隔离与脱敏逻辑均留在领域层。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class AuditController implements IAuditApi {

    @Resource
    private IAuditQueryCase auditQuery;

    @Override
    @GetMapping("/admin/audit-logs")
    public Response<AuditLogPageResponseDTO> adminAuditLogs(
        @RequestParam(required = false) String merchantId,
        @RequestParam(required = false) String action,
        @RequestParam(required = false) String targetId,
        @RequestParam(required = false) String from,
        @RequestParam(required = false) String to,
        @RequestParam(required = false) String cursor,
        @RequestParam(defaultValue = "20") int size,
        Principal principal
    ) {
        return execute(() -> toPageDto(auditQuery.adminAuditLogs(actor(principal), merchantId, action, targetId, from, to, cursor, size)));
    }

    @Override
    @GetMapping("/merchants/{merchantId}/audit-logs")
    public Response<AuditLogPageResponseDTO> merchantAuditLogs(
        @PathVariable("merchantId") String merchantId,
        @RequestParam(required = false) String action,
        @RequestParam(required = false) String targetId,
        @RequestParam(required = false) String from,
        @RequestParam(required = false) String to,
        @RequestParam(required = false) String cursor,
        @RequestParam(defaultValue = "20") int size,
        Principal principal
    ) {
        return execute(() -> toPageDto(auditQuery.merchantAuditLogs(actor(principal), merchantId, action, targetId, from, to, cursor, size)));
    }

    private static AuditLogPageResponseDTO toPageDto(AuditLogPageVO page) {
        return AuditLogPageResponseDTO.builder()
            .items(page.items().stream().map(AuditController::toItemDto).toList())
            .size(page.size())
            .hasNext(page.hasNext())
            .nextCursor(page.nextCursor())
            .build();
    }

    private static AuditLogResponseDTO toItemDto(AuditLogVO item) {
        return AuditLogResponseDTO.builder()
            .id(item.id())
            .actorUserId(item.actorUserId())
            .action(item.action())
            .targetId(item.targetId())
            .merchantId(item.merchantId())
            .detail(item.detail())
            .createdAt(item.createdAt())
            .build();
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
