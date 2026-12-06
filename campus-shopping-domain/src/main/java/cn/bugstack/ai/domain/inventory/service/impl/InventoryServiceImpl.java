package cn.bugstack.ai.domain.inventory.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryQueryRepository;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryRepository;
import cn.bugstack.ai.domain.inventory.model.aggregate.StockBalanceAggregate;
import cn.bugstack.ai.domain.inventory.model.valobj.*;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** 按 SKU 固定顺序加锁，库存、预占和流水在外层用例同一事务提交。 */
@Service
public class InventoryServiceImpl implements IInventoryService {

    private final IInventoryRepository repository;
    private final IInventoryQueryRepository queries;

    public InventoryServiceImpl(IInventoryRepository repository, IInventoryQueryRepository queries) {
        this.repository = repository;
        this.queries = queries;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void initialize(String merchant, String store, String sku) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        String cleanStore = cleanText(store, "门店编号", 64);
        String cleanSku = cleanText(sku, "SKU", 64);
        repository.initialize(cleanMerchant, cleanStore, cleanSku);
        StockVO existing = required(cleanStore, cleanSku);
        require(cleanMerchant.equals(existing.merchantId()) && cleanStore.equals(existing.storeId()), ResponseCode.AUTH_FORBIDDEN);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void replenish(String merchant, String store, String sku, int quantity, String requestKey) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        String cleanStore = cleanText(store, "门店编号", 64);
        String cleanSku = cleanText(sku, "SKU", 64);
        String key = cleanText(requestKey, "补货请求标识", 64);
        StockVO s = required(cleanStore, cleanSku);
        require(cleanMerchant.equals(s.merchantId()) && cleanStore.equals(s.storeId()), ResponseCode.AUTH_FORBIDDEN);
        require(quantity > 0 && quantity <= StockBalanceAggregate.MAX_QUANTITY_PER_OP, ResponseCode.ILLEGAL_PARAMETER);
        Integer previous = repository.movementQuantity(cleanStore, cleanSku, StockMovementTypeEnumVO.REPLENISH.getCode(), key);
        if (previous != null) {
            require(previous == quantity, ResponseCode.REQUEST_CONFLICT);
            return;
        }
        StockBalanceAggregate balance = new StockBalanceAggregate(s.onHand(), s.reserved());
        balance.replenish(quantity);
        save(s, balance);
        repository.movement(s, StockMovementTypeEnumVO.REPLENISH.getCode(), quantity, key);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void reserve(String order, String merchant, String store, List<SkuQuantityVO> items) {
        String cleanOrder = cleanText(order, "订单编号", 64);
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        String cleanStore = cleanText(store, "门店编号", 64);
        require(items != null && !items.isEmpty() && items.size() <= 20, ResponseCode.ILLEGAL_PARAMETER);
        // 统一去空白与控制字符校验、拒绝重复 SKU，并按 skuId 严格升序加锁，消除多 SKU 并发预占 AB-BA 死锁。
        Map<String, SkuQuantityVO> canonical = new TreeMap<>();
        for (SkuQuantityVO item : items) {
            require(item != null && item.quantity() > 0 && item.quantity() <= 99, ResponseCode.ILLEGAL_PARAMETER);
            String skuId = cleanText(item.skuId(), "SKU", 64);
            require(canonical.putIfAbsent(skuId, new SkuQuantityVO(skuId, item.quantity())) == null, ResponseCode.ILLEGAL_PARAMETER);
        }
        for (SkuQuantityVO item : canonical.values()) reserveOne(cleanOrder, cleanMerchant, cleanStore, item);
    }

    private void reserveOne(String order, String merchant, String store, SkuQuantityVO item) {
        StockVO s = required(store, item.skuId());
        require(merchant.equals(s.merchantId()) && store.equals(s.storeId()), ResponseCode.AUTH_FORBIDDEN);
        ReservationVO old = repository.reservation(order, item.skuId());
        if (old != null) {
            require(
                old.state() == ReservationStatusEnumVO.RESERVED && old.quantity() == item.quantity() && store.equals(old.storeId()),
                ResponseCode.REQUEST_CONFLICT
            );
            return;
        }
        StockBalanceAggregate balance = new StockBalanceAggregate(s.onHand(), s.reserved());
        balance.reserve(item.quantity());
        save(s, balance);
        repository.reserve(new ReservationVO(order, store, item.skuId(), item.quantity(), ReservationStatusEnumVO.RESERVED.getCode()));
        repository.movement(s, StockMovementTypeEnumVO.RESERVE.getCode(), item.quantity(), order);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void release(String order) {
        finish(order, false);
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void consume(String order) {
        finish(order, true);
    }

    private void finish(String order, boolean consumed) {
        String cleanOrder = cleanText(order, "订单编号", 64);
        List<ReservationVO> reservations = repository.reservations(cleanOrder);
        require(reservations != null && !reservations.isEmpty(), ResponseCode.STOCK_STATE_INVALID);
        ReservationStatusEnumVO next = consumed ? ReservationStatusEnumVO.CONSUMED : ReservationStatusEnumVO.RELEASED;
        // 即使仓储返回乱序或异常重复记录，也先校验唯一性、数量边界与状态一致性，再按 skuId 升序依次加库存行锁。
        Map<String, ReservationVO> canonical = new TreeMap<>();
        for (ReservationVO r : reservations) {
            require(
                r != null &&
                    r.skuId() != null &&
                    !r.skuId().isBlank() &&
                    !hasControlChar(r.skuId()) &&
                    r.storeId() != null &&
                    !r.storeId().isBlank() &&
                    !hasControlChar(r.storeId()) &&
                    r.quantity() > 0 &&
                    r.quantity() <= StockBalanceAggregate.MAX_QUANTITY_PER_OP &&
                    (r.state() == next || r.state() == ReservationStatusEnumVO.RESERVED),
                ResponseCode.STOCK_STATE_INVALID
            );
            require(canonical.putIfAbsent(r.skuId().strip(), r) == null, ResponseCode.STOCK_STATE_INVALID);
        }
        for (Map.Entry<String, ReservationVO> entry : canonical.entrySet()) {
            String cleanSku = entry.getKey();
            ReservationVO r = entry.getValue();
            if (next == r.state()) continue;
            String cleanStore = r.storeId().strip();
            StockVO s = required(cleanStore, cleanSku);
            require(cleanStore.equals(s.storeId()), ResponseCode.STOCK_STATE_INVALID);
            StockBalanceAggregate balance = new StockBalanceAggregate(s.onHand(), s.reserved());
            if (consumed) balance.consume(r.quantity());
            else balance.release(r.quantity());
            save(s, balance);
            repository.transition(cleanOrder, cleanSku, next.getCode());
            repository.movement(s, consumed ? StockMovementTypeEnumVO.CONSUME.getCode() : StockMovementTypeEnumVO.RELEASE.getCode(), r.quantity(), cleanOrder);
        }
    }

    private StockVO required(String store, String sku) {
        StockVO s = repository.stock(store, sku, true);
        require(s != null, ResponseCode.NOT_FOUND);
        return s;
    }

    private void save(StockVO s, StockBalanceAggregate balance) {
        repository.save(new StockVO(s.merchantId(), s.storeId(), s.skuId(), balance.getOnHand(), balance.getReserved(), s.version()));
    }

    public long countStocks(String merchant) {
        return countStocks(merchant, "");
    }

    public long countStocks(String merchant, String q) {
        return countStocks(merchant, q, null);
    }

    public long countStocks(String merchant, String q, Integer availableBelow) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        require(availableBelow == null || (availableBelow >= 0 && availableBelow <= StockBalanceAggregate.MAX_QUANTITY_PER_OP), ResponseCode.ILLEGAL_PARAMETER);
        String normalized = cleanOptional(q, 100);
        return availableBelow == null ? queries.countStocks(cleanMerchant, normalized) : queries.countStocks(cleanMerchant, normalized, availableBelow);
    }

    public long countMovements(String merchant) {
        return repository.countMovements(cleanText(merchant, "商户编号", 64));
    }

    public long countMovements(String merchant, String q) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        String normalized = cleanOptional(q, 100);
        return normalized.isEmpty() ? repository.countMovements(cleanMerchant) : queries.countMovements(cleanMerchant, normalized);
    }

    public List<StockVO> stocks(List<String> ids) {
        return repository.stocks(canonicalSkuIds(ids, 1000, true));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public List<StockVO> stocksForProductWrite(List<String> ids) {
        return repository.stocksForUpdate(canonicalSkuIds(ids, 20, false));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public List<StockVO> stocksForConfirmation(List<String> ids) {
        return repository.stocksForUpdate(canonicalSkuIds(ids, 20, false));
    }

    /** 统一校验、去重并按 skuId 升序排列，避免批量加锁因重复或乱序 SKU 引发死锁或空指针。 */
    private List<String> canonicalSkuIds(List<String> ids, int maxSize, boolean allowEmpty) {
        require(ids != null && ids.size() <= maxSize && (allowEmpty || !ids.isEmpty()), ResponseCode.ILLEGAL_PARAMETER);
        if (ids.isEmpty()) return List.of();
        TreeSet<String> sorted = new TreeSet<>();
        for (String id : ids) sorted.add(cleanText(id, "SKU", 64));
        return List.copyOf(sorted);
    }

    public List<StockVO> list(String merchant, int page, int size) {
        return list(merchant, page, size, "");
    }

    public List<StockVO> list(String merchant, int page, int size, String q) {
        return list(merchant, page, size, q, null);
    }

    public List<StockVO> list(String merchant, int page, int size, String q, Integer availableBelow) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        require(availableBelow == null || (availableBelow >= 0 && availableBelow <= StockBalanceAggregate.MAX_QUANTITY_PER_OP), ResponseCode.ILLEGAL_PARAMETER);
        String normalized = cleanOptional(q, 100);
        return availableBelow == null
            ? queries.list(cleanMerchant, offset(page, size), size, normalized)
            : queries.list(cleanMerchant, offset(page, size), size, normalized, availableBelow);
    }

    public List<StockMovementVO> movements(String merchant, int page, int size) {
        return movements(merchant, page, size, "");
    }

    public List<StockMovementVO> movements(String merchant, int page, int size, String q) {
        String cleanMerchant = cleanText(merchant, "商户编号", 64);
        String normalized = cleanOptional(q, 100);
        return normalized.isEmpty()
            ? repository.movements(cleanMerchant, offset(page, size), size)
            : queries.movements(cleanMerchant, offset(page, size), size, normalized);
    }

    private static String cleanText(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return optional(value, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
