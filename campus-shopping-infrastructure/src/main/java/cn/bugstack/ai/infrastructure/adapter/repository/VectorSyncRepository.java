package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeChunkVectorVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorIndexMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.infrastructure.dao.IVectorSyncDao;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeChunkVectorPO;
import cn.bugstack.ai.infrastructure.dao.po.KnowledgeCompensatePO;
import cn.bugstack.ai.infrastructure.dao.po.ProductVectorPO;
import cn.bugstack.ai.infrastructure.dao.po.VectorIndexMetaPO;
import cn.bugstack.ai.infrastructure.dao.po.VectorStatusCountPO;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.Resource;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * 权威向量投影（ai_product_vector / ai_knowledge_chunk / ai_vector_index_meta）持久化仓储实现（ADR-026）：
 * - 业务写方法参与调用方事务（REQUIRED），保证商品状态与向量补偿行原子共生死；
 * - 补偿器 Phase 1 领取租约与 Phase 3 CAS 回写使用短事务（REQUIRES_NEW），远程调用期间零事务与零行锁。
 */
@Repository
public class VectorSyncRepository implements IVectorSyncRepository {

    private static final int MAX_CLAIM_BATCH = 64;
    private static final String SAFE_KNOWLEDGE_FAIL_MESSAGE = "索引构建失败，可检查服务配置后重试";

    @Resource
    private IVectorSyncDao dao;

    @Resource
    private Clock clock;

    @Resource
    private ObjectMapper mapper;

