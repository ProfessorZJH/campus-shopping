package cn.bugstack.ai.cases.agent.impl;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.cases.agent.IAgentConsumerReadToolCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.impl.EvidenceAssembler;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupStatusEnumVO;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantStatusEnumVO;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOfferItemVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeQaRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeQaResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentMyOrdersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentMyOrdersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentOrderItemSummaryVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentOrderSummaryVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessItemVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessResultVO;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/** 消费者只读工具的 Java 裁决层；模型只提供回答候选，权限、履约和商品事实由 Java 重新读取。 */
@Service
public class AgentConsumerReadToolCaseImpl implements IAgentConsumerReadToolCase {

    private static final int MAX_CANDIDATE_SKUS = 300;

    private final IUserAccountService accounts;
    private final IKnowledgeCase knowledge;
    private final IAiEnginePort engine;
    private final KnowledgeEgressPolicy egress;
    private final EvidenceAssembler evidence;
    private final IOrderQueryCase orders;
    private final ICatalogCandidateQuery catalog;
    private final IInventoryService inventory;
    private final IMerchantService merchants;

    public AgentConsumerReadToolCaseImpl(
        IUserAccountService accounts,
        IKnowledgeCase knowledge,
        IAiEnginePort engine,
        KnowledgeEgressPolicy egress,
        IOrderQueryCase orders
    ) {
        this(accounts, knowledge, engine, egress, orders, null, null, null);
    }

    @Autowired
    public AgentConsumerReadToolCaseImpl(
        IUserAccountService accounts,
        IKnowledgeCase knowledge,
        IAiEnginePort engine,
        KnowledgeEgressPolicy egress,
        IOrderQueryCase orders,
        ICatalogCandidateQuery catalog,
        IInventoryService inventory,
        IMerchantService merchants
    ) {
        this.accounts = accounts;
        this.knowledge = knowledge;
        this.engine = engine;
        this.egress = egress;
        this.evidence = new EvidenceAssembler(knowledge);
        this.orders = orders;
        this.catalog = catalog;
        this.inventory = inventory;
        this.merchants = merchants;
    }

    @Override
    public AgentKnowledgeQaResultVO knowledgeQa(String actor, AgentKnowledgeQaRequestVO request) {
        String user = requireCleanIdentifier(actor, "用户", 64);
        require(request != null, ResponseCode.ILLEGAL_PARAMETER);
        require(request.question() != null && request.question().indexOf('\0') < 0, ResponseCode.ILLEGAL_PARAMETER);
        accounts.requireActive(user);
        long started = System.nanoTime();

        // 消费者只读知识问答严格限定在 PUBLIC 可见范围，避免双角色用户的商户/平台内部文档进入消费者工具输出。
        List<KnowledgeScopeVO> initialScope = knowledge.readableScope(user);
        List<KnowledgeScopeVO> readable = (initialScope == null ? List.<KnowledgeScopeVO>of() : initialScope)
            .stream()
            .filter(document -> document != null && "PUBLIC".equals(document.visibility()))
            .toList();
        require(!readable.isEmpty(), ResponseCode.KNOWLEDGE_NOT_READY);
        String fingerprint = scope(readable);
        AiRecallVO recall = engine.recall(request.question(), List.of());
        require(recall != null, ResponseCode.AI_UNAVAILABLE);
        List<String> allowed = readable.stream().map(KnowledgeScopeVO::id).toList();
        List<String> external = readable
            .stream()
            .filter(document -> egress.allows(document.visibility(), document.baseId(), document.merchantId()))
            .map(KnowledgeScopeVO::id)
            .toList();
        AiQueryEntity query = new AiQueryEntity(request.question(), allowed, List.of(), List.of(), recall.query(), List.of(), external);
        AiAnswerVO answer = engine.query(query);
        require(answer != null, ResponseCode.AI_UNAVAILABLE);

        accounts.requireActive(user);
        List<KnowledgeScopeVO> postScope = knowledge.readableScope(user);
        List<KnowledgeScopeVO> current = (postScope == null ? List.<KnowledgeScopeVO>of() : postScope)
            .stream()
            .filter(document -> document != null && "PUBLIC".equals(document.visibility()))
            .toList();
        require(fingerprint.equals(scope(current)), ResponseCode.KNOWLEDGE_NOT_READY);
        List<AiCitationVO> verified = evidence.verifyOutput(user, answer.citations() == null ? List.of() : answer.citations(), current);
        List<AgentKnowledgeCitationVO> citations = verified.stream().map(this::citation).toList();
        return new AgentKnowledgeQaResultVO(
            AgentKnowledgeQaRequestVO.TOOL,
            AgentKnowledgeQaRequestVO.VERSION,
            true,
            request.question(),
            answer.answer(),
            answer.mode(),
            answer.retrievalMode(),
            answer.warning(),
            citations,
            Duration.ofNanos(System.nanoTime() - started).toMillis()
        );
    }

