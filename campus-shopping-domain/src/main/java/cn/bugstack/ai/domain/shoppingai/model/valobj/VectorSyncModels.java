package cn.bugstack.ai.domain.shoppingai.model.valobj;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/** Wave 2 双模式向量契约领域模型、IEEE-754 float32 编解码与脱敏故障码白名单。 */
public final class VectorSyncModels {

    public static final String LOCAL_INTERNAL_MODEL = "local-char-ngram-v1";
    public static final String ENCODING_F32_LE_L2NORM_B64 = "float32_le_l2norm_base64";
    public static final Set<String> SAFE_VECTOR_ERROR_CODES = Set.of(
        "EMBEDDING_TIMEOUT",
        "EMBEDDING_RATE_LIMITED",
        "EMBEDDING_UPSTREAM_ERROR",
        "EMBEDDING_UNAVAILABLE",
        "MILVUS_UNAVAILABLE",
        "MILVUS_TIMEOUT",
        "MILVUS_CIRCUIT_OPEN",
        "FALLBACK_PRECHECK_FAILED",
        "EXACT_INDEX_UNAVAILABLE",
        "AI_UNAVAILABLE"
    );

    private static final UUID DNS_NAMESPACE = UUID.fromString("6ba7b811-9dad-11d1-80b4-00c04fd430c8");

    private VectorSyncModels() {}

    public record EmbedItem(String id, long sourceVersion, String contentHash, String text) {}

    public record EmbeddedVector(String id, long sourceVersion, String contentHash, byte[] vectorBlob, String vectorBase64, double vectorNorm) {}

    public record EmbedBatchResult(String embeddingModel, int embeddingDim, List<EmbeddedVector> vectors) {
        public EmbedBatchResult {
            vectors = vectors == null ? List.of() : List.copyOf(vectors);
        }
    }

    public record EmbeddedKnowledgeChunk(
        String chunkId,
        int ordinal,
        String title,
        String body,
        String contentHash,
        byte[] vectorBlob,
        String vectorBase64,
        double vectorNorm
    ) {}

    public record KnowledgeChunkEmbedResult(
        String documentId,
        int documentVersion,
        String embeddingModel,
        int embeddingDim,
        List<EmbeddedKnowledgeChunk> chunks
    ) {
        public KnowledgeChunkEmbedResult {
            chunks = chunks == null ? List.of() : List.copyOf(chunks);
        }
    }

    public record ProductUpsertItem(
        String productId,
        String merchantId,
        String categoryCode,
        boolean active,
        long sourceVersion,
        String contentHash,
        long minPriceCent,
        Map<String, String> attributes,
        String vectorBase64,
        double vectorNorm,
        String indexText
    ) {
        public ProductUpsertItem {
            attributes = attributes == null ? Map.of() : Map.copyOf(attributes);
        }
    }

    public record ProductDeleteItem(String productId, Long sourceVersion) {}

    public record KnowledgeUpsertItem(
        String chunkId,
        String documentId,
        String rootId,
        String baseId,
        String merchantId,
        String visibility,
        int documentVersion,
        long sourceVersion,
        int ordinal,
        String title,
        String body,
        String contentHash,
        boolean externalAllowed,
        boolean active,
        String vectorBase64,
        double vectorNorm
    ) {}

    public record SemanticSearchResult(List<SemanticProductRankVO> ranks, String mode, VectorMetaVO vectorMeta) {
        public SemanticSearchResult {
            ranks = ranks == null ? List.of() : List.copyOf(ranks);
            mode = mode == null ? "EXACT" : mode;
        }
    }

    public record KnowledgeCompensateTarget(
        String documentId,
        String rootId,
        String baseId,
        String merchantId,
        String visibility,
        int version,
        String title,
        String content,
        String status,
        String indexStatus,
        String milvusSyncStatus,
        String embeddingModel,
        int embeddingDim,
        int retryCount
    ) {}

    public record ProductVectorInvalidationEvent(List<ProductDeleteItem> items) {
        public ProductVectorInvalidationEvent {
            items = items == null ? List.of() : List.copyOf(items);
        }
    }

