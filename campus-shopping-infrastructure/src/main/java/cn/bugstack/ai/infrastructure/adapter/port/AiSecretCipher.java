package cn.bugstack.ai.infrastructure.adapter.port;

import cn.bugstack.ai.domain.aiprovider.adapter.port.IAiSecretCipherPort;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/**
 * AI 供应商 API Key AES-256-GCM 加解密器（编码格式 v1:<iv_b64>:<ct_b64>）。
 * 每次加密使用独立 12 字节 SecureRandom IV 与 128 位认证标签；永不在日志或异常中打印密钥材料或明文。
 */
@Component
public class AiSecretCipher implements IAiSecretCipherPort {

    private static final Logger log = LoggerFactory.getLogger(AiSecretCipher.class);
    private static final String VERSION_PREFIX = "v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int IV_LENGTH_BYTES = 12;
    private static final int TAG_LENGTH_BITS = 128;
    private static final String PROD_KEY_DOMAIN = "campus-ai-secret-master-v1:";
    private static final String DEV_KEY_DOMAIN = "campus-ai-secret-dev-derived-v1:";
    private static final String LOCAL_DEV_FALLBACK_SALT = "campus-shopping-dev-local-ephemeral-salt";

    private final SecretKey secretKey;
    private final SecureRandom secureRandom = new SecureRandom();

    @Autowired
    public AiSecretCipher(Environment environment) {
        this(
            firstNonBlank(environment.getProperty("campus.ai.secret.master-key"), environment.getProperty("AI_SECRET_MASTER_KEY")),
            firstNonBlank(environment.getProperty("campus.ai.service-key"), environment.getProperty("AI_SERVICE_KEY")),
            isProdProfile(environment)
        );
    }

    public AiSecretCipher(String masterKey, String serviceKeyFallback, boolean prodProfile) {
        this.secretKey = deriveKey(masterKey, serviceKeyFallback, prodProfile);
    }

    @Override
    public String encrypt(String plaintext) {
        if (plaintext == null || plaintext.isEmpty()) {
            throw new AppException(ResponseCode.ILLEGAL_PARAMETER.getCode(), "待加密密钥不能为空");
        }
        byte[] iv = new byte[IV_LENGTH_BYTES];
        secureRandom.nextBytes(iv);
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, secretKey, new GCMParameterSpec(TAG_LENGTH_BITS, iv));
            byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            return VERSION_PREFIX + ":" + Base64.getEncoder().encodeToString(iv) + ":" + Base64.getEncoder().encodeToString(ciphertext);
        } catch (GeneralSecurityException e) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "密钥加密失败");
        }
    }

    @Override
    public String decrypt(String ciphertext) {
        if (ciphertext == null || ciphertext.isBlank()) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "密钥密文为空或格式损坏");
        }
        String[] parts = ciphertext.split(":", -1);
        if (parts.length != 3 || !VERSION_PREFIX.equals(parts[0])) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "不支持的密钥密文版本或格式");
        }
        byte[] iv;
        byte[] payload;
        try {
            iv = Base64.getDecoder().decode(parts[1]);
            payload = Base64.getDecoder().decode(parts[2]);
        } catch (IllegalArgumentException e) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "密钥密文编码损坏");
        }
        if (iv.length != IV_LENGTH_BYTES || payload.length < TAG_LENGTH_BITS / 8) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "密钥密文参数长度无效");
        }
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, secretKey, new GCMParameterSpec(TAG_LENGTH_BITS, iv));
            byte[] plain = cipher.doFinal(payload);
            return new String(plain, StandardCharsets.UTF_8);
        } catch (GeneralSecurityException e) {
            throw new AppException(ResponseCode.UN_ERROR.getCode(), "密钥解密校验失败，请检查主密钥配置");
        }
    }

    private static SecretKey deriveKey(String masterKey, String serviceKeyFallback, boolean prodProfile) {
        String material;
        if (masterKey != null && !masterKey.isBlank()) {
            material = PROD_KEY_DOMAIN + masterKey.trim();
        } else if (prodProfile) {
            throw new IllegalStateException("生产环境必须配置 AI_SECRET_MASTER_KEY（至少 32 位非占位主密钥）");
        } else {
            String seed = serviceKeyFallback != null && !serviceKeyFallback.isBlank() ? serviceKeyFallback.trim() : LOCAL_DEV_FALLBACK_SALT;
            material = DEV_KEY_DOMAIN + seed;
            // 仅在开发/测试未显式配置主密钥时输出单次提醒，严禁记录任何派生输入或密钥内容。
            log.warn("campus.ai.secret.master-key 未显式配置，非生产环境已启用本地确定性派生加密密钥，生产部署请务必配置独立 AI_SECRET_MASTER_KEY");
        }
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] keyBytes = digest.digest(material.getBytes(StandardCharsets.UTF_8));
            return new SecretKeySpec(keyBytes, "AES");
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("初始化 AES-256 加密器失败", e);
        }
    }

    private static boolean isProdProfile(Environment environment) {
        if (environment == null) {
            return false;
        }
        return Arrays.stream(environment.getActiveProfiles()).anyMatch(profile -> "prod".equalsIgnoreCase(profile));
    }

    private static String firstNonBlank(String primary, String fallback) {
        if (primary != null && !primary.isBlank()) {
            return primary;
        }
        return fallback != null && !fallback.isBlank() ? fallback : "";
    }
}
