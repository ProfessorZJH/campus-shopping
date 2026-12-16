package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 流式导购阶段事实遥测事件（SSE event: stage）：
 * 仅透传白名单阶段名、脱敏简短事实提示及候选商品/营业门店计数，绝不含原始提示词、SQL、URL 或内部文档标题。
 */
public record AiStreamStageVO(String stage, String detail, Integer candidateCount, Integer merchantCount) {
    public static final int MAX_DETAIL_CHARS = 80;
    public static final int MAX_CANDIDATE_COUNT = 10_000;
    public static final int MAX_MERCHANT_COUNT = 1_000;

    public static final Set<String> ALLOWED_STAGES = Set.of("recall", "intent", "retrieval", "ranking", "solving", "generating", "streaming", "verifying");

    private static final Pattern DISALLOWED_DETAIL = Pattern.compile(
        "(?is)(?:" +
            "<\\s*/?\\s*(?:script|iframe|object|embed|style|svg|img|a)\\b" +
            "|javascript:" +
            "|on\\w+\\s*=" +
            "|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb|amqps?|wss?|ftp)://\\S+" +
            "|jdbc:[a-z0-9_:\\-/]+" +
            "|\\b(?:127\\.0\\.0\\.1|localhost):\\d+" +
            "|\\b(?:select\\s+.+\\s+from|insert\\s+into|update\\s+\\S+\\s+set|delete\\s+from)\\b" +
            "|bearer\\s+[a-z0-9._\\-+/=]{4,}" +
            "|(?:^|[^a-z0-9])sk-[a-z0-9_\\-]{6,}" +
            "|\\bx-service-key\\b" +
            "|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|authorization)\\s*[:=]" +
            ")"
    );

    public AiStreamStageVO {
        stage = sanitizeStage(stage);
        detail = sanitizeDetail(detail);
        candidateCount = sanitizeCount(candidateCount, MAX_CANDIDATE_COUNT);
        merchantCount = sanitizeCount(merchantCount, MAX_MERCHANT_COUNT);
    }

    public static AiStreamStageVO of(String stage) {
        return of(stage, null, null, null);
    }

    public static AiStreamStageVO of(String stage, String detail, Integer candidateCount, Integer merchantCount) {
        String safeStage = sanitizeStage(stage);
        if (safeStage == null) return null;
        return new AiStreamStageVO(safeStage, detail, candidateCount, merchantCount);
    }

    public static String sanitizeStage(String raw) {
        if (raw == null || raw.isBlank()) return null;
        String normalized = raw.strip().toLowerCase(Locale.ROOT);
        return ALLOWED_STAGES.contains(normalized) ? normalized : null;
    }

    public static String sanitizeDetail(String raw) {
        if (raw == null || raw.isBlank()) return null;
        for (int i = 0; i < raw.length(); i++) {
            if (Character.isISOControl(raw.charAt(i))) return null;
        }
        String trimmed = raw.strip().replaceAll("\\s+", " ");
        if (trimmed.isEmpty() || DISALLOWED_DETAIL.matcher(trimmed).find()) {
            return null;
        }
        return trimmed.length() > MAX_DETAIL_CHARS ? trimmed.substring(0, MAX_DETAIL_CHARS) : trimmed;
    }

    private static Integer sanitizeCount(Integer raw, int max) {
        if (raw == null || raw < 0) return null;
        return Math.min(raw, max);
    }
}
