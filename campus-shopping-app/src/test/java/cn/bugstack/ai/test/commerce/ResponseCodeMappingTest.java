package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;

/** 校验全量 ResponseCode HTTP 状态码映射、唯一性与 AppException 安全上下文。 */
class ResponseCodeMappingTest {

    private static final Set<Integer> ALLOWED_HTTP_STATUSES = Set.of(200, 201, 204, 400, 401, 403, 404, 405, 406, 409, 413, 415, 422, 429, 500, 503);

    @Test
    void allResponseCodesHaveUniqueBusinessCodeValidHttpStatusAndOperationalFlags() {
        ResponseCode[] all = ResponseCode.values();
        assertEquals(45, all.length, "ResponseCode 枚举数量应为 45（原 42 + Wave 4 新增 3）");

        Set<String> seenCodes = new HashSet<>();
        for (ResponseCode rc : all) {
            assertNotNull(rc.getCode());
            assertFalse(rc.getCode().isBlank(), rc.name() + " code 不能为空");
            assertTrue(seenCodes.add(rc.getCode()), "重复的业务码: " + rc.getCode());
            assertNotNull(rc.getInfo());
            assertFalse(rc.getInfo().isBlank(), rc.name() + " info 不能为空");
            assertTrue(ALLOWED_HTTP_STATUSES.contains(rc.getHttpStatus()), rc.name() + " HTTP 状态码不在白名单内: " + rc.getHttpStatus());
            assertSame(rc, ResponseCode.fromCode(rc.getCode()));
            if (rc == ResponseCode.SUCCESS) {
                assertEquals(200, rc.getHttpStatus());
            } else {
                assertTrue(rc.getHttpStatus() >= 400, rc.name() + " 错误码 HTTP 状态应 >= 400");
            }
            boolean expectedOperational = rc == ResponseCode.UN_ERROR || rc == ResponseCode.SERVICE_UNAVAILABLE || rc == ResponseCode.AI_UNAVAILABLE;
            assertEquals(expectedOperational, rc.isOperationalFailure(), rc.name() + " operationalFailure 判定异常");
        }
        assertThrows(IllegalArgumentException.class, () -> ResponseCode.fromCode("UNKNOWN_9999"));
    }

    @Test
    void wave4AddedCodesAndMappingsMatchContract() {
        assertEquals("0003", ResponseCode.SERVICE_UNAVAILABLE.getCode());
        assertEquals(503, ResponseCode.SERVICE_UNAVAILABLE.getHttpStatus());
        assertEquals("AI0006", ResponseCode.AI_STREAM_BUSY.getCode());
        assertEquals(429, ResponseCode.AI_STREAM_BUSY.getHttpStatus());
        assertEquals("AI0007", ResponseCode.AI_TURN_CANCELLED.getCode());
        assertEquals(409, ResponseCode.AI_TURN_CANCELLED.getHttpStatus());
        assertEquals(409, ResponseCode.AUTH_USERNAME_EXISTS.getHttpStatus());
        assertEquals(403, ResponseCode.AUTH_ACCOUNT_DISABLED.getHttpStatus());
        assertEquals(422, ResponseCode.STOCK_NOT_ENOUGH.getHttpStatus());
        assertEquals(422, ResponseCode.PRODUCT_UNAVAILABLE.getHttpStatus());
        assertEquals(409, ResponseCode.PRICE_CHANGED.getHttpStatus());
        assertEquals(503, ResponseCode.AI_UNAVAILABLE.getHttpStatus());
    }

    @Test
    void appExceptionPreservesTypedResponseCodeAndFiltersDetailsWhitelist() {
        AppException rateLimited = AppException.rateLimited(ResponseCode.AUTH_RATE_LIMITED, 42L);
        assertSame(ResponseCode.AUTH_RATE_LIMITED, rateLimited.getResponseCode());
        assertEquals(429, rateLimited.getHttpStatus());
        assertEquals("A0007", rateLimited.getCode());
        assertEquals(42L, rateLimited.getRetryAfterSeconds());
        assertEquals(Map.of("retryAfterSeconds", 42L), rateLimited.getDetails());

        AppException filtered = new AppException(
            ResponseCode.ILLEGAL_PARAMETER,
            "自定义安全提示",
            Map.of("fields", java.util.List.of(), "sql", "SELECT * FROM iam_user", "stackTrace", "leak"),
            0L,
            null
        );
        assertEquals(400, filtered.getHttpStatus());
        assertEquals("自定义安全提示", filtered.getInfo());
        assertNotNull(filtered.getDetails());
        assertTrue(filtered.getDetails().containsKey("fields"));
        assertFalse(filtered.getDetails().containsKey("sql"));
        assertFalse(filtered.getDetails().containsKey("stackTrace"));
    }
}
