package cn.bugstack.ai.test.identity;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.trigger.http.AuthenticationRateFilter;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

class ProtocolBoundaryTest {

    @Test
    void globalHandlerMapsApiBusinessAndUnexpectedRuntimeExceptionsWithoutLeakingDetails() throws Exception {
        var mapper = new ObjectMapper();
        var handler = new GlobalApiExceptionHandler(mapper);
        var request = new MockHttpServletRequest("GET", "/api/v1/orders");
        var response = new MockHttpServletResponse();

        var business = handler.handleAppException(new AppException(ResponseCode.ORDER_STATE_INVALID), request, response);
        assertNotNull(business);
        assertEquals(409, business.getStatusCode().value());
        assertEquals(ResponseCode.ORDER_STATE_INVALID.getCode(), business.getBody().getCode());
        assertNull(business.getBody().getData());

        var unexpected = handler.handleUnexpected(new IllegalStateException("private detail"), request, response);
        assertNotNull(unexpected);
        assertEquals(500, unexpected.getStatusCode().value());
        assertEquals(ResponseCode.UN_ERROR.getCode(), unexpected.getBody().getCode());
        assertFalse(unexpected.getBody().getInfo().contains("private detail"));

        var nonApi = new MockHttpServletRequest("GET", "/media/example.png");
        assertThrows(IllegalStateException.class, () -> handler.handleUnexpected(new IllegalStateException("non-api"), nonApi, new MockHttpServletResponse()));
    }

    @Test
    void globalHandlerProvidesExplicitPriceFilterMessageOnTypeMismatch() throws Exception {
        var mapper = new ObjectMapper();
        var handler = new GlobalApiExceptionHandler(mapper);
        var priceMismatch = new org.springframework.web.method.annotation.MethodArgumentTypeMismatchException(
            "abc",
            Long.class,
            "minPriceCent",
            null,
            new NumberFormatException("For input string: \"abc\"")
        );
        var priceRequest = new MockHttpServletRequest("GET", "/api/v1/products");
        var priceResponse = new MockHttpServletResponse();
        var priceEntity = handler.handleProtocolBadRequest(priceMismatch, priceRequest, priceResponse);
        assertNotNull(priceEntity);
        assertEquals(400, priceEntity.getStatusCode().value());
        assertEquals("0002", priceEntity.getBody().getCode());
        assertEquals("价格条件必须为非负整数（单位：分）", priceEntity.getBody().getInfo());

        var sizeMismatch = new org.springframework.web.method.annotation.MethodArgumentTypeMismatchException(
            "abc",
            Integer.class,
            "size",
            null,
            new NumberFormatException("For input string: \"abc\"")
        );
        var sizeRequest = new MockHttpServletRequest("GET", "/api/v1/products/page");
        var sizeResponse = new MockHttpServletResponse();
        var sizeEntity = handler.handleProtocolBadRequest(sizeMismatch, sizeRequest, sizeResponse);
        assertNotNull(sizeEntity);
        assertEquals(400, sizeEntity.getStatusCode().value());
        assertEquals("非法参数", sizeEntity.getBody().getInfo());
    }

    @Test
    void registrationRetryAfterMatchesItsFiveMinuteWindow() throws Exception {
        verifyRateLimit("/api/v1/auth/register", 30, 299, 300);
        verifyRateLimit("/api/v1/auth/login", 300, 59, 60);
    }

    private void verifyRateLimit(String path, int limit, int minimum, int maximum) throws Exception {
        var mapper = new ObjectMapper();
        var filter = new AuthenticationRateFilter(
            mapper,
            true,
            new cn.bugstack.ai.infrastructure.adapter.repository.RequestQuotaRepository(
                new org.springframework.beans.factory.support.DefaultListableBeanFactory().getBeanProvider(
                    cn.bugstack.ai.infrastructure.redis.RedisClients.class
                )
            )
        );
        var request = new MockHttpServletRequest("POST", path);
        for (int i = 0; i < limit; i++) {
            var allowed = new MockHttpServletResponse();
            filter.doFilter(request, allowed, (r, s) -> s.getWriter().write("allowed"));
            assertEquals("allowed", allowed.getContentAsString());
        }
        var rejected = new MockHttpServletResponse();
        filter.doFilter(request, rejected, (r, s) -> fail("超限请求不得进入后续过滤器"));
        assertEquals(429, rejected.getStatus());
        assertEquals("A0007", mapper.readTree(rejected.getContentAsString()).get("code").asText());
        int retry = Integer.parseInt(rejected.getHeader("Retry-After"));
        assertTrue(retry >= minimum && retry <= maximum);
    }
}
