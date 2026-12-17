package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.time.Instant;

/** MySQL ai_knowledge_chunk 知识库权威切片文本与向量快照。 */
public record KnowledgeChunkVectorVO(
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
    String embeddingModel,
    int embeddingDim,
    byte[] vectorBlob,
    double vectorNorm,
    String syncStatus,
    int retryCount,
    Instant nextRetryAt,
    String lastErrorCode,
    Instant lastSyncedAt
) {}
