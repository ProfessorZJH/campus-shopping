package cn.bugstack.ai.domain.trading.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.adapter.repository.IAfterSaleRepository;
import cn.bugstack.ai.domain.trading.model.aggregate.AfterSaleAggregate;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.*;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IAfterSaleService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.*;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** AfterSale 领域能力；跨领域事务由 Case 编排。 */
@Service
public class AfterSaleServiceImpl implements IAfterSaleService, IAfterSaleQueryService {

    private final IAfterSaleRepository repository;
    private final Clock clock;

    public AfterSaleServiceImpl(IAfterSaleRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    public List<AfterSaleVO> afterSalesByOrders(List<String> orders) {
        require(orders != null && orders.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        return repository.afterSalesByOrders(orders);
    }

    public long countAfterSales(String buyer, String merchant, String status) {
        return repository.countAfterSales(buyer, merchant, AfterSaleStatusEnumVO.filter(status));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public AfterSaleVO afterSaleForUpdate(String order) {
        return repository.afterSale(cleanId(order, "订单编号", 64), true);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public AfterSaleVO requestAfterSale(OrderAggregate order, String buyer, String reason) {
        return requestAfterSale(order, buyer, reason, "");
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public AfterSaleVO requestAfterSale(OrderAggregate order, String buyer, String reason, String evidenceImageUrl) {
        Objects.requireNonNull(order, "订单不能为空");
        AfterSaleVO previous = repository.afterSale(order.getId(), true);
        AfterSaleVO result = AfterSaleAggregate.request(order, buyer, reason, evidenceImageUrl, previous, UUID.randomUUID().toString(), clock.instant());
        if (previous == null) repository.insertAfterSale(result);
        return result;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public boolean rejectAfterSale(String order, String reason) {
        AfterSaleAggregate aggregate = requireAfterSale(order);
        if (!aggregate.reject(reason)) return false;
        saveAfterSale(aggregate);
        return true;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public AfterSaleVO appeal(OrderAggregate order, String buyer) {
        Objects.requireNonNull(order, "订单不能为空");
        AfterSaleAggregate aggregate = requireAfterSale(order.getId());
        if (aggregate.appeal(order, buyer)) saveAfterSale(aggregate);
        return aggregate.view();
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void approveAfterSale(String order, String reason) {
        AfterSaleAggregate aggregate = requireAfterSale(order);
        aggregate.approve(reason);
        saveAfterSale(aggregate);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void requirePickupAllowed(String order) {
        AfterSaleVO value = repository.afterSale(cleanId(order, "订单编号", 64), true);
        if (value != null) new AfterSaleAggregate(value).requirePickupAllowed();
    }

    private AfterSaleAggregate requireAfterSale(String order) {
        AfterSaleVO value = repository.afterSale(cleanId(order, "订单编号", 64), true);
        require(value != null, ResponseCode.NOT_FOUND);
        return new AfterSaleAggregate(value);
    }

    private void saveAfterSale(AfterSaleAggregate aggregate) {
        AfterSaleVO value = aggregate.view();
        repository.saveAfterSale(value.id(), value.status(), value.decisionReason());
    }

    public List<AfterSaleVO> afterSales(String buyer, String merchant, String status, int page, int size) {
        return repository.afterSales(buyer, merchant, AfterSaleStatusEnumVO.filter(status), offset(page, size), size);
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
