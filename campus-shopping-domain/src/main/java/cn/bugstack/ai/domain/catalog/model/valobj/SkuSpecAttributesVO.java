package cn.bugstack.ai.domain.catalog.model.valobj;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * SKU 级受控结构化数值与规格属性不可变值对象（ADR-025 Wave 3）。
 * 专用于导购比价矩阵与规格过滤，严格校验 8 个规范键白名单、正数边界及控制字符禁令。
 */
public record SkuSpecAttributesVO(
    Integer netVolumeMl,
    Integer netWeightG,
    Integer packCount,
    String color,
    String size,
    Double powerWatt,
    Boolean rechargeable,
    String unitLabel
) {
    public static final int MAX_KEYS = 8;
    public static final int MAX_VOLUME_OR_WEIGHT = 1_000_000;
    public static final int MAX_PACK_COUNT = 10_000;
    public static final double MAX_POWER_WATT = 100_000.0d;
    public static final int MAX_TEXT_LENGTH = 32;

    public static final Set<String> CANONICAL_KEYS = Set.of(
        "netVolumeMl",
        "netWeightG",
        "packCount",
        "color",
        "size",
        "powerWatt",
        "rechargeable",
        "unitLabel"
    );

    private static final SkuSpecAttributesVO EMPTY = new SkuSpecAttributesVO(null, null, null, null, null, null, null, null);

    public SkuSpecAttributesVO {
        if (netVolumeMl != null) {
            require(netVolumeMl >= 1 && netVolumeMl <= MAX_VOLUME_OR_WEIGHT, ResponseCode.ILLEGAL_PARAMETER);
        }
        if (netWeightG != null) {
            require(netWeightG >= 1 && netWeightG <= MAX_VOLUME_OR_WEIGHT, ResponseCode.ILLEGAL_PARAMETER);
        }
        if (packCount != null) {
            require(packCount >= 1 && packCount <= MAX_PACK_COUNT, ResponseCode.ILLEGAL_PARAMETER);
        }
        color = normalizeOptionalText(color, MAX_TEXT_LENGTH);
        size = normalizeOptionalText(size, MAX_TEXT_LENGTH);
        if (powerWatt != null) {
            require(Double.isFinite(powerWatt) && powerWatt > 0.0d && powerWatt <= MAX_POWER_WATT, ResponseCode.ILLEGAL_PARAMETER);
        }
        unitLabel = normalizeOptionalText(unitLabel, MAX_TEXT_LENGTH);
    }

    public static SkuSpecAttributesVO empty() {
        return EMPTY;
    }

    public static SkuSpecAttributesVO nonNull(SkuSpecAttributesVO value) {
        return value == null ? EMPTY : value;
    }

    /** 严格校验外部入参字典：拒绝非白名单键、小数伪装整数、负数/零、NaN/Infinity 与控制字符。 */
    public static SkuSpecAttributesVO fromMap(Map<String, ?> raw) {
        if (raw == null || raw.isEmpty()) {
            return EMPTY;
        }
        require(raw.size() <= MAX_KEYS, ResponseCode.ILLEGAL_PARAMETER);
        for (String key : raw.keySet()) {
            require(key != null && CANONICAL_KEYS.contains(key), ResponseCode.ILLEGAL_PARAMETER);
        }
        return new SkuSpecAttributesVO(
            parseOptionalPositiveInt(raw.get("netVolumeMl"), MAX_VOLUME_OR_WEIGHT),
            parseOptionalPositiveInt(raw.get("netWeightG"), MAX_VOLUME_OR_WEIGHT),
            parseOptionalPositiveInt(raw.get("packCount"), MAX_PACK_COUNT),
            parseOptionalString(raw.get("color")),
            parseOptionalString(raw.get("size")),
            parseOptionalPowerWatt(raw.get("powerWatt")),
            parseOptionalBoolean(raw.get("rechargeable")),
            parseOptionalString(raw.get("unitLabel"))
        );
    }

    /** 持久化层安全反序列化：兼容历史 NULL/空对象及忽略损坏字段。 */
    public static SkuSpecAttributesVO fromDatabaseMap(Map<String, ?> raw) {
        if (raw == null || raw.isEmpty()) {
            return EMPTY;
        }
        return new SkuSpecAttributesVO(
            safePositiveInt(raw.get("netVolumeMl"), MAX_VOLUME_OR_WEIGHT),
            safePositiveInt(raw.get("netWeightG"), MAX_VOLUME_OR_WEIGHT),
            safePositiveInt(raw.get("packCount"), MAX_PACK_COUNT),
            safeText(raw.get("color")),
            safeText(raw.get("size")),
            safePowerWatt(raw.get("powerWatt")),
            safeBoolean(raw.get("rechargeable")),
            safeText(raw.get("unitLabel"))
        );
    }

    public boolean isEmpty() {
        return (
            netVolumeMl == null &&
            netWeightG == null &&
            packCount == null &&
            color == null &&
            size == null &&
            powerWatt == null &&
            rechargeable == null &&
            unitLabel == null
        );
    }

    /** 输出不可变规范键值映射（空结构返回 {}，永不返回 null）。 */
    public Map<String, Object> toMap() {
        if (isEmpty()) {
            return Map.of();
        }
        Map<String, Object> out = new LinkedHashMap<>();
        if (netVolumeMl != null) out.put("netVolumeMl", netVolumeMl);
        if (netWeightG != null) out.put("netWeightG", netWeightG);
        if (packCount != null) out.put("packCount", packCount);
        if (color != null) out.put("color", color);
        if (size != null) out.put("size", size);
        if (powerWatt != null) {
            long integral = Math.round(powerWatt);
            if (Math.abs(powerWatt - integral) < 1e-9d && integral >= 1L && integral <= Integer.MAX_VALUE) {
                out.put("powerWatt", (int) integral);
            } else {
                out.put("powerWatt", powerWatt);
            }
        }
        if (rechargeable != null) out.put("rechargeable", rechargeable);
        if (unitLabel != null) out.put("unitLabel", unitLabel);
        return Collections.unmodifiableMap(out);
    }

    public Map<String, String> toFlatStringMap() {
        if (isEmpty()) {
            return Map.of();
        }
        Map<String, String> out = new LinkedHashMap<>();
        if (netVolumeMl != null) out.put("netVolumeMl", Integer.toString(netVolumeMl));
        if (netWeightG != null) out.put("netWeightG", Integer.toString(netWeightG));
        if (packCount != null) out.put("packCount", Integer.toString(packCount));
        if (color != null) out.put("color", color);
        if (size != null) out.put("size", size);
        if (powerWatt != null) out.put("powerWatt", formatDouble(powerWatt));
        if (rechargeable != null) out.put("rechargeable", Boolean.toString(rechargeable));
        if (unitLabel != null) out.put("unitLabel", unitLabel);
        return Collections.unmodifiableMap(out);
    }

    public String toCanonicalIndexSegment() {
        if (isEmpty()) {
            return "";
        }
        List<String> tokens = new ArrayList<>();
        if (netVolumeMl != null) tokens.add(netVolumeMl + "ml");
        if (netWeightG != null) tokens.add(netWeightG + "g");
        if (packCount != null) tokens.add(packCount + "件装");
        if (color != null) tokens.add(color);
        if (size != null) tokens.add(size);
        if (powerWatt != null) tokens.add(formatDouble(powerWatt) + "W");
        if (Boolean.TRUE.equals(rechargeable)) tokens.add("可充电");
        if (unitLabel != null) tokens.add(unitLabel);
        return String.join(" ", tokens);
    }

    private static String formatDouble(double val) {
        long integral = Math.round(val);
        if (Math.abs(val - integral) < 1e-9d) {
            return Long.toString(integral);
        }
        return BigDecimal.valueOf(val).stripTrailingZeros().toPlainString();
    }

    private static String normalizeOptionalText(String raw, int maxLen) {
        if (raw == null) return null;
        require(!ProductAttributesVO.hasControlChar(raw), ResponseCode.ILLEGAL_PARAMETER);
        String trimmed = raw.strip();
        if (trimmed.isEmpty()) return null;
        require(trimmed.length() <= maxLen, ResponseCode.ILLEGAL_PARAMETER);
        return trimmed;
    }

    private static String parseOptionalString(Object value) {
        if (value == null) return null;
        require(value instanceof String, ResponseCode.ILLEGAL_PARAMETER);
        return (String) value;
    }

    private static Integer parseOptionalPositiveInt(Object value, int maxAllowed) {
        if (value == null) return null;
        if (value instanceof Integer i) {
            require(i >= 1 && i <= maxAllowed, ResponseCode.ILLEGAL_PARAMETER);
            return i;
        }
        if (value instanceof Long l) {
            require(l >= 1L && l <= maxAllowed, ResponseCode.ILLEGAL_PARAMETER);
            return l.intValue();
        }
        if (value instanceof Short s) {
            int i = s.intValue();
            require(i >= 1 && i <= maxAllowed, ResponseCode.ILLEGAL_PARAMETER);
            return i;
        }
        if (value instanceof BigDecimal bd) {
            try {
                int exact = bd.intValueExact();
                require(exact >= 1 && exact <= maxAllowed, ResponseCode.ILLEGAL_PARAMETER);
                return exact;
            } catch (ArithmeticException nonIntegral) {
                throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
        }
        if (value instanceof String s) {
            require(!ProductAttributesVO.hasControlChar(s), ResponseCode.ILLEGAL_PARAMETER);
            String trimmed = s.strip();
            if (trimmed.isEmpty()) return null;
            try {
                int parsed = Integer.parseInt(trimmed);
                require(parsed >= 1 && parsed <= maxAllowed, ResponseCode.ILLEGAL_PARAMETER);
                return parsed;
            } catch (NumberFormatException badInt) {
                throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
        }
        throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
    }

    private static Double parseOptionalPowerWatt(Object value) {
        if (value == null) return null;
        final double parsed;
        if (value instanceof Number n && !(value instanceof Float f && !Float.isFinite(f)) && !(value instanceof Double d && !Double.isFinite(d))) {
            parsed = n.doubleValue();
        } else if (value instanceof String s) {
            require(!ProductAttributesVO.hasControlChar(s), ResponseCode.ILLEGAL_PARAMETER);
            String trimmed = s.strip();
            if (trimmed.isEmpty()) return null;
            try {
                parsed = Double.parseDouble(trimmed);
            } catch (NumberFormatException badNum) {
                throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
            }
        } else {
            throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
        }
        require(Double.isFinite(parsed) && parsed > 0.0d && parsed <= MAX_POWER_WATT, ResponseCode.ILLEGAL_PARAMETER);
        return parsed;
    }

    private static Boolean parseOptionalBoolean(Object value) {
        if (value == null) return null;
        if (value instanceof Boolean b) return b;
        if (value instanceof String s) {
            String trimmed = s.strip();
            if (trimmed.isEmpty()) return null;
            if ("true".equalsIgnoreCase(trimmed)) return Boolean.TRUE;
            if ("false".equalsIgnoreCase(trimmed)) return Boolean.FALSE;
        }
        throw new cn.bugstack.ai.types.exception.AppException(ResponseCode.ILLEGAL_PARAMETER);
    }

    private static Integer safePositiveInt(Object value, int maxAllowed) {
        try {
            return parseOptionalPositiveInt(value, maxAllowed);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Double safePowerWatt(Object value) {
        try {
            return parseOptionalPowerWatt(value);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static Boolean safeBoolean(Object value) {
        try {
            return parseOptionalBoolean(value);
        } catch (RuntimeException ignored) {
            return null;
        }
    }

    private static String safeText(Object value) {
        if (!(value instanceof String s) || ProductAttributesVO.hasControlChar(s)) return null;
        String trimmed = s.strip();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() <= MAX_TEXT_LENGTH ? trimmed : trimmed.substring(0, MAX_TEXT_LENGTH);
    }
}
