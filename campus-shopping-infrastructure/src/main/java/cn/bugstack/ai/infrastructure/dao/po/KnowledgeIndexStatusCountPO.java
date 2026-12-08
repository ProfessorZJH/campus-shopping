package cn.bugstack.ai.infrastructure.dao.po;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 知识文档按 index_status 分组聚合计数投影。 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class KnowledgeIndexStatusCountPO {

    private String indexStatus;
    private long count;
}
