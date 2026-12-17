package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** MySQL ai_product_vector 商品权威向量与版本补偿状态持久化对象。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ProductVectorPO {

    private String productId;
    private String merchantId;
    private String categoryCode;
    private Boolean isActive;
    private Long sourceVersion;
    private Long syncedVersion;
    private Long milvusSyncedVersion;
    private String contentHash;
    private String vectorContentHash;
    private String indexText;
    private String filterMetaJson;
    private String embeddingModel;
    private Integer embeddingDim;
    private byte[] vectorBlob;
    private Double vectorNorm;
    private String syncStatus;
    private String leaseToken;
    private Instant leaseExpiresAt;
    private Integer retryCount;
    private Instant nextRetryAt;
    private String lastErrorCode;
    private Instant lastSyncedAt;
    private Instant createdAt;
    private Instant updatedAt;
}
