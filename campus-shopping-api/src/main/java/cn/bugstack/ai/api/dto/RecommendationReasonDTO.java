package cn.bugstack.ai.api.dto;

/**
 * 首页与商品详情页推荐卡片的可解释推荐理由传输结构。
 *
 * @param code   推荐归因编码（CATEGORY_PREFERENCE | ATTRIBUTE_MATCH | CO_PURCHASE | RECENT_HOT | NEW_ITEM_EXPLORE | DAYPART_AFFINITY | COLD_START_POPULAR）
 * @param label  短角标（2～6 字，如 "0糖匹配" / "新品尝鲜" / "共购相似"）
 * @param detail 简洁可解释说明（<= 32 字，仅基于真实交互/属性/库存事实生成）
 */
public record RecommendationReasonDTO(String code, String label, String detail) {}
