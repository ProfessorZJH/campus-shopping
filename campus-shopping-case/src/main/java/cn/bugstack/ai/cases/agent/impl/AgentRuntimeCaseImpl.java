package cn.bugstack.ai.cases.agent.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.agent.IAgentRunCase;
import cn.bugstack.ai.cases.agent.IAgentRuntimeCase;
import cn.bugstack.ai.cases.agent.model.AgentRuntimeReceipt;
import cn.bugstack.ai.cases.agent.model.AgentToolInvocationCommand;
import cn.bugstack.ai.cases.agent.model.RunAgentCommand;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAgentRuntimePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAgentRunRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRunVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStageVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeToolCallVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeToolResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolInvocationResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolRegistry;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.context.annotation.Conditional;
import org.springframework.stereotype.Service;

/** Java 权限/事实裁决与 Python 模型决策之间的受控编排。 */
@Service
@Conditional(AgentRuntimeEnabledCondition.class)
public class AgentRuntimeCaseImpl implements IAgentRuntimeCase {

    private static final int MAX_ROUNDS = 4;

    private final IAgentRunCase runs;
    private final IAgentRunRepository repository;
    private final cn.bugstack.ai.cases.agent.IAgentToolInvocationCase tools;
    private final IAgentRuntimePort runtime;
    private final Clock clock;

    public AgentRuntimeCaseImpl(
        IAgentRunCase runs,
        IAgentRunRepository repository,
        cn.bugstack.ai.cases.agent.IAgentToolInvocationCase tools,
        IAgentRuntimePort runtime,
        Clock clock
    ) {
        this.runs = runs;
        this.repository = repository;
        this.tools = tools;
        this.runtime = runtime;
        this.clock = clock;
    }

    /**
     * Run 本身不包事务：start/complete/fail 和工具幂等记录由各自 Case/Repository 短操作完成，
     * Python 长调用期间不持有 MySQL 事务或行锁。
     */
    @Override
    public AgentRuntimeReceipt run(RunAgentCommand command) {
        require(command != null, ResponseCode.ILLEGAL_PARAMETER);
        AgentRunVO run = loadUsableRun(command);
        runs.start(command.actor(), run.id(), command.capabilityToken());
        AgentRuntimeResultVO result = null;
        int rounds = 0;
        try {
            String requestId = command.requestId() == null ? UUID.randomUUID().toString() : command.requestId();
            result = runtime.run(
                new AgentRuntimeCommandVO(
                    run.id(),
                    requestId,
                    command.capabilityToken(),
                    AgentRuntimeStageVO.START,
                    command.question(),
                    run.scope(),
                    run.allowedTools(),
                    null,
                    List.of()
                )
            );
            for (rounds = 1; rounds <= MAX_ROUNDS; rounds++) {
                if (result.status() == AgentRuntimeStatusVO.FINAL) {
                    runs.complete(command.actor(), run.id(), command.capabilityToken());
                    return receipt(result, rounds);
                }
                if (result.status() == AgentRuntimeStatusVO.FAILED) {
                    failRun(command, result.errorCode());
                    return receipt(result, rounds);
                }
                require(result.status() == AgentRuntimeStatusVO.TOOL_CALLS, ResponseCode.AI_UNAVAILABLE);
                require(result.continuationId() != null && !result.continuationId().isBlank(), ResponseCode.AI_UNAVAILABLE);
                List<AgentRuntimeToolResultVO> toolResults = invokeTools(command, result.toolCalls());
                if (rounds == MAX_ROUNDS) {
                    failRun(command, "ROUND_TRIP_LIMIT");
                    return new AgentRuntimeReceipt(run.id(), AgentRuntimeStatusVO.FAILED, null, "DEGRADED", "ROUND_TRIP_LIMIT", rounds, result);
                }
                AgentRunVO current = loadUsableRun(command);
                result = runtime.run(
                    new AgentRuntimeCommandVO(
                        current.id(),
                        continuationRequestId(command.requestId(), rounds),
                        command.capabilityToken(),
                        AgentRuntimeStageVO.CONTINUE,
                        null,
                        current.scope(),
                        current.allowedTools(),
                        result.continuationId(),
                        toolResults
                    )
                );
            }
            failRun(command, "ROUND_TRIP_LIMIT");
            return new AgentRuntimeReceipt(run.id(), AgentRuntimeStatusVO.FAILED, null, "DEGRADED", "ROUND_TRIP_LIMIT", rounds, result);
        } catch (AppException error) {
            failRunQuietly(command);
            throw error;
        } catch (RuntimeException error) {
            failRunQuietly(command);
            throw new AppException(ResponseCode.AI_UNAVAILABLE, error);
        }
    }

