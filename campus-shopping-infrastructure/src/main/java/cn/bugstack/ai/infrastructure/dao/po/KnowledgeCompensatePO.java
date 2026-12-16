package cn.bugstack.ai.infrastructure.dao.po;

import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 待补偿知识文档联合投影。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class KnowledgeCompensatePO {

    private String documentId;
    private String rootId;
    private String baseId;
    private String merchantId;
    private String visibility;
    private Integer version;
    private String title;
    private String content;
    private String status;
    private String indexStatus;
    private String milvusSyncStatus;
    private String embeddingModel;
    private Integer embeddingDim;
    private Integer retryCount;
}
