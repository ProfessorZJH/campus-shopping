package cn.bugstack.ai.cases.identity.impl;

import cn.bugstack.ai.cases.identity.IPlatformGovernanceCase;
import cn.bugstack.ai.cases.identity.model.PlatformGovernanceSnapshot;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantApplicationStatusEnumVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantApplicationService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleStatusEnumVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * 平台运营治理总览只读用例：纯只读组合既有领域读能力与数据库 GROUP BY 聚合计数，
 * 先完成平台管理员实时复权，再确定性计算全站健康等级、风险告警与行动建议（彻底消除扫描上限导致的静默截断）。
 */
@Service
@Transactional(readOnly = true)
public class PlatformGovernanceCaseImpl implements IPlatformGovernanceCase {

    public static final String HEALTH_HEALTHY = "HEALTHY";
    public static final String HEALTH_ATTENTION = "ATTENTION";
    public static final String HEALTH_CRITICAL = "CRITICAL";

    public static final String SEVERITY_HIGH = "HIGH";
    public static final String SEVERITY_MEDIUM = "MEDIUM";
    public static final String SEVERITY_LOW = "LOW";

    public static final String ALERT_PLATFORM_DISPUTES = "PLATFORM_DISPUTES";
    public static final String ALERT_KNOWLEDGE_INDEX_FAILURES = "KNOWLEDGE_INDEX_FAILURES";
    public static final String ALERT_SUSPENDED_MERCHANTS = "SUSPENDED_MERCHANTS";
    public static final String ALERT_PENDING_APPLICATIONS = "PENDING_APPLICATIONS";
    public static final String ALERT_OPEN_AFTER_SALES = "OPEN_AFTER_SALES";
    public static final String ALERT_STALE_INDEXING_DOCS = "STALE_INDEXING_DOCS";
    public static final String ALERT_VECTOR_SYNC_FAILURES = "VECTOR_SYNC_FAILURES";

    public static final String ROUTE_ADMIN_DISPUTES = "/admin/disputes";
    public static final String ROUTE_ADMIN_KNOWLEDGE = "/admin/knowledge";
    public static final String ROUTE_ADMIN_MERCHANTS = "/admin/merchants";
    public static final String ROUTE_ADMIN_APPLICATIONS = "/admin/applications";

    private static final int DEFAULT_DAYS = 7;
    private static final int MIN_DAYS = 1;
    private static final int MAX_DAYS = 30;
    private static final int MAX_RISK_ALERTS = 10;
    private static final int MAX_ACTION_HINTS = 6;
    private static final long CRITICAL_FAILED_DOCS_THRESHOLD = 3L;

    private final IAccessService access;
    private final IMerchantService merchants;
    private final IMerchantApplicationService applications;
    private final ICatalogReadService catalog;
    private final IAfterSaleQueryService afterSales;
    private final IKnowledgeService knowledge;
    private final Clock clock;
    private final IVectorTelemetryPort vectorTelemetry;

    public PlatformGovernanceCaseImpl(
        IAccessService access,
        IMerchantService merchants,
        IMerchantApplicationService applications,
        ICatalogReadService catalog,
        IAfterSaleQueryService afterSales,
        IKnowledgeService knowledge,
        Clock clock
    ) {
        this(access, merchants, applications, catalog, afterSales, knowledge, clock, null);
    }

    @Autowired
    public PlatformGovernanceCaseImpl(
        IAccessService access,
        IMerchantService merchants,
        IMerchantApplicationService applications,
        ICatalogReadService catalog,
        IAfterSaleQueryService afterSales,
        IKnowledgeService knowledge,
        Clock clock,
        @Nullable IVectorTelemetryPort vectorTelemetry
    ) {
        this.access = access;
        this.merchants = merchants;
        this.applications = applications;
        this.catalog = catalog;
        this.afterSales = afterSales;
        this.knowledge = knowledge;
        this.clock = clock;
        this.vectorTelemetry = vectorTelemetry;
    }

