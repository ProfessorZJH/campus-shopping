package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.RecommendationPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 只包裹会话消息与提案的原子落库，不执行远程模型调用；同时提供带归属与输入校验的轮次租约辅助入口。 */
@Service
public class ConversationTurnCaseImpl implements IConversationTurnCase {

    private static final int MAX_ID_LENGTH = 64;
    private static final int MAX_QUESTION_LENGTH = 2000;
    private static final int MAX_ANSWER_LENGTH = 10000;
    private static final int MAX_FINGERPRINT_LENGTH = 128;
    private static final int MAX_PROPOSAL_ITEMS = RecommendationPolicy.MAX_PROPOSAL_SKUS;
    private static final int MAX_ITEM_QUANTITY = 99;

    private final IConversationService conversations;
    private final IProposalService proposals;

    public ConversationTurnCaseImpl(IConversationService conversations, IProposalService proposals) {
        this.conversations = conversations;
        this.proposals = proposals;
    }

    @Override
    public boolean supportsTurnLifecycle() {
        return true;
    }

    /** 申请 600 秒轮次租约；远程模型调用期间不持有数据库事务或行锁。 */
    @Override
    public ConversationTurnVO beginTurn(String actor, String conversationId, String question) {
        String cleanActor = cleanId(actor, "用户编号");
        String cleanConversationId = cleanOptionalId(conversationId, "会话编号");
        String cleanQuestion = cleanPrompt(question, "问题", MAX_QUESTION_LENGTH);
        if (cleanConversationId != null) {
            requireConversationOwner(cleanActor, cleanConversationId, "开始会话轮次");
        }
        ConversationTurnVO turn = conversations.beginTurn(cleanActor, cleanConversationId, cleanQuestion);
        ConversationTurnVO canonicalTurn = cleanTurn(turn);
        require(cleanActor.equals(canonicalTurn.userId()), ResponseCode.AUTH_FORBIDDEN);
        if (cleanConversationId != null) {
            require(cleanConversationId.equals(canonicalTurn.conversationId()), ResponseCode.STATE_CONFLICT);
        }
        return canonicalTurn;
    }

    /** 查询本人会话轮次状态；跨用户读取直接拒绝。 */
    public ConversationTurnStatusVO turnStatus(String actor, String conversationId) {
        String cleanActor = cleanId(actor, "用户编号");
        String cleanConversationId = cleanId(conversationId, "会话编号");
        requireConversationOwner(cleanActor, cleanConversationId, "会话状态");
        ConversationTurnStatusVO status = conversations.turnStatus(cleanActor, cleanConversationId);
        require(status != null && cleanConversationId.equals(status.conversationId()), ResponseCode.NOT_FOUND);
        return status;
    }

    /** 请求取消本人当前会话轮次；非会话所有者一律拒绝。 */
    public ConversationTurnStatusVO cancelTurn(String actor, String conversationId) {
        String cleanActor = cleanId(actor, "用户编号");
        String cleanConversationId = cleanId(conversationId, "会话编号");
        requireConversationOwner(cleanActor, cleanConversationId, "取消会话轮次");
        ConversationTurnStatusVO status = conversations.requestTurnCancel(cleanActor, cleanConversationId);
        require(status != null && cleanConversationId.equals(status.conversationId()), ResponseCode.NOT_FOUND);
        return status;
    }

