package cn.bugstack.ai.trigger.http;

import static cn.bugstack.ai.trigger.http.RequestInputs.actor;
import static cn.bugstack.ai.trigger.http.RequestInputs.file;
import static cn.bugstack.ai.trigger.http.RequestInputs.required;

import cn.bugstack.ai.api.ICatalogApi;
import cn.bugstack.ai.api.dto.CategoryRequestDTO;
import cn.bugstack.ai.api.dto.CategoryResponseDTO;
import cn.bugstack.ai.api.dto.FileUploadRequestDTO;
import cn.bugstack.ai.api.dto.PageResponseDTO;
import cn.bugstack.ai.api.dto.PriceRequestDTO;
import cn.bugstack.ai.api.dto.ProductAttributesDTO;
import cn.bugstack.ai.api.dto.ProductImageUploadDTO;
import cn.bugstack.ai.api.dto.ProductRequestDTO;
import cn.bugstack.ai.api.dto.ProductResponseDTO;
import cn.bugstack.ai.api.dto.ProductReviewResponseDTO;
import cn.bugstack.ai.api.dto.ProductReviewSummaryResponseDTO;
import cn.bugstack.ai.api.dto.PublishRequestDTO;
import cn.bugstack.ai.api.dto.SkuRequestDTO;
import cn.bugstack.ai.api.dto.SkuStatusRequestDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.cases.catalog.ICatalogCase;
import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.domain.catalog.model.entity.ProductCreateCommandEntity;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.annotation.Resource;
import java.security.Principal;
import java.util.List;
import java.util.function.Supplier;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** HTTP 入口只做协议转换、可信身份提取和响应封装。 */
@Slf4j
@RestController
@RequestMapping("/api/v1")
public class CatalogController implements ICatalogApi {

    @Resource
    private ICatalogCase catalogCase;

    @Resource
    private ICatalogQueryCase catalogQuery;

    @Autowired(required = false)
    private IOrderQueryCase orderQuery;

    @Autowired(required = false)
    private ICampusRedisPort redisHub;

    /** 公开商品搜索与分页。 */
    @Override
    @GetMapping("/products")
    public Response<List<ProductResponseDTO>> products(
        @RequestParam(required = false) String merchantId,
        @RequestParam(defaultValue = "") String q,
        @RequestParam(required = false) String category,
        @RequestParam(required = false) Long minPriceCent,
        @RequestParam(required = false) Long maxPriceCent,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size
    ) {
        return execute(() -> {
            return products(catalogQuery.publicProducts(merchantId, q, category, minPriceCent, maxPriceCent, page, size));
        });
    }

    /** 带总数的商品搜索，供真实前端分页；价格条件在分页前作用于完整公开结果。 */
    @Override
    @GetMapping("/products/page")
    public Response<PageResponseDTO<ProductResponseDTO>> productPage(
        @RequestParam(required = false) String merchantId,
        @RequestParam(defaultValue = "") String q,
        @RequestParam(required = false) String category,
        @RequestParam(required = false) Long minPriceCent,
        @RequestParam(required = false) Long maxPriceCent,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size,
        @RequestParam(defaultValue = "NEWEST") String sort
    ) {
        return execute(() -> {
            var result = catalogQuery.publicPage(merchantId, q, category, minPriceCent, maxPriceCent, page, size, sort);
            if (redisHub != null && result.total() > 0 && q != null && !q.isBlank()) {
                redisHub.recordSearchKeyword(q.strip());
            }
            return PageResponseDTO.of(products(result.items()), page, size, result.total());
        });
    }

    /** 查看可售商品与实时库存快照。 */
    @Override
    @GetMapping("/products/{productId}")
    public Response<ProductResponseDTO> detail(@PathVariable("productId") String productId) {
        return execute(() -> {
            ProductResponseDTO dto = ApiViews.product(catalogQuery.detail(productId));
            if (redisHub != null) {
                Authentication auth = SecurityContextHolder.getContext().getAuthentication();
                if (auth != null && auth.isAuthenticated() && auth.getName() != null && !"anonymousUser".equals(auth.getName())) {
                    redisHub.recordFootprint(auth.getName(), dto.getProductId());
                }
            }
            return dto;
        });
    }

