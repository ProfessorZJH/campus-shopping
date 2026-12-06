package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.*;
import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.api.IFulfillmentApi;
import cn.bugstack.ai.api.dto.OrderResponseDTO;
import cn.bugstack.ai.api.dto.TokenResponseDTO;
import cn.bugstack.ai.api.dto.VerifyPickupRequestDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.web.bind.annotation.*;

/** HTTP 入口只做协议转换、可信身份提取、输入边界卫生校验和响应封装。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class FulfillmentController implements IFulfillmentApi {

    private static final int MAX_ID_LENGTH = 64;
    private static final int MAX_RAW_ID_LENGTH = 128;
    private static final int MAX_TOKEN_LENGTH = 128;
    private static final int MAX_QR_CREDENTIAL_LENGTH = 200;

    @Resource
    private IOrderLifecycleCase lifecycle;

    /** 开始备货。 */
    @Override
    @PostMapping("/merchants/{merchantId}/orders/{orderId}/prepare")
    public Response<Void> prepare(@PathVariable("merchantId") String merchantId, @PathVariable("orderId") String orderId, Principal principal) {
        return execute(() -> {
            String actorId = cleanActor(principal);
            lifecycle.startPreparing(actorId, cleanId(merchantId), cleanId(orderId));
            return null;
        });
    }

    /** 备货完成。 */
    @Override
    @PostMapping("/merchants/{merchantId}/orders/{orderId}/ready")
    public Response<Void> ready(@PathVariable("merchantId") String merchantId, @PathVariable("orderId") String orderId, Principal principal) {
        return execute(() -> {
            String actorId = cleanActor(principal);
            lifecycle.markReady(actorId, cleanId(merchantId), cleanId(orderId));
            return null;
        });
    }

    /** 本人领取或重新签发自提凭证，旧凭证立即失效。 */
    @Override
    @PostMapping("/orders/{orderId}/pickup-token")
    public Response<TokenResponseDTO> token(@PathVariable("orderId") String orderId, Principal principal) {
        return execute(() -> {
            String actorId = cleanActor(principal);
            var token = lifecycle.issuePickupToken(actorId, cleanId(orderId));
            return TokenResponseDTO.builder()
                .token(token.token())
                .expiresAt(token.expiresAt())
                .pickupCode(token.pickupCode())
                .pinCode(token.pinCode())
                .qrPayload(token.qrPayload())
                .build();
        });
    }

    /** 店员单次核销，订单完成和库存出库原子提交。 */
    @Override
    @PostMapping("/merchants/{merchantId}/orders/{orderId}/verify")
    public Response<OrderResponseDTO> verify(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("orderId") String orderId,
        @RequestBody VerifyPickupRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actorId = cleanActor(principal);
            String cleanMerchantId = cleanId(merchantId);
            String cleanOrderId = cleanId(orderId);
            String credential = cleanPickupCredential(required(request).getToken(), false);
            var o = lifecycle.verifyPickup(actorId, cleanMerchantId, cleanOrderId, credential);
            return ApiViews.order(o);
        });
    }

    /** 商户快捷核销：支持 6 位核销码或扫码载荷 CS1|orderId|token。 */
    @Override
    @PostMapping("/merchants/{merchantId}/pickups/quick-verify")
    public Response<OrderResponseDTO> quickVerify(
        @PathVariable("merchantId") String merchantId,
        @RequestBody VerifyPickupRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actorId = cleanActor(principal);
            String cleanMerchantId = cleanId(merchantId);
            String credential = cleanPickupCredential(required(request).getToken(), true);
            var o = lifecycle.quickVerifyPickup(actorId, cleanMerchantId, credential);
            return ApiViews.order(o);
        });
    }

    /** 先鉴权后校验载荷，拒绝空白、控制字符及超长操作人身份。 */
    private static String cleanActor(Principal principal) {
        String rawActor = actor(principal);
        require(
            rawActor.length() <= MAX_RAW_ID_LENGTH &&
                !rawActor.isBlank() &&
                !hasControlChar(rawActor) &&
                rawActor.strip().length() <= MAX_ID_LENGTH,
            ResponseCode.AUTH_UNAUTHENTICATED
        );
        return rawActor.strip();
    }

    private static String cleanId(String value) {
        require(value != null && value.length() <= MAX_RAW_ID_LENGTH && !value.isBlank() && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        String cleaned = value.strip();
        require(cleaned.length() <= MAX_ID_LENGTH && !hasWhitespace(cleaned), ResponseCode.ILLEGAL_PARAMETER);
        return cleaned;
    }

    /** 校验 6 位自提码、CS1|orderId|token 二维码载荷或单单核销令牌；失败仅返回通用业务码，绝不回显凭证原文。 */
    private static String cleanPickupCredential(String rawToken, boolean quickMode) {
        require(
            rawToken != null && rawToken.length() <= MAX_QR_CREDENTIAL_LENGTH && !rawToken.isBlank() && !hasControlChar(rawToken),
            ResponseCode.ILLEGAL_PARAMETER
        );
        String cleaned = rawToken.strip();
        require(!cleaned.isEmpty() && cleaned.length() <= MAX_QR_CREDENTIAL_LENGTH && !hasWhitespace(cleaned), ResponseCode.ILLEGAL_PARAMETER);
        if (cleaned.startsWith("CS1|")) {
            String[] parts = cleaned.split("\\|", -1);
            require(
                parts.length == 3 &&
                    !parts[1].isEmpty() &&
                    parts[1].length() <= MAX_ID_LENGTH &&
                    !parts[2].isEmpty() &&
                    parts[2].length() <= MAX_TOKEN_LENGTH,
                ResponseCode.ILLEGAL_PARAMETER
            );
            return cleaned;
        }
        if (isSixDigitPin(cleaned)) {
            return cleaned;
        }
        require(!quickMode && cleaned.length() <= MAX_TOKEN_LENGTH && cleaned.indexOf('|') < 0, ResponseCode.ILLEGAL_PARAMETER);
        return cleaned;
    }

    private static boolean isSixDigitPin(String value) {
        if (value.length() != 6) return false;
        for (int i = 0; i < 6; i++) {
            char ch = value.charAt(i);
            if (ch < '0' || ch > '9') return false;
        }
        return true;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static boolean hasWhitespace(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isWhitespace(value.charAt(i))) return true;
        }
        return false;
    }

    private <T> Response<T> execute(Supplier<T> action) {
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
