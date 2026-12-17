package cn.bugstack.ai.cases.catalog;

import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.identity.model.valobj.RedisTelemetryVO;
import java.util.List;
import java.util.Map;

/** 收藏、首页发现、关联推荐与 Redis 运行态遥测用例。 */
public interface IDiscoveryCase {
    record RecommendationReason(String code, String label, String detail) {}

    record DiscoveryHomeSnapshot(
        List<String> hotKeywords,
        List<ProductReadModel> hotProducts,
        List<ProductReadModel> recommendedProducts,
        List<ProductReadModel> recentProducts,
        List<String> favoriteProductIds,
        Map<String, RecommendationReason> recommendationReasons
    ) {
        public DiscoveryHomeSnapshot {
            recommendationReasons = recommendationReasons == null ? Map.of() : Map.copyOf(recommendationReasons);
        }

        public DiscoveryHomeSnapshot(
            List<String> hotKeywords,
            List<ProductReadModel> hotProducts,
            List<ProductReadModel> recommendedProducts,
            List<ProductReadModel> recentProducts,
            List<String> favoriteProductIds
        ) {
            this(hotKeywords, hotProducts, recommendedProducts, recentProducts, favoriteProductIds, Map.of());
        }
    }

    record ProductRecommendationsSnapshot(
        List<ProductReadModel> boughtTogether,
        List<ProductReadModel> sameStoreHot,
        Map<String, RecommendationReason> recommendationReasons
    ) {
        public ProductRecommendationsSnapshot {
            recommendationReasons = recommendationReasons == null ? Map.of() : Map.copyOf(recommendationReasons);
        }

        public ProductRecommendationsSnapshot(List<ProductReadModel> boughtTogether, List<ProductReadModel> sameStoreHot) {
            this(boughtTogether, sameStoreHot, Map.of());
        }
    }

    boolean isFavorited(String actor, String productId);

    boolean addFavorite(String actor, String productId);

    boolean removeFavorite(String actor, String productId);

    List<ProductReadModel> favorites(String actor);

    DiscoveryHomeSnapshot home(String actorOrNull);

    ProductRecommendationsSnapshot recommendations(String productId);

    RedisTelemetryVO redisTelemetry(String actor);
}
