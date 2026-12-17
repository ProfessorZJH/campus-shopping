package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.config.ApiJsonConfig;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.trigger.http.RequestBodyLimitFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.HttpMethod;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.http.converter.json.Jackson2ObjectMapperBuilder;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.authentication.BadCredentialsException;
import org.springframework.security.web.csrf.DefaultCsrfToken;
import org.springframework.security.web.csrf.InvalidCsrfTokenException;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.validation.BeanPropertyBindingResult;
import org.springframework.validation.BindException;
import org.springframework.validation.FieldError;
import org.springframework.web.HttpMediaTypeNotAcceptableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MissingRequestHeaderException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.async.AsyncRequestNotUsableException;
import org.springframework.web.context.request.async.AsyncRequestTimeoutException;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;
import org.springframework.web.servlet.NoHandlerFoundException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

/** 覆盖 GlobalApiExceptionHandler 全部分支、traceId 透传、details 白名单、脱敏红线与 SSE 异常隔离。 */
class GlobalApiExceptionHandlerTest {

    private static final String TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";

    private ObjectMapper mapper;
    private GlobalApiExceptionHandler handler;
    private MockMvc mockMvc;

    @BeforeEach
    void setUp() {
        Jackson2ObjectMapperBuilder builder = new Jackson2ObjectMapperBuilder();
        new ApiJsonConfig().apiJsonContract().customize(builder);
        mapper = builder.build();
        handler = new GlobalApiExceptionHandler(mapper);
        mockMvc = MockMvcBuilders.standaloneSetup(new ProbeController())
            .setControllerAdvice(handler)
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();
        MDC.put("traceId", TRACE_ID);
    }

    @AfterEach
    void tearDown() {
        MDC.clear();
    }

    @Test
    void appExceptionMapsExactHttpStatusTraceIdAndRateLimitHeaders() throws Exception {
        MvcResult rateResult = mockMvc
            .perform(get("/api/v1/probe/rate-limit"))
            .andExpect(status().isTooManyRequests())
            .andExpect(header().string(HttpHeaders.RETRY_AFTER, "42"))
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
            .andReturn();
        JsonNode json = mapper.readTree(rateResult.getResponse().getContentAsString());
        assertEquals("A0007", json.get("code").asText());
        assertEquals(TRACE_ID, json.get("traceId").asText());
        assertTrue(json.get("data").isNull());
        assertEquals(42L, json.get("details").get("retryAfterSeconds").asLong());

        MvcResult unavailResult = mockMvc
            .perform(get("/api/v1/probe/service-unavailable"))
            .andExpect(status().isServiceUnavailable())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andReturn();
        JsonNode unavailJson = mapper.readTree(unavailResult.getResponse().getContentAsString());
        assertEquals("0003", unavailJson.get("code").asText());
        assertEquals(TRACE_ID, unavailJson.get("traceId").asText());
        assertFalse(unavailJson.has("details"), "无 details 时应省略该字段");

        // AppException 携带敏感凭据或 CRLF 时必须统一脱敏并清洗控制字符，防止凭据外泄与响应注入
        MvcResult leakyResult = mockMvc
            .perform(get("/api/v1/probe/leaky-app-ex"))
            .andExpect(status().isForbidden())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andReturn();
        String leakyBody = leakyResult.getResponse().getContentAsString();
        JsonNode leakyJson = mapper.readTree(leakyBody);
        assertEquals("A0006", leakyJson.get("code").asText());
        assertFalse(leakyBody.contains("leakedToken999"));
        assertFalse(leakyBody.contains("dbPass123"));
        assertFalse(leakyBody.contains("\\r"));
        assertFalse(leakyBody.contains("\\n"));
    }

