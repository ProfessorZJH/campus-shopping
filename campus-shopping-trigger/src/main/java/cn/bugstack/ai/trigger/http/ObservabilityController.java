package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.api.IObservabilityApi;
import cn.bugstack.ai.api.dto.ObservabilitySnapshotResponseDTO;
import cn.bugstack.ai.api.dto.RouteMetricResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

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
            access.requireAdmin(actor(principal));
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
                .customCounters(snap.customCounters())
                .build();
        });
    }

    private static RouteMetricResponseDTO toRouteDto(ObservabilityMetricsRegistry.RouteSnapshot r) {
        return RouteMetricResponseDTO.builder()
            .method(r.method())
            .route(r.route())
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
