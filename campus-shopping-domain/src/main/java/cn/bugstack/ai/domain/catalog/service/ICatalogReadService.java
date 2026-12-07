package cn.bugstack.ai.domain.catalog.service;

import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import java.util.List;

/** Catalog 查询能力；不包含商品写入、锁定报价、AI 召回或索引同步。 */
public interface ICatalogReadService {
    ProductAggregate findForDisplay(String id);

    List<ProductAggregate> search(String merchant, String query, String category, boolean publicOnly, int page, int size);

    List<ProductAggregate> search(String merchant, String query, String category, boolean publicOnly, int page, int size, Long minPriceCent, Long maxPriceCent);

    long count(String merchant, String query, String category, boolean publicOnly);

    long count(String merchant, String query, String category, boolean publicOnly, Long minPriceCent, Long maxPriceCent);

    List<ProductAggregate> searchSorted(String merchant, String query, String category, boolean publicOnly, int page, int size, String sort);

    List<ProductAggregate> searchSorted(
        String merchant,
        String query,
        String category,
        boolean publicOnly,
        int page,
        int size,
        String sort,
        Long minPriceCent,
        Long maxPriceCent
    );

    List<ProductAggregate> searchManagedSorted(String merchant, String query, String category, String status, int page, int size, String sort);

    List<ProductAggregate> searchManaged(String merchant, String query, String category, String status, int page, int size);

    long countManaged(String merchant, String query, String category, String status);

    /** 展示与校验使用普通报价；不在读取阶段锁定 SKU。 */
    List<SkuOfferVO> offers(List<String> skuIds);

    List<CategoryVO> categories();

    default void addFavorite(String userId, String productId) {}

    default void removeFavorite(String userId, String productId) {}

    default List<String> favoriteProductIds(String userId, int limit) {
        return List.of();
    }

    default boolean isFavorited(String userId, String productId) {
        return false;
    }

    List<String> hotProductIds();

    List<String> homeRecommendationIds(String userId, List<String> recentIds);

    default List<ProductAggregate> publicByIds(List<String> ids) {
        return List.of();
    }

    /** 轻量只读投影：仅需公开商品编号与有效规格编号时，避免恢复完整可变商品聚合。 */
    default List<ProductCandidateSnapshot> publicCandidatesByIds(List<String> ids) {
        return List.of();
    }
}
