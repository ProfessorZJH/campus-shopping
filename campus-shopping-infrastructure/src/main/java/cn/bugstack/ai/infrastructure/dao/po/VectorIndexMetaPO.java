package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** MySQL ai_vector_index_meta 权威索引版本与重建状态持久化对象。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class VectorIndexMetaPO {

    private String indexScope;
    private String activeModel;
    private Integer activeDim;
    private String milvusCollection;
    private String rebuildStatus;
    private Long rebuildGeneration;
    private Instant rebuildStartedAt;
    private Instant rebuildCompletedAt;
    private Instant updatedAt;
}