    @Override
    public AgentMyOrdersResultVO myOrders(String actor, AgentMyOrdersRequestVO request) {
        String user = requireCleanIdentifier(actor, "用户", 64);
        require(request != null, ResponseCode.ILLEGAL_PARAMETER);
        accounts.requireActive(user);
        OrderPage page = orders.mine(user, request.state(), request.page(), request.size());
        require(page != null && page.items() != null, ResponseCode.STATE_CONFLICT);
        List<AgentOrderSummaryVO> summaries = new ArrayList<>(Math.min(page.items().size(), request.size()));
        for (OrderReadModel order : page.items()) {
            AgentOrderSummaryVO summary = summary(user, order);
            if (summaries.size() < request.size()) {
                summaries.add(summary);
            }
        }
        return new AgentMyOrdersResultVO(
            AgentMyOrdersRequestVO.TOOL,
            AgentMyOrdersRequestVO.VERSION,
            true,
            request.state(),
            request.page(),
            request.size(),
            page.total(),
            List.copyOf(summaries)
        );
    }

    @Override
    public AgentPickupReadinessResultVO checkPickupReadiness(String actor, AgentPickupReadinessRequestVO request) {
        String user = requireCleanIdentifier(actor, "用户", 64);
        require(request != null, ResponseCode.ILLEGAL_PARAMETER);
        String requestedOrderId =
            request.orderId() == null ? null : requireCleanIdentifier(request.orderId(), "订单编号", AgentPickupReadinessRequestVO.MAX_ORDER_ID_LENGTH);
        accounts.requireActive(user);

        // 消费者自提就绪查询严格限定为当前登录买家本人订单，即便该账号兼有商户/管理员角色也不得读取他人订单。
        if (requestedOrderId != null) {
            OrderReadModel order = orders.detail(user, requestedOrderId);
            require(order != null, ResponseCode.NOT_FOUND);
            // 先校验买家归属，再校验订单号与读取自提状态，防止任何越权订单属性或自提记录被探知。
            require(user.equals(order.buyerId()), ResponseCode.AUTH_FORBIDDEN);
            require(requestedOrderId.equals(order.orderId()), ResponseCode.STATE_CONFLICT);
            return new AgentPickupReadinessResultVO(
                AgentPickupReadinessRequestVO.TOOL,
                AgentPickupReadinessRequestVO.VERSION,
                true,
                requestedOrderId,
                request.limit(),
                List.of(pickupReadinessItem(user, order))
            );
        }

        OrderPage page = orders.mine(user, "PAID", 1, request.limit());
        require(page != null && page.items() != null, ResponseCode.STATE_CONFLICT);
        List<AgentPickupReadinessItemVO> items = new ArrayList<>(Math.min(page.items().size(), request.limit()));
        for (OrderReadModel order : page.items()) {
            AgentPickupReadinessItemVO item = pickupReadinessItem(user, order);
            if (items.size() < request.limit()) {
                items.add(item);
            }
        }
        return new AgentPickupReadinessResultVO(
            AgentPickupReadinessRequestVO.TOOL,
            AgentPickupReadinessRequestVO.VERSION,
            true,
            null,
            request.limit(),
            List.copyOf(items)
        );
    }

