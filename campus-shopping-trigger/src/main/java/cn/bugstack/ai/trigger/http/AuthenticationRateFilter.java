package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.Locale;
import java.util.Objects;
import java.util.function.LongSupplier;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 登录与注册来源限流：绝不信任 {@code X-Forwarded-For} 等可伪造转发头，仅使用 {@code request.getRemoteAddr()}；
 * 运行中安全 Redis 故障返回 503 拒绝绕过，超限返回 429 与标准 {@code Retry-After} 秒数，无仓储注入时采用严格有界本地窗口。
 */
public final class AuthenticationRateFilter extends OncePerRequestFilter {

    private final ObjectMapper mapper;
    private final boolean enabled;
    private final IRequestQuotaRepository quotas;
    private final LongSupplier clockMillis;
    private final PublicAntiCrawlerFilter.BoundedWindowStore localQuotas;

    public AuthenticationRateFilter(ObjectMapper mapper, boolean enabled, IRequestQuotaRepository quotas) {
        this(mapper, enabled, quotas, PublicAntiCrawlerFilter.DEFAULT_MAX_LOCAL_ENTRIES, System::currentTimeMillis);
    }

    public AuthenticationRateFilter(ObjectMapper mapper, boolean enabled, IRequestQuotaRepository quotas, int maxLocalEntries, LongSupplier clockMillis) {
        if (maxLocalEntries < 1) {
            throw new IllegalArgumentException("本地限流窗口容量上限必须大于 0");
        }
        this.mapper = Objects.requireNonNull(mapper, "mapper");
        this.enabled = enabled;
        this.quotas = quotas;
        this.clockMillis = Objects.requireNonNull(clockMillis, "clockMillis");
        this.localQuotas = new PublicAntiCrawlerFilter.BoundedWindowStore(maxLocalEntries);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest r) {
        if (!enabled || !"POST".equalsIgnoreCase(r.getMethod())) {
            return true;
        }
        String path = RequestPath.applicationPath(r).toLowerCase(Locale.ROOT);
        if ("/api/v1/auth/login".equals(path) || "/api/v1/auth/register".equals(path)) {
            return false;
        }
        return !(RequestPath.hasMalformedEncoding(r) && (path.startsWith("/api/v1/auth/login") || path.startsWith("/api/v1/auth/register")));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
        String path = RequestPath.applicationPath(request).toLowerCase(Locale.ROOT);
        boolean register = "/api/v1/auth/register".equals(path) || path.startsWith("/api/v1/auth/register");
        String ip = PublicAntiCrawlerFilter.safeClientIp(request);
        String policy = register ? "register-source" : "login-source";
        int permits = register ? 30 : 300;
        int windowSeconds = register ? 300 : 60;

        long retry;
        if (quotas != null) {
            try {
                retry = quotas.acquire(policy, ip, permits, windowSeconds);
            } catch (RuntimeException error) {
                ApiErrorWriter.write(mapper, response, ResponseCode.SERVICE_UNAVAILABLE);
                return;
            }
        } else {
            retry = localQuotas.acquire(policy, ip, permits, windowSeconds, clockMillis.getAsLong());
        }
        if (retry > 0) {
            PublicAntiCrawlerFilter.writeRateLimited(mapper, response, retry);
            return;
        }
        if (RequestPath.hasMalformedEncoding(request)) {
            response.setHeader("Cache-Control", "no-store");
            ApiErrorWriter.write(mapper, response, ResponseCode.ILLEGAL_PARAMETER);
            return;
        }
        chain.doFilter(request, response);
    }

    public int localWindowCount() {
        return localQuotas.size();
    }
}
