package cn.bugstack.ai.domain.fulfillment.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupStatusEnumVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.Objects;

/** 自提状态与令牌/6位核销码校验；与订单、库存的原子性由外层用例保证。 */
public final class PickupAggregate {

    private final PickupVO original;
    private PickupStatusEnumVO status;
    private String credentialHash;
    private Instant expiresAt;
    private String pickupCode;
    private String pinHash;
    private String activePinHash;

    public PickupAggregate(PickupVO original) {
        this.original = Objects.requireNonNull(original, "自提任务不能为空");
        status = PickupStatusEnumVO.fromCode(original.status());
        credentialHash = original.credentialHash();
        expiresAt = original.expiresAt();
        pickupCode = original.pickupCode() == null ? "" : original.pickupCode();
        pinHash = original.pinHash();
        activePinHash = original.activePinHash();
    }

    public boolean prepare() {
        if (status == PickupStatusEnumVO.READY || status == PickupStatusEnumVO.PREPARING) return false;
        require(status == PickupStatusEnumVO.WAIT_PREP, ResponseCode.PICKUP_STATE_INVALID);
        status = PickupStatusEnumVO.PREPARING;
        return true;
    }

    public boolean ready() {
        if (status == PickupStatusEnumVO.READY) return false;
        require(status == PickupStatusEnumVO.WAIT_PREP || status == PickupStatusEnumVO.PREPARING, ResponseCode.PICKUP_STATE_INVALID);
        status = PickupStatusEnumVO.READY;
        return true;
    }

    public void issue(String token, Instant expiresAt) {
        issue(token, null, expiresAt);
    }

    public void issue(String token, String pinCode, Instant expiresAt) {
        require(status == PickupStatusEnumVO.READY, ResponseCode.PICKUP_NOT_READY);
        require(
            token != null &&
                !token.isBlank() &&
                token.length() <= 128 &&
                !hasControlChar(token) &&
                token.equals(token.strip()) &&
                token.indexOf('|') < 0 &&
                expiresAt != null,
            ResponseCode.ILLEGAL_PARAMETER
        );
        if (pinCode != null) {
            require(!hasControlChar(pinCode), ResponseCode.ILLEGAL_PARAMETER);
            if (!pinCode.isBlank()) {
                require(pinCode.matches("\\d{6}"), ResponseCode.ILLEGAL_PARAMETER);
            }
        }
        credentialHash = Fingerprints.sha256(token);
        pinHash = pinCode == null || pinCode.isBlank() ? null : Fingerprints.sha256(pinCode);
        activePinHash = pinHash;
        this.expiresAt = expiresAt;
    }

    public boolean verify(String input, Instant now) {
        Objects.requireNonNull(now, "当前时间不能为空");
        require(input != null && !input.isBlank() && input.length() <= 200 && !hasControlChar(input) && credentialHash != null, ResponseCode.PICKUP_INVALID);
        String candidate = input.strip();
        boolean matched = false;
        String qrPrefix = "CS1|" + original.orderId() + "|";
        if (candidate.startsWith(qrPrefix)) {
            String rawToken = candidate.substring(qrPrefix.length());
            matched = constantTimeHashEquals(credentialHash, rawToken);
        } else if (candidate.matches("\\d{6}") && pinHash != null) {
            matched = constantTimeHashEquals(pinHash, candidate);
        } else {
            matched = constantTimeHashEquals(credentialHash, candidate);
        }
        require(matched, ResponseCode.PICKUP_INVALID);
        if (status == PickupStatusEnumVO.COMPLETED) return false;
        require(status == PickupStatusEnumVO.READY, ResponseCode.PICKUP_NOT_READY);
        require(expiresAt != null && now.isBefore(expiresAt), ResponseCode.PICKUP_INVALID);
        status = PickupStatusEnumVO.COMPLETED;
        // 核销进入终态后强制释放活跃 6 位短码槽位，允许同商户后续新单复用该短码。
        activePinHash = null;
        return true;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static boolean constantTimeHashEquals(String expectedHash, String raw) {
        if (expectedHash == null || raw == null || raw.isEmpty()) return false;
        return MessageDigest.isEqual(expectedHash.getBytes(StandardCharsets.UTF_8), Fingerprints.sha256(raw).getBytes(StandardCharsets.UTF_8));
    }

    public void cancel() {
        require(status != PickupStatusEnumVO.COMPLETED, ResponseCode.PICKUP_STATE_INVALID);
        status = PickupStatusEnumVO.CANCELED;
        // 取消进入终态后立即释放活跃 6 位短码槽位，避免作废订单长期占据短码空间。
        activePinHash = null;
    }

    public PickupStatusEnumVO state() {
        return status;
    }

    public boolean isTerminal() {
        return status == PickupStatusEnumVO.COMPLETED || status == PickupStatusEnumVO.CANCELED;
    }

    public PickupVO view() {
        return new PickupVO(
            original.id(),
            original.orderId(),
            original.merchantId(),
            original.storeId(),
            original.buyerId(),
            status.getCode(),
            credentialHash,
            expiresAt,
            pickupCode,
            pinHash,
            activePinHash
        );
    }
}
