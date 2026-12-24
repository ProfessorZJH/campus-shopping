package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 强制 Server-Hydrated GenUI 领域权威水合策略：
 * <ul>
 *   <li>严守受控组件白名单，拒绝未知组件与任何脚本/HTML 载荷；</li>
 *   <li>价格、库存、门店、商品图、报价版本、预算余额、提案状态与知识引用一律以 Java/MySQL 实时快照覆写，绝不信任模型输出；</li>
 *   <li>order_status 仅允许 Java 订单直查路径生成，禁止 LLM 触发或伪造。</li>
 * </ul>
 */
public final class GenUiBlockHydrator {

    public static final String COMP_PROPOSAL_CARDS = "proposal_cards";
    public static final String COMP_COMPARE_MATRIX = "compare_matrix";
    public static final String COMP_BUDGET_METER = "budget_meter";
    public static final String COMP_CLARIFY_SELECTOR = "clarify_selector";
    public static final String COMP_ORDER_STATUS = "order_status";
    public static final String COMP_CITATION_CARDS = "citation_cards";
    public static final String COMP_OMEGA_UI = "omega_ui";
    public static final String COMP_INTELLIGENT_UI = "intelligent_ui";

    public static final String PROTOCOL_GENUI_V2 = "genui-v2";
    public static final String PROTOCOL_GENUI_OMEGA_V1 = "genui-omega-v1";
    public static final String PROTOCOL_GENUI_IUI_V1 = "genui-iui-v1";

    public static final int MAX_BLOCKS_PER_MESSAGE = 16;
    public static final int MAX_UI_BLOCKS_PER_MESSAGE = 6;
    public static final int MAX_ITEMS_PER_UI_BLOCK = RecommendationPolicy.MAX_PROPOSAL_SKUS;
    public static final int MAX_OMEGA_SOURCE_CHARS = 16_384;
    public static final int MAX_OMEGA_SOURCE_BYTES = 24_576;
    public static final int MAX_IUI_PROGRAM_BYTES = 131_072;
    private static final int MAX_TITLE_CHARS = 60;
    private static final int MAX_REASON_CHARS = 120;
    private static final int MAX_DIM_CHARS = 24;
    private static final int MAX_BADGE_CHARS = 8;
    private static final int MAX_CHIP_LABEL_CHARS = 48;
    private static final int MAX_CLARIFY_GROUPS = 4;
    private static final int MAX_CLARIFY_OPTIONS = 6;
    private static final String KNOWN_COMPONENTS_REGEX =
        "proposal_cards|compare_matrix|budget_meter|clarify_selector|citation_cards|order_status|omega_ui|intelligent_ui";

    private static final Map<String, String> DEFAULT_CATEGORY_NAMES = Map.of(
        "food",
        "食品饮料",
        "fruit",
        "水果生鲜",
        "stationery",
        "文具图书",
        "daily",
        "日用百货",
        "digital",
        "数码配件",
        "drink",
        "饮品茶水",
        "snack",
        "零食夜宵",
        "beverage",
        "食品饮料"
    );

    private static final Set<String> LLM_ALLOWED_COMPONENTS = Set.of(
        COMP_PROPOSAL_CARDS,
        COMP_COMPARE_MATRIX,
        COMP_BUDGET_METER,
        COMP_CLARIFY_SELECTOR,
        COMP_CITATION_CARDS,
        COMP_OMEGA_UI,
        COMP_INTELLIGENT_UI
    );

    private static final Set<String> ALL_ALLOWED_COMPONENTS = Set.of(
        COMP_PROPOSAL_CARDS,
        COMP_COMPARE_MATRIX,
        COMP_BUDGET_METER,
        COMP_CLARIFY_SELECTOR,
        COMP_ORDER_STATUS,
        COMP_CITATION_CARDS,
        COMP_OMEGA_UI,
        COMP_INTELLIGENT_UI
    );
    private static final Pattern OMEGA_FORBIDDEN_CALL = Pattern.compile(
        "(?i)\\b(?:OrderStatus|order_status|RawHtml|Script|Iframe|SqlQuery|HttpRequest|PaymentModal)\\s*\\(|\\b(?:__proto__|prototype|constructor)\\s*[:=]"
    );

    private static final Pattern DISALLOWED_CONTROL = Pattern.compile("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]");
    private static final Pattern FENCE_BLOCK_LEAK = Pattern.compile(
        "(?s):::(?:ui\\[(?:" + KNOWN_COMPONENTS_REGEX + ")\\]|(?:" + KNOWN_COMPONENTS_REGEX + ")\\b).*?:::"
    );
    private static final Pattern FENCE_UNCLOSED_TAIL_LEAK = Pattern.compile("(?s):::(?:ui\\[)?(?:" + KNOWN_COMPONENTS_REGEX + ")(?:\\])?\\s*\\{[\\s\\S]*$");
    private static final Pattern FENCE_LEAK = Pattern.compile(
        "(?m)^\\s*:::ui\\[[^\\r\\n]*$|^\\s*:::(?:" + KNOWN_COMPONENTS_REGEX + ")\\b[^\\r\\n]*$|^\\s*:::\\s*$"
    );
    private static final Pattern UNSAFE_SCRIPT_OR_HTML = Pattern.compile(
        "(?is)<\\s*/?\\s*(?:script|iframe|object|embed|style|svg|img|a)\\b|javascript:|on\\w+\\s*="
    );
    private static final Pattern OMEGA_UNSAFE_SCRIPT_OR_HTML = Pattern.compile(
        "(?is)<\\s*/?\\s*(?:script|iframe|object|embed|style|svg|img|a|form|input)\\b|javascript:|vbscript:|\\bon(?:click|dblclick|error|load|unload|mouse\\w+|key\\w+|focus|blur|input|change|submit|pointer\\w+|touch\\w+)\\s*=\\s*\\\\?[\"']"
    );
    private static final Pattern BADGE_PRICE_OR_CURRENCY = Pattern.compile(
        "(?i)[¥￥$€£]\\s*\\d*(?:\\.\\d+)?(?:\\s*(?:元|块|毛|角|分|rmb|cny|usd))?|\\d+(?:\\.\\d+)?\\s*(?:元|块|毛|角|分|rmb|cny|usd)"
    );
    private static final Pattern ENTITY_CHIP_PATTERN = Pattern.compile("\\[\\[(sku|cite):([^|\\]\\r\\n]{1,64})\\|([^\\]\\r\\n]{1,80})\\]\\]");

    /** 来自 Java/MySQL 实时快照的商户名称、商品品类与受控结构化属性权威元数据。 */
    public record AuthorityMetadata(
        Map<String, String> merchantNamesByMerchantId,
        Map<String, String> categoryCodesBySku,
        Map<String, String> categoryNamesByCode,
        Map<String, Map<String, String>> attributesBySku
    ) {
        public static final AuthorityMetadata EMPTY = new AuthorityMetadata(Map.of(), Map.of(), Map.of(), Map.of());

        public AuthorityMetadata(
            Map<String, String> merchantNamesByMerchantId,
            Map<String, String> categoryCodesBySku,
            Map<String, String> categoryNamesByCode
        ) {
            this(merchantNamesByMerchantId, categoryCodesBySku, categoryNamesByCode, Map.of());
        }

        public AuthorityMetadata {
            merchantNamesByMerchantId = merchantNamesByMerchantId == null ? Map.of() : Map.copyOf(merchantNamesByMerchantId);
            categoryCodesBySku = categoryCodesBySku == null ? Map.of() : Map.copyOf(categoryCodesBySku);
            categoryNamesByCode = categoryNamesByCode == null ? Map.of() : Map.copyOf(categoryNamesByCode);
            if (attributesBySku == null || attributesBySku.isEmpty()) {
                attributesBySku = Map.of();
            } else {
                Map<String, Map<String, String>> copied = new LinkedHashMap<>();
                for (Map.Entry<String, Map<String, String>> entry : attributesBySku.entrySet()) {
                    if (entry.getKey() != null && !entry.getKey().isBlank() && entry.getValue() != null && !entry.getValue().isEmpty()) {
                        copied.put(entry.getKey(), Map.copyOf(entry.getValue()));
                    }
                }
                attributesBySku = Collections.unmodifiableMap(copied);
            }
        }

        Map<String, String> resolveAttributes(String skuId) {
            if (skuId == null || skuId.isBlank()) return Map.of();
            Map<String, String> raw = attributesBySku.get(skuId);
            return raw == null ? Map.of() : raw;
        }

        String resolveMerchantName(String merchantId) {
            if (merchantId == null || merchantId.isBlank()) return "";
            return sanitizeCopy(merchantNamesByMerchantId.get(merchantId), 60, "");
        }

        String resolveCategoryCode(String skuId) {
            if (skuId == null || skuId.isBlank()) return "";
            String raw = categoryCodesBySku.get(skuId);
            if (raw == null || raw.isBlank()) return "";
            String trimmed = raw.strip();
            if (trimmed.length() > 32 || !trimmed.matches("[A-Za-z0-9_\\-]+")) return "";
            return trimmed;
        }

        String resolveCategoryName(String categoryCode) {
            if (categoryCode == null || categoryCode.isBlank()) return "";
            String fromLive = categoryNamesByCode.get(categoryCode);
            if (fromLive != null && !fromLive.isBlank()) {
                return sanitizeCopy(fromLive, 32, "");
            }
            String fallback = DEFAULT_CATEGORY_NAMES.get(categoryCode.toLowerCase(Locale.ROOT));
            return fallback == null ? "" : fallback;
        }
    }

    private GenUiBlockHydrator() {}

    public static boolean isAllowedLlmComponent(String component) {
        return component != null && LLM_ALLOWED_COMPONENTS.contains(component.trim());
    }

    public static boolean isAllowedComponent(String component) {
        return component != null && ALL_ALLOWED_COMPONENTS.contains(component.trim());
    }

    /**
     * 对流式或终态中的单个 LLM UI 草稿块执行服务端实时权威水合。
     * 若草稿引用了无效/下架/缺货 SKU 或无法满足最小组件前提，返回 Optional.empty() 以便前端静默丢弃骨架。
     */
    public static Optional<MessageBlockVO> hydrateDraftUiBlock(
        String blockId,
        String rawComponent,
        Map<String, Object> draftProps,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        ProposalVO committedProposal,
        boolean commitReady,
        boolean sameStoreUnavailable
    ) {
        return hydrateDraftUiBlock(
            blockId,
            rawComponent,
            draftProps,
            liveQuotesBySku,
            liveAvailableBySku,
            defaultVerifiedItems,
            budgetMaxCent,
            verifiedCitations,
            committedProposal,
            commitReady,
            sameStoreUnavailable,
            AuthorityMetadata.EMPTY
        );
    }

