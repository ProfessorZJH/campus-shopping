package cn.bugstack.ai.domain.trading.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.adapter.repository.ICartRepository;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.*;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** Cart 领域能力；跨领域事务由 Case 编排。 */
@Service
public class CartServiceImpl implements ICartService {

    private final ICartRepository repository;

    public CartServiceImpl(ICartRepository repository) {
        this.repository = repository;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void lockCart(String user) {
        repository.lockCart(user);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public CartItemVO cartItemForUpdate(String user, String sku) {
        return repository.cartItem(user, sku);
    }

    public List<CartItemVO> cart(String user) {
        return repository.cart(user);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void setCart(String user, String merchant, String sku, int quantity) {
        repository.lockCart(user);
        require(quantity > 0 && quantity <= 99, ResponseCode.ILLEGAL_PARAMETER);
        CartItemVO old = repository.cartItem(user, sku);
        require(old != null || repository.cartSizeForUpdate(user) < 100, ResponseCode.CART_LINE_LIMIT);
        repository.setCart(user, merchant, sku, quantity);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public int addCart(String user, String merchant, String sku, int quantity) {
        repository.lockCart(user);
        require(quantity > 0 && quantity <= 99, ResponseCode.ILLEGAL_PARAMETER);
        CartItemVO old = repository.cartItem(user, sku);
        int total = quantity + (old == null ? 0 : old.quantity());
        require(total <= 99, ResponseCode.CART_QUANTITY_LIMIT);
        require(old != null || repository.cartSizeForUpdate(user) < 100, ResponseCode.CART_LINE_LIMIT);
        repository.setCart(user, merchant, sku, total);
        return total;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void deleteCart(String user, String sku) {
        repository.lockCart(user);
        repository.deleteCart(user, text(sku, "SKU", 64));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void consumeCart(String user, List<OrderItemEntity> items) {
        repository.lockCart(user);
        if (items == null || items.isEmpty()) return;
        // 按 skuId 升序合并扣减量并守住单 SKU 1..99 上界，消除重复 SKU 或乱序列表带来的行锁顺序漂移。
        require(items.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        Map<String, Integer> deductions = new TreeMap<>();
        for (OrderItemEntity item : items) {
            require(item != null && item.quantity() > 0 && item.quantity() <= 99, ResponseCode.ILLEGAL_PARAMETER);
            String skuId = text(item.skuId(), "SKU", 64);
            int merged = deductions.merge(skuId, item.quantity(), Integer::sum);
            require(merged <= 99, ResponseCode.ILLEGAL_PARAMETER);
        }
        for (Map.Entry<String, Integer> entry : deductions.entrySet()) {
            CartItemVO old = repository.cartItem(user, entry.getKey());
            if (old == null) continue;
            if (old.quantity() <= entry.getValue()) repository.deleteCart(user, entry.getKey());
            else repository.setCart(user, old.merchantId(), entry.getKey(), old.quantity() - entry.getValue());
        }
    }
}
