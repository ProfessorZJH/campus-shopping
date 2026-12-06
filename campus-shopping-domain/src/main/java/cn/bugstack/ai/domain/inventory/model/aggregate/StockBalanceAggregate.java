package cn.bugstack.ai.domain.inventory.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;

/** 库存不变量：0 <= reserved <= onHand；状态只经业务行为变更。 */
public final class StockBalanceAggregate {

    public static final int MAX_QUANTITY_PER_OP = 1_000_000;
    /** 单 SKU 实物库存上限（10 亿），防止大额累加发生整数/长整型溢出。 */
    public static final long MAX_ON_HAND = 1_000_000_000L;

    private long onHand;
    private long reserved;

    public StockBalanceAggregate(long onHand, long reserved) {
        require(onHand >= 0 && reserved >= 0 && onHand >= reserved, ResponseCode.STOCK_STATE_INVALID);
        this.onHand = onHand;
        this.reserved = reserved;
    }

    public void replenish(int quantity) {
        checkQuantity(quantity);
        require(onHand <= MAX_ON_HAND - quantity, ResponseCode.ILLEGAL_PARAMETER);
        try {
            onHand = Math.addExact(onHand, (long) quantity);
        } catch (ArithmeticException e) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
    }

    public void reserve(int quantity) {
        checkQuantity(quantity);
        require(onHand - reserved >= quantity, ResponseCode.STOCK_NOT_ENOUGH);
        reserved = Math.addExact(reserved, (long) quantity);
    }

    public void release(int quantity) {
        checkQuantity(quantity);
        require(reserved >= quantity, ResponseCode.STOCK_STATE_INVALID);
        reserved -= quantity;
    }

    public void consume(int quantity) {
        checkQuantity(quantity);
        require(reserved >= quantity && onHand >= quantity, ResponseCode.STOCK_STATE_INVALID);
        reserved -= quantity;
        onHand -= quantity;
    }

    private void checkQuantity(int q) {
        require(q > 0 && q <= MAX_QUANTITY_PER_OP, ResponseCode.ILLEGAL_PARAMETER);
    }

    public long getOnHand() {
        return onHand;
    }

    public long getReserved() {
        return reserved;
    }

    public long available() {
        return onHand - reserved;
    }
}
