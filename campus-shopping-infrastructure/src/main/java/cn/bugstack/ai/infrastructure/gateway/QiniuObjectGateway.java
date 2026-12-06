package cn.bugstack.ai.infrastructure.gateway;

import cn.bugstack.ai.domain.catalog.adapter.port.IProductImageMediaPort;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.config.QiniuPublicHttpPolicy;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.qiniu.common.QiniuException;
import com.qiniu.http.Response;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.Configuration;
import com.qiniu.storage.DownloadUrl;
import com.qiniu.storage.Region;
import com.qiniu.storage.UploadManager;
import com.qiniu.storage.model.DefaultPutRet;
import com.qiniu.util.Auth;
import java.io.IOException;
import java.net.URI;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/**
 * 七牛对象存储网关：只负责服务端上传与短期下载地址生成。
 * 固定 SDK 7.19.0、HTTPS 域名、有界超时与重试；不向调用方返回 SDK 异常正文、签名或凭据。
 */
@Service
public class QiniuObjectGateway implements IProductImageMediaPort {

    private static final Logger log = LoggerFactory.getLogger(QiniuObjectGateway.class);
    /** 固定对象键白名单：必须以 qiniu/ 开头、小写 UUID、.png 结尾；使用 \\A...\\z 防止尾部换行绕过。 */
    private static final Pattern OBJECT_KEY = Pattern.compile("\\Aqiniu/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\\.png\\z");
    private static final int OBJECT_KEY_LENGTH = "qiniu/00000000-0000-0000-0000-000000000000.png".length();
    /** 严格公网 DNS 主机名校验，排除 IP、协议、端口、userinfo、路径及控制字符。 */
    private static final Pattern SAFE_PUBLIC_DNS = Pattern.compile("\\A([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}\\z");
    /** 禁止指向回环、云元数据或常见 DNS 重绑定别名主机，防范 SSRF / 内网地址重定向。 */
    private static final Set<String> FORBIDDEN_EXACT_HOSTS = Set.of(
        "localhost",
        "metadata.goog",
        "metadata.tencentyun.com",
        "metadata.azure.com",
        "localtest.me",
        "lvh.me",
        "vcap.me"
    );
    /** 禁止指向本机、局域网、反向解析、云元数据或泛解析内网服务保留后缀。 */
    private static final Set<String> FORBIDDEN_HOST_SUFFIXES = Set.of(
        ".localhost",
        ".local",
        ".internal",
        ".arpa",
        ".localdomain",
        ".lan",
        ".home",
        ".corp",
        ".intranet",
        ".private",
        ".svc",
        ".cluster",
        ".invalid",
        ".nip.io",
        ".sslip.io",
        ".xip.io",
        ".localtest.me",
        ".lvh.me",
        ".vcap.me"
    );
    /** 仅允许服务端重编码后的 PNG 内容类型。 */
    public static final String ALLOWED_CONTENT_TYPE = "image/png";
    /** 单对象上传字节上限（5 MiB），防范直接调用网关时的超大内存占用与下游放大。 */
    public static final int MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
    /** PNG 标准 8 字节魔数头。 */
    private static final byte[] PNG_MAGIC = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
    /** 有界等待异步上传结果；先固定 60 秒，后续按配置项收敛。 */
    private static final long UPLOAD_TIMEOUT_SECONDS = 60L;

    private final ProductImageStorageProperties props;
    private final Clock clock;
    private final QiniuPublicHttpPolicy publicHttpPolicy;
    private final boolean configured;
    private final boolean uploadEnabled;
    private final Auth auth;
    // SDK 客户端固定为 final 字段：不继承、不反射改写、不接管全局 stderr。
    private final UploadManager uploadManager;
    private final BucketManager bucketManager;
    private final DownstreamCircuitBreaker uploadBreaker;
    private final DownstreamCircuitBreaker deleteBreaker;

    @Autowired
    public QiniuObjectGateway(ProductImageStorageProperties props, Clock clock, QiniuPublicHttpPolicy publicHttpPolicy) {
        this(props, clock, null, publicHttpPolicy);
    }

    /** 测试入口：默认关闭本机公开测试模式（HTTPS + 原 CSP）。 */
    public QiniuObjectGateway(ProductImageStorageProperties props, Clock clock) {
        this(props, clock, null, QiniuPublicHttpPolicy.disabled());
    }

    /** 测试入口：允许把 SDK 上传域名指向本地 HTTP stub；生产装配使用上面带策略的构造器。 */
    public QiniuObjectGateway(ProductImageStorageProperties props, Clock clock, Configuration stubConfiguration) {
        this(props, clock, stubConfiguration, QiniuPublicHttpPolicy.disabled());
    }

