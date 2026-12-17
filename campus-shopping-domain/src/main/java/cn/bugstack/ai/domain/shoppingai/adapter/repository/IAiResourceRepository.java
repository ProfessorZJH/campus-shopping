package cn.bugstack.ai.domain.shoppingai.adapter.repository;

/** 昂贵调用的准入许可与后台向量补偿协调，不参与业务事务裁决。 */
public interface IAiResourceRepository {
    Permit acquire();
    boolean coordinateProductSync(Runnable task);

    default boolean coordinateVectorSync(Runnable task) {
        return coordinateProductSync(task);
    }

    interface Permit extends AutoCloseable {
        @Override
        void close();
    }
}
