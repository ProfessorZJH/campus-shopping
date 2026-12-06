package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 同事务复验商品、价格、库存并幂等加购；与长耗时模型会话分开。 */
@Service
public class ProposalConfirmationCaseImpl implements IProposalConfirmationCase {

    private static final int MAX_SELECTED_SKUS = 20;
    private static final int MAX_SKU_QUANTITY = 99;

    private final IProposalService proposals;
    private final IUserAccountService accounts;
    private final ICartService trading;
    private final IMerchantService merchants;
    private final ICatalogService catalog;
    private final IInventoryService inventory;
    private final Clock clock;

    public ProposalConfirmationCaseImpl(
        IProposalService proposals,
        IUserAccountService accounts,
        ICartService trading,
        IMerchantService merchants,
        ICatalogService catalog,
        IInventoryService inventory
    ) {
        this(proposals, accounts, trading, merchants, catalog, inventory, Clock.systemUTC());
    }

    @Autowired
    public ProposalConfirmationCaseImpl(
        IProposalService proposals,
        IUserAccountService accounts,
        ICartService trading,
        IMerchantService merchants,
        ICatalogService catalog,
        IInventoryService inventory,
        Clock clock
    ) {
        this.proposals = proposals;
        this.accounts = accounts;
        this.trading = trading;
        this.merchants = merchants;
        this.catalog = catalog;
        this.inventory = inventory;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public ProposalVO confirm(String actor, String id, List<String> selected) {
        String cleanActor = cleanRequired(actor, "用户编号", 64);
        accounts.requireActive(cleanActor);
        String cleanProposalId = cleanRequired(id, "提案编号", 64);
        List<String> ids = canonicalSkuIds(selected);

        ProposalVO p = proposals.confirmSelection(cleanActor, cleanProposalId, ids);
        if (p == null) {
            ProposalVO replayed = proposals.proposal(cleanActor, cleanProposalId);
            require(replayed != null, ResponseCode.NOT_FOUND);
            require(cleanActor.equals(replayed.userId()), ResponseCode.AUTH_FORBIDDEN);
            require(replayed.state() == ProposalStatusEnumVO.CONFIRMED, ResponseCode.STATE_CONFLICT);
            return replayed;
        }
        // 在任何购物车/交易写入前再次复核买家归属、状态与有效期，阻断越权或陈旧快照穿透。
        require(cleanActor.equals(p.userId()), ResponseCode.AUTH_FORBIDDEN);
        require(p.state() == ProposalStatusEnumVO.PENDING, ResponseCode.STATE_CONFLICT);
        require(p.expiresAt() != null && clock.instant().isBefore(p.expiresAt()), ResponseCode.PROPOSAL_EXPIRED);

        Map<String, ProposalItemVO> proposed = indexProposedItems(p.items());
        TreeSet<String> merchantIds = new TreeSet<>();
        for (String sku : ids) {
            ProposalItemVO item = proposed.get(sku);
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            require(
                item.quantity() >= 1 && item.quantity() <= MAX_SKU_QUANTITY && item.priceCent() > 0 && item.quoteVersion() >= 0,
                ResponseCode.ILLEGAL_PARAMETER
            );
            String cleanMerchantId = cleanRequired(item.merchantId(), "商户编号", 64);
            require(cleanMerchantId.equals(item.merchantId()), ResponseCode.ILLEGAL_PARAMETER);
            merchantIds.add(cleanMerchantId);
        }

        // 严格遵循 SDD-DDD-11 锁顺序：提案 -> 用户购物车 -> 商户（升序） -> 商品/SKU（升序） -> 库存（升序）。
        trading.lockCart(cleanActor);
        for (String merchantId : merchantIds) {
            merchants.requireActiveForNewTrade(merchantId);
        }
        Map<String, SkuOfferVO> offers = indexOffers(catalog.saleOffersForUpdate(ids));
        Map<String, StockVO> stocks = indexStocks(inventory.stocksForConfirmation(ids));

        // 第一遍纯复验：所有选中 SKU 的实时上架状态、价格版本、归属商户和可售库存全部通过后才执行加购。
        for (String sku : ids) {
            ProposalItemVO item = proposed.get(sku);
            SkuOfferVO offer = offers.get(sku);
            require(
                offer != null &&
                    offer.productStatusEnum() == ProductStatusEnumVO.PUBLISHED &&
                    offer.skuStatusEnum() == SkuStatusEnumVO.ACTIVE,
                ResponseCode.PRODUCT_UNAVAILABLE
            );
            require(
                offer.priceCent() > 0 &&
                    offer.priceCent() == item.priceCent() &&
                    offer.version() == item.quoteVersion() &&
                    item.merchantId().equals(offer.merchantId()),
                ResponseCode.PRICE_CHANGED
            );
            StockVO stock = stocks.get(sku);
            require(stock != null, ResponseCode.STOCK_NOT_ENOUGH);
            require(offer.merchantId().equals(stock.merchantId()), ResponseCode.STOCK_STATE_INVALID);
            require(stock.onHand() >= 0 && stock.reserved() >= 0, ResponseCode.STOCK_STATE_INVALID);
            require(stock.onHand() - stock.reserved() >= item.quantity(), ResponseCode.STOCK_NOT_ENOUGH);
        }

        // 第二遍在购物车锁内累计并复核累计数量不超过实时可售库存；任何异常连同提案确认与前面各行整体回滚。
        for (String sku : ids) {
            ProposalItemVO item = proposed.get(sku);
            SkuOfferVO offer = offers.get(sku);
            StockVO stock = stocks.get(sku);
            int total = trading.addCart(cleanActor, offer.merchantId(), sku, item.quantity());
            require(total >= item.quantity() && total <= MAX_SKU_QUANTITY, ResponseCode.CART_QUANTITY_LIMIT);
            require(stock.onHand() - stock.reserved() >= total, ResponseCode.STOCK_NOT_ENOUGH);
        }

        ProposalVO confirmed = proposals.proposal(cleanActor, cleanProposalId);
        require(confirmed != null, ResponseCode.NOT_FOUND);
        require(cleanActor.equals(confirmed.userId()), ResponseCode.AUTH_FORBIDDEN);
        require(confirmed.state() == ProposalStatusEnumVO.CONFIRMED, ResponseCode.STATE_CONFLICT);
        return confirmed;
    }

    private static List<String> canonicalSkuIds(List<String> selected) {
        require(selected != null && !selected.isEmpty() && selected.size() <= MAX_SELECTED_SKUS, ResponseCode.ILLEGAL_PARAMETER);
        TreeSet<String> sorted = new TreeSet<>();
        for (String sku : selected) {
            String normalized = cleanRequired(sku, "SKU", 64);
            require(sorted.add(normalized), ResponseCode.ILLEGAL_PARAMETER);
        }
        return List.copyOf(sorted);
    }

    private static Map<String, ProposalItemVO> indexProposedItems(List<ProposalItemVO> items) {
        require(items != null && !items.isEmpty(), ResponseCode.STATE_CONFLICT);
        Map<String, ProposalItemVO> proposed = new HashMap<>(Math.max(4, items.size() * 2));
        for (ProposalItemVO item : items) {
            require(
                item != null &&
                    item.skuId() != null &&
                    !item.skuId().isBlank() &&
                    item.skuId().equals(item.skuId().strip()) &&
                    !hasControlChar(item.skuId()),
                ResponseCode.STATE_CONFLICT
            );
            require(proposed.putIfAbsent(item.skuId(), item) == null, ResponseCode.STATE_CONFLICT);
        }
        return proposed;
    }

    private static Map<String, SkuOfferVO> indexOffers(List<SkuOfferVO> rawOffers) {
        require(rawOffers != null, ResponseCode.PRODUCT_UNAVAILABLE);
        Map<String, SkuOfferVO> offers = new HashMap<>(Math.max(4, rawOffers.size() * 2));
        for (SkuOfferVO offer : rawOffers) {
            require(offer != null && offer.skuId() != null && !offer.skuId().isBlank(), ResponseCode.PRODUCT_UNAVAILABLE);
            require(offers.putIfAbsent(offer.skuId(), offer) == null, ResponseCode.STATE_CONFLICT);
        }
        return offers;
    }

    private static Map<String, StockVO> indexStocks(List<StockVO> rawStocks) {
        require(rawStocks != null, ResponseCode.STOCK_NOT_ENOUGH);
        Map<String, StockVO> stocks = new HashMap<>(Math.max(4, rawStocks.size() * 2));
        for (StockVO stock : rawStocks) {
            require(stock != null && stock.skuId() != null && !stock.skuId().isBlank(), ResponseCode.STOCK_STATE_INVALID);
            require(stocks.putIfAbsent(stock.skuId(), stock) == null, ResponseCode.STOCK_STATE_INVALID);
        }
        return stocks;
    }

    private static String cleanRequired(String value, String field, int max) {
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
