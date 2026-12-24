package cn.bugstack.ai.domain.shoppingai.adapter.repository;

import cn.bugstack.ai.domain.shoppingai.model.valobj.UserPreferenceMemoryVO;

/** 跨会话受控结构化买家偏好记忆仓储端口。 */
public interface IUserPreferenceMemoryRepository {
    UserPreferenceMemoryVO findByUserId(String userId);

    /** 以乐观锁保存或新建用户偏好记忆；返回是否成功写入。 */
    boolean save(UserPreferenceMemoryVO memory, int expectedVersion);

    void deleteByUserId(String userId);
}
