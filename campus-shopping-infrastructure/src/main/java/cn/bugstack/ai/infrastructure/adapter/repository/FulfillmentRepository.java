package cn.bugstack.ai.infrastructure.adapter.repository;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.fulfillment.adapter.repository.IFulfillmentRepository;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.infrastructure.dao.IFulfillmentDao;
import cn.bugstack.ai.infrastructure.dao.po.PickupPO;
import cn.bugstack.ai.types.enums.ResponseCode;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.*;
import org.springframework.stereotype.Repository;

/**
 * 仓储映射不决定核销资格；核销日志禁止存储明文令牌。
 */
@Repository
public class FulfillmentRepository implements IFulfillmentRepository {

    public List<PickupVO> pickupsByOrders(List<String> orders) {
        return orders.isEmpty() ? List.of() : dao.pickupsByOrders(orders).stream().map(this::convert).toList();
    }

    @Resource
    private IFulfillmentDao dao;

    public PickupVO pickup(String order, boolean lock) {
        return convert(dao.pickup(order, lock));
    }

    public void insert(PickupVO p) {
        dao.insert(po(p));
    }

    public void save(PickupVO p) {
        require(dao.save(po(p)) == 1, ResponseCode.NOT_FOUND);
    }

    public void verify(String pickup, String actor) {
        dao.verify(UUID.randomUUID().toString(), pickup, actor);
    }

    public List<PickupVO> list(String merchant, String status, int offset, int size) {
        return dao.list(merchant, status, offset, size).stream().map(this::convert).toList();
    }

    @Override
    public PickupVO findReadyByMerchantAndPinHash(String merchantId, String pinHash) {
        return findReadyByMerchantAndPinHash(merchantId, pinHash, Instant.now());
    }

    @Override
    public PickupVO findReadyByMerchantAndPinHash(String merchantId, String pinHash, Instant now) {
        Instant effectiveNow = now == null ? Instant.now() : now;
        List<PickupPO> rows = dao.findReadyByMerchantAndPinHash(merchantId, pinHash, effectiveNow);
        if (rows == null || rows.isEmpty()) {
            return null;
        }
        // 唯一索引下活跃短码物理上限为 1；若返回多行立即失败关闭以杜绝跨买家错核销。
        require(rows.size() == 1, ResponseCode.STATE_CONFLICT);
        return convert(rows.get(0));
    }

    @Override
    public boolean existsActivePin(String merchantId, String activePinHash, String excludeOrderId) {
        if (merchantId == null || activePinHash == null) {
            return false;
        }
        return dao.countActivePin(merchantId, activePinHash, excludeOrderId == null ? "" : excludeOrderId) > 0;
    }

    private PickupVO convert(PickupPO p) {
        return p == null
            ? null
            : new PickupVO(
                  p.getId(),
                  p.getOrderId(),
                  p.getMerchantId(),
                  p.getStoreId(),
                  p.getBuyerId(),
                  p.getStatus(),
                  p.getCredentialHash(),
                  p.getExpiresAt(),
                  p.getPickupCode() == null ? "" : p.getPickupCode(),
                  p.getPinHash(),
                  p.getActivePinHash()
              );
    }

    private PickupPO po(PickupVO p) {
        return PickupPO.builder()
            .id(p.id())
            .orderId(p.orderId())
            .merchantId(p.merchantId())
            .storeId(p.storeId())
            .buyerId(p.buyerId())
            .status(p.status())
            .credentialHash(p.credentialHash())
            .expiresAt(p.expiresAt())
            .pickupCode(p.pickupCode() == null ? "" : p.pickupCode())
            .pinHash(p.pinHash())
            .activePinHash(p.activePinHash())
            .build();
    }
}