    @Override
    public AgentCompareOffersResultVO comparePublicProductOffers(String actor, AgentCompareOffersRequestVO request) {
        String user = requireCleanIdentifier(actor, "用户", 64);
        require(request != null, ResponseCode.ILLEGAL_PARAMETER);
        List<String> rawProducts = request.productIds() == null ? List.of() : request.productIds();
        List<String> rawSkus = request.skuIds() == null ? List.of() : request.skuIds();
        int rawTotal = rawProducts.size() + rawSkus.size();
        require(rawTotal >= 1 && rawTotal <= AgentCompareOffersRequestVO.MAX_IDS, ResponseCode.ILLEGAL_PARAMETER);
        List<String> normalizedProducts = sanitizeIdList(
            rawProducts,
            "商品编号",
            AgentCompareOffersRequestVO.MAX_IDS,
            AgentCompareOffersRequestVO.MAX_ID_LENGTH
        );
        List<String> normalizedSkus = sanitizeIdList(rawSkus, "规格编号", AgentCompareOffersRequestVO.MAX_IDS, AgentCompareOffersRequestVO.MAX_ID_LENGTH);
        require(!normalizedProducts.isEmpty() || !normalizedSkus.isEmpty(), ResponseCode.ILLEGAL_PARAMETER);

        accounts.requireActive(user);
        require(catalog != null && inventory != null && merchants != null, ResponseCode.AI_UNAVAILABLE);

        Set<String> requestedProducts = Set.copyOf(normalizedProducts);
        Set<String> requestedSkus = Set.copyOf(normalizedSkus);
        LinkedHashSet<String> resolvedSkuIds = new LinkedHashSet<>();

        // 先保留显式请求的 SKU（至多 5 个），再在单次查询上限（300）内展开商品下的有效 SKU，避免陈旧/无货 SKU 挤掉其他商品或显式 SKU。
        for (String skuId : normalizedSkus) {
            if (resolvedSkuIds.size() >= MAX_CANDIDATE_SKUS) break;
            resolvedSkuIds.add(skuId);
        }
        if (!normalizedProducts.isEmpty()) {
            List<ProductCandidateSnapshot> snapshots = catalog.candidateRecallByIds(normalizedProducts);
            if (snapshots != null) {
                for (ProductCandidateSnapshot snapshot : snapshots) {
                    if (snapshot == null || snapshot.productId() == null || !requestedProducts.contains(snapshot.productId())) continue;
                    if (snapshot.activeSkuIds() == null) continue;
                    for (String skuId : snapshot.activeSkuIds()) {
                        if (resolvedSkuIds.size() >= MAX_CANDIDATE_SKUS) break;
                        String cleanSku = cleanOptionalIdentifier(skuId, AgentCompareOffersRequestVO.MAX_ID_LENGTH);
                        if (cleanSku != null) {
                            resolvedSkuIds.add(cleanSku);
                        }
                    }
                }
            }
        }
        if (resolvedSkuIds.isEmpty()) {
            return emptyComparison(normalizedProducts, normalizedSkus);
        }

        List<SkuOfferVO> rawOffers = catalog.availableOffers(List.copyOf(resolvedSkuIds));
        if (rawOffers == null || rawOffers.isEmpty()) {
            return emptyComparison(normalizedProducts, normalizedSkus);
        }

        // 二次核验商品发布状态、规格激活状态和请求归属，防止过期投影或越界报价混入比价表。
        List<SkuOfferVO> eligibleOffers = rawOffers
            .stream()
            .filter(
                offer ->
                    offer != null &&
                    offer.productId() != null &&
                    offer.skuId() != null &&
                    offer.merchantId() != null &&
                    offer.storeId() != null &&
                    offer.productStatusEnum() == ProductStatusEnumVO.PUBLISHED &&
                    offer.skuStatusEnum() == SkuStatusEnumVO.ACTIVE &&
                    offer.priceCent() > 0 &&
                    (requestedProducts.contains(offer.productId()) || requestedSkus.contains(offer.skuId()))
            )
            .toList();
        if (eligibleOffers.isEmpty()) {
            return emptyComparison(normalizedProducts, normalizedSkus);
        }

        List<String> eligibleSkuIds = eligibleOffers.stream().map(SkuOfferVO::skuId).distinct().toList();
        List<StockVO> stockList = inventory.stocks(eligibleSkuIds);
        Map<String, StockVO> stocks = (stockList == null ? List.<StockVO>of() : stockList)
            .stream()
            .filter(java.util.Objects::nonNull)
            .collect(Collectors.toMap(StockVO::skuId, Function.identity(), (left, right) -> left));

        List<String> merchantIds = eligibleOffers.stream().map(SkuOfferVO::merchantId).filter(java.util.Objects::nonNull).distinct().toList();
        Map<String, MerchantVO> activeMerchants = new LinkedHashMap<>();
        for (int from = 0; from < merchantIds.size(); from += 100) {
            List<String> batch = merchantIds.subList(from, Math.min(merchantIds.size(), from + 100));
            List<MerchantVO> foundMerchants = merchants.findAll(batch);
            if (foundMerchants == null) continue;
            for (MerchantVO merchant : foundMerchants) {
                if (merchant != null && merchant.state() == MerchantStatusEnumVO.ACTIVE) {
                    activeMerchants.putIfAbsent(merchant.id(), merchant);
                }
            }
        }

        Map<String, AgentCompareOfferItemVO> verifiedBySku = new LinkedHashMap<>();
        for (SkuOfferVO offer : eligibleOffers) {
            MerchantVO merchant = activeMerchants.get(offer.merchantId());
            if (merchant == null) continue;
            StockVO stock = stocks.get(offer.skuId());
            if (stock == null || stock.onHand() < 0 || stock.reserved() < 0 || stock.onHand() <= stock.reserved()) continue;
            if (!offer.merchantId().equals(stock.merchantId()) || !offer.storeId().equals(stock.storeId())) continue;
            long available = stock.onHand() - stock.reserved();
            String storeName = merchant.storeName() == null || merchant.storeName().isBlank() ? merchant.name() : merchant.storeName().strip();
            String storeLocation = merchant.location() == null ? "" : merchant.location().strip();
            verifiedBySku.putIfAbsent(
                offer.skuId(),
                new AgentCompareOfferItemVO(
                    offer.productId(),
                    offer.skuId(),
                    offer.title(),
                    offer.specKey(),
                    offer.priceCent(),
                    offer.version(),
                    available,
                    offer.merchantId(),
                    merchant.name(),
                    offer.storeId(),
                    storeName,
                    storeLocation,
                    true
                )
            );
        }
        if (verifiedBySku.isEmpty()) {
            return emptyComparison(normalizedProducts, normalizedSkus);
        }

        List<AgentCompareOfferItemVO> sorted = new ArrayList<>(verifiedBySku.values());
        sorted.sort(
            Comparator.comparingLong(AgentCompareOfferItemVO::priceCent)
                .thenComparing(Comparator.comparingLong(AgentCompareOfferItemVO::availableQuantity).reversed())
                .thenComparing(AgentCompareOfferItemVO::skuId)
        );
        if (sorted.size() > AgentCompareOffersResultVO.MAX_OFFERS) {
            sorted = sorted.subList(0, AgentCompareOffersResultVO.MAX_OFFERS);
        }
        long lowestPriceCent = sorted.get(0).priceCent();
        long highestPriceCent = sorted.get(sorted.size() - 1).priceCent();
        return new AgentCompareOffersResultVO(
            AgentCompareOffersRequestVO.TOOL,
            AgentCompareOffersRequestVO.VERSION,
            true,
            normalizedProducts,
            normalizedSkus,
            lowestPriceCent,
            highestPriceCent,
            sorted
        );
    }

