package cn.bugstack.ai.cases.agent.model;

import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolRegistry;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public record AgentToolInvocationCommand(
    String actor,
    String runId,
    String capabilityToken,
    String invocationKey,
    String toolName,
    String query,
    int limit,
    String merchantId,
    String state,
    int page,
    int size,
    String orderId,
    List<String> productIds,
    List<String> skuIds
) {
    public AgentToolInvocationCommand {
        productIds = immutableCopy(productIds);
        skuIds = immutableCopy(skuIds);
    }

    /** M2 search_products compatibility constructor. */
    public AgentToolInvocationCommand(
        String actor,
        String runId,
        String capabilityToken,
        String invocationKey,
        String toolName,
        String query,
        int limit,
        String merchantId
    ) {
        this(actor, runId, capabilityToken, invocationKey, toolName, query, limit, merchantId, null, 1, 10, null, List.of(), List.of());
    }

    /** Consumer M3 compatibility constructor. */
    public AgentToolInvocationCommand(
        String actor,
        String runId,
        String capabilityToken,
        String invocationKey,
        String toolName,
        String query,
        int limit,
        String merchantId,
        String state,
        int page,
        int size
    ) {
        this(actor, runId, capabilityToken, invocationKey, toolName, query, limit, merchantId, state, page, size, null, List.of(), List.of());
    }

    /** Consumer read-only order constructor. */
    public static AgentToolInvocationCommand orders(
        String actor,
        String runId,
        String capabilityToken,
        String invocationKey,
        String state,
        int page,
        int size
    ) {
        return new AgentToolInvocationCommand(actor, runId, capabilityToken, invocationKey, AgentToolRegistry.GET_MY_ORDERS, null, 0, null, state, page, size);
    }

    /** Consumer read-only knowledge constructor. */
    public static AgentToolInvocationCommand knowledge(String actor, String runId, String capabilityToken, String invocationKey, String question) {
        return new AgentToolInvocationCommand(actor, runId, capabilityToken, invocationKey, AgentToolRegistry.KNOWLEDGE_QA, question, 0, null, null, 1, 10);
    }

    /** Consumer read-only pickup readiness constructor. */
    public static AgentToolInvocationCommand pickupReadiness(
        String actor,
        String runId,
        String capabilityToken,
        String invocationKey,
        String orderId,
        int limit
    ) {
        return new AgentToolInvocationCommand(
            actor,
            runId,
            capabilityToken,
            invocationKey,
            AgentToolRegistry.CHECK_PICKUP_READINESS,
            null,
            limit,
            null,
            null,
            1,
            10,
            orderId,
            List.of(),
            List.of()
        );
    }

    /** Consumer read-only public offer comparison constructor. */
    public static AgentToolInvocationCommand compareOffers(
        String actor,
        String runId,
        String capabilityToken,
        String invocationKey,
        List<String> productIds,
        List<String> skuIds
    ) {
        return new AgentToolInvocationCommand(
            actor,
            runId,
            capabilityToken,
            invocationKey,
            AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS,
            null,
            0,
            null,
            null,
            1,
            10,
            null,
            productIds,
            skuIds
        );
    }

    private static List<String> immutableCopy(List<String> values) {
        if (values == null || values.isEmpty()) return List.of();
        return Collections.unmodifiableList(new ArrayList<>(values));
    }
}
