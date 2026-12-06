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
        repository.lockCart(cleanId(user, "用户编号", 64));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public CartItemVO cartItemForUpdate(String user, String sku) {
        return repository.cartItem(cleanId(user, "用户编号", 64), cleanId(sku, "SKU", 64));
    }

    public List<CartItemVO> cart(String user) {
        return repository.cart(cleanId(user, "用户编号", 64));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void setCart(String user, String merchant, String sku, int quantity) {
        String cleanUser = cleanId(user, "用户编号", 64);
        String cleanMerchant = cleanId(merchant, "商户编号", 64);
        String cleanSku = cleanId(sku, "SKU", 64);
        repository.lockCart(cleanUser);
        require(quantity > 0 && quantity <= 99, ResponseCode.ILLEGAL_PARAMETER);
        CartItemVO old = repository.cartItem(cleanUser, cleanSku);
        require(old != null || repository.cartSizeForUpdate(cleanUser) < 100, ResponseCode.CART_LINE_LIMIT);
        repository.setCart(cleanUser, cleanMerchant, cleanSku, quantity);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public int addCart(String user, String merchant, String sku, int quantity) {
        String cleanUser = cleanId(user, "用户编号", 64);
        String cleanMerchant = cleanId(merchant, "商户编号", 64);
        String cleanSku = cleanId(sku, "SKU", 64);
        repository.lockCart(cleanUser);
        require(quantity > 0 && quantity <= 99, ResponseCode.ILLEGAL_PARAMETER);
        CartItemVO old = repository.cartItem(cleanUser, cleanSku);
        int total = Math.addExact(quantity, old == null ? 0 : old.quantity());
        require(total <= 99, ResponseCode.CART_QUANTITY_LIMIT);
        require(old != null || repository.cartSizeForUpdate(cleanUser) < 100, ResponseCode.CART_LINE_LIMIT);
        repository.setCart(cleanUser, cleanMerchant, cleanSku, total);
        return total;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void deleteCart(String user, String sku) {
        String cleanUser = cleanId(user, "用户编号", 64);
        String cleanSku = cleanId(sku, "SKU", 64);
        repository.lockCart(cleanUser);
        repository.deleteCart(cleanUser, cleanSku);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void consumeCart(String user, List<OrderItemEntity> items) {
        String cleanUser = cleanId(user, "用户编号", 64);
        repository.lockCart(cleanUser);
        if (items == null || items.isEmpty()) return;
        // 按 skuId 升序合并扣减量并守住单 SKU 1..99 上界，消除重复 SKU 或乱序列表带来的行锁顺序漂移。
        require(items.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        Map<String, Integer> deductions = new TreeMap<>();
        for (OrderItemEntity item : items) {
            require(item != null && item.quantity() > 0 && item.quantity() <= 99, ResponseCode.ILLEGAL_PARAMETER);
            String skuId = cleanId(item.skuId(), "SKU", 64);
            int merged = deductions.merge(skuId, item.quantity(), Integer::sum);
            require(merged <= 99, ResponseCode.ILLEGAL_PARAMETER);
        }
        for (Map.Entry<String, Integer> entry : deductions.entrySet()) {
            CartItemVO old = repository.cartItem(cleanUser, entry.getKey());
            if (old == null) continue;
            if (old.quantity() <= entry.getValue()) repository.deleteCart(cleanUser, entry.getKey());
            else repository.setCart(cleanUser, old.merchantId(), entry.getKey(), old.quantity() - entry.getValue());
        }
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