    /**
     * 对流式或终态中的单个 LLM UI 草稿块执行服务端实时权威水合（附带商户名与品类元数据）。
     * 若草稿引用了无效/下架/缺货 SKU 或无法满足最小组件前提，返回 Optional.empty() 以便前端静默丢弃骨架。
     */
    public static Optional<MessageBlockVO> hydrateDraftUiBlock(
        String blockId,
        String rawComponent,
        Map<String, Object> draftProps,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        ProposalVO committedProposal,
        boolean commitReady,
        boolean sameStoreUnavailable,
        AuthorityMetadata metadata
    ) {
        if (!isAllowedLlmComponent(rawComponent)) {
            return Optional.empty();
        }
        String component = rawComponent.trim();
        String safeId = sanitizeId(blockId, "blk-ui");
        Map<String, Object> safeDraft = draftProps == null ? Map.of() : draftProps;
        AuthorityMetadata safeMeta = metadata == null ? AuthorityMetadata.EMPTY : metadata;

        return switch (component) {
            case COMP_PROPOSAL_CARDS -> hydrateProposalCards(
                safeId,
                safeDraft,
                liveQuotesBySku,
                liveAvailableBySku,
                defaultVerifiedItems,
                budgetMaxCent,
                committedProposal,
                commitReady,
                sameStoreUnavailable,
                false,
                safeMeta,
                Map.of()
            );
            case COMP_COMPARE_MATRIX -> hydrateCompareMatrix(
                safeId,
                safeDraft,
                liveQuotesBySku,
                liveAvailableBySku,
                defaultVerifiedItems,
                budgetMaxCent,
                safeMeta,
                Map.of()
            );
            case COMP_BUDGET_METER -> hydrateBudgetMeter(safeId, safeDraft, liveQuotesBySku, liveAvailableBySku, defaultVerifiedItems, budgetMaxCent, false);
            case COMP_CLARIFY_SELECTOR -> hydrateClarifySelector(safeId, safeDraft);
            case COMP_CITATION_CARDS -> hydrateCitationCards(safeId, safeDraft, verifiedCitations);
            case COMP_OMEGA_UI -> hydrateOmegaUiBlock(
                safeId,
                safeDraft,
                liveQuotesBySku,
                liveAvailableBySku,
                defaultVerifiedItems,
                budgetMaxCent,
                verifiedCitations,
                committedProposal,
                commitReady,
                sameStoreUnavailable,
                safeMeta
            );
            case COMP_INTELLIGENT_UI -> hydrateIntelligentUiBlock(
                safeId,
                safeDraft,
                liveQuotesBySku,
                liveAvailableBySku,
                defaultVerifiedItems,
                budgetMaxCent,
                verifiedCitations,
                committedProposal,
                commitReady,
                sameStoreUnavailable,
                safeMeta
            );
            default -> Optional.empty();
        };
    }

    /**
     * 终态权威块组装（向后兼容 10 参重载）。
     */
    public static List<MessageBlockVO> buildFinalAuthorityBlocks(
        List<MessageBlockVO> rawBlocks,
        String safeAnswerText,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> verifiedItems,
        ProposalVO committedProposal,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        boolean sameStoreUnavailable,
        boolean shouldSuggestClarify
    ) {
        return buildFinalAuthorityBlocks(
            rawBlocks,
            safeAnswerText,
            liveQuotesBySku,
            liveAvailableBySku,
            verifiedItems,
            committedProposal,
            budgetMaxCent,
            verifiedCitations,
            sameStoreUnavailable,
            shouldSuggestClarify,
            AuthorityMetadata.EMPTY
        );
    }

    /**
     * 终态权威块组装：
     * 1) 对模型穿插输出的块逐一以最终核验事实（报价/库存/商户名/品类/提案 ID/权限引用）重新水合；
     * 2) 剥离任何残留围栏指令，校验并净化内联实体芯片 [[sku:ID|Label]] 与 [[cite:ID|Label]]，禁止伪造组件与幻觉 SKU；
     * 3) 若模型降级、未输出 UI 指令或遗漏可加购提案卡，确定性补齐标准穿插块，确保体验不退化。
     */
    public static List<MessageBlockVO> buildFinalAuthorityBlocks(
        List<MessageBlockVO> rawBlocks,
        String safeAnswerText,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> verifiedItems,
        ProposalVO committedProposal,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        boolean sameStoreUnavailable,
        boolean shouldSuggestClarify,
        AuthorityMetadata metadata
    ) {
        List<MessageBlockVO> result = new ArrayList<>();
        List<ProposalItemVO> safeItems = verifiedItems == null ? List.of() : verifiedItems;
        List<ProposalItemVO> authoritativeItems =
            committedProposal != null && committedProposal.items() != null && !committedProposal.items().isEmpty() ? committedProposal.items() : safeItems;
        List<AiCitationVO> safeCitations = verifiedCitations == null ? List.of() : verifiedCitations;
        Map<String, ProposalItemVO> effectiveQuotes = buildEffectiveQuoteMap(liveQuotesBySku, authoritativeItems);
        Map<String, Long> effectiveAvail = buildEffectiveAvailableMap(liveAvailableBySku, authoritativeItems);
        AuthorityMetadata safeMeta = metadata == null ? AuthorityMetadata.EMPTY : metadata;
        Set<String> authorizedSkuIds = effectiveQuotes.keySet();
        Set<String> authorizedDocIds = extractCitationDocIds(safeCitations);
        Map<String, String> sharedBadgesBySku = collectSanitizedBadges(rawBlocks);

        boolean hasProposalCards = false;
        boolean hasCitationCards = false;
        boolean hasBudgetMeter = false;
        boolean hasClarify = false;
        int uiCount = 0;

        if (rawBlocks != null && !rawBlocks.isEmpty()) {
            for (MessageBlockVO block : rawBlocks) {
                if (block == null || result.size() >= MAX_BLOCKS_PER_MESSAGE) break;
                if (block.isMarkdown()) {
                    String cleaned = sanitizeMarkdownText(block.text(), authorizedSkuIds, authorizedDocIds);
                    if (!cleaned.isBlank() && ShoppingAnswerPolicy.isSafeNaturalAnswer(cleaned)) {
                        result.add(MessageBlockVO.markdown(sanitizeId(block.id(), "blk-md-" + result.size()), cleaned));
                    }
                } else if (block.isUi() && uiCount < MAX_UI_BLOCKS_PER_MESSAGE) {
                    if (COMP_ORDER_STATUS.equals(block.component())) {
                        continue;
                    }
                    // 无服务端核验推荐条目时，禁止把模型草稿渲染成可交互的提案卡或预算条，杜绝非导购轮次出现误导卡片。
                    if (authoritativeItems.isEmpty() && (COMP_PROPOSAL_CARDS.equals(block.component()) || COMP_BUDGET_METER.equals(block.component()))) {
                        continue;
                    }
                    Optional<MessageBlockVO> hydrated;
                    if (COMP_PROPOSAL_CARDS.equals(block.component())) {
                        hydrated = hydrateProposalCards(
                            sanitizeId(block.id(), "blk-ui"),
                            block.props() == null ? Map.of() : block.props(),
                            effectiveQuotes,
                            effectiveAvail,
                            authoritativeItems,
                            budgetMaxCent,
                            committedProposal,
                            committedProposal != null,
                            sameStoreUnavailable,
                            true,
                            safeMeta,
                            sharedBadgesBySku
                        );
                    } else if (COMP_COMPARE_MATRIX.equals(block.component())) {
                        hydrated = hydrateCompareMatrix(
                            sanitizeId(block.id(), "blk-ui"),
                            block.props() == null ? Map.of() : block.props(),
                            effectiveQuotes,
                            effectiveAvail,
                            authoritativeItems,
                            budgetMaxCent,
                            safeMeta,
                            sharedBadgesBySku
                        );
                    } else if (COMP_BUDGET_METER.equals(block.component())) {
                        hydrated = hydrateBudgetMeter(
                            sanitizeId(block.id(), "blk-ui"),
                            block.props() == null ? Map.of() : block.props(),
                            effectiveQuotes,
                            effectiveAvail,
                            authoritativeItems,
                            budgetMaxCent,
                            true
                        );
                    } else {
                        hydrated = hydrateDraftUiBlock(
                            block.id(),
                            block.component(),
                            block.props(),
                            effectiveQuotes,
                            effectiveAvail,
                            authoritativeItems,
                            budgetMaxCent,
                            safeCitations,
                            committedProposal,
                            committedProposal != null,
                            sameStoreUnavailable,
                            safeMeta
                        );
                    }
                    if (hydrated.isPresent()) {
                        MessageBlockVO ok = hydrated.get();
                        result.add(ok);
                        uiCount++;
                        if (COMP_PROPOSAL_CARDS.equals(ok.component())) hasProposalCards = true;
                        else if (COMP_OMEGA_UI.equals(ok.component()) || COMP_INTELLIGENT_UI.equals(ok.component())) {
                            hasProposalCards = true;
                            hasBudgetMeter = true;
                            if (!safeCitations.isEmpty()) hasCitationCards = true;
                        } else if (COMP_CITATION_CARDS.equals(ok.component())) hasCitationCards = true;
                        else if (COMP_BUDGET_METER.equals(ok.component())) hasBudgetMeter = true;
                        else if (COMP_CLARIFY_SELECTOR.equals(ok.component())) hasClarify = true;
                    }
                }
            }
        }

        boolean hasIntelligentUi = result.stream().anyMatch(b -> b != null && b.isUi() && COMP_INTELLIGENT_UI.equals(b.component()));
        // 若模型原始块中没有任何有效 markdown（且不包含已自带完整图文叙事流的 intelligent_ui 块），用终态安全正文兜底为首个 markdown 块。
        boolean hasAnyMarkdown = result.stream().anyMatch(MessageBlockVO::isMarkdown);
        String cleanedFallback = sanitizeMarkdownText(safeAnswerText, authorizedSkuIds, authorizedDocIds);
        if (!hasAnyMarkdown && !hasIntelligentUi && !cleanedFallback.isBlank()) {
            result.add(0, MessageBlockVO.markdown("blk-md-0", cleanedFallback));
        }

        // 确定性补齐：若存在预算且有核验商品，但模型未插入预算条，在提案卡前补齐（仅当当前无任何 UI 块时自动插在文案后）。
        if (!hasBudgetMeter && budgetMaxCent != null && budgetMaxCent > 0 && !authoritativeItems.isEmpty() && uiCount < MAX_UI_BLOCKS_PER_MESSAGE) {
            Optional<MessageBlockVO> meter = hydrateBudgetMeter(
                "blk-ui-budget",
                Map.of("title", "实时预算核验"),
                effectiveQuotes,
                effectiveAvail,
                authoritativeItems,
                budgetMaxCent,
                true
            );
            if (meter.isPresent()) {
                result.add(meter.get());
                uiCount++;
                hasBudgetMeter = true;
            }
        }

        // 确定性补齐：只要本轮存在服务端核验通过的推荐提案，就必须有可交互的 proposal_cards。
        if (!hasProposalCards && !authoritativeItems.isEmpty() && uiCount < MAX_UI_BLOCKS_PER_MESSAGE) {
            Optional<MessageBlockVO> cards = hydrateProposalCards(
                "blk-ui-proposal",
                Map.of("title", "已核验校内现货方案"),
                effectiveQuotes,
                effectiveAvail,
                authoritativeItems,
                budgetMaxCent,
                committedProposal,
                committedProposal != null,
                sameStoreUnavailable,
                true,
                safeMeta,
                sharedBadgesBySku
            );
            if (cards.isPresent()) {
                result.add(cards.get());
                uiCount++;
            }
        }

        // 确定性补齐：无推荐且需要澄清时插入需求微调选择器。
        if (!hasClarify && authoritativeItems.isEmpty() && shouldSuggestClarify && uiCount < MAX_UI_BLOCKS_PER_MESSAGE) {
            Optional<MessageBlockVO> clarify = hydrateClarifySelector("blk-ui-clarify", Map.of());
            if (clarify.isPresent()) {
                result.add(clarify.get());
                uiCount++;
            }
        }

        // 确定性补齐：存在授权知识引用且尚未展示引用卡时追加。
        if (!hasCitationCards && !safeCitations.isEmpty() && uiCount < MAX_UI_BLOCKS_PER_MESSAGE) {
            Optional<MessageBlockVO> cites = hydrateCitationCards("blk-ui-citations", Map.of(), safeCitations);
            if (cites.isPresent()) {
                result.add(cites.get());
            }
        }

        return List.copyOf(result);
    }

    /** Java 订单直查路径专用权威块构造方法（LLM 不可触发）。 */
    public static List<MessageBlockVO> buildOrderStatusBlocks(String summaryMarkdown, List<Map<String, Object>> safeOrders) {
        List<MessageBlockVO> blocks = new ArrayList<>(2);
        String text = summaryMarkdown == null ? "" : summaryMarkdown.trim();
        if (!text.isEmpty()) {
            blocks.add(MessageBlockVO.markdown("blk-md-0", text));
        }
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", "我的校内自提进度");
        props.put("orders", safeOrders == null ? List.of() : List.copyOf(safeOrders));
        blocks.add(MessageBlockVO.ui("blk-ui-orders", COMP_ORDER_STATUS, props));
        return List.copyOf(blocks);
    }