    @Override
    public PlatformGovernanceSnapshot overview(String actor, Integer days) {
        // 1. 失败关闭的鉴权与平台管理员实时复权，严格先于参数范围校验。
        Checks.require(actor != null && !actor.isBlank(), ResponseCode.AUTH_UNAUTHENTICATED);
        access.requireAdmin(actor);

        // 2. 校验窗口天数（默认 7 天，合法范围 1..30）。
        int windowDays = days == null ? DEFAULT_DAYS : days;
        Checks.require(windowDays >= MIN_DAYS && windowDays <= MAX_DAYS, ResponseCode.ILLEGAL_PARAMETER);

        Instant generatedAt = clock.instant();

        // 3. 只读聚合商户、入驻申请、商品与售后计数。
        long totalMerchants = nonNegative(merchants.count(false));
        long activeMerchants = Math.min(totalMerchants, nonNegative(merchants.count(true)));
        long suspendedMerchants = Math.max(0L, totalMerchants - activeMerchants);
        long pendingApplications = nonNegative(applications.count(null, MerchantApplicationStatusEnumVO.SUBMITTED.name()));
        long totalProducts = nonNegative(catalog.count(null, "", null, false));
        long publishedProducts = Math.min(totalProducts, nonNegative(catalog.count(null, "", null, true)));
        long requestedAfterSales = nonNegative(afterSales.countAfterSales(null, null, AfterSaleStatusEnumVO.REQUESTED.getCode()));
        long platformReviewAfterSales = nonNegative(afterSales.countAfterSales(null, null, AfterSaleStatusEnumVO.DISPUTED.getCode()));
        long openAfterSales = addSaturated(requestedAfterSales, platformReviewAfterSales);

        // 4. 数据库 GROUP BY index_status 直接聚合全站知识文档索引状态（无扫描页数截断）。
        KnowledgeDocStats knowledgeStats = countKnowledgeDocuments();
        long failedKnowledgeDocs = knowledgeStats.failedDocs();
        long indexingKnowledgeDocs = knowledgeStats.indexingDocs();
        long vectorSyncFailures = vectorTelemetry == null ? 0L : nonNegative(vectorTelemetry.alertingVectorSyncFailureCount());

        // 5. 确定性健康等级判定（使用无溢出的整数差值比较，避免浮点舍入、除零与长整型乘法溢出）。
        boolean majorityMerchantsSuspended = totalMerchants > 0L && suspendedMerchants >= totalMerchants - suspendedMerchants;
        String healthLevel;
        if (
            platformReviewAfterSales > 0L ||
            failedKnowledgeDocs >= CRITICAL_FAILED_DOCS_THRESHOLD ||
            vectorSyncFailures >= CRITICAL_FAILED_DOCS_THRESHOLD ||
            majorityMerchantsSuspended
        ) {
            healthLevel = HEALTH_CRITICAL;
        } else if (
            pendingApplications > 0L ||
            openAfterSales > 0L ||
            failedKnowledgeDocs > 0L ||
            vectorSyncFailures > 0L ||
            suspendedMerchants > 0L ||
            indexingKnowledgeDocs > 0L
        ) {
            healthLevel = HEALTH_ATTENTION;
        } else {
            healthLevel = HEALTH_HEALTHY;
        }

        // 6. 生成并排序确定性风险告警（severity HIGH > MEDIUM > LOW, count DESC, code ASC, 最多 10 条）。
        List<PlatformGovernanceSnapshot.RiskAlert> riskAlerts = buildRiskAlerts(
            totalMerchants,
            suspendedMerchants,
            majorityMerchantsSuspended,
            pendingApplications,
            requestedAfterSales,
            platformReviewAfterSales,
            failedKnowledgeDocs,
            indexingKnowledgeDocs,
            vectorSyncFailures
        );

        // 7. 生成确定性中文治理建议（最多 6 条）。
        List<String> actionHints = buildActionHints(
            windowDays,
            totalMerchants,
            totalProducts,
            suspendedMerchants,
            pendingApplications,
            requestedAfterSales,
            platformReviewAfterSales,
            failedKnowledgeDocs,
            indexingKnowledgeDocs,
            vectorSyncFailures
        );

        return new PlatformGovernanceSnapshot(
            windowDays,
            generatedAt,
            healthLevel,
            totalMerchants,
            activeMerchants,
            suspendedMerchants,
            pendingApplications,
            totalProducts,
            publishedProducts,
            openAfterSales,
            platformReviewAfterSales,
            failedKnowledgeDocs,
            indexingKnowledgeDocs,
            riskAlerts,
            actionHints
        );
    }