    private AgentRunVO loadUsableRun(RunAgentCommand command) {
        AgentRunVO run = repository.find(command.runId());
        require(run != null && command.actor().equals(run.userId()), ResponseCode.NOT_FOUND);
        // 由现有 Case 复核 capability、状态和唯一 turn lease，避免本编排复制权限规则。
        return runs.usable(command.actor(), run.id(), command.capabilityToken());
    }

    private List<AgentRuntimeToolResultVO> invokeTools(RunAgentCommand command, List<AgentRuntimeToolCallVO> calls) {
        require(calls != null && !calls.isEmpty(), ResponseCode.AI_UNAVAILABLE);
        List<AgentRuntimeToolResultVO> results = new ArrayList<>(calls.size());
        Set<String> callIds = new HashSet<>();
        for (AgentRuntimeToolCallVO call : calls) {
            require(callIds.add(call.callId()), ResponseCode.REQUEST_CONFLICT);
            Map<String, Object> arguments = call.arguments();
            String invocationKey = "runtime-" + Fingerprints.sha256(command.runId() + "|" + call.callId()).substring(0, 60);
            AgentToolInvocationCommand invocation = invocationCommand(command, call.name(), invocationKey, arguments);
            AgentToolInvocationResultVO result = AgentToolRegistry.SEARCH_PRODUCTS.equals(call.name())
                ? new AgentToolInvocationResultVO(tools.invoke(invocation))
                : tools.invokeResult(invocation);
            results.add(new AgentRuntimeToolResultVO(call.callId(), call.name(), result.runtimePayload(), null));
        }
        return List.copyOf(results);
    }

    private AgentToolInvocationCommand invocationCommand(RunAgentCommand command, String toolName, String invocationKey, Map<String, Object> arguments) {
        require(arguments != null, ResponseCode.ILLEGAL_PARAMETER);
        if (AgentToolRegistry.SEARCH_PRODUCTS.equals(toolName)) {
            requireKeys(arguments, Set.of("query", "limit", "merchantId"));
            return new AgentToolInvocationCommand(
                command.actor(),
                command.runId(),
                command.capabilityToken(),
                invocationKey,
                toolName,
                requiredText(arguments, "query", 2000),
                integer(arguments, "limit", 1, 20, 10),
                optionalText(arguments, "merchantId", 64)
            );
        }
        if (AgentToolRegistry.KNOWLEDGE_QA.equals(toolName)) {
            requireKeys(arguments, Set.of("question"));
            return new AgentToolInvocationCommand(
                command.actor(),
                command.runId(),
                command.capabilityToken(),
                invocationKey,
                toolName,
                requiredText(arguments, "question", 1000),
                0,
                null,
                null,
                1,
                10
            );
        }
        if (AgentToolRegistry.GET_MY_ORDERS.equals(toolName)) {
            require(arguments.containsKey("page") && arguments.containsKey("size"), ResponseCode.ILLEGAL_PARAMETER);
            requireKeys(arguments, Set.of("state", "page", "size"));
            return new AgentToolInvocationCommand(
                command.actor(),
                command.runId(),
                command.capabilityToken(),
                invocationKey,
                toolName,
                null,
                0,
                null,
                optionalState(arguments, "state"),
                integer(arguments, "page", 1, 10_000, 1),
                integer(arguments, "size", 1, 20, 10)
            );
        }
        if (AgentToolRegistry.CHECK_PICKUP_READINESS.equals(toolName)) {
            requireKeys(arguments, Set.of("orderId", "limit"));
            return AgentToolInvocationCommand.pickupReadiness(
                command.actor(),
                command.runId(),
                command.capabilityToken(),
                invocationKey,
                optionalText(arguments, "orderId", AgentPickupReadinessRequestVO.MAX_ORDER_ID_LENGTH),
                integer(arguments, "limit", 1, AgentPickupReadinessRequestVO.MAX_LIMIT, AgentPickupReadinessRequestVO.DEFAULT_LIMIT)
            );
        }
        require(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS.equals(toolName), ResponseCode.ILLEGAL_PARAMETER);
        requireKeys(arguments, Set.of("productIds", "skuIds"));
        List<String> productIds = optionalIdList(arguments, "productIds", AgentCompareOffersRequestVO.MAX_IDS, AgentCompareOffersRequestVO.MAX_ID_LENGTH);
        List<String> skuIds = optionalIdList(arguments, "skuIds", AgentCompareOffersRequestVO.MAX_IDS, AgentCompareOffersRequestVO.MAX_ID_LENGTH);
        require(
            productIds.size() + skuIds.size() >= 1 && productIds.size() + skuIds.size() <= AgentCompareOffersRequestVO.MAX_IDS,
            ResponseCode.ILLEGAL_PARAMETER
        );
        return AgentToolInvocationCommand.compareOffers(command.actor(), command.runId(), command.capabilityToken(), invocationKey, productIds, skuIds);
    }

