package cn.bugstack.ai.domain.catalog.adapter.repository;

import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import java.util.List;

/** 目录只读查询，允许同库商户资格/库存排序投影，不可写入其他领域。 */
public interface ICatalogQueryRepository {
    List<String> scanIdsAfter(String after, int limit);
    List<ProductAggregate> search(String merchant, String q, String category, boolean pub, int offset, int limit, Long minPriceCent, Long maxPriceCent);
    List<ProductAggregate> searchSorted(
        String merchant,
        String q,
        String category,
        boolean pub,
        int offset,
        int limit,
        String sort,
        Long minPriceCent,
        Long maxPriceCent
    );
    List<ProductAggregate> searchManaged(String merchant, String q, String category, String status, int offset, int limit);
    List<ProductAggregate> searchManagedSorted(String merchant, String q, String category, String status, int offset, int limit, String sort);
    List<ProductAggregate> recall(List<String> terms, int limit);
    List<String> hotProductIds();

    List<String> homeRecommendationIds(String userId, List<String> recentIds);

    List<ProductAggregate> publicByIds(List<String> ids);
    long count(String merchant, String q, String category, boolean pub, Long minPriceCent, Long maxPriceCent);
    long countManaged(String merchant, String q, String category, String status);
}
