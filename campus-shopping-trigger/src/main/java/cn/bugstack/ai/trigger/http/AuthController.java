package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.IAuthApi;
import cn.bugstack.ai.api.dto.CsrfTokenResponseDTO;
import cn.bugstack.ai.api.dto.CurrentUserResponseDTO;
import cn.bugstack.ai.api.dto.LoginRequestDTO;
import cn.bugstack.ai.api.dto.RegisterRequestDTO;
import cn.bugstack.ai.api.dto.RegisterResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.domain.identity.model.aggregate.UserAccountAggregate;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import java.security.Principal;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.AuthorityUtils;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.logout.LogoutHandler;
import org.springframework.security.web.authentication.session.SessionAuthenticationStrategy;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * 用户认证 HTTP 入口，参照 group-buy-market：API 接口由 Trigger 实现。
 * 账号校验交给领域服务，会话持久化使用 Spring Security。
 */
@Slf4j
@RestController
@RequestMapping("/api/v1/auth")
public class AuthController implements IAuthApi {

    @Resource
    private IUserAccountService userAccountService;

    @Resource
    private cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository quotas;

    @org.springframework.beans.factory.annotation.Value("${campus.security.rate-limit-enabled:true}")
    private boolean rateLimitEnabled;

    // Spring 注入的是当前请求的代理，不是在单例中缓存用户请求。
    @Resource
    private HttpServletRequest servletRequest;

    @Resource
    private HttpServletResponse servletResponse;

    @Resource
    private SecurityContextRepository securityContextRepository;

    @Resource
    private SessionAuthenticationStrategy sessionAuthenticationStrategy;

    @Resource(name = "sessionLogoutHandler")
    private LogoutHandler logoutHandler;