    @Test
    void aiTurnCancelledAndTooLargeAndProtocolBadRequestAreMappedProperly() throws Exception {
        mockMvc
            .perform(get("/api/v1/probe/ai-cancelled"))
            .andExpect(status().isConflict())
            .andExpect(jsonPath("$.code").value("AI0007"))
            .andExpect(jsonPath("$.traceId").value(TRACE_ID));

        mockMvc.perform(get("/api/v1/probe/payload-too-large")).andExpect(status().isPayloadTooLarge()).andExpect(jsonPath("$.code").value("G0004"));

        mockMvc.perform(get("/api/v1/probe/max-upload")).andExpect(status().isPayloadTooLarge()).andExpect(jsonPath("$.code").value("G0004"));

        mockMvc.perform(get("/api/v1/probe/wrapped-too-large")).andExpect(status().isPayloadTooLarge()).andExpect(jsonPath("$.code").value("G0004"));

        MvcResult mismatchRes = mockMvc.perform(get("/api/v1/probe/price-mismatch")).andExpect(status().isBadRequest()).andReturn();
        JsonNode mismatchJson = mapper.readTree(mismatchRes.getResponse().getContentAsString());
        assertEquals("0002", mismatchJson.get("code").asText());
        assertEquals("价格条件必须为非负整数（单位：分）", mismatchJson.get("info").asText());

        MvcResult unreadableRes = mockMvc
            .perform(post("/api/v1/probe/json").contentType(MediaType.APPLICATION_JSON).content("{bad-json"))
            .andExpect(status().isBadRequest())
            .andReturn();
        String unreadableBody = unreadableRes.getResponse().getContentAsString();
        assertFalse(unreadableBody.contains("JsonParseException"));
        assertFalse(unreadableBody.contains("Unexpected character"));
    }

    @Test
    void bindExceptionExtractsWhitelistFieldsWithoutEchoingRejectedValue() throws Exception {
        MvcResult result = mockMvc.perform(get("/api/v1/probe/bind-error")).andExpect(status().isBadRequest()).andReturn();
        String body = result.getResponse().getContentAsString();
        JsonNode json = mapper.readTree(body);
        assertEquals("0002", json.get("code").asText());
        assertEquals("quantity", json.get("details").get("fields").get(0).get("field").asText());
        assertEquals("数量必须大于0", json.get("details").get("fields").get(0).get("reason").asText());
        assertFalse(body.contains("SECRET_RAW_BAD_INPUT"), "禁止回显用户提交的原始非法值");
    }

    @Test
    void securityResourceMethodMediaAndDataExceptionsAreTranslatedAndSanitized() throws Exception {
        mockMvc
            .perform(get("/api/v1/probe/auth-ex"))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(jsonPath("$.code").value("A0004"));

        mockMvc
            .perform(get("/api/v1/probe/csrf-ex"))
            .andExpect(status().isForbidden())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(jsonPath("$.code").value("A0005"));

        mockMvc
            .perform(get("/api/v1/probe/denied-ex"))
            .andExpect(status().isForbidden())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(jsonPath("$.code").value("A0006"));

        mockMvc.perform(get("/api/v1/probe/not-found")).andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value("G0001"));

        MvcResult methodRes = mockMvc
            .perform(get("/api/v1/probe/method-not-allowed"))
            .andExpect(status().isMethodNotAllowed())
            .andExpect(header().string(HttpHeaders.ALLOW, "POST, PUT"))
            .andReturn();
        JsonNode methodJson = mapper.readTree(methodRes.getResponse().getContentAsString());
        assertEquals("G0005", methodJson.get("code").asText());
        assertEquals(2, methodJson.get("details").get("allowMethods").size());

        mockMvc.perform(get("/api/v1/probe/unsupported-media")).andExpect(status().isUnsupportedMediaType()).andExpect(jsonPath("$.code").value("G0006"));

        // Accept: application/xml 时不得进入二次 406 协商循环
        mockMvc
            .perform(get("/api/v1/probe/not-acceptable").accept(MediaType.APPLICATION_XML))
            .andExpect(status().isNotAcceptable())
            .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
            .andExpect(jsonPath("$.code").value("G0007"));

