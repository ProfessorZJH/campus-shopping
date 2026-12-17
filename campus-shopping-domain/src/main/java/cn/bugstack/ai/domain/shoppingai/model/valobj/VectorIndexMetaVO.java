package cn.bugstack.ai.domain.shoppingai.model.valobj;

/** MySQL ai_vector_index_meta 权威索引版本与重建状态。 */
public record VectorIndexMetaVO(String indexScope, String activeModel, int activeDim, String milvusCollection, String rebuildStatus, long rebuildGeneration) {
    public static final String SCOPE_PRODUCT = "PRODUCT";
    public static final String SCOPE_KNOWLEDGE = "KNOWLEDGE";
    public static final String REBUILD_IDLE = "IDLE";
    public static final String REBUILD_REBUILDING = "REBUILDING";
    public static final String REBUILD_FAILED = "FAILED";

    public VectorIndexMetaVO {
        indexScope = indexScope == null ? SCOPE_PRODUCT : indexScope.strip();
        activeModel = activeModel == null ? "" : activeModel.strip();
        activeDim = Math.max(0, activeDim);
        milvusCollection = milvusCollection == null ? "" : milvusCollection.strip();
        rebuildStatus = rebuildStatus == null || rebuildStatus.isBlank() ? REBUILD_IDLE : rebuildStatus.strip();
        rebuildGeneration = Math.max(1L, rebuildGeneration);
    }
}
