package cn.bugstack.ai.domain.shoppingai.service;

import cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO;
import java.util.List;

/** 跨会话受控结构化偏好记忆领域服务（严格按登录用户隔离并防提示注入）。 */
public interface IUserPreferenceMemoryService {
    UserPreferenceMemoryVO get(String actor);

    UserPreferenceMemoryVO mergePreferences(
        String actor,
        List<String> dietaryExclusions,
        List<String> tastePreferences,
        String defaultPickupZone,
        Long typicalBudgetMinCent,
        Long typicalBudgetMaxCent,
        List<String> dislikedTerms
    );

    UserPreferenceMemoryVO removeItem(String actor, String field, String value);

    UserPreferenceMemoryVO clear(String actor);
}
