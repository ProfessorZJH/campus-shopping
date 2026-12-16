package cn.bugstack.ai.infrastructure.adapter.repository;

import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogQueryRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.*;
import cn.bugstack.ai.infrastructure.dao.*;
import cn.bugstack.ai.infrastructure.dao.po.*;
import jakarta.annotation.Resource;
import java.util.*;
import org.springframework.stereotype.Repository;

/** 只读查询适配器；跨领域 SQL 由架构白名单约束。 */
@Repository
public class CatalogQueryRepository implements ICatalogQueryRepository {

    @Resource
    private ICatalogQueryDao dao;

    public List<String> scanIdsAfter(String after, int limit) {
        return dao.scanIdsAfter(after, limit);
    }

    public List<ProductAggregate> search(
        String merchant,
        String q,
        String category,
        boolean publicOnly,
        int offset,
        int limit,
        Long minPriceCent,
        Long maxPriceCent
    ) {
        return fromProducts(dao.search(merchant, q, category, publicOnly, offset, limit, "NEWEST", minPriceCent, maxPriceCent));
    }

    public List<ProductAggregate> recall(List<String> terms, int limit) {
        return fromProducts(dao.recall(terms, limit));
    }

    @Override
    public List<ProductCandidateSnapshot> recallCandidates(List<String> terms, int limit) {
        List<ProductPO> products = terms == null || terms.isEmpty() ? dao.search(null, "", null, true, 0, 30, "NEWEST", null, null) : dao.recall(terms, limit);
        return toCandidateSnapshots(products);
    }

    public List<String> hotProductIds() {
        return dao.hotProductIds();
    }

    @Override
    public List<String> homeRecommendationIds(String userId, List<String> recentIds) {
        return dao.homeRecommendationIds(userId, recentIds);
    }

    @Override
    public List<ProductAggregate> publicByIds(List<String> ids) {
        return ids.isEmpty() ? List.of() : fromProducts(dao.publicByIds(ids));
    }

    @Override
    public List<ProductCandidateSnapshot> publicCandidatesByIds(List<String> ids) {
        return ids == null || ids.isEmpty() ? List.of() : toCandidateSnapshots(dao.publicByIds(ids));
    }

    public List<ProductAggregate> searchSorted(
        String m,
        String q,
        String cat,
        boolean pub,
        int offset,
        int limit,
        String sort,
        Long minPriceCent,
        Long maxPriceCent
    ) {
        List<ProductPO> ps = dao.search(m, q, cat, pub, offset, limit, sort, minPriceCent, maxPriceCent);
        return fromProducts(ps);
    }

    public List<ProductAggregate> searchManagedSorted(String m, String q, String cat, String status, int offset, int limit, String sort) {
        List<ProductPO> ps = dao.searchManaged(m, q, cat, status, offset, limit, sort);
        return fromProducts(ps);
    }

    /** 候选投影直出不可变快照：跳过可变 ProductAggregate 与 SKU 逐条校验装配成本，并兜底过滤非 PUBLISHED 记录。 */
    private List<ProductCandidateSnapshot> toCandidateSnapshots(List<ProductPO> products) {
        if (products == null || products.isEmpty()) return List.of();
        List<ProductPO> published = new ArrayList<>(products.size());
        List<String> productIds = new ArrayList<>(products.size());
        for (ProductPO product : products) {
            if (product == null || !"PUBLISHED".equals(product.getStatus())) continue;
            published.add(product);
            productIds.add(product.getId());
        }
        if (productIds.isEmpty()) return List.of();
        List<SkuPO> skus = dao.skus(productIds);
        Map<String, List<String>> activeSkuIdsByProduct = new HashMap<>(Math.max(16, published.size() * 2));
        if (skus != null) {
            for (SkuPO sku : skus) {
                if ("ACTIVE".equals(sku.getStatus())) {
                    activeSkuIdsByProduct.computeIfAbsent(sku.getProductId(), k -> new ArrayList<>()).add(sku.getId());
                }
            }
        }
        List<ProductCandidateSnapshot> snapshots = new ArrayList<>(published.size());
        for (ProductPO product : published) {
            snapshots.add(new ProductCandidateSnapshot(product.getId(), activeSkuIdsByProduct.getOrDefault(product.getId(), List.of())));
        }
        return List.copyOf(snapshots);
    }

    private List<ProductAggregate> fromProducts(List<ProductPO> ps) {
        if (ps.isEmpty()) return List.of();
        List<SkuPO> ss = dao.skus(ps.stream().map(ProductPO::getId).toList());
        Map<String, List<SkuPO>> skusByProduct = ss.stream().collect(java.util.stream.Collectors.groupingBy(SkuPO::getProductId));
        return ps
            .stream()
            .map(p -> aggregate(p, skusByProduct.getOrDefault(p.getId(), List.of())))
            .toList();
    }

    public long count(String m, String q, String cat, boolean pub, Long minPriceCent, Long maxPriceCent) {
        return dao.count(m, q, cat, pub, minPriceCent, maxPriceCent);
    }

    public List<ProductAggregate> searchManaged(String merchant, String q, String category, String status, int offset, int limit) {
        return fromProducts(dao.searchManaged(merchant, q, category, status, offset, limit, "NEWEST"));
    }

    public long countManaged(String merchant, String q, String category, String status) {
        return dao.countManaged(merchant, q, category, status);
    }

    private ProductAggregate aggregate(ProductPO p, List<SkuPO> ss) {
        return new ProductAggregate(
            p.getId(),
            p.getMerchantId(),
            p.getStoreId(),
            p.getTitle(),
            p.getDescription(),
            p.getCategoryCode(),
            p.getImageUrl(),
            p.getStatus(),
            p.getVersion(),
            ss
                .stream()
                .map(s ->
                    new ProductSkuEntity(
                        s.getId(),
                        s.getSpecKey(),
                        s.getPriceCent(),
                        s.getStatus(),
                        s.getVersion(),
                        SkuSpecAttributesVO.nonNull(s.getSpecAttributesJson())
                    )
                )
                .toList(),
            ProductAttributesVO.nonNull(p.getAttributesJson()),
            p.getCreatedAt()
        );
    }
}
