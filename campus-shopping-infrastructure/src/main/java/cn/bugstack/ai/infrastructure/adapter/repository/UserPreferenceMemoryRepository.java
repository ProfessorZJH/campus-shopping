package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IUserPreferenceMemoryRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO;
import cn.bugstack.ai.infrastructure.dao.IAiDao;
import cn.bugstack.ai.infrastructure.dao.po.UserPreferenceMemoryPO;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.Resource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Repository;

/** 跨会话受控结构化偏好记忆 MyBatis 持久化适配器。 */
@Repository
public class UserPreferenceMemoryRepository implements IUserPreferenceMemoryRepository {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    @Resource
    private IAiDao dao;

    @Override
    public UserPreferenceMemoryVO findByUserId(String userId) {
        UserPreferenceMemoryPO po = dao.userPreferenceMemory(userId);
        if (po == null) return null;
        return deserialize(po);
    }

    @Override
    public boolean save(UserPreferenceMemoryVO memory, int expectedVersion) {
        String json = serialize(memory);
        if (expectedVersion <= 0) {
            UserPreferenceMemoryPO po = UserPreferenceMemoryPO.builder()
                .userId(memory.userId())
                .preferencesJson(json)
                .version(1)
                .updatedAt(memory.updatedAt() == null ? Instant.now() : memory.updatedAt())
                .build();
            try {
                return dao.userPreferenceMemoryInsert(po) == 1;
            } catch (RuntimeException duplicateRace) {
                return false;
            }
        }
        return dao.userPreferenceMemoryUpdate(memory.userId(), json, expectedVersion) == 1;
    }

    @Override
    public void deleteByUserId(String userId) {
        dao.userPreferenceMemoryDelete(userId);
    }

    private static String serialize(UserPreferenceMemoryVO m) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("dietaryExclusions", m.dietaryExclusions());
        body.put("tastePreferences", m.tastePreferences());
        body.put("defaultPickupZone", m.defaultPickupZone());
        if (m.typicalBudgetMinCent() != null) body.put("typicalBudgetMinCent", m.typicalBudgetMinCent());
        if (m.typicalBudgetMaxCent() != null) body.put("typicalBudgetMaxCent", m.typicalBudgetMaxCent());
        body.put("dislikedTerms", m.dislikedTerms());
        try {
            return MAPPER.writeValueAsString(body);
        } catch (Exception ex) {
            throw new IllegalStateException("序列化用户偏好记忆失败", ex);
        }
    }

    private static UserPreferenceMemoryVO deserialize(UserPreferenceMemoryPO po) {
        try {
            JsonNode root =
                po.getPreferencesJson() == null || po.getPreferencesJson().isBlank() ? MAPPER.createObjectNode() : MAPPER.readTree(po.getPreferencesJson());
            return new UserPreferenceMemoryVO(
                po.getUserId(),
                readStringList(root.path("dietaryExclusions")),
                readStringList(root.path("tastePreferences")),
                root.path("defaultPickupZone").asText(""),
                root.hasNonNull("typicalBudgetMinCent") ? root.path("typicalBudgetMinCent").asLong() : null,
                root.hasNonNull("typicalBudgetMaxCent") ? root.path("typicalBudgetMaxCent").asLong() : null,
                readStringList(root.path("dislikedTerms")),
                po.getVersion(),
                po.getUpdatedAt()
            );
        } catch (Exception ex) {
            return UserPreferenceMemoryVO.empty(po.getUserId());
        }
    }

    private static List<String> readStringList(JsonNode node) {
        if (node == null || !node.isArray()) return List.of();
        List<String> out = new ArrayList<>();
        for (JsonNode n : node) {
            if (n.isTextual()) out.add(n.asText());
        }
        return out;
    }
}
