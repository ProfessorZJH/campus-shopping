package cn.bugstack.ai.domain.fulfillment.adapter.repository;

import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import java.time.Instant;
import java.util.*;

/** 自提任务和核销事实的本地数据契约。 */
public interface IFulfillmentRepository {
    PickupVO pickup(String order, boolean lock);
    List<PickupVO> pickupsByOrders(List<String> orders);
    void insert(PickupVO task);
    void save(PickupVO task);
    void verify(String pickup, String actor);
    List<PickupVO> list(String merchant, String status, int offset, int size);

    default PickupVO findReadyByMerchantAndPinHash(String merchantId, String pinHash) {
        return null;
    }

    default PickupVO findReadyByMerchantAndPinHash(String merchantId, String pinHash, Instant now) {
        PickupVO matched = findReadyByMerchantAndPinHash(merchantId, pinHash);
        if (matched == null) {
            return null;
        }
        if (matched.expiresAt() != null && now != null && !now.isBefore(matched.expiresAt())) {
            return null;
        }
        return matched;
    }

    default boolean existsActivePin(String merchantId, String activePinHash, String excludeOrderId) {
        return false;
    }
}
