package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;

import cn.bugstack.ai.api.IPlatformGovernanceApi;
import cn.bugstack.ai.api.dto.GovernanceRiskAlertResponseDTO;
import cn.bugstack.ai.api.dto.PlatformGovernanceOverviewResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.identity.IPlatformGovernanceCase;
import cn.bugstack.ai.cases.identity.model.PlatformGovernanceSnapshot;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** 平台运营治理总览只读 HTTP 入口；所有管理员复权与确定性聚合逻辑均留在用例层。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class PlatformGovernanceController implements IPlatformGovernanceApi {

    @Resource
    private IPlatformGovernanceCase platformGovernanceCase;

    @Override
    @GetMapping("/admin/governance/overview")
    public Response<PlatformGovernanceOverviewResponseDTO> overview(@RequestParam(value = "days", required = false) Integer days, Principal principal) {
        return execute(() -> toDto(platformGovernanceCase.overview(actor(principal), days)));
    }

    private static PlatformGovernanceOverviewResponseDTO toDto(PlatformGovernanceSnapshot snapshot) {
        return PlatformGovernanceOverviewResponseDTO.builder()
            .windowDays(snapshot.windowDays())
            .generatedAt(snapshot.generatedAt() == null ? "" : snapshot.generatedAt().toString())
            .healthLevel(snapshot.healthLevel())
            .totalMerchants(snapshot.totalMerchants())
            .activeMerchants(snapshot.activeMerchants())
            .suspendedMerchants(snapshot.suspendedMerchants())
            .pendingApplications(snapshot.pendingApplications())
            .totalProducts(snapshot.totalProducts())
            .publishedProducts(snapshot.publishedProducts())
            .openAfterSales(snapshot.openAfterSales())
            .platformReviewAfterSales(snapshot.platformReviewAfterSales())
            .failedKnowledgeDocs(snapshot.failedKnowledgeDocs())
            .indexingKnowledgeDocs(snapshot.indexingKnowledgeDocs())
            .riskAlerts(snapshot.riskAlerts().stream().map(PlatformGovernanceController::toAlertDto).toList())
            .actionHints(snapshot.actionHints())
            .build();
    }

    private static GovernanceRiskAlertResponseDTO toAlertDto(PlatformGovernanceSnapshot.RiskAlert alert) {
        return GovernanceRiskAlertResponseDTO.builder()
            .code(alert.code())
            .severity(alert.severity())
            .title(alert.title())
            .count(alert.count())
            .detail(alert.detail())
            .targetRoute(alert.targetRoute())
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
