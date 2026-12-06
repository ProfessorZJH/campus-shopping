package cn.bugstack.ai.domain.shoppingai.model.agent;

import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** 公开商品实时比价工具请求；仅接受 1..5 个商品或规格编号，不包含任何权限覆盖字段。 */
public record AgentCompareOffersRequestVO(String tool, String version, List<String> productIds, List<String> skuIds) {
    public static final String TOOL = AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS;
    public static final String VERSION = AgentToolRegistry.VERSION;
    public static final int MAX_IDS = 5;
    public static final int MAX_ID_LENGTH = 64;

    public AgentCompareOffersRequestVO(List<String> productIds, List<String> skuIds) {
        this(TOOL, VERSION, productIds, skuIds);
    }

    public static AgentCompareOffersRequestVO byProducts(List<String> productIds) {
        return new AgentCompareOffersRequestVO(productIds, List.of());
    }

    public static AgentCompareOffersRequestVO bySkus(List<String> skuIds) {
        return new AgentCompareOffersRequestVO(List.of(), skuIds);
    }

    public AgentCompareOffersRequestVO {
        require(TOOL.equals(tool), ResponseCode.ILLEGAL_PARAMETER);
        require(VERSION.equals(version), ResponseCode.ILLEGAL_PARAMETER);
        int rawProductCount = productIds == null ? 0 : productIds.size();
        int rawSkuCount = skuIds == null ? 0 : skuIds.size();
        // 去重前先检查原始数量上限，避免通过重复元素绕过 1..5 边界。
        require(rawProductCount + rawSkuCount >= 1 && rawProductCount + rawSkuCount <= MAX_IDS, ResponseCode.ILLEGAL_PARAMETER);
        productIds = sanitizeIds(productIds, "商品编号");
        skuIds = sanitizeIds(skuIds, "规格编号");
    }

    private static List<String> sanitizeIds(List<String> source, String label) {
        if (source == null || source.isEmpty()) return List.of();
        Set<String> unique = new LinkedHashSet<>();
        for (String item : source) {
            unique.add(text(item, label, MAX_ID_LENGTH));
        }
        return List.copyOf(unique);
    }
}
