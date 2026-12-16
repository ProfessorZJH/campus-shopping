package cn.bugstack.ai.domain.aiprovider.model.valobj;

import java.util.List;

/** Python 数据面接收快照后的确认回执值对象。 */
public record AiSyncAckVO(boolean applied, long currentRevision, int providerCount, List<String> activeCapabilities) {
    public AiSyncAckVO {
        activeCapabilities = activeCapabilities == null ? List.of() : List.copyOf(activeCapabilities);
    }
}
