package cn.bugstack.ai.domain.aiprovider.adapter.port;

/** AI 供应商 API Key 加解密端口（由基础设施层以 AES-256-GCM 实现，领域层不接触密钥材料）。 */
public interface IAiSecretCipherPort {
    String encrypt(String plaintext);

    String decrypt(String ciphertext);
}
