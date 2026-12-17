package cn.bugstack.ai.domain.catalog.model.valobj;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 商品级受控结构化属性不可变值对象（ADR-025 Wave 3）。
 * 严格约束规范键白名单、枚举集合、商家短标签数量/长度上限及控制字符禁令。
 */
public record ProductAttributesVO(
    String flavor,
    String sugarLevel,
    String caffeine,
    List<String> dietaryTags,
    List<String> scenarios,
    List<String> traits,
    List<String> tags,
    String brand
) {
    public static final int MAX_KEYS = 16;
    public static final int MAX_TAGS = 8;
    public static final int MAX_TAG_LENGTH = 16;
    public static final int MAX_BRAND_LENGTH = 32;
    public static final int MAX_SERIALIZED_BYTES = 4096;

    public static final Set<String> CANONICAL_KEYS = Set.of("flavor", "sugarLevel", "caffeine", "dietaryTags", "scenarios", "traits", "tags", "brand");

    public static final Set<String> FLAVOR_VALUES = Set.of("original", "sweet", "savory", "spicy", "sour", "bitter", "mint");
    public static final Set<String> SUGAR_LEVEL_VALUES = Set.of("sugar_free", "low_sugar", "regular");
    public static final Set<String> CAFFEINE_VALUES = Set.of("none", "low", "high");
    public static final Set<String> DIETARY_TAG_VALUES = Set.of("vegan", "dairy_free", "nut_free", "gluten_free", "low_fat", "halal", "non_fried");
    public static final Set<String> SCENARIO_VALUES = Set.of("morning", "lunch", "study", "late_night", "dorm", "exam", "sport", "gift");
    public static final Set<String> TRAIT_VALUES = Set.of("filling", "refreshing", "portable", "value", "instant", "wireless", "quiet");

    private static final Map<String, String> CN_VALUE_LABELS = Map.ofEntries(
        Map.entry("original", "原味"),
        Map.entry("sweet", "甜口"),
        Map.entry("savory", "咸香"),
        Map.entry("spicy", "香辣"),
        Map.entry("sour", "酸爽"),
        Map.entry("bitter", "醇苦"),
        Map.entry("mint", "薄荷"),
        Map.entry("sugar_free", "无糖"),
        Map.entry("low_sugar", "低糖"),
        Map.entry("regular", "正常糖"),
        Map.entry("caffeine:none", "无咖啡因"),
        Map.entry("caffeine:low", "低咖啡因"),
        Map.entry("caffeine:high", "高咖啡因提神"),
        Map.entry("vegan", "纯素"),
        Map.entry("dairy_free", "不含乳制品"),
        Map.entry("nut_free", "无坚果"),
        Map.entry("gluten_free", "无麸质"),
        Map.entry("low_fat", "低脂"),
        Map.entry("halal", "清真"),
        Map.entry("non_fried", "非油炸"),
        Map.entry("morning", "早八早餐"),
        Map.entry("lunch", "午间简餐"),
        Map.entry("study", "自习学习"),
        Map.entry("late_night", "深夜夜宵"),
        Map.entry("dorm", "宿舍常备"),
        Map.entry("exam", "考试复习"),
        Map.entry("sport", "运动补给"),
        Map.entry("gift", "伴手礼"),
        Map.entry("filling", "顶饱抗饿"),
        Map.entry("refreshing", "清爽解腻"),
        Map.entry("portable", "便携即享"),
        Map.entry("value", "高性价比"),
        Map.entry("instant", "即食速享"),
        Map.entry("wireless", "无线便携"),
        Map.entry("quiet", "静音低噪")
    );

    private static final ProductAttributesVO EMPTY = new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of(), List.of(), null);

    public ProductAttributesVO {
        flavor = normalizeOptionalEnum(flavor, FLAVOR_VALUES);
        sugarLevel = normalizeOptionalEnum(sugarLevel, SUGAR_LEVEL_VALUES);
        caffeine = normalizeOptionalEnum(caffeine, CAFFEINE_VALUES);
        dietaryTags = normalizeEnumList(dietaryTags, DIETARY_TAG_VALUES);
        scenarios = normalizeEnumList(scenarios, SCENARIO_VALUES);
        traits = normalizeEnumList(traits, TRAIT_VALUES);
        tags = normalizeTags(tags);
        brand = normalizeOptionalText(brand, MAX_BRAND_LENGTH);
        require(
            estimatedSerializedBytes(flavor, sugarLevel, caffeine, dietaryTags, scenarios, traits, tags, brand) <= MAX_SERIALIZED_BYTES,
            ResponseCode.ILLEGAL_PARAMETER
        );
    }

    public static ProductAttributesVO empty() {
        return EMPTY;
    }

    public static ProductAttributesVO nonNull(ProductAttributesVO value) {
        return value == null ? EMPTY : value;
    }

    /** 严格校验外部入参字典：拒绝任何非白名单键、非法类型或越界枚举。 */
    public static ProductAttributesVO fromMap(Map<String, ?> raw) {
        if (raw == null || raw.isEmpty()) {
            return EMPTY;
        }
        require(raw.size() <= MAX_KEYS, ResponseCode.ILLEGAL_PARAMETER);
        for (String key : raw.keySet()) {
            require(key != null && CANONICAL_KEYS.contains(key), ResponseCode.ILLEGAL_PARAMETER);
        }
        return new ProductAttributesVO(
            asOptionalString(raw.get("flavor")),
            asOptionalString(raw.get("sugarLevel")),
            asOptionalString(raw.get("caffeine")),
            asStringList(raw.get("dietaryTags")),
            asStringList(raw.get("scenarios")),
            asStringList(raw.get("traits")),
            asStringList(raw.get("tags")),
            asOptionalString(raw.get("brand"))
        );
    }

    /** 持久化层安全反序列化：兼容历史空列及忽略未来扩展未知键，但仍严格过滤非法枚举与控制字符。 */
    public static ProductAttributesVO fromDatabaseMap(Map<String, ?> raw) {
        if (raw == null || raw.isEmpty()) {
            return EMPTY;
        }
        String flavor = safeOptionalEnum(raw.get("flavor"), FLAVOR_VALUES);
        String sugarLevel = safeOptionalEnum(raw.get("sugarLevel"), SUGAR_LEVEL_VALUES);
        String caffeine = safeOptionalEnum(raw.get("caffeine"), CAFFEINE_VALUES);
        List<String> dietaryTags = safeEnumList(raw.get("dietaryTags"), DIETARY_TAG_VALUES);
        List<String> scenarios = safeEnumList(raw.get("scenarios"), SCENARIO_VALUES);
        List<String> traits = safeEnumList(raw.get("traits"), TRAIT_VALUES);
        List<String> tags = safeTagList(raw.get("tags"));
        String brand = safeOptionalText(raw.get("brand"), MAX_BRAND_LENGTH);
        return new ProductAttributesVO(flavor, sugarLevel, caffeine, dietaryTags, scenarios, traits, tags, brand);
    }

    public boolean isEmpty() {
        return (
            flavor == null &&
            sugarLevel == null &&
            caffeine == null &&
            dietaryTags.isEmpty() &&
            scenarios.isEmpty() &&
            traits.isEmpty() &&
            tags.isEmpty() &&
            brand == null
        );
    }

    /** 仅输出有值的规范字段，确保持久化 JSON 不含 null 占位（使 MySQL JSON_EXTRACT 缺失键稳定返回 SQL NULL）。 */
    public Map<String, Object> toCanonicalMap() {
        if (isEmpty()) {
            return Map.of();
        }
        Map<String, Object> out = new LinkedHashMap<>();
        if (flavor != null) out.put("flavor", flavor);
        if (sugarLevel != null) out.put("sugarLevel", sugarLevel);
        if (caffeine != null) out.put("caffeine", caffeine);
        if (!dietaryTags.isEmpty()) out.put("dietaryTags", dietaryTags);
        if (!scenarios.isEmpty()) out.put("scenarios", scenarios);
        if (!traits.isEmpty()) out.put("traits", traits);
        if (!tags.isEmpty()) out.put("tags", tags);
        if (brand != null) out.put("brand", brand);
        return Collections.unmodifiableMap(out);
    }

    /** 扁平化为字符串字典（多值以英文逗号拼接），供向量 filter_meta_json 与 AI Offer 共享消费。 */
    public Map<String, String> toFlatStringMap() {
        if (isEmpty()) {
            return Map.of();
        }
        Map<String, String> out = new LinkedHashMap<>();
        if (flavor != null) out.put("flavor", flavor);
        if (sugarLevel != null) out.put("sugarLevel", sugarLevel);
        if (caffeine != null) out.put("caffeine", caffeine);
        if (!dietaryTags.isEmpty()) out.put("dietaryTags", String.join(",", dietaryTags));
        if (!scenarios.isEmpty()) out.put("scenarios", String.join(",", scenarios));
        if (!traits.isEmpty()) out.put("traits", String.join(",", traits));
        if (!tags.isEmpty()) out.put("tags", String.join(",", tags));
        if (brand != null) out.put("brand", brand);
        return Collections.unmodifiableMap(out);
    }

    /** 合并商品级属性与 SKU 规格属性为 <= 32 键的不可变字符串映射，供 AiOfferVO.attributes 透传。 */
    public static Map<String, String> flattenForOffer(ProductAttributesVO productAttributes, SkuSpecAttributesVO skuAttributes) {
        ProductAttributesVO prod = nonNull(productAttributes);
        SkuSpecAttributesVO sku = SkuSpecAttributesVO.nonNull(skuAttributes);
        if (prod.isEmpty() && sku.isEmpty()) {
            return Map.of();
        }
        Map<String, String> merged = new LinkedHashMap<>();
        merged.putAll(prod.toFlatStringMap());
        for (Map.Entry<String, String> entry : sku.toFlatStringMap().entrySet()) {
            if (merged.size() >= 32) {
                break;
            }
            merged.put(entry.getKey(), entry.getValue());
        }
        return Collections.unmodifiableMap(merged);
    }

    /** 生成用于 ai_product_vector.index_text 的规范属性语义词串（同时保留规范码与中文标签以增强检索召回）。 */
    public String toCanonicalIndexSegment() {
        if (isEmpty()) {
            return "";
        }
        List<String> tokens = new ArrayList<>();
        if (brand != null) {
            tokens.add(brand);
        }
        appendCodeAndLabel(tokens, flavor, flavor);
        appendCodeAndLabel(tokens, sugarLevel, sugarLevel);
        if (caffeine != null) {
            appendCodeAndLabel(tokens, caffeine, "caffeine:" + caffeine);
        }
        for (String item : dietaryTags) appendCodeAndLabel(tokens, item, item);
        for (String item : scenarios) appendCodeAndLabel(tokens, item, item);
        for (String item : traits) appendCodeAndLabel(tokens, item, item);
        tokens.addAll(tags);
        return String.join(" ", tokens);
    }

    public static String chineseLabelOf(String code) {
        if (code == null || code.isBlank()) {
            return "";
        }
        return CN_VALUE_LABELS.getOrDefault(code.strip().toLowerCase(Locale.ROOT), code.strip());
    }

    private static void appendCodeAndLabel(List<String> tokens, String code, String labelKey) {
        if (code == null) return;
        tokens.add(code);
        String cn = CN_VALUE_LABELS.get(labelKey);
        if (cn != null && !cn.isEmpty()) {
            tokens.add(cn);
        }
    }

    private static String normalizeOptionalEnum(String raw, Set<String> allowed) {
        if (raw == null) return null;
        require(!hasControlChar(raw), ResponseCode.ILLEGAL_PARAMETER);
        String trimmed = raw.strip();
        if (trimmed.isEmpty()) return null;
        String lower = trimmed.toLowerCase(Locale.ROOT);
        require(allowed.contains(lower), ResponseCode.ILLEGAL_PARAMETER);
        return lower;
    }

    private static List<String> normalizeEnumList(List<String> raw, Set<String> allowed) {
        if (raw == null || raw.isEmpty()) return List.of();
        LinkedHashSet<String> deduplicated = new LinkedHashSet<>();
        for (String item : raw) {
            require(item != null && !hasControlChar(item), ResponseCode.ILLEGAL_PARAMETER);
            String trimmed = item.strip();
            if (trimmed.isEmpty()) continue;
            String lower = trimmed.toLowerCase(Locale.ROOT);
            require(allowed.contains(lower), ResponseCode.ILLEGAL_PARAMETER);
            deduplicated.add(lower);
        }
        return deduplicated.isEmpty() ? List.of() : List.copyOf(deduplicated);
    }

    private static List<String> normalizeTags(List<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        LinkedHashSet<String> deduplicated = new LinkedHashSet<>();
        for (String item : raw) {
            require(item != null && !hasControlChar(item), ResponseCode.ILLEGAL_PARAMETER);
            String trimmed = item.strip();
            if (trimmed.isEmpty()) continue;
            require(trimmed.length() <= MAX_TAG_LENGTH, ResponseCode.ILLEGAL_PARAMETER);
            deduplicated.add(trimmed);
            require(deduplicated.size() <= MAX_TAGS, ResponseCode.ILLEGAL_PARAMETER);
        }
        return deduplicated.isEmpty() ? List.of() : List.copyOf(deduplicated);
    }

    private static String normalizeOptionalText(String raw, int maxLen) {
        if (raw == null) return null;
        require(!hasControlChar(raw), ResponseCode.ILLEGAL_PARAMETER);
        String trimmed = raw.strip();
        if (trimmed.isEmpty()) return null;
        require(trimmed.length() <= maxLen, ResponseCode.ILLEGAL_PARAMETER);
        return trimmed;
    }

    private static String asOptionalString(Object value) {
        if (value == null) return null;
        require(value instanceof String, ResponseCode.ILLEGAL_PARAMETER);
        return (String) value;
    }

    private static List<String> asStringList(Object value) {
        if (value == null) return List.of();
        require(value instanceof Collection<?>, ResponseCode.ILLEGAL_PARAMETER);
        Collection<?> col = (Collection<?>) value;
        List<String> out = new ArrayList<>(col.size());
        for (Object item : col) {
            require(item instanceof String, ResponseCode.ILLEGAL_PARAMETER);
            out.add((String) item);
        }
        return out;
    }

    private static String safeOptionalEnum(Object raw, Set<String> allowed) {
        if (!(raw instanceof String s) || hasControlChar(s)) return null;
        String lower = s.strip().toLowerCase(Locale.ROOT);
        return allowed.contains(lower) ? lower : null;
    }

    private static List<String> safeEnumList(Object raw, Set<String> allowed) {
        if (!(raw instanceof Collection<?> col) || col.isEmpty()) return List.of();
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (Object item : col) {
            if (item instanceof String s && !hasControlChar(s)) {
                String lower = s.strip().toLowerCase(Locale.ROOT);
                if (allowed.contains(lower)) {
                    out.add(lower);
                }
            }
        }
        return out.isEmpty() ? List.of() : List.copyOf(out);
    }

    private static List<String> safeTagList(Object raw) {
        if (!(raw instanceof Collection<?> col) || col.isEmpty()) return List.of();
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (Object item : col) {
            if (item instanceof String s && !hasControlChar(s)) {
                String trimmed = s.strip();
                if (!trimmed.isEmpty() && trimmed.length() <= MAX_TAG_LENGTH) {
                    out.add(trimmed);
                    if (out.size() >= MAX_TAGS) break;
                }
            }
        }
        return out.isEmpty() ? List.of() : List.copyOf(out);
    }

    private static String safeOptionalText(Object raw, int maxLen) {
        if (!(raw instanceof String s) || hasControlChar(s)) return null;
        String trimmed = s.strip();
        if (trimmed.isEmpty()) return null;
        return trimmed.length() <= maxLen ? trimmed : trimmed.substring(0, maxLen);
    }

    private static int estimatedSerializedBytes(
        String flavor,
        String sugarLevel,
        String caffeine,
        List<String> dietaryTags,
        List<String> scenarios,
        List<String> traits,
        List<String> tags,
        String brand
    ) {
        int bytes = 2;
        bytes += fieldBytes("flavor", flavor);
        bytes += fieldBytes("sugarLevel", sugarLevel);
        bytes += fieldBytes("caffeine", caffeine);
        bytes += listBytes("dietaryTags", dietaryTags);
        bytes += listBytes("scenarios", scenarios);
        bytes += listBytes("traits", traits);
        bytes += listBytes("tags", tags);
        bytes += fieldBytes("brand", brand);
        return bytes;
    }

    private static int fieldBytes(String key, String val) {
        if (val == null) return 0;
        return key.length() + val.getBytes(StandardCharsets.UTF_8).length + 6;
    }

    private static int listBytes(String key, List<String> list) {
        if (list == null || list.isEmpty()) return 0;
        int total = key.length() + 6;
        for (String item : list) {
            total += item.getBytes(StandardCharsets.UTF_8).length + 3;
        }
        return total;
    }

    static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) {
                return true;
            }
        }
        return false;
    }
}
