package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.security.Principal;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * Prometheus 0.0.4 文本指标抓取端点；独立于 Response&lt;DTO&gt; 业务控制器，且严格限制平台管理员访问。
 */
@RestController
public class ObservabilityMetricsEndpoint {

    static final String PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
    private static final Logger log = LoggerFactory.getLogger(ObservabilityMetricsEndpoint.class);

    private final IAccessService access;
    private final ObservabilityMetricsRegistry metrics;

    public ObservabilityMetricsEndpoint(IAccessService access, ObservabilityMetricsRegistry metrics) {
        this.access = access;
        this.metrics = metrics;
    }

    @GetMapping(value = "/api/v1/admin/observability/metrics", produces = PROMETHEUS_CONTENT_TYPE)
    public ResponseEntity<String> metrics(Principal principal) {
        try {
            String actorId = actor(principal);
            if (actorId.isBlank()) {
                throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
            }
            if (access == null) {
                throw new AppException(ResponseCode.AUTH_FORBIDDEN);
            }
            // 先执行管理员强鉴权，再接触内部指标注册表，确保未授权请求失败关闭且不触发任何内部状态采集。
            access.requireAdmin(actorId);
            if (metrics == null) {
                return failClosedResponse(HttpStatus.INTERNAL_SERVER_ERROR);
            }
            return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .header(HttpHeaders.PRAGMA, "no-cache")
                .header("X-Content-Type-Options", "nosniff")
                .body(metrics.renderPrometheus());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return failClosedResponse(mapStatus(e.getCode()));
        } catch (RuntimeException e) {
            ControllerFailures.unexpected(log, e);
            return failClosedResponse(HttpStatus.INTERNAL_SERVER_ERROR);
        }
    }

    private static ResponseEntity<String> failClosedResponse(HttpStatus status) {
        return ResponseEntity.status(status)
            .header(HttpHeaders.CACHE_CONTROL, "no-store")
            .header(HttpHeaders.PRAGMA, "no-cache")
            .header("X-Content-Type-Options", "nosniff")
            .body("");
    }

    private static HttpStatus mapStatus(String code) {
        if (ResponseCode.AUTH_UNAUTHENTICATED.getCode().equals(code)) return HttpStatus.UNAUTHORIZED;
        if (ResponseCode.AUTH_FORBIDDEN.getCode().equals(code) || ResponseCode.AUTH_ACCOUNT_DISABLED.getCode().equals(code)) {
            return HttpStatus.FORBIDDEN;
        }
        return HttpStatus.INTERNAL_SERVER_ERROR;
    }
}
