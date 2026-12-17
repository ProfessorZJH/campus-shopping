package cn.bugstack.ai.infrastructure.dao.po;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 向量同步状态 GROUP BY 聚合计数投影。 */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class VectorStatusCountPO {

    private String syncStatus;
    private long count;
}
