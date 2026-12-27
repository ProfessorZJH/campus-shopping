package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.*;
import static cn.bugstack.ai.types.common.Checks.offset;
import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.api.IShoppingAiApi;
import cn.bugstack.ai.api.dto.AiTurnDiagnosticsResponseDTO;
import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.api.dto.ChatResponseDTO;
import cn.bugstack.ai.api.dto.CitationResponseDTO;
import cn.bugstack.ai.api.dto.ConfirmProposalRequestDTO;
import cn.bugstack.ai.api.dto.ConversationResponseDTO;
import cn.bugstack.ai.api.dto.ConversationTurnStatusResponseDTO;
import cn.bugstack.ai.api.dto.ImageSearchRequestDTO;
import cn.bugstack.ai.api.dto.ImageSearchResponseDTO;
import cn.bugstack.ai.api.dto.KnowledgeDebugHitResponseDTO;
import cn.bugstack.ai.api.dto.KnowledgeDebugRequestDTO;
import cn.bugstack.ai.api.dto.KnowledgeDebugResponseDTO;
import cn.bugstack.ai.api.dto.MessageBlockResponseDTO;
import cn.bugstack.ai.api.dto.MessageResponseDTO;
import cn.bugstack.ai.api.dto.ProposalItemResponseDTO;
import cn.bugstack.ai.api.dto.ProposalResponseDTO;
import cn.bugstack.ai.api.dto.RenameConversationRequestDTO;
import cn.bugstack.ai.api.dto.UiStateDTO;
import cn.bugstack.ai.api.dto.UserMemoryResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.model.ProposalView;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiUiStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.*;
import org.springframework.web.bind.annotation.*;

/** HTTP 入口只做协议转换、可信身份提取和响应封装。 */
@RestController
@RequestMapping("/api/v1")
public class ShoppingAiController implements IShoppingAiApi {

    private static final int MAX_ID_LENGTH = 64;
    private static final int MAX_CONVERSATION_TITLE_LENGTH = 60;
    private static final int MAX_CHAT_QUESTION_LENGTH = 2000;
    private static final int MAX_DEBUG_QUESTION_LENGTH = 1000;
    private static final int MAX_SELECTED_SKUS = 20;
    private static final int MAX_SKU_QUANTITY = 99;

    @Resource
    private IShoppingAiCase shopping;

    /** 授权检索和导购建议；此接口不执行购物车写入。 */
    @Override
    @PostMapping("/ai/chat")
    public Response<ChatResponseDTO> chat(@RequestBody ChatRequestDTO request, Principal principal) {
        String currentActor = cleanActor(principal);
        required(request);
        String conversationId = optionalId(request.getConversationId(), "会话编号");
        String question = cleanPrompt(request.getQuestion(), "问题", MAX_CHAT_QUESTION_LENGTH);
        AiUiStateVO uiState = toUiState(request.getUiState());
        var result =
            uiState != null && shopping.supportsUiState()
                ? shopping.chat(currentActor, conversationId, question, uiState)
                : shopping.chat(currentActor, conversationId, question);
        var answer = result.answer();
        var citations = answer.citations() == null ? List.<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO>of() : answer.citations();
        return ApiResponses.success(
            ChatResponseDTO.builder()
                .conversationId(result.conversationId())
                .answer(answer.answer())
                .mode(answer.mode())
                .retrievalMode(answer.retrievalMode())
                .warning(answer.warning())
                .citations(
                    citations
                        .stream()
                        .map(c -> CitationResponseDTO.builder().documentId(c.documentId()).title(c.title()).snippet(c.snippet()).build())
                        .toList()
                )
                .proposal(proposal(result.proposal()))
                .latencyMs(answer.latencyMs())
                .budgetMaxCent(answer.budgetMaxCent())
                .blocks(messageBlocks(answer.blocks()))
                .diagnostics(diagnosticsDto(answer.diagnostics()))
                .build()
        );
    }