    QiniuObjectGateway(ProductImageStorageProperties props, Clock clock, Configuration stubConfiguration, QiniuPublicHttpPolicy publicHttpPolicy) {
        this.props = props;
        this.clock = clock == null ? Clock.systemUTC() : clock;
        this.publicHttpPolicy = publicHttpPolicy == null ? QiniuPublicHttpPolicy.disabled() : publicHttpPolicy;
        this.configured = props.qiniuEnabled();
        this.uploadEnabled = configured && props.qiniuSelected();
        this.uploadBreaker = new DownstreamCircuitBreaker(
            "qiniu.upload",
            5,
            Duration.ofSeconds(30),
            Duration.ofSeconds(15),
            Duration.ofSeconds(15),
            this.clock
        );
        this.deleteBreaker = new DownstreamCircuitBreaker(
            "qiniu.delete",
            5,
            Duration.ofSeconds(30),
            Duration.ofSeconds(15),
            Duration.ofSeconds(15),
            this.clock
        );
        if (configured) {
            ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
            if (!isSafeDownloadHost(qiniu.getDownloadDomain())) {
                throw new IllegalStateException("七牛下载域名不允许指向回环、内网或非法主机");
            }
            this.auth = Auth.create(qiniu.getAccessKey(), qiniu.getSecretKey());
            if (uploadEnabled) {
                Configuration effectiveConfig = stubConfiguration != null ? stubConfiguration : configuration();
                this.uploadManager = new UploadManager(effectiveConfig);
                this.bucketManager = new BucketManager(auth, effectiveConfig);
            } else {
                this.uploadManager = null;
                this.bucketManager = null;
            }
        } else {
            this.auth = null;
            this.uploadManager = null;
            this.bucketManager = null;
            log.warn("未配置七牛对象存储：/media/qiniu/** 将返回 503；新图片继续使用 LOCAL");
        }
    }

    public DownstreamCircuitBreaker uploadCircuitBreaker() {
        return uploadBreaker;
    }

    public DownstreamCircuitBreaker deleteCircuitBreaker() {
        return deleteBreaker;
    }

    public Map<String, DownstreamCircuitBreaker.Snapshot> circuitBreakerSnapshots() {
        Map<String, DownstreamCircuitBreaker.Snapshot> snapshots = new LinkedHashMap<>();
        snapshots.put("upload", uploadBreaker.snapshot());
        snapshots.put("delete", deleteBreaker.snapshot());
        return Map.copyOf(snapshots);
    }

    public boolean configured() {
        return configured;
    }

    public boolean uploadEnabled() {
        return uploadEnabled;
    }

    public String bucket() {
        return props.getQiniu().getBucket();
    }

    /** 严格校验对象键：拒绝空值、路径穿越、前导斜杠、反斜杠、控制字符/CRLF/NUL 与非法前缀。 */
    public static boolean isValidObjectKey(String objectKey) {
        if (objectKey == null || objectKey.length() != OBJECT_KEY_LENGTH) {
            return false;
        }
        if (objectKey.startsWith("/") || objectKey.startsWith("\\") || objectKey.contains("..")) {
            return false;
        }
        for (int i = 0; i < objectKey.length(); i++) {
            char ch = objectKey.charAt(i);
            if (ch <= 0x20 || ch >= 0x7F || ch == '\\' || ch == '%' || ch == '?' || ch == '#') {
                return false;
            }
        }
        return OBJECT_KEY.matcher(objectKey).matches();
    }

    /** 校验字节数组是否具备合法 8 字节 PNG 魔数头。 */
    public static boolean isValidPngHeader(byte[] data) {
        if (data == null || data.length < PNG_MAGIC.length) {
            return false;
        }
        for (int i = 0; i < PNG_MAGIC.length; i++) {
            if (data[i] != PNG_MAGIC[i]) {
                return false;
            }
        }
        return true;
    }