    public record KnowledgeVectorInvalidationEvent(String documentId, boolean externalAllowed) {}

    /** 携带白名单静态向量故障码的业务异常（message 恒为标准脱敏文案，绝不含下游响应原文）。 */
    public static final class VectorUnavailableException extends AppException {

        private final String vectorErrorCode;
        private final boolean retryable;

        public VectorUnavailableException(String rawErrorCode, boolean retryable) {
            super(ResponseCode.AI_UNAVAILABLE);
            this.vectorErrorCode = sanitizeErrorCode(rawErrorCode);
            this.retryable = retryable;
        }

        public VectorUnavailableException(String rawErrorCode, boolean retryable, Throwable cause) {
            super(ResponseCode.AI_UNAVAILABLE, cause);
            this.vectorErrorCode = sanitizeErrorCode(rawErrorCode);
            this.retryable = retryable;
        }

        public String vectorErrorCode() {
            return vectorErrorCode;
        }

        public boolean retryable() {
            return retryable;
        }
    }

    public static String sanitizeErrorCode(String raw) {
        if (raw == null || raw.isBlank()) return "AI_UNAVAILABLE";
        String candidate = raw.strip().toUpperCase(java.util.Locale.ROOT);
        return SAFE_VECTOR_ERROR_CODES.contains(candidate) ? candidate : "AI_UNAVAILABLE";
    }

    /** 校验并解码 IEEE-754 little-endian float32 Base64 向量；拒绝非有限浮点与维度漂移。 */
    public static byte[] decodeAndValidateFloat32Base64(String base64, int expectedDim) {
        if (base64 == null || base64.isBlank() || expectedDim < 1 || expectedDim > 8192) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        final byte[] raw;
        try {
            raw = Base64.getDecoder().decode(base64.strip());
        } catch (IllegalArgumentException badBase64) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        validateFloat32Blob(raw, expectedDim);
        return raw;
    }

    public static void validateFloat32Blob(byte[] blob, int expectedDim) {
        if (blob == null || expectedDim < 1 || expectedDim > 8192 || blob.length != expectedDim * 4) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        ByteBuffer buf = ByteBuffer.wrap(blob).order(ByteOrder.LITTLE_ENDIAN);
        double sqSum = 0.0d;
        for (int i = 0; i < expectedDim; i++) {
            float v = buf.getFloat();
            if (!Float.isFinite(v)) {
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            }
            sqSum += (double) v * (double) v;
        }
        if (!(sqSum > 0.0d) || !Double.isFinite(sqSum)) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
    }

    public static String encodeBase64(byte[] blob) {
        if (blob == null || blob.length == 0) {
            throw new AppException(ResponseCode.AI_UNAVAILABLE);
        }
        return Base64.getEncoder().encodeToString(blob);
    }

    public static String sha256Hex(String value) {
        String safe = value == null ? "" : value;
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(safe.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(64);
            for (byte b : digest) {
                sb.append(String.format("%02x", b));
            }
            return sb.toString();
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    /** 与 EvidenceAssembler#chunkId 严格一致的 UUIDv5(DNS, docId + ":" + ordinal)。 */
    public static String knowledgeChunkId(String documentId, int ordinal) {
        try {
            byte[] nsBytes = ByteBuffer.allocate(16).putLong(DNS_NAMESPACE.getMostSignificantBits()).putLong(DNS_NAMESPACE.getLeastSignificantBits()).array();
            byte[] name = (documentId + ":" + ordinal).getBytes(StandardCharsets.UTF_8);
            byte[] input = new byte[nsBytes.length + name.length];
            System.arraycopy(nsBytes, 0, input, 0, nsBytes.length);
            System.arraycopy(name, 0, input, nsBytes.length, name.length);
            byte[] digest = MessageDigest.getInstance("SHA-1").digest(input);
            digest[6] = (byte) ((digest[6] & 0x0f) | 0x50);
            digest[8] = (byte) ((digest[8] & 0x3f) | 0x80);
            ByteBuffer result = ByteBuffer.wrap(digest);
            return new UUID(result.getLong(), result.getLong()).toString();
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }
}