    /** 公开查询商品真实买家评价汇总。 */
    @Override
    @GetMapping("/products/{productId}/reviews")
    public Response<ProductReviewSummaryResponseDTO> reviews(@PathVariable("productId") String productId, @RequestParam(defaultValue = "20") int limit) {
        return execute(() -> {
            int safeLimit = limit <= 0 ? 20 : Math.min(limit, 100);
            var rows =
                orderQuery == null ? List.<cn.bugstack.ai.domain.trading.model.valobj.OrderReviewVO>of() : orderQuery.productReviews(productId, safeLimit);
            List<ProductReviewResponseDTO> items = rows.stream().map(ApiViews::review).toList();
            double avg = items.isEmpty() ? 0.0 : Math.round(items.stream().mapToInt(ProductReviewResponseDTO::getRating).average().orElse(0.0) * 10.0) / 10.0;
            String normalizedProductId = productId == null ? "" : productId.strip();
            return ProductReviewSummaryResponseDTO.builder()
                .productId(normalizedProductId)
                .averageRating(avg)
                .totalCount((long) items.size())
                .items(items)
                .build();
        });
    }

    /** 商品类目列表。 */
    @Override
    @GetMapping("/categories")
    public Response<List<CategoryResponseDTO>> categories() {
        return execute(() -> {
            return catalogQuery
                .categories()
                .stream()
                .map(c -> CategoryResponseDTO.builder().code(c.code()).name(c.name()).active(c.active()).build())
                .toList();
        });
    }

    /** 商户自己的商品，包括草稿和下架。 */
    @Override
    @GetMapping("/merchants/{merchantId}/products")
    public Response<List<ProductResponseDTO>> managed(
        @PathVariable("merchantId") String merchantId,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size,
        Principal principal
    ) {
        return execute(() -> {
            return products(catalogQuery.managedProducts(actor(principal), merchantId, page, size));
        });
    }

    @Override
    @GetMapping("/merchants/{merchantId}/products/page")
    public Response<PageResponseDTO<ProductResponseDTO>> managedPage(
        @PathVariable("merchantId") String merchantId,
        @RequestParam(defaultValue = "") String q,
        @RequestParam(required = false) String category,
        @RequestParam(required = false) String status,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size,
        @RequestParam(defaultValue = "NEWEST") String sort,
        Principal principal
    ) {
        return execute(() -> {
            var result = catalogQuery.managedPage(actor(principal), merchantId, q, category, status, page, size, sort);
            return PageResponseDTO.of(products(result.items()), page, size, result.total());
        });
    }

