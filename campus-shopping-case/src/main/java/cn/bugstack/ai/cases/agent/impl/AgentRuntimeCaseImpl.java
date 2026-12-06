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
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentOrderStateVO;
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
import java.math.BigInteger;
import java.time.Clock;
import java.util.ArrayList;
import java.util.Collection;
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
    public static final int MAX_TOOL_CALLS_PER_ROUND = 8;
    public static final int MAX_TOTAL_TOOL_CALLS = 12;
    public static final int MAX_TOOL_ARGUMENT_BYTES = 16 * 1024;
    public static final int MAX_ROUND_TOOL_ARGUMENTS_BYTES = 64 * 1024;
    public static final int MAX_TOOL_RESULT_BYTES = 128 * 1024;
    public static final int MAX_ROUND_TOOL_RESULTS_BYTES = 256 * 1024;
    private static final int MAX_PAYLOAD_DEPTH = 16;

    private record ValidatedToolCall(AgentRuntimeToolCallVO call, AgentToolInvocationCommand command) {}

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
        validateCommandFields(command);
        AgentRunVO current = loadUsableRun(command);
        runs.start(command.actor(), current.id(), command.capabilityToken());
        AgentRuntimeResultVO result = null;
        int rounds = 0;
        int totalToolCalls = 0;
        Set<String> seenCallIds = new HashSet<>();
        try {
            String requestId = command.requestId() == null ? UUID.randomUUID().toString() : command.requestId();
            result = runtime.run(
                new AgentRuntimeCommandVO(
                    current.id(),
                    requestId,
                    command.capabilityToken(),
                    AgentRuntimeStageVO.START,
                    command.question(),
                    current.scope(),
                    current.allowedTools(),
                    null,
                    List.of()
                )
            );
            for (rounds = 1; rounds <= MAX_ROUNDS; rounds++) {
                require(result != null && current.id().equals(result.runId()), ResponseCode.AI_UNAVAILABLE);
                if (result.status() == AgentRuntimeStatusVO.FINAL) {
                    require(!current.scope().expired(clock), ResponseCode.STATE_CONFLICT);
                    runs.complete(command.actor(), current.id(), command.capabilityToken());
                    return receipt(result, rounds);
                }
                if (result.status() == AgentRuntimeStatusVO.FAILED) {
                    failRun(command, result.errorCode());
                    return receipt(result, rounds);
                }
                require(result.status() == AgentRuntimeStatusVO.TOOL_CALLS, ResponseCode.AI_UNAVAILABLE);
                require(isSafeCorrelationId(result.continuationId(), 128), ResponseCode.AI_UNAVAILABLE);
                require(!current.scope().expired(clock), ResponseCode.STATE_CONFLICT);
                List<AgentRuntimeToolCallVO> calls = result.toolCalls();
                require(calls != null && !calls.isEmpty(), ResponseCode.AI_UNAVAILABLE);
                require(calls.size() <= MAX_TOOL_CALLS_PER_ROUND, ResponseCode.REQUEST_TOO_LARGE);
                require(totalToolCalls + calls.size() <= MAX_TOTAL_TOOL_CALLS, ResponseCode.REQUEST_TOO_LARGE);
                if (rounds == MAX_ROUNDS) {
                    // 已达最大轮次上限，不再执行无法继续回传给模型的工具调用。
                    failRun(command, "ROUND_TRIP_LIMIT");
                    return new AgentRuntimeReceipt(current.id(), AgentRuntimeStatusVO.FAILED, null, "DEGRADED", "ROUND_TRIP_LIMIT", rounds, result);
                }
                List<AgentRuntimeToolResultVO> toolResults = invokeTools(command, current, calls, seenCallIds);
                totalToolCalls += calls.size();
                current = loadUsableRun(command);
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
            return new AgentRuntimeReceipt(current.id(), AgentRuntimeStatusVO.FAILED, null, "DEGRADED", "ROUND_TRIP_LIMIT", rounds, result);
        } catch (AppException error) {
            failRunQuietly(command);
            throw error;
        } catch (RuntimeException error) {
            failRunQuietly(command);
            throw new AppException(ResponseCode.AI_UNAVAILABLE, error);
        }
    }

    private void validateCommandFields(RunAgentCommand command) {
        require(isSafeCorrelationId(command.actor(), 64), ResponseCode.ILLEGAL_PARAMETER);
        require(isSafeCanonicalCorrelationId(command.runId(), 64), ResponseCode.ILLEGAL_PARAMETER);
        require(isSafeCorrelationId(command.capabilityToken(), 200), ResponseCode.ILLEGAL_PARAMETER);
        if (command.requestId() != null) {
            require(isSafeCanonicalCorrelationId(command.requestId(), 128), ResponseCode.ILLEGAL_PARAMETER);
        }
        require(command.question() != null && command.question().indexOf('\0') < 0, ResponseCode.ILLEGAL_PARAMETER);
    }

    private AgentRunVO loadUsableRun(RunAgentCommand command) {
        AgentRunVO run = repository.find(command.runId());
        require(run != null, ResponseCode.NOT_FOUND);
        // 跨用户冒用或 Run 状态劫持明确返回 AUTH_FORBIDDEN，禁止进入工具层或远程 Runtime。
        require(command.actor().equals(run.userId()), ResponseCode.AUTH_FORBIDDEN);
        // 由现有 Case 复核 capability、状态和唯一 turn lease，避免本编排复制权限规则。
        AgentRunVO usable = runs.usable(command.actor(), run.id(), command.capabilityToken());
        require(usable != null && command.actor().equals(usable.userId()) && command.actor().equals(usable.scope().userId()), ResponseCode.AUTH_FORBIDDEN);
        require(!usable.scope().expired(clock), ResponseCode.STATE_CONFLICT);
        return usable;
    }

    private List<AgentRuntimeToolResultVO> invokeTools(
        RunAgentCommand command,
        AgentRunVO currentRun,
        List<AgentRuntimeToolCallVO> calls,
        Set<String> seenCallIds
    ) {
        require(calls != null && !calls.isEmpty(), ResponseCode.AI_UNAVAILABLE);
        // 两阶段执行：先对整批工具调用做白名单、契约、重复 callId 与参数大小预检，任何一项非法则整批零执行。
        List<ValidatedToolCall> validated = new ArrayList<>(calls.size());
        Set<String> batchCallIds = new HashSet<>(calls.size());
        long roundArgumentBytes = 0L;
        for (AgentRuntimeToolCallVO call : calls) {
            require(call != null, ResponseCode.AI_UNAVAILABLE);
            require(isSafeCanonicalCorrelationId(call.callId(), 128), ResponseCode.ILLEGAL_PARAMETER);
            require(isSafeCorrelationId(call.name(), 64), ResponseCode.ILLEGAL_PARAMETER);
            require(AgentToolRegistry.contains(call.name()), ResponseCode.ILLEGAL_PARAMETER);
            require(currentRun.allowedTools().contains(call.name()), ResponseCode.AUTH_FORBIDDEN);
            require(!seenCallIds.contains(call.callId()) && batchCallIds.add(call.callId()), ResponseCode.REQUEST_CONFLICT);
            Map<String, Object> arguments = call.arguments();
            require(arguments != null, ResponseCode.ILLEGAL_PARAMETER);
            long argumentBytes = estimateJsonBytes(arguments, 0, 0L, MAX_TOOL_ARGUMENT_BYTES);
            require(argumentBytes <= MAX_TOOL_ARGUMENT_BYTES, ResponseCode.REQUEST_TOO_LARGE);
            roundArgumentBytes += argumentBytes;
            require(roundArgumentBytes <= MAX_ROUND_TOOL_ARGUMENTS_BYTES, ResponseCode.REQUEST_TOO_LARGE);
            String invocationKey = "runtime-" + Fingerprints.sha256(command.runId() + "|" + call.callId()).substring(0, 60);
            AgentToolInvocationCommand invocation = invocationCommand(command, call.name(), invocationKey, arguments);
            validated.add(new ValidatedToolCall(call, invocation));
        }

        List<AgentRuntimeToolResultVO> results = new ArrayList<>(validated.size());
        long roundResultBytes = 0L;
        for (ValidatedToolCall entry : validated) {
            // 每次工具调用前后复核会话租约期限，超时立即中止后续工具调用。
            require(!currentRun.scope().expired(clock), ResponseCode.STATE_CONFLICT);
            seenCallIds.add(entry.call().callId());
            AgentToolInvocationResultVO result = AgentToolRegistry.SEARCH_PRODUCTS.equals(entry.call().name())
                ? new AgentToolInvocationResultVO(tools.invoke(entry.command()))
                : tools.invokeResult(entry.command());
            require(result != null, ResponseCode.AI_UNAVAILABLE);
            require(!currentRun.scope().expired(clock), ResponseCode.STATE_CONFLICT);
            Map<String, Object> payload = result.runtimePayload();
            long payloadBytes = estimateJsonBytes(payload, 0, 0L, MAX_TOOL_RESULT_BYTES);
            require(payloadBytes <= MAX_TOOL_RESULT_BYTES, ResponseCode.REQUEST_TOO_LARGE);
            roundResultBytes += payloadBytes;
            require(roundResultBytes <= MAX_ROUND_TOOL_RESULTS_BYTES, ResponseCode.REQUEST_TOO_LARGE);
            results.add(new AgentRuntimeToolResultVO(entry.call().callId(), entry.call().name(), payload, null));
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
        require(value instanceof String text && !containsControlChars(text) && text.length() <= 32, ResponseCode.ILLEGAL_PARAMETER);
        String filtered = AgentOrderStateVO.filter((String) value);
        return filtered.isEmpty() ? null : filtered;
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
        require(value instanceof String text && !text.isBlank() && text.indexOf('\0') < 0 && text.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
        return ((String) value).strip();
    }

    private String optionalText(Map<String, Object> arguments, String key, int max) {
        Object value = arguments.get(key);
        if (value == null) return null;
        require(value instanceof String text && !text.isBlank() && !containsControlChars(text) && text.length() <= max, ResponseCode.ILLEGAL_PARAMETER);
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
            require(
                item instanceof String text && !text.isBlank() && !containsControlChars(text) && text.length() <= maxLength,
                ResponseCode.ILLEGAL_PARAMETER
            );
            result.add(((String) item).strip());
        }
        return List.copyOf(result);
    }

    private static boolean isSafeCanonicalCorrelationId(String value, int maxLength) {
        return isSafeCorrelationId(value, maxLength) && value.indexOf('|') < 0;
    }

    private static boolean isSafeCorrelationId(String value, int maxLength) {
        return value != null && !value.isBlank() && value.length() <= maxLength && value.equals(value.strip()) && !containsControlChars(value);
    }

    private static boolean containsControlChars(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    private static long estimateJsonBytes(Object value, int depth, long current, long limit) {
        if (current > limit || depth > MAX_PAYLOAD_DEPTH) return limit + 1L;
        if (value == null) return current + 4L;
        if (value instanceof String text) return addStringBytes(current + 2L, text, limit);
        if (value instanceof Boolean) return current + 5L;
        if (value instanceof Number) return current + String.valueOf(value).length();
        if (value instanceof Map<?, ?> map) {
            long total = current + 2L;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                total = addStringBytes(total + 4L, String.valueOf(entry.getKey()), limit);
                total = estimateJsonBytes(entry.getValue(), depth + 1, total, limit);
                if (total > limit) return limit + 1L;
            }
            return total;
        }
        if (value instanceof Collection<?> items) {
            long total = current + 2L;
            for (Object item : items) {
                total = estimateJsonBytes(item, depth + 1, total + 1L, limit);
                if (total > limit) return limit + 1L;
            }
            return total;
        }
        return addStringBytes(current + 2L, String.valueOf(value), limit);
    }

    private static long addStringBytes(long current, String value, long limit) {
        if (current > limit) return limit + 1L;
        if (value == null) return current;
        long total = current;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch == '"' || ch == '\\' || ch == '\b' || ch == '\f' || ch == '\n' || ch == '\r' || ch == '\t') {
                total += 2L;
            } else if (ch < 0x20) {
                total += 6L;
            } else if (ch <= 0x7f) {
                total += 1L;
            } else if (ch <= 0x7ff) {
                total += 2L;
            } else if (Character.isHighSurrogate(ch) && i + 1 < value.length() && Character.isLowSurrogate(value.charAt(i + 1))) {
                total += 4L;
                i++;
            } else {
                total += 3L;
            }
            if (total > limit) return limit + 1L;
        }
        return total;
    }

    private int integer(Map<String, Object> arguments, String key, int min, int max, int defaultValue) {
        Object value = arguments.get(key);
        if (value == null) return defaultValue;
        if (value instanceof Integer || value instanceof Short || value instanceof Byte) {
            int result = ((Number) value).intValue();
            require(result >= min && result <= max, ResponseCode.ILLEGAL_PARAMETER);
            return result;
        }
        if (value instanceof Long longValue) {
            require(longValue >= min && longValue <= max, ResponseCode.ILLEGAL_PARAMETER);
            return longValue.intValue();
        }
        if (value instanceof BigInteger bigInt) {
            require(bigInt.compareTo(BigInteger.valueOf(min)) >= 0 && bigInt.compareTo(BigInteger.valueOf(max)) <= 0, ResponseCode.ILLEGAL_PARAMETER);
            return bigInt.intValueExact();
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
    }
}
