package cn.bugstack.ai.infrastructure.dao.po;

import java.time.Instant;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 跨会话受控结构化买家偏好记忆持久化对象（仅白名单结构化槽位，不含自由指令）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UserPreferenceMemoryPO {

    private String userId;
    private String preferencesJson;
    private int version;
    private Instant updatedAt;
}