    @Override
    @PostMapping("/register")
    public Response<RegisterResponseDTO> register(@RequestBody RegisterRequestDTO request) {
        try {
            markNoStore();
            if (request == null) {
                throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
            // 绝对不要记录 request 整体：它包含明文密码。
            UserAccountAggregate account = userAccountService.register(request.getUsername(), request.getPassword(), request.getDisplayName());
            // 若匿名阶段已存在会话，注册成功后轮换会话 ID，防范注册前会话固定（保留既有 CSRF 会话属性以兼容紧随其后的登录）。
            rotateSessionIdIfPresent();

            log.info("用户注册成功 userId={}", account.getUserId());
            RegisterResponseDTO dto = RegisterResponseDTO.builder().userId(account.getUserId()).build();
            return Response.<RegisterResponseDTO>builder().code(ResponseCode.SUCCESS.getCode()).info(ResponseCode.SUCCESS.getInfo()).data(dto).build();
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return Response.<RegisterResponseDTO>builder().code(e.getCode()).info(e.getInfo()).build();
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return Response.<RegisterResponseDTO>builder().code(ResponseCode.UN_ERROR.getCode()).info(ResponseCode.UN_ERROR.getInfo()).build();
        }
    }

    @Override
    @PostMapping("/login")
    public Response<CurrentUserResponseDTO> login(@RequestBody LoginRequestDTO request) {
        try {
            markNoStore();
            if (request == null) {
                throw new AppException(ResponseCode.AUTH_BAD_CREDENTIALS);
            }
            if (rateLimitEnabled && quotas != null && request.getUsername() != null) {
                String normalizedUsername = request.getUsername().strip().toLowerCase(java.util.Locale.ROOT);
                String quotaKey = normalizedUsername.length() <= 64 ? normalizedUsername : "__oversized__";
                long retry;
                try {
                    retry = quotas.acquire("login-account", quotaKey, 30, 60);
                } catch (RuntimeException failure) {
                    if (servletResponse != null) {
                        servletResponse.setStatus(503);
                    }
                    return failure(ResponseCode.UN_ERROR.getCode(), ResponseCode.UN_ERROR.getInfo());
                }
                if (retry > 0) {
                    if (servletResponse != null) {
                        servletResponse.setStatus(429);
                        servletResponse.setHeader("Retry-After", Long.toString(retry));
                    }
                    return failure(ResponseCode.AUTH_RATE_LIMITED.getCode(), ResponseCode.AUTH_RATE_LIMITED.getInfo());
                }
            }
            // 1. 数据库凭据校验成功之前，不创建认证主体；二次核验账号激活状态，拒绝停用账号建会话。
            UserAccountAggregate account = userAccountService.authenticate(request.getUsername(), request.getPassword());
            if (account == null) {
                throw new AppException(ResponseCode.AUTH_BAD_CREDENTIALS);
            }
            account.ensureActive();
            // 2. Principal 使用稳定 userId，不使用可变显示名称；不保存密码。
            Authentication authentication = UsernamePasswordAuthenticationToken.authenticated(
                account.getUserId(),
                null,
                AuthorityUtils.createAuthorityList("ROLE_USER")
            );
            // 3. 更换会话 ID，清除登录前的 CSRF 令牌；若策略未更换已存在会话 ID，则强制补轮换。
            String preLoginSessionId = existingSessionId();
            if (sessionAuthenticationStrategy != null && servletRequest != null && servletResponse != null) {
                sessionAuthenticationStrategy.onAuthentication(authentication, servletRequest, servletResponse);
            }
            if (preLoginSessionId != null && preLoginSessionId.equals(existingSessionId())) {
                rotateSessionIdIfPresent();
            }
            // 4. Spring Security 6 需显式保存上下文，不只是设置当前线程。
            SecurityContext context = SecurityContextHolder.createEmptyContext();
            context.setAuthentication(authentication);
            SecurityContextHolder.setContext(context);
            if (securityContextRepository != null && servletRequest != null && servletResponse != null) {
                securityContextRepository.saveContext(context, servletRequest, servletResponse);
            }
            log.info("用户登录成功 userId={}", account.getUserId());
            return success(toResponse(account));
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return failure(e.getCode(), e.getInfo());
        } catch (Exception e) {
            // 会话建立中途失败，清理可能已写入的认证上下文并兜底清空线程上下文。
            clearSessionSafely();
            ControllerFailures.unexpected(log, e);
            return failure(ResponseCode.UN_ERROR.getCode(), ResponseCode.UN_ERROR.getInfo());
        }
    }

    @Override
    @GetMapping("/me")
    public Response<CurrentUserResponseDTO> me(Principal principal) {
        try {
            markNoStore();
            if (principal == null || principal.getName() == null || principal.getName().isBlank()) {
                throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
            }
            UserAccountAggregate account = userAccountService.requireActive(principal.getName());
            if (account == null) {
                throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
            }
            account.ensureActive();
            return success(toResponse(account));
        } catch (AppException e) {
            if (ResponseCode.AUTH_ACCOUNT_DISABLED.getCode().equals(e.getCode())) {
                clearSessionSafely();
            }
            ControllerFailures.record(log, e);
            return failure(e.getCode(), e.getInfo());
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return failure(ResponseCode.UN_ERROR.getCode(), ResponseCode.UN_ERROR.getInfo());
        }
    }

    @Override
    @PostMapping("/logout")
    public Response<Void> logout() {
        // SecurityContextLogoutHandler 清理会话，同时清理 CSRF 与 Cookie；兜底确保线程上下文与会话彻底销毁。
        markNoStore();
        clearSessionSafely();
        return success(null);
    }

    @Override
    @GetMapping("/csrf")
    public Response<CsrfTokenResponseDTO> csrf() {
        markNoStore();
        CsrfToken token = servletRequest == null ? null : (CsrfToken) servletRequest.getAttribute(CsrfToken.class.getName());
        if (token == null) {
            throw new IllegalStateException("CSRF 过滤器未正确装配");
        }
        return success(CsrfTokenResponseDTO.builder().headerName(token.getHeaderName()).token(token.getToken()).build());
    }

    private String existingSessionId() {
        if (servletRequest == null) {
            return null;
        }
        HttpSession session = servletRequest.getSession(false);
        return session == null ? null : session.getId();
    }

    private void rotateSessionIdIfPresent() {
        if (servletRequest == null) {
            return;
        }
        HttpSession session = servletRequest.getSession(false);
        if (session != null) {
            try {
                servletRequest.changeSessionId();
            } catch (IllegalStateException e) {
                // 仅当会话已并发销毁（不再存在）时忽略，否则保持失败关闭。
                if (servletRequest.getSession(false) != null) {
                    throw e;
                }
            }
        }
    }

    private void clearSessionSafely() {
        try {
            Authentication current = SecurityContextHolder.getContext().getAuthentication();
            if (logoutHandler != null && servletRequest != null && servletResponse != null) {
                logoutHandler.logout(servletRequest, servletResponse, current);
            }
        } catch (RuntimeException cleanupFailure) {
            ControllerFailures.unexpected(log, cleanupFailure);
        } finally {
            invalidateSessionIfAlive();
            SecurityContextHolder.clearContext();
        }
    }

    private void invalidateSessionIfAlive() {
        if (servletRequest == null) {
            return;
        }
        try {
            HttpSession session = servletRequest.getSession(false);
            if (session != null) {
                session.invalidate();
            }
        } catch (IllegalStateException alreadyInvalidated) {
            // 会话已由前序 LogoutHandler 销毁，幂等忽略。
        } catch (RuntimeException cleanupFailure) {
            ControllerFailures.unexpected(log, cleanupFailure);
        }
    }

    private void markNoStore() {
        if (servletResponse != null) {
            servletResponse.setHeader("Cache-Control", "no-store");
        }
    }

    private CurrentUserResponseDTO toResponse(UserAccountAggregate account) {
        return CurrentUserResponseDTO.builder()
            .userId(account.getUserId())
            .username(account.getUsername())
            .displayName(account.getDisplayName())
            .status(account.getStatus().getCode())
            .build();
    }

    private <T> Response<T> success(T data) {
        return Response.<T>builder().code(ResponseCode.SUCCESS.getCode()).info(ResponseCode.SUCCESS.getInfo()).data(data).build();
    }

    private <T> Response<T> failure(String code, String info) {
        return Response.<T>builder().code(code).info(info).build();
    }
}
