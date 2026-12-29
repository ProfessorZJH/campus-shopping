package cn.bugstack.ai.cases.shoppingai.agent;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.agent.AgentToolContracts.*;
import cn.bugstack.ai.cases.shoppingai.impl.EvidenceAssembler;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.ArtifactDraftAssembler;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Campus Buyer Agent v5 权威只读/草稿工具网关（Propagation.NEVER 严禁持有长事务与行锁）：
 * 1. 所有方法均严格绑定经 HMAC 校验的 TurnCapabilityTokenService.Claims（actor / conversationId / knowledgeFingerprint）；
 * 2. 提供最小正交 6 工具：search_catalog、get_sku_details、search_policy（含内部文档物理零外发气闸）、
 *    get_user_context（脱敏无取件码）、simulate_cart_plan、commit_recommendation_draft（真相先锁）；
 * 3. 绝不执行任何购物车/订单/库存/价格写操作。
 */
@Service
@Transactional(propagation = Propagation.NEVER)
public class AgentToolGateway {

    private static final int FULL_CATALOG_LEXICAL_LIMIT = 200;
    private static final int MAX_SEARCH_LIMIT = 20;
    private static final int MAX_SKU_DETAILS_BATCH = 10;
    private static final int MAX_CART_PLAN_SKUS = 20;
    private static final int MAX_POLICY_LIMIT = 6;
    private static final int MAX_DRAFT_CACHE_ENTRIES = 512;
    private static final String INTERNAL_REDACTED_NOTICE = "该资料为校内内部文档，原文禁止外发远端模型；请仅提示用户查看下方授权引用卡或联系校内管理员。";
    private static final Pattern TOKEN_RE = Pattern.compile("[\\u3400-\\u9fff]{2,}|[A-Za-z0-9_-]{2,20}");
    private static final Pattern SPEC_VOLUME_RE = Pattern.compile(
        "(?i)(?<![A-Za-z0-9.])(?:(\\d+)\\s*[×xX*＊]\\s*)?(\\d+(?:\\.\\d+)?)\\s*(ml|毫升|l|升)(?![A-Za-z])(?:\\s*[×xX*＊]\\s*(\\d+))?"
    );
    private static final Pattern SPEC_WEIGHT_RE = Pattern.compile(
        "(?i)(?<![A-Za-z0-9.])(?:(\\d+)\\s*[×xX*＊]\\s*)?(\\d+(?:\\.\\d+)?)\\s*(kg|千克|公斤|g|克)(?![A-Za-z])(?:\\s*[×xX*＊]\\s*(\\d+))?"
    );
    private static final Pattern SPEC_PACK_UNIT_RE = Pattern.compile("(?<![A-Za-z0-9.])(\\d+)\\s*(支|瓶|罐|听|包|袋|盒|桶|杯|片|枚|根|条|卷|个|本|双)(?:装)?");
    private static final Pattern SPEC_TRAILING_PACK_RE = Pattern.compile("(?<![A-Za-z0-9.])(\\d+)\\s*(?:支|瓶|罐|听|包|袋|盒|桶|杯|片|枚|根|条|卷|个|本|双)装");

    private final ICatalogCandidateQuery catalog;
    private final IInventoryService inventory;
    private final IKnowledgeCase knowledge;
    private final KnowledgeEgressPolicy egress;
    private final IProposalService proposals;
    private final IOrderQueryCase orderQuery;
    private final IMerchantService merchants;
    private final EvidenceAssembler evidenceAssembler;
    private final byte[] draftSignKey;
    private final Clock clock;

    /** 进程内有界轮次草稿缓存（key = conversationId + ":" + turnToken + ":" + draftId），供同实例终态快速核验；跨实例可通过 signedPayload 校验。 */
    private final ConcurrentHashMap<String, CachedLockedDraft> draftCache = new ConcurrentHashMap<>();

    public record CachedLockedDraft(
        LockedDraftSnapshot snapshot,
        List<ProposalItemVO> proposalItems,
        List<AiCitationVO> verifiedCitations,
        Instant expiresAt,
        Instant createdAt
    ) {
        public CachedLockedDraft(LockedDraftSnapshot snapshot, List<ProposalItemVO> proposalItems, List<AiCitationVO> verifiedCitations, Instant expiresAt) {
            this(snapshot, proposalItems, verifiedCitations, expiresAt, Instant.EPOCH);
        }
    }

    @Autowired
    public AgentToolGateway(
        ICatalogCandidateQuery catalog,
        IInventoryService inventory,
        IKnowledgeCase knowledge,
        KnowledgeEgressPolicy egress,
        IProposalService proposals,
        @Autowired(required = false) IOrderQueryCase orderQuery,
        @Autowired(required = false) IMerchantService merchants,
        @Value("${campus.ai.agent.capability-secret:}") String capabilitySecret,
        @Value("${campus.ai.service-key:}") String serviceKey
    ) {
        this(catalog, inventory, knowledge, egress, proposals, orderQuery, merchants, capabilitySecret, serviceKey, Clock.systemUTC());
    }

