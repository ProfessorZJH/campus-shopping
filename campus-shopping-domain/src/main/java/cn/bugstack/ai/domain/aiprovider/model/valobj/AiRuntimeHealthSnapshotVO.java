package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;
import java.util.Set;

/** Python 数据面返回的实时健康快照（服务暂不可达时 reachable=false 供控制面降级展示）。 */
public record AiRuntimeHealthSnapshotVO(boolean reachable, long currentRevision, Set<String> envFallbackCapabilities, List<AiKeyRuntimeHealthVO> keys) {
    public AiRuntimeHealthSnapshotVO {
        currentRevision = Math.max(0L, currentRevision);
        envFallbackCapabilities = envFallbackCapabilities == null ? Set.of() : Set.copyOf(envFallbackCapabilities);
        keys = keys == null ? List.of() : List.copyOf(keys);
    }

    public static AiRuntimeHealthSnapshotVO unreachable() {
        return new AiRuntimeHealthSnapshotVO(false, 0L, Set.of(), List.of());
    }
}
