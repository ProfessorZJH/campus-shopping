package cn.bugstack.ai.domain.aiprovider.model.valobj;

/** Python 数据面健康复位回执值对象。 */
public record AiResetHealthResultVO(int resetCount, long currentRevision) {
    public AiResetHealthResultVO {
        resetCount = Math.max(0, resetCount);
        currentRevision = Math.max(0L, currentRevision);
    }
}