    /** 校验调用者与租约归属一致后再按 turn_token 条件释放租约，防止越权清理他人或新轮次租约。 */
    @Override
    public void releaseTurn(String actor, ConversationTurnVO turn) {
        String cleanActor = cleanId(actor, "用户编号");
        ConversationTurnVO canonicalTurn = cleanTurn(turn);
        require(cleanActor.equals(canonicalTurn.userId()), ResponseCode.AUTH_FORBIDDEN);
        conversations.releaseTurn(canonicalTurn);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public ProposalVO complete(ConversationTurnVO turn, String question, String answer, List<ProposalItemVO> items, Instant expiresAt, String fingerprint) {
        return complete(turn, question, answer, items, List.of(), expiresAt, fingerprint);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        Instant expiresAt,
        String fingerprint
    ) {
        return complete(turn, question, answer, items, citations, List.of(), expiresAt, fingerprint);
    }

    @Override
    public boolean supportsMessageBlocks() {
        return true;
    }

    @Override
    public boolean supportsTurnDiagnostics() {
        return true;
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        List<MessageBlockVO> blocks,
        Instant expiresAt,
        String fingerprint
    ) {
        return complete(turn, question, answer, items, citations, blocks, expiresAt, fingerprint, null);
    }

    @Override
    @Transactional(rollbackFor = Exception.class)
    public ProposalVO complete(
        ConversationTurnVO turn,
        String question,
        String answer,
        List<ProposalItemVO> items,
        List<AiCitationVO> citations,
        List<MessageBlockVO> blocks,
        Instant expiresAt,
        String fingerprint,
        cn.bugstack.ai.domain.shoppingai.model.valobj.AiTurnDiagnosticsVO diagnostics
    ) {
        ConversationTurnVO canonicalTurn = cleanTurn(turn);
        String cleanQuestion = cleanPrompt(question, "问题", MAX_QUESTION_LENGTH);
        String cleanAnswer = cleanPrompt(answer, "回答", MAX_ANSWER_LENGTH);
        List<AiCitationVO> safeCitations = cleanCitations(citations);
        List<MessageBlockVO> safeBlocks = blocks == null ? List.of() : List.copyOf(blocks);
        String cleanFingerprint = cleanFingerprint(fingerprint);
        List<ProposalItemVO> safeItems = cleanProposalItems(items, expiresAt);

        // appendTurn 内部先以 CAS 核对当前未过期 turn_token 并释放租约，随后在同短事务内创建提案、
        // 将已落库 proposalId/commitReady/expiresAt/COMMITTED 回填到 proposal_cards 块，再写入用户/助手消息与引用；
        // 任一步骤失败触发 @Transactional 整体回滚，保证消息 blocks_json、提案与租约状态严格原子一致。
        if (safeItems.isEmpty()) {
            if (safeBlocks.isEmpty() && diagnostics == null) {
                conversations.appendTurn(canonicalTurn, cleanQuestion, cleanAnswer, safeCitations, cleanFingerprint);
            } else {
                conversations.appendTurn(canonicalTurn, cleanQuestion, cleanAnswer, safeCitations, cleanFingerprint, () -> safeBlocks, diagnostics);
            }
            return null;
        }
        AtomicReference<ProposalVO> createdProposal = new AtomicReference<>();
        conversations.appendTurn(
            canonicalTurn,
            cleanQuestion,
            cleanAnswer,
            safeCitations,
            cleanFingerprint,
            () -> {
                ProposalVO proposal = proposals.create(canonicalTurn.userId(), canonicalTurn.conversationId(), safeItems, expiresAt);
                createdProposal.set(proposal);
                return GenUiBlockHydrator.bindCommittedProposal(safeBlocks, proposal);
            },
            diagnostics
        );
        return createdProposal.get();
    }

    private void requireConversationOwner(String cleanActor, String cleanConversationId, String actionLabel) {
        ConversationVO conversation = conversations.conversation(cleanActor, cleanConversationId, actionLabel);
        require(conversation != null, ResponseCode.NOT_FOUND);
        require(cleanActor.equals(conversation.userId()), ResponseCode.AUTH_FORBIDDEN);
    }

    private static ConversationTurnVO cleanTurn(ConversationTurnVO turn) {
        require(turn != null, ResponseCode.ILLEGAL_PARAMETER);
        String cleanConversationId = cleanId(turn.conversationId(), "会话编号");
        String cleanUserId = cleanId(turn.userId(), "用户编号");
        String cleanToken = cleanId(turn.token(), "轮次租约令牌");
        // 租约令牌必须精确匹配，禁止通过裁剪前后空白伪装有效 fencing token。
        require(cleanToken.equals(turn.token()), ResponseCode.ILLEGAL_PARAMETER);
        if (cleanConversationId.equals(turn.conversationId()) && cleanUserId.equals(turn.userId())) {
            return turn;
        }
        return new ConversationTurnVO(cleanConversationId, cleanUserId, cleanToken);
    }

    private static List<AiCitationVO> cleanCitations(List<AiCitationVO> citations) {
        if (citations == null || citations.isEmpty()) return List.of();
        List<AiCitationVO> result = new ArrayList<>(citations.size());
        for (AiCitationVO citation : citations) {
            require(citation != null, ResponseCode.ILLEGAL_PARAMETER);
            result.add(citation);
        }
        return List.copyOf(result);
    }

    private static List<ProposalItemVO> cleanProposalItems(List<ProposalItemVO> items, Instant expiresAt) {
        if (items == null || items.isEmpty()) return List.of();
        require(items.size() <= MAX_PROPOSAL_ITEMS && expiresAt != null, ResponseCode.ILLEGAL_PARAMETER);
        Set<String> seenSkus = new HashSet<>();
        List<ProposalItemVO> result = new ArrayList<>(items.size());
        for (ProposalItemVO item : items) {
            require(item != null, ResponseCode.ILLEGAL_PARAMETER);
            String cleanSkuId = cleanId(item.skuId(), "SKU");
            String cleanMerchantId = cleanId(item.merchantId(), "商户编号");
            require(
                cleanSkuId.equals(item.skuId()) &&
                    cleanMerchantId.equals(item.merchantId()) &&
                    seenSkus.add(cleanSkuId) &&
                    item.priceCent() > 0 &&
                    item.quoteVersion() >= 0 &&
                    item.quantity() >= 1 &&
                    item.quantity() <= MAX_ITEM_QUANTITY,
                ResponseCode.ILLEGAL_PARAMETER
            );
            result.add(item);
        }
        return List.copyOf(result);
    }

    private static String cleanId(String value, String field) {
        require(value != null && !hasAnyControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, MAX_ID_LENGTH);
    }

    private static String cleanOptionalId(String value, String field) {
        if (value == null || value.isEmpty()) return null;
        return cleanId(value, field);
    }

    private static String cleanPrompt(String value, String field, int maxLength) {
        require(value != null && !hasDisallowedControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, maxLength);
    }

    private static String cleanFingerprint(String fingerprint) {
        if (fingerprint == null) return null;
        require(!hasAnyControlChar(fingerprint) && fingerprint.length() <= MAX_FINGERPRINT_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        return fingerprint;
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
}