    /** 将 blocks[] 投影为干净的纯文本（用于 ai_message.content、历史上下文及旧端兼容），绝不含 fenced UI 指令。 */
    public static String extractPlainText(List<MessageBlockVO> blocks, String fallback) {
        if (blocks != null && !blocks.isEmpty()) {
            StringBuilder sb = new StringBuilder();
            for (MessageBlockVO block : blocks) {
                if (block != null && block.isMarkdown()) {
                    String cleaned = stripFenceArtifacts(block.text());
                    if (!cleaned.isBlank()) {
                        if (!sb.isEmpty()) sb.append("\n\n");
                        sb.append(cleaned);
                    }
                }
            }
            if (!sb.isEmpty()) return sb.toString();
        }
        return stripFenceArtifacts(fallback == null ? "" : fallback);
    }

    /** 将已落库提案元数据与权威条目（items/itemCount/totalCent/proposalId/status/expiresAt/COMMITTED）强对齐到 proposal_cards 与 budget_meter 块。 */
    public static List<MessageBlockVO> bindCommittedProposal(List<MessageBlockVO> blocks, ProposalVO proposal) {
        if (blocks == null || blocks.isEmpty() || proposal == null) return blocks == null ? List.of() : blocks;
        List<ProposalItemVO> committedItems = proposal.items() == null ? List.of() : proposal.items();
        List<MessageBlockVO> updated = new ArrayList<>(blocks.size());
        boolean changed = false;
        for (MessageBlockVO block : blocks) {
            if (block != null && block.isUi() && COMP_PROPOSAL_CARDS.equals(block.component())) {
                if (committedItems.isEmpty()) {
                    changed = true;
                    continue;
                }
                List<ProposalItemVO> aligned = alignCommittedItems(committedItems, block.props());
                Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                nextProps.put("items", toCommittedAuthorityItemViews(aligned, block.props(), blocks));
                nextProps.put("itemCount", aligned.size());
                nextProps.put("totalCent", computeTotalCent(aligned));
                nextProps.put("proposalId", proposal.id());
                nextProps.put("proposalStatus", proposal.status());
                nextProps.put("expiresAt", proposal.expiresAt() == null ? null : proposal.expiresAt().toString());
                nextProps.put("commitReady", true);
                nextProps.put("verificationStage", "COMMITTED");
                updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                changed = true;
            } else if (block != null && block.isUi() && (COMP_OMEGA_UI.equals(block.component()) || COMP_INTELLIGENT_UI.equals(block.component()))) {
                Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                Map<String, Object> nextAuth = copyOmegaAuthorityMap(block.props().get("authority"));
                nextAuth.put("proposalId", proposal.id());
                nextAuth.put("proposalRevision", buildProposalRevision(proposal));
                nextAuth.put("proposalStatus", proposal.status());
                nextAuth.put("expiresAt", proposal.expiresAt() == null ? null : proposal.expiresAt().toString());
                nextAuth.put("commitReady", true);
                nextAuth.put("verificationStage", "COMMITTED");
                if (!committedItems.isEmpty()) {
                    List<String> committedSkuList = committedItems.stream().map(ProposalItemVO::skuId).distinct().toList();
                    if (COMP_INTELLIGENT_UI.equals(block.component())) {
                        // Preserve initial defaultSkuIds (solver picks) separately from full confirmable selectableSkuIds
                        nextAuth.put("selectableSkuIds", committedSkuList);
                        if (!(nextAuth.get("defaultSkuIds") instanceof List<?> existingDefaults) || existingDefaults.isEmpty()) {
                            nextAuth.put("defaultSkuIds", committedSkuList);
                        }
                    } else {
                        nextAuth.put("defaultSkuIds", committedSkuList);
                    }
                    nextAuth.put("proposalQuantities", buildProposalQuantitiesMap(committedItems));
                    overlayOmegaAuthorityItems(nextAuth, committedItems);
                }
                nextProps.put("streaming", false);
                nextProps.put("commitReady", true);
                nextProps.put("authority", Collections.unmodifiableMap(nextAuth));
                updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                changed = true;
            } else if (block != null && block.isUi() && COMP_BUDGET_METER.equals(block.component()) && !committedItems.isEmpty()) {
                Object rawBudget = block.props().get("budgetMaxCent");
                if (rawBudget instanceof Number num && num.longValue() > 0L) {
                    long budgetMaxCent = num.longValue();
                    long selectedCent = computeTotalCent(committedItems);
                    long remainingCent = budgetMaxCent - selectedCent;
                    int ratio = (int) Math.min(100L, Math.round((selectedCent * 100.0) / budgetMaxCent));
                    Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                    nextProps.put("budgetMaxCent", budgetMaxCent);
                    nextProps.put("selectedCent", selectedCent);
                    nextProps.put("remainingCent", remainingCent);
                    nextProps.put("ratio", ratio);
                    nextProps.put("overBudget", selectedCent > budgetMaxCent);
                    nextProps.put("itemCount", committedItems.size());
                    nextProps.put("items", toBudgetBreakdown(committedItems));
                    updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                    changed = true;
                } else {
                    updated.add(block);
                }
            } else {
                updated.add(block);
            }
        }
        return changed ? List.copyOf(updated) : blocks;
    }

    /** 读取历史消息时用最新数据库提案状态（PENDING/CONFIRMED/REJECTED/EXPIRED）及实际确认勾选的 SKU/数量覆写持久化 proposal_cards 块。 */
    public static List<MessageBlockVO> reconcileProposalBlocks(List<MessageBlockVO> blocks, Map<String, ProposalVO> proposalsById, Instant now) {
        if (blocks == null || blocks.isEmpty() || proposalsById == null || proposalsById.isEmpty()) {
            return blocks == null ? List.of() : blocks;
        }
        List<ProposalItemVO> messageConfirmedItems = null;
        for (MessageBlockVO block : blocks) {
            if (block != null && block.isUi() && COMP_PROPOSAL_CARDS.equals(block.component())) {
                String proposalId = asString(block.props().get("proposalId"));
                ProposalVO live = proposalId.isEmpty() ? null : proposalsById.get(proposalId);
                if (live != null && "CONFIRMED".equals(live.status())) {
                    Optional<List<ProposalItemVO>> resolved = ProposalAggregate.resolveConfirmedItems(live);
                    if (resolved.isPresent() && !resolved.get().isEmpty()) {
                        messageConfirmedItems = alignCommittedItems(resolved.get(), block.props());
                        break;
                    }
                }
            }
        }

        List<MessageBlockVO> updated = new ArrayList<>(blocks.size());
        boolean changed = false;
        for (MessageBlockVO block : blocks) {
            if (block != null && block.isUi() && COMP_PROPOSAL_CARDS.equals(block.component())) {
                String proposalId = asString(block.props().get("proposalId"));
                ProposalVO live = proposalId.isEmpty() ? null : proposalsById.get(proposalId);
                if (live != null) {
                    String effectiveStatus = live.status();
                    if ("PENDING".equals(effectiveStatus) && live.expiresAt() != null && now != null && !now.isBefore(live.expiresAt())) {
                        effectiveStatus = "EXPIRED";
                    }
                    Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                    if ("CONFIRMED".equals(effectiveStatus)) {
                        Optional<List<ProposalItemVO>> confirmedOpt = ProposalAggregate.resolveConfirmedItems(live);
                        if (confirmedOpt.isPresent() && !confirmedOpt.get().isEmpty()) {
                            List<ProposalItemVO> aligned = alignCommittedItems(confirmedOpt.get(), block.props());
                            nextProps.put("items", toCommittedAuthorityItemViews(aligned, block.props(), blocks));
                            nextProps.put("itemCount", aligned.size());
                            nextProps.put("totalCent", computeTotalCent(aligned));
                            nextProps.put("confirmedSkuIds", aligned.stream().map(ProposalItemVO::skuId).toList());
                        }
                    }
                    nextProps.put("proposalId", live.id());
                    nextProps.put("proposalStatus", effectiveStatus);
                    nextProps.put("expiresAt", live.expiresAt() == null ? null : live.expiresAt().toString());
                    nextProps.put("commitReady", true);
                    nextProps.put("verificationStage", "COMMITTED");
                    updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                    changed = true;
                    continue;
                }
            } else if (block != null && block.isUi() && (COMP_OMEGA_UI.equals(block.component()) || COMP_INTELLIGENT_UI.equals(block.component()))) {
                Map<String, Object> authMap = copyOmegaAuthorityMap(block.props().get("authority"));
                String proposalId = asString(authMap.get("proposalId"));
                ProposalVO live = proposalId.isEmpty() ? null : proposalsById.get(proposalId);
                if (live != null) {
                    String effectiveStatus = live.status();
                    if ("PENDING".equals(effectiveStatus) && live.expiresAt() != null && now != null && !now.isBefore(live.expiresAt())) {
                        effectiveStatus = "EXPIRED";
                    }
                    authMap.put("proposalId", live.id());
                    authMap.put("proposalRevision", buildProposalRevision(live));
                    authMap.put("proposalStatus", effectiveStatus);
                    authMap.put("expiresAt", live.expiresAt() == null ? null : live.expiresAt().toString());
                    authMap.put("commitReady", true);
                    authMap.put("verificationStage", "COMMITTED");
                    if (live.items() != null && !live.items().isEmpty()) {
                        List<String> liveSkuList = live.items().stream().map(ProposalItemVO::skuId).distinct().toList();
                        if (COMP_INTELLIGENT_UI.equals(block.component())) {
                            authMap.put("selectableSkuIds", liveSkuList);
                            if (!(authMap.get("defaultSkuIds") instanceof List<?> existingDefaults) || existingDefaults.isEmpty()) {
                                authMap.put("defaultSkuIds", liveSkuList);
                            }
                        } else {
                            authMap.put("defaultSkuIds", liveSkuList);
                        }
                        authMap.put("proposalQuantities", buildProposalQuantitiesMap(live.items()));
                    }
                    if ("CONFIRMED".equals(effectiveStatus)) {
                        Optional<List<ProposalItemVO>> confirmedOpt = ProposalAggregate.resolveConfirmedItems(live);
                        if (confirmedOpt.isPresent() && !confirmedOpt.get().isEmpty()) {
                            overlayOmegaAuthorityItems(authMap, confirmedOpt.get());
                            authMap.put("confirmedSkuIds", confirmedOpt.get().stream().map(ProposalItemVO::skuId).toList());
                        }
                    }
                    Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                    nextProps.put("streaming", false);
                    nextProps.put("commitReady", true);
                    nextProps.put("authority", Collections.unmodifiableMap(authMap));
                    updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                    changed = true;
                    continue;
                }
            } else if (
                block != null &&
                block.isUi() &&
                COMP_BUDGET_METER.equals(block.component()) &&
                messageConfirmedItems != null &&
                !messageConfirmedItems.isEmpty()
            ) {
                Object rawBudget = block.props().get("budgetMaxCent");
                if (rawBudget instanceof Number num && num.longValue() > 0L) {
                    long budgetMaxCent = num.longValue();
                    long selectedCent = computeTotalCent(messageConfirmedItems);
                    long remainingCent = budgetMaxCent - selectedCent;
                    int ratio = (int) Math.min(100L, Math.round((selectedCent * 100.0) / budgetMaxCent));
                    Map<String, Object> nextProps = new LinkedHashMap<>(block.props());
                    nextProps.put("budgetMaxCent", budgetMaxCent);
                    nextProps.put("selectedCent", selectedCent);
                    nextProps.put("remainingCent", remainingCent);
                    nextProps.put("ratio", ratio);
                    nextProps.put("overBudget", selectedCent > budgetMaxCent);
                    nextProps.put("itemCount", messageConfirmedItems.size());
                    nextProps.put("items", toBudgetBreakdown(messageConfirmedItems));
                    updated.add(MessageBlockVO.ui(block.id(), block.component(), nextProps));
                    changed = true;
                    continue;
                }
            }
            updated.add(block);
        }
        return changed ? List.copyOf(updated) : blocks;
    }

