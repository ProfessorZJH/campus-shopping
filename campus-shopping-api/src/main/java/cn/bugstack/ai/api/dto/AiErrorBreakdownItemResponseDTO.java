package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 路由运行观测错误分类计数项响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiErrorBreakdownItemResponseDTO {

    private String category;
    private long count;
}