    private void requireKeys(Map<String, Object> arguments, Set<String> allowed) {
        require(arguments.keySet().stream().allMatch(allowed::contains), ResponseCode.ILLEGAL_PARAMETER);
    }

    private String optionalState(Map<String, Object> arguments, String key) {
        Object value = arguments.get(key);
        if (value == null) return null;
        require(value instanceof String && ((String) value).length() <= 32, ResponseCode.ILLEGAL_PARAMETER);
        return ((String) value).strip();
    }

    private AgentRuntimeReceipt receipt(AgentRuntimeResultVO result, int rounds) {
        return new AgentRuntimeReceipt(result.runId(), result.status(), result.answer(), result.evidenceStatus(), result.errorCode(), rounds, result);
    }

    private void failRun(RunAgentCommand command, String errorCode) {
        try {
            runs.fail(command.actor(), command.runId(), command.capabilityToken());
        } catch (RuntimeException ignored) {
            // 原始失败优先；租约过期时不能为了记录失败重新取得权限。
        }
    }

    private void failRunQuietly(RunAgentCommand command) {
        failRun(command, "AI_UNAVAILABLE");
    }

    private String continuationRequestId(String initial, int round) {
        String prefix = initial == null ? "runtime" : initial;
        String value = prefix + "-c-" + round + "-" + UUID.randomUUID();
        return value.length() <= 128 ? value : value.substring(0, 128);
    }

    private String requiredText(Map<String, Object> arguments, String key, int max) {
        Object value = arguments.get(key);
        require(value instanceof String text && !text.isBlank() && text.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
        return ((String) value).strip();
    }

    private String optionalText(Map<String, Object> arguments, String key, int max) {
        Object value = arguments.get(key);
        if (value == null) return null;
        require(value instanceof String text && !text.isBlank() && text.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
        return ((String) value).strip();
    }

    private List<String> optionalIdList(Map<String, Object> arguments, String key, int maxCount, int maxLength) {
        Object value = arguments.get(key);
        if (value == null) return List.of();
        require(value instanceof List<?>, ResponseCode.ILLEGAL_PARAMETER);
        List<?> raw = (List<?>) value;
        require(raw.size() <= maxCount, ResponseCode.ILLEGAL_PARAMETER);
        List<String> result = new ArrayList<>(raw.size());
        for (Object item : raw) {
            require(item instanceof String text && !text.isBlank() && text.length() <= maxLength, ResponseCode.ILLEGAL_PARAMETER);
            result.add(((String) item).strip());
        }
        return List.copyOf(result);
    }

    private int integer(Map<String, Object> arguments, String key, int min, int max, int defaultValue) {
        Object value = arguments.get(key);
        if (value == null) return defaultValue;
        require(value instanceof Number && !(value instanceof Float) && !(value instanceof Double), ResponseCode.ILLEGAL_PARAMETER);
        Number number = (Number) value;
        int result = number.intValue();
        require(result >= min && result <= max && number.longValue() == result, ResponseCode.ILLEGAL_PARAMETER);
        return result;
    }
}
