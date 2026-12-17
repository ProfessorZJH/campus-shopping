package cn.bugstack.ai.domain.shoppingai.model.valobj;

/** Python 向量服务运行态探针快照（GET /v1/vectors/runtime，供模型/维度漂移自动检测使用）。 */
public record VectorRuntimeVO(
    String configuredBackend,
    String failurePolicy,
    boolean embeddingConfigured,
    String embeddingModel,
    int embeddingDim,
    String productCollection,
    String knowledgeCollection,
    int exactMaxMemoryMb,
    int exactProductCount,
    int exactKnowledgeChunkCount,
    Boolean milvusHealthy
) {
    public VectorRuntimeVO {
        configuredBackend = configuredBackend == null || configuredBackend.isBlank() ? "exact" : configuredBackend.strip();
        failurePolicy = failurePolicy == null || failurePolicy.isBlank() ? "fail_fast" : failurePolicy.strip();
        embeddingModel = embeddingModel == null ? "" : embeddingModel.strip();
        embeddingDim = Math.max(0, embeddingDim);
        productCollection = productCollection == null ? "" : productCollection.strip();
        knowledgeCollection = knowledgeCollection == null ? "" : knowledgeCollection.strip();
        exactMaxMemoryMb = Math.max(0, exactMaxMemoryMb);
        exactProductCount = Math.max(0, exactProductCount);
        exactKnowledgeChunkCount = Math.max(0, exactKnowledgeChunkCount);
    }

    public boolean isMilvusBackend() {
        return "milvus".equalsIgnoreCase(configuredBackend);
    }
}