    /** 只读 RAG 命中调试；不创建会话、不产生提案。 */
    @Override
    @PostMapping("/ai/debug/retrieval")
    public Response<KnowledgeDebugResponseDTO> debugRetrieval(@RequestBody KnowledgeDebugRequestDTO request, Principal principal) {
        String currentActor = cleanActor(principal);
        required(request);
        String question = cleanPrompt(request.getQuestion(), "问题", MAX_DEBUG_QUESTION_LENGTH);
        var result = shopping.debugRetrieval(currentActor, question, Boolean.TRUE.equals(request.getAnswerPreview()));
        var hits = result.hits() == null ? List.<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO>of() : result.hits();
        return ApiResponses.success(
            KnowledgeDebugResponseDTO.builder()
                .query(result.query())
                .retrievalMode(result.retrievalMode())
                .answerMode(result.answerMode())
                .answerPreview(result.answerPreview())
                .warning(result.warning())
                .latencyMs(result.latencyMs())
                .hits(
                    java.util.stream.IntStream.range(0, hits.size())
                        .mapToObj(i -> {
                            var c = hits.get(i);
                            return KnowledgeDebugHitResponseDTO.builder()
                                .documentId(c.documentId())
                                .title(c.title())
                                .rootId(c.rootId())
                                .version(c.documentVersion())
                                .snippet(c.snippet())
                                .rank(i + 1)
                                .score(c.score())
                                .scoreType(scoreType(result.retrievalMode()))
                                .build();
                        })
                        .toList()
                )
                .build()
        );
    }

    private String scoreType(String retrievalMode) {
        if (retrievalMode == null) return "UNKNOWN";
        return switch (retrievalMode) {
            case "REMOTE_EMBEDDING", "BM25_DEGRADED", "LOCAL_CHAR_NGRAM_DEMO" -> "RRF";
            default -> "UNKNOWN";
        };
    }

