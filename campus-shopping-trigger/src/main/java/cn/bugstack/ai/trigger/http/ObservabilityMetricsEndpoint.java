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
            access.requireAdmin(actor(principal));
            return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_TYPE, PROMETHEUS_CONTENT_TYPE)
                .header(HttpHeaders.CACHE_CONTROL, "no-store")
                .body(metrics.renderPrometheus());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            HttpStatus status = mapStatus(e.getCode());
            return ResponseEntity.status(status).header(HttpHeaders.CACHE_CONTROL, "no-store").body("");
        } catch (RuntimeException e) {
            ControllerFailures.unexpected(log, e);
            return ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).header(HttpHeaders.CACHE_CONTROL, "no-store").body("");
        }
    }

    private static HttpStatus mapStatus(String code) {
        if (ResponseCode.AUTH_UNAUTHENTICATED.getCode().equals(code)) return HttpStatus.UNAUTHORIZED;
        if (ResponseCode.AUTH_FORBIDDEN.getCode().equals(code) || ResponseCode.AUTH_ACCOUNT_DISABLED.getCode().equals(code)) {
            return HttpStatus.FORBIDDEN;
        }
        return HttpStatus.INTERNAL_SERVER_ERROR;
    }
}
