package cn.bugstack.ai.cases.trading.impl;

import cn.bugstack.ai.cases.trading.ICartCase;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.valobj.CartItemVO;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 加购物车不预占库存；下单才核价并原子预占。 */
@Service
public class CartCaseImpl implements ICartCase {

    private static final int MAX_SKU_QUANTITY = 99;

    private final ICartService trading;
    private final ICatalogService catalog;
    private final IMerchantService merchants;
    private final IUserAccountService accounts;
    private final IInventoryService inventory;

    public CartCaseImpl(ICartService trading, ICatalogService catalog, IMerchantService merchants, IUserAccountService accounts, IInventoryService inventory) {
        this.trading = trading;
        this.catalog = catalog;
        this.merchants = merchants;
        this.accounts = accounts;
        this.inventory = inventory;
    }

    public List<CartItemVO> list(String user) {
        accounts.requireActive(user);
        return trading.cart(user);
    }

    @Transactional(rollbackFor = Exception.class)
    public void set(String user, String sku, int quantity) {
        accounts.requireActive(user);
        String checked = cleanSku(sku);
        Checks.require(quantity > 0 && quantity <= MAX_SKU_QUANTITY, ResponseCode.ILLEGAL_PARAMETER);
        trading.lockCart(user);
        // 当前读复用购物车行锁；缺货、下架和停业后仍允许减少原数量。
        var old = trading.cartItemForUpdate(user, checked);
        if (old != null && quantity <= old.quantity()) {
            trading.setCart(user, old.merchantId(), checked, quantity);
            return;
        }
        var hint = requireSalableOffer(catalog.saleOffers(List.of(checked)), checked);
        merchants.requireActiveForNewTrade(hint.merchantId());
        var offer = requireSalableOffer(catalog.saleOffersForUpdate(List.of(checked)), checked);
        Checks.require(hint.merchantId().equals(offer.merchantId()), ResponseCode.STATE_CONFLICT);
        long available = availableStock(inventory.stocksForConfirmation(List.of(checked)), offer);
        Checks.require(available >= quantity, ResponseCode.STOCK_NOT_ENOUGH);
        trading.setCart(user, offer.merchantId(), checked, quantity);
    }

    @Transactional(rollbackFor = Exception.class)
    public void add(String user, String sku, int quantity) {
        accounts.requireActive(user);
        String checked = cleanSku(sku);
        Checks.require(quantity > 0 && quantity <= MAX_SKU_QUANTITY, ResponseCode.ILLEGAL_PARAMETER);
        trading.lockCart(user);
        // 保持 SDD-DDD-11 锁序：先在购物车锁内读取现有条目，优先复验商品可售与商户资格（下架返回 C0001），再核验 99 上限与库存。
        var old = trading.cartItemForUpdate(user, checked);
        var hint = requireSalableOffer(catalog.saleOffers(List.of(checked)), checked);
        merchants.requireActiveForNewTrade(hint.merchantId());
        var offer = requireSalableOffer(catalog.saleOffersForUpdate(List.of(checked)), checked);
        Checks.require(hint.merchantId().equals(offer.merchantId()), ResponseCode.STATE_CONFLICT);
        int projected = quantity;
        if (old != null) {
            Checks.require(old.quantity() > 0 && old.quantity() <= MAX_SKU_QUANTITY, ResponseCode.CART_QUANTITY_LIMIT);
            projected = safeAddQuantity(old.quantity(), quantity);
            Checks.require(projected <= MAX_SKU_QUANTITY, ResponseCode.CART_QUANTITY_LIMIT);
        }
        long available = availableStock(inventory.stocksForConfirmation(List.of(checked)), offer);
        Checks.require(available >= projected, ResponseCode.STOCK_NOT_ENOUGH);
        // 与 AI 确认共用锁内累计能力；并发标签页不能用旧快照覆盖其他请求的增量。
        int total = trading.addCart(user, offer.merchantId(), checked, quantity);
        Checks.require(total >= quantity && total <= MAX_SKU_QUANTITY, ResponseCode.CART_QUANTITY_LIMIT);
        Checks.require(available >= total, ResponseCode.STOCK_NOT_ENOUGH);
    }

    @Transactional(rollbackFor = Exception.class)
    public void delete(String user, String sku) {
        accounts.requireActive(user);
        String checked = cleanSku(sku);
        trading.lockCart(user);
        trading.deleteCart(user, checked);
    }

    private static SkuOfferVO requireSalableOffer(List<SkuOfferVO> offers, String expectedSkuId) {
        Checks.require(offers != null && offers.size() == 1 && offers.get(0) != null, ResponseCode.PRODUCT_UNAVAILABLE);
        SkuOfferVO offer = offers.get(0);
        Checks.require(
            expectedSkuId.equals(offer.skuId()) &&
                offer.merchantId() != null &&
                !offer.merchantId().isBlank() &&
                offer.productStatusEnum() == ProductStatusEnumVO.PUBLISHED &&
                offer.skuStatusEnum() == SkuStatusEnumVO.ACTIVE,
            ResponseCode.PRODUCT_UNAVAILABLE
        );
        return offer;
    }

    private static long availableStock(List<StockVO> stocks, SkuOfferVO offer) {
        Checks.require(stocks != null && stocks.size() <= 1, ResponseCode.STOCK_STATE_INVALID);
        Checks.require(!stocks.isEmpty(), ResponseCode.STOCK_NOT_ENOUGH);
        StockVO stock = stocks.get(0);
        Checks.require(
            stock != null &&
                offer.merchantId().equals(stock.merchantId()) &&
                offer.skuId().equals(stock.skuId()) &&
                stock.onHand() >= 0 &&
                stock.reserved() >= 0 &&
                stock.onHand() >= stock.reserved(),
            ResponseCode.STOCK_STATE_INVALID
        );
        return Math.subtractExact(stock.onHand(), stock.reserved());
    }

    private static int safeAddQuantity(int existing, int delta) {
        try {
            return Math.addExact(existing, delta);
        } catch (ArithmeticException overflow) {
            throw new AppException(ResponseCode.CART_QUANTITY_LIMIT);
        }
    }

    private static String cleanSku(String sku) {
        Checks.require(sku != null && !hasControlChar(sku), ResponseCode.ILLEGAL_PARAMETER);
        return Checks.text(sku, "SKU", 64);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
