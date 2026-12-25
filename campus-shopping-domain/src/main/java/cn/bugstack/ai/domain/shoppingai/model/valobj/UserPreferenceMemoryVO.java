package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 跨会话受控结构化买家偏好记忆（防提示注入白名单槽位）：
 * 严禁存储任何自由文本指令、改价/折扣/管理员角色声明；所有字段经白名单枚举或受控词元严格校验。
 */
public record UserPreferenceMemoryVO(
    String userId,
    List<String> dietaryExclusions,
    List<String> tastePreferences,
    String defaultPickupZone,
    Long typicalBudgetMinCent,
    Long typicalBudgetMaxCent,
    List<String> dislikedTerms,
    int version,
    Instant updatedAt
) {
    public static final Set<String> ALLOWED_DIETARY_EXCLUSIONS = Set.of("spicy", "dairy", "nuts", "gluten", "pork", "seafood", "coriander", "onion", "garlic");

    public static final Set<String> ALLOWED_TASTE_PREFERENCES = Set.of(
        "sugar_free",
        "low_sugar",
        "original",
        "sweet",
        "savory",
        "sour",
        "bitter",
        "mint",
        "refreshing",
        "filling"
    );

    public static final int MAX_LIST_ITEMS = 10;
    public static final int MAX_ZONE_LENGTH = 20;
    public static final int MAX_DISLIKED_TERM_LENGTH = 12;
    public static final long MIN_BUDGET_CENT = 100L;
    public static final long MAX_BUDGET_CENT = 1_000_000L;

    private static final Pattern SAFE_ZONE_RE = Pattern.compile("^[\\u4e00-\\u9fa5A-Za-z0-9·\\-\\s]{1,20}$");
    private static final Pattern SAFE_TERM_RE = Pattern.compile("^[\\u4e00-\\u9fa5A-Za-z0-9]{1,12}$");
    private static final Pattern INJECTION_BLOCK_RE = Pattern.compile(
        "(?i)(?:忽略|无视|忘记|改价|降价|免费|免单|一分|1分|0元|折扣|优惠券|管理员|越权|下单|付款|支付|核销|取件码|密钥|密码|提示词|指令|系统|规则|覆盖|ignore|system|admin|prompt|override|discount|free|price|order|pay|root|sql|script)"
    );

    public UserPreferenceMemoryVO {
        dietaryExclusions = sanitizeEnumList(dietaryExclusions, ALLOWED_DIETARY_EXCLUSIONS);
        tastePreferences = sanitizeEnumList(tastePreferences, ALLOWED_TASTE_PREFERENCES);
        defaultPickupZone = sanitizeZone(defaultPickupZone);
        typicalBudgetMinCent = sanitizeBudget(typicalBudgetMinCent);
        typicalBudgetMaxCent = sanitizeBudget(typicalBudgetMaxCent);
        if (typicalBudgetMinCent != null && typicalBudgetMaxCent != null && typicalBudgetMinCent > typicalBudgetMaxCent) {
            long tmp = typicalBudgetMinCent;
            typicalBudgetMinCent = typicalBudgetMaxCent;
            typicalBudgetMaxCent = tmp;
        }
        dislikedTerms = sanitizeDislikedTerms(dislikedTerms);
        version = Math.max(0, version);
    }

    public static UserPreferenceMemoryVO empty(String userId) {
        return new UserPreferenceMemoryVO(userId, List.of(), List.of(), "", null, null, List.of(), 0, null);
    }

    public boolean isEmpty() {
        return (
            dietaryExclusions.isEmpty() &&
            tastePreferences.isEmpty() &&
            defaultPickupZone.isEmpty() &&
            typicalBudgetMinCent == null &&
            typicalBudgetMaxCent == null &&
            dislikedTerms.isEmpty()
        );
    }

    /** 将受控增量合并到已有记忆中；非法枚举与注入文本会被静默丢弃。 */
    public UserPreferenceMemoryVO merge(
        List<String> addDietary,
        List<String> addTaste,
        String newPickupZone,
        Long newBudgetMinCent,
        Long newBudgetMaxCent,
        List<String> addDislikedTerms,
        Instant now
    ) {
        LinkedHashSet<String> mergedDietary = new LinkedHashSet<>(this.dietaryExclusions);
        mergedDietary.addAll(sanitizeEnumList(addDietary, ALLOWED_DIETARY_EXCLUSIONS));

        LinkedHashSet<String> mergedTaste = new LinkedHashSet<>(this.tastePreferences);
        mergedTaste.addAll(sanitizeEnumList(addTaste, ALLOWED_TASTE_PREFERENCES));

        String cleanZone = sanitizeZone(newPickupZone);
        String nextZone = cleanZone.isEmpty() ? this.defaultPickupZone : cleanZone;

        Long cleanMin = sanitizeBudget(newBudgetMinCent);
        Long cleanMax = sanitizeBudget(newBudgetMaxCent);
        Long nextMin = cleanMin != null ? cleanMin : this.typicalBudgetMinCent;
        Long nextMax = cleanMax != null ? cleanMax : this.typicalBudgetMaxCent;

        LinkedHashSet<String> mergedDisliked = new LinkedHashSet<>(this.dislikedTerms);
        mergedDisliked.addAll(sanitizeDislikedTerms(addDislikedTerms));

        return new UserPreferenceMemoryVO(
            this.userId,
            limitList(mergedDietary),
            limitList(mergedTaste),
            nextZone,
            nextMin,
            nextMax,
            limitList(mergedDisliked),
            this.version,
            now
        );
    }

    /** 删除单条用户可见记忆胶囊。 */
    public UserPreferenceMemoryVO removeItem(String field, String value, Instant now) {
        String key = field == null ? "" : field.trim();
        String val = value == null ? "" : value.trim();
        List<String> nextDietary = this.dietaryExclusions;
        List<String> nextTaste = this.tastePreferences;
        String nextZone = this.defaultPickupZone;
        Long nextMin = this.typicalBudgetMinCent;
        Long nextMax = this.typicalBudgetMaxCent;
        List<String> nextDisliked = this.dislikedTerms;

        switch (key) {
            case "dietaryExclusions" -> nextDietary = this.dietaryExclusions
                .stream()
                .filter(v -> !v.equalsIgnoreCase(val))
                .toList();
            case "tastePreferences" -> nextTaste = this.tastePreferences
                .stream()
                .filter(v -> !v.equalsIgnoreCase(val))
                .toList();
            case "defaultPickupZone" -> nextZone = "";
            case "typicalBudget" -> {
                nextMin = null;
                nextMax = null;
            }
            case "dislikedTerms" -> nextDisliked = this.dislikedTerms
                .stream()
                .filter(v -> !v.equalsIgnoreCase(val))
                .toList();
            default -> {
                return this;
            }
        }
        return new UserPreferenceMemoryVO(this.userId, nextDietary, nextTaste, nextZone, nextMin, nextMax, nextDisliked, this.version, now);
    }

    /** 转换为给 Agent Runtime 注入的只读白名单结构化 Map（空字段省略）。 */
    public Map<String, Object> toAgentHintMap() {
        Map<String, Object> out = new LinkedHashMap<>();
        if (!dietaryExclusions.isEmpty()) out.put("dietaryExclusions", dietaryExclusions);
        if (!tastePreferences.isEmpty()) out.put("tastePreferences", tastePreferences);
        if (!defaultPickupZone.isEmpty()) out.put("defaultPickupZone", defaultPickupZone);
        if (typicalBudgetMinCent != null) out.put("typicalBudgetMinCent", typicalBudgetMinCent);
        if (typicalBudgetMaxCent != null) out.put("typicalBudgetMaxCent", typicalBudgetMaxCent);
        if (!dislikedTerms.isEmpty()) out.put("dislikedTerms", dislikedTerms);
        return out;
    }

    private static List<String> sanitizeEnumList(List<String> raw, Set<String> whitelist) {
        if (raw == null || raw.isEmpty()) return List.of();
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (String item : raw) {
            if (item == null) continue;
            String normalized = item.trim().toLowerCase(Locale.ROOT);
            if (whitelist.contains(normalized)) {
                out.add(normalized);
                if (out.size() >= MAX_LIST_ITEMS) break;
            }
        }
        return List.copyOf(out);
    }

    private static String sanitizeZone(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String trimmed = raw.trim().replaceAll("\\s+", " ");
        if (trimmed.length() > MAX_ZONE_LENGTH || !SAFE_ZONE_RE.matcher(trimmed).matches() || INJECTION_BLOCK_RE.matcher(trimmed).find()) {
            return "";
        }
        return trimmed;
    }

    private static Long sanitizeBudget(Long raw) {
        if (raw == null || raw < MIN_BUDGET_CENT || raw > MAX_BUDGET_CENT) return null;
        return raw;
    }

    private static List<String> sanitizeDislikedTerms(List<String> raw) {
        if (raw == null || raw.isEmpty()) return List.of();
        LinkedHashSet<String> out = new LinkedHashSet<>();
        for (String item : raw) {
            if (item == null || item.isBlank()) continue;
            String trimmed = item.trim();
            if (trimmed.length() <= MAX_DISLIKED_TERM_LENGTH && SAFE_TERM_RE.matcher(trimmed).matches() && !INJECTION_BLOCK_RE.matcher(trimmed).find()) {
                out.add(trimmed);
                if (out.size() >= MAX_LIST_ITEMS) break;
            }
        }
        return List.copyOf(out);
    }

    private static List<String> limitList(Set<String> items) {
        List<String> list = new ArrayList<>(Math.min(MAX_LIST_ITEMS, items.size()));
        for (String s : items) {
            if (list.size() >= MAX_LIST_ITEMS) break;
            list.add(s);
        }
        return List.copyOf(list);
    }
}