    private AgentPickupReadinessItemVO pickupReadinessItem(String actor, OrderReadModel order) {
        require(order != null, ResponseCode.STATE_CONFLICT);
        // 严格先校验买家归属，未通过前绝不读取自提记录或透出订单细节。
        require(actor.equals(order.buyerId()), ResponseCode.AUTH_FORBIDDEN);
        String rawOrderStatus = order.status() == null ? "" : order.status().strip();
        String normalizedOrderStatus = normalizeOrderStatus(rawOrderStatus);
        PickupVO pickup = order.pickup();
        if (pickup != null) {
            // 自提任务记录必须与本人订单严格一致，绝不读取或透出动态 PIN、随机令牌或哈希摘要。
            require(actor.equals(pickup.buyerId()) && order.orderId().equals(pickup.orderId()), ResponseCode.AUTH_FORBIDDEN);
        }
        String pickupStatus = mapPickupStatus(rawOrderStatus, pickup);
        String storeName = order.pickupStoreName() == null || order.pickupStoreName().isBlank() ? order.merchantName() : order.pickupStoreName().strip();
        String location = order.pickupLocation() == null ? "" : order.pickupLocation().strip();
        String queueCode =
            "CANCELED".equals(pickupStatus) || "NOT_READY".equals(pickupStatus) ? "" : sanitizeQueueCode(pickup == null ? null : pickup.pickupCode());
        return new AgentPickupReadinessItemVO(
            order.orderId(),
            normalizedOrderStatus,
            pickupStatus,
            "READY".equals(pickupStatus),
            storeName,
            location,
            order.pickupSlot(),
            queueCode,
            order.merchantName(),
            order.createdAt()
        );
    }

