package cn.bugstack.ai.domain.shoppingai.service.impl;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IProposalRepository;
import cn.bugstack.ai.domain.shoppingai.model.aggregate.ProposalAggregate;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Proposal 领域能力；仓储仅维护对应业务事实。 */
@Service
public class ProposalServiceImpl implements IProposalService {

    private final IProposalRepository repository;
    private final Clock clock;
    private final IConversationService conversations;

    public ProposalServiceImpl(IProposalRepository repository, Clock clock, IConversationService conversations) {
        this.repository = repository;
        this.clock = clock;
        this.conversations = conversations;
    }

    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public ProposalVO create(String actor, String conversation, List<ProposalItemVO> items, Instant expiresAt) {
        conversations.conversation(actor, conversation, "创建提案");
        ProposalVO proposal = ProposalAggregate.create(actor, conversation, items, expiresAt, clock.instant());
        repository.insert(proposal);
        return proposal;
    }

    public ProposalVO proposal(String actor, String id) {
        return required(actor, id, false);
    }

    /** 事务内当前读（FOR UPDATE），避免 MySQL REPEATABLE READ 快照读回滚前旧状态。 */
    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public ProposalVO lockedProposal(String actor, String id) {
        return required(actor, id, true);
    }

    private ProposalVO required(String actor, String id, boolean lock) {
        ProposalVO p = repository.proposal(id, lock);
        require(p != null && actor.equals(p.userId()), ResponseCode.NOT_FOUND);
        return p;
    }

    public List<ProposalVO> proposals(String actor, String conversation) {
        conversations.conversation(actor, conversation, "历史会话");
        return repository.proposals(actor, conversation);
    }

    /** 返回 null 表示相同选择已确认；调用方只在首次确认时执行同事务加购。 */
    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public ProposalVO confirmSelection(String actor, String id, List<String> selected) {
        return confirmSelection(actor, id, selected, Map.of());
    }

    /** 返回 null 表示相同选择与数量已确认；调用方只在首次确认时执行同事务加购。 */
    @Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    @Override
    public ProposalVO confirmSelection(String actor, String id, List<String> selected, Map<String, Integer> itemQuantities) {
        require(
            selected != null && !selected.isEmpty() && selected.size() <= 20 && selected.stream().allMatch(s -> s != null && !s.isBlank() && s.length() <= 64),
            ResponseCode.ILLEGAL_PARAMETER
        );
        var ids = selected.stream().distinct().sorted().toList();
        require(ids.size() == selected.size(), ResponseCode.ILLEGAL_PARAMETER);
        Map<String, Integer> cleanQuantities = sanitizeQuantities(itemQuantities);
        ProposalVO p = required(actor, id, true);
        var aggregate = new ProposalAggregate(p);
        if (!aggregate.confirm(actor, ids, cleanQuantities, clock.instant())) return null;
        repository.proposalState(id, aggregate.getStatus(), aggregate.getSelectionHash());
        return p;
    }

    private static Map<String, Integer> sanitizeQuantities(Map<String, Integer> raw) {
        if (raw == null || raw.isEmpty()) return Map.of();
        require(raw.size() <= 20, ResponseCode.ILLEGAL_PARAMETER);
        Map<String, Integer> cleaned = new LinkedHashMap<>(Math.max(4, raw.size() * 2));
        for (Map.Entry<String, Integer> entry : raw.entrySet()) {
            require(entry != null, ResponseCode.ILLEGAL_PARAMETER);
            String key = entry.getKey();
            Integer qty = entry.getValue();
            require(key != null && !key.isBlank() && key.length() <= 64 && qty != null && qty >= 1 && qty <= 99, ResponseCode.ILLEGAL_PARAMETER);
            String normalizedKey = key.strip();
            require(
                !normalizedKey.isEmpty() && normalizedKey.length() <= 64 && cleaned.putIfAbsent(normalizedKey, qty) == null,
                ResponseCode.ILLEGAL_PARAMETER
            );
        }
        return cleaned;
    }

    @Transactional(rollbackFor = Exception.class)
    public void reject(String actor, String id) {
        ProposalVO p = required(actor, id, true);
        if (p.state() == ProposalStatusEnumVO.REJECTED) return;
        ProposalAggregate aggregate = new ProposalAggregate(p);
        aggregate.reject(actor);
        repository.proposalState(id, aggregate.getStatus(), null);
    }
}