    /** 本人会话列表。 */
    @Override
    @GetMapping("/ai/conversations")
    public Response<List<ConversationResponseDTO>> conversations(
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "100") int size,
        Principal principal
    ) {
        String currentActor = cleanActor(principal);
        offset(page, size);
        return ApiResponses.success(shopping.conversations(currentActor, page, size).stream().map(ShoppingAiController::conversation).toList());
    }

    /** 重命名本人导购会话标题。 */
    @Override
    @PatchMapping("/ai/conversations/{conversationId}")
    public Response<ConversationResponseDTO> renameConversation(
        @PathVariable("conversationId") String conversationId,
        @RequestBody RenameConversationRequestDTO request,
        Principal principal
    ) {
        String currentActor = cleanActor(principal);
        String cleanConversationId = requiredId(conversationId, "会话编号");
        RenameConversationRequestDTO body = required(request);
        String cleanTitle = cleanConversationTitle(body.getTitle());
        return ApiResponses.success(conversation(shopping.renameConversation(currentActor, cleanConversationId, cleanTitle)));
    }

    private static ConversationResponseDTO conversation(cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO c) {
        require(c != null, ResponseCode.NOT_FOUND);
        return ConversationResponseDTO.builder()
            .id(c.id())
            .title(c.title())
            .createdAt(c.createdAt())
            .lastActiveAt(c.lastActiveAt())
            .summary(c.summary())
            .build();
    }

    /** 加载已重新核验知识权限的历史回答。 */
    @Override
    @GetMapping("/ai/conversations/{conversationId}/messages")
    public Response<List<MessageResponseDTO>> history(@PathVariable("conversationId") String conversationId, Principal principal) {
        String currentActor = cleanActor(principal);
        String cleanConversationId = requiredId(conversationId, "会话编号");
        return ApiResponses.success(
            shopping
                .history(currentActor, cleanConversationId)
                .stream()
                .map(m -> {
                    var citations = m.citations() == null ? List.<cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO>of() : m.citations();
                    return MessageResponseDTO.builder()
                        .id(m.id())
                        .role(m.role())
                        .content(m.content())
                        .createdAt(m.createdAt())
                        .citations(
                            citations
                                .stream()
                                .map(c -> CitationResponseDTO.builder().documentId(c.documentId()).title(c.title()).snippet(c.snippet()).build())
                                .toList()
                        )
                        .citationStatus(citationStatus(m))
                        .blocks(messageBlocks(m.blocks()))
                        .diagnostics(diagnosticsDto(m.diagnostics()))
                        .build();
                })
                .toList()
        );
    }

    private static AiTurnDiagnosticsResponseDTO diagnosticsDto(cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO d) {
        if (d == null) return null;
        return AiTurnDiagnosticsResponseDTO.builder()
            .answerSource(d.answerSource())
            .fallbackReason(d.fallbackReason())
            .genUiParseStatus(d.genUiParseStatus())
            .droppedBlockCount(d.droppedBlockCount())
            .providerHost(d.providerHost())
            .model(d.model())
            .promptTokens(d.promptTokens())
            .completionTokens(d.completionTokens())
            .reasoningTokens(d.reasoningTokens())
            .totalTokens(d.totalTokens())
            .upstreamHttpStatus(d.upstreamHttpStatus())
            .llmCalls(d.llmCalls())
            .primaryLlmCalls(d.primaryLlmCalls())
            .auxLlmCalls(d.auxLlmCalls())
            .upstreamHttpRequests(d.upstreamHttpRequests())
            .retryCount(d.retryCount())
            .succeededCalls(d.succeededCalls())
            .failedCalls(d.failedCalls())
            .usageMissingCalls(d.usageMissingCalls())
            .usageStatus(d.usageStatus())
            .usageSource(d.usageSource())
            .mode(d.mode())
            .warning(d.warning())
            .vectorDegraded(d.vectorDegraded())
            .vectorDegradeReason(d.vectorDegradeReason())
            .build();
    }

    /** 查询本人当前会话轮次状态；租约令牌只留在服务端。 */
    @Override
    @GetMapping("/ai/conversations/{conversationId}/turn/status")
    public Response<ConversationTurnStatusResponseDTO> turnStatus(@PathVariable("conversationId") String conversationId, Principal principal) {
        return ApiResponses.success(turnStatus(shopping.turnStatus(cleanActor(principal), requiredId(conversationId, "会话编号"))));
    }

    /** 请求取消当前轮次；下游尚未结束时仍返回 CANCEL_REQUESTED。 */
    @Override
    @PostMapping("/ai/conversations/{conversationId}/turn/cancel")
    public Response<ConversationTurnStatusResponseDTO> cancelTurn(@PathVariable("conversationId") String conversationId, Principal principal) {
        return ApiResponses.success(turnStatus(shopping.requestTurnCancel(cleanActor(principal), requiredId(conversationId, "会话编号"))));
    }

    private ConversationTurnStatusResponseDTO turnStatus(cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO status) {
        require(status != null, ResponseCode.NOT_FOUND);
        return ConversationTurnStatusResponseDTO.builder()
            .conversationId(status.conversationId())
            .status(status.status())
            .cancelRequestedAt(status.cancelRequestedAt())
            .build();
    }

    private List<MessageBlockResponseDTO> messageBlocks(List<cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO> blocks) {
        if (blocks == null || blocks.isEmpty()) return List.of();
        return blocks
            .stream()
            .filter(b -> b != null)
            .map(b ->
                MessageBlockResponseDTO.builder()
                    .id(b.id())
                    .kind(b.kind())
                    .text(b.isMarkdown() ? b.text() : null)
                    .component(b.isUi() ? b.component() : null)
                    .status(b.status())
                    .props(b.isUi() ? b.props() : null)
                    .build()
            )
            .toList();
    }

    private String citationStatus(cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO message) {
        if (!"assistant".equals(message.role())) return "NONE";
        if (!message.citationsRecorded()) return "MISSING";
        if (!message.citationsVisible()) return "HIDDEN";
        return message.citations() == null || message.citations().isEmpty() ? "NONE" : "AVAILABLE";
    }

    /** 本人会话产生的提案。 */
    @Override
    @GetMapping("/ai/conversations/{conversationId}/proposals")
    public Response<List<ProposalResponseDTO>> proposals(@PathVariable("conversationId") String conversationId, Principal principal) {
        String currentActor = cleanActor(principal);
        String cleanConversationId = requiredId(conversationId, "会话编号");
        return ApiResponses.success(shopping.proposalViews(currentActor, cleanConversationId).stream().map(this::proposal).toList());
    }

    /** 明确确认后，复核价格版本并单次加购。 */
    @Override
    @PostMapping("/ai/proposals/{proposalId}/confirm")
    public Response<ProposalResponseDTO> confirm(
        @PathVariable("proposalId") String proposalId,
        @RequestBody ConfirmProposalRequestDTO request,
        Principal principal
    ) {
        String currentActor = cleanActor(principal);
        String cleanProposalId = requiredId(proposalId, "提案编号");
        ConfirmProposalRequestDTO body = required(request);
        List<String> selectedSkuIds = cleanSkuIds(body.getSelectedSkuIds());
        Map<String, Integer> itemQuantities = cleanItemQuantities(body.getItemQuantities());
        return ApiResponses.success(
            proposal(
                itemQuantities.isEmpty()
                    ? shopping.confirm(currentActor, cleanProposalId, selectedSkuIds)
                    : shopping.confirm(currentActor, cleanProposalId, selectedSkuIds, itemQuantities)
            )
        );
    }

    /** 拒绝提案，不修改购物车。 */
    @Override
    @PostMapping("/ai/proposals/{proposalId}/reject")
    public Response<Void> reject(@PathVariable("proposalId") String proposalId, Principal principal) {
        String currentActor = cleanActor(principal);
        String cleanProposalId = requiredId(proposalId, "提案编号");
        shopping.reject(currentActor, cleanProposalId);
        return ApiResponses.success(null);
    }

    /** 多模态以图搜商品：校验真实图片编码并在当前校内实时现货中检索匹配商品，不执行写操作。 */
    @Override
    @PostMapping("/ai/image-search")
    public Response<ImageSearchResponseDTO> imageSearch(@RequestBody ImageSearchRequestDTO request, Principal principal) {
        String currentActor = cleanActor(principal);
        required(request);
        String encoded = request.getBase64();
        if (encoded == null || encoded.isBlank() || encoded.length() > 2_800_000) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "图片内容不能为空且不超过 2MB");
        }
        byte[] bytes;
        try {
            bytes = java.util.Base64.getDecoder().decode(encoded.strip());
        } catch (IllegalArgumentException badBase64) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "图片编码格式无效");
        }
        String filename = request.getFilename() == null ? "" : request.getFilename().strip();
        if (filename.length() > 200 || hasAnyControlChar(filename)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "图片文件名无效");
        }
        String contentType = request.getContentType() == null ? "" : request.getContentType().strip();
        if (contentType.length() > 64 || hasAnyControlChar(contentType)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "图片类型无效");
        }
        String hint = request.getHint() == null ? "" : request.getHint().strip();
        if (hint.length() > 200 || hasDisallowedControlChar(hint)) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "补充说明无效且不能超过200字");
        }
        String merchantId = optionalId(request.getMerchantId(), "商户编号");
        int limit = request.getLimit() == null ? 8 : Math.max(1, Math.min(12, request.getLimit()));
        var result = shopping.imageSearch(currentActor, filename, contentType, bytes, hint, merchantId, limit);
        return ApiResponses.success(
            ImageSearchResponseDTO.builder()
                .mode(result.mode())
                .recognizedName(result.recognizedName())
                .recognizedCategory(result.recognizedCategory())
                .keywords(result.keywords() == null ? List.of() : result.keywords())
                .summary(result.summary() == null ? "" : result.summary())
                .warning(result.warning() == null ? "" : result.warning())
                .products(result.products() == null ? List.of() : result.products().stream().map(ApiViews::product).toList())
                .build()
        );
    }

    private static String cleanActor(Principal principal) {
        String current = actor(principal);
        require(!current.isBlank(), ResponseCode.AUTH_UNAUTHENTICATED);
        require(!hasAnyControlChar(current), ResponseCode.ILLEGAL_PARAMETER);
        return text(current, "用户编号", MAX_ID_LENGTH);
    }

    private static String requiredId(String value, String field) {
        require(value != null && !hasAnyControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, MAX_ID_LENGTH);
    }

    private static String optionalId(String value, String field) {
        if (value == null || value.isEmpty()) return null;
        return requiredId(value, field);
    }

    private static String cleanPrompt(String value, String field, int maxLength) {
        require(value != null && !hasDisallowedControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, maxLength);
    }

    private static String cleanConversationTitle(String value) {
        require(value != null && !hasAnyControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, "会话标题", MAX_CONVERSATION_TITLE_LENGTH);
    }

    private static List<String> cleanSkuIds(List<String> raw) {
        require(raw != null && !raw.isEmpty() && raw.size() <= MAX_SELECTED_SKUS, ResponseCode.ILLEGAL_PARAMETER);
        TreeSet<String> sorted = new TreeSet<>();
        for (String sku : raw) {
            String cleanSku = requiredId(sku, "SKU");
            require(sorted.add(cleanSku), ResponseCode.ILLEGAL_PARAMETER);
        }
        return List.copyOf(sorted);
    }

    private static Map<String, Integer> cleanItemQuantities(Map<String, Integer> raw) {
        if (raw == null || raw.isEmpty()) return Map.of();
        require(raw.size() <= MAX_SELECTED_SKUS, ResponseCode.ILLEGAL_PARAMETER);
        Map<String, Integer> cleaned = new LinkedHashMap<>(Math.max(4, raw.size() * 2));
        for (Map.Entry<String, Integer> entry : raw.entrySet()) {
            require(entry != null, ResponseCode.ILLEGAL_PARAMETER);
            String cleanSku = requiredId(entry.getKey(), "SKU");
            Integer qty = entry.getValue();
            require(qty != null && qty >= 1 && qty <= MAX_SKU_QUANTITY, ResponseCode.ILLEGAL_PARAMETER);
            require(cleaned.putIfAbsent(cleanSku, qty) == null, ResponseCode.ILLEGAL_PARAMETER);
        }
        return Collections.unmodifiableMap(cleaned);
    }

    private static AiUiStateVO toUiState(UiStateDTO raw) {
        if (raw == null) return null;
        return AiUiStateVO.of(raw.getSelectedSkuIds(), raw.getItemQuantities(), raw.getActiveCanvasTab(), raw.getCanvasVariables());
    }

    private static boolean hasAnyControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static boolean hasDisallowedControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (Character.isISOControl(ch) && ch != '\n' && ch != '\r' && ch != '\t') return true;
        }
        return false;
    }

    private ProposalResponseDTO proposal(ProposalVO p) {
        return p == null
            ? null
            : ProposalResponseDTO.builder()
                  .id(p.id())
                  .status(p.status())
                  .expiresAt(p.expiresAt())
                  .items(
                      p
                          .items()
                          .stream()
                          .map(i -> item(i, i.productId(), i.hasProductId(), i.hasProductId() ? null : "PRODUCT_UNAVAILABLE"))
                          .toList()
                  )
                  .build();
    }

    private ProposalResponseDTO proposal(ProposalView p) {
        return ProposalResponseDTO.builder()
            .id(p.id())
            .status(p.status())
            .expiresAt(p.expiresAt())
            .items(
                p
                    .items()
                    .stream()
                    .map(i -> item(i.snapshot(), i.productId(), i.detailAvailable(), i.detailUnavailableReason()))
                    .toList()
            )
            .build();
    }

    @Override
    @GetMapping("/ai/memory")
    public Response<UserMemoryResponseDTO> userMemory(Principal principal) {
        String currentActor = cleanActor(principal);
        return ApiResponses.success(toMemoryDto(shopping.userMemory(currentActor)));
    }

    @Override
    @DeleteMapping("/ai/memory/items")
    public Response<UserMemoryResponseDTO> deleteUserMemoryItem(
        @RequestParam("field") String field,
        @RequestParam(value = "value", defaultValue = "") String value,
        Principal principal
    ) {
        String currentActor = cleanActor(principal);
        String cleanField = text(field, "记忆槽位", 32);
        String cleanValue = value == null ? "" : value.trim();
        return ApiResponses.success(toMemoryDto(shopping.removeUserMemoryItem(currentActor, cleanField, cleanValue)));
    }

    @Override
    @DeleteMapping("/ai/memory")
    public Response<UserMemoryResponseDTO> clearUserMemory(Principal principal) {
        String currentActor = cleanActor(principal);
        return ApiResponses.success(toMemoryDto(shopping.clearUserMemory(currentActor)));
    }

    private static UserMemoryResponseDTO toMemoryDto(cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO m) {
        if (m == null) {
            return UserMemoryResponseDTO.builder()
                .dietaryExclusions(List.of())
                .tastePreferences(List.of())
                .defaultPickupZone("")
                .dislikedTerms(List.of())
                .version(0)
                .build();
        }
        return UserMemoryResponseDTO.builder()
            .dietaryExclusions(m.dietaryExclusions())
            .tastePreferences(m.tastePreferences())
            .defaultPickupZone(m.defaultPickupZone())
            .typicalBudgetMinCent(m.typicalBudgetMinCent())
            .typicalBudgetMaxCent(m.typicalBudgetMaxCent())
            .dislikedTerms(m.dislikedTerms())
            .version(m.version())
            .updatedAt(m.updatedAt())
            .build();
    }

    private ProposalItemResponseDTO item(cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO i, String productId, boolean available, String reason) {
        return ProposalItemResponseDTO.builder()
            .skuId(i.skuId())
            .productId(productId)
            .merchantId(i.merchantId())
            .title(i.title())
            .specKey(i.specKey())
            .imageUrl(i.imageUrl())
            .priceCent(i.priceCent())
            .quoteVersion(i.quoteVersion())
            .quantity(i.quantity())
            .detailAvailable(available)
            .detailUnavailableReason(reason)
            .reason(i.reason() == null ? "" : i.reason())
            .available(i.available())
            .build();
    }
}
