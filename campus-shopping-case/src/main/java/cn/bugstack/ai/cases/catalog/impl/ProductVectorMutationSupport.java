package cn.bugstack.ai.cases.catalog.impl;

import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductStatusEnumVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import java.text.Normalizer;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationEventPublisher;

/**
 * 商品与商户经营状态变更的同事务向量投影同步支撑（ADR-026）：
 * 统一规范化 index_text、计算 content_hash 与 filter_meta_json，并在下架/停业事务内标记 PENDING_DELETE 及投递提交后即时驱逐事件。
 */
public final class ProductVectorMutationSupport {

    private static final Logger log = LoggerFactory.getLogger(ProductVectorMutationSupport.class);
    private static final int MAX_INDEX_TEXT_LEN = 2000;

    private ProductVectorMutationSupport() {}

    public static ProductVectorStateVO recordProductMutation(
        IVectorSyncRepository vectorSync,
        ApplicationEventPublisher eventPublisher,
        ProductAggregate product,
        boolean merchantActive
    ) {
        if (vectorSync == null || product == null) {
            return null;
        }
        boolean active = product.state() == ProductStatusEnumVO.PUBLISHED && merchantActive;
        String indexText = buildCanonicalIndexText(product);
        String contentHash = VectorSyncModels.sha256Hex(indexText);
        String filterMetaJson = buildFilterMetaJson(product);
        ProductVectorStateVO state = vectorSync.upsertProductMutation(
            product.getId(),
            product.getMerchantId(),
            product.getCategoryCode(),
            active,
            contentHash,
            indexText,
            filterMetaJson
        );
        if (!active && state != null && ProductVectorStateVO.STATUS_PENDING_DELETE.equals(state.syncStatus())) {
            publishInvalidation(eventPublisher, List.of(new VectorSyncModels.ProductDeleteItem(state.productId(), state.sourceVersion())));
        }
        return state;
    }

    public static List<ProductVectorStateVO> recordMerchantDeactivated(
        IVectorSyncRepository vectorSync,
        ApplicationEventPublisher eventPublisher,
        String merchantId
    ) {
        if (vectorSync == null || merchantId == null || merchantId.isBlank()) {
            return List.of();
        }
        List<ProductVectorStateVO> deactivated = vectorSync.deactivateMerchantProducts(merchantId.strip());
        if (!deactivated.isEmpty()) {
            publishInvalidation(
                eventPublisher,
                deactivated
                    .stream()
                    .map(s -> new VectorSyncModels.ProductDeleteItem(s.productId(), s.sourceVersion()))
                    .toList()
            );
        }
        return deactivated;
    }

    public static String buildCanonicalIndexText(ProductAggregate product) {
        String title = normalizeSegment(product.getTitle());
        String category = normalizeSegment(product.getCategoryCode());
        String desc = normalizeSegment(product.getDescription());
        String specs = product
            .getSkus()
            .stream()
            .filter(s -> s.state() == SkuStatusEnumVO.ACTIVE)
            .map(s -> normalizeSegment(s.specKey()))
            .filter(s -> !s.isEmpty())
            .collect(Collectors.joining(" "));
        String prodAttrs = normalizeSegment(ProductAttributesVO.nonNull(product.getAttributes()).toCanonicalIndexSegment());
        String skuAttrs = product
            .getSkus()
            .stream()
            .filter(s -> s.state() == SkuStatusEnumVO.ACTIVE)
            .map(s -> normalizeSegment(SkuSpecAttributesVO.nonNull(s.specAttributes()).toCanonicalIndexSegment()))
            .filter(s -> !s.isEmpty())
            .distinct()
            .collect(Collectors.joining(" "));
        String combinedAttrs = prodAttrs.isEmpty() ? skuAttrs : skuAttrs.isEmpty() ? prodAttrs : prodAttrs + " " + skuAttrs;
        StringBuilder sb = new StringBuilder(256);
        sb.append("商品 ").append(title);
        if (!category.isEmpty()) {
            sb.append(" 类目 ").append(category);
        }
        if (!specs.isEmpty()) {
            sb.append(" 规格 ").append(specs);
        }
        if (!combinedAttrs.isEmpty()) {
            sb.append(" 属性 ").append(combinedAttrs);
        }
        if (!desc.isEmpty()) {
            sb.append(" 描述 ").append(desc);
        }
        String text = sb.toString().strip();
        if (text.length() > MAX_INDEX_TEXT_LEN) {
            return text.substring(0, MAX_INDEX_TEXT_LEN).strip();
        }
        return text;
    }

