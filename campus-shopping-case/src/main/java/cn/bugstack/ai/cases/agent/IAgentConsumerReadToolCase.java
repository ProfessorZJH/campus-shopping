package cn.bugstack.ai.cases.agent;

import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeQaRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeQaResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentMyOrdersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentMyOrdersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessResultVO;

/** 消费者 Agent 只读用例；不暴露 HTTP，也不包含购物车、订单或支付写操作。 */
public interface IAgentConsumerReadToolCase {
    AgentKnowledgeQaResultVO knowledgeQa(String actor, AgentKnowledgeQaRequestVO request);

    AgentMyOrdersResultVO myOrders(String actor, AgentMyOrdersRequestVO request);

    AgentPickupReadinessResultVO checkPickupReadiness(String actor, AgentPickupReadinessRequestVO request);

    AgentCompareOffersResultVO comparePublicProductOffers(String actor, AgentCompareOffersRequestVO request);
}
