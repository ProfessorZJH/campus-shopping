package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.time.Instant;

/** MySQL ai_product_vector 商品权威向量与版本状态机快照。 */
public record ProductVectorStateVO(
    String productId,
    String merchantId,
    String categoryCode,
    boolean active,
    long sourceVersion,
    long syncedVersion,
    long milvusSyncedVersion,
    String contentHash,
    String vectorContentHash,
    String indexText,
    String filterMetaJson,
    String embeddingModel,
    int embeddingDim,
    byte[] vectorBlob,
    double vectorNorm,
    String syncStatus,
    String leaseToken,
    Instant leaseExpiresAt,
    int retryCount,
    Instant nextRetryAt,
    String lastErrorCode,
    Instant lastSyncedAt
) {
    public static final String STATUS_PENDING = "PENDING";
    public static final String STATUS_EMBEDDED = "EMBEDDED";
    public static final String STATUS_SYNCED = "SYNCED";
    public static final String STATUS_FAILED = "FAILED";
    public static final String STATUS_PENDING_DELETE = "PENDING_DELETE";
    public static final String STATUS_DELETED = "DELETED";

    /** 判断当前 MySQL 行是否已持有与最新 contentHash 及目标模型/维度完全匹配的持久化向量（无需重调 Embedding）。 */
    public boolean hasReadyVector(String requiredModel, int requiredDim) {
        if (vectorBlob == null || vectorBlob.length == 0 || embeddingDim <= 0 || vectorBlob.length != embeddingDim * 4) {
            return false;
        }
        if (contentHash == null || contentHash.isBlank() || !contentHash.equals(vectorContentHash)) {
            return false;
        }
        if (requiredModel != null && !requiredModel.isBlank()) {
            if (!requiredModel.equals(embeddingModel)) return false;
        }
        if (requiredDim > 0 && embeddingDim != requiredDim) {
            return false;
        }
        return true;
    }
}
