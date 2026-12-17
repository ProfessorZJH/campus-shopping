package cn.bugstack.ai.domain.shoppingai.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeChunkVectorVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorIndexMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import java.util.List;
import java.util.Map;

/**
 * 权威向量投影（ai_product_vector / ai_knowledge_chunk / ai_vector_index_meta）仓储端口（ADR-026）：
 * 100% 由 Java 独占写操作；支持同事务状态推进、SKIP LOCKED 短事务租约领取与 source_version 乐观锁 CAS。
 */
public interface IVectorSyncRepository {
    ProductVectorStateVO findProductVector(String productId);

    List<ProductVectorStateVO> findProductVectorsByMerchant(String merchantId);

    /** 在商品业务写事务内原子推进 source_version、content_hash、is_active 与 sync_status，并清除旧租约。 */
    ProductVectorStateVO upsertProductMutation(
        String productId,
        String merchantId,
        String categoryCode,
        boolean active,
        String contentHash,
        String indexText,
        String filterMetaJson
    );

    /** 商户停业时同事务批量将商户名下全部商品置为 is_active=0 + PENDING_DELETE 并返回受影响行（供提交后即时驱逐）。 */
    List<ProductVectorStateVO> deactivateMerchantProducts(String merchantId);

    /** Phase 1 短事务（REQUIRES_NEW）：使用 FOR UPDATE SKIP LOCKED 领取到期补偿批次并签发租约。 */
    List<ProductVectorStateVO> claimDueProductVectors(int limit, String leaseToken, int leaseSeconds);

    /** Phase 3 短事务（REQUIRES_NEW）：严格按 (product_id, source_version, content_hash, lease_token) CAS 落库向量与状态。 */
    boolean completeProductVectorCas(
        String productId,
        long expectedSourceVersion,
        String expectedContentHash,
        String expectedLeaseToken,
        String embeddingModel,
        int embeddingDim,
        byte[] vectorBlob,
        double vectorNorm,
        boolean milvusDone,
        String targetStatus
    );

    /**
     * Milvus 模式下 Embedding 生成成功后，先在短事务内以乐观锁持久化 vector_blob 并置为 EMBEDDED（继续持有当前 lease_token），
     * 防止旧版本向 Milvus 推送，并保证 Milvus 故障恢复时零重复 Embedding 调用。
     */
    default boolean persistProductEmbeddedKeepLeaseCas(
        String productId,
        long expectedSourceVersion,
        String expectedContentHash,
        String expectedLeaseToken,
        String embeddingModel,
        int embeddingDim,
        byte[] vectorBlob,
        double vectorNorm
    ) {
        return completeProductVectorCas(
            productId,
            expectedSourceVersion,
            expectedContentHash,
            expectedLeaseToken,
            embeddingModel,
            embeddingDim,
            vectorBlob,
            vectorNorm,
            false,
            ProductVectorStateVO.STATUS_EMBEDDED
        );
    }

    /** Phase 3 短事务（REQUIRES_NEW）：确认下架/停业/删除商品向量已驱逐，状态收敛为 DELETED。 */
    boolean completeProductDeleteCas(String productId, long expectedSourceVersion, String expectedLeaseToken, boolean milvusDone);

    /** Phase 3 短事务（REQUIRES_NEW）：按指数退避记录失败，严禁伪装为 SYNCED 或覆盖已推进的新 source_version。 */
    boolean failProductVectorCas(String productId, long expectedSourceVersion, String expectedLeaseToken, int backoffSeconds, String errorCode);

    VectorIndexMetaVO findIndexMeta(String indexScope);

    /** 初始化尚未记录模型/维度的索引元数据（若库内已有失配活跃向量则自动开启 REBUILDING）。 */
    default void initializeIndexMetaIfBlank(String indexScope, String activeModel, int activeDim, String milvusCollection) {}

    /** 检测到 Embedding 模型或向量维度变更时，在短事务内开启 REBUILDING 并批量重置需要重新向量化的记录。 */
    void beginIndexRebuild(String indexScope, String activeModel, int activeDim, String milvusCollection);

    /** 当指定 scope 下所有活跃记录均已收敛至目标模型/维度与 SYNCED 状态后，将 rebuild_status 置回 IDLE。 */
    boolean completeIndexRebuildIfConverged(String indexScope, String activeModel, int activeDim);

    /**
     * 在短事务内校验 index_attempt 租约（若 attemptToken 非空）并原子替换文档的 ai_knowledge_chunk 切片与 ai_document 向量元数据。
     * 返回 false 表示租约已被更新的尝试接管或过期（防止旧慢请求覆盖新索引）。
     */
    boolean saveKnowledgeChunksAtomically(
        KnowledgeDocumentVO document,
        String expectedAttemptToken,
        String docContentHash,
        boolean documentActive,
        boolean externalAllowed,
        String embeddingModel,
        int embeddingDim,
        List<KnowledgeChunkVectorVO> chunks,
        String milvusSyncStatus,
        String chunkSyncStatus,
        boolean markDocumentReady
    );

    void markKnowledgeMilvusSynced(String documentId, int expectedVersion);

    void markKnowledgeSyncFailed(String documentId, int expectedVersion, boolean milvusStageOnly, int backoffSeconds, String errorCode);

    /** 发布生效知识版本时，同事务激活当前版本切片并停用同一 root 下旧版本切片。 */
    void activatePublishedDocumentChunks(String rootId, String activeDocumentId);

    /** 撤回知识版本时，同事务将该文档全部切片置为 is_active=0。 */
    void deactivateDocumentChunks(String documentId);

    List<KnowledgeChunkVectorVO> findDocumentChunks(String documentId);

    List<VectorSyncModels.KnowledgeCompensateTarget> findDueKnowledgeCompensations(int limit);

    Map<String, Long> countProductVectorsByStatus();

    Map<String, Long> countKnowledgeChunksByStatus();

    long countAlertingProductSyncFailures(int minRetryCount);
}
