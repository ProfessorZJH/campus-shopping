package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 导购画布双向交互态值对象：
 * 仅携带经白名单与有界清洗后的客户端画布勾选 SKU、数量、当前页签及受控画布变量上下文，
 * 不得替代服务端 MySQL 实时价格、库存或权限复验。
 */
public record AiUiStateVO(List<String> selectedSkuIds, Map<String, Integer> itemQuantities, String activeCanvasTab, Map<String, String> canvasVariables) {
    public static final int MAX_ITEMS = 20;
    public static final int MAX_SKU_ID_LENGTH = 64;
    public static final int MIN_QUANTITY = 1;
    public static final int MAX_QUANTITY = 99;
    public static final int MAX_CANVAS_VARIABLES = 12;
    public static final int MAX_CANVAS_VARIABLE_VALUE_LENGTH = 24;
    public static final Set<String> ALLOWED_CANVAS_TABS = Set.of("proposal", "compare", "bag", "detail");
    private static final Pattern CANVAS_VARIABLE_KEY_RE = Pattern.compile("^[A-Za-z][A-Za-z0-9_]{0,23}$");

    public AiUiStateVO {
        selectedSkuIds = sanitizeSkuIds(selectedSkuIds);
        itemQuantities = sanitizeItemQuantities(itemQuantities);
        activeCanvasTab = sanitizeCanvasTab(activeCanvasTab);
        canvasVariables = sanitizeCanvasVariables(canvasVariables);
    }

    /** 兼容旧三参构造（不携带额外画布变量）。 */
    public AiUiStateVO(List<String> selectedSkuIds, Map<String, Integer> itemQuantities, String activeCanvasTab) {
        this(selectedSkuIds, itemQuantities, activeCanvasTab, Map.of());
    }

    /** 清洗并构造双向画布状态；三项均为空时返回 null，避免向远端 AI 透传无效空对象。 */
    public static AiUiStateVO of(List<String> selectedSkuIds, Map<String, Integer> itemQuantities, String activeCanvasTab) {
        return of(selectedSkuIds, itemQuantities, activeCanvasTab, Map.of());
    }

    /** 清洗并构造双向画布状态（含受控画布变量）；四项均为空时返回 null，避免向远端 AI 透传无效空对象。 */
    public static AiUiStateVO of(
        List<String> selectedSkuIds,
        Map<String, Integer> itemQuantities,
        String activeCanvasTab,
        Map<String, String> canvasVariables
    ) {
        AiUiStateVO sanitized = new AiUiStateVO(selectedSkuIds, itemQuantities, activeCanvasTab, canvasVariables);
        return sanitized.isEmpty() ? null : sanitized;
    }

    public boolean isEmpty() {
        return selectedSkuIds.isEmpty() && itemQuantities.isEmpty() && activeCanvasTab == null && canvasVariables.isEmpty();
    }

    private static List<String> sanitizeSkuIds(List<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        Set<String> deduped = new LinkedHashSet<>();
        for (String item : raw) {
            if (deduped.size() >= MAX_ITEMS) break;
            String clean = cleanSkuId(item);
            if (clean != null) {
                deduped.add(clean);
            }
        }
        return deduped.isEmpty() ? List.of() : List.copyOf(new ArrayList<>(deduped));
    }

    private static Map<String, Integer> sanitizeItemQuantities(Map<String, Integer> raw) {
        if (raw == null || raw.isEmpty()) return Map.of();
        Map<String, Integer> sanitized = new LinkedHashMap<>();
        for (Map.Entry<String, Integer> entry : raw.entrySet()) {
            if (sanitized.size() >= MAX_ITEMS) break;
            if (entry == null) continue;
            String cleanKey = cleanSkuId(entry.getKey());
            Integer value = entry.getValue();
            if (cleanKey == null || value == null || value < MIN_QUANTITY) continue;
            int bounded = Math.min(MAX_QUANTITY, value);
            sanitized.put(cleanKey, bounded);
        }
        return sanitized.isEmpty() ? Map.of() : Collections.unmodifiableMap(sanitized);
    }

    private static String sanitizeCanvasTab(String raw) {
        if (raw == null || raw.isBlank()) return null;
        String normalized = raw.strip().toLowerCase(Locale.ROOT);
        return ALLOWED_CANVAS_TABS.contains(normalized) ? normalized : null;
    }

    private static Map<String, String> sanitizeCanvasVariables(Map<String, String> raw) {
        if (raw == null || raw.isEmpty()) return Map.of();
        Map<String, String> sanitized = new LinkedHashMap<>();
        for (Map.Entry<String, String> entry : raw.entrySet()) {
            if (sanitized.size() >= MAX_CANVAS_VARIABLES) break;
            if (entry == null) continue;
            String key = entry.getKey();
            if (key == null || !CANVAS_VARIABLE_KEY_RE.matcher(key).matches()) continue;
            String cleanValue = cleanCanvasVariableValue(entry.getValue());
            if (cleanValue != null) {
                sanitized.put(key, cleanValue);
            }
        }
        return sanitized.isEmpty() ? Map.of() : Collections.unmodifiableMap(sanitized);
    }

    private static String cleanCanvasVariableValue(String raw) {
        if (raw == null) return null;
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), MAX_CANVAS_VARIABLE_VALUE_LENGTH));
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (Character.isISOControl(ch) || ch == '\n' || ch == '\r' || ch == '\u0085' || ch == '\u2028' || ch == '\u2029') {
                continue;
            }
            if (sb.isEmpty() && Character.isWhitespace(ch)) {
                continue;
            }
            if (sb.length() >= MAX_CANVAS_VARIABLE_VALUE_LENGTH) {
                break;
            }
            if (Character.isHighSurrogate(ch) && sb.length() == MAX_CANVAS_VARIABLE_VALUE_LENGTH - 1) {
                break;
            }
            sb.append(ch);
        }
        String trimmed = sb.toString().strip();
        return trimmed.isEmpty() ? null : trimmed;
    }

    private static String cleanSkuId(String raw) {
        if (raw == null) return null;
        for (int i = 0; i < raw.length(); i++) {
            if (Character.isISOControl(raw.charAt(i))) return null;
        }
        String trimmed = raw.strip();
        if (trimmed.isEmpty() || trimmed.length() > MAX_SKU_ID_LENGTH) return null;
        return trimmed;
    }
}