        mockMvc.perform(get("/api/v1/probe/optimistic-lock")).andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("G0002"));

        mockMvc.perform(get("/api/v1/probe/lock-timeout")).andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("G0002"));

        // DuplicateKeyException 未被仓储翻译为业务 409 时必须兜底 500 UN_ERROR，绝不泄露表名/约束名
        MvcResult dupRes = mockMvc.perform(get("/api/v1/probe/duplicate-key")).andExpect(status().isInternalServerError()).andReturn();
        String dupBody = dupRes.getResponse().getContentAsString();
        assertTrue(dupBody.contains("\"code\":\"0001\""));
        assertFalse(dupBody.contains("uk_secret_constraint"));
    }

    @Test
    void redisDisconnectUnexpectedAndSpecialScopeBoundariesWorkSafely() throws Exception {
        mockMvc
            .perform(get("/api/v1/probe/redis-down"))
            .andExpect(status().isServiceUnavailable())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(jsonPath("$.code").value("0003"));

        MvcResult unexpectedRes = mockMvc.perform(get("/api/v1/probe/unexpected-sql")).andExpect(status().isInternalServerError()).andReturn();
        String unexpectedBody = unexpectedRes.getResponse().getContentAsString();
        assertEquals("0001", mapper.readTree(unexpectedBody).get("code").asText());
        assertEquals("系统暂不可用", mapper.readTree(unexpectedBody).get("info").asText());
        assertFalse(unexpectedBody.contains("SELECT"));
        assertFalse(unexpectedBody.contains("iam_user"));
        assertFalse(unexpectedBody.contains("RuntimeException"));

        // Accept: text/event-stream 建流前失败仍返回标准 JSON 401/429，不触发 406
        mockMvc
            .perform(get("/api/v1/probe/sse-precheck-fail").accept(MediaType.TEXT_EVENT_STREAM))
            .andExpect(status().isUnauthorized())
            .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
            .andExpect(jsonPath("$.code").value("A0004"))
            .andExpect(jsonPath("$.traceId").value(TRACE_ID));

        // Prometheus metrics 端点兜底异常保持 500 空体 fail-closed
        mockMvc
            .perform(get("/api/v1/admin/observability/metrics"))
            .andExpect(status().isInternalServerError())
            .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
            .andExpect(content().string(""));

        // 客户端断连静默返回 null，不写 JSON
        var brokenReq = new MockHttpServletRequest("GET", "/api/v1/ai/chat/stream");
        var brokenRes = new MockHttpServletResponse();
        assertNull(handler.handleClientDisconnect(new AsyncRequestNotUsableException("broken"), brokenReq, brokenRes));
        assertNull(handler.handleUnexpected(new IOException("Broken pipe"), brokenReq, brokenRes));
        assertEquals("", brokenRes.getContentAsString());

        // response.isCommitted() == true 时绝不二次写体或覆盖状态
        var committedReq = new MockHttpServletRequest("GET", "/api/v1/ai/chat/stream");
        var committedRes = new MockHttpServletResponse();
        committedRes.setStatus(200);
        committedRes.setCommitted(true);
        assertNull(handler.handleAppException(new AppException(ResponseCode.AI_UNAVAILABLE), committedReq, committedRes));
        assertEquals(200, committedRes.getStatus());
        assertEquals("", committedRes.getContentAsString());

        // 非 /api/** 路径必须重新抛出给 Spring 默认路由处理，不能包装为 API JSON
        var nonApiReq = new MockHttpServletRequest("GET", "/media/qiniu/missing.png");
        var nonApiRes = new MockHttpServletResponse();
        NoResourceFoundException notFound = new NoResourceFoundException(HttpMethod.GET, "/media/qiniu/missing.png");
        assertThrows(NoResourceFoundException.class, () -> handler.handleNotFound(notFound, nonApiReq, nonApiRes));
    }

    @RestController
    @RequestMapping("/api/v1")
    static class ProbeController {

        @GetMapping("/probe/rate-limit")
        public void rateLimit() {
            throw AppException.rateLimited(ResponseCode.AUTH_RATE_LIMITED, 42L);
        }

        @GetMapping("/probe/service-unavailable")
        public void serviceUnavailable() {
            throw new AppException(ResponseCode.SERVICE_UNAVAILABLE);
        }

        @GetMapping("/probe/leaky-app-ex")
        public void leakyAppEx() {
            throw new AppException(ResponseCode.AUTH_FORBIDDEN, "rejected\r\nBearer leakedToken999 password=dbPass123\nX-Injected: evil");
        }

        @GetMapping("/probe/ai-cancelled")
        public void aiCancelled() {
            throw new AiTurnCancelledException();
        }

        @GetMapping("/probe/payload-too-large")
        public void payloadTooLarge() throws RequestBodyLimitFilter.PayloadTooLargeException {
            throw new RequestBodyLimitFilter.PayloadTooLargeException();
        }

        @GetMapping("/probe/max-upload")
        public void maxUpload() {
            throw new MaxUploadSizeExceededException(3_000_000L);
        }

        @GetMapping("/probe/wrapped-too-large")
        public void wrappedTooLarge() {
            throw new HttpMessageNotReadableException("too big", new RequestBodyLimitFilter.PayloadTooLargeException(), (HttpInputMessage) null);
        }

        @GetMapping("/probe/price-mismatch")
        public void priceMismatch() {
            throw new MethodArgumentTypeMismatchException("abc", Long.class, "minPriceCent", null, new NumberFormatException("abc"));
        }

        @PostMapping("/probe/json")
        public void json(@RequestBody java.util.Map<String, Object> body) {}

        @GetMapping("/probe/bind-error")
        public void bindError() throws BindException {
            BeanPropertyBindingResult binding = new BeanPropertyBindingResult(new Object(), "order");
            binding.addError(new FieldError("order", "quantity", "SECRET_RAW_BAD_INPUT", false, null, null, "数量必须大于0"));
            throw new BindException(binding);
        }

        @GetMapping("/probe/auth-ex")
        public void authEx() {
            throw new BadCredentialsException("bad");
        }

        @GetMapping("/probe/csrf-ex")
        public void csrfEx() {
            throw new InvalidCsrfTokenException(new DefaultCsrfToken("X-CSRF-TOKEN", "_csrf", "expected"), "actual");
        }

        @GetMapping("/probe/denied-ex")
        public void deniedEx() {
            throw new AccessDeniedException("denied");
        }

        @GetMapping("/probe/not-found")
        public void notFound() throws NoHandlerFoundException {
            throw new NoHandlerFoundException("GET", "/api/v1/unknown", new HttpHeaders());
        }

        @GetMapping("/probe/method-not-allowed")
        public void methodNotAllowed() throws HttpRequestMethodNotSupportedException {
            throw new HttpRequestMethodNotSupportedException("GET", new java.util.LinkedHashSet<>(List.of("POST", "PUT")));
        }

        @GetMapping("/probe/unsupported-media")
        public void unsupportedMedia() throws HttpMediaTypeNotSupportedException {
            throw new HttpMediaTypeNotSupportedException(MediaType.TEXT_PLAIN, List.of(MediaType.APPLICATION_JSON));
        }

        @GetMapping("/probe/not-acceptable")
        public void notAcceptable() throws HttpMediaTypeNotAcceptableException {
            throw new HttpMediaTypeNotAcceptableException(List.of(MediaType.APPLICATION_JSON));
        }

        @GetMapping("/probe/optimistic-lock")
        public void optimisticLock() {
            throw new OptimisticLockingFailureException("version mismatch");
        }

        @GetMapping("/probe/lock-timeout")
        public void lockTimeout() {
            throw new CannotAcquireLockException("lock wait timeout");
        }

        @GetMapping("/probe/duplicate-key")
        public void duplicateKey() {
            throw new DuplicateKeyException("Duplicate entry for key uk_secret_constraint");
        }

        @GetMapping("/probe/redis-down")
        public void redisDown() {
            throw new RuntimeException("wrapper", new RedisConnectionFailureException("10.0.0.1:6379 refused"));
        }

        @GetMapping("/probe/unexpected-sql")
        public void unexpectedSql() {
            throw new RuntimeException("SELECT * FROM iam_user WHERE password='secret'");
        }

        @GetMapping(value = "/probe/sse-precheck-fail", produces = { MediaType.TEXT_EVENT_STREAM_VALUE, MediaType.APPLICATION_JSON_VALUE })
        public String ssePrecheckFail() {
            throw new AppException(ResponseCode.AUTH_UNAUTHENTICATED);
        }

        @GetMapping("/admin/observability/metrics")
        public String metricsFallback() {
            throw new IllegalStateException("internal prometheus failure");
        }
    }
}
