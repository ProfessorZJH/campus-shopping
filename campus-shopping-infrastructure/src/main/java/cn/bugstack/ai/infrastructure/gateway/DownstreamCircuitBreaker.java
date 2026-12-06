package cn.bugstack.ai.infrastructure.gateway;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 纯 Java 滑动时间窗熔断器（无外部依赖）：
 * 支持失败次数阈值、慢调用退化识别、熔断打开时长与单探测半开恢复；
 * 指标快照完全无锁读取，不阻塞请求主路径。
 */
public final class DownstreamCircuitBreaker {

    private static final long[] EMPTY_TIMESTAMPS = new long[0];

    public enum State {
        CLOSED,
        OPEN,
        HALF_OPEN,
    }

    /** 轻量无锁诊断快照，用于日志与监控观测。 */
    public record Snapshot(
        String name,
        State state,
        long openCount,
        long rejectedCount,
        int recentFailures,
        int recentSlowCalls,
        Instant lastOpenedAt
    ) {}

    /** 单次调用准入凭证；绑定所属代次，防止旧调用延迟结束污染后续半开探测状态。 */
    public static final class Permit {

        private final long generation;
        private final boolean halfOpenProbe;
        private final long startedAtMillis;
        private final AtomicBoolean completed = new AtomicBoolean(false);

        private Permit(long generation, boolean halfOpenProbe, long startedAtMillis) {
            this.generation = generation;
            this.halfOpenProbe = halfOpenProbe;
            this.startedAtMillis = startedAtMillis;
        }

        public boolean halfOpenProbe() {
            return halfOpenProbe;
        }

        public boolean isCompleted() {
            return completed.get();
        }

        private boolean markCompleted() {
            return completed.compareAndSet(false, true);
        }
    }

    private final String name;
    private final int failureThreshold;
    private final int slowCallThresholdCount;
    private final long slidingWindowMillis;
    private final long openDurationMillis;
    private final long slowCallThresholdMillis;
    private final Clock clock;

    private final Object lock = new Object();
    private final Deque<Long> failureTimestamps = new ArrayDeque<>();
    private final Deque<Long> slowCallTimestamps = new ArrayDeque<>();

    private volatile State state = State.CLOSED;
    private volatile long[] failureTimestampsSnapshot = EMPTY_TIMESTAMPS;
    private volatile long[] slowCallTimestampsSnapshot = EMPTY_TIMESTAMPS;
    private long generation = 0L;
    private long openUntilMillis = 0L;
    private boolean halfOpenProbeInFlight = false;

    private final AtomicLong openCount = new AtomicLong();
    private final AtomicLong rejectedCount = new AtomicLong();
    private final AtomicReference<Instant> lastOpenedAt = new AtomicReference<>();

    public DownstreamCircuitBreaker(String name) {
        this(name, 5, Duration.ofSeconds(30), Duration.ofSeconds(15), Duration.ofSeconds(15), 5, Clock.systemUTC());
    }

    public DownstreamCircuitBreaker(
        String name,
        int failureThreshold,
        Duration slidingWindow,
        Duration openDuration,
        Duration slowCallThreshold,
        Clock clock
    ) {
        this(name, failureThreshold, slidingWindow, openDuration, slowCallThreshold, failureThreshold, clock);
    }

