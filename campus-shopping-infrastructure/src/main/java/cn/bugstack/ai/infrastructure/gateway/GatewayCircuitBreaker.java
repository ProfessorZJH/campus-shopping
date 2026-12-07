package cn.bugstack.ai.infrastructure.gateway;

import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.github.resilience4j.circuitbreaker.internal.CircuitBreakerStateMachine;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Objects;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 基于 Resilience4j 的编程式下游熔断适配器（零 Spring AOP、零 TimeLimiter）：
 * 复用行业标准时间窗熔断器并保留无锁快照与中性许可释放，便于按能力隔离故障并接入 Micrometer。
 */
public final class GatewayCircuitBreaker {

    private static final RuntimeException FAILURE_SIGNAL = new RuntimeException("downstream_failure");

    /** 轻量诊断快照，用于观测与测试断言。 */
    public record Snapshot(
        String name,
        CircuitBreaker.State state,
        long openCount,
        long rejectedCount,
        int recentFailures,
        int recentSlowCalls,
        Instant lastOpenedAt
    ) {}

    /** 单次调用准入凭证；通过原子标记与状态代次保证成功/失败/中性释放幂等且绝不跨代污染半开探针。 */
    public static final class Permit {

        private final boolean probeCall;
        private final long generation;
        private final long startedAtMillis;
        private final AtomicBoolean completed = new AtomicBoolean(false);

        private Permit(boolean probeCall, long generation, long startedAtMillis) {
            this.probeCall = probeCall;
            this.generation = generation;
            this.startedAtMillis = startedAtMillis;
        }

        public boolean halfOpenProbe() {
            return probeCall;
        }

        public boolean isCompleted() {
            return completed.get();
        }

        private boolean markCompleted() {
            return completed.compareAndSet(false, true);
        }
    }

    private final CircuitBreaker delegate;
    private final Clock clock;
    private final Object stateLock = new Object();
    private long generation = 0L;
    private final AtomicLong openCount = new AtomicLong();
    private final AtomicLong rejectedCount = new AtomicLong();
    private final AtomicReference<Instant> lastOpenedAt = new AtomicReference<>();

    public GatewayCircuitBreaker(String name) {
        this(name, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(15), Clock.systemUTC());
    }

    public GatewayCircuitBreaker(String name, int failureThreshold, Duration slidingWindow, Duration openDuration, Duration slowCallThreshold, Clock clock) {
        if (name == null || name.isBlank()) throw new IllegalArgumentException("熔断器名称不能为空");
        if (failureThreshold < 1) throw new IllegalArgumentException("失败阈值必须 >= 1");
        Objects.requireNonNull(slidingWindow, "slidingWindow");
        Objects.requireNonNull(openDuration, "openDuration");
        if (slidingWindow.isZero() || slidingWindow.isNegative()) throw new IllegalArgumentException("滑动窗口必须 > 0");
        if (openDuration.isZero() || openDuration.isNegative()) throw new IllegalArgumentException("熔断时长必须 > 0");
        this.clock = clock == null ? Clock.systemUTC() : clock;
        Duration effectiveSlowThreshold =
            slowCallThreshold != null && !slowCallThreshold.isZero() && !slowCallThreshold.isNegative() ? slowCallThreshold : Duration.ofDays(365);
        // Resilience4j OpenState 使用严格 instant.isAfter(retryAfter)，减去 1ms 保证达到 openDuration 整毫秒时立刻允许单探测。
        Duration effectiveOpenDuration = openDuration.toMillis() > 1L ? openDuration.minusMillis(1L) : openDuration;
        CircuitBreakerConfig config = CircuitBreakerConfig.custom()
            .slidingWindowType(CircuitBreakerConfig.SlidingWindowType.TIME_BASED)
            .slidingWindowSize((int) Math.max(1L, slidingWindow.toSeconds()))
            .minimumNumberOfCalls(failureThreshold)
            .failureRateThreshold(50.0f)
            .slowCallRateThreshold(50.0f)
            .slowCallDurationThreshold(effectiveSlowThreshold)
            .waitDurationInOpenState(effectiveOpenDuration)
            .permittedNumberOfCallsInHalfOpenState(1)
            .automaticTransitionFromOpenToHalfOpenEnabled(false)
            .currentTimestampFunction(Clock::millis, TimeUnit.MILLISECONDS)
            .build();
        this.delegate = new CircuitBreakerStateMachine(name, config, this.clock);
        this.delegate.getEventPublisher().onStateTransition(event -> {
            synchronized (stateLock) {
                generation++;
            }
            if (event.getStateTransition().getToState() == CircuitBreaker.State.OPEN) {
                openCount.incrementAndGet();
                lastOpenedAt.set(this.clock.instant());
            }
        });
    }

    public String name() {
        return delegate.getName();
    }

    public CircuitBreaker delegate() {
        return delegate;
    }

    public CircuitBreaker.State state() {
        return delegate.getState();
    }

    private boolean isProbeState() {
        CircuitBreaker.State current = delegate.getState();
        return current != CircuitBreaker.State.CLOSED && current != CircuitBreaker.State.OPEN;
    }

    private boolean matchesActiveCycle(Permit permit) {
        if (permit.generation != generation) return false;
        return permit.probeCall ? isProbeState() : delegate.getState() == CircuitBreaker.State.CLOSED;
    }

    /** 尝试获取下游调用准入凭证；熔断开启或探测名额耗尽时快速拒绝并返回 null。 */
    public Permit tryAcquire() {
        synchronized (stateLock) {
            if (!delegate.tryAcquirePermission()) {
                rejectedCount.incrementAndGet();
                return null;
            }
            boolean probe = delegate.getState() != CircuitBreaker.State.CLOSED;
            return new Permit(probe, generation, clock.millis());
        }
    }

    /** 记录调用成功，并按注入时钟计算耗时以识别慢调用退化。 */
    public void recordSuccess(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (stateLock) {
            if (!matchesActiveCycle(permit)) return;
            long elapsed = Math.max(0L, clock.millis() - permit.startedAtMillis);
            delegate.onSuccess(elapsed, TimeUnit.MILLISECONDS);
        }
    }

    /** 记录调用成功并显式指定耗时毫秒。 */
    public void recordSuccess(Permit permit, long durationMillis) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (stateLock) {
            if (!matchesActiveCycle(permit)) return;
            delegate.onSuccess(Math.max(0L, durationMillis), TimeUnit.MILLISECONDS);
        }
    }

    /** 记录下游健康故障（5xx / 传输异常 / 超时 / 响应破损）。 */
    public void recordFailure(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (stateLock) {
            if (!matchesActiveCycle(permit)) return;
            long elapsed = Math.max(0L, clock.millis() - permit.startedAtMillis);
            delegate.onError(elapsed, TimeUnit.MILLISECONDS, FAILURE_SIGNAL);
        }
    }

    /** 中性释放凭证（4xx / 429 / 本地准入限流 / 客户端主动取消），仅释放同代半开探测名额，绝不误判故障或串代释放。 */
    public void releaseNeutral(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (stateLock) {
            if (permit.probeCall && permit.generation == generation && isProbeState()) {
                delegate.releasePermission();
            }
        }
    }

    public Snapshot snapshot() {
        CircuitBreaker.Metrics metrics = delegate.getMetrics();
        return new Snapshot(
            delegate.getName(),
            delegate.getState(),
            openCount.get(),
            rejectedCount.get(),
            Math.max(0, metrics.getNumberOfFailedCalls()),
            Math.max(0, metrics.getNumberOfSlowCalls()),
            lastOpenedAt.get()
        );
    }
}
