package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** MySQL ai_knowledge_chunk 知识库权威切片与向量持久化对象。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class KnowledgeChunkVectorPO {

    private String chunkId;
    private String documentId;
    private String rootId;
    private String baseId;
    private String merchantId;
    private String visibility;
    private Integer documentVersion;
    private Long sourceVersion;
    private Integer ordinal;
    private String title;
    private String body;
    private String contentHash;
    private Boolean externalAllowed;
    private Boolean isActive;
    private String embeddingModel;
    private Integer embeddingDim;
    private byte[] vectorBlob;
    private Double vectorNorm;
    private String syncStatus;
    private Integer retryCount;
    private Instant nextRetryAt;
    private String lastErrorCode;
    private Instant lastSyncedAt;
    private Instant createdAt;
    private Instant updatedAt;
}
