package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.Objects;
import java.util.function.LongSupplier;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 已认证写接口双层配额门禁（AI 会话与自提核销）：
 * 主体标识仅取服务端已认证 {@code Principal} 与路径商户段，不信任任何客户端转发头；
 * 超限时返回 HTTP 429 与标准 {@code Retry-After} 秒数及 {@code Cache-Control: no-store}，
 * 运行中安全 Redis 故障维持 503 拒绝绕过，无仓储注入的单体测试/离线场景使用严格有界本地计数窗口。
 */
public final class ProtectedQuotaFilter extends OncePerRequestFilter {

    private static final Pattern PICKUP_VERIFY_PATH = Pattern.compile("^/api/v1/merchants/([^/]+)/orders/([^/]+)/verify$", Pattern.CASE_INSENSITIVE);

    private final IRequestQuotaRepository quotas;
    private final ObjectMapper mapper;
    private final boolean enabled;
    private final LongSupplier clockMillis;
    private final PublicAntiCrawlerFilter.BoundedWindowStore localQuotas;

    public ProtectedQuotaFilter(IRequestQuotaRepository quotas, ObjectMapper mapper, boolean enabled) {
        this(quotas, mapper, enabled, PublicAntiCrawlerFilter.DEFAULT_MAX_LOCAL_ENTRIES, System::currentTimeMillis);
    }

    public ProtectedQuotaFilter(IRequestQuotaRepository quotas, ObjectMapper mapper, boolean enabled, int maxLocalEntries, LongSupplier clockMillis) {
        if (maxLocalEntries < 1) {
            throw new IllegalArgumentException("本地配额窗口容量上限必须大于 0");
        }
        this.quotas = quotas;
        this.mapper = Objects.requireNonNull(mapper, "mapper");
        this.enabled = enabled;
        this.clockMillis = Objects.requireNonNull(clockMillis, "clockMillis");
        this.localQuotas = new PublicAntiCrawlerFilter.BoundedWindowStore(maxLocalEntries);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest r) {
        if (!enabled || !"POST".equalsIgnoreCase(r.getMethod())) {
            return true;
        }
        String path = PublicAntiCrawlerFilter.safeApplicationPath(r);
        return !(isAiPath(path) || PICKUP_VERIFY_PATH.matcher(path).matches());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest r, HttpServletResponse s, FilterChain chain) throws IOException, ServletException {
        var actor = r.getUserPrincipal();
        if (actor == null || actor.getName() == null || actor.getName().isBlank()) {
            chain.doFilter(r, s);
            return;
        }
        String actorId = PublicAntiCrawlerFilter.normalizeSubjectKey(actor.getName());
        String path = PublicAntiCrawlerFilter.safeApplicationPath(r);
        boolean ai = isAiPath(path);
        String sharedSubject;
        if (ai) {
            sharedSubject = "all";
        } else {
            Matcher matcher = PICKUP_VERIFY_PATH.matcher(path);
            if (!matcher.matches()) {
                chain.doFilter(r, s);
                return;
            }
            sharedSubject = PublicAntiCrawlerFilter.normalizeSubjectKey(matcher.group(1));
        }
        String userPolicy = ai ? "ai-user" : "pickup-user";
        int userPermits = ai ? 10 : 60;
        String sharedPolicy = ai ? "ai-global" : "pickup-merchant";
        int sharedPermits = ai ? 120 : 300;

        long retry;
        if (quotas != null) {
            try {
                retry = quotas.acquire(userPolicy, actorId, userPermits, 60);
                if (retry == 0) {
                    retry = quotas.acquire(sharedPolicy, sharedSubject, sharedPermits, 60);
                }
            } catch (RuntimeException error) {
                s.setHeader("Cache-Control", "no-store");
                ApiErrorWriter.write(mapper, s, 503, ResponseCode.UN_ERROR);
                return;
            }
        } else {
            long now = clockMillis.getAsLong();
            retry = localQuotas.acquire(userPolicy, actorId, userPermits, 60, now);
            if (retry == 0) {
                retry = localQuotas.acquire(sharedPolicy, sharedSubject, sharedPermits, 60, now);
            }
        }
        if (retry > 0) {
            PublicAntiCrawlerFilter.writeRateLimited(mapper, s, retry);
            return;
        }
        chain.doFilter(r, s);
    }

    private static boolean isAiPath(String path) {
        return (
            path.equalsIgnoreCase("/api/v1/ai/chat") ||
            path.equalsIgnoreCase("/api/v1/ai/chat/stream") ||
            path.equalsIgnoreCase("/api/v1/ai/debug/retrieval") ||
            path.equalsIgnoreCase("/api/v1/ai/image-search")
        );
    }

    public int localWindowCount() {
        return localQuotas.size();
    }
}
