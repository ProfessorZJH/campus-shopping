package cn.bugstack.ai.trigger.http;

import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.ServletOutputStream;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;

/** 协议层与过滤器统一错误写出器：只输出白名单字段与 traceId，不泄露堆栈或内部细节。 */
public final class ApiErrorWriter {

    private ApiErrorWriter() {}

    public static void write(ObjectMapper mapper, HttpServletResponse response, ResponseCode code) throws IOException {
        ResponseCode effective = code == null ? ResponseCode.UN_ERROR : code;
        write(mapper, response, effective.getHttpStatus(), effective, effective.getInfo(), null);
    }

    public static void write(ObjectMapper mapper, HttpServletResponse response, ResponseCode code, String safeInfo, Map<String, Object> details)
        throws IOException {
        ResponseCode effective = code == null ? ResponseCode.UN_ERROR : code;
        write(mapper, response, effective.getHttpStatus(), effective, safeInfo, details);
    }

    public static void write(ObjectMapper mapper, HttpServletResponse response, int status, ResponseCode code) throws IOException {
        ResponseCode effective = code == null ? ResponseCode.UN_ERROR : code;
        write(mapper, response, status, effective, effective.getInfo(), null);
    }

    public static void write(ObjectMapper mapper, HttpServletResponse response, int status, ResponseCode code, String info) throws IOException {
        write(mapper, response, status, code, info, null);
    }

    public static void write(ObjectMapper mapper, HttpServletResponse response, int status, ResponseCode code, String safeInfo, Map<String, Object> details)
        throws IOException {
        if (response == null || response.isCommitted()) {
            return;
        }
        response.resetBuffer();
        if (status == 401 || status == 403 || status == 429 || status == 503) {
            response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
        }
        response.setStatus(status);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        Response<Void> payload = ApiResponses.rejected(code, safeInfo, details);
        try {
            mapper.writeValue(response.getWriter(), payload);
        } catch (IllegalStateException outputStreamAlreadyOpened) {
            byte[] bytes = mapper.writeValueAsBytes(payload);
            ServletOutputStream out = response.getOutputStream();
            out.write(bytes);
            out.flush();
        }
    }
}