    public DownstreamCircuitBreaker(
        String name,
        int failureThreshold,
        Duration slidingWindow,
        Duration openDuration,
        Duration slowCallThreshold,
        int slowCallThresholdCount,
        Clock clock
    ) {
        if (name == null || name.isBlank()) throw new IllegalArgumentException("熔断器名称不能为空");
        if (failureThreshold < 1) throw new IllegalArgumentException("失败阈值必须 >= 1");
        if (slowCallThresholdCount < 1) throw new IllegalArgumentException("慢调用阈值必须 >= 1");
        Objects.requireNonNull(slidingWindow, "slidingWindow");
        Objects.requireNonNull(openDuration, "openDuration");
        if (slidingWindow.isZero() || slidingWindow.isNegative()) throw new IllegalArgumentException("滑动窗口必须 > 0");
        if (openDuration.isZero() || openDuration.isNegative()) throw new IllegalArgumentException("熔断时长必须 > 0");
        this.name = name;
        this.failureThreshold = failureThreshold;
        this.slowCallThresholdCount = slowCallThresholdCount;
        this.slidingWindowMillis = slidingWindow.toMillis();
        this.openDurationMillis = openDuration.toMillis();
        this.slowCallThresholdMillis = slowCallThreshold == null || slowCallThreshold.isNegative() ? 0L : slowCallThreshold.toMillis();
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    public String name() {
        return name;
    }

    public State state() {
        return state;
    }

    /** 尝试获取下游调用准入凭证；熔断开启或已有半开探测在途时快速拒绝并返回 null。 */
    public Permit tryAcquire() {
        synchronized (lock) {
            long now = clock.millis();
            if (state == State.CLOSED) {
                evictExpiredLocked(now);
                return new Permit(generation, false, now);
            }
            if (state == State.OPEN) {
                if (now >= openUntilMillis) {
                    state = State.HALF_OPEN;
                    generation++;
                    halfOpenProbeInFlight = true;
                    return new Permit(generation, true, now);
                }
                rejectedCount.incrementAndGet();
                return null;
            }
            // HALF_OPEN 状态仅放行单个探测请求，其余并发请求快速失败。
            if (!halfOpenProbeInFlight) {
                generation++;
                halfOpenProbeInFlight = true;
                return new Permit(generation, true, now);
            }
            rejectedCount.incrementAndGet();
            return null;
        }
    }

    /** 记录调用成功，并按调用耗时识别慢调用退化。 */
    public void recordSuccess(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        recordSuccessDuration(permit, -1L);
    }

    /** 记录调用成功并显式指定耗时毫秒，便于精细观测或外部计时接入。 */
    public void recordSuccess(Permit permit, long durationMillis) {
        if (permit == null || !permit.markCompleted()) return;
        recordSuccessDuration(permit, Math.max(0L, durationMillis));
    }

    private void recordSuccessDuration(Permit permit, long explicitDurationMillis) {
        synchronized (lock) {
            long now = clock.millis();
            long durationMillis = explicitDurationMillis >= 0L ? explicitDurationMillis : Math.max(0L, now - permit.startedAtMillis);
            boolean slow = slowCallThresholdMillis > 0L && durationMillis >= slowCallThresholdMillis;
            if (permit.halfOpenProbe) {
                if (state == State.HALF_OPEN && permit.generation == this.generation) {
                    halfOpenProbeInFlight = false;
                    if (slow) {
                        tripOpenLocked(now);
                    } else {
                        state = State.CLOSED;
                        generation++;
                        failureTimestamps.clear();
                        slowCallTimestamps.clear();
                        failureTimestampsSnapshot = EMPTY_TIMESTAMPS;
                        slowCallTimestampsSnapshot = EMPTY_TIMESTAMPS;
                    }
                }
                return;
            }
            if (state == State.CLOSED && permit.generation == this.generation) {
                evictExpiredLocked(now);
                if (slow) {
                    slowCallTimestamps.addLast(now);
                    slowCallTimestampsSnapshot = toArray(slowCallTimestamps);
                    if (slowCallTimestamps.size() >= slowCallThresholdCount) {
                        tripOpenLocked(now);
                    }
                }
            }
        }
    }

    /** 记录下游故障；在窗口内达到失败阈值时打开熔断，或在半开探测失败时立即重开。 */
    public void recordFailure(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (lock) {
            long now = clock.millis();
            if (permit.halfOpenProbe) {
                if (state == State.HALF_OPEN && permit.generation == this.generation) {
                    halfOpenProbeInFlight = false;
                    tripOpenLocked(now);
                }
                return;
            }
            if (state == State.CLOSED && permit.generation == this.generation) {
                evictExpiredLocked(now);
                failureTimestamps.addLast(now);
                failureTimestampsSnapshot = toArray(failureTimestamps);
                if (failureTimestamps.size() >= failureThreshold) {
                    tripOpenLocked(now);
                }
            }
        }
    }

    /** 释放非下游健康原因结束的凭证（如客户端主动取消、参数校验 4xx），不计入故障也不卡死半开探测槽。 */
    public void releaseNeutral(Permit permit) {
        if (permit == null || !permit.markCompleted()) return;
        synchronized (lock) {
            if (permit.halfOpenProbe && state == State.HALF_OPEN && permit.generation == this.generation) {
                halfOpenProbeInFlight = false;
            }
        }
    }

    /** 无锁读取当前熔断器指标快照。 */
    public Snapshot snapshot() {
        long cutoff = clock.millis() - slidingWindowMillis;
        return new Snapshot(
            name,
            state,
            openCount.get(),
            rejectedCount.get(),
            countWithinWindow(failureTimestampsSnapshot, cutoff),
            countWithinWindow(slowCallTimestampsSnapshot, cutoff),
            lastOpenedAt.get()
        );
    }

    private void tripOpenLocked(long now) {
        state = State.OPEN;
        generation++;
        halfOpenProbeInFlight = false;
        openUntilMillis = now + openDurationMillis;
        lastOpenedAt.set(Instant.ofEpochMilli(now));
        openCount.incrementAndGet();
    }

    private void evictExpiredLocked(long now) {
        long cutoff = now - slidingWindowMillis;
        boolean failureChanged = false;
        while (!failureTimestamps.isEmpty() && failureTimestamps.peekFirst() < cutoff) {
            failureTimestamps.pollFirst();
            failureChanged = true;
        }
        if (failureChanged) failureTimestampsSnapshot = toArray(failureTimestamps);

        boolean slowChanged = false;
        while (!slowCallTimestamps.isEmpty() && slowCallTimestamps.peekFirst() < cutoff) {
            slowCallTimestamps.pollFirst();
            slowChanged = true;
        }
        if (slowChanged) slowCallTimestampsSnapshot = toArray(slowCallTimestamps);
    }

    private static int countWithinWindow(long[] timestamps, long cutoff) {
        int count = 0;
        for (long ts : timestamps) {
            if (ts >= cutoff) count++;
        }
        return count;
    }

    private static long[] toArray(Deque<Long> deque) {
        if (deque.isEmpty()) return EMPTY_TIMESTAMPS;
        long[] arr = new long[deque.size()];
        int i = 0;
        for (Long ts : deque) arr[i++] = ts;
        return arr;
    }
}
