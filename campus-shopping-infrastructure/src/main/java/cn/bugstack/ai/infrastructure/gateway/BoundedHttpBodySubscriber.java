package cn.bugstack.ai.infrastructure.gateway;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/** HTTP 响应体硬上限与可强制中止订阅器；超限或总截止时间耗尽时立即取消底层订阅强关连接。 */
public final class BoundedHttpBodySubscriber implements HttpResponse.BodySubscriber<byte[]> {

    private final int limit;
    private final ByteArrayOutputStream output = new ByteArrayOutputStream();
    private final CompletableFuture<byte[]> result = new CompletableFuture<>();
    private final AtomicReference<Flow.Subscription> subscriptionRef = new AtomicReference<>();
    private final AtomicBoolean cancelled = new AtomicBoolean(false);

    public BoundedHttpBodySubscriber(int limit) {
        if (limit < 1) throw new IllegalArgumentException("响应大小上限必须大于零");
        this.limit = limit;
    }

    /** 原子取消底层 HTTP 响应订阅，强制中止慢滴流并释放底层连接。 */
    public void cancel() {
        cancelled.set(true);
        Flow.Subscription sub = subscriptionRef.getAndSet(null);
        if (sub != null) {
            sub.cancel();
        }
        result.completeExceptionally(new IOException("AI 响应订阅已取消"));
    }

    @Override
    public CompletionStage<byte[]> getBody() {
        return result;
    }

    @Override
    public void onSubscribe(Flow.Subscription subscription) {
        if (cancelled.get()) {
            subscription.cancel();
            result.completeExceptionally(new IOException("AI 响应订阅已取消"));
            return;
        }
        subscriptionRef.set(subscription);
        if (cancelled.get()) {
            Flow.Subscription current = subscriptionRef.getAndSet(null);
            if (current != null) current.cancel();
            result.completeExceptionally(new IOException("AI 响应订阅已取消"));
            return;
        }
        subscription.request(Long.MAX_VALUE);
    }

    @Override
    public void onNext(List<ByteBuffer> buffers) {
        if (cancelled.get() || result.isDone()) return;
        for (ByteBuffer buffer : buffers) {
            if (buffer.remaining() > limit - output.size()) {
                Flow.Subscription sub = subscriptionRef.getAndSet(null);
                if (sub != null) sub.cancel();
                result.completeExceptionally(new IOException("AI 响应超过允许大小"));
                return;
            }
            byte[] bytes = new byte[buffer.remaining()];
            buffer.get(bytes);
            output.writeBytes(bytes);
        }
    }

    @Override
    public void onError(Throwable failure) {
        subscriptionRef.set(null);
        result.completeExceptionally(failure);
    }

    @Override
    public void onComplete() {
        subscriptionRef.set(null);
        result.complete(output.toByteArray());
    }
}
