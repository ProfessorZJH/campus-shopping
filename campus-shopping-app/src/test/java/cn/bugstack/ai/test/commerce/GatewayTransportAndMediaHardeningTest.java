package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.gateway.BoundedHttpBodySubscriber;
import cn.bugstack.ai.infrastructure.gateway.QiniuObjectGateway;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.core.json.JsonReadFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.Configuration;
import com.qiniu.storage.Region;
import com.qiniu.storage.UpCompletionHandler;
import com.qiniu.storage.UploadManager;
import com.qiniu.storage.model.DefaultPutRet;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.annotation.Transactional;

/**
 * Wave 6 网关传输与媒体安全加固测试：覆盖 AgentRuntimeGateway 有界读取、重定向阻断、
 * 畸形/NaN/非 JSON 载荷拒绝、头注入拦截、截止预算内单次重试、密钥脱敏，以及 QiniuObjectGateway
 * 对象键防穿越、PNG/JPEG/WEBP 扩展名与魔数强绑定、多态脚本拦截、SSRF 防护与零凭据泄露。
 */
@ExtendWith(OutputCaptureExtension.class)
class GatewayTransportAndMediaHardeningTest {

    private static final Instant FIXED_NOW = Instant.parse("2026-12-07T00:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);
    private static final String SERVICE_KEY = "service-key-w6-hardening-secret-9876543210";
    private static final String CAPABILITY = "cap-w6-hardening-secret-token-abcdef";
    private static final String VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    private final ObjectMapper mapper = new ObjectMapper();
    private HttpServer primaryServer;
    private HttpServer secondaryServer;

    @AfterEach
    void tearDown() {
        MDC.clear();
        if (primaryServer != null) {
            primaryServer.stop(0);
            primaryServer = null;
        }
        if (secondaryServer != null) {
            secondaryServer.stop(0);
            secondaryServer = null;
        }
    }

    // ==================== 1. BoundedHttpBodySubscriber 有界流式读取加固 ====================

    @Test
    void boundedHttpBodySubscriberPreservesSplitUtf8AcrossByteBuffersAndCancelsOnOverflow() throws Exception {
        // 1) 多字节 UTF-8（中文与 emoji）跨 ByteBuffer 边界与多次 onNext 完整保留，绝不出现乱码截断。
        String text = "校园导购🍵推荐🎉多字节UTF8";
        byte[] raw = text.getBytes(StandardCharsets.UTF_8);
        BoundedHttpBodySubscriber okSub = new BoundedHttpBodySubscriber(raw.length);
        AtomicBoolean okCancelled = new AtomicBoolean();
        okSub.onSubscribe(
            new Flow.Subscription() {
                @Override
                public void request(long n) {}

                @Override
                public void cancel() {
                    okCancelled.set(true);
                }
            }
        );
        // 故意在第 1/2/4/7 字节等 UTF-8 多字节字符中间切分，单次 onNext 传多块 List<ByteBuffer>。
        okSub.onNext(List.of(ByteBuffer.wrap(raw, 0, 1), ByteBuffer.wrap(raw, 1, 3), ByteBuffer.wrap(raw, 4, 5)));
        okSub.onNext(List.of(ByteBuffer.wrap(raw, 9, raw.length - 9)));
        okSub.onComplete();
        assertFalse(okCancelled.get());
        assertEquals(text, new String(okSub.getBody().toCompletableFuture().get(), StandardCharsets.UTF_8));

        // 2) List<ByteBuffer> 中途越界时立即调用 subscription.cancel() 并停止缓冲后续 ByteBuffer。
        BoundedHttpBodySubscriber overSub = new BoundedHttpBodySubscriber(10);
        AtomicBoolean overCancelled = new AtomicBoolean();
        overSub.onSubscribe(
            new Flow.Subscription() {
                @Override
                public void request(long n) {}

                @Override
                public void cancel() {
                    overCancelled.set(true);
                }
            }
        );
        ByteBuffer first = ByteBuffer.wrap(new byte[6]);
        ByteBuffer second = ByteBuffer.wrap(new byte[5]);
        ByteBuffer third = ByteBuffer.wrap(new byte[1024]);
        overSub.onNext(List.of(first, second, third));
        assertTrue(overCancelled.get(), "超限时必须立即取消订阅");
        assertEquals(5, second.remaining(), "越界 buffer 不得被读取缓冲");
        assertEquals(1024, third.remaining(), "越界后的剩余 buffer 不得被读取缓冲");
        ExecutionException ex = assertThrows(ExecutionException.class, () -> overSub.getBody().toCompletableFuture().get());
        assertTrue(ex.getCause() instanceof IOException);
    }

    // ==================== 2. QiniuObjectGateway 媒体、对象键与 SSRF 加固 ====================

    @Test
    void qiniuGatewayRejectsPathTraversalEncodedTraversalControlCharsAndOversizedObjectKeys() throws Exception {
        QiniuObjectGateway gateway = qiniuGateway("ak-w6-key", "sk-w6-key", "cdn.example.com", true);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        byte[] png = realPng();
        String uuid = UUID.randomUUID().toString();
        List<String> maliciousKeys = Arrays.asList(
            null,
            "",
            "../qiniu/" + uuid + ".png",
            "qiniu/../" + uuid + ".png",
            "qiniu/..\\" + uuid + ".png",
            "/qiniu/" + uuid + ".png",
            "\\qiniu\\" + uuid + ".png",
            "qiniu/%2e%2e/" + uuid + ".png",
            "qiniu/%2E%2E/" + uuid + ".png",
            "qiniu/%2f" + uuid + ".png",
            "qiniu/%2F" + uuid + ".png",
            "qiniu/" + uuid + "%00.png",
            "qiniu/" + uuid + ".png\0",
            "qiniu/" + uuid + ".png\r\nX-Inject: 1",
            "qiniu/" + uuid + ".png\n",
            "qiniu/" + uuid + ".svg",
            "qiniu/" + uuid + ".html",
            "qiniu/" + uuid + ".gif",
            "qiniu/" + uuid + ".PNG",
            "qiniu/" + uuid.toUpperCase() + ".png",
            "qiniu/" + uuid + ".png?download=1",
            "qiniu/" + uuid + ".png#frag",
            "qiniu/" + "a".repeat(256) + ".png",
            "qiniu/" + uuid + "$.png"
        );
        for (String badKey : maliciousKeys) {
            assertFalse(QiniuObjectGateway.isValidObjectKey(badKey), "非法对象键必须拒绝: " + badKey);
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(png, badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(png, badKey, "image/png"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.delete(badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.downloadUrl(badKey));
        }

        verifyNoInteractions(uploadManager, bucketManager);
        assertEquals(0, gateway.uploadCircuitBreaker().snapshot().recentFailures());
    }

    @Test
    void qiniuGatewayEnforcesExtensionMagicMatchAndRejectsZeroByteTruncatedOversizedAndPolyglotImages() throws Exception {
        QiniuObjectGateway gateway = qiniuGateway("ak-w6-media", "sk-w6-media", "cdn.example.com", true);
        UploadManager uploadManager = mock(UploadManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);

        byte[] validPng = realPng();
        byte[] validJpeg = realJpeg();
        byte[] validWebp = validWebp();

        String pngKey = "qiniu/" + UUID.randomUUID() + ".png";
        String jpgKey = "qiniu/" + UUID.randomUUID() + ".jpg";
        String jpegKey = "qiniu/" + UUID.randomUUID() + ".jpeg";
        String webpKey = "qiniu/" + UUID.randomUUID() + ".webp";

        // 1) 零字节、空数组、超大文件拒绝。
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(null, pngKey));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(new byte[0], pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(null, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(new byte[0], pngKey, "image/png"));
        byte[] oversized = new byte[QiniuObjectGateway.MAX_UPLOAD_BYTES + 1];
        System.arraycopy(validPng, 0, oversized, 0, validPng.length);
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversized, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversized, pngKey, "image/png"));

        // 2) 截断魔数头拒绝（PNG 缺 IHDR、JPEG 仅 2/3 字节或非法标记、WEBP 缺 WEBP 或 VP8 chunk）。
        byte[] truncatedPng4 = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47 };
        byte[] truncatedPng8 = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        byte[] truncatedJpeg2 = new byte[] { (byte) 0xFF, (byte) 0xD8 };
        byte[] truncatedJpeg3 = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF };
        byte[] badJpegMarker = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, 0x00, 0x10, 0x20 };
        byte[] truncatedWebp8 = "RIFF\u0020\u0000\u0000\u0000".getBytes(StandardCharsets.ISO_8859_1);
        byte[] truncatedWebp12 = "RIFF\u0020\u0000\u0000\u0000WEBP".getBytes(StandardCharsets.ISO_8859_1);
        byte[] fakeRiffAvi = "RIFF\u0020\u0000\u0000\u0000AVI list".getBytes(StandardCharsets.ISO_8859_1);

        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng4, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng8, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedPng8, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedJpeg2, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedJpeg3, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(badJpegMarker, jpgKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedWebp8, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(truncatedWebp12, webpKey, "image/webp"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(fakeRiffAvi, webpKey, "image/webp"));

        // 3) 扩展名与实际魔数或 MIME 不匹配全部拒绝。
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, jpgKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, jpegKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, webpKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validPng, pngKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validJpeg, jpgKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(validWebp, webpKey, "image/png"));

        // 4) 伪装为合法 PNG/JPEG/WEBP 的 SVG/HTML/Script 多态载荷全部拒绝；含二进制噪声的合法图片不得误杀。
        byte[] pngScriptPolyglot = concat(validPng, "<script>alert(1)</script>");
        byte[] pngSvgPolyglot = concat(validPng, "<SVG xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>");
        byte[] pngSlashSvgPolyglot = concat(validPng, "<svg/onload=alert(1)>");
        byte[] jpegHtmlPolyglot = concat(validJpeg, "<!DOCTYPE html><html><body onerror=alert(1)></body></html>");
        byte[] webpIframePolyglot = concat(validWebp, "<iframe src=\"javascript:alert(1)\"></iframe>");

        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngScriptPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngSvgPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(pngSlashSvgPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(jpegHtmlPolyglot));
        assertTrue(QiniuObjectGateway.containsActiveMarkupPolyglot(webpIframePolyglot));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngScriptPolyglot, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngSvgPolyglot, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(pngSlashSvgPolyglot, pngKey, "image/png"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(jpegHtmlPolyglot, jpgKey, "image/jpeg"));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(webpIframePolyglot, webpKey, "image/webp"));

        // 合法二进制压缩流偶然出现未闭合控制字节噪声（如 <svg\0 / <script\x81 / onload=\0）时不得产生误报。
        byte[] benignBinaryWithNoise = concatBytes(validPng, new byte[] {
            '<',
            'S',
            'v',
            'g',
            ' ',
            0x00,
            (byte) 0xFF,
            '<',
            's',
            'c',
            'r',
            'i',
            'p',
            't',
            (byte) 0x81,
            'o',
            'n',
            'l',
            'o',
            'a',
            'd',
            '=',
            0x00,
        });
        assertFalse(QiniuObjectGateway.containsActiveMarkupPolyglot(benignBinaryWithNoise));
        assertTrue(QiniuObjectGateway.isValidImagePayload(benignBinaryWithNoise, pngKey));

        // 伪造 0x0 宽高或非法 IHDR 长度的 24 字节 PNG 必须拒绝。
        byte[] zeroDimPng = new byte[] {
            (byte) 0x89,
            0x50,
            0x4E,
            0x47,
            0x0D,
            0x0A,
            0x1A,
            0x0A,
            0x00,
            0x00,
            0x00,
            0x0D,
            'I',
            'H',
            'D',
            'R',
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x00,
            0x01,
        };
        assertFalse(QiniuObjectGateway.isValidImagePayload(zeroDimPng, pngKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(zeroDimPng, pngKey, "image/png"));

        verifyNoInteractions(uploadManager);
        assertEquals(0, gateway.uploadCircuitBreaker().snapshot().recentFailures());

        // 5) 合法 1x1 与常规 PNG / JPEG / WEBP（VP8/VP8L/VP8X）魔数 + 匹配扩展名 + 匹配 MIME 均可通过并传递精确 MIME。
        byte[] tinyPng1x1 = realPng(1, 1);
        byte[] tinyJpeg1x1 = realJpeg(1, 1);
        byte[] vp8lWebp = Arrays.copyOf(validWebp, validWebp.length);
        vp8lWebp[15] = 'L';
        byte[] vp8xWebp = Arrays.copyOf(validWebp, validWebp.length);
        vp8xWebp[15] = 'X';
        assertTrue(QiniuObjectGateway.isValidPngHeader(validPng));
        assertTrue(QiniuObjectGateway.isValidJpegHeader(validJpeg));
        assertTrue(QiniuObjectGateway.isValidWebpHeader(validWebp));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validPng, pngKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(tinyPng1x1, pngKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validJpeg, jpgKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(tinyJpeg1x1, jpgKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validJpeg, jpegKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(validWebp, webpKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(vp8lWebp, webpKey));
        assertTrue(QiniuObjectGateway.isValidImagePayload(vp8xWebp, webpKey));

        doAnswer(inv -> {
            String key = inv.getArgument(1);
            UpCompletionHandler cb = inv.getArgument(6);
            com.qiniu.http.Response ok = mock(com.qiniu.http.Response.class);
            when(ok.isOK()).thenReturn(true);
            DefaultPutRet ret = new DefaultPutRet();
            ret.key = key;
            ret.hash = "hash-ok";
            when(ok.jsonToObject(DefaultPutRet.class)).thenReturn(ret);
            cb.complete(key, ok);
            return null;
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());

        assertEquals(pngKey, gateway.upload(validPng, pngKey, "image/png"));
        assertEquals(jpgKey, gateway.upload(validJpeg, jpgKey, "image/jpeg"));
        assertEquals(jpegKey, gateway.upload(validJpeg, jpegKey, "image/jpeg"));
        assertEquals(webpKey, gateway.upload(validWebp, webpKey, "image/webp"));

        verify(uploadManager).asyncPut(any(byte[].class), eq(pngKey), anyString(), any(), eq("image/png"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(jpgKey), anyString(), any(), eq("image/jpeg"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(jpegKey), anyString(), any(), eq("image/jpeg"), eq(true), any());
        verify(uploadManager).asyncPut(any(byte[].class), eq(webpKey), anyString(), any(), eq("image/webp"), eq(true), any());
    }

    @Test
    void qiniuGatewayBlocksMetadataIpv6MappedObfuscatedIpsUserinfoAndDnsRebindingWhileKeepingStubCompat() {
        List<String> blockedHosts = List.of(
            // 云元数据（含尾随点、大写与子域）
            "169.254.169.254",
            "100.100.100.200",
            "metadata.goog",
            "metadata.goog.",
            "METADATA.GOOG",
            "METADATA.GOOG.",
            "sub.metadata.goog",
            "metadata.google.internal",
            "metadata.tencentyun.com",
            "metadata.azure.com",
            "metadata.aliyuncs.com",
            "sub.metadata.aliyuncs.com",
            "instance-data.ec2.internal",
            // IPv6 链路本地（含 zone ID）/ ULA / IPv4-mapped & IPv4-translated / 回环
            "fe80::1",
            "[fe80::1]",
            "fe80::1%eth0",
            "fe80::1%25eth0",
            "[fe80::1%25eth0]",
            "fd00::1",
            "[fd00::1]",
            "fc00::1",
            "::1",
            "[::1]",
            "::ffff:127.0.0.1",
            "[::ffff:127.0.0.1]",
            "::ffff:169.254.169.254",
            "[::ffff:169.254.169.254]",
            "::ffff:0:169.254.169.254",
            "[::ffff:0:169.254.169.254]",
            // DNS 重绑定后缀与根域
            "nip.io",
            "127.0.0.1.nip.io",
            "sslip.io",
            "169.254.169.254.sslip.io",
            "xip.io",
            "10.0.0.1.xip.io",
            "rbndr.us",
            "7f000001.a9fea9fe.rbndr.us",
            "localtest.me",
            "sub.localtest.me",
            "sub.lvh.me",
            "sub.vcap.me",
            "sub.traefik.me",
            "sub.localho.st",
            // URL userinfo 与定界符走私
            "user:pass@cdn.example.com",
            "https://user:pass@cdn.example.com",
            "cdn.example.com@169.254.169.254",
            "https://cdn.example.com",
            "cdn.example.com:443",
            "cdn.example.com/path",
            // 混淆整数 / 八进制 / 十六进制 / 短格式 IP
            "2130706433",
            "2852039166",
            "1684300900",
            "0x7f000001",
            "0X7F000001",
            "0xa9fea9fe",
            "0x7f.0x0.0x0.0x1",
            "0xa9.0xfe.0xa9.0xfe",
            "0177.0.0.1",
            "017700000001",
            "0251.0376.0251.0376",
            "127.1",
            "169.254.43518"
        );
        for (String host : blockedHosts) {
            assertFalse(QiniuObjectGateway.isSafeDownloadHost(host), "SSRF 主机必须拒绝: " + host);
        }

        // 构造期与运行期篡改均拦截
        assertThrows(IllegalStateException.class, () ->
            new QiniuObjectGateway(qiniuProps("ak-ssrf", "sk-ssrf", "metadata.google.internal", true), FIXED_CLOCK)
        );
        assertThrows(IllegalStateException.class, () -> new QiniuObjectGateway(qiniuProps("ak-ssrf", "sk-ssrf", "169.254.169.254.nip.io", true), FIXED_CLOCK));

        ProductImageStorageProperties mutableProps = qiniuProps("ak-ssrf", "sk-ssrf", "cdn.example.com", true);
        QiniuObjectGateway gw = new QiniuObjectGateway(mutableProps, FIXED_CLOCK);
        String key = "qiniu/" + UUID.randomUUID() + ".png";
        assertTrue(gw.downloadUrl(key).startsWith("https://cdn.example.com/" + key + "?"));

        for (String mutated : List.of("::ffff:169.254.169.254", "2852039166", "0x7f000001", "user:pass@cdn.example.com", "169.254.169.254.sslip.io")) {
            mutableProps.getQiniu().setDownloadDomain(mutated);
            assertCode(ResponseCode.UN_ERROR, () -> gw.downloadUrl(key));
        }

        // 保留测试构造器传入本机 127.0.0.1 上传 stub Configuration 的兼容性（下载域名仍为公网域名）。
        Region localStubRegion = new Region.Builder().srcUpHost("http://127.0.0.1:18080").build();
        Configuration stubConfig = Configuration.create(localStubRegion);
        stubConfig.useHttpsDomains = false;
        QiniuObjectGateway stubCompatGateway = new QiniuObjectGateway(qiniuProps("ak-stub", "sk-stub", "cdn.example.com", true), FIXED_CLOCK, stubConfig);
        assertTrue(stubCompatGateway.uploadEnabled());
        assertTrue(stubCompatGateway.downloadUrl(key).startsWith("https://cdn.example.com/" + key + "?"));
    }

    @Test
    void qiniuGatewayNeverLeaksCredentialsUploadTokenOrDownloadSignedToken(CapturedOutput output) throws Exception {
        String ak = "ak_w6_secret_access_key_4455";
        String sk = "sk_w6_secret_signing_key_6677";
        ProductImageStorageProperties props = qiniuProps(ak, sk, "cdn.example.com", true);
        QiniuObjectGateway gateway = new QiniuObjectGateway(props, FIXED_CLOCK);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        String key = "qiniu/" + UUID.randomUUID() + ".png";
        String signedUrl = gateway.downloadUrl(key);
        assertNotNull(signedUrl);
        String signedToken = signedUrl.substring(signedUrl.indexOf("token=") + "token=".length());

        AtomicReference<String> capturedUploadToken = new AtomicReference<>();
        doAnswer(inv -> {
            String tok = inv.getArgument(2);
            capturedUploadToken.set(tok);
            throw new IOException("Upload failed ak=" + ak + " sk=" + sk + " token=" + tok + " dl=" + signedToken);
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());

        AppException uploadEx = assertThrows(AppException.class, () -> gateway.upload(realPng(), key, "image/png"));
        assertEquals(ResponseCode.UN_ERROR.getCode(), uploadEx.getCode());
        assertNull(uploadEx.getCause());
        assertNotNull(capturedUploadToken.get());

        doThrow(new RuntimeException("Delete failed ak=" + ak + " sk=" + sk + " token=" + capturedUploadToken.get()))
            .when(bucketManager)
            .delete("fake-bucket", key);
        AppException deleteEx = assertThrows(AppException.class, () -> gateway.delete(key));
        assertEquals(ResponseCode.UN_ERROR.getCode(), deleteEx.getCode());
        assertNull(deleteEx.getCause());

        props.getQiniu().setSignatureTtlSeconds(10L);
        AppException dlEx = assertThrows(AppException.class, () -> gateway.downloadUrl(key));
        assertEquals(ResponseCode.UN_ERROR.getCode(), dlEx.getCode());
        assertNull(dlEx.getCause());

        String all = output.getAll() + "\n" + gateway + "\n" + uploadEx.getMessage() + "\n" + deleteEx.getMessage() + "\n" + dlEx.getMessage();
        assertFalse(all.contains(ak), "严禁泄露七牛 accessKey");
        assertFalse(all.contains(sk), "严禁泄露七牛 secretKey");
        assertFalse(all.contains(capturedUploadToken.get()), "严禁泄露七牛 uploadToken");
        assertFalse(all.contains(signedToken), "严禁泄露七牛下载签名 token");
    }

    // ==================== Helpers ====================

    private static void assertCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static ProductImageStorageProperties qiniuProps(String ak, String sk, String domain, boolean privateBucket) {
        ProductImageStorageProperties props = new ProductImageStorageProperties();
        props.setProvider("QINIU");
        ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
        qiniu.setAccessKey(ak);
        qiniu.setSecretKey(sk);
        qiniu.setBucket("fake-bucket");
        qiniu.setDownloadDomain(domain);
        qiniu.setPrivateBucket(privateBucket);
        qiniu.setRegion("z0");
        return props;
    }

    private static QiniuObjectGateway qiniuGateway(String ak, String sk, String domain, boolean privateBucket) {
        return new QiniuObjectGateway(qiniuProps(ak, sk, domain, privateBucket), FIXED_CLOCK);
    }

    private static byte[] realPng() throws IOException {
        return realPng(4, 4);
    }

    private static byte[] realPng(int width, int height) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), "png", out);
        return out.toByteArray();
    }

    private static byte[] realJpeg() throws IOException {
        return realJpeg(4, 4);
    }

    private static byte[] realJpeg(int width, int height) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB), "jpg", out);
        return out.toByteArray();
    }

    private static byte[] validWebp() {
        return new byte[] {
            'R',
            'I',
            'F',
            'F',
            0x14,
            0x00,
            0x00,
            0x00,
            'W',
            'E',
            'B',
            'P',
            'V',
            'P',
            '8',
            ' ',
            0x08,
            0x00,
            0x00,
            0x00,
            0x30,
            0x01,
            0x00,
            (byte) 0x9D,
            0x01,
            0x2A,
            0x04,
            0x00,
        };
    }

    private static byte[] concat(byte[] prefix, String asciiSuffix) {
        return concatBytes(prefix, asciiSuffix.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] concatBytes(byte[] prefix, byte[] suffix) {
        byte[] merged = Arrays.copyOf(prefix, prefix.length + suffix.length);
        System.arraycopy(suffix, 0, merged, prefix.length, suffix.length);
        return merged;
    }
}