    private Clock effectiveClock() {
        return clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    public ProductVectorStateVO findProductVector(String productId) {
        if (productId == null || productId.isBlank()) return null;
        return toProductVO(dao.findProductVector(productId.strip()));
    }

    @Override
    public List<ProductVectorStateVO> findProductVectorsByMerchant(String merchantId) {
        if (merchantId == null || merchantId.isBlank()) return List.of();
        List<ProductVectorPO> rows = dao.findProductVectorsByMerchant(merchantId.strip());
        return rows == null ? List.of() : rows.stream().map(this::toProductVO).toList();
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public ProductVectorStateVO upsertProductMutation(
        String productId,
        String merchantId,
        String categoryCode,
        boolean active,
        String contentHash,
        String indexText,
        String filterMetaJson
    ) {
        Instant now = effectiveClock().instant();
        String safeProductId = productId.strip();
        String safeMerchantId = merchantId == null ? "" : merchantId.strip();
        String safeCategory = categoryCode == null ? "" : categoryCode.strip();
        String safeHash = contentHash == null ? "" : contentHash.strip();
        String safeText = indexText == null ? "" : indexText;
        String safeMeta = filterMetaJson == null || filterMetaJson.isBlank() ? null : filterMetaJson;

        ProductVectorPO existing = dao.findProductVector(safeProductId);
        if (existing == null) {
            String initialStatus = active ? ProductVectorStateVO.STATUS_PENDING : ProductVectorStateVO.STATUS_DELETED;
            ProductVectorPO created = ProductVectorPO.builder()
                .productId(safeProductId)
                .merchantId(safeMerchantId)
                .categoryCode(safeCategory)
                .isActive(active)
                .sourceVersion(1L)
                .syncedVersion(0L)
                .milvusSyncedVersion(0L)
                .contentHash(safeHash)
                .vectorContentHash("")
                .indexText(safeText)
                .filterMetaJson(safeMeta)
                .embeddingModel("")
                .embeddingDim(0)
                .vectorBlob(null)
                .vectorNorm(0.0d)
                .syncStatus(initialStatus)
                .leaseToken(null)
                .leaseExpiresAt(null)
                .retryCount(0)
                .nextRetryAt(active ? now : null)
                .lastErrorCode("")
                .lastSyncedAt(null)
                .createdAt(now)
                .updatedAt(now)
                .build();
            try {
                // 避免对不存在的主键执行 SELECT ... FOR UPDATE 产生 InnoDB 间隙锁死锁（并发新建商品场景）。
                dao.insertProductVector(created);
                return toProductVO(created);
            } catch (DuplicateKeyException concurrentInsert) {
                // 极罕见的同 productId 并发插入退回行级 FOR UPDATE 更新路径。
            }
        }
        existing = dao.findProductVectorForUpdate(safeProductId);
        if (existing == null) {
            throw new IllegalStateException("ai_product_vector row missing after concurrent insert: " + safeProductId);
        }

        long prevVersion = existing.getSourceVersion() == null ? 1L : existing.getSourceVersion();
        long nextVersion = Math.max(1L, prevVersion + 1L);
        String nextStatus;
        if (!active) {
            boolean neverIndexedDraft =
                !Boolean.TRUE.equals(existing.getIsActive()) &&
                ProductVectorStateVO.STATUS_DELETED.equals(existing.getSyncStatus()) &&
                (existing.getSyncedVersion() == null || existing.getSyncedVersion() == 0L) &&
                (existing.getMilvusSyncedVersion() == null || existing.getMilvusSyncedVersion() == 0L);
            nextStatus = neverIndexedDraft ? ProductVectorStateVO.STATUS_DELETED : ProductVectorStateVO.STATUS_PENDING_DELETE;
        } else {
            VectorIndexMetaPO meta = dao.findIndexMeta(VectorIndexMetaVO.SCOPE_PRODUCT);
            String reqModel = meta == null || meta.getActiveModel() == null ? "" : meta.getActiveModel();
            int reqDim = meta == null || meta.getActiveDim() == null ? 0 : meta.getActiveDim();
            boolean reuseVector = hasReusableVector(existing, safeHash, reqModel, reqDim);
            nextStatus = reuseVector ? ProductVectorStateVO.STATUS_EMBEDDED : ProductVectorStateVO.STATUS_PENDING;
        }

        ProductVectorPO updated = ProductVectorPO.builder()
            .productId(safeProductId)
            .merchantId(safeMerchantId)
            .categoryCode(safeCategory)
            .isActive(active)
            .sourceVersion(nextVersion)
            .syncedVersion(existing.getSyncedVersion())
            .milvusSyncedVersion(existing.getMilvusSyncedVersion())
            .contentHash(safeHash)
            .vectorContentHash(existing.getVectorContentHash())
            .indexText(safeText)
            .filterMetaJson(safeMeta)
            .embeddingModel(existing.getEmbeddingModel())
            .embeddingDim(existing.getEmbeddingDim())
            .vectorBlob(existing.getVectorBlob())
            .vectorNorm(existing.getVectorNorm())
            .syncStatus(nextStatus)
            .leaseToken(null)
            .leaseExpiresAt(null)
            .retryCount(0)
            .nextRetryAt(ProductVectorStateVO.STATUS_DELETED.equals(nextStatus) ? null : now)
            .lastErrorCode("")
            .lastSyncedAt(existing.getLastSyncedAt())
            .createdAt(existing.getCreatedAt())
            .updatedAt(now)
            .build();
        dao.updateProductMutation(updated);
        return toProductVO(updated);
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public List<ProductVectorStateVO> deactivateMerchantProducts(String merchantId) {
        if (merchantId == null || merchantId.isBlank()) return List.of();
        Instant now = effectiveClock().instant();
        List<ProductVectorPO> rows = dao.findProductVectorsByMerchantForUpdate(merchantId.strip());
        if (rows == null || rows.isEmpty()) return List.of();
        List<ProductVectorStateVO> affected = new ArrayList<>();
        for (ProductVectorPO row : rows) {
            boolean alreadyDeleted = !Boolean.TRUE.equals(row.getIsActive()) && ProductVectorStateVO.STATUS_DELETED.equals(row.getSyncStatus());
            if (alreadyDeleted) continue;
            long prevVersion = row.getSourceVersion() == null ? 1L : row.getSourceVersion();
            long nextVersion = Math.max(1L, prevVersion + 1L);
            dao.deactivateProductVectorRow(row.getProductId(), nextVersion, now);
            row.setIsActive(false);
            row.setSourceVersion(nextVersion);
            row.setSyncStatus(ProductVectorStateVO.STATUS_PENDING_DELETE);
            row.setLeaseToken(null);
            row.setLeaseExpiresAt(null);
            row.setRetryCount(0);
            row.setNextRetryAt(now);
            row.setLastErrorCode("");
            row.setUpdatedAt(now);
            affected.add(toProductVO(row));
        }
        return List.copyOf(affected);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public List<ProductVectorStateVO> claimDueProductVectors(int limit, String leaseToken, int leaseSeconds) {
        int boundedLimit = Math.max(1, Math.min(limit, MAX_CLAIM_BATCH));
        int boundedLeaseSec = Math.max(5, Math.min(leaseSeconds, 600));
        Instant now = effectiveClock().instant();
        Instant expiresAt = now.plusSeconds(boundedLeaseSec);
        List<ProductVectorPO> locked = dao.lockDueProductVectors(now, boundedLimit);
        if (locked == null || locked.isEmpty()) return List.of();
        List<ProductVectorStateVO> claimed = new ArrayList<>(locked.size());
        for (ProductVectorPO row : locked) {
            dao.assignProductVectorLease(row.getProductId(), leaseToken, expiresAt, now);
            row.setLeaseToken(leaseToken);
            row.setLeaseExpiresAt(expiresAt);
            row.setUpdatedAt(now);
            claimed.add(toProductVO(row));
        }
        return List.copyOf(claimed);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean persistProductEmbeddedKeepLeaseCas(
        String productId,
        long expectedSourceVersion,
        String expectedContentHash,
        String expectedLeaseToken,
        String embeddingModel,
        int embeddingDim,
        byte[] vectorBlob,
        double vectorNorm
    ) {
        VectorSyncModels.validateFloat32Blob(vectorBlob, embeddingDim);
        Instant now = effectiveClock().instant();
        return (
            dao.persistProductEmbeddedKeepLeaseCas(
                productId,
                expectedSourceVersion,
                expectedContentHash,
                expectedLeaseToken,
                embeddingModel,
                embeddingDim,
                vectorBlob,
                vectorNorm,
                now
            ) == 1
        );
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean completeProductVectorCas(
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
    ) {
        VectorSyncModels.validateFloat32Blob(vectorBlob, embeddingDim);
        String safeStatus = ProductVectorStateVO.STATUS_EMBEDDED.equals(targetStatus)
            ? ProductVectorStateVO.STATUS_EMBEDDED
            : ProductVectorStateVO.STATUS_SYNCED;
        Instant now = effectiveClock().instant();
        return (
            dao.completeProductVectorCas(
                productId,
                expectedSourceVersion,
                expectedContentHash,
                expectedLeaseToken,
                embeddingModel,
                embeddingDim,
                vectorBlob,
                vectorNorm,
                milvusDone,
                safeStatus,
                now
            ) == 1
        );
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean completeProductDeleteCas(String productId, long expectedSourceVersion, String expectedLeaseToken, boolean milvusDone) {
        Instant now = effectiveClock().instant();
        return dao.completeProductDeleteCas(productId, expectedSourceVersion, expectedLeaseToken, milvusDone, now) == 1;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean failProductVectorCas(String productId, long expectedSourceVersion, String expectedLeaseToken, int backoffSeconds, String errorCode) {
        Instant now = effectiveClock().instant();
        int boundedBackoff = Math.max(1, Math.min(backoffSeconds, 3600));
        String safeCode = VectorSyncModels.sanitizeErrorCode(errorCode);
        return dao.failProductVectorCas(productId, expectedSourceVersion, expectedLeaseToken, now.plusSeconds(boundedBackoff), safeCode, now) == 1;
    }

    @Override
    public VectorIndexMetaVO findIndexMeta(String indexScope) {
        if (indexScope == null || indexScope.isBlank()) return null;
        return toMetaVO(dao.findIndexMeta(indexScope.strip()));
    }

    /** 初始化尚未记录模型/维度的索引元数据（无既有行失配时保持 IDLE）。 */
    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public void initializeIndexMetaIfBlank(String indexScope, String activeModel, int activeDim, String milvusCollection) {
        if (indexScope == null || activeModel == null || activeModel.isBlank() || activeDim <= 0) return;
        Instant now = effectiveClock().instant();
        String scope = indexScope.strip();
        VectorIndexMetaPO cur = dao.findIndexMetaForUpdate(scope);
        boolean mismatchedExisting = VectorIndexMetaVO.SCOPE_PRODUCT.equals(scope)
            ? dao.countMismatchedActiveProductVectors(activeModel.strip(), activeDim) > 0L
            : dao.countMismatchedExternalKnowledgeChunks(activeModel.strip(), activeDim) > 0L;
        if (mismatchedExisting) {
            applyRebuildLocked(scope, cur, activeModel.strip(), activeDim, milvusCollection, now);
            return;
        }
        if (cur == null) {
            dao.insertIndexMeta(
                VectorIndexMetaPO.builder()
                    .indexScope(scope)
                    .activeModel(activeModel.strip())
                    .activeDim(activeDim)
                    .milvusCollection(milvusCollection == null ? "" : milvusCollection.strip())
                    .rebuildStatus(VectorIndexMetaVO.REBUILD_IDLE)
                    .rebuildGeneration(1L)
                    .rebuildStartedAt(null)
                    .rebuildCompletedAt(now)
                    .updatedAt(now)
                    .build()
            );
        } else if (cur.getActiveModel() == null || cur.getActiveModel().isBlank() || cur.getActiveDim() == null || cur.getActiveDim() == 0) {
            cur.setActiveModel(activeModel.strip());
            cur.setActiveDim(activeDim);
            cur.setMilvusCollection(milvusCollection == null ? "" : milvusCollection.strip());
            cur.setRebuildStatus(VectorIndexMetaVO.REBUILD_IDLE);
            cur.setUpdatedAt(now);
            dao.updateIndexMeta(cur);
        }
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public void beginIndexRebuild(String indexScope, String activeModel, int activeDim, String milvusCollection) {
        if (indexScope == null || activeModel == null || activeModel.isBlank() || activeDim <= 0) return;
        Instant now = effectiveClock().instant();
        String scope = indexScope.strip();
        VectorIndexMetaPO cur = dao.findIndexMetaForUpdate(scope);
        applyRebuildLocked(scope, cur, activeModel.strip(), activeDim, milvusCollection, now);
    }

    private void applyRebuildLocked(String scope, VectorIndexMetaPO cur, String model, int dim, String milvusCollection, Instant now) {
        String safeCol = milvusCollection == null ? "" : milvusCollection.strip();
        if (cur == null) {
            dao.insertIndexMeta(
                VectorIndexMetaPO.builder()
                    .indexScope(scope)
                    .activeModel(model)
                    .activeDim(dim)
                    .milvusCollection(safeCol)
                    .rebuildStatus(VectorIndexMetaVO.REBUILD_REBUILDING)
                    .rebuildGeneration(2L)
                    .rebuildStartedAt(now)
                    .rebuildCompletedAt(null)
                    .updatedAt(now)
                    .build()
            );
        } else {
            long prevGen = cur.getRebuildGeneration() == null ? 1L : cur.getRebuildGeneration();
            cur.setActiveModel(model);
            cur.setActiveDim(dim);
            cur.setMilvusCollection(safeCol);
            cur.setRebuildStatus(VectorIndexMetaVO.REBUILD_REBUILDING);
            cur.setRebuildGeneration(Math.max(1L, prevGen + 1L));
            cur.setRebuildStartedAt(now);
            cur.setRebuildCompletedAt(null);
            cur.setUpdatedAt(now);
            dao.updateIndexMeta(cur);
        }
        if (VectorIndexMetaVO.SCOPE_PRODUCT.equals(scope)) {
            dao.resetProductVectorsForRebuild(model, dim, now);
        } else if (VectorIndexMetaVO.SCOPE_KNOWLEDGE.equals(scope)) {
            dao.resetExternalKnowledgeChunksForRebuild(model, dim, now);
            dao.resetExternalDocumentsForRebuild(model, dim, now);
        }
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean completeIndexRebuildIfConverged(String indexScope, String activeModel, int activeDim) {
        if (indexScope == null || activeModel == null || activeModel.isBlank() || activeDim <= 0) return false;
        String scope = indexScope.strip();
        String model = activeModel.strip();
        long pending = VectorIndexMetaVO.SCOPE_PRODUCT.equals(scope)
            ? dao.countUnconvergedActiveProductVectors(model, activeDim)
            : dao.countUnconvergedExternalKnowledgeChunks(model, activeDim);
        if (pending > 0L) {
            return false;
        }
        return dao.completeIndexMetaRebuild(scope, model, activeDim, effectiveClock().instant()) == 1;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public boolean saveKnowledgeChunksAtomically(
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
    ) {
        if (document == null || chunks == null || chunks.isEmpty()) return false;
        Instant now = effectiveClock().instant();
        String safeDocHash = docContentHash == null ? "" : docContentHash;
        String safeMilvusStatus = milvusSyncStatus == null || milvusSyncStatus.isBlank() ? "NOT_REQUIRED" : milvusSyncStatus;
        String safeChunkStatus = chunkSyncStatus == null || chunkSyncStatus.isBlank() ? "SYNCED" : chunkSyncStatus;

        int updatedDoc;
        if (expectedAttemptToken != null && !expectedAttemptToken.isBlank()) {
            updatedDoc = dao.completeDocumentAttemptWithVectorMeta(
                document.id(),
                expectedAttemptToken,
                document.version(),
                safeDocHash,
                embeddingModel,
                embeddingDim,
                safeMilvusStatus,
                markDocumentReady,
                now
            );
        } else {
            updatedDoc = dao.updateDocumentVectorMetaDirect(
                document.id(),
                document.version(),
                safeDocHash,
                embeddingModel,
                embeddingDim,
                safeMilvusStatus,
                markDocumentReady,
                now
            );
        }
        if (updatedDoc != 1) {
            return false;
        }

        String rootActiveId = dao.findRootActiveDocumentId(document.rootId());
        boolean effectiveActive = documentActive || document.id().equals(rootActiveId);

        dao.deleteDocumentChunks(document.id());
        for (KnowledgeChunkVectorVO chunk : chunks) {
            VectorSyncModels.validateFloat32Blob(chunk.vectorBlob(), embeddingDim);
            dao.insertKnowledgeChunk(
                KnowledgeChunkVectorPO.builder()
                    .chunkId(chunk.chunkId())
                    .documentId(document.id())
                    .rootId(document.rootId())
                    .baseId(document.baseId())
                    .merchantId(document.merchantId())
                    .visibility(document.visibility())
                    .documentVersion(document.version())
                    .sourceVersion(Math.max(1L, chunk.sourceVersion()))
                    .ordinal(chunk.ordinal())
                    .title(chunk.title())
                    .body(chunk.body())
                    .contentHash(chunk.contentHash())
                    .externalAllowed(externalAllowed)
                    .isActive(effectiveActive)
                    .embeddingModel(embeddingModel)
                    .embeddingDim(embeddingDim)
                    .vectorBlob(chunk.vectorBlob())
                    .vectorNorm(chunk.vectorNorm())
                    .syncStatus(safeChunkStatus)
                    .retryCount(0)
                    .nextRetryAt(null)
                    .lastErrorCode("")
                    .lastSyncedAt("SYNCED".equals(safeChunkStatus) ? now : null)
                    .createdAt(now)
                    .updatedAt(now)
                    .build()
            );
        }
        return true;
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public void markKnowledgeMilvusSynced(String documentId, int expectedVersion) {
        Instant now = effectiveClock().instant();
        dao.markDocumentMilvusSynced(documentId, expectedVersion, now);
        dao.markDocumentChunksSynced(documentId, expectedVersion, now);
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW, rollbackFor = Exception.class)
    @Override
    public void markKnowledgeSyncFailed(String documentId, int expectedVersion, boolean milvusStageOnly, int backoffSeconds, String errorCode) {
        Instant now = effectiveClock().instant();
        int boundedBackoff = Math.max(1, Math.min(backoffSeconds, 3600));
        Instant nextRetryAt = now.plusSeconds(boundedBackoff);
        String safeCode = VectorSyncModels.sanitizeErrorCode(errorCode);
        dao.markDocumentSyncFailed(documentId, expectedVersion, milvusStageOnly, nextRetryAt, safeCode, SAFE_KNOWLEDGE_FAIL_MESSAGE, now);
        dao.markDocumentChunksFailed(documentId, expectedVersion, nextRetryAt, safeCode, now);
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void activatePublishedDocumentChunks(String rootId, String activeDocumentId) {
        Instant now = effectiveClock().instant();
        dao.activateDocumentChunks(activeDocumentId, now);
        dao.deactivateSiblingRootChunks(rootId, activeDocumentId, now);
    }

    @Transactional(rollbackFor = Exception.class)
    @Override
    public void deactivateDocumentChunks(String documentId) {
        Instant now = effectiveClock().instant();
        dao.deactivateDocumentChunks(documentId, now);
    }

    @Override
    public List<KnowledgeChunkVectorVO> findDocumentChunks(String documentId) {
        if (documentId == null || documentId.isBlank()) return List.of();
        List<KnowledgeChunkVectorPO> rows = dao.findDocumentChunks(documentId.strip());
        return rows == null ? List.of() : rows.stream().map(this::toKnowledgeChunkVO).toList();
    }

    @Override
    public List<VectorSyncModels.KnowledgeCompensateTarget> findDueKnowledgeCompensations(int limit) {
        int bounded = Math.max(1, Math.min(limit, MAX_CLAIM_BATCH));
        List<KnowledgeCompensatePO> rows = dao.findDueKnowledgeCompensations(effectiveClock().instant(), bounded);
        if (rows == null || rows.isEmpty()) return List.of();
        return rows
            .stream()
            .map(r ->
                new VectorSyncModels.KnowledgeCompensateTarget(
                    r.getDocumentId(),
                    r.getRootId(),
                    r.getBaseId(),
                    r.getMerchantId(),
                    r.getVisibility(),
                    r.getVersion() == null ? 1 : r.getVersion(),
                    r.getTitle(),
                    r.getContent(),
                    r.getStatus(),
                    r.getIndexStatus(),
                    r.getMilvusSyncStatus(),
                    r.getEmbeddingModel() == null ? "" : r.getEmbeddingModel(),
                    r.getEmbeddingDim() == null ? 0 : r.getEmbeddingDim(),
                    r.getRetryCount() == null ? 0 : r.getRetryCount()
                )
            )
            .toList();
    }

    @Override
    public Map<String, Long> countProductVectorsByStatus() {
        return toStatusMap(dao.countProductVectorsByStatus());
    }

    @Override
    public Map<String, Long> countKnowledgeChunksByStatus() {
        return toStatusMap(dao.countKnowledgeChunksByStatus());
    }

    @Override
    public long countAlertingProductSyncFailures(int minRetryCount) {
        return Math.max(0L, dao.countAlertingProductSyncFailures(Math.max(1, minRetryCount)));
    }

    private static boolean hasReusableVector(ProductVectorPO row, String targetHash, String requiredModel, int requiredDim) {
        byte[] blob = row.getVectorBlob();
        int dim = row.getEmbeddingDim() == null ? 0 : row.getEmbeddingDim();
        if (blob == null || blob.length == 0 || dim <= 0 || blob.length != dim * 4) return false;
        if (targetHash == null || targetHash.isBlank() || !targetHash.equals(row.getVectorContentHash())) return false;
        if (requiredModel != null && !requiredModel.isBlank() && !requiredModel.equals(row.getEmbeddingModel())) return false;
        if (requiredDim > 0 && requiredDim != dim) return false;
        return true;
    }

    private static Map<String, Long> toStatusMap(List<VectorStatusCountPO> rows) {
        if (rows == null || rows.isEmpty()) return Map.of();
        Map<String, Long> out = new LinkedHashMap<>();
        for (VectorStatusCountPO row : rows) {
            if (row != null && row.getSyncStatus() != null && !row.getSyncStatus().isBlank()) {
                out.put(row.getSyncStatus(), Math.max(0L, row.getCount()));
            }
        }
        return Map.copyOf(out);
    }

    private ProductVectorStateVO toProductVO(ProductVectorPO p) {
        if (p == null) return null;
        return new ProductVectorStateVO(
            p.getProductId(),
            p.getMerchantId(),
            p.getCategoryCode() == null ? "" : p.getCategoryCode(),
            Boolean.TRUE.equals(p.getIsActive()),
            p.getSourceVersion() == null ? 1L : p.getSourceVersion(),
            p.getSyncedVersion() == null ? 0L : p.getSyncedVersion(),
            p.getMilvusSyncedVersion() == null ? 0L : p.getMilvusSyncedVersion(),
            p.getContentHash() == null ? "" : p.getContentHash(),
            p.getVectorContentHash() == null ? "" : p.getVectorContentHash(),
            p.getIndexText() == null ? "" : p.getIndexText(),
            unwrapJsonColumn(p.getFilterMetaJson()),
            p.getEmbeddingModel() == null ? "" : p.getEmbeddingModel(),
            p.getEmbeddingDim() == null ? 0 : p.getEmbeddingDim(),
            p.getVectorBlob(),
            p.getVectorNorm() == null ? 0.0d : p.getVectorNorm(),
            p.getSyncStatus() == null ? ProductVectorStateVO.STATUS_PENDING : p.getSyncStatus(),
            p.getLeaseToken(),
            p.getLeaseExpiresAt(),
            p.getRetryCount() == null ? 0 : p.getRetryCount(),
            p.getNextRetryAt(),
            p.getLastErrorCode() == null ? "" : p.getLastErrorCode(),
            p.getLastSyncedAt()
        );
    }

    private KnowledgeChunkVectorVO toKnowledgeChunkVO(KnowledgeChunkVectorPO c) {
        if (c == null) return null;
        return new KnowledgeChunkVectorVO(
            c.getChunkId(),
            c.getDocumentId(),
            c.getRootId(),
            c.getBaseId(),
            c.getMerchantId(),
            c.getVisibility(),
            c.getDocumentVersion() == null ? 1 : c.getDocumentVersion(),
            c.getSourceVersion() == null ? 1L : c.getSourceVersion(),
            c.getOrdinal() == null ? 0 : c.getOrdinal(),
            c.getTitle(),
            c.getBody(),
            c.getContentHash(),
            Boolean.TRUE.equals(c.getExternalAllowed()),
            Boolean.TRUE.equals(c.getIsActive()),
            c.getEmbeddingModel() == null ? "" : c.getEmbeddingModel(),
            c.getEmbeddingDim() == null ? 0 : c.getEmbeddingDim(),
            c.getVectorBlob(),
            c.getVectorNorm() == null ? 0.0d : c.getVectorNorm(),
            c.getSyncStatus() == null ? "PENDING" : c.getSyncStatus(),
            c.getRetryCount() == null ? 0 : c.getRetryCount(),
            c.getNextRetryAt(),
            c.getLastErrorCode() == null ? "" : c.getLastErrorCode(),
            c.getLastSyncedAt()
        );
    }

    private static VectorIndexMetaVO toMetaVO(VectorIndexMetaPO m) {
        if (m == null) return null;
        return new VectorIndexMetaVO(
            m.getIndexScope(),
            m.getActiveModel(),
            m.getActiveDim() == null ? 0 : m.getActiveDim(),
            m.getMilvusCollection(),
            m.getRebuildStatus(),
            m.getRebuildGeneration() == null ? 1L : m.getRebuildGeneration()
        );
    }

    /** 兼容 H2 JSON 列对 VARCHAR 参数自动双层引号包装的行为，始终返回原始 JSON 对象文本。 */
    private String unwrapJsonColumn(String raw) {
        if (raw == null || raw.isBlank()) return null;
        String trimmed = raw.strip();
        if (trimmed.length() >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"") && mapper != null) {
            try {
                return mapper.readValue(trimmed, String.class);
            } catch (Exception ignored) {
                return trimmed;
            }
        }
        return trimmed;
    }
}