    /** 创建商品、多个规格与空库存。 */
    @Override
    @PostMapping("/merchants/{merchantId}/products")
    public Response<ProductResponseDTO> create(@PathVariable("merchantId") String merchantId, @RequestBody ProductRequestDTO request, Principal principal) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            required(request.getSkus());
            var skus = request
                .getSkus()
                .stream()
                .map(s -> {
                    SkuRequestDTO checked = required(s);
                    return new ProductSkuEntity(
                        null,
                        checked.getSpecKey(),
                        required(checked.getPriceCent()),
                        "ACTIVE",
                        0,
                        SkuSpecAttributesVO.fromMap(checked.getSpecAttributes())
                    );
                })
                .toList();
            var product = catalogCase.createProduct(
                actor,
                merchantId,
                new ProductCreateCommandEntity(
                    request.getTitle(),
                    request.getDescription(),
                    request.getCategoryCode(),
                    request.getImageUrl(),
                    skus,
                    request.getImageUrls(),
                    toAttributesVO(request.getAttributes())
                )
            );
            return ApiViews.product(product);
        });
    }

    /** 按版本修改商品资料。 */
    @Override
    @PutMapping("/merchants/{merchantId}/products/{productId}")
    public Response<Void> edit(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("productId") String productId,
        @RequestBody ProductRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            catalogCase.editProduct(
                actor,
                merchantId,
                productId,
                request.getTitle(),
                request.getDescription(),
                request.getCategoryCode(),
                request.getImageUrl(),
                request.getImageUrls(),
                request.getAttributes() == null ? null : toAttributesVO(request.getAttributes()),
                required(request.getExpectedVersion())
            );
            return null;
        });
    }

    /** 新增规格并初始化库存。 */
    @Override
    @PostMapping("/merchants/{merchantId}/products/{productId}/skus")
    public Response<ProductResponseDTO> addSku(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("productId") String productId,
        @RequestBody SkuRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            return ApiViews.product(
                catalogCase.addSkuToProduct(
                    actor,
                    merchantId,
                    productId,
                    request.getSpecKey(),
                    required(request.getPriceCent()),
                    SkuSpecAttributesVO.fromMap(request.getSpecAttributes())
                )
            );
        });
    }

    /** 按确认版本修改 SKU 售价。 */
    @Override
    @PutMapping("/merchants/{merchantId}/products/{productId}/skus/{skuId}/price")
    public Response<Void> price(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("productId") String productId,
        @PathVariable("skuId") String skuId,
        @RequestBody PriceRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            catalogCase.changeSkuPrice(actor, merchantId, productId, skuId, required(request.getPriceCent()), required(request.getExpectedVersion()));
            return null;
        });
    }

    /** 独立上下架规格，仍通过商品聚合维护状态和版本。 */
    @Override
    @PutMapping("/merchants/{merchantId}/products/{productId}/skus/{skuId}/status")
    public Response<Void> skuStatus(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("productId") String productId,
        @PathVariable("skuId") String skuId,
        @RequestBody SkuStatusRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            catalogCase.changeSkuStatus(actor, merchantId, productId, skuId, required(request.getActive()), required(request.getExpectedVersion()));
            return null;
        });
    }

    /** 上架或下架商品。 */
    @Override
    @PostMapping("/merchants/{merchantId}/products/{productId}/publish")
    public Response<Void> publish(
        @PathVariable("merchantId") String merchantId,
        @PathVariable("productId") String productId,
        @RequestBody PublishRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            catalogCase.setProductPublished(actor(principal), merchantId, productId, required(required(request).getPublished()));
            return null;
        });
    }

    /** 验证图片像素并重编码为 PNG，拒绝 SVG。 */
    @Override
    @PostMapping("/merchants/{merchantId}/images")
    public Response<ProductImageUploadDTO> image(
        @PathVariable("merchantId") String merchantId,
        @RequestBody FileUploadRequestDTO request,
        Principal principal
    ) {
        return execute(() -> {
            String actor = actor(principal);
            return ProductImageUploadDTO.builder()
                .url(catalogCase.uploadProductImage(actor, merchantId, file(required(request).getBase64())))
                .build();
        });
    }

    /** 平台违规商品下架。 */
    @Override
    @PostMapping("/admin/products/{productId}/unpublish")
    public Response<Void> forceUnpublish(@PathVariable("productId") String productId, Principal principal) {
        return execute(() -> {
            catalogCase.forceUnpublishProduct(actor(principal), productId);
            return null;
        });
    }

    /** 平台维护类目。 */
    @Override
    @PostMapping("/admin/categories")
    public Response<Void> category(@RequestBody CategoryRequestDTO request, Principal principal) {
        return execute(() -> {
            String actor = actor(principal);
            required(request);
            catalogCase.upsertCategory(actor, request.getCode(), request.getName(), required(request.getActive()));
            return null;
        });
    }

    private List<ProductResponseDTO> products(List<ProductReadModel> products) {
        return products.stream().map(ApiViews::product).toList();
    }

    private static ProductAttributesVO toAttributesVO(ProductAttributesDTO dto) {
        if (dto == null) {
            return ProductAttributesVO.empty();
        }
        return new ProductAttributesVO(
            dto.getFlavor(),
            dto.getSugarLevel(),
            dto.getCaffeine(),
            dto.getDietaryTags(),
            dto.getScenarios(),
            dto.getTraits(),
            dto.getTags(),
            dto.getBrand()
        );
    }

    /** 平台监管列表展示所有状态；权限仍由用例重新校验。 */
    @Override
    @GetMapping("/admin/products")
    public Response<List<ProductResponseDTO>> adminProducts(
        @RequestParam(required = false) String merchantId,
        @RequestParam(defaultValue = "") String q,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size,
        Principal principal
    ) {
        return execute(() -> products(catalogQuery.adminProducts(actor(principal), merchantId, q, page, size)));
    }

    @Override
    @GetMapping("/admin/products/page")
    public Response<PageResponseDTO<ProductResponseDTO>> adminProductPage(
        @RequestParam(required = false) String merchantId,
        @RequestParam(defaultValue = "") String q,
        @RequestParam(defaultValue = "1") int page,
        @RequestParam(defaultValue = "20") int size,
        Principal principal
    ) {
        return execute(() -> {
            var result = catalogQuery.adminPage(actor(principal), merchantId, q, page, size);
            return PageResponseDTO.of(products(result.items()), page, size, result.total());
        });
    }

    private <T> Response<T> execute(Supplier<T> action) {
        try {
            return ApiResponses.success(action.get());
        } catch (AppException e) {
            ControllerFailures.record(log, e);
            return ApiResponses.rejected(e);
        } catch (Exception e) {
            ControllerFailures.unexpected(log, e);
            return ApiResponses.unexpected();
        }
    }
}
