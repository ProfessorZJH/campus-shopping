package cn.bugstack.ai.domain.fulfillment.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.fulfillment.adapter.repository.IFulfillmentRepository;
import cn.bugstack.ai.domain.fulfillment.model.aggregate.PickupAggregate;
import cn.bugstack.ai.domain.fulfillment.model.valobj.*;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.security.SecureRandom;
import java.time.*;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** 自提状态机实现，凭证为 256 位随机值及 6 位短码，仅保存 SHA-256 摘要。 */
@Service
public class FulfillmentServiceImpl implements IFulfillmentService {

    private final IFulfillmentRepository repository;
    private final Clock clock;
    private final SecureRandom random = new SecureRandom();

    public FulfillmentServiceImpl(IFulfillmentRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void create(String order, String merchant, String store, String buyer) {
        create(order, merchant, store, buyer, "");
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void create(String order, String merchant, String store, String buyer, String pickupCode) {
        String cleanOrder = cleanId(order, "订单编号", 64);
        String cleanMerchant = cleanId(merchant, "商户编号", 64);
        String cleanStore = cleanId(store, "门店编号", 64);
        String cleanBuyer = cleanId(buyer, "买家编号", 64);
        require(pickupCode == null || !hasControlChar(pickupCode), ResponseCode.ILLEGAL_PARAMETER);
        PickupVO old = repository.pickup(cleanOrder, true);
        if (old != null) {
            require(
                old.merchantId().equals(cleanMerchant) && old.storeId().equals(cleanStore) && old.buyerId().equals(cleanBuyer),
                ResponseCode.STATE_CONFLICT
            );
            return;
        }
        String cleanCode = optional(pickupCode, 16);
        repository.insert(
            new PickupVO(
                UUID.randomUUID().toString(),
                cleanOrder,
                cleanMerchant,
                cleanStore,
                cleanBuyer,
                PickupStatusEnumVO.WAIT_PREP.getCode(),
                null,
                null,
                cleanCode,
                null
            )
        );
    }

    public List<PickupVO> pickupsByOrders(List<String> orders) {
        require(orders != null && orders.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        return repository.pickupsByOrders(orders);
    }

    @Override
    public PickupVO pickup(String order) {
        return repository.pickup(cleanId(order, "订单编号", 64), false);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public PickupVO pickupForUpdate(String order) {
        return repository.pickup(cleanId(order, "订单编号", 64), true);
    }

    @Override
    public PickupVO findReadyByMerchantAndPin(String merchant, String pinCode) {
        if (
            merchant == null ||
            merchant.isBlank() ||
            hasControlChar(merchant) ||
            merchant.strip().length() > 64 ||
            pinCode == null ||
            hasControlChar(pinCode) ||
            !pinCode.strip().matches("\\d{6}")
        ) return null;
        return repository.findReadyByMerchantAndPinHash(merchant.strip(), Fingerprints.sha256(pinCode.strip()));
    }

    private PickupAggregate required(String order) {
        PickupVO p = repository.pickup(cleanId(order, "订单编号", 64), true);
        require(p != null, ResponseCode.NOT_FOUND);
        return new PickupAggregate(p);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public boolean startPreparing(String order) {
        PickupAggregate p = required(order);
        boolean changed = p.prepare();
        if (changed) repository.save(p.view());
        return changed;
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public boolean markReady(String order) {
        PickupAggregate p = required(order);
        boolean changed = p.ready();
        if (changed) repository.save(p.view());
        return changed;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public PickupTokenVO issue(String order) {
        String cleanOrder = cleanId(order, "订单编号", 64);
        PickupAggregate p = required(cleanOrder);
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        String pinCode = String.valueOf(100000 + random.nextInt(900000));
        Instant expires = clock.instant().plusSeconds(1200);
        p.issue(token, pinCode, expires);
        PickupVO saved = p.view();
        repository.save(saved);
        return new PickupTokenVO(token, expires, saved.pickupCode(), pinCode, "CS1|" + cleanOrder + "|" + token);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public boolean verify(String order, String token, String actor) {
        String cleanOrder = cleanId(order, "订单编号", 64);
        String cleanActor = cleanId(actor, "操作人", 64);
        PickupAggregate p = required(cleanOrder);
        boolean changed = p.verify(token, clock.instant());
        if (changed) {
            repository.save(p.view());
            repository.verify(p.view().id(), cleanActor);
        }
        return changed;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void cancel(String order) {
        PickupAggregate p = required(order);
        boolean alreadyCanceled = p.state() == PickupStatusEnumVO.CANCELED;
        p.cancel();
        if (!alreadyCanceled) repository.save(p.view());
    }

    public List<PickupVO> list(String merchant, String status, int page, int size) {
        return repository.list(merchant, PickupStatusEnumVO.filter(status), offset(page, size), size);
    }

    private static String cleanId(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
