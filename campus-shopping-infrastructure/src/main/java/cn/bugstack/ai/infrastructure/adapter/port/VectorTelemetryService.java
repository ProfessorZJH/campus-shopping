package cn.bugstack.ai.infrastructure.adapter.port;

import cn.bugstack.ai.domain.shoppingai.adapter.port.IVectorTelemetryPort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.LongAdder;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * Wave 2 向量检索与补偿运行态可观测性适配器（ADR-026）：
 * 使用严格白名单标签控制 Prometheus 基数上限，并实时查询 MySQL 真实待同步/失败积压（绝不把未同步状态伪装为 SYNCED）。
 */
@Slf4j
@Component
public class VectorTelemetryService implements IVectorTelemetryPort {

    public static final int ALERT_RETRY_THRESHOLD = 8;
    private static final Set<String> ALLOWED_SCOPES = Set.of("product", "knowledge");
    private static final Set<String> ALLOWED_CONFIGURED_BACKENDS = Set.of("exact", "milvus");
    private static final Set<String> ALLOWED_EFFECTIVE_BACKENDS = Set.of("exact", "milvus", "bm25_only", "lexical_only");
    private static final Set<String> ALLOWED_STATUSES = Set.of("ok", "error");

    private final ObjectProvider<IVectorSyncRepository> repositoryProvider;
    private final ConcurrentHashMap<SearchCounterKey, LongAdder> searchCounters = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<FallbackCounterKey, LongAdder> fallbackCounters = new ConcurrentHashMap<>();

    public VectorTelemetryService() {
        this(null);
    }

    @Autowired
    public VectorTelemetryService(ObjectProvider<IVectorSyncRepository> repositoryProvider) {
        this.repositoryProvider = repositoryProvider;
    }

    @Override
    public void recordVectorSearch(String scope, String configuredBackend, String effectiveBackend, boolean degraded, String status) {
        String safeScope = normalizeAllowed(scope, ALLOWED_SCOPES, "product");
        String safeConfigured = normalizeAllowed(configuredBackend, ALLOWED_CONFIGURED_BACKENDS, "exact");
        String safeEffective = normalizeAllowed(effectiveBackend, ALLOWED_EFFECTIVE_BACKENDS, safeConfigured);
        String safeStatus = normalizeAllowed(status, ALLOWED_STATUSES, "ok");
        boolean effectiveDegraded = degraded || !safeConfigured.equals(safeEffective) || "error".equals(safeStatus);
        SearchCounterKey key = new SearchCounterKey(safeScope, safeConfigured, safeEffective, effectiveDegraded, safeStatus);
        searchCounters.computeIfAbsent(key, ignored -> new LongAdder()).increment();
    }

    @Override
    public void recordVectorFallback(String scope, String reason) {
        String safeScope = normalizeAllowed(scope, ALLOWED_SCOPES, "product");
        String safeReason = VectorSyncModels.sanitizeErrorCode(reason);
        FallbackCounterKey key = new FallbackCounterKey(safeScope, safeReason);
        fallbackCounters.computeIfAbsent(key, ignored -> new LongAdder()).increment();
    }

    @Override
    public Map<SearchCounterKey, Long> vectorSearchCounts() {
        Map<SearchCounterKey, Long> out = new LinkedHashMap<>();
        searchCounters.forEach((k, v) -> out.put(k, Math.max(0L, v.sum())));
        return Map.copyOf(out);
    }

    @Override
    public Map<FallbackCounterKey, Long> vectorFallbackCounts() {
        Map<FallbackCounterKey, Long> out = new LinkedHashMap<>();
        fallbackCounters.forEach((k, v) -> out.put(k, Math.max(0L, v.sum())));
        return Map.copyOf(out);
    }

    @Override
    public Map<String, Long> productSyncBacklogByStatus() {
        IVectorSyncRepository repo = resolveRepo();
        if (repo == null) return Map.of();
        try {
            return repo.countProductVectorsByStatus();
        } catch (RuntimeException error) {
            log.debug("vector_product_backlog_query_degraded error={}", error.getClass().getSimpleName());
            return Map.of();
        }
    }

    @Override
    public Map<String, Long> knowledgeSyncBacklogByStatus() {
        IVectorSyncRepository repo = resolveRepo();
        if (repo == null) return Map.of();
        try {
            return repo.countKnowledgeChunksByStatus();
        } catch (RuntimeException error) {
            log.debug("vector_knowledge_backlog_query_degraded error={}", error.getClass().getSimpleName());
            return Map.of();
        }
    }

    @Override
    public long alertingVectorSyncFailureCount() {
        IVectorSyncRepository repo = resolveRepo();
        if (repo == null) return 0L;
        try {
            return Math.max(0L, repo.countAlertingProductSyncFailures(ALERT_RETRY_THRESHOLD));
        } catch (RuntimeException error) {
            log.debug("vector_alerting_failure_query_degraded error={}", error.getClass().getSimpleName());
            return 0L;
        }
    }

    private IVectorSyncRepository resolveRepo() {
        if (repositoryProvider == null) return null;
        try {
            return repositoryProvider.getIfAvailable();
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static String normalizeAllowed(String raw, Set<String> allowed, String fallback) {
        if (raw == null || raw.isBlank()) return fallback;
        String candidate = raw.strip().toLowerCase(Locale.ROOT);
        return allowed.contains(candidate) ? candidate : fallback;
    }
}