    private KnowledgeDocStats countKnowledgeDocuments() {
        Map<String, Long> byStatus = knowledge.countDocumentsByIndexStatus();
        if (byStatus == null || byStatus.isEmpty()) {
            return new KnowledgeDocStats(0L, 0L);
        }
        Long rawFailed = byStatus.get(KnowledgeIndexStatusEnumVO.FAILED.getCode());
        Long rawPending = byStatus.get(KnowledgeIndexStatusEnumVO.PENDING.getCode());
        long failedDocs = rawFailed == null ? 0L : nonNegative(rawFailed);
        long indexingDocs = rawPending == null ? 0L : nonNegative(rawPending);
        return new KnowledgeDocStats(failedDocs, indexingDocs);
    }

    private static List<PlatformGovernanceSnapshot.RiskAlert> buildRiskAlerts(
        long totalMerchants,
        long suspendedMerchants,
        boolean majorityMerchantsSuspended,
        long pendingApplications,
        long requestedAfterSales,
        long platformReviewAfterSales,
        long failedKnowledgeDocs,
        long indexingKnowledgeDocs,
        long vectorSyncFailures
    ) {
        List<PlatformGovernanceSnapshot.RiskAlert> alerts = new ArrayList<>();
        if (platformReviewAfterSales > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_PLATFORM_DISPUTES,
                    SEVERITY_HIGH,
                    "待平台裁决争议售后",
                    platformReviewAfterSales,
                    "当前有 " + platformReviewAfterSales + " 笔售后争议单等待平台最终裁决，请优先处理以保障交易履约体验",
                    ROUTE_ADMIN_DISPUTES
                )
            );
        }
        if (failedKnowledgeDocs > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_KNOWLEDGE_INDEX_FAILURES,
                    failedKnowledgeDocs >= CRITICAL_FAILED_DOCS_THRESHOLD ? SEVERITY_HIGH : SEVERITY_MEDIUM,
                    "知识库索引构建失败",
                    failedKnowledgeDocs,
                    "共有 " + failedKnowledgeDocs + " 份知识文档索引处于失败状态，可能影响 AI 导购检索覆盖率，请及时排查并重试索引",
                    ROUTE_ADMIN_KNOWLEDGE
                )
            );
        }
        if (vectorSyncFailures > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_VECTOR_SYNC_FAILURES,
                    vectorSyncFailures >= CRITICAL_FAILED_DOCS_THRESHOLD ? SEVERITY_HIGH : SEVERITY_MEDIUM,
                    "商品向量同步连续失败告警",
                    vectorSyncFailures,
                    "共有 " + vectorSyncFailures + " 件商品向量同步重试达到告警阈值，补偿器正在慢周期自动探测恢复，请排查 Embedding 或向量后端连通性",
                    ROUTE_ADMIN_KNOWLEDGE
                )
            );
        }
        if (suspendedMerchants > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_SUSPENDED_MERCHANTS,
                    majorityMerchantsSuspended ? SEVERITY_HIGH : SEVERITY_MEDIUM,
                    "存在暂停经营商户",
                    suspendedMerchants,
                    "全平台共 " + totalMerchants + " 家商户，其中 " + suspendedMerchants + " 家处于暂停经营状态，请关注整改与在途履约",
                    ROUTE_ADMIN_MERCHANTS
                )
            );
        }
        if (pendingApplications > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_PENDING_APPLICATIONS,
                    SEVERITY_MEDIUM,
                    "待审核商户入驻申请",
                    pendingApplications,
                    "当前有 " + pendingApplications + " 份商户入驻申请等待平台审核，建议及时处理避免商家流失",
                    ROUTE_ADMIN_APPLICATIONS
                )
            );
        }
        if (requestedAfterSales > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_OPEN_AFTER_SALES,
                    SEVERITY_LOW,
                    "待商户响应售后申请",
                    requestedAfterSales,
                    "当前有 " + requestedAfterSales + " 笔待商户处理的售后单，请督促商户按时响应以免升级为平台争议",
                    ROUTE_ADMIN_DISPUTES
                )
            );
        }
        if (indexingKnowledgeDocs > 0L) {
            alerts.add(
                new PlatformGovernanceSnapshot.RiskAlert(
                    ALERT_STALE_INDEXING_DOCS,
                    SEVERITY_LOW,
                    "知识文档待索引或索引中",
                    indexingKnowledgeDocs,
                    "共有 " + indexingKnowledgeDocs + " 份知识文档处于待索引或索引中状态，请关注 AI 索引任务耗时与积压情况",
                    ROUTE_ADMIN_KNOWLEDGE
                )
            );
        }
        return alerts
            .stream()
            .sorted(
                Comparator.comparingInt((PlatformGovernanceSnapshot.RiskAlert a) -> severityRank(a.severity()))
                    .thenComparing(Comparator.comparingLong(PlatformGovernanceSnapshot.RiskAlert::count).reversed())
                    .thenComparing(PlatformGovernanceSnapshot.RiskAlert::code)
            )
            .limit(MAX_RISK_ALERTS)
            .toList();
    }

    private static List<String> buildActionHints(
        int windowDays,
        long totalMerchants,
        long totalProducts,
        long suspendedMerchants,
        long pendingApplications,
        long requestedAfterSales,
        long platformReviewAfterSales,
        long failedKnowledgeDocs,
        long indexingKnowledgeDocs,
        long vectorSyncFailures
    ) {
        List<String> hints = new ArrayList<>();
        if (platformReviewAfterSales > 0L) {
            hints.add("优先裁决 " + platformReviewAfterSales + " 笔平台争议售后单，缩短交易纠纷响应时长");
        }
        if (failedKnowledgeDocs > 0L) {
            hints.add("排查 " + failedKnowledgeDocs + " 份索引失败的知识文档并重新触发向量索引");
        }
        if (vectorSyncFailures > 0L) {
            hints.add("排查 " + vectorSyncFailures + " 件向量同步连续失败商品，核验 Embedding 与向量服务连通状态");
        }
        if (suspendedMerchants > 0L) {
            hints.add("复核 " + suspendedMerchants + " 家暂停经营商户的合规整改状态与在途自提履约");
        }
        if (pendingApplications > 0L) {
            hints.add("及时审核 " + pendingApplications + " 份待处理的商户入驻申请");
        }
        if (requestedAfterSales > 0L) {
            hints.add("关注 " + requestedAfterSales + " 笔待商户响应的售后申请，防范超时升级为平台争议");
        }
        if (indexingKnowledgeDocs > 0L) {
            hints.add("跟进 " + indexingKnowledgeDocs + " 份待索引或索引中的知识文档，确认 AI 服务任务进度");
        }
        if (hints.isEmpty()) {
            if (totalMerchants == 0L && totalProducts == 0L) {
                hints.add("平台当前处于冷启动初始状态，暂无入驻积压、售后争议或知识索引异常，可引导首批校园商户入驻上架");
            } else {
                hints.add("近 " + windowDays + " 日平台商户经营、商品上架、售后履约与知识索引整体健康，请继续保持常态巡检");
            }
        }
        return hints.stream().limit(MAX_ACTION_HINTS).toList();
    }

    private static int severityRank(String severity) {
        if (SEVERITY_HIGH.equals(severity)) return 0;
        if (SEVERITY_MEDIUM.equals(severity)) return 1;
        return 2;
    }

    private static long nonNegative(long value) {
        return Math.max(0L, value);
    }

    private static long addSaturated(long left, long right) {
        return left > Long.MAX_VALUE - right ? Long.MAX_VALUE : left + right;
    }

    private record KnowledgeDocStats(long failedDocs, long indexingDocs) {}
}