    private String mapPickupStatus(String orderStatus, PickupVO pickup) {
        // 订单主状态优先裁决终态与未支付态，避免异常或陈旧自提记录误报为 READY。
        if ("COMPLETED".equals(orderStatus)) return "PICKED_UP";
        if (isTerminalClosedOrderStatus(orderStatus)) return "CANCELED";
        if (!"PAID".equals(orderStatus)) return "NOT_READY";
        if (pickup != null) {
            PickupStatusEnumVO state = pickup.state();
            if (state == PickupStatusEnumVO.READY) return "READY";
            if (state == PickupStatusEnumVO.COMPLETED) return "PICKED_UP";
            if (state == PickupStatusEnumVO.CANCELED) return "CANCELED";
        }
        return "PREPARING";
    }

    private static boolean isTerminalClosedOrderStatus(String orderStatus) {
        return "CANCELED".equals(orderStatus) || "CANCELLED".equals(orderStatus) || "EXPIRED".equals(orderStatus) || "REFUNDED".equals(orderStatus);
    }

    private static String normalizeOrderStatus(String orderStatus) {
        if ("CANCELLED".equals(orderStatus) || "EXPIRED".equals(orderStatus)) {
            return "CANCELED";
        }
        return orderStatus;
    }

    private static String sanitizeQueueCode(String rawCode) {
        if (rawCode == null || rawCode.isBlank()) return "";
        if (containsControlChars(rawCode)) return "";
        String stripped = rawCode.strip();
        return stripped.length() <= 16 ? stripped : "";
    }

    private AgentCompareOffersResultVO emptyComparison(List<String> productIds, List<String> skuIds) {
        return new AgentCompareOffersResultVO(
            AgentCompareOffersRequestVO.TOOL,
            AgentCompareOffersRequestVO.VERSION,
            true,
            productIds,
            skuIds,
            null,
            null,
            List.of()
        );
    }

    private static String requireCleanIdentifier(String value, String field, int max) {
        require(value != null && !containsControlChars(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static String cleanOptionalIdentifier(String value, int max) {
        if (value == null || value.isBlank() || containsControlChars(value)) return null;
        String stripped = value.strip();
        return stripped.length() <= max ? stripped : null;
    }

    private static List<String> sanitizeIdList(List<String> source, String field, int maxCount, int maxLength) {
        if (source == null || source.isEmpty()) return List.of();
        require(source.size() <= maxCount, ResponseCode.ILLEGAL_PARAMETER);
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (String item : source) {
            unique.add(requireCleanIdentifier(item, field, maxLength));
        }
        return List.copyOf(unique);
    }

    private static boolean containsControlChars(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private AgentKnowledgeCitationVO citation(AiCitationVO citation) {
        return new AgentKnowledgeCitationVO(citation.documentId(), citation.title(), citation.snippet(), citation.score());
    }

    private AgentOrderSummaryVO summary(String actor, OrderReadModel order) {
        require(order != null, ResponseCode.STATE_CONFLICT);
        require(actor.equals(order.buyerId()), ResponseCode.AUTH_FORBIDDEN);
        List<AgentOrderItemSummaryVO> items = order.items().stream().map(this::item).toList();
        return new AgentOrderSummaryVO(order.orderId(), order.status(), order.totalCent(), order.createdAt(), order.merchantName(), items);
    }

    private AgentOrderItemSummaryVO item(OrderItemEntity item) {
        require(item != null, ResponseCode.STATE_CONFLICT);
        return new AgentOrderItemSummaryVO(item.skuId(), item.title(), item.specKey(), item.unitPriceCent(), item.quantity());
    }

    private String scope(List<KnowledgeScopeVO> documents) {
        return Fingerprints.of(documents.stream().map(KnowledgeScopeVO::id).sorted().toArray());
    }
}
