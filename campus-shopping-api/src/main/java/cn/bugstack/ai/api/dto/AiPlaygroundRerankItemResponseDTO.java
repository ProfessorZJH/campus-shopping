package cn.bugstack.ai.api.dto;

import lombok.*;

/** 路由演练精排（RERANKER）单条候选打分结果响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiPlaygroundRerankItemResponseDTO {

    private int index;
    private double score;
    private String text;
}
