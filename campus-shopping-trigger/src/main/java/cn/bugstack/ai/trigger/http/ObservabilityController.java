package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.api.IObservabilityApi;
import cn.bugstack.ai.api.dto.ObservabilitySnapshotResponseDTO;
import cn.bugstack.ai.api.dto.RouteMetricResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import jakarta.servlet.http.HttpServletResponse;
import java.security.Principal;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

/** 平台管理员可观测性 JSON 快照入口；严禁匿名或非管理员访问。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class ObservabilityController implements IObservabilityApi {

    @Resource
    private IAccessService access;

    @Resource
    private ObservabilityMetricsRegistry metrics;

    @Override
    @GetMapping("/admin/observability/snapshot")
    public Response<ObservabilitySnapshotResponseDTO> snapshot(Principal principal) {
        return execute(() -> {
            String actorId = actor(principal);
            if (actorId.isBlank()) {
                throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
            }
            if (access == null) {
                throw new AppException(ResponseCode.AUTH_FORBIDDEN);
            }
            // 先完成平台管理员鉴权，再接触内部指标注册表，保证未授权请求失败关闭。
            access.requireAdmin(actorId);
            if (metrics == null) {
                throw new AppException(ResponseCode.UN_ERROR);
            }
            ObservabilityMetricsRegistry.Snapshot snap = metrics.snapshot();
            return ObservabilitySnapshotResponseDTO.builder()
                .generatedAt(snap.generatedAt())
                .uptimeSeconds(snap.uptimeSeconds())
                .inFlightRequests(snap.inFlightRequests())
                .totalRequests(snap.totalRequests())
                .status2xxCount(snap.status2xxCount())
                .status4xxCount(snap.status4xxCount())
                .status5xxCount(snap.status5xxCount())
                .errorRate(snap.errorRate())
                .heapUsedBytes(snap.heapUsedBytes())
                .heapMaxBytes(snap.heapMaxBytes())
                .nonHeapUsedBytes(snap.nonHeapUsedBytes())
                .liveThreads(snap.liveThreads())
                .peakThreads(snap.peakThreads())
                .gcCount(snap.gcCount())
                .gcTimeMs(snap.gcTimeMs())
                .routes(snap.routes().stream().map(ObservabilityController::toRouteDto).toList())
                .customCounters(sanitizeCounters(snap.customCounters()))
                .build();
        });
    }

    private static RouteMetricResponseDTO toRouteDto(ObservabilityMetricsRegistry.RouteSnapshot r) {
        return RouteMetricResponseDTO.builder()
            .method(r.method())
            .route(ObservabilityMetricsRegistry.sanitizeText(r.route()))
            .count(r.count())
            .status2xx(r.status2xx())
            .status4xx(r.status4xx())
            .status5xx(r.status5xx())
            .avgLatencyMs(r.avgLatencyMs())
            .p50LatencyMs(r.p50LatencyMs())
            .p95LatencyMs(r.p95LatencyMs())
            .p99LatencyMs(r.p99LatencyMs())
            .maxLatencyMs(r.maxLatencyMs())
            .build();
    }

    private static Map<String, Long> sanitizeCounters(Map<String, Long> rawCounters) {
        if (rawCounters == null || rawCounters.isEmpty()) return Map.of();
        Map<String, Long> sanitized = new LinkedHashMap<>(rawCounters.size());
        for (Map.Entry<String, Long> entry : rawCounters.entrySet()) {
            String safeKey = ObservabilityMetricsRegistry.sanitizeText(entry.getKey());
            long safeVal = entry.getValue() == null ? 0L : Math.max(0L, entry.getValue());
            sanitized.merge(safeKey, safeVal, Long::sum);
        }
        return Map.copyOf(sanitized);
    }

    private static void markNoStore() {
        RequestAttributes attrs = RequestContextHolder.getRequestAttributes();
        if (attrs instanceof ServletRequestAttributes servletAttrs) {
            HttpServletResponse response = servletAttrs.getResponse();
            if (response != null) {
                response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
                response.setHeader(HttpHeaders.PRAGMA, "no-cache");
                response.setHeader("X-Content-Type-Options", "nosniff");
            }
        }
    }

    private <T> Response<T> execute(Supplier<T> action) {
        markNoStore();
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return Response.<T>builder()
                .code(e.getCode())
                .info(ObservabilityMetricsRegistry.sanitizeText(e.getInfo()))
                .data(null)
                .build();
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
