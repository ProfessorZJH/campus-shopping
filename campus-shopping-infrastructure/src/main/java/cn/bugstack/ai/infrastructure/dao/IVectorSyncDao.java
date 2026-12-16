package cn.bugstack.ai.infrastructure.dao;

import cn.bugstack.ai.infrastructure.dao.po.KnowledgeChunkVectorPO;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeCompensatePO;
import cn.bugstack.ai.infrastructure.dao.po.ProductVectorPO;
import cn.bugstack.ai.infrastructure.dao.po.VectorIndexMetaPO;
import cn.bugstack.ai.infrastructure.dao.po.VectorStatusCountPO;
import java.time.Instant;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

/** Wave 2 权威向量投影表（ai_product_vector / ai_knowledge_chunk / ai_vector_index_meta / ai_document）MyBatis 映射。 */
@Mapper
public interface IVectorSyncDao {
    ProductVectorPO findProductVector(@Param("productId") String productId);

    ProductVectorPO findProductVectorForUpdate(@Param("productId") String productId);

    List<ProductVectorPO> findProductVectorsByMerchant(@Param("merchantId") String merchantId);

    List<ProductVectorPO> findProductVectorsByMerchantForUpdate(@Param("merchantId") String merchantId);

    int insertProductVector(@Param("p") ProductVectorPO row);

    int updateProductMutation(@Param("p") ProductVectorPO row);

    int deactivateProductVectorRow(@Param("productId") String productId, @Param("nextVersion") long nextVersion, @Param("now") Instant now);

    List<ProductVectorPO> lockDueProductVectors(@Param("now") Instant now, @Param("limit") int limit);

    int assignProductVectorLease(
        @Param("productId") String productId,
        @Param("leaseToken") String leaseToken,
        @Param("leaseExpiresAt") Instant leaseExpiresAt,
        @Param("now") Instant now
    );

    int persistProductEmbeddedKeepLeaseCas(
        @Param("productId") String productId,
        @Param("sourceVersion") long sourceVersion,
        @Param("contentHash") String contentHash,
        @Param("leaseToken") String leaseToken,
        @Param("model") String model,
        @Param("dim") int dim,
        @Param("blob") byte[] blob,
        @Param("norm") double norm,
        @Param("now") Instant now
    );

    int completeProductVectorCas(
        @Param("productId") String productId,
        @Param("sourceVersion") long sourceVersion,
        @Param("contentHash") String contentHash,
        @Param("leaseToken") String leaseToken,
        @Param("model") String model,
        @Param("dim") int dim,
        @Param("blob") byte[] blob,
        @Param("norm") double norm,
        @Param("milvusDone") boolean milvusDone,
        @Param("targetStatus") String targetStatus,
        @Param("now") Instant now
    );

    int completeProductDeleteCas(
        @Param("productId") String productId,
        @Param("sourceVersion") long sourceVersion,
        @Param("leaseToken") String leaseToken,
        @Param("milvusDone") boolean milvusDone,
        @Param("now") Instant now
    );

    int failProductVectorCas(
        @Param("productId") String productId,
        @Param("sourceVersion") long sourceVersion,
        @Param("leaseToken") String leaseToken,
        @Param("nextRetryAt") Instant nextRetryAt,
        @Param("errorCode") String errorCode,
        @Param("now") Instant now
    );

    VectorIndexMetaPO findIndexMeta(@Param("indexScope") String indexScope);

    VectorIndexMetaPO findIndexMetaForUpdate(@Param("indexScope") String indexScope);

    int insertIndexMeta(@Param("m") VectorIndexMetaPO meta);

    int updateIndexMeta(@Param("m") VectorIndexMetaPO meta);

    long countMismatchedActiveProductVectors(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim);

    long countUnconvergedActiveProductVectors(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim);

    int resetProductVectorsForRebuild(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim, @Param("now") Instant now);

    long countMismatchedExternalKnowledgeChunks(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim);

    long countUnconvergedExternalKnowledgeChunks(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim);

    int resetExternalKnowledgeChunksForRebuild(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim, @Param("now") Instant now);

    int resetExternalDocumentsForRebuild(@Param("activeModel") String activeModel, @Param("activeDim") int activeDim, @Param("now") Instant now);

    int completeIndexMetaRebuild(
        @Param("indexScope") String indexScope,
        @Param("activeModel") String activeModel,
        @Param("activeDim") int activeDim,
        @Param("now") Instant now
    );

    int completeDocumentAttemptWithVectorMeta(
        @Param("documentId") String documentId,
        @Param("attemptToken") String attemptToken,
        @Param("version") int version,
        @Param("contentHash") String contentHash,
        @Param("embeddingModel") String embeddingModel,
        @Param("embeddingDim") int embeddingDim,
        @Param("milvusSyncStatus") String milvusSyncStatus,
        @Param("markReady") boolean markReady,
        @Param("now") Instant now
    );

    int updateDocumentVectorMetaDirect(
        @Param("documentId") String documentId,
        @Param("version") int version,
        @Param("contentHash") String contentHash,
        @Param("embeddingModel") String embeddingModel,
        @Param("embeddingDim") int embeddingDim,
        @Param("milvusSyncStatus") String milvusSyncStatus,
        @Param("markReady") boolean markReady,
        @Param("now") Instant now
    );

    String findRootActiveDocumentId(@Param("rootId") String rootId);

    int deleteDocumentChunks(@Param("documentId") String documentId);

    int insertKnowledgeChunk(@Param("c") KnowledgeChunkVectorPO chunk);

    int markDocumentMilvusSynced(@Param("documentId") String documentId, @Param("version") int version, @Param("now") Instant now);

    int markDocumentChunksSynced(@Param("documentId") String documentId, @Param("version") int version, @Param("now") Instant now);

    int markDocumentSyncFailed(
        @Param("documentId") String documentId,
        @Param("version") int version,
        @Param("milvusStageOnly") boolean milvusStageOnly,
        @Param("nextRetryAt") Instant nextRetryAt,
        @Param("errorCode") String errorCode,
        @Param("errorMessage") String errorMessage,
        @Param("now") Instant now
    );

    int markDocumentChunksFailed(
        @Param("documentId") String documentId,
        @Param("version") int version,
        @Param("nextRetryAt") Instant nextRetryAt,
        @Param("errorCode") String errorCode,
        @Param("now") Instant now
    );

    int activateDocumentChunks(@Param("documentId") String documentId, @Param("now") Instant now);

    int deactivateSiblingRootChunks(@Param("rootId") String rootId, @Param("activeDocumentId") String activeDocumentId, @Param("now") Instant now);

    int deactivateDocumentChunks(@Param("documentId") String documentId, @Param("now") Instant now);

    List<KnowledgeChunkVectorPO> findDocumentChunks(@Param("documentId") String documentId);

    List<KnowledgeCompensatePO> findDueKnowledgeCompensations(@Param("now") Instant now, @Param("limit") int limit);

    List<VectorStatusCountPO> countProductVectorsByStatus();

    List<VectorStatusCountPO> countKnowledgeChunksByStatus();

    long countAlertingProductSyncFailures(@Param("minRetryCount") int minRetryCount);
}