    public static String buildFilterMetaJson(ProductAggregate product) {
        long minPrice = resolveMinPriceCent(product);
        Map<String, String> flatAttrs = buildCanonicalFilterAttributes(product);
        if (flatAttrs.isEmpty()) {
            return "{\"minPriceCent\":" + Math.max(0L, minPrice) + ",\"attributes\":{}}";
        }
        StringBuilder sb = new StringBuilder(128);
        sb.append("{\"minPriceCent\":").append(Math.max(0L, minPrice)).append(",\"attributes\":{");
        boolean first = true;
        for (Map.Entry<String, String> entry : flatAttrs.entrySet()) {
            if (entry.getKey() == null || entry.getKey().isBlank() || entry.getValue() == null || entry.getValue().isBlank()) {
                continue;
            }
            if (!first) {
                sb.append(',');
            }
            first = false;
            appendJsonString(sb, entry.getKey());
            sb.append(':');
            appendJsonString(sb, entry.getValue());
        }
        sb.append("}}");
        return sb.toString();
    }

    public static Map<String, String> buildCanonicalFilterAttributes(ProductAggregate product) {
        if (product == null) {
            return Map.of();
        }
        Map<String, String> merged = new LinkedHashMap<>(ProductAttributesVO.nonNull(product.getAttributes()).toFlatStringMap());
        Map<String, LinkedHashSet<String>> skuValuesByKey = new LinkedHashMap<>();
        for (ProductSkuEntity sku : product.getSkus()) {
            if (sku == null || sku.state() != SkuStatusEnumVO.ACTIVE) continue;
            for (Map.Entry<String, String> entry : SkuSpecAttributesVO.nonNull(sku.specAttributes()).toFlatStringMap().entrySet()) {
                if (entry.getKey() != null && entry.getValue() != null && !entry.getValue().isBlank()) {
                    skuValuesByKey.computeIfAbsent(entry.getKey(), k -> new LinkedHashSet<>()).add(entry.getValue());
                }
            }
        }
        for (Map.Entry<String, LinkedHashSet<String>> entry : skuValuesByKey.entrySet()) {
            if (merged.size() >= 32) break;
            merged.putIfAbsent(entry.getKey(), String.join(",", entry.getValue()));
        }
        return Map.copyOf(merged);
    }

    private static void appendJsonString(StringBuilder sb, String value) {
        sb.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        sb.append('"');
    }

    public static long resolveMinPriceCent(ProductAggregate product) {
        if (product == null || product.getSkus().isEmpty()) return 0L;
        return product
            .getSkus()
            .stream()
            .filter(s -> s.state() == SkuStatusEnumVO.ACTIVE)
            .mapToLong(ProductSkuEntity::priceCent)
            .min()
            .orElseGet(() -> product.getSkus().stream().mapToLong(ProductSkuEntity::priceCent).min().orElse(0L));
    }

    private static String normalizeSegment(String raw) {
        if (raw == null || raw.isBlank()) return "";
        String nfkc = Normalizer.normalize(raw, Normalizer.Form.NFKC);
        StringBuilder sb = new StringBuilder(nfkc.length());
        boolean prevSpace = true;
        for (int i = 0; i < nfkc.length(); i++) {
            char c = nfkc.charAt(i);
            if (Character.isISOControl(c)) continue;
            if (Character.isWhitespace(c)) {
                if (!prevSpace) {
                    sb.append(' ');
                    prevSpace = true;
                }
            } else {
                sb.append(c);
                prevSpace = false;
            }
        }
        return sb.toString().strip();
    }

    private static void publishInvalidation(ApplicationEventPublisher eventPublisher, List<VectorSyncModels.ProductDeleteItem> items) {
        if (eventPublisher == null || items == null || items.isEmpty()) return;
        try {
            eventPublisher.publishEvent(new VectorSyncModels.ProductVectorInvalidationEvent(items));
        } catch (RuntimeException error) {
            log.warn("product_vector_invalidation_event_failed diagnostic={}", FailureDiagnostics.describe(error));
        }
    }
}
