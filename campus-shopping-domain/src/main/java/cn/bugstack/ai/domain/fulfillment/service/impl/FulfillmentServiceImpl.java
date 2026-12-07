package cn.bugstack.ai.domain.fulfillment.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.fulfillment.adapter.repository.IFulfillmentRepository;
import cn.bugstack.ai.domain.fulfillment.model.aggregate.PickupAggregate;
import cn.bugstack.ai.domain.fulfillment.model.valobj.*;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.security.SecureRandom;
import java.time.*;
import java.util.*;
import java.util.function.IntSupplier;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** 自提状态机实现，凭证为 256 位随机值及 6 位短码，仅保存 SHA-256 摘要并通过活跃短码唯一索引防碰撞。 */
@Service
public class FulfillmentServiceImpl implements IFulfillmentService {

    private static final int MAX_PIN_ISSUE_ATTEMPTS = 8;
    private static final int PIN_MIN = 100_000;
    private static final int PIN_BOUND = 900_000;

    private final IFulfillmentRepository repository;
    private final Clock clock;
    private final SecureRandom random = new SecureRandom();
    private final IntSupplier pinCodeSupplier;

    @Autowired
    public FulfillmentServiceImpl(IFulfillmentRepository repository, Clock clock) {
        this(repository, clock, null);
    }

    /** 支持测试注入确定性 6 位短码生成器以验证碰撞重试与失败关闭边界。 */
    public FulfillmentServiceImpl(IFulfillmentRepository repository, Clock clock, IntSupplier pinCodeSupplier) {
        this.repository = repository;
        this.clock = clock;
        this.pinCodeSupplier = pinCodeSupplier;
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
        return repository.findReadyByMerchantAndPinHash(merchant.strip(), Fingerprints.sha256(pinCode.strip()), clock.instant());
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
        PickupVO original = repository.pickup(cleanOrder, true);
        require(original != null, ResponseCode.NOT_FOUND);
        // 先行校验 READY 状态，避免非就绪任务进入 6 位短码碰撞重试循环。
        PickupAggregate precheck = new PickupAggregate(original);
        require(precheck.state() == PickupStatusEnumVO.READY, ResponseCode.PICKUP_NOT_READY);

        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        Instant expires = clock.instant().plusSeconds(1200);

        for (int attempt = 1; attempt <= MAX_PIN_ISSUE_ATTEMPTS; attempt++) {
            String pinCode = nextSixDigitPin();
            String pinHash = Fingerprints.sha256(pinCode);
            // 先查同商户其他订单的活跃短码占位减少无谓 DB 冲突，再由 uk_pickup_merchant_active_pin 守住并发竞态终线。
            if (repository.existsActivePin(original.merchantId(), pinHash, cleanOrder)) {
                continue;
            }
            PickupAggregate candidate = new PickupAggregate(original);
            candidate.issue(token, pinCode, expires);
            PickupVO saved = candidate.view();
            try {
                repository.save(saved);
                return new PickupTokenVO(token, expires, saved.pickupCode(), pinCode, "CS1|" + cleanOrder + "|" + token);
            } catch (DataIntegrityViolationException conflict) {
                if (attempt == MAX_PIN_ISSUE_ATTEMPTS) {
                    throw new AppException(ResponseCode.STATE_CONFLICT);
                }
            }
        }
        throw new AppException(ResponseCode.STATE_CONFLICT);
    }

    private String nextSixDigitPin() {
        int raw = pinCodeSupplier != null ? pinCodeSupplier.getAsInt() : PIN_MIN + random.nextInt(PIN_BOUND);
        return String.format(Locale.ROOT, "%06d", Math.floorMod(raw, 1_000_000));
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