    /** 剥离可能残留在模型文本中的 :::ui[...] 及裸 :::proposal_cards / :::citation_cards 等围栏指令，确保原始 JSON 绝不穿透到文本层。 */
    public static String stripFenceArtifacts(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        String cleaned = FENCE_BLOCK_LEAK.matcher(raw).replaceAll("");
        cleaned = FENCE_UNCLOSED_TAIL_LEAK.matcher(cleaned).replaceAll("");
        cleaned = FENCE_LEAK.matcher(cleaned).replaceAll("");
        cleaned = cleaned.replaceAll("\\n{3,}", "\n\n").trim();
        return cleaned;
    }

    /**
     * 净化 Markdown 文本并执行服务端内联实体芯片校验：
     * - 仅允许 ID 存在于实时授权 SKU（liveQuotesBySku）或授权知识引用（verifiedCitations）中的 [[sku:ID|Label]] / [[cite:ID|Label]]；
     * - 未授权或幻觉 ID 一律退化为纯文本 Label，绝不渲染成可交互芯片。
     */
    public static String sanitizeMarkdownText(String raw, Set<String> authorizedSkuIds, Set<String> authorizedDocIds) {
        String stripped = stripFenceArtifacts(raw);
        if (stripped.isEmpty() || !stripped.contains("[[")) {
            return stripped;
        }
        Matcher matcher = ENTITY_CHIP_PATTERN.matcher(stripped);
        StringBuffer sb = new StringBuffer(stripped.length());
        while (matcher.find()) {
            String kind = matcher.group(1);
            String rawId = matcher.group(2) == null ? "" : matcher.group(2).trim();
            String rawLabel = matcher.group(3) == null ? "" : matcher.group(3);
            String cleanLabel = sanitizeChipLabel(rawLabel);
            boolean validId = !rawId.isEmpty() && rawId.length() <= 64 && rawId.matches("[A-Za-z0-9_.:-]+");
            boolean authorized =
                validId &&
                (("sku".equals(kind) && authorizedSkuIds != null && authorizedSkuIds.contains(rawId)) ||
                    ("cite".equals(kind) && authorizedDocIds != null && authorizedDocIds.contains(rawId)));
            String replacement;
            if (cleanLabel.isEmpty()) {
                replacement = "";
            } else if (authorized) {
                replacement = "[[" + kind + ":" + rawId + "|" + cleanLabel + "]]";
            } else {
                replacement = cleanLabel;
            }
            matcher.appendReplacement(sb, Matcher.quoteReplacement(replacement));
        }
        matcher.appendTail(sb);
        return sb.toString().replaceAll("\\n{3,}", "\n\n").trim();
    }

    /** 清理单条历史/草稿文案，剔除控制字符与潜在 HTML/脚本片段。 */
    public static String sanitizeCopy(String raw, int maxChars, String fallback) {
        if (raw == null) return fallback;
        String cleaned = DISALLOWED_CONTROL.matcher(raw).replaceAll("").replace('\r', ' ').replace('\n', ' ').trim();
        if (cleaned.isEmpty() || UNSAFE_SCRIPT_OR_HTML.matcher(cleaned).find()) {
            return fallback;
        }
        if (cleaned.length() > maxChars) {
            cleaned = cleaned.substring(0, maxChars);
        }
        return cleaned;
    }

    /** 净化 LLM 提供的短权衡标签（<= 8 字，剥离价格/货币/HTML/控制字符），杜绝模型在徽章中偷渡幻觉报价。 */
    public static String sanitizeBadge(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String cleaned = DISALLOWED_CONTROL.matcher(raw).replaceAll("").replace('\r', ' ').replace('\n', ' ').trim();
        if (cleaned.isEmpty() || UNSAFE_SCRIPT_OR_HTML.matcher(cleaned).find()) {
            return "";
        }
        cleaned = BADGE_PRICE_OR_CURRENCY.matcher(cleaned).replaceAll("").replaceAll("[<>\\[\\]|]+", "").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return "";
        return cleaned.length() > MAX_BADGE_CHARS ? cleaned.substring(0, MAX_BADGE_CHARS) : cleaned;
    }

