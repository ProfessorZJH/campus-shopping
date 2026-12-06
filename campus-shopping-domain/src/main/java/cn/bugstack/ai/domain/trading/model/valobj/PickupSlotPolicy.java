package cn.bugstack.ai.domain.trading.model.valobj;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 校园自提时段策略：统一规范化、校验时间窗口合法性并提供打印/展示标签元数据。
 * 保持与现有 IMMEDIATE、纯时间窗（如 12:00-12:30）及标准校园时段完全兼容。
 */
public final class PickupSlotPolicy {

    public static final String IMMEDIATE = "IMMEDIATE";
    private static final int MAX_LENGTH = 64;
    private static final DateTimeFormatter HH_MM = DateTimeFormatter.ofPattern("HH:mm");
    private static final Pattern WHITESPACE = Pattern.compile("[ \\t\\u3000]+");
    private static final Pattern WINDOW_PATTERN = Pattern.compile(
        "^([01]\\d|2[0-3]):([0-5]\\d)\\s*[-~～]\\s*([01]\\d|2[0-3]):([0-5]\\d)(?:\\s+([\\p{IsHan}A-Za-z0-9·_-]{1,24}))?$"
    );

    public record SlotMetadata(
        String canonicalValue,
        String displayLabel,
        String shortLabel,
        boolean immediate,
        LocalTime startTime,
        LocalTime endTime
    ) {}

    private static final SlotMetadata IMMEDIATE_META = new SlotMetadata(IMMEDIATE, "立即备餐（约8分钟）", "立即取餐", true, null, null);

    private static final List<SlotMetadata> CANONICAL_PRESETS = List.of(
        IMMEDIATE_META,
        new SlotMetadata("10:00-10:20 大课间", "10:00-10:20 大课间", "10:00 课间", false, LocalTime.of(10, 0), LocalTime.of(10, 20)),
        new SlotMetadata("12:00-12:30 午休自提", "12:00-12:30 午休自提", "12:00 午休", false, LocalTime.of(12, 0), LocalTime.of(12, 30)),
        new SlotMetadata("18:00-18:30 晚课前", "18:00-18:30 晚课前", "18:00 晚课", false, LocalTime.of(18, 0), LocalTime.of(18, 30)),
        new SlotMetadata("21:30-22:15 夜宵时段", "21:30-22:15 夜宵时段", "21:30 夜宵", false, LocalTime.of(21, 30), LocalTime.of(22, 15))
    );

    private static final Map<String, SlotMetadata> PRESET_BY_VALUE = Map.of(
        IMMEDIATE_META.canonicalValue(),
        IMMEDIATE_META,
        "10:00-10:20 大课间",
        CANONICAL_PRESETS.get(1),
        "12:00-12:30 午休自提",
        CANONICAL_PRESETS.get(2),
        "18:00-18:30 晚课前",
        CANONICAL_PRESETS.get(3),
        "21:30-22:15 夜宵时段",
        CANONICAL_PRESETS.get(4)
    );

    private PickupSlotPolicy() {}

    /**
     * 规范化并校验自提时段：
     * 1. 空值或 IMMEDIATE（不区分大小写）统一归一化为 IMMEDIATE；
     * 2. 拒绝超长、控制字符、非法时间（如 25:00）及起止倒挂（start >= end）；
     * 3. 兼容纯时间窗（12:00-12:30）与带说明标签的校园时段（12:00-12:30 午休自提）。
     */
    public static String normalize(String raw) {
        if (raw == null) return IMMEDIATE;
        require(raw.length() <= MAX_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        for (int i = 0; i < raw.length(); i++) {
            require(!Character.isISOControl(raw.charAt(i)), ResponseCode.ILLEGAL_PARAMETER);
        }
        String collapsed = WHITESPACE.matcher(raw.strip()).replaceAll(" ");
        if (collapsed.isEmpty() || IMMEDIATE.equalsIgnoreCase(collapsed) || "立即取餐".equals(collapsed) || "立即备餐".equals(collapsed)) {
            return IMMEDIATE;
        }
        Matcher matcher = WINDOW_PATTERN.matcher(collapsed);
        require(matcher.matches(), ResponseCode.ILLEGAL_PARAMETER);
        LocalTime start = LocalTime.of(Integer.parseInt(matcher.group(1)), Integer.parseInt(matcher.group(2)));
        LocalTime end = LocalTime.of(Integer.parseInt(matcher.group(3)), Integer.parseInt(matcher.group(4)));
        require(start.isBefore(end), ResponseCode.ILLEGAL_PARAMETER);
        String label = matcher.group(5);
        String window = HH_MM.format(start) + "-" + HH_MM.format(end);
        String canonical = label == null ? window : window + " " + label;
        require(canonical.length() <= MAX_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
        return canonical;
    }

    /** 返回自提时段的规范值、打印标签与起止时间元数据。 */
    public static SlotMetadata describe(String slot) {
        String canonical = normalize(slot);
        SlotMetadata preset = PRESET_BY_VALUE.get(canonical);
        if (preset != null) return preset;
        Matcher matcher = WINDOW_PATTERN.matcher(canonical);
        require(matcher.matches(), ResponseCode.ILLEGAL_PARAMETER);
        LocalTime start = LocalTime.of(Integer.parseInt(matcher.group(1)), Integer.parseInt(matcher.group(2)));
        LocalTime end = LocalTime.of(Integer.parseInt(matcher.group(3)), Integer.parseInt(matcher.group(4)));
        String label = matcher.group(5);
        String shortLabel = label == null ? HH_MM.format(start) + " 自提" : HH_MM.format(start) + " " + label;
        return new SlotMetadata(canonical, canonical, shortLabel, false, start, end);
    }

    /** 返回可直接用于订单页与后厨小票打印的展示文案。 */
    public static String displayLabel(String slot) {
        return describe(slot).displayLabel();
    }

    /** 返回校园推荐预设自提时段列表。 */
    public static List<SlotMetadata> canonicalPresets() {
        return CANONICAL_PRESETS;
    }

    /** 判断规范化后的时段是否为标准校园预设时段。 */
    public static boolean isCanonicalPreset(String slot) {
        return PRESET_BY_VALUE.containsKey(normalize(slot));
    }
}
