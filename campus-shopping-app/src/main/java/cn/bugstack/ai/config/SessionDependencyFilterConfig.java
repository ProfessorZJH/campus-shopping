package cn.bugstack.ai.config;

import cn.bugstack.ai.trigger.http.ApiErrorWriter;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.*;
import org.springframework.core.Ordered;
import org.springframework.web.filter.OncePerRequestFilter;

@Configuration
public class SessionDependencyFilterConfig {

    @Bean
    public FilterRegistrationBean<OncePerRequestFilter> sessionDependencyBoundary(ObjectMapper mapper) {
        var registration = new FilterRegistrationBean<OncePerRequestFilter>();
        registration.setFilter(
            new OncePerRequestFilter() {
                @Override
                protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
                    throws ServletException, IOException {
                    try {
                        chain.doFilter(request, response);
                    } catch (RuntimeException error) {
                        Throwable cause = error;
                        boolean redis = false;
                        for (int i = 0; cause != null && i < 20; i++, cause = cause.getCause()) redis |=
                            cause.getClass().getName().startsWith("org.redisson.") ||
                            cause instanceof org.springframework.data.redis.RedisConnectionFailureException;
                        if (!redis || response.isCommitted()) throw error;
                        // 仅重置响应缓冲，保留 RequestCorrelationFilter 已写入的 X-Request-ID / traceparent 链路头。
                        response.resetBuffer();
                        response.setHeader("Cache-Control", "no-store");
                        ApiErrorWriter.write(mapper, response, ResponseCode.SERVICE_UNAVAILABLE);
                    }
                }
            }
        );
        registration.setOrder(Ordered.HIGHEST_PRECEDENCE + 10);
        return registration;
    }
}