    private static String sanitizeChipLabel(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String cleaned = DISALLOWED_CONTROL.matcher(raw).replaceAll("").replace('\r', ' ').replace('\n', ' ').trim();
        if (cleaned.isEmpty() || UNSAFE_SCRIPT_OR_HTML.matcher(cleaned).find()) {
            return "";
        }
        cleaned = cleaned.replaceAll("[<>\\[\\]|]+", "").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty()) return "";
        return cleaned.length() > MAX_CHIP_LABEL_CHARS ? cleaned.substring(0, MAX_CHIP_LABEL_CHARS) : cleaned;
    }

    private static String formatStockText(Long available) {
        if (available == null || available <= 0L) return "";
        return available >= 10L ? "现货充足" : "仅剩 " + available + " 件";
    }

    private static String formatPriceYuan(long priceCent) {
        return String.format(Locale.ROOT, "¥%.2f", priceCent / 100.0);
    }

    private static Optional<MessageBlockVO> hydrateProposalCards(
        String blockId,
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        ProposalVO committedProposal,
        boolean commitReady,
        boolean sameStoreUnavailable,
        boolean strictAuthoritative,
        AuthorityMetadata metadata,
        Map<String, String> sharedBadgesBySku
    ) {
        List<ProposalItemVO> authoritativeItems =
            committedProposal != null && committedProposal.items() != null && !committedProposal.items().isEmpty()
                ? committedProposal.items()
                : defaultVerifiedItems;
        boolean enforceAuthoritative =
            strictAuthoritative || (committedProposal != null && committedProposal.items() != null && !committedProposal.items().isEmpty());
        List<ProposalItemVO> resolved = enforceAuthoritative
            ? resolveAuthoritativeItems(draft, authoritativeItems, liveQuotesBySku, liveAvailableBySku)
            : resolveAuthorizedItems(draft, liveQuotesBySku, liveAvailableBySku, defaultVerifiedItems);
        if (resolved.isEmpty()) return Optional.empty();
        String title = sanitizeCopy(asString(draft.get("title")), MAX_TITLE_CHARS, "已核验校内现货方案");
        String view = "compare".equalsIgnoreCase(asString(draft.get("view"))) ? "compare" : "cards";
        Map<String, String> draftBadges = mergeDraftBadges(extractReasonMap(draft.get("badgeBySku")), sharedBadgesBySku);

        List<Map<String, Object>> itemViews = toAuthorityItemViews(resolved, metadata, draftBadges, false);
        long totalCent = computeTotalCent(resolved);

        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", title);
        props.put("defaultView", view);
        props.put("items", itemViews);
        props.put("itemCount", resolved.size());
        props.put("totalCent", totalCent);
        props.put("budgetMaxCent", budgetMaxCent);
        props.put("commitReady", commitReady && committedProposal != null);
        props.put("verificationStage", commitReady && committedProposal != null ? "COMMITTED" : "SNAPSHOT");
        props.put("sameStoreUnavailable", sameStoreUnavailable);
        if (committedProposal != null) {
            props.put("proposalId", committedProposal.id());
            props.put("proposalStatus", committedProposal.status());
            props.put("expiresAt", committedProposal.expiresAt() == null ? null : committedProposal.expiresAt().toString());
        } else {
            props.put("proposalId", null);
            props.put("proposalStatus", "PENDING");
            props.put("expiresAt", null);
        }
        return Optional.of(MessageBlockVO.ui(blockId, COMP_PROPOSAL_CARDS, props));
    }

    private static Optional<MessageBlockVO> hydrateCompareMatrix(
        String blockId,
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        AuthorityMetadata metadata,
        Map<String, String> sharedBadgesBySku
    ) {
        List<ProposalItemVO> resolved = resolveAuthorizedItems(draft, liveQuotesBySku, liveAvailableBySku, defaultVerifiedItems);
        if (resolved.size() < 2) return Optional.empty();

        String title = sanitizeCopy(asString(draft.get("title")), MAX_TITLE_CHARS, "校内现货参数横向对比");
        List<String> dimensions = extractSafeStringList(draft.get("dimensions"), 5, MAX_DIM_CHARS);
        if (dimensions.isEmpty()) {
            dimensions = List.of("单价", "规格", "品类", "门店", "余量");
        }

        String lowestPriceSkuId = resolved.stream().min(java.util.Comparator.comparingLong(ProposalItemVO::priceCent)).map(ProposalItemVO::skuId).orElse(null);
        String highestStockSkuId = resolved
            .stream()
            .max(java.util.Comparator.comparingLong(i -> i.available() == null ? 0L : i.available()))
            .map(ProposalItemVO::skuId)
            .orElse(null);

        Set<String> resolvedSkuIds = new LinkedHashSet<>(resolved.size());
        for (ProposalItemVO item : resolved) {
            resolvedSkuIds.add(item.skuId());
        }
        String rawWinner = sanitizeId(asString(draft.get("winnerSkuId")), "");
        String validWinnerSkuId = !rawWinner.isEmpty() && resolvedSkuIds.contains(rawWinner) ? rawWinner : null;
        Map<String, String> draftBadges = mergeDraftBadges(extractReasonMap(draft.get("badgeBySku")), sharedBadgesBySku);

        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", title);
        props.put("dimensions", dimensions);
        props.put("items", toAuthorityItemViews(resolved, metadata, draftBadges, true));
        props.put("lowestPriceSkuId", lowestPriceSkuId);
        props.put("highestStockSkuId", highestStockSkuId);
        props.put("winnerSkuId", validWinnerSkuId);
        props.put("totalCent", computeTotalCent(resolved));
        props.put("budgetMaxCent", budgetMaxCent);
        return Optional.of(MessageBlockVO.ui(blockId, COMP_COMPARE_MATRIX, props));
    }

    private static Optional<MessageBlockVO> hydrateBudgetMeter(
        String blockId,
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        boolean strictAuthoritative
    ) {
        if (budgetMaxCent == null || budgetMaxCent <= 0L) return Optional.empty();
        List<ProposalItemVO> resolved = strictAuthoritative
            ? resolveAuthoritativeItems(draft, defaultVerifiedItems, liveQuotesBySku, liveAvailableBySku)
            : resolveAuthorizedItems(draft, liveQuotesBySku, liveAvailableBySku, defaultVerifiedItems);
        if (resolved.isEmpty()) return Optional.empty();

        long selectedCent = computeTotalCent(resolved);
        long remainingCent = budgetMaxCent - selectedCent;
        int ratio = (int) Math.min(100L, Math.round((selectedCent * 100.0) / budgetMaxCent));
        boolean overBudget = selectedCent > budgetMaxCent;

        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", sanitizeCopy(asString(draft.get("title")), MAX_TITLE_CHARS, "预算实时核验"));
        props.put("budgetMaxCent", budgetMaxCent);
        props.put("selectedCent", selectedCent);
        props.put("remainingCent", remainingCent);
        props.put("ratio", ratio);
        props.put("overBudget", overBudget);
        props.put("itemCount", resolved.size());
        props.put("items", toBudgetBreakdown(resolved));
        return Optional.of(MessageBlockVO.ui(blockId, COMP_BUDGET_METER, props));
    }

    private static Optional<MessageBlockVO> hydrateClarifySelector(String blockId, Map<String, Object> draft) {
        String title = sanitizeCopy(asString(draft.get("title")), MAX_TITLE_CHARS, "勾选偏好，立刻生成校内现货方案");
        List<Map<String, Object>> groups = new ArrayList<>();
        Object rawGroups = draft.get("groups");
        if (rawGroups instanceof Collection<?> col) {
            int idx = 0;
            for (Object entry : col) {
                if (groups.size() >= MAX_CLARIFY_GROUPS) break;
                if (!(entry instanceof Map<?, ?> map)) continue;
                String label = sanitizeCopy(asString(map.get("label")), 20, "");
                if (label.isEmpty()) continue;
                List<Map<String, String>> options = new ArrayList<>();
                Object rawOpts = map.get("options");
                if (rawOpts instanceof Collection<?> optCol) {
                    for (Object rawOpt : optCol) {
                        if (options.size() >= MAX_CLARIFY_OPTIONS) break;
                        if (rawOpt instanceof String s) {
                            String clean = sanitizeCopy(s, 36, "");
                            if (!clean.isEmpty()) options.add(Map.of("label", clean, "value", clean));
                        } else if (rawOpt instanceof Map<?, ?> optMap) {
                            String optLabel = sanitizeCopy(asString(optMap.get("label")), 24, "");
                            String optValue = sanitizeCopy(asString(optMap.get("value")), 48, optLabel);
                            if (!optLabel.isEmpty() && !optValue.isEmpty()) {
                                options.add(Map.of("label", optLabel, "value", optValue));
                            }
                        }
                    }
                }
                if (!options.isEmpty()) {
                    String key = sanitizeId(asString(map.get("key")), "group-" + idx);
                    groups.add(Map.of("key", key, "label", label, "options", List.copyOf(options)));
                    idx++;
                }
            }
        }
        if (groups.isEmpty()) {
            groups = defaultClarifyGroups();
        }
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", title);
        props.put("groups", List.copyOf(groups));
        return Optional.of(MessageBlockVO.ui(blockId, COMP_CLARIFY_SELECTOR, props));
    }

    /** 兜底校园导购偏好分组，确保 clarify_selector 绝不输出空 groups: []。 */
    private static List<Map<String, Object>> defaultClarifyGroups() {
        return List.of(
            clarifyGroup("budget", "预算范围", List.of("15元以内", "15-30元", "30-50元")),
            clarifyGroup("category", "品类方向", List.of("零食饮料", "水果早餐", "日用文具")),
            clarifyGroup("preference", "口味偏好", List.of("清爽解腻", "偏咸扛饿", "低糖健康"))
        );
    }

    private static Map<String, Object> clarifyGroup(String key, String label, List<String> optionLabels) {
        List<Map<String, String>> options = new ArrayList<>(optionLabels.size());
        for (String opt : optionLabels) {
            options.add(Map.of("label", opt, "value", opt));
        }
        return Map.of("key", key, "label", label, "options", List.copyOf(options));
    }

    private static Optional<MessageBlockVO> hydrateCitationCards(String blockId, Map<String, Object> draft, List<AiCitationVO> verifiedCitations) {
        if (verifiedCitations == null || verifiedCitations.isEmpty()) return Optional.empty();
        List<String> requestedDocIds = extractSafeStringList(draft.get("documentIds"), 10, 64);
        List<AiCitationVO> chosen = verifiedCitations;
        if (!requestedDocIds.isEmpty()) {
            Set<String> filter = new LinkedHashSet<>(requestedDocIds);
            List<AiCitationVO> filtered = verifiedCitations
                .stream()
                .filter(c -> c != null && filter.contains(c.documentId()))
                .toList();
            if (!filtered.isEmpty()) chosen = filtered;
        }
        List<Map<String, Object>> cards = new ArrayList<>(chosen.size());
        for (AiCitationVO c : chosen) {
            if (c == null) continue;
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("documentId", c.documentId());
            item.put("title", c.title() == null ? "参考说明" : c.title());
            item.put("snippet", c.snippet() == null ? "" : c.snippet());
            cards.add(item);
        }
        if (cards.isEmpty()) return Optional.empty();
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("title", sanitizeCopy(asString(draft.get("title")), MAX_TITLE_CHARS, "已核验门店规则说明"));
        props.put("citations", List.copyOf(cards));
        return Optional.of(MessageBlockVO.ui(blockId, COMP_CITATION_CARDS, props));
    }

    /**
     * GenUI Ω（genui-omega-v1）服务端零信任权威水合：
     * 1) 严格校验 OpenUI Lang 源文本长度（字符与 UTF-8 字节）、无脚本/HTML/禁用组件/原型污染；
     * 2) 仅基于 Java/MySQL 实时报价、库存、商户、属性与授权知识文档构建权威字典 authority；
     * 3) 前端渲染时仅允许通过 skuId/documentId 绑定至本权威字典，彻底阻断模型伪造价格/库存/订单状态。
     */
    private static Optional<MessageBlockVO> hydrateOmegaUiBlock(
        String blockId,
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        ProposalVO committedProposal,
        boolean commitReady,
        boolean sameStoreUnavailable,
        AuthorityMetadata metadata
    ) {
        String rawSource = asString(draft.get("openuiSource"));
        if (rawSource.isEmpty()) return Optional.empty();
        String cleaned = DISALLOWED_CONTROL.matcher(rawSource).replaceAll("").trim();
        if (
            cleaned.isEmpty() ||
            cleaned.length() > MAX_OMEGA_SOURCE_CHARS ||
            cleaned.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > MAX_OMEGA_SOURCE_BYTES ||
            OMEGA_UNSAFE_SCRIPT_OR_HTML.matcher(cleaned).find() ||
            OMEGA_FORBIDDEN_CALL.matcher(cleaned).find()
        ) {
            return Optional.empty();
        }
        AuthorityMetadata safeMeta = metadata == null ? AuthorityMetadata.EMPTY : metadata;
        List<ProposalItemVO> authoritativeItems =
            committedProposal != null && committedProposal.items() != null && !committedProposal.items().isEmpty()
                ? committedProposal.items()
                : defaultVerifiedItems == null
                  ? List.of()
                  : defaultVerifiedItems;
        Map<String, ProposalItemVO> effectiveQuotes = buildEffectiveQuoteMap(liveQuotesBySku, authoritativeItems);
        Map<String, Long> effectiveAvail = buildEffectiveAvailableMap(liveAvailableBySku, authoritativeItems);

        Map<String, Object> itemsBySku = new LinkedHashMap<>();
        for (ProposalItemVO item : effectiveQuotes.values()) {
            if (item == null || item.skuId() == null || item.priceCent() <= 0L) continue;
            long avail = effectiveAvail.getOrDefault(item.skuId(), item.available() == null ? 0L : item.available());
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("skuId", item.skuId());
            entry.put("productId", item.productId() == null ? "" : item.productId());
            entry.put("merchantId", item.merchantId() == null ? "" : item.merchantId());
            String merchantName = safeMeta.resolveMerchantName(item.merchantId());
            String storeLabel = merchantName.isEmpty() ? "校内严选店" : merchantName;
            entry.put("merchantName", storeLabel);
            entry.put("storeName", storeLabel);
            entry.put("title", item.title() == null ? "" : item.title());
            entry.put("specKey", item.specKey() == null ? "" : item.specKey());
            String catCode = safeMeta.resolveCategoryCode(item.skuId());
            String catName = safeMeta.resolveCategoryName(catCode);
            entry.put("categoryCode", catCode);
            entry.put("categoryName", catName.isEmpty() ? catCode : catName);
            entry.put("imageUrl", item.imageUrl() == null ? "" : item.imageUrl());
            entry.put("priceCent", item.priceCent());
            String priceYuanStr = String.format(java.util.Locale.ROOT, "%.2f", item.priceCent() / 100.0);
            entry.put("priceYuan", priceYuanStr);
            entry.put("priceLabel", "¥" + priceYuanStr);
            entry.put("available", Math.max(0L, avail));
            entry.put("quoteVersion", item.quoteVersion());
            entry.put("tradable", item.priceCent() > 0L && avail > 0L);
            Map<String, String> attrs = safeMeta.resolveAttributes(item.skuId());
            entry.put("attributes", attrs);
            // 预计算权威派生字段，杜绝模型用正则手算单升价/估测糖度出错
            putPrecomputedCommerceFacts(entry, item.title(), item.specKey(), item.priceCent(), attrs);
            itemsBySku.put(item.skuId(), Collections.unmodifiableMap(entry));
        }

        Map<String, Object> citationsByDocId = new LinkedHashMap<>();
        if (verifiedCitations != null) {
            for (AiCitationVO c : verifiedCitations) {
                if (c == null || c.documentId() == null || c.documentId().isBlank()) continue;
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("documentId", c.documentId());
                row.put("title", c.title() == null ? "规则说明" : c.title());
                row.put("snippet", c.snippet() == null ? "" : c.snippet());
                citationsByDocId.put(c.documentId(), Collections.unmodifiableMap(row));
            }
        }

        boolean ready = commitReady && committedProposal != null;
        boolean streamingFlag = !ready && Boolean.TRUE.equals(draft.get("streaming"));
        Map<String, Object> authority = new LinkedHashMap<>();
        authority.put("itemsBySku", Collections.unmodifiableMap(itemsBySku));
        authority.put("citationsByDocId", Collections.unmodifiableMap(citationsByDocId));
        authority.put("defaultSkuIds", authoritativeItems.stream().map(ProposalItemVO::skuId).distinct().toList());
        authority.put("proposalQuantities", buildProposalQuantitiesMap(authoritativeItems));
        authority.put("budgetMaxCent", budgetMaxCent);
        authority.put("proposalId", committedProposal != null ? committedProposal.id() : null);
        authority.put("proposalRevision", committedProposal != null ? buildProposalRevision(committedProposal) : null);
        authority.put("proposalStatus", committedProposal != null ? committedProposal.status() : "PENDING");
        authority.put("expiresAt", committedProposal != null && committedProposal.expiresAt() != null ? committedProposal.expiresAt().toString() : null);
        authority.put("commitReady", ready);
        authority.put("verificationStage", ready ? "COMMITTED" : "SNAPSHOT");
        authority.put("sameStoreUnavailable", sameStoreUnavailable);

        Map<String, Object> props = new LinkedHashMap<>();
        props.put("protocolVersion", PROTOCOL_GENUI_OMEGA_V1);
        props.put("openuiSource", cleaned);
        props.put("streaming", streamingFlag);
        props.put("commitReady", ready);
        props.put("authority", Collections.unmodifiableMap(authority));
        return Optional.of(MessageBlockVO.ui(blockId, COMP_OMEGA_UI, props));
    }

    /**
     * 新一代 Intelligent UI（genui-iui-v1）服务端零信任权威水合：
     * 1) 校验编译后的 ProgramUpdate 载荷尺寸与协议边界（服务端绝不执行模型 JS）；
     * 2) 仅注入来自 Java/MySQL 实时报价与库存快照的权威 itemsBySku 与 selectableSkuIds；
     * 3) 明确区分 solver 默认推荐 defaultSkuIds 与本轮所有可确认合法候选 selectableSkuIds，
     *    彻底杜绝前端勾选备选商品被静默丢弃或回退。
     */
    @SuppressWarnings("unchecked")
    private static Optional<MessageBlockVO> hydrateIntelligentUiBlock(
        String blockId,
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems,
        Long budgetMaxCent,
        List<AiCitationVO> verifiedCitations,
        ProposalVO committedProposal,
        boolean commitReady,
        boolean sameStoreUnavailable,
        AuthorityMetadata metadata
    ) {
        Object rawProgObj = draft.get("program");
        if (!(rawProgObj instanceof Map<?, ?> rawProgMap)) return Optional.empty();
        String code = asString(rawProgMap.get("code"));
        if (code.isEmpty() || code.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > MAX_IUI_PROGRAM_BYTES) {
            return Optional.empty();
        }
        String codeHash = asString(rawProgMap.get("codeHash"));
        if (codeHash.isEmpty()) return Optional.empty();

        AuthorityMetadata safeMeta = metadata == null ? AuthorityMetadata.EMPTY : metadata;
        List<ProposalItemVO> authoritativeDefaults =
            defaultVerifiedItems != null ? defaultVerifiedItems : List.of();
        Map<String, ProposalItemVO> effectiveQuotes = buildEffectiveQuoteMap(liveQuotesBySku, authoritativeDefaults);
        Map<String, Long> effectiveAvail = buildEffectiveAvailableMap(liveAvailableBySku, authoritativeDefaults);

        Map<String, Object> itemsBySku = new LinkedHashMap<>();
        List<String> selectableSkuIds = new ArrayList<>();
        for (ProposalItemVO item : effectiveQuotes.values()) {
            if (item == null || item.skuId() == null || item.priceCent() <= 0L) continue;
            long avail = effectiveAvail.getOrDefault(item.skuId(), item.available() == null ? 0L : item.available());
            Map<String, Object> entry = new LinkedHashMap<>();
            entry.put("skuId", item.skuId());
            entry.put("productId", item.productId() == null ? "" : item.productId());
            entry.put("merchantId", item.merchantId() == null ? "" : item.merchantId());
            String merchantName = safeMeta.resolveMerchantName(item.merchantId());
            String storeLabel = merchantName.isEmpty() ? "校内严选店" : merchantName;
            entry.put("merchantName", storeLabel);
            entry.put("storeName", storeLabel);
            entry.put("title", item.title() == null ? "" : item.title());
            entry.put("specKey", item.specKey() == null ? "" : item.specKey());
            String catCode = safeMeta.resolveCategoryCode(item.skuId());
            String catName = safeMeta.resolveCategoryName(catCode);
            entry.put("categoryCode", catCode);
            entry.put("categoryName", catName.isEmpty() ? catCode : catName);
            entry.put("imageUrl", item.imageUrl() == null ? "" : item.imageUrl());
            entry.put("priceCent", item.priceCent());
            String priceYuanStr = String.format(java.util.Locale.ROOT, "%.2f", item.priceCent() / 100.0);
            entry.put("priceYuan", priceYuanStr);
            entry.put("priceLabel", "¥" + priceYuanStr);
            entry.put("available", Math.max(0L, avail));
            entry.put("quoteVersion", item.quoteVersion());
            entry.put("tradable", item.priceCent() > 0L && avail > 0L);
            Map<String, String> attrs = safeMeta.resolveAttributes(item.skuId());
            entry.put("attributes", attrs);
            // 预计算权威派生字段，杜绝模型用正则手算单升价/估测糖度出错
            putPrecomputedCommerceFacts(entry, item.title(), item.specKey(), item.priceCent(), attrs);
            itemsBySku.put(item.skuId(), Collections.unmodifiableMap(entry));
            if (avail > 0L && selectableSkuIds.size() < MAX_ITEMS_PER_UI_BLOCK) {
                selectableSkuIds.add(item.skuId());
            }
        }

        List<String> defaultSkuIds = authoritativeDefaults
            .stream()
            .map(ProposalItemVO::skuId)
            .filter(itemsBySku::containsKey)
            .distinct()
            .toList();
        if (defaultSkuIds.isEmpty() && committedProposal != null && committedProposal.items() != null) {
            defaultSkuIds = committedProposal.items().stream().map(ProposalItemVO::skuId).filter(itemsBySku::containsKey).distinct().limit(4).toList();
        }
        if (committedProposal != null && committedProposal.items() != null && !committedProposal.items().isEmpty()) {
            selectableSkuIds = committedProposal.items().stream().map(ProposalItemVO::skuId).distinct().toList();
        }

        Map<String, Object> citationsByDocId = new LinkedHashMap<>();
        if (verifiedCitations != null) {
            for (AiCitationVO c : verifiedCitations) {
                if (c == null || c.documentId() == null || c.documentId().isBlank()) continue;
                Map<String, Object> row = new LinkedHashMap<>();
                row.put("documentId", c.documentId());
                row.put("title", c.title() == null ? "规则说明" : c.title());
                row.put("snippet", c.snippet() == null ? "" : c.snippet());
                citationsByDocId.put(c.documentId(), Collections.unmodifiableMap(row));
            }
        }

        boolean ready = commitReady && committedProposal != null;
        boolean streamingFlag = !ready && Boolean.TRUE.equals(draft.get("streaming"));
        Map<String, Object> authority = new LinkedHashMap<>();
        authority.put("itemsBySku", Collections.unmodifiableMap(itemsBySku));
        authority.put("citationsByDocId", Collections.unmodifiableMap(citationsByDocId));
        authority.put("defaultSkuIds", defaultSkuIds);
        authority.put("selectableSkuIds", List.copyOf(selectableSkuIds));
        authority.put("proposalQuantities", buildProposalQuantitiesMap(authoritativeDefaults));
        authority.put("budgetMaxCent", budgetMaxCent);
        authority.put("proposalId", committedProposal != null ? committedProposal.id() : null);
        authority.put("proposalRevision", committedProposal != null ? buildProposalRevision(committedProposal) : null);
        authority.put("proposalStatus", committedProposal != null ? committedProposal.status() : "PENDING");
        authority.put("expiresAt", committedProposal != null && committedProposal.expiresAt() != null ? committedProposal.expiresAt().toString() : null);
        authority.put("commitReady", ready);
        authority.put("verificationStage", ready ? "COMMITTED" : "SNAPSHOT");
        authority.put("sameStoreUnavailable", sameStoreUnavailable);

        Map<String, Object> cleanProgram = new LinkedHashMap<>((Map<String, Object>) rawProgMap);
        cleanProgram.remove("authority");
        Map<String, Object> props = new LinkedHashMap<>();
        props.put("protocolVersion", PROTOCOL_GENUI_IUI_V1);
        props.put("program", Collections.unmodifiableMap(cleanProgram));
        if (draft.get("messageId") != null) {
            props.put("messageId", asString(draft.get("messageId")));
        }
        if (draft.get("conversationId") != null) {
            props.put("conversationId", asString(draft.get("conversationId")));
        }
        props.put("streaming", streamingFlag);
        props.put("commitReady", ready);
        props.put("authority", Collections.unmodifiableMap(authority));
        return Optional.of(MessageBlockVO.ui(blockId, COMP_INTELLIGENT_UI, props));
    }

    private static final Pattern SPEC_UNIT_PATTERN = Pattern.compile("(\\d+(?:\\.\\d+)?)\\s*(ml|mL|ML|l|L|g|G|kg|KG)(?:\\s*[×xX*]\\s*(\\d+))?");
    private static final Pattern SPEC_MULT_BEFORE_UNIT = Pattern.compile("(\\d+)\\s*(?:盒|瓶|杯|袋|包|粒|支)\\s*[×xX*]?\\s*(\\d+(?:\\.\\d+)?)\\s*(ml|mL|ML|l|L|g|G|kg|KG)");

    /**
     * 在 Java 权威层预计算单升/百克折算价、糖度档位、咖啡因档位与辣味标识，
     * 让模型专注排版与交互编排，禁止在前端 JSX 内手写脆弱正则估算单价。
     */
    private static void putPrecomputedCommerceFacts(
        Map<String, Object> entry,
        String title,
        String specKey,
        long priceCent,
        Map<String, String> attrs
    ) {
        String safeTitle = title == null ? "" : title;
        String safeSpec = specKey == null ? "" : specKey;
        String corpus = safeTitle + " " + safeSpec;

        double totalLiters = 0.0;
        double totalGrams = 0.0;
        java.util.regex.Matcher m1 = SPEC_UNIT_PATTERN.matcher(safeSpec);
        if (m1.find()) {
            double qty = Double.parseDouble(m1.group(1));
            String unit = m1.group(2).toLowerCase(java.util.Locale.ROOT);
            int count = m1.group(3) != null ? Math.max(1, Integer.parseInt(m1.group(3))) : 1;
            double total = qty * count;
            if ("ml".equals(unit)) totalLiters = total / 1000.0;
            else if ("l".equals(unit)) totalLiters = total;
            else if ("g".equals(unit)) totalGrams = total;
            else if ("kg".equals(unit)) totalGrams = total * 1000.0;
        } else {
            java.util.regex.Matcher m2 = SPEC_MULT_BEFORE_UNIT.matcher(safeSpec);
            if (m2.find()) {
                int count = Math.max(1, Integer.parseInt(m2.group(1)));
                double qty = Double.parseDouble(m2.group(2));
                String unit = m2.group(3).toLowerCase(java.util.Locale.ROOT);
                double total = qty * count;
                if ("ml".equals(unit)) totalLiters = total / 1000.0;
                else if ("l".equals(unit)) totalLiters = total;
                else if ("g".equals(unit)) totalGrams = total;
                else if ("kg".equals(unit)) totalGrams = total * 1000.0;
            }
        }
        String unitPriceLabel = "";
        double unitMetricValue = 0.0;
        if (totalLiters > 0.05 && priceCent > 0L) {
            unitMetricValue = (priceCent / 100.0) / totalLiters;
            unitPriceLabel = String.format(java.util.Locale.ROOT, "¥%.2f/L", unitMetricValue);
        } else if (totalGrams >= 10.0 && priceCent > 0L) {
            unitMetricValue = (priceCent / 100.0) / (totalGrams / 100.0);
            unitPriceLabel = String.format(java.util.Locale.ROOT, "¥%.2f/100g", unitMetricValue);
        }
        entry.put("unitPriceLabel", unitPriceLabel);
        entry.put("unitMetricValue", Math.round(unitMetricValue * 100.0) / 100.0);
        entry.put("totalVolumeMl", Math.round(totalLiters * 1000.0));
        entry.put("totalWeightG", Math.round(totalGrams));

        String rawSugar = attrs != null ? asString(attrs.get("sugarLevel")).toLowerCase(java.util.Locale.ROOT) : "";
        String sugarLabel;
        int sugarScore;
        if ("sugar_free".equals(rawSugar) || corpus.matches(".*(?:无糖|0糖|零糖|黑咖啡|美式|矿泉水|纯牛奶|纯茶|乌龙茶|绿茶).*")) {
            sugarLabel = "无糖";
            sugarScore = 15;
        } else if ("low_sugar".equals(rawSugar) || corpus.matches(".*(?:低糖|微糖|生椰|燕麦|鲜切|水果|酸奶).*")) {
            sugarLabel = "低糖";
            sugarScore = 42;
        } else {
            sugarLabel = "常规";
            sugarScore = 76;
        }
        entry.put("sugarLabel", sugarLabel);
        entry.put("sugarScore", sugarScore);

        String rawCaff = attrs != null ? asString(attrs.get("caffeine")).toLowerCase(java.util.Locale.ROOT) : "";
        String caffLabel;
        int caffScore;
        if ("high".equals(rawCaff) || corpus.matches(".*(?:美式|黑咖啡|冰萃|拿铁|咖啡).*")) {
            caffLabel = "高咖啡因";
            caffScore = 90;
        } else if ("low".equals(rawCaff) || corpus.matches(".*(?:乌龙茶|绿茶|茉莉|茶).*")) {
            caffLabel = "轻度茶多酚";
            caffScore = 38;
        } else {
            caffLabel = "无咖啡因";
            caffScore = 0;
        }
        entry.put("caffeineLabel", caffLabel);
        entry.put("caffeineScore", caffScore);

        String rawFlavor = attrs != null ? asString(attrs.get("flavor")).toLowerCase(java.util.Locale.ROOT) : "";
        boolean isSpicy = "spicy".equals(rawFlavor) || corpus.matches(".*(?:麻辣|香辣|辣味|变态辣|酸辣|火鸡面|辣条).*");
        entry.put("nonSpicy", !isSpicy);
    }

    private static Map<String, Integer> buildProposalQuantitiesMap(List<ProposalItemVO> items) {
        Map<String, Integer> qtyMap = new LinkedHashMap<>();
        if (items != null) {
            for (ProposalItemVO item : items) {
                if (item == null || item.skuId() == null || item.skuId().isBlank()) continue;
                int qty = Math.max(1, Math.min(99, item.quantity()));
                qtyMap.put(item.skuId(), qty);
            }
        }
        return Collections.unmodifiableMap(qtyMap);
    }

    private static String buildProposalRevision(ProposalVO proposal) {
        if (proposal == null || proposal.id() == null || proposal.id().isBlank()) return null;
        long quoteHash = 0L;
        if (proposal.items() != null) {
            for (ProposalItemVO item : proposal.items()) {
                if (item == null || item.skuId() == null) continue;
                quoteHash = 31L * quoteHash + item.skuId().hashCode();
                quoteHash = 31L * quoteHash + item.quoteVersion();
                quoteHash = 31L * quoteHash + item.priceCent();
            }
        }
        return proposal.id() + ":" + (proposal.status() == null ? "PENDING" : proposal.status()) + ":" + Long.toHexString(quoteHash);
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> copyOmegaAuthorityMap(Object raw) {
        if (raw instanceof Map<?, ?> map) {
            Map<String, Object> copy = new LinkedHashMap<>();
            for (Map.Entry<?, ?> e : map.entrySet()) {
                if (e.getKey() != null) copy.put(String.valueOf(e.getKey()), e.getValue());
            }
            return copy;
        }
        return new LinkedHashMap<>();
    }

    @SuppressWarnings("unchecked")
    private static void overlayOmegaAuthorityItems(Map<String, Object> authMap, List<ProposalItemVO> items) {
        Map<String, Object> existingBySku = new LinkedHashMap<>();
        if (authMap.get("itemsBySku") instanceof Map<?, ?> prev) {
            for (Map.Entry<?, ?> e : prev.entrySet()) {
                if (e.getKey() != null && e.getValue() instanceof Map<?, ?> row) {
                    existingBySku.put(String.valueOf(e.getKey()), new LinkedHashMap<>((Map<String, Object>) row));
                }
            }
        }
        for (ProposalItemVO item : items) {
            if (item == null || item.skuId() == null) continue;
            Map<String, Object> row = existingBySku.containsKey(item.skuId()) ? (Map<String, Object>) existingBySku.get(item.skuId()) : new LinkedHashMap<>();
            row.put("skuId", item.skuId());
            row.put("productId", item.productId() == null ? "" : item.productId());
            row.put("merchantId", item.merchantId() == null ? "" : item.merchantId());
            row.put("title", item.title() == null ? "" : item.title());
            row.put("specKey", item.specKey() == null ? "" : item.specKey());
            row.put("imageUrl", item.imageUrl() == null ? "" : item.imageUrl());
            row.put("priceCent", item.priceCent());
            row.put("quoteVersion", item.quoteVersion());
            if (item.available() != null) {
                row.put("available", Math.max(0L, item.available()));
                row.put("tradable", item.priceCent() > 0L && item.available() > 0L);
            }
            existingBySku.put(item.skuId(), Collections.unmodifiableMap(row));
        }
        authMap.put("itemsBySku", Collections.unmodifiableMap(existingBySku));
    }

    private static List<ProposalItemVO> resolveAuthorizedItems(
        Map<String, Object> draft,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        List<ProposalItemVO> defaultVerifiedItems
    ) {
        Map<String, String> draftReasons = extractReasonMap(draft.get("reasonBySku"));
        Map<String, ProposalItemVO> defaultBySku = new LinkedHashMap<>();
        if (defaultVerifiedItems != null) {
            for (ProposalItemVO item : defaultVerifiedItems) {
                if (item != null && item.skuId() != null) {
                    defaultBySku.putIfAbsent(item.skuId(), item);
                }
            }
        }
        List<String> requestedIds = extractSafeStringList(draft.get("skuIds"), MAX_ITEMS_PER_UI_BLOCK, 64);
        boolean explicitSkuListProvided = draft.containsKey("skuIds") && draft.get("skuIds") instanceof Collection<?>;

        List<ProposalItemVO> resolved = new ArrayList<>();
        Set<String> seen = new LinkedHashSet<>();

        if (explicitSkuListProvided) {
            for (String skuId : requestedIds) {
                if (resolved.size() >= MAX_ITEMS_PER_UI_BLOCK) break;
                if (!seen.add(skuId)) continue;
                ProposalItemVO hydrated = hydrateSingleSku(skuId, defaultBySku.get(skuId), liveQuotesBySku, liveAvailableBySku, draftReasons.get(skuId));
                if (hydrated != null) resolved.add(hydrated);
            }
            return List.copyOf(resolved);
        }

        // 未显式指定 skuIds 时，使用已求解并核验的默认商品集合（零幻觉）。
        if (defaultVerifiedItems != null) {
            for (ProposalItemVO item : defaultVerifiedItems) {
                if (resolved.size() >= MAX_ITEMS_PER_UI_BLOCK) break;
                if (item == null || item.skuId() == null || !seen.add(item.skuId())) continue;
                ProposalItemVO hydrated = hydrateSingleSku(item.skuId(), item, liveQuotesBySku, liveAvailableBySku, draftReasons.get(item.skuId()));
                if (hydrated != null) resolved.add(hydrated);
            }
        }
        return List.copyOf(resolved);
    }

    private static ProposalItemVO hydrateSingleSku(
        String skuId,
        ProposalItemVO preferred,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku,
        String draftReason
    ) {
        ProposalItemVO live = liveQuotesBySku == null ? null : liveQuotesBySku.get(skuId);
        if (live == null) live = preferred;
        if (live == null || live.skuId() == null || live.priceCent() <= 0L) return null;
        Long availObj = liveAvailableBySku != null && liveAvailableBySku.containsKey(skuId) ? liveAvailableBySku.get(skuId) : live.available();
        long avail = availObj == null ? 0L : availObj;
        if (avail <= 0L) return null;
        int qty = preferred != null ? preferred.quantity() : Math.max(1, live.quantity());
        qty = Math.max(1, Math.min(qty, (int) Math.min(99L, avail)));
        String baseReason = preferred != null && preferred.reason() != null && !preferred.reason().isBlank() ? preferred.reason() : live.reason();
        String safeReason = sanitizeCopy(draftReason, MAX_REASON_CHARS, baseReason == null ? "" : baseReason);
        return new ProposalItemVO(
            live.skuId(),
            live.merchantId(),
            live.title(),
            live.specKey(),
            live.priceCent(),
            live.quoteVersion(),
            qty,
            live.imageUrl(),
            live.productId(),
            safeReason,
            avail
        );
    }

    /** 终态/已落库提案强对齐解析：严禁引入不在 authoritativeItems 中的候选池 SKU，确保 UI 卡片与 DB ProposalVO.items 100% 一致。 */
    private static List<ProposalItemVO> resolveAuthoritativeItems(
        Map<String, Object> draft,
        List<ProposalItemVO> authoritativeItems,
        Map<String, ProposalItemVO> liveQuotesBySku,
        Map<String, Long> liveAvailableBySku
    ) {
        if (authoritativeItems == null || authoritativeItems.isEmpty()) return List.of();
        Map<String, String> draftReasons = extractReasonMap(draft == null ? null : draft.get("reasonBySku"));
        List<ProposalItemVO> resolved = new ArrayList<>(authoritativeItems.size());
        Set<String> seen = new LinkedHashSet<>();
        for (ProposalItemVO item : authoritativeItems) {
            if (resolved.size() >= MAX_ITEMS_PER_UI_BLOCK) break;
            if (item == null || item.skuId() == null || !seen.add(item.skuId())) continue;
            ProposalItemVO hydrated = hydrateSingleSku(item.skuId(), item, liveQuotesBySku, liveAvailableBySku, draftReasons.get(item.skuId()));
            if (hydrated != null) {
                resolved.add(hydrated);
            } else {
                String safeReason = sanitizeCopy(draftReasons.get(item.skuId()), MAX_REASON_CHARS, item.reason() == null ? "" : item.reason());
                resolved.add(
                    new ProposalItemVO(
                        item.skuId(),
                        item.merchantId(),
                        item.title(),
                        item.specKey(),
                        item.priceCent(),
                        item.quoteVersion(),
                        Math.max(1, item.quantity()),
                        item.imageUrl(),
                        item.productId(),
                        safeReason,
                        item.available()
                    )
                );
            }
        }
        return List.copyOf(resolved);
    }

    /** 绑定已落库提案时直接以 ProposalVO.items 重建对齐项，仅沿用已有安全推荐理由与兜底库存展示。 */
    private static List<ProposalItemVO> alignCommittedItems(List<ProposalItemVO> committedItems, Map<String, Object> existingProps) {
        Map<String, String> existingReasons = new LinkedHashMap<>();
        Map<String, Long> existingAvailable = new LinkedHashMap<>();
        if (existingProps != null && existingProps.get("items") instanceof Collection<?> existingItems) {
            for (Object entry : existingItems) {
                if (!(entry instanceof Map<?, ?> row)) continue;
                String skuId = asString(row.get("skuId"));
                if (skuId.isEmpty()) continue;
                String reason = sanitizeCopy(asString(row.get("reason")), MAX_REASON_CHARS, "");
                if (!reason.isEmpty()) existingReasons.putIfAbsent(skuId, reason);
                Object rawAvail = row.get("available");
                if (rawAvail instanceof Number n) existingAvailable.putIfAbsent(skuId, n.longValue());
            }
        }
        List<ProposalItemVO> aligned = new ArrayList<>(committedItems.size());
        for (ProposalItemVO item : committedItems) {
            if (item == null || item.skuId() == null) continue;
            String baseReason = item.reason() == null ? "" : item.reason();
            String mergedReason = existingReasons.getOrDefault(item.skuId(), baseReason);
            Long mergedAvail = item.available() != null ? item.available() : existingAvailable.get(item.skuId());
            aligned.add(
                new ProposalItemVO(
                    item.skuId(),
                    item.merchantId(),
                    item.title(),
                    item.specKey(),
                    item.priceCent(),
                    item.quoteVersion(),
                    Math.max(1, item.quantity()),
                    item.imageUrl(),
                    item.productId(),
                    mergedReason,
                    mergedAvail
                )
            );
        }
        return List.copyOf(aligned);
    }

    private static List<Map<String, Object>> toBudgetBreakdown(List<ProposalItemVO> items) {
        List<Map<String, Object>> breakdown = new ArrayList<>(items.size());
        for (ProposalItemVO item : items) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("skuId", item.skuId());
            row.put("title", item.title());
            row.put("priceCent", item.priceCent());
            row.put("quantity", Math.max(1, item.quantity()));
            row.put("subtotalCent", item.priceCent() * Math.max(1, item.quantity()));
            breakdown.add(row);
        }
        return List.copyOf(breakdown);
    }

    private static List<Map<String, Object>> toCommittedAuthorityItemViews(
        List<ProposalItemVO> aligned,
        Map<String, Object> existingProps,
        List<MessageBlockVO> siblingBlocks
    ) {
        Map<String, String> existingMerchantNames = new LinkedHashMap<>();
        Map<String, String> existingCategoryCodes = new LinkedHashMap<>();
        Map<String, String> existingCategoryNames = new LinkedHashMap<>();
        Map<String, Map<String, String>> existingAttributes = new LinkedHashMap<>();
        Map<String, String> existingBadges = new LinkedHashMap<>();
        harvestExistingItemMetadata(existingProps, existingMerchantNames, existingCategoryCodes, existingCategoryNames, existingAttributes, existingBadges);
        if (siblingBlocks != null) {
            for (MessageBlockVO sibling : siblingBlocks) {
                if (sibling != null && sibling.isUi() && (COMP_PROPOSAL_CARDS.equals(sibling.component()) || COMP_COMPARE_MATRIX.equals(sibling.component()))) {
                    harvestExistingItemMetadata(
                        sibling.props(),
                        existingMerchantNames,
                        existingCategoryCodes,
                        existingCategoryNames,
                        existingAttributes,
                        existingBadges
                    );
                }
            }
        }
        AuthorityMetadata preservedMeta = new AuthorityMetadata(existingMerchantNames, existingCategoryCodes, existingCategoryNames, existingAttributes);
        return toAuthorityItemViews(aligned, preservedMeta, existingBadges, false);
    }

    private static void harvestExistingItemMetadata(
        Map<String, Object> props,
        Map<String, String> merchantNames,
        Map<String, String> categoryCodes,
        Map<String, String> categoryNames,
        Map<String, Map<String, String>> attributesBySku,
        Map<String, String> badges
    ) {
        if (props == null) return;
        for (var entry : extractReasonMap(props.get("badgeBySku")).entrySet()) {
            String cleanBadge = sanitizeBadge(entry.getValue());
            if (!cleanBadge.isEmpty()) {
                badges.putIfAbsent(entry.getKey(), cleanBadge);
            }
        }
        if (props.get("items") instanceof Collection<?> existingItems) {
            for (Object entry : existingItems) {
                if (!(entry instanceof Map<?, ?> row)) continue;
                String skuId = asString(row.get("skuId"));
                if (skuId.isEmpty()) continue;
                String merchantId = asString(row.get("merchantId"));
                String merchantName = sanitizeCopy(asString(row.get("merchantName")), 60, "");
                if (!merchantId.isEmpty() && !merchantName.isEmpty() && !"校内自提点".equals(merchantName)) {
                    merchantNames.putIfAbsent(merchantId, merchantName);
                }
                String categoryCode = asString(row.get("categoryCode"));
                if (!categoryCode.isEmpty() && categoryCode.length() <= 32) {
                    categoryCodes.putIfAbsent(skuId, categoryCode);
                    String categoryName = sanitizeCopy(asString(row.get("categoryName")), 32, "");
                    if (!categoryName.isEmpty() && !"校内优选".equals(categoryName)) {
                        categoryNames.putIfAbsent(categoryCode, categoryName);
                    }
                }
                if (row.get("attributes") instanceof Map<?, ?> rawAttrs && !rawAttrs.isEmpty()) {
                    Map<String, String> cleanAttrs = new LinkedHashMap<>();
                    for (Map.Entry<?, ?> attr : rawAttrs.entrySet()) {
                        String k = sanitizeCopy(asString(attr.getKey()), 32, "");
                        String v = sanitizeCopy(asString(attr.getValue()), 64, "");
                        if (!k.isEmpty() && !v.isEmpty() && cleanAttrs.size() < 32) {
                            cleanAttrs.put(k, v);
                        }
                    }
                    if (!cleanAttrs.isEmpty()) {
                        attributesBySku.putIfAbsent(skuId, Map.copyOf(cleanAttrs));
                    }
                }
                String badge = sanitizeBadge(asString(row.get("badge")));
                if (!badge.isEmpty()) {
                    badges.putIfAbsent(skuId, badge);
                }
            }
        }
    }

    public static Map<String, String> collectSanitizedBadges(List<MessageBlockVO> blocks) {
        if (blocks == null || blocks.isEmpty()) return Map.of();
        Map<String, String> collected = new LinkedHashMap<>();
        for (MessageBlockVO block : blocks) {
            if (block == null || !block.isUi() || (!COMP_PROPOSAL_CARDS.equals(block.component()) && !COMP_COMPARE_MATRIX.equals(block.component()))) {
                continue;
            }
            collectSanitizedBadgesFromProps(block.props(), collected);
        }
        return collected.isEmpty() ? Map.of() : Collections.unmodifiableMap(collected);
    }

    public static void collectSanitizedBadgesFromProps(Map<String, Object> props, Map<String, String> sink) {
        if (props == null || sink == null) return;
        for (var entry : extractReasonMap(props.get("badgeBySku")).entrySet()) {
            String clean = sanitizeBadge(entry.getValue());
            if (!clean.isEmpty()) {
                sink.putIfAbsent(entry.getKey(), clean);
            }
        }
        if (props.get("items") instanceof Collection<?> items) {
            for (Object entry : items) {
                if (!(entry instanceof Map<?, ?> row)) continue;
                String skuId = asString(row.get("skuId"));
                String clean = sanitizeBadge(asString(row.get("badge")));
                if (!skuId.isEmpty() && !clean.isEmpty()) {
                    sink.putIfAbsent(skuId, clean);
                }
            }
        }
    }

    private static Map<String, String> mergeDraftBadges(Map<String, String> ownRawBadges, Map<String, String> sharedBadges) {
        if (sharedBadges == null || sharedBadges.isEmpty()) {
            return ownRawBadges == null ? Map.of() : ownRawBadges;
        }
        if (ownRawBadges == null || ownRawBadges.isEmpty()) {
            return sharedBadges;
        }
        Map<String, String> merged = new LinkedHashMap<>(sharedBadges);
        merged.putAll(ownRawBadges);
        return merged;
    }

    private static List<Map<String, Object>> toAuthorityItemViews(
        List<ProposalItemVO> items,
        AuthorityMetadata metadata,
        Map<String, String> draftBadges,
        boolean includeCompareAttributes
    ) {
        AuthorityMetadata safeMeta = metadata == null ? AuthorityMetadata.EMPTY : metadata;
        Map<String, String> safeDraftBadges = draftBadges == null ? Map.of() : draftBadges;
        String lowestPriceSkuId =
            items.size() >= 2
                ? items.stream().min(java.util.Comparator.comparingLong(ProposalItemVO::priceCent)).map(ProposalItemVO::skuId).orElse(null)
                : null;
        boolean sameStoreBundle =
            items.size() >= 2 &&
            items
                .stream()
                .map(ProposalItemVO::merchantId)
                .filter(id -> id != null && !id.isBlank())
                .distinct()
                .count() == 1L;
        List<Map<String, Object>> views = new ArrayList<>(items.size());
        for (ProposalItemVO item : items) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("skuId", item.skuId());
            row.put("productId", item.productId());
            row.put("merchantId", item.merchantId());
            String merchantName = safeMeta.resolveMerchantName(item.merchantId());
            if (!merchantName.isEmpty()) {
                row.put("merchantName", merchantName);
            } else if (includeCompareAttributes) {
                merchantName = "校内自提点";
                row.put("merchantName", merchantName);
            }
            String categoryCode = safeMeta.resolveCategoryCode(item.skuId());
            String categoryName = "";
            if (!categoryCode.isEmpty()) {
                row.put("categoryCode", categoryCode);
                categoryName = safeMeta.resolveCategoryName(categoryCode);
                if (categoryName.isEmpty()) {
                    categoryName = categoryCode;
                }
                row.put("categoryName", categoryName);
            } else if (includeCompareAttributes) {
                categoryName = "校内优选";
                row.put("categoryName", categoryName);
            }
            String cleanSpec = sanitizeCopy(item.specKey(), 60, "标准规格");
            row.put("title", item.title());
            row.put("specKey", item.specKey());
            if (includeCompareAttributes) {
                row.put("spec", cleanSpec);
            }
            row.put("imageUrl", item.imageUrl() == null ? "" : item.imageUrl());
            row.put("priceCent", item.priceCent());
            row.put("quoteVersion", item.quoteVersion());
            row.put("quantity", item.quantity());
            row.put("available", item.available());
            String stockText = formatStockText(item.available());
            if (!stockText.isEmpty()) {
                row.put("stockText", stockText);
            } else if (includeCompareAttributes) {
                stockText = "现货可售";
                row.put("stockText", stockText);
            }
            String badge = sanitizeBadge(safeDraftBadges.get(item.skuId()));
            if (badge.isEmpty()) {
                badge = fallbackBadge(item, lowestPriceSkuId, sameStoreBundle, items.size());
            }
            if (!badge.isEmpty()) {
                row.put("badge", badge);
            }
            row.put("detailAvailable", item.productId() != null && !item.productId().isBlank());
            row.put("reason", item.reason() == null ? "" : item.reason());
            Map<String, String> liveAttrs = safeMeta.resolveAttributes(item.skuId());
            if (includeCompareAttributes) {
                Map<String, String> attrs = new LinkedHashMap<>();
                attrs.put("单价", formatPriceYuan(item.priceCent()));
                attrs.put("规格", cleanSpec);
                attrs.put("品类", categoryName);
                attrs.put("门店", merchantName);
                attrs.put("余量", stockText);
                if (!badge.isEmpty()) {
                    attrs.put("标签", badge);
                }
                for (Map.Entry<String, String> entry : liveAttrs.entrySet()) {
                    String k = sanitizeCopy(entry.getKey(), 32, "");
                    String v = sanitizeCopy(entry.getValue(), 64, "");
                    if (!k.isEmpty() && !v.isEmpty() && attrs.size() < 32) {
                        attrs.put(k, v);
                    }
                }
                row.put("attributes", Collections.unmodifiableMap(attrs));
            } else if (!liveAttrs.isEmpty()) {
                row.put("attributes", liveAttrs);
            }
            views.add(row);
        }
        return List.copyOf(views);
    }

    private static String fallbackBadge(ProposalItemVO item, String lowestPriceSkuId, boolean sameStoreBundle, int itemCount) {
        if (item == null) return "";
        if ((lowestPriceSkuId != null && lowestPriceSkuId.equals(item.skuId())) || itemCount == 1) {
            return "性价比优选";
        }
        if (sameStoreBundle) {
            return "同店现货";
        }
        return "校内现货";
    }

    private static Set<String> extractCitationDocIds(List<AiCitationVO> citations) {
        if (citations == null || citations.isEmpty()) return Set.of();
        Set<String> ids = new LinkedHashSet<>(citations.size());
        for (AiCitationVO c : citations) {
            if (c != null && c.documentId() != null && !c.documentId().isBlank()) {
                ids.add(c.documentId().trim());
            }
        }
        return ids;
    }

    private static long computeTotalCent(List<ProposalItemVO> items) {
        long sum = 0L;
        for (ProposalItemVO item : items) {
            sum += item.priceCent() * Math.max(1, item.quantity());
        }
        return sum;
    }

    private static Map<String, ProposalItemVO> buildEffectiveQuoteMap(Map<String, ProposalItemVO> liveQuotesBySku, List<ProposalItemVO> verifiedItems) {
        Map<String, ProposalItemVO> merged = new LinkedHashMap<>();
        if (liveQuotesBySku != null) merged.putAll(liveQuotesBySku);
        if (verifiedItems != null) {
            for (ProposalItemVO item : verifiedItems) {
                if (item != null && item.skuId() != null) merged.putIfAbsent(item.skuId(), item);
            }
        }
        return merged;
    }

    private static Map<String, Long> buildEffectiveAvailableMap(Map<String, Long> liveAvailableBySku, List<ProposalItemVO> verifiedItems) {
        Map<String, Long> merged = new LinkedHashMap<>();
        if (liveAvailableBySku != null) merged.putAll(liveAvailableBySku);
        if (verifiedItems != null) {
            for (ProposalItemVO item : verifiedItems) {
                if (item != null && item.skuId() != null && item.available() != null) {
                    merged.putIfAbsent(item.skuId(), item.available());
                }
            }
        }
        return merged;
    }

    private static Map<String, String> extractReasonMap(Object raw) {
        if (!(raw instanceof Map<?, ?> map)) return Map.of();
        Map<String, String> result = new LinkedHashMap<>();
        for (var entry : map.entrySet()) {
            String key = asString(entry.getKey());
            String val = asString(entry.getValue());
            if (!key.isEmpty() && key.length() <= 64 && !val.isEmpty()) {
                result.put(key, val);
            }
        }
        return result;
    }

    private static List<String> extractSafeStringList(Object raw, int maxItems, int maxChars) {
        if (!(raw instanceof Collection<?> col)) return List.of();
        List<String> out = new ArrayList<>();
        for (Object item : col) {
            if (out.size() >= maxItems) break;
            String clean = sanitizeCopy(asString(item), maxChars, "");
            if (!clean.isEmpty()) out.add(clean);
        }
        return List.copyOf(out);
    }

    private static String sanitizeId(String raw, String fallback) {
        if (raw == null || raw.isBlank()) return fallback;
        String trimmed = raw.trim();
        if (trimmed.length() > 64 || !trimmed.matches("[A-Za-z0-9_.:-]+")) return fallback;
        return trimmed;
    }

    private static String asString(Object raw) {
        return raw instanceof String s ? s.trim() : "";
    }
}
