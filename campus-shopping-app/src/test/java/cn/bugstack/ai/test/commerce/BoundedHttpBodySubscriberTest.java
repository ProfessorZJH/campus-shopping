package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;

import cn.bugstack.ai.infrastructure.gateway.BoundedHttpBodySubscriber;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.junit.jupiter.api.Test;

/** 真实 JDK HttpServer/HttpClient 验证生产响应订阅器的字节上限与超时取消（从原 scripts/verification/HttpBodyCheck.java 迁移）。 */
class BoundedHttpBodySubscriberTest {

    @Test
    void enforcesByteLimitAndTotalResponseTimeout() throws Exception {
        assertThrows(IllegalArgumentException.class, () -> new BoundedHttpBodySubscriber(0));

        var executor = Executors.newCachedThreadPool();
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(executor);
        server.createContext("/ok", e -> {
            byte[] data = "实际HTTP正文".getBytes(StandardCharsets.UTF_8);
            e.sendResponseHeaders(200, data.length);
            try (var out = e.getResponseBody()) {
                out.write(data);
            }
        });
        server.createContext("/limit", e -> {
            byte[] data = new byte[64];
            e.sendResponseHeaders(200, data.length);
            try (var out = e.getResponseBody()) {
                out.write(data);
            }
        });
        server.createContext("/over", e -> {
            e.sendResponseHeaders(200, 0);
            try (var out = e.getResponseBody()) {
                out.write(new byte[65]);
            }
        });
        server.createContext("/slow", e -> {
            e.sendResponseHeaders(200, 0);
            try (var out = e.getResponseBody()) {
                out.write(1);
                out.flush();
                Thread.sleep(1500);
                out.write(2);
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
            } catch (IOException ignored) {
                // 客户端按预期超时关闭。
            }
        });
        server.start();
        try {
            var client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
            String url = "http://127.0.0.1:" + server.getAddress().getPort();

            var response = client.send(HttpRequest.newBuilder(URI.create(url + "/ok")).build(), i -> new BoundedHttpBodySubscriber(64));
            assertEquals("实际HTTP正文", new String(response.body(), StandardCharsets.UTF_8));

            response = client.send(HttpRequest.newBuilder(URI.create(url + "/limit")).build(), i -> new BoundedHttpBodySubscriber(64));
            assertEquals(64, response.body().length);

            assertThrows(IOException.class, () ->
                client.send(HttpRequest.newBuilder(URI.create(url + "/over")).build(), i -> new BoundedHttpBodySubscriber(64))
            );

            var pending = client.sendAsync(HttpRequest.newBuilder(URI.create(url + "/slow")).build(), i -> new BoundedHttpBodySubscriber(64));
            try {
                assertThrows(TimeoutException.class, () -> pending.get(200, TimeUnit.MILLISECONDS));
            } finally {
                pending.cancel(true);
            }
            assertTrue(pending.isDone() && pending.isCompletedExceptionally());
        } finally {
            server.stop(0);
            executor.shutdownNow();
            executor.awaitTermination(3, TimeUnit.SECONDS);
        }
    }
}
