package cn.bugstack.ai.api.dto;

import java.time.Instant;
import java.util.List;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 跨会话受控结构化买家偏好记忆对外响应 DTO（仅含白名单槽位，前端渲染可控记忆胶囊）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UserMemoryResponseDTO {

    private List<String> dietaryExclusions;
    private List<String> tastePreferences;
    private String defaultPickupZone;
    private Long typicalBudgetMinCent;
    private Long typicalBudgetMaxCent;
    private List<String> dislikedTerms;
    private int version;
    private Instant updatedAt;
}
