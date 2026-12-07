package cn.bugstack.ai.domain.fulfillment.model.valobj;

import java.time.*;
import java.util.*;

/** 自提任务；只存凭证摘要与 6 位码摘要，activePinHash 仅在 READY 态非空并受唯一索引约束，不在商户列表暴露给无权用户。 */
public record PickupVO(
    String id,
    String orderId,
    String merchantId,
    String storeId,
    String buyerId,
    String status,
    String credentialHash,
    Instant expiresAt,
    String pickupCode,
    String pinHash,
    String activePinHash
) {
    /** 兼容历史 8 参构造。 */
    public PickupVO(String id, String orderId, String merchantId, String storeId, String buyerId, String status, String credentialHash, Instant expiresAt) {
        this(id, orderId, merchantId, storeId, buyerId, status, credentialHash, expiresAt, "", null, null);
    }

    /** 兼容历史 10 参构造；READY 态默认以 pinHash 占位 activePinHash，其余状态置空。 */
    public PickupVO(
        String id,
        String orderId,
        String merchantId,
        String storeId,
        String buyerId,
        String status,
        String credentialHash,
        Instant expiresAt,
        String pickupCode,
        String pinHash
    ) {
        this(
            id,
            orderId,
            merchantId,
            storeId,
            buyerId,
            status,
            credentialHash,
            expiresAt,
            pickupCode,
            pinHash,
            PickupStatusEnumVO.READY.getCode().equals(status) ? pinHash : null
        );
    }

    public PickupVO {
        PickupStatusEnumVO state = PickupStatusEnumVO.fromCode(status);
        pickupCode = pickupCode == null ? "" : pickupCode;
        if (state != PickupStatusEnumVO.READY || pinHash == null || pinHash.isBlank() || activePinHash == null || activePinHash.isBlank()) {
            activePinHash = null;
        }
    }

    public PickupStatusEnumVO state() {
        return PickupStatusEnumVO.fromCode(status);
    }
}
