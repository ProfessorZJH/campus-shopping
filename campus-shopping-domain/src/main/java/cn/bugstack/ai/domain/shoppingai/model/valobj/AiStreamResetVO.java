package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;

/**
 * AI SSE v2 独立安全回滚事件值对象：
 * 当流式草稿命中安全规则、下游回退或 Java 终态复核与已发增量不一致时，
 * 通过独立 reset 事件原子替换展示文本与结构化 blocks[]，并按需清理未核验的提案预览。
 */
public record AiStreamResetVO(String reason, boolean clearPreview, String replacementText, int revision, List<MessageBlockVO> replacementBlocks) {
    public AiStreamResetVO {
        reason = reason == null || reason.isBlank() ? "STREAM_RECONCILED" : reason.trim();
        replacementText = replacementText == null ? "" : replacementText;
        revision = Math.max(1, revision);
        replacementBlocks = replacementBlocks == null ? List.of() : List.copyOf(replacementBlocks);
    }

    public AiStreamResetVO(String reason, boolean clearPreview, String replacementText) {
        this(reason, clearPreview, replacementText, 1, List.of());
    }

    public AiStreamResetVO(String reason, boolean clearPreview, String replacementText, int revision) {
        this(reason, clearPreview, replacementText, revision, List.of());
    }
}
