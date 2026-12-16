package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.authentication.AnonymousAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.logout.LogoutHandler;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * 已登录用户的账号状态复验。
 * 仅由安全过滤器链装配，不标记 Component，避免 Servlet 容器重复注册。
 */
@Slf4j
public class AccountStatusFilter extends OncePerRequestFilter {

    private final IUserAccountService accountService;
    private final LogoutHandler logoutHandler;
    private final ObjectMapper objectMapper;

    public AccountStatusFilter(IUserAccountService accountService, LogoutHandler logoutHandler, ObjectMapper objectMapper) {
        this.accountService = accountService;
        this.logoutHandler = logoutHandler;
        this.objectMapper = objectMapper;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String method = request.getMethod();
        String path = RequestPath.applicationPath(request);
        // 账号已停用时仍允许主动退出，CSRF 仍由前置过滤器检查。
        if ("POST".equals(method) && "/api/v1/auth/logout".equals(path)) return true;
        // 公开静态资源本身已放行匿名访问，跳过账号状态回库校验避免单页加载触发数十次 iam_user 查询；所有 /api/v1/** 与页面入口继续实时复验。
        if (
            "GET".equals(method) &&
            ("/ui.bundle.js".equals(path) ||
                "/favicon.ico".equals(path) ||
                path.startsWith("/chunks/") ||
                path.startsWith("/src/styles/") ||
                path.startsWith("/vendor/") ||
                path.startsWith("/images/") ||
                path.startsWith("/media/"))
        ) {
            return true;
        }
        return false;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain) throws ServletException, IOException {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth != null && auth.isAuthenticated() && !(auth instanceof AnonymousAuthenticationToken)) {
            try {
                accountService.requireActive(auth.getName());
            } catch (AppException e) {
                logoutHandler.logout(request, response, auth);
                ResponseCode code = e.getResponseCode();
                ApiErrorWriter.write(objectMapper, response, code, e.getInfo(), e.getDetails());
                return;
            } catch (RuntimeException e) {
                // 数据库不可用时失败关闭，不能绕过账号状态校验。
                log.error("账号状态复验失败", e);
                ApiErrorWriter.write(objectMapper, response, ResponseCode.SERVICE_UNAVAILABLE, "认证服务暂不可用", null);
                return;
            }
        }
        chain.doFilter(request, response);
    }
}