    /** 校验下载域名为合法公网 DNS 主机名，拒绝回环、内网保留域名、IP 字面量及控制字符。 */
    public static boolean isSafeDownloadHost(String host) {
        if (host == null || host.isEmpty() || host.length() > 253) {
            return false;
        }
        for (int i = 0; i < host.length(); i++) {
            char ch = host.charAt(i);
            if (ch <= 0x20 || ch >= 0x7F) {
                return false;
            }
        }
        if (FORBIDDEN_EXACT_HOSTS.contains(host)) {
            return false;
        }
        for (String suffix : FORBIDDEN_HOST_SUFFIXES) {
            if (host.endsWith(suffix)) {
                return false;
            }
        }
        return SAFE_PUBLIC_DNS.matcher(host).matches();
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch < 0x20 || ch == 0x7F) {
                return true;
            }
        }
        return false;
    }

    /** 上传已在内存中重编码的 PNG；成功返回 object_key，失败只抛出脱敏业务异常。 */
    public String upload(byte[] png, String objectKey) {
        if (!uploadEnabled || uploadManager == null || auth == null) throw new IllegalStateException("未启用 QINIU 上传");
        if (!isValidObjectKey(objectKey)) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        if (png == null || png.length == 0) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        if (png.length > MAX_UPLOAD_BYTES) throw new AppException(ResponseCode.UPLOAD_INVALID);
        if (png.length >= PNG_MAGIC.length && !isValidPngHeader(png)) throw new AppException(ResponseCode.UPLOAD_INVALID);
        return executeUpload(png, objectKey);
    }

    /** 带显式 MIME 校验的严格上传入口：强制校验对象键、image/png 内容类型、PNG 魔数与大小上限。 */
    public String upload(byte[] data, String objectKey, String contentType) {
        if (!uploadEnabled || uploadManager == null || auth == null) throw new IllegalStateException("未启用 QINIU 上传");
        if (!isValidObjectKey(objectKey)) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        if (contentType == null || hasControlChar(contentType) || !ALLOWED_CONTENT_TYPE.equals(contentType.trim().toLowerCase(Locale.ROOT))) {
            throw new AppException(ResponseCode.UPLOAD_INVALID);
        }
        if (data == null || data.length == 0 || data.length > MAX_UPLOAD_BYTES || !isValidPngHeader(data)) {
            throw new AppException(ResponseCode.UPLOAD_INVALID);
        }
        return executeUpload(data, objectKey);
    }

    private String executeUpload(byte[] png, String objectKey) {
        String bucket = props.getQiniu() == null ? null : props.getQiniu().getBucket();
        if (bucket == null || bucket.isBlank()) {
            log.warn("七牛图片上传缺少目标存储桶配置");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        DownstreamCircuitBreaker.Permit permit = uploadBreaker.tryAcquire();
        if (permit == null) {
            log.warn("七牛图片上传熔断器开启");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        Response response = null;
        try {
            // 上传凭证限定到确切 object_key，不能复用为其他对象的写入许可。
            String token = auth.uploadToken(bucket, objectKey);
            response = awaitUpload(png, objectKey, token);
            if (response == null || !response.isOK()) {
                log.warn("七牛图片上传未成功 status={}", response == null ? -1 : response.statusCode);
                uploadBreaker.recordFailure(permit);
                throw new AppException(ResponseCode.UN_ERROR);
            }
            // 2xx 也必须核对回执：key 必须与写入对象一致，hash 必须非空，否则视为失败。
            DefaultPutRet putRet = response.jsonToObject(DefaultPutRet.class);
            if (putRet == null || putRet.key == null || !objectKey.equals(putRet.key) || putRet.hash == null || putRet.hash.isBlank()) {
                log.warn("七牛图片上传回执不匹配");
                uploadBreaker.recordFailure(permit);
                throw new AppException(ResponseCode.UN_ERROR);
            }
            uploadBreaker.recordSuccess(permit);
            return objectKey;
        } catch (QiniuException e) {
            // 不记录 SDK 异常正文、请求 URL、签名或凭据。
            log.warn("七牛图片上传失败 status={}", e.code());
            if (e.response != null && e.response != response) {
                closeQuietly(e.response);
            }
            uploadBreaker.recordFailure(permit);
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (AppException e) {
            uploadBreaker.recordFailure(permit);
            throw e;
        } catch (RuntimeException e) {
            log.warn("七牛图片上传异常 type={}", e.getClass().getSimpleName());
            uploadBreaker.recordFailure(permit);
            throw new AppException(ResponseCode.UN_ERROR);
        } finally {
            uploadBreaker.releaseNeutral(permit);
            closeQuietly(response);
        }
    }

    /** 删除服务端登记的七牛对象；使用独立 delete 熔断器隔离上传与删除故障。 */
    public void delete(String objectKey) {
        if (!uploadEnabled || bucketManager == null) throw new IllegalStateException("未启用 QINIU 对象存储");
        if (!isValidObjectKey(objectKey)) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        String bucket = props.getQiniu() == null ? null : props.getQiniu().getBucket();
        if (bucket == null || bucket.isBlank()) {
            log.warn("七牛对象删除缺少目标存储桶配置");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        DownstreamCircuitBreaker.Permit permit = deleteBreaker.tryAcquire();
        if (permit == null) {
            log.warn("七牛对象删除熔断器开启");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        Response response = null;
        try {
            response = bucketManager.delete(bucket, objectKey);
            if (response == null || (!response.isOK() && response.statusCode != 612)) {
                log.warn("七牛对象删除未成功 status={}", response == null ? -1 : response.statusCode);
                deleteBreaker.recordFailure(permit);
                throw new AppException(ResponseCode.UN_ERROR);
            }
            deleteBreaker.recordSuccess(permit);
        } catch (QiniuException e) {
            if (e.response != null && e.response != response) {
                closeQuietly(e.response);
            }
            if (e.code() == 612) {
                deleteBreaker.recordSuccess(permit);
                return;
            }
            log.warn("七牛对象删除失败 status={}", e.code());
            deleteBreaker.recordFailure(permit);
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (AppException e) {
            deleteBreaker.recordFailure(permit);
            throw e;
        } catch (RuntimeException e) {
            log.warn("七牛对象删除异常 type={}", e.getClass().getSimpleName());
            deleteBreaker.recordFailure(permit);
            throw new AppException(ResponseCode.UN_ERROR);
        } finally {
            deleteBreaker.releaseNeutral(permit);
            closeQuietly(response);
        }
    }

    /**
     * 用 CompletableFuture 桥接 SDK 的异步上传，替掉同步 put 内部对 Api.Response 的 printStackTrace。
     * 只做一次有界等待：超时、中断、回调异常与启动 IOException 一律转脱敏 AppException，不带 cause 或正文。
     */
    private Response awaitUpload(byte[] png, String objectKey, String token) {
        CompletableFuture<Response> future = new CompletableFuture<>();
        Response resolved = null;
        boolean interrupted = false;
        try {
            uploadManager.asyncPut(png, objectKey, token, null, "image/png", true, (key, response) -> {
                // 只在此处交接 future：重复或迟到响应当场关闭，避免连接泄漏。
                if (!future.complete(response)) closeQuietly(response);
            });
            // 正常返回的 Response 由 upload 现有 finally 关闭，这里不持有副本。
            resolved = future.get(UPLOAD_TIMEOUT_SECONDS, TimeUnit.SECONDS);
            return resolved;
        } catch (InterruptedException e) {
            interrupted = true;
            log.warn("七牛图片上传等待被中断");
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (TimeoutException e) {
            log.warn("七牛图片上传等待超时 timeoutSeconds={}", UPLOAD_TIMEOUT_SECONDS);
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (ExecutionException e) {
            // 回调只 complete(Response)，此处是等待环节的防御分支：只记录类型，不记录正文。
            log.warn("七牛图片上传等待失败 type={}", e.getCause() == null ? "null" : e.getCause().getClass().getSimpleName());
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (IOException e) {
            // asyncPut 的启动 IOException（如构建请求失败）；只记录类型，不附 cause 或正文。
            log.warn("七牛图片上传启动失败 type={}", e.getClass().getSimpleName());
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (RuntimeException e) {
            log.warn("七牛图片上传启动异常 type={}", e.getClass().getSimpleName());
            throw new AppException(ResponseCode.UN_ERROR);
        } finally {
            if (resolved == null) {
                // 覆盖超时与其他失败竞争：取消失败说明回调已先行完成，取回迟到响应并关闭。
                if (!future.cancel(false)) {
                    Response late = future.isCompletedExceptionally() || future.isCancelled() ? null : future.getNow(null);
                    if (late != null) closeQuietly(late);
                }
            }
            if (interrupted) Thread.currentThread().interrupt();
        }
    }

    private static void closeQuietly(Response response) {
        if (response == null) return;
        try {
            response.close();
        } catch (RuntimeException e) {
            log.warn("七牛响应关闭异常 type={}", e.getClass().getSimpleName());
        }
    }

    /** 未配置返回 null；私有桶按当前时间生成短时签名，公有桶返回不带签名的稳定下载地址。 */
    @Override
    public String downloadUrl(String objectKey) {
        if (!configured) return null;
        if (!isValidObjectKey(objectKey)) throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
        ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
        if (qiniu == null) {
            log.warn("七牛下载配置缺失");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        String domain = qiniu.getDownloadDomain();
        if (!isSafeDownloadHost(domain)) {
            log.warn("七牛图片下载域名校验未通过");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        // 本机公开测试模式只对启动期核准的唯一公有测试域名生效，严禁私有桶或运行期域名篡改降级为明文 HTTP。
        boolean plainHttp = publicHttpPolicy.isEnabled();
        if (plainHttp && (qiniu.isPrivateBucket() || !domain.equals(publicHttpPolicy.getHost()))) {
            log.warn("七牛明文 HTTP 下载策略不匹配");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        String expectedScheme = plainHttp ? "http" : "https";
        // host 只传纯域名；第二个参数为 false 时生成明文 HTTP 地址（仅本机测试模式）。
        DownloadUrl downloadUrl = new DownloadUrl(domain, !plainHttp, objectKey);
        try {
            String url;
            if (!qiniu.isPrivateBucket()) {
                url = downloadUrl.buildURL();
            } else {
                long ttl = qiniu.getSignatureTtlSeconds();
                if (auth == null || ttl < 30L || ttl > 3600L) {
                    log.warn("七牛私有桶签名有效期或鉴权状态不合法");
                    throw new AppException(ResponseCode.UN_ERROR);
                }
                long deadline = Math.addExact(Instant.now(clock).getEpochSecond(), ttl);
                url = downloadUrl.buildURL(auth, deadline);
            }
            validateBuiltDownloadUrl(url, expectedScheme, domain, objectKey, qiniu.isPrivateBucket());
            return url;
        } catch (AppException e) {
            throw e;
        } catch (QiniuException e) {
            log.warn("七牛图片下载地址生成失败 status={}", e.code());
            throw new AppException(ResponseCode.UN_ERROR);
        } catch (RuntimeException e) {
            log.warn("七牛图片下载地址生成异常 type={}", e.getClass().getSimpleName());
            throw new AppException(ResponseCode.UN_ERROR);
        }
    }

    private static void validateBuiltDownloadUrl(String url, String expectedScheme, String expectedHost, String objectKey, boolean privateBucket) {
        if (url == null || url.isEmpty() || hasControlChar(url)) {
            log.warn("七牛图片下载地址包含非法字符");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException e) {
            log.warn("七牛图片下载地址解析失败");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        String expectedPath = "/" + objectKey;
        boolean validBase =
            expectedScheme.equals(uri.getScheme()) &&
            uri.getRawUserInfo() == null &&
            uri.getPort() == -1 &&
            expectedHost.equals(uri.getRawAuthority()) &&
            expectedHost.equals(uri.getHost()) &&
            expectedPath.equals(uri.getRawPath()) &&
            uri.getRawFragment() == null;
        if (!validBase) {
            log.warn("七牛图片下载地址结构校验失败");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        String rawQuery = uri.getRawQuery();
        if (!privateBucket && rawQuery != null) {
            log.warn("七牛公有桶下载地址不得包含查询参数");
            throw new AppException(ResponseCode.UN_ERROR);
        }
        if (privateBucket && (rawQuery == null || rawQuery.isBlank() || !rawQuery.contains("e=") || !rawQuery.contains("token="))) {
            log.warn("七牛私有桶下载地址缺少签名参数");
            throw new AppException(ResponseCode.UN_ERROR);
        }
    }

    @Override
    public String toString() {
        return "QiniuObjectGateway{configured=" + configured + ", uploadEnabled=" + uploadEnabled + "}";
    }

    private Configuration configuration() {
        ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
        // SDK 7.19.0 的 connect/read/write 超时单位为秒。
        Configuration configuration = Configuration.create(region(qiniu.getRegion()));
        configuration.useHttpsDomains = true;
        configuration.connectTimeout = qiniu.getConnectTimeoutSeconds();
        configuration.readTimeout = qiniu.getReadTimeoutSeconds();
        configuration.writeTimeout = qiniu.getWriteTimeoutSeconds();
        configuration.retryMax = qiniu.getRetryMax();
        // 固定区域未给出上传 host 时直接失败，不回落 SDK 默认 host（避免猜错区域）。
        configuration.useDefaultUpHostIfNone = false;
        return configuration;
    }

    private static Region region(String value) {
        return switch (value) {
            case "z0" -> Region.region0();
            case "z1" -> Region.region1();
            case "z2" -> Region.region2();
            case "na0" -> Region.regionNa0();
            case "as0" -> Region.regionAs0();
            case "cn-east-2" -> Region.regionCnEast2();
            // 不做静默回退：autoRegion 会联网发现区域，失败时 SDK 内部会打印异常栈。
            default -> throw new IllegalStateException("七牛上传必须显式配置受支持的固定 region");
        };
    }
}