    public AgentToolGateway(
        ICatalogCandidateQuery catalog,
        IInventoryService inventory,
        IKnowledgeCase knowledge,
        KnowledgeEgressPolicy egress,
        IProposalService proposals,
        IOrderQueryCase orderQuery,
        IMerchantService merchants,
        String capabilitySecret,
        String serviceKey,
        Clock clock
    ) {
        this.catalog = catalog;
        this.inventory = inventory;
        this.knowledge = knowledge;
        this.egress = egress;
        this.proposals = proposals;
        this.orderQuery = orderQuery;
        this.merchants = merchants;
        this.evidenceAssembler = new EvidenceAssembler(knowledge);
        this.draftSignKey = deriveKey(capabilitySecret, serviceKey);
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    /** Tool 1: 混合目录检索（全量公开词面召回 + Python 传入的向量粗排 ID 融合 + MySQL 实时报价库存与结构化属性过滤）。 */
    public SearchCatalogResponse searchCatalog(TurnCapabilityTokenService.Claims claims, SearchCatalogRequest request) {
        require(claims != null && request != null, ResponseCode.ILLEGAL_PARAMETER);
        int limit = request.limit() == null ? 8 : Math.max(1, Math.min(MAX_SEARCH_LIMIT, request.limit()));
        List<String> terms = extractSearchTerms(request.query(), request.categoryCode());
        List<ProductCandidateSnapshot> lexicalSnapshots = Optional.ofNullable(catalog.candidateRecall(terms, FULL_CATALOG_LEXICAL_LIMIT)).orElse(List.of());
        List<String> lexicalProductIds = lexicalSnapshots.stream().map(ProductCandidateSnapshot::productId).toList();

        // 若 Python 侧传入语义召回商品 ID，经 Java MySQL 实时复验在售快照并与词面召回做 RRF 融合
        List<String> semanticProductIds =
            request.semanticProductIds() == null
                ? List.of()
                : request
                      .semanticProductIds()
                      .stream()
                      .filter(id -> id != null && !id.isBlank())
                      .map(String::trim)
                      .distinct()
                      .limit(100)
                      .toList();
        List<ProductCandidateSnapshot> semanticSnapshots = Optional.ofNullable(catalog.candidateRecallByIds(semanticProductIds)).orElse(List.of());
        Map<String, ProductCandidateSnapshot> snapshotByProduct = new LinkedHashMap<>();
        lexicalSnapshots.forEach(s -> snapshotByProduct.putIfAbsent(s.productId(), s));
        semanticSnapshots.forEach(s -> snapshotByProduct.putIfAbsent(s.productId(), s));

        Map<String, Integer> semanticRankMap = new LinkedHashMap<>();
        for (int i = 0; i < semanticProductIds.size(); i++) {
            semanticRankMap.putIfAbsent(semanticProductIds.get(i), i + 1);
        }
        List<String> fusedProductIds = semanticRankMap.isEmpty() ? lexicalProductIds : RecommendationPolicy.fuse(lexicalProductIds, semanticRankMap);
        List<List<String>> productSkuGroups = fusedProductIds
            .stream()
            .map(snapshotByProduct::get)
            .filter(s -> s != null && s.activeSkuIds() != null && !s.activeSkuIds().isEmpty())
            .map(ProductCandidateSnapshot::activeSkuIds)
            .toList();
        List<String> sampledSkuIds = RecommendationPolicy.sampleSkus(productSkuGroups);

        // 兼容直接传入语义召回 SKU ID 的调用方，保持 RRF 融合顺序
        List<String> semanticSkuIds = request.semanticSkuIds() == null ? List.of() : request.semanticSkuIds();
        List<String> fusedSkuIds = semanticSkuIds.isEmpty() ? sampledSkuIds : RecommendationPolicy.fuse(sampledSkuIds, semanticSkuIds);
        List<SkuOfferVO> offers = Optional.ofNullable(catalog.availableOffers(fusedSkuIds)).orElse(List.of());
        if (fusedSkuIds.isEmpty() || offers.isEmpty()) {
            return new SearchCatalogResponse(List.of(), 0, 0);
        }
        Map<String, SkuOfferVO> offerBySku = new LinkedHashMap<>();
        for (SkuOfferVO offer : offers) {
            if (isLiveSellable(offer)) {
                offerBySku.put(offer.skuId(), offer);
            }
        }
        if (offerBySku.isEmpty()) {
            return new SearchCatalogResponse(List.of(), 0, 0);
        }

        Map<String, Long> available = loadAvailableStock(List.copyOf(offerBySku.keySet()));
        Set<String> excludeSet = request.excludeSkuIds() == null ? Set.of() : new HashSet<>(request.excludeSkuIds());
        String wantedCategory = request.categoryCode() == null ? "" : request.categoryCode().trim().toLowerCase(Locale.ROOT);

        List<SkuOfferVO> matched = new ArrayList<>();
        for (String skuId : fusedSkuIds) {
            SkuOfferVO offer = offerBySku.get(skuId);
            if (offer == null || excludeSet.contains(skuId)) continue;
            if (available.getOrDefault(skuId, 0L) <= 0L) continue;
            if (!wantedCategory.isEmpty() && !wantedCategory.equalsIgnoreCase(nullSafe(offer.categoryCode()))) continue;
            if (request.priceMinCent() != null && offer.priceCent() < request.priceMinCent()) continue;
            if (request.priceMaxCent() != null && offer.priceCent() > request.priceMaxCent()) continue;
            Map<String, String> flatAttrs = flattenAttributes(offer);
            if (!matchesRequiredAttributes(flatAttrs, request.attributes())) continue;
            if (matchesExcludedAttributes(flatAttrs, request.excludedAttributes())) continue;
            matched.add(offer);
        }

        String sort = request.sort() == null ? "relevance" : request.sort().trim().toLowerCase(Locale.ROOT);
        if ("price_asc".equals(sort)) {
            matched.sort(Comparator.comparingLong(SkuOfferVO::priceCent).thenComparing(SkuOfferVO::skuId));
        } else if ("price_desc".equals(sort)) {
            matched.sort(Comparator.comparingLong(SkuOfferVO::priceCent).reversed().thenComparing(SkuOfferVO::skuId));
        }

        int totalMatched = matched.size();
        List<SkuOfferVO> top = matched.size() > limit ? matched.subList(0, limit) : matched;
        Map<String, String> merchantNames = resolveMerchantNames(top.stream().map(SkuOfferVO::merchantId).distinct().toList());
        int distinctMerchants = (int) top
            .stream()
            .map(SkuOfferVO::merchantId)
            .filter(id -> id != null && !id.isBlank())
            .distinct()
            .count();
        List<CatalogItemView> views = top
            .stream()
            .map(o -> toCatalogItemView(o, available.getOrDefault(o.skuId(), 0L), merchantNames))
            .toList();
        return new SearchCatalogResponse(views, totalMatched, distinctMerchants);
    }

    /** Tool 2: 批量查询 1..10 款 SKU 实时权威详情（价格、单位折算、库存、门店、完整结构化属性）。 */
    public GetSkuDetailsResponse getSkuDetails(TurnCapabilityTokenService.Claims claims, GetSkuDetailsRequest request) {
        require(claims != null && request != null && request.skuIds() != null && !request.skuIds().isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        List<String> requested = request
            .skuIds()
            .stream()
            .filter(s -> s != null && !s.isBlank())
            .map(String::trim)
            .distinct()
            .limit(MAX_SKU_DETAILS_BATCH)
            .toList();
        if (requested.isEmpty()) {
            return new GetSkuDetailsResponse(List.of(), List.of());
        }
        List<SkuOfferVO> offers = Optional.ofNullable(catalog.availableOffers(requested)).orElse(List.of());
        Map<String, SkuOfferVO> bySku = new HashMap<>();
        for (SkuOfferVO o : offers) {
            if (isLiveSellable(o)) {
                bySku.put(o.skuId(), o);
            }
        }
        Map<String, Long> available = bySku.isEmpty() ? Map.of() : loadAvailableStock(List.copyOf(bySku.keySet()));
        Map<String, String> merchantNames = resolveMerchantNames(bySku.values().stream().map(SkuOfferVO::merchantId).distinct().toList());

        List<CatalogItemView> items = new ArrayList<>();
        List<String> unavailable = new ArrayList<>();
        for (String skuId : requested) {
            SkuOfferVO offer = bySku.get(skuId);
            long avail = available.getOrDefault(skuId, 0L);
            if (offer == null || avail <= 0L) {
                unavailable.add(skuId);
            } else {
                items.add(toCatalogItemView(offer, avail, merchantNames));
            }
        }
        return new GetSkuDetailsResponse(List.copyOf(items), List.copyOf(unavailable));
    }

    /**
     * Tool 3: 授权规则/政策检索（物理零外发气闸）：
     * - 实时复核当前用户的知识权限快照指纹，撤权/变更立即拒止；
     * - 命中 external_allowed=0 的内部文档时，在离开 Java 前物理清空 title / snippet / contentHash，仅回传不透明脱敏句柄。
     */
    public SearchPolicyResponse searchPolicy(TurnCapabilityTokenService.Claims claims, SearchPolicyRequest request) {
        require(claims != null && request != null && request.query() != null && !request.query().isBlank(), ResponseCode.ILLEGAL_PARAMETER);
        int limit = request.limit() == null ? 4 : Math.max(1, Math.min(MAX_POLICY_LIMIT, request.limit()));
        List<KnowledgeScopeVO> scope = Optional.ofNullable(knowledge.readableScope(claims.actor())).orElse(List.of());
        String currentFp = computeScopeFingerprint(scope);
        require(claims.knowledgeFingerprint().equals(currentFp), ResponseCode.KNOWLEDGE_NOT_READY);
        if (scope.isEmpty()) {
            return new SearchPolicyResponse(List.of(), false);
        }

        Map<String, KnowledgeScopeVO> scopeById = scope.stream().collect(Collectors.toMap(KnowledgeScopeVO::id, s -> s, (a, b) -> a));
        List<PolicyHitCandidate> candidates = new ArrayList<>();
        if (request.vectorHits() != null && !request.vectorHits().isEmpty()) {
            for (PolicyHitCandidate hit : request.vectorHits()) {
                if (hit != null && hit.documentId() != null && scopeById.containsKey(hit.documentId())) {
                    candidates.add(hit);
                }
            }
        }

        List<String> docIdsToLoad = candidates.isEmpty()
            ? scope.stream().map(KnowledgeScopeVO::id).limit(32).toList()
            : candidates
                  .stream()
                  .map(PolicyHitCandidate::documentId)
                  .distinct()
                  .limit(limit * 2L)
                  .toList();
        List<KnowledgeDocumentVO> loadedDocs = Optional.ofNullable(knowledge.citationDocuments(claims.actor(), docIdsToLoad)).orElse(List.of());
        Map<String, KnowledgeDocumentVO> docById = loadedDocs.stream().collect(Collectors.toMap(KnowledgeDocumentVO::id, d -> d, (a, b) -> a));

        List<String> queryTerms = extractPolicyTerms(request.query());
        record ScoredHit(KnowledgeDocumentVO doc, int ordinal, double score) {}
        List<ScoredHit> scored = new ArrayList<>();
        if (!candidates.isEmpty()) {
            Set<String> seenDoc = new HashSet<>();
            for (PolicyHitCandidate hit : candidates) {
                KnowledgeDocumentVO doc = docById.get(hit.documentId());
                if (doc != null && seenDoc.add(doc.id())) {
                    scored.add(new ScoredHit(doc, Math.max(0, hit.ordinal()), hit.score()));
                }
            }
        } else {
            for (KnowledgeDocumentVO doc : loadedDocs) {
                double score = lexicalScore(doc.title() + " " + nullSafe(doc.content()), queryTerms);
                if (score > 0.0) {
                    scored.add(new ScoredHit(doc, 0, score));
                }
            }
            scored.sort(
                Comparator.comparingDouble(ScoredHit::score)
                    .reversed()
                    .thenComparing(h -> h.doc().id())
            );
        }

        List<SafePolicyItem> out = new ArrayList<>();
        boolean hasRedactedInternal = false;
        int internalIdx = 0;
        int publicIdx = 0;
        for (ScoredHit hit : scored) {
            if (out.size() >= limit) break;
            KnowledgeDocumentVO doc = hit.doc();
            boolean externalAllowed = egress.allows(doc.visibility(), doc.baseId(), doc.merchantId());
            if (!externalAllowed) {
                // 物理零外发气闸：绝不把内部文档标题、正文或切片发出 Java 进程
                internalIdx++;
                hasRedactedInternal = true;
                out.add(
                    new SafePolicyItem(
                        "INTERNAL#" + internalIdx,
                        doc.id(),
                        doc.visibility(),
                        true,
                        null,
                        null,
                        doc.version(),
                        chunkId(doc.id(), hit.ordinal()),
                        null,
                        INTERNAL_REDACTED_NOTICE
                    )
                );
            } else {
                publicIdx++;
                String body = extractChunk(nullSafe(doc.content()), hit.ordinal());
                String snippet = body.length() <= 420 ? body : body.substring(0, 420);
                out.add(
                    new SafePolicyItem(
                        "DOC#" + publicIdx,
                        doc.id(),
                        doc.visibility(),
                        false,
                        doc.title(),
                        snippet,
                        doc.version(),
                        chunkId(doc.id(), hit.ordinal()),
                        sha256Hex(body),
                        null
                    )
                );
            }
        }
        return new SearchPolicyResponse(List.copyOf(out), hasRedactedInternal);
    }

    /** Tool 4: 按需读取当前登录用户上下文（近期脱敏订单物理不含取件码、画布勾选态、上轮提案快照）。 */
    public GetUserContextResponse getUserContext(TurnCapabilityTokenService.Claims claims, GetUserContextRequest request) {
        require(claims != null && request != null && request.scopes() != null && !request.scopes().isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        Set<String> scopes = new HashSet<>(request.scopes());
        List<SafeOrderSummary> recentOrders = null;
        if (scopes.contains("orders") && orderQuery != null) {
            OrderPage page = orderQuery.mine(claims.actor(), null, 1, 5);
            List<OrderReadModel> rows = page == null || page.items() == null ? List.of() : page.items();
            recentOrders = rows
                .stream()
                .map(o -> {
                    String summary = o
                        .items()
                        .stream()
                        .limit(3)
                        .map(it -> it.title() + "×" + it.quantity())
                        .collect(Collectors.joining("、"));
                    return new SafeOrderSummary(
                        o.orderId(),
                        o.status(),
                        o.totalCent(),
                        ArtifactDraftAssembler.formatYuan(o.totalCent()),
                        o.merchantName(),
                        summary,
                        o.createdAt() == null ? "" : o.createdAt().toString()
                    );
                })
                .toList();
        }
        Map<String, Object> canvasState = scopes.contains("canvas") ? request.uiCanvasState() : null;
        PriorProposalSummary priorProposal = null;
        if (scopes.contains("prior_proposal")) {
            ProposalVO latest = Optional.ofNullable(proposals.proposals(claims.actor(), claims.conversationId()))
                .orElse(List.of())
                .stream()
                .filter(p -> p != null && claims.actor().equals(p.userId()) && claims.conversationId().equals(p.conversationId()))
                .findFirst()
                .orElse(null);
            if (latest != null && latest.items() != null && !latest.items().isEmpty()) {
                List<PriorProposalSlot> slots = new ArrayList<>(latest.items().size());
                long total = 0L;
                for (int i = 0; i < latest.items().size(); i++) {
                    ProposalItemVO it = latest.items().get(i);
                    total += it.priceCent() * it.quantity();
                    slots.add(
                        new PriorProposalSlot(
                            i + 1,
                            it.skuId(),
                            it.title(),
                            it.specKey(),
                            it.priceCent(),
                            ArtifactDraftAssembler.formatYuan(it.priceCent()),
                            it.quantity()
                        )
                    );
                }
                priorProposal = new PriorProposalSummary(latest.id(), latest.status(), total, ArtifactDraftAssembler.formatYuan(total), List.copyOf(slots));
            }
        }
        return new GetUserContextResponse(recentOrders, canvasState, priorProposal);
    }

    /** Tool 5: 确定性凑单/预算/同店/库存试算工具（只读实时快照，绝不心算）。 */
    public SimulateCartPlanResponse simulateCartPlan(TurnCapabilityTokenService.Claims claims, SimulateCartPlanRequest request) {
        require(claims != null && request != null && request.items() != null && !request.items().isEmpty(), ResponseCode.ILLEGAL_PARAMETER);
        // 严格校验每项参数并合并重复 SKU 数量，防止空元素、非法数量、重复 SKU 绕过库存核验或静默截断第 11+ 个有效 SKU
        Map<String, Integer> mergedQtyBySku = new LinkedHashMap<>();
        for (CartPlanItemInput item : request.items()) {
            require(
                item != null &&
                    item.skuId() != null &&
                    !item.skuId().isBlank() &&
                    item.quantity() >= RecommendationPolicy.MIN_SKU_QUANTITY &&
                    item.quantity() <= RecommendationPolicy.MAX_SKU_QUANTITY,
                ResponseCode.ILLEGAL_PARAMETER
            );
            String cleanSkuId = item.skuId().trim();
            int mergedQty = Math.addExact(mergedQtyBySku.getOrDefault(cleanSkuId, 0), item.quantity());
            require(mergedQty <= RecommendationPolicy.MAX_SKU_QUANTITY, ResponseCode.ILLEGAL_PARAMETER);
            mergedQtyBySku.put(cleanSkuId, mergedQty);
            require(mergedQtyBySku.size() <= MAX_CART_PLAN_SKUS, ResponseCode.ILLEGAL_PARAMETER);
        }
        List<String> skuIds = List.copyOf(mergedQtyBySku.keySet());
        Map<String, SkuOfferVO> bySku = Optional.ofNullable(catalog.availableOffers(skuIds))
            .orElse(List.of())
            .stream()
            .filter(AgentToolGateway::isLiveSellable)
            .collect(Collectors.toMap(SkuOfferVO::skuId, o -> o, (a, b) -> a));
        Map<String, Long> available = bySku.isEmpty() ? Map.of() : loadAvailableStock(List.copyOf(bySku.keySet()));
        Map<String, String> merchantNames = resolveMerchantNames(bySku.values().stream().map(SkuOfferVO::merchantId).distinct().toList());

        List<CartPlanLineEvaluation> lines = new ArrayList<>(mergedQtyBySku.size());
        List<String> issues = new ArrayList<>();
        Set<String> merchantSet = new LinkedHashSet<>();
        long totalCent = 0L;
        boolean allLinesOk = true;
        for (Map.Entry<String, Integer> entry : mergedQtyBySku.entrySet()) {
            String skuId = entry.getKey();
            int requestedQty = entry.getValue();
            SkuOfferVO offer = bySku.get(skuId);
            if (offer == null) {
                allLinesOk = false;
                issues.add(skuId + ": 已下架或门店未营业");
                lines.add(new CartPlanLineEvaluation(skuId, "", "", "", 0L, requestedQty, 0L, 0L, false, "UNAVAILABLE"));
                continue;
            }
            long avail = available.getOrDefault(offer.skuId(), 0L);
            long lineTotal = Math.multiplyExact(offer.priceCent(), (long) requestedQty);
            totalCent = Math.addExact(totalCent, lineTotal);
            merchantSet.add(offer.merchantId());
            String mName = merchantNames.getOrDefault(offer.merchantId(), "校内门店");
            if (avail <= 0L) {
                allLinesOk = false;
                issues.add(offer.title() + ": 已售罄");
                lines.add(
                    new CartPlanLineEvaluation(
                        offer.skuId(),
                        offer.title(),
                        offer.merchantId(),
                        mName,
                        offer.priceCent(),
                        requestedQty,
                        0L,
                        lineTotal,
                        false,
                        "OUT_OF_STOCK"
                    )
                );
            } else if (avail < requestedQty) {
                allLinesOk = false;
                issues.add(offer.title() + ": 库存不足(仅剩" + avail + ")");
                lines.add(
                    new CartPlanLineEvaluation(
                        offer.skuId(),
                        offer.title(),
                        offer.merchantId(),
                        mName,
                        offer.priceCent(),
                        requestedQty,
                        avail,
                        lineTotal,
                        false,
                        "INSUFFICIENT_STOCK"
                    )
                );
            } else {
                lines.add(
                    new CartPlanLineEvaluation(
                        offer.skuId(),
                        offer.title(),
                        offer.merchantId(),
                        mName,
                        offer.priceCent(),
                        requestedQty,
                        avail,
                        lineTotal,
                        true,
                        null
                    )
                );
            }
        }
        boolean withinBudget = request.budgetCent() == null || totalCent <= request.budgetCent();
        if (!withinBudget) {
            issues.add("合计 " + ArtifactDraftAssembler.formatYuan(totalCent) + " 超出预算 " + ArtifactDraftAssembler.formatYuan(request.budgetCent()));
        }
        boolean sameStore = merchantSet.size() <= 1;
        if (Boolean.TRUE.equals(request.sameStoreOnly()) && !sameStore) {
            issues.add("当前组合跨越 " + merchantSet.size() + " 家自提门店，不满足同店要求");
        }
        Long remaining = request.budgetCent() == null ? null : request.budgetCent() - totalCent;
        boolean valid = allLinesOk && withinBudget && (!Boolean.TRUE.equals(request.sameStoreOnly()) || sameStore);
        return new SimulateCartPlanResponse(
            valid,
            totalCent,
            ArtifactDraftAssembler.formatYuan(totalCent),
            request.budgetCent(),
            remaining,
            withinBudget,
            sameStore,
            merchantSet.size(),
            List.copyOf(lines),
            List.copyOf(issues)
        );
    }

    /** Tool 6: 真相先锁工具（只读草稿核验与签名签发，绝不写购物车/订单）。 */
    public CommitDraftResponse commitRecommendationDraft(TurnCapabilityTokenService.Claims claims, CommitDraftRequest request) {
        require(claims != null && request != null, ResponseCode.ILLEGAL_PARAMETER);
        List<DraftItemInput> rawItems = request.items() == null ? List.of() : request.items();
        List<String> skuIds = rawItems
            .stream()
            .filter(Objects::nonNull)
            .map(DraftItemInput::skuId)
            .filter(s -> s != null && !s.isBlank())
            .map(String::trim)
            .distinct()
            .toList();
        List<SkuOfferVO> offers = skuIds.isEmpty() ? List.of() : Optional.ofNullable(catalog.availableOffers(skuIds)).orElse(List.of());
        Map<String, SkuOfferVO> offerBySku = new HashMap<>();
        List<ProposalItemVO> liveQuotes = new ArrayList<>();
        for (SkuOfferVO o : offers) {
            if (isLiveSellable(o)) {
                offerBySku.put(o.skuId(), o);
                liveQuotes.add(
                    new ProposalItemVO(
                        o.skuId(),
                        o.merchantId(),
                        o.title(),
                        o.specKey(),
                        o.priceCent(),
                        o.version(),
                        1,
                        nullSafe(o.imageUrl()),
                        o.productId(),
                        ""
                    )
                );
            }
        }
        Map<String, Long> available = offerBySku.isEmpty() ? Map.of() : loadAvailableStock(List.copyOf(offerBySku.keySet()));
        List<ArtifactDraftAssembler.RequestedDraftItem> reqItems = rawItems
            .stream()
            .map(i -> i == null ? null : new ArtifactDraftAssembler.RequestedDraftItem(i.skuId(), i.quantity(), i.badge(), i.reason()))
            .toList();

        ArtifactDraftAssembler.VerificationOutcome outcome = ArtifactDraftAssembler.verifyAndLock(reqItems, liveQuotes, available, request.budgetCent());
        if (!outcome.locked()) {
            List<DraftRejectionDetail> rejections = outcome
                .rejections()
                .stream()
                .map(r -> new DraftRejectionDetail(r.skuId(), r.code(), r.message()))
                .toList();
            String feedback = rejections
                .stream()
                .map(r -> (r.skuId().isEmpty() ? "" : r.skuId() + ": ") + r.message())
                .collect(Collectors.joining("；"));
            return new CommitDraftResponse("REJECTED_WITH_FEEDBACK", null, rejections, feedback);
        }

        // 核验引用的知识文档（保持物理零外发气闸）
        List<SafePolicyItem> safeCitations = new ArrayList<>();
        List<AiCitationVO> verifiedCitations = new ArrayList<>();
        if (request.citationDocumentIds() != null && !request.citationDocumentIds().isEmpty()) {
            List<KnowledgeScopeVO> scope = Optional.ofNullable(knowledge.readableScope(claims.actor())).orElse(List.of());
            require(claims.knowledgeFingerprint().equals(computeScopeFingerprint(scope)), ResponseCode.KNOWLEDGE_NOT_READY);
            Set<String> allowedIds = scope.stream().map(KnowledgeScopeVO::id).collect(Collectors.toSet());
            List<String> validDocIds = request.citationDocumentIds().stream().filter(allowedIds::contains).distinct().limit(6).toList();
            if (!validDocIds.isEmpty()) {
                List<KnowledgeDocumentVO> docs = Optional.ofNullable(knowledge.citationDocuments(claims.actor(), validDocIds)).orElse(List.of());
                int idx = 0;
                for (KnowledgeDocumentVO doc : docs) {
                    idx++;
                    boolean externalAllowed = egress.allows(doc.visibility(), doc.baseId(), doc.merchantId());
                    String body = extractChunk(nullSafe(doc.content()), 0);
                    String cId = chunkId(doc.id(), 0);
                    String hash = sha256Hex(body);
                    String snippet = body.length() <= 300 ? body : body.substring(0, 300);
                    verifiedCitations.add(
                        new AiCitationVO(
                            doc.id(),
                            cId,
                            externalAllowed ? doc.title() : "校内内部资料",
                            externalAllowed ? snippet : "内部资料来源，原文片段不公开展示",
                            1.0,
                            doc.rootId(),
                            doc.version(),
                            0,
                            hash
                        )
                    );
                    safeCitations.add(
                        externalAllowed
                            ? new SafePolicyItem("DOC#" + idx, doc.id(), doc.visibility(), false, doc.title(), snippet, doc.version(), cId, hash, null)
                            : new SafePolicyItem(
                                  "INTERNAL#" + idx,
                                  doc.id(),
                                  doc.visibility(),
                                  true,
                                  null,
                                  null,
                                  doc.version(),
                                  cId,
                                  null,
                                  INTERNAL_REDACTED_NOTICE
                              )
                    );
                }
            }
        }

        Map<String, String> merchantNames = resolveMerchantNames(
            outcome
                .slots()
                .stream()
                .map(s -> s.item().merchantId())
                .distinct()
                .toList()
        );
        List<LockedSlotItem> lockedSlots = new ArrayList<>(outcome.slots().size());
        List<ProposalItemVO> proposalItems = new ArrayList<>(outcome.slots().size());
        for (ArtifactDraftAssembler.VerifiedSlot slot : outcome.slots()) {
            ProposalItemVO it = slot.item();
            SkuOfferVO offer = offerBySku.get(it.skuId());
            proposalItems.add(it);
            lockedSlots.add(
                new LockedSlotItem(
                    slot.slot(),
                    it.skuId(),
                    it.productId(),
                    it.merchantId(),
                    merchantNames.getOrDefault(it.merchantId(), "校内门店"),
                    offer == null ? "" : nullSafe(offer.categoryCode()),
                    it.title(),
                    it.specKey(),
                    it.priceCent(),
                    ArtifactDraftAssembler.formatYuan(it.priceCent()),
                    offer == null ? "" : formatUnitPrice(offer),
                    it.quoteVersion(),
                    it.quantity(),
                    slot.availableStock(),
                    nullSafe(it.imageUrl()),
                    slot.badge(),
                    slot.reason(),
                    offer == null ? Map.of() : flattenAttributes(offer)
                )
            );
        }

        String draftId = "drf_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        String planTitle = ArtifactDraftAssembler.sanitizeTitle(request.planTitle(), "校内实时核验推荐方案");
        String renderMode = "intelligent_ui".equals(request.renderMode()) ? "intelligent_ui" : "native";
        List<String> compareDims = ArtifactDraftAssembler.sanitizeCompareDims(request.compareDims());
        String signedPayload = signLockedDraft(
            claims,
            draftId,
            outcome.draftHash(),
            planTitle,
            renderMode,
            outcome.sameStore(),
            outcome.totalCent(),
            outcome.budgetCent(),
            proposalItems
        );

        LockedDraftSnapshot snapshot = new LockedDraftSnapshot(
            draftId,
            outcome.draftHash(),
            planTitle,
            renderMode,
            outcome.totalCent(),
            ArtifactDraftAssembler.formatYuan(outcome.totalCent()),
            outcome.budgetCent(),
            outcome.remainingBudgetCent(),
            outcome.sameStore(),
            List.copyOf(lockedSlots),
            compareDims,
            List.copyOf(safeCitations),
            signedPayload
        );
        cacheLockedDraft(
            claims,
            draftId,
            new CachedLockedDraft(snapshot, List.copyOf(proposalItems), List.copyOf(verifiedCitations), claims.expiresAt(), clock.instant())
        );
        return new CommitDraftResponse("LOCKED", snapshot, List.of(), null);
    }

    /** 终态短事务提交前提取已锁定草稿（优先查本机轮次缓存，跨实例/无 Redis 场景可通过 HMAC 签名载荷验签回退）。 */
    public Optional<CachedLockedDraft> consumeLockedDraft(TurnCapabilityTokenService.Claims claims, String draftId) {
        if (claims == null || draftId == null || draftId.isBlank()) return Optional.empty();
        String key = cacheKey(claims, draftId);
        CachedLockedDraft cached = draftCache.remove(key);
        if (cached == null || cached.expiresAt().isBefore(clock.instant())) {
            return Optional.empty();
        }
        return Optional.of(cached);
    }

    /** 验证跨实例/无缓存场景下回传的签名锁定草稿，确保草稿确由本轮 Java 权威签发且未被篡改。 */
    public boolean verifySignedDraftPayload(TurnCapabilityTokenService.Claims claims, LockedDraftSnapshot snapshot) {
        if (claims == null || snapshot == null || snapshot.signedPayload() == null || snapshot.signedPayload().isBlank()) {
            return false;
        }
        List<ProposalItemVO> items = snapshot
            .items()
            .stream()
            .map(s ->
                new ProposalItemVO(
                    s.skuId(),
                    s.merchantId(),
                    s.title(),
                    s.specKey(),
                    s.priceCent(),
                    s.quoteVersion(),
                    s.quantity(),
                    nullSafe(s.imageUrl()),
                    s.productId(),
                    nullSafe(s.reason())
                )
            )
            .toList();
        String expected = signLockedDraft(
            claims,
            snapshot.draftId(),
            snapshot.draftHash(),
            nullSafe(snapshot.planTitle()),
            nullSafe(snapshot.renderMode()),
            snapshot.sameStore(),
            snapshot.totalCent(),
            snapshot.budgetCent(),
            items
        );
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), snapshot.signedPayload().getBytes(StandardCharsets.UTF_8));
    }

    public static String computeScopeFingerprint(List<KnowledgeScopeVO> scope) {
        if (scope == null || scope.isEmpty()) return Fingerprints.sha256("empty");
        return Fingerprints.sha256(
            scope
                .stream()
                .sorted(Comparator.comparing(KnowledgeScopeVO::id))
                .map(s -> s.id() + ":" + s.visibility() + ":" + nullSafe(s.merchantId()))
                .collect(Collectors.joining("|"))
        );
    }

    /** 跨实例或缓存淘汰场景下，基于全字段条目级 HMAC 签名载荷安全恢复已锁定的草稿条目（绝不信任未签名/篡改载荷）。 */
    @SuppressWarnings("unchecked")
    public Optional<CachedLockedDraft> verifyAndRecoverSignedDraft(TurnCapabilityTokenService.Claims claims, Map<String, Object> rawLockedDraft) {
        if (claims == null || rawLockedDraft == null) return Optional.empty();
        if (!(rawLockedDraft.get("draftId") instanceof String draftId) || draftId.isBlank()) return Optional.empty();
        if (!(rawLockedDraft.get("draftHash") instanceof String draftHash) || draftHash.isBlank()) return Optional.empty();
        if (!(rawLockedDraft.get("signedPayload") instanceof String signedPayload) || signedPayload.isBlank()) return Optional.empty();
        if (!(rawLockedDraft.get("planTitle") instanceof String planTitle)) return Optional.empty();
        if (!(rawLockedDraft.get("renderMode") instanceof String renderMode)) return Optional.empty();
        if (!(rawLockedDraft.get("sameStore") instanceof Boolean sameStore)) return Optional.empty();
        if (!(rawLockedDraft.get("items") instanceof List<?> rawItems) || rawItems.isEmpty()) return Optional.empty();

        List<ProposalItemVO> items = new ArrayList<>(rawItems.size());
        long computedTotalCent = 0L;
        for (Object entry : rawItems) {
            if (!(entry instanceof Map<?, ?> m)) return Optional.empty();
            String skuId = m.get("skuId") instanceof String s ? s.trim() : "";
            String merchantId = m.get("merchantId") instanceof String s ? s.trim() : "";
            String title = m.get("title") instanceof String s ? s : "";
            String specKey = m.get("specKey") instanceof String s ? s : "";
            long priceCent = m.get("priceCent") instanceof Number n ? n.longValue() : -1L;
            long quoteVersion = m.get("quoteVersion") instanceof Number n ? n.longValue() : 0L;
            int quantity = m.get("quantity") instanceof Number n ? n.intValue() : 0;
            String imageUrl = m.get("imageUrl") instanceof String s ? s : "";
            String productId = m.get("productId") instanceof String s ? s : "";
            String reason = m.get("reason") instanceof String s ? s : "";
            if (skuId.isEmpty() || merchantId.isEmpty() || priceCent <= 0L || quantity < 1 || quantity > 99) return Optional.empty();
            try {
                computedTotalCent = Math.addExact(computedTotalCent, Math.multiplyExact(priceCent, (long) quantity));
            } catch (ArithmeticException ex) {
                return Optional.empty();
            }
            items.add(new ProposalItemVO(skuId, merchantId, title, specKey, priceCent, quoteVersion, quantity, imageUrl, productId, reason));
        }

        Long budgetCent = rawLockedDraft.get("budgetCent") instanceof Number n ? n.longValue() : null;
        long totalCent = rawLockedDraft.get("totalCent") instanceof Number n ? n.longValue() : -1L;
        if (totalCent != computedTotalCent) {
            return Optional.empty();
        }
        String expected = signLockedDraft(claims, draftId, draftHash, planTitle, renderMode, sameStore, totalCent, budgetCent, items);
        if (!MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), signedPayload.getBytes(StandardCharsets.UTF_8))) {
            return Optional.empty();
        }
        if (catalog == null) {
            return Optional.empty();
        }
        List<String> skuIds = items.stream().map(ProposalItemVO::skuId).distinct().toList();
        List<SkuOfferVO> offers = Optional.ofNullable(catalog.availableOffers(skuIds)).orElse(List.of());
        Map<String, SkuOfferVO> liveBySku = new HashMap<>();
        for (SkuOfferVO offer : offers) {
            if (offer != null && offer.skuId() != null && isLiveSellable(offer)) {
                liveBySku.put(offer.skuId(), offer);
            }
        }
        List<ProposalItemVO> backfilled = new ArrayList<>(items.size());
        for (ProposalItemVO it : items) {
            SkuOfferVO live = liveBySku.get(it.skuId());
            if (live == null || live.priceCent() != it.priceCent() || live.version() != it.quoteVersion()) {
                return Optional.empty();
            }
            backfilled.add(
                new ProposalItemVO(
                    live.skuId(),
                    live.merchantId(),
                    live.title(),
                    live.specKey(),
                    live.priceCent(),
                    live.version(),
                    it.quantity(),
                    nullSafe(live.imageUrl()),
                    live.productId(),
                    it.reason()
                )
            );
        }
        items = backfilled;
        boolean recoveredSameStore = backfilled.stream().map(ProposalItemVO::merchantId).distinct().count() == 1;
        LockedDraftSnapshot recoveredSnapshot = new LockedDraftSnapshot(
            draftId,
            draftHash,
            planTitle,
            renderMode,
            totalCent,
            ArtifactDraftAssembler.formatYuan(totalCent),
            budgetCent,
            budgetCent == null ? null : budgetCent - totalCent,
            recoveredSameStore,
            List.of(),
            List.of(),
            List.of(),
            signedPayload
        );
        return Optional.of(new CachedLockedDraft(recoveredSnapshot, List.copyOf(items), List.of(), claims.expiresAt(), clock.instant()));
    }

    private void cacheLockedDraft(TurnCapabilityTokenService.Claims claims, String draftId, CachedLockedDraft entry) {
        if (draftCache.size() >= MAX_DRAFT_CACHE_ENTRIES) {
            Instant now = clock.instant();
            draftCache.entrySet().removeIf(e -> e.getValue().expiresAt().isBefore(now));
            if (draftCache.size() >= MAX_DRAFT_CACHE_ENTRIES) {
                // 仅按最老创建时间/最早到期时间淘汰约 10% 槽位，绝不 clear() 误杀全站其他用户活跃草稿
                int toEvict = Math.max(1, MAX_DRAFT_CACHE_ENTRIES / 10);
                draftCache
                    .entrySet()
                    .stream()
                    .sorted(
                        Comparator.<Map.Entry<String, CachedLockedDraft>, Instant>comparing(e -> e.getValue().createdAt()).thenComparing(e ->
                            e.getValue().expiresAt()
                        )
                    )
                    .limit(toEvict)
                    .map(Map.Entry::getKey)
                    .toList()
                    .forEach(draftCache::remove);
            }
        }
        draftCache.put(cacheKey(claims, draftId), entry);
    }

    private static String cacheKey(TurnCapabilityTokenService.Claims claims, String draftId) {
        return claims.conversationId() + ":" + claims.turnToken() + ":" + draftId;
    }

    private String signLockedDraft(
        TurnCapabilityTokenService.Claims claims,
        String draftId,
        String draftHash,
        String planTitle,
        String renderMode,
        boolean sameStore,
        long totalCent,
        Long budgetCent,
        List<ProposalItemVO> items
    ) {
        StringBuilder sb = new StringBuilder("drf-sig-v3|");
        appendSignedField(sb, claims.actor());
        appendSignedField(sb, claims.conversationId());
        appendSignedField(sb, claims.turnToken());
        appendSignedField(sb, draftId);
        appendSignedField(sb, draftHash);
        appendSignedField(sb, planTitle);
        appendSignedField(sb, renderMode);
        sb.append(sameStore ? '1' : '0').append('|');
        sb.append(totalCent).append('|');
        sb.append(budgetCent == null ? "none" : budgetCent).append('|');
        sb.append(items.size()).append('|');
        for (ProposalItemVO it : items) {
            appendSignedField(sb, it.skuId());
            appendSignedField(sb, it.productId());
            appendSignedField(sb, it.merchantId());
            sb.append(it.priceCent()).append('|');
            sb.append(it.quoteVersion()).append('|');
            sb.append(it.quantity()).append('|');
            appendSignedField(sb, it.title());
            appendSignedField(sb, it.specKey());
            appendSignedField(sb, it.imageUrl());
            appendSignedField(sb, it.reason());
        }
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(draftSignKey, "HmacSHA256"));
            return Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(mac.doFinal(sb.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static void appendSignedField(StringBuilder sb, String value) {
        byte[] bytes = nullSafe(value).getBytes(StandardCharsets.UTF_8);
        sb.append(bytes.length).append(':').append(Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)).append('|');
    }

    private Map<String, Long> loadAvailableStock(List<String> skuIds) {
        if (skuIds == null || skuIds.isEmpty()) return Map.of();
        Map<String, Long> result = new HashMap<>();
        for (StockVO stock : Optional.ofNullable(inventory.stocks(skuIds)).orElse(List.of())) {
            if (stock != null && stock.skuId() != null) {
                result.put(stock.skuId(), Math.max(0L, stock.onHand() - stock.reserved()));
            }
        }
        return result;
    }

    private Map<String, String> resolveMerchantNames(List<String> merchantIds) {
        if (merchants == null || merchantIds == null || merchantIds.isEmpty()) return Map.of();
        Map<String, String> out = new LinkedHashMap<>();
        try {
            for (MerchantVO m : Optional.ofNullable(merchants.findAll(merchantIds)).orElse(List.of())) {
                if (m == null || m.id() == null || m.id().isBlank()) continue;
                String name = m.name() != null && !m.name().isBlank() ? m.name().strip() : nullSafe(m.storeName()).strip();
                if (!name.isEmpty()) out.putIfAbsent(m.id(), name);
            }
        } catch (RuntimeException ignored) {
            // 商户展示名加载失败不阻断工具查询
        }
        return out;
    }

    private static CatalogItemView toCatalogItemView(SkuOfferVO o, long available, Map<String, String> merchantNames) {
        return new CatalogItemView(
            o.skuId(),
            o.productId(),
            o.merchantId(),
            merchantNames.getOrDefault(o.merchantId(), "校内门店"),
            nullSafe(o.categoryCode()),
            o.title(),
            o.specKey(),
            o.priceCent(),
            ArtifactDraftAssembler.formatYuan(o.priceCent()),
            formatUnitPrice(o),
            available,
            nullSafe(o.imageUrl()),
            flattenAttributes(o)
        );
    }

    private static boolean isLiveSellable(SkuOfferVO o) {
        return (
            o != null &&
            o.skuId() != null &&
            !o.skuId().isBlank() &&
            o.merchantId() != null &&
            !o.merchantId().isBlank() &&
            o.priceCent() > 0L &&
            o.version() >= 0L &&
            o.productStatusEnum() == ProductStatusEnumVO.PUBLISHED &&
            o.skuStatusEnum() == SkuStatusEnumVO.ACTIVE
        );
    }

    private static Map<String, String> flattenAttributes(SkuOfferVO o) {
        Map<String, String> map = new LinkedHashMap<>();
        ProductAttributesVO pa = o.productAttributes();
        if (pa != null) {
            putIfPresent(map, "flavor", pa.flavor());
            putIfPresent(map, "sugarLevel", pa.sugarLevel());
            putIfPresent(map, "caffeine", pa.caffeine());
            putIfPresent(map, "brand", pa.brand());
            if (pa.dietaryTags() != null && !pa.dietaryTags().isEmpty()) map.put("dietaryTags", String.join(",", pa.dietaryTags()));
            if (pa.scenarios() != null && !pa.scenarios().isEmpty()) map.put("scenarios", String.join(",", pa.scenarios()));
            if (pa.traits() != null && !pa.traits().isEmpty()) map.put("traits", String.join(",", pa.traits()));
            if (pa.tags() != null && !pa.tags().isEmpty()) map.put("tags", String.join(",", pa.tags()));
        }
        SkuSpecAttributesVO sa = o.skuSpecAttributes();
        if (sa != null) {
            if (sa.netVolumeMl() != null && sa.netVolumeMl() > 0) map.put("netVolumeMl", String.valueOf(sa.netVolumeMl()));
            if (sa.netWeightG() != null && sa.netWeightG() > 0) map.put("netWeightG", String.valueOf(sa.netWeightG()));
            if (sa.packCount() != null && sa.packCount() > 0) map.put("packCount", String.valueOf(sa.packCount()));
            putIfPresent(map, "color", sa.color());
            putIfPresent(map, "size", sa.size());
        }
        return Map.copyOf(map);
    }

    private static void putIfPresent(Map<String, String> map, String key, String val) {
        if (val != null && !val.isBlank()) map.put(key, val.trim());
    }

    private static String formatUnitPrice(SkuOfferVO o) {
        if (o == null || o.priceCent() <= 0L) return "";
        SkuSpecAttributesVO sa = o.skuSpecAttributes();
        int saPack = sa != null && sa.packCount() != null && sa.packCount() > 0 ? sa.packCount() : 1;
        if (sa != null && sa.netVolumeMl() != null && sa.netVolumeMl() > 0) {
            double per100ml = o.priceCent() / 100.0 / ((sa.netVolumeMl() * (double) saPack) / 100.0);
            return String.format(Locale.ROOT, "¥%.2f/100ml", per100ml);
        }
        if (sa != null && sa.netWeightG() != null && sa.netWeightG() > 0) {
            double per100g = o.priceCent() / 100.0 / ((sa.netWeightG() * (double) saPack) / 100.0);
            return String.format(Locale.ROOT, "¥%.2f/100g", per100g);
        }
        String spec = o.specKey();
        if (spec != null && !spec.isBlank()) {
            Matcher vol = SPEC_VOLUME_RE.matcher(spec);
            if (vol.find()) {
                double amount = parsePositiveDouble(vol.group(2));
                if (amount > 0.0d) {
                    String unit = vol.group(3).toLowerCase(Locale.ROOT);
                    double ml = "l".equals(unit) || "升".equals(unit) ? amount * 1000.0d : amount;
                    int pack = resolveSpecPack(vol.group(1), vol.group(4), spec, vol.end(), saPack);
                    double totalMl = ml * pack;
                    if (totalMl > 0.0d && totalMl <= 1_000_000_000.0d) {
                        double per100ml = o.priceCent() / 100.0 / (totalMl / 100.0);
                        return String.format(Locale.ROOT, "¥%.2f/100ml", per100ml);
                    }
                }
            }
            Matcher wt = SPEC_WEIGHT_RE.matcher(spec);
            if (wt.find()) {
                double amount = parsePositiveDouble(wt.group(2));
                if (amount > 0.0d) {
                    String unit = wt.group(3).toLowerCase(Locale.ROOT);
                    double grams = "kg".equals(unit) || "千克".equals(unit) || "公斤".equals(unit) ? amount * 1000.0d : amount;
                    int pack = resolveSpecPack(wt.group(1), wt.group(4), spec, wt.end(), saPack);
                    double totalG = grams * pack;
                    if (totalG > 0.0d && totalG <= 1_000_000_000.0d) {
                        double per100g = o.priceCent() / 100.0 / (totalG / 100.0);
                        return String.format(Locale.ROOT, "¥%.2f/100g", per100g);
                    }
                }
            }
            Matcher packUnit = SPEC_PACK_UNIT_RE.matcher(spec);
            if (packUnit.find()) {
                int count = parsePositiveInt(packUnit.group(1));
                if (count >= 2 && count <= SkuSpecAttributesVO.MAX_PACK_COUNT) {
                    double perUnit = o.priceCent() / 100.0 / count;
                    return String.format(Locale.ROOT, "¥%.2f/%s", perUnit, packUnit.group(2));
                }
            }
        }
        if (sa != null && sa.packCount() != null && sa.packCount() >= 2) {
            String unitLabel = sa.unitLabel() != null && !sa.unitLabel().isBlank() ? sa.unitLabel().trim() : "件";
            double perUnit = o.priceCent() / 100.0 / sa.packCount();
            return String.format(Locale.ROOT, "¥%.2f/%s", perUnit, unitLabel);
        }
        return "";
    }

    private static double parsePositiveDouble(String raw) {
        if (raw == null || raw.isBlank()) return -1.0d;
        try {
            double v = Double.parseDouble(raw);
            return Double.isFinite(v) && v > 0.0d ? v : -1.0d;
        } catch (NumberFormatException ignored) {
            return -1.0d;
        }
    }

    private static int parsePositiveInt(String raw) {
        if (raw == null || raw.isBlank()) return -1;
        try {
            int v = Integer.parseInt(raw);
            return v > 0 ? v : -1;
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    private static int resolveSpecPack(String prefixMul, String suffixMul, String spec, int matchEnd, int saPack) {
        int mul = parsePositiveInt(suffixMul);
        if (mul < 1) mul = parsePositiveInt(prefixMul);
        if (mul >= 1 && mul <= SkuSpecAttributesVO.MAX_PACK_COUNT) return mul;
        if (saPack > 1) return saPack;
        if (matchEnd >= 0 && matchEnd < spec.length()) {
            Matcher trailing = SPEC_TRAILING_PACK_RE.matcher(spec.substring(matchEnd));
            if (trailing.find()) {
                int t = parsePositiveInt(trailing.group(1));
                if (t >= 2 && t <= SkuSpecAttributesVO.MAX_PACK_COUNT) return t;
            }
        }
        return 1;
    }

    private static boolean matchesRequiredAttributes(Map<String, String> flat, Map<String, List<String>> required) {
        if (required == null || required.isEmpty()) return true;
        for (Map.Entry<String, List<String>> e : required.entrySet()) {
            if (e.getKey() == null || e.getValue() == null || e.getValue().isEmpty()) continue;
            List<String> nonBlankValues = e
                .getValue()
                .stream()
                .filter(v -> v != null && !v.isBlank())
                .map(v -> v.trim().toLowerCase(Locale.ROOT))
                .toList();
            if (nonBlankValues.isEmpty()) continue;
            Set<String> actualTokens = splitAttrTokens(flat.get(e.getKey()));
            boolean anyHit = nonBlankValues.stream().anyMatch(actualTokens::contains);
            if (!anyHit) return false;
        }
        return true;
    }

    private static boolean matchesExcludedAttributes(Map<String, String> flat, Map<String, List<String>> excluded) {
        if (excluded == null || excluded.isEmpty()) return false;
        for (Map.Entry<String, List<String>> e : excluded.entrySet()) {
            if (e.getKey() == null || e.getValue() == null || e.getValue().isEmpty()) continue;
            Set<String> actualTokens = splitAttrTokens(flat.get(e.getKey()));
            if (
                e
                    .getValue()
                    .stream()
                    .filter(v -> v != null && !v.isBlank())
                    .anyMatch(v -> actualTokens.contains(v.trim().toLowerCase(Locale.ROOT)))
            ) {
                return true;
            }
        }
        return false;
    }

    private static Set<String> splitAttrTokens(String raw) {
        if (raw == null || raw.isBlank()) return Set.of();
        Set<String> out = new HashSet<>();
        for (String part : raw.split("[,;|/\\s]+")) {
            String trimmed = part.trim().toLowerCase(Locale.ROOT);
            if (!trimmed.isEmpty()) out.add(trimmed);
        }
        return out;
    }

    private static final Pattern SEARCH_FILLER_RE = Pattern.compile(
        "(?:预算|控制在|不超过|以内|以下|左右|最多|推荐|帮我|帮我们|给我|请问|想要|想买|我要|来|买)?[一二两三四五六七八九十\\d]+(?:\\.\\d+)?(?:元|块|支|瓶|盒|包|份|件|杯|个|本|袋|人)|^(?:请|麻烦|帮我|帮我们|给我|我想|我要|想要|预算|推荐|买|选购|挑选|这款|这个)+"
    );
    private static final Pattern SEARCH_CLAUSE_SPLIT_RE = Pattern.compile(
        "(?:预算|控制在|不超过|以内|以下|左右|上限|帮我|帮我们|给我|请问|顺便|看下|看看|怎么搭|最划算|现在在售|校内|一下|一套|几款|各挑一样|凑一单|排个|直观|[的与和及或跟加配搭挑凑选买])"
    );
    private static final Set<String> SEARCH_STOP_TERMS = Set.of(
        "预算",
        "总预算",
        "推荐",
        "以内",
        "以下",
        "左右",
        "几点",
        "自提",
        "怎么",
        "什么",
        "可以",
        "请问",
        "帮我",
        "我们",
        "今晚",
        "明天",
        "宿舍",
        "门店",
        "同一",
        "方便",
        "平摊",
        "清单",
        "对比",
        "价格",
        "容量",
        "折算",
        "单价",
        "原价",
        "便宜",
        "多少",
        "现货",
        "平替",
        "组合"
    );

    private static List<String> extractSearchTerms(String query, String categoryCode) {
        Set<String> terms = new LinkedHashSet<>();
        if (categoryCode != null && !categoryCode.isBlank()) {
            String cat = categoryCode.trim().toLowerCase(Locale.ROOT);
            if (cat.length() >= 2 && cat.length() <= 20 && cat.matches("[\\p{L}\\p{N}_-]+")) {
                terms.add(cat);
            }
        }
        if (query != null && !query.isBlank()) {
            String qLower = query.toLowerCase(Locale.ROOT);
            String cleaned = SEARCH_CLAUSE_SPLIT_RE.matcher(SEARCH_FILLER_RE.matcher(query.trim()).replaceAll(" ")).replaceAll(" ");
            List<String> rawTokens = new ArrayList<>();
            Matcher m = TOKEN_RE.matcher(cleaned);
            while (m.find()) {
                String tok = m.group().toLowerCase(Locale.ROOT);
                if (!tok.matches("\\d+") && !SEARCH_STOP_TERMS.contains(tok)) {
                    rawTokens.add(tok);
                }
            }
            if (rawTokens.isEmpty()) {
                Matcher fallback = TOKEN_RE.matcher(query.trim());
                while (fallback.find()) {
                    String tok = fallback.group().toLowerCase(Locale.ROOT);
                    if (!tok.matches("\\d+") && !SEARCH_STOP_TERMS.contains(tok)) {
                        rawTokens.add(tok);
                    }
                }
            }
            // 优先保留最多 3 个 2..4 字精准商品词，为多品类类目锚点预留槽位（总词数上限 8）
            for (String tok : rawTokens) {
                if (terms.size() >= 3) break;
                if (tok.length() >= 2 && tok.length() <= 4 && tok.matches("[\\p{L}\\p{N}_-]+")) {
                    terms.add(tok);
                }
            }
            // 按用户提及的多品类意图注入核心类目与锚点词，确保单次 SQL 即可同时召回饮品、零食/夜宵、鲜果等全部请求品类
            if (qLower.contains("美式") || qLower.contains("咖啡") || qLower.contains("拿铁") || qLower.contains("冷萃")) {
                for (String syn : List.of("美式", "drink")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (qLower.contains("茶") || qLower.contains("饮品") || qLower.contains("饮料") || qLower.contains("冰饮") || qLower.contains("无糖")) {
                for (String syn : List.of("乌龙", "drink")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (
                qLower.contains("夜宵") ||
                qLower.contains("宵夜") ||
                qLower.contains("泡面") ||
                qLower.contains("方便面") ||
                qLower.contains("牛肉面") ||
                qLower.contains("拉面")
            ) {
                for (String syn : List.of("泡面", "food")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (qLower.contains("零食") || qLower.contains("零嘴") || qLower.contains("小食") || qLower.contains("小吃") || qLower.contains("解馋")) {
                for (String syn : List.of("零食", "food")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (qLower.contains("水果") || qLower.contains("果切") || qLower.contains("鲜果") || qLower.contains("脐橙") || qLower.contains("酸奶")) {
                for (String syn : List.of("水果", "fruit")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (qLower.contains("文具") || qLower.contains("笔记本") || qLower.contains("荧光笔")) {
                for (String syn : List.of("stationery", "考试笔", "笔记本")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            if (qLower.contains("日用") || qLower.contains("湿巾") || qLower.contains("抽纸") || qLower.contains("纸巾")) {
                for (String syn : List.of("daily", "抽纸", "湿巾")) {
                    if (terms.size() < 8) terms.add(syn);
                }
            }
            for (String tok : rawTokens) {
                if (terms.size() >= 8) break;
                if (tok.length() >= 2 && tok.length() <= 20 && tok.matches("[\\p{L}\\p{N}_-]+")) {
                    terms.add(tok);
                }
            }
            // 中文三字及以上复合词切分双字词，严守 CatalogService 长度>=2 与总数<=8 契约
            for (String tok : rawTokens) {
                if (terms.size() >= 8) break;
                if (tok.length() >= 3 && tok.codePointAt(0) >= 0x3400) {
                    for (int i = 0; i <= tok.length() - 2 && terms.size() < 8; i++) {
                        String gram = tok.substring(i, i + 2);
                        if (!SEARCH_STOP_TERMS.contains(gram)) {
                            terms.add(gram);
                        }
                    }
                }
            }
        }
        return List.copyOf(terms);
    }

    private static List<String> extractPolicyTerms(String query) {
        Set<String> terms = new LinkedHashSet<>();
        if (query != null && !query.isBlank()) {
            Matcher m = TOKEN_RE.matcher(query.trim());
            while (m.find() && terms.size() < 32) {
                String tok = m.group().toLowerCase(Locale.ROOT);
                terms.add(tok);
                if (tok.length() >= 3 && tok.codePointAt(0) >= 0x3400) {
                    for (int i = 0; i <= tok.length() - 2 && terms.size() < 32; i++) {
                        terms.add(tok.substring(i, i + 2));
                    }
                }
            }
        }
        return List.copyOf(terms);
    }

    private static double lexicalScore(String text, List<String> terms) {
        if (text == null || text.isBlank() || terms.isEmpty()) return 0.0;
        String lower = text.toLowerCase(Locale.ROOT);
        double score = 0.0;
        for (String t : terms) {
            if (lower.contains(t)) score += 1.0;
        }
        return score;
    }

    static String extractChunk(String content, int ordinal) {
        String normalized = nullSafe(content).replace("\u0000", "").trim();
        int startPoint = Math.max(0, ordinal) * 620;
        int pointCount = normalized.codePointCount(0, normalized.length());
        if (startPoint >= pointCount) return "";
        int endPoint = Math.min(pointCount, startPoint + 700);
        return normalized.substring(normalized.offsetByCodePoints(0, startPoint), normalized.offsetByCodePoints(0, endPoint));
    }

    static String chunkId(String documentId, int ordinal) {
        try {
            UUID ns = UUID.fromString("6ba7b811-9dad-11d1-80b4-00c04fd430c8");
            byte[] nsBytes = ByteBuffer.allocate(16).putLong(ns.getMostSignificantBits()).putLong(ns.getLeastSignificantBits()).array();
            byte[] name = (documentId + ":" + ordinal).getBytes(StandardCharsets.UTF_8);
            byte[] input = new byte[nsBytes.length + name.length];
            System.arraycopy(nsBytes, 0, input, 0, nsBytes.length);
            System.arraycopy(name, 0, input, nsBytes.length, name.length);
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(input);
            digest[6] = (byte) ((digest[6] & 0x0f) | 0x50);
            digest[8] = (byte) ((digest[8] & 0x3f) | 0x80);
            ByteBuffer bb = ByteBuffer.wrap(digest);
            return new UUID(bb.getLong(), bb.getLong()).toString();
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    static String sha256Hex(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (GeneralSecurityException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static byte[] deriveKey(String capSecret, String serviceKey) {
        String candidate = capSecret != null && !capSecret.isBlank() ? capSecret.trim() : serviceKey != null && !serviceKey.isBlank() ? serviceKey.trim() : "";
        if (!candidate.isEmpty()) {
            try {
                return MessageDigest.getInstance("SHA-256").digest(("campus-draft-sig-v5:" + candidate).getBytes(StandardCharsets.UTF_8));
            } catch (GeneralSecurityException ex) {
                throw new IllegalStateException(ex);
            }
        }
        // 未配置任何签名密钥时使用密码学安全随机 32 字节临时密钥，杜绝空串派生固定公开 HMAC 密钥
        byte[] ephemeral = new byte[32];
        new SecureRandom().nextBytes(ephemeral);
        return ephemeral;
    }

    private static String nullSafe(String s) {
        return s == null ? "" : s;
    }
}
