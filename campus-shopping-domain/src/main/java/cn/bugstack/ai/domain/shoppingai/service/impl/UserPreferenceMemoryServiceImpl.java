package cn.bugstack.ai.domain.shoppingai.service.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.domain.shoppingai.adapter.repository.IUserPreferenceMemoryRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO;
import cn.bugstack.ai.domain.shoppingai.service.IUserPreferenceMemoryService;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import org.springframework.stereotype.Service;

/** 跨会话结构化偏好记忆领域实现：强类型白名单过滤 + 乐观锁重试 + 按 actor 严格隔离。 */
@Service
public class UserPreferenceMemoryServiceImpl implements IUserPreferenceMemoryService {

    private final IUserPreferenceMemoryRepository repository;
    private final Clock clock;

    public UserPreferenceMemoryServiceImpl(IUserPreferenceMemoryRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    public UserPreferenceMemoryVO get(String actor) {
        String userId = requireActor(actor);
        UserPreferenceMemoryVO loaded = repository.findByUserId(userId);
        return loaded == null ? UserPreferenceMemoryVO.empty(userId) : loaded;
    }

    @Override
    public UserPreferenceMemoryVO mergePreferences(
        String actor,
        List<String> dietaryExclusions,
        List<String> tastePreferences,
        String defaultPickupZone,
        Long typicalBudgetMinCent,
        Long typicalBudgetMaxCent,
        List<String> dislikedTerms
    ) {
        String userId = requireActor(actor);
        Instant now = clock.instant();
        for (int attempt = 0; attempt < 2; attempt++) {
            UserPreferenceMemoryVO existing = get(userId);
            UserPreferenceMemoryVO merged = existing.merge(
                dietaryExclusions,
                tastePreferences,
                defaultPickupZone,
                typicalBudgetMinCent,
                typicalBudgetMaxCent,
                dislikedTerms,
                now
            );
            if (merged.isEmpty() && existing.version() == 0) {
                return merged;
            }
            if (repository.save(merged, existing.version())) {
                return new UserPreferenceMemoryVO(
                    merged.userId(),
                    merged.dietaryExclusions(),
                    merged.tastePreferences(),
                    merged.defaultPickupZone(),
                    merged.typicalBudgetMinCent(),
                    merged.typicalBudgetMaxCent(),
                    merged.dislikedTerms(),
                    existing.version() + 1,
                    now
                );
            }
        }
        return get(userId);
    }

    @Override
    public UserPreferenceMemoryVO removeItem(String actor, String field, String value) {
        String userId = requireActor(actor);
        Instant now = clock.instant();
        UserPreferenceMemoryVO existing = get(userId);
        if (existing.version() == 0) {
            return existing;
        }
        UserPreferenceMemoryVO next = existing.removeItem(field, value, now);
        if (next.isEmpty()) {
            repository.deleteByUserId(userId);
            return UserPreferenceMemoryVO.empty(userId);
        }
        repository.save(next, existing.version());
        return get(userId);
    }

    @Override
    public UserPreferenceMemoryVO clear(String actor) {
        String userId = requireActor(actor);
        repository.deleteByUserId(userId);
        return UserPreferenceMemoryVO.empty(userId);
    }

    private static String requireActor(String actor) {
        require(actor != null && !actor.isBlank(), ResponseCode.AUTH_UNAUTHENTICATED);
        return actor.trim();
    }
}
