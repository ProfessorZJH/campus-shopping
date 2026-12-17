package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.PriceRequestDTO;
import cn.bugstack.ai.api.dto.ReplenishRequestDTO;
import cn.bugstack.ai.cases.catalog.ICatalogCase;
import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.impl.CatalogCaseImpl;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.domain.catalog.adapter.port.IProductImageMediaPort;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogQueryRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductCreateCommandEntity;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductImageRef;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.catalog.service.impl.CatalogServiceImpl;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryQueryRepository;
import cn.bugstack.ai.domain.inventory.adapter.repository.IInventoryRepository;
import cn.bugstack.ai.domain.inventory.model.aggregate.StockBalanceAggregate;
import cn.bugstack.ai.domain.inventory.model.valobj.ReservationVO;
import cn.bugstack.ai.domain.inventory.model.valobj.SkuQuantityVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockMovementVO;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.inventory.service.impl.InventoryServiceImpl;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.trigger.http.CatalogController;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.trigger.http.InventoryController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.security.Principal;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders;
import org.springframework.test.web.servlet.result.MockMvcResultMatchers;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * 商品目录、多图引用与库存领域加固回归测试：
 * 覆盖控制字符前置拒绝、大小写/空白归一化重名 SKU、价格与库存溢出边界、越权归属隔离、
 * 补货幂等重放以及逆序多 SKU 并发预占/释放/核销/补货无死锁与库存守恒不变量。
 */
class CatalogAndInventoryHardeningTest {

    private static final String MERCHANT_A = "merchant-a";
    private static final String STORE_A = "store-a";
    private static final String MERCHANT_B = "merchant-b";
    private static final String STORE_B = "store-b";

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static ProductAggregate sampleProduct(String id, String merchantId, String storeId, long version) {
        return new ProductAggregate(
            id,
            merchantId,
            storeId,
            "校园中性笔",
            "顺滑速干黑色笔芯",
            "stationery",
            "/media/aaaa1111.png",
            "DRAFT",
            version,
            List.of(new ProductSkuEntity("sku-1", "Black M", 1200L, "ACTIVE", 0L))
        );
    }

    private static MerchantVO merchant(String id, String storeId) {
        return new MerchantVO(id, null, "校园商户-" + id, "stationery", "ACTIVE", storeId, "一号门店", "校园东区", "", "", "");
    }

    @Test
    void rejectsIsoControlCharactersBeforeStripAcrossCatalogDomain() {
        List<String> poisonedSamples = List.of(
            "正常文本\r",
            "正常文本\n",
            "\r\n正常文本",
            "正常\0文本",
            "正常\t文本",
            "正常\u007F文本",
            "正常\u0085文本",
            "正常\u009F文本"
        );
        for (String poisoned : poisonedSamples) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
                new ProductAggregate(
                    "p-1",
                    MERCHANT_A,
                    STORE_A,
                    poisoned,
                    "描述",
                    "stationery",
                    "",
                    "DRAFT",
                    0L,
                    List.of(new ProductSkuEntity("sku-1", "黑色", 100L, "ACTIVE", 0L))
                )
            );
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
                new ProductAggregate(
                    "p-1",
                    MERCHANT_A,
                    STORE_A,
                    "商品",
                    poisoned,
                    "stationery",
                    "",
                    "DRAFT",
                    0L,
                    List.of(new ProductSkuEntity("sku-1", "黑色", 100L, "ACTIVE", 0L))
                )
            );
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
                new ProductAggregate(
                    "p-1",
                    MERCHANT_A,
                    STORE_A,
                    "商品",
                    "描述",
                    poisoned,
                    "",
                    "DRAFT",
                    0L,
                    List.of(new ProductSkuEntity("sku-1", "黑色", 100L, "ACTIVE", 0L))
                )
            );
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
                new ProductAggregate(
                    "p-1",
                    MERCHANT_A,
                    STORE_A,
                    "商品",
                    "描述",
                    "stationery",
                    "",
                    "DRAFT",
                    0L,
                    List.of(new ProductSkuEntity("sku-1", poisoned, 100L, "ACTIVE", 0L))
                )
            );
        }

        // 仅由控制字符构成的空白串必须在 strip() 之前被拒绝，不能被静默视为空主图或空描述；首尾空格包裹的图片引用也必须拒绝。
        ProductAggregate aggregate = sampleProduct("p-1", MERCHANT_A, STORE_A, 3L);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述", "stationery", "\r\n", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述", "stationery", "/media/aaaa1111.png\n", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述", "stationery", " /media/aaaa1111.png", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述", "stationery", "/media/aaaa1111.png ", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题\n", "描述", "stationery", "", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述\0", "stationery", "", 3L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题", "描述", "stationery\r", "", 3L));
        // 即使预期版本过期，带控制字符的非法输入也必须先返回 ILLEGAL_PARAMETER，不被 STATE_CONFLICT 掩盖。
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changeInfo("标题\n", "描述", "stationery", "", 99L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changePrice("sku-1\n", 100L, 99L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> aggregate.changePrice("sku-1", -1L, 99L));
        assertEquals("校园中性笔", aggregate.getTitle());
        assertEquals("顺滑速干黑色笔芯", aggregate.getDescription());
        assertEquals("stationery", aggregate.getCategoryCode());
        assertEquals("/media/aaaa1111.png", aggregate.getImageUrl());

        // Service 层的类目维护、强下架、传统单图字段（含 5 参构造及多图并存）、排序/状态/推荐查询过滤均拒绝控制字符。
        var repo = mock(ICatalogRepository.class);
        var queryRepo = mock(ICatalogQueryRepository.class);
        var imageRepo = mock(IProductImageRepository.class);
        when(repo.categories()).thenReturn(List.of(new CategoryVO("stationery", "文具", true)));
        when(repo.find("p-1", true)).thenReturn(sampleProduct("p-1", MERCHANT_A, STORE_A, 3L));
        var service = new CatalogServiceImpl(repo, queryRepo, imageRepo, mock(IProductImageMediaPort.class));
        var validSku = List.of(new ProductSkuEntity("sku-1", "黑", 100L, "ACTIVE", 0L));

        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.category("food\n", "食品", true));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.category("food", "食品\u0085", true));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.forceUnpublish("p-1\r\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔", "描述", "stationery", "\r\n", validSku, null))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔", "描述", "stationery", "\r\n", validSku))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔", "描述", "stationery", "/media/aaaa1111.png\n", validSku, List.of()))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.edit(MERCHANT_A, "p-1", "笔", "描述", "stationery", "\r\n", List.of("/media/aaaa1111.png"), 3L)
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.searchSorted(null, "", null, true, 1, 20, "\r\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.searchSorted(null, "", null, true, 1, 20, "NEWEST\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.searchManaged(MERCHANT_A, "", null, "\r\n", 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.searchManaged(MERCHANT_A, "", null, "PUBLISHED\n", 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.homeRecommendationIds("u-1\n", List.of()));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.homeRecommendationIds("u-1", List.of("p-1\0")));
        verify(repo, never()).insert(any());
        verify(repo, never()).save(any());
        verify(repo, never()).category(anyString(), anyString(), anyBoolean());
    }

    @Test
    void rejectsCaseAndWhitespaceNormalizedDuplicateSkusAndNullBatchMembers() {
        var repo = mock(ICatalogRepository.class);
        var imageRepo = mock(IProductImageRepository.class);
        when(repo.categories()).thenReturn(List.of(new CategoryVO("stationery", "文具", true)));
        var service = new CatalogServiceImpl(repo, mock(ICatalogQueryRepository.class), imageRepo, mock(IProductImageMediaPort.class));

        // 创建批次内大小写、首尾空格、内部多空格及全角/不换行 Unicode 空白归一化冲突均被拦截。
        List<List<String>> duplicateBatches = List.of(
            List.of("Black M", "black m"),
            List.of("Red", "  RED  "),
            List.of("Size   L", "size l"),
            List.of("Size\u3000L", "Size L"),
            List.of("Size\u00A0L", "Size L"),
            List.of("SKU-01", "sku-01 ")
        );
        for (List<String> specs : duplicateBatches) {
            var skus = specs
                .stream()
                .map(spec -> new ProductSkuEntity(null, spec, 500L, "ACTIVE", 0L))
                .toList();
            assertAppCode(ResponseCode.SKU_DUPLICATE, () ->
                service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔记本", "描述", "stationery", "", skus, List.of()))
            );
        }
        verify(repo, never()).insert(any());

        // 已有商品新增 SKU 同样执行大小写、Unicode 空白归一化与 SKU ID 唯一性查重，且拒绝纯 NBSP 伪装空白规格。
        ProductAggregate existing = sampleProduct("p-dup", MERCHANT_A, STORE_A, 1L);
        assertAppCode(ResponseCode.SKU_DUPLICATE, () -> existing.addSku(new ProductSkuEntity("sku-2", "  black   m ", 1200L, "ACTIVE", 0L)));
        assertAppCode(ResponseCode.SKU_DUPLICATE, () -> existing.addSku(new ProductSkuEntity("sku-2", "Black\u3000M", 1200L, "ACTIVE", 0L)));
        assertAppCode(ResponseCode.SKU_DUPLICATE, () -> existing.addSku(new ProductSkuEntity(" sku-1 ", "全新规格", 1200L, "ACTIVE", 0L)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> existing.addSku(new ProductSkuEntity("sku-2", "\u00A0\u00A0", 1200L, "ACTIVE", 0L)));
        assertEquals(1, existing.getSkus().size());

        // 批次包含 null SKU 或超出 20 个 SKU 或 availableOffers 含 null/控制字符不得变成 NPE。
        List<ProductSkuEntity> withNullSku = new ArrayList<>();
        withNullSku.add(new ProductSkuEntity(null, "黑", 100L, "ACTIVE", 0L));
        withNullSku.add(null);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔记本", "描述", "stationery", "", withNullSku, List.of()))
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.availableOffers(Arrays.asList("sku-1", null)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.availableOffers(List.of("sku-1\n")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.resolveOffers(List.of("sku-1\0")));
    }

    @Test
    void enforcesPriceBoundsAndPreventsLongMultiplicationOverflow() {
        ProductAggregate p = sampleProduct("p-price", MERCHANT_A, STORE_A, 2L);

        for (long invalidPrice : new long[] { Long.MIN_VALUE, -100L, 0L, ProductAggregate.MAX_PRICE_CENT + 1L, Long.MAX_VALUE / 10L, Long.MAX_VALUE }) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> ProductAggregate.validatePrice(invalidPrice));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.changePrice("sku-1", invalidPrice, 2L));
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.addSku(new ProductSkuEntity("sku-bad", "新规格", invalidPrice, "ACTIVE", 0L)));
        }

        // 负版本号与控制字符 skuId 拒绝。
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.changePrice("sku-1", 500L, -1L));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> p.changePrice("sku-1\n", 500L, 2L));

        // 合法上下界均可接受，且乘以最大订单单品数 99 与最大明细数 20 绝不溢出 long。
        p.changePrice("sku-1", ProductAggregate.MIN_PRICE_CENT, 2L);
        assertEquals(ProductAggregate.MIN_PRICE_CENT, p.getSkus().get(0).priceCent());
        p.changePrice("sku-1", ProductAggregate.MAX_PRICE_CENT, 2L);
        assertEquals(ProductAggregate.MAX_PRICE_CENT, p.getSkus().get(0).priceCent());
        long maxLineTotal = Math.multiplyExact(ProductAggregate.MAX_PRICE_CENT, 99L);
        long maxOrderTotal = Math.multiplyExact(maxLineTotal, (long) ProductAggregate.MAX_SKU_COUNT);
        assertTrue(maxOrderTotal > 0L);
    }

    @Test
    void rejectsInvalidMultiImageRefsAndTrailingNewlines() {
        String validUuid = UUID.randomUUID().toString();
        String validLocal = "/media/" + validUuid + ".png";
        String validQiniu = "/media/qiniu/" + validUuid + ".png";
        assertTrue(ProductImageRef.accepts(validLocal));
        assertTrue(ProductImageRef.accepts(validQiniu));

        List<String> invalidUrls = Arrays.asList(
            null,
            "",
            "   ",
            validLocal + "\n",
            validLocal + "\r",
            validLocal + "\0",
            validQiniu + "\n",
            " " + validLocal,
            validLocal + " ",
            "https://evil.example.com/a.png",
            "/media/../../etc/passwd.png",
            "/media/ABC123.png",
            validLocal + "?token=1",
            "/media/" + "a".repeat(250) + ".png"
        );
        for (String bad : invalidUrls) {
            assertFalse(ProductImageRef.accepts(bad), "应拒绝非法图片引用: " + bad);
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> ProductImageRef.of(bad));
        }

        var repo = mock(ICatalogRepository.class);
        var imageRepo = mock(IProductImageRepository.class);
        when(repo.categories()).thenReturn(List.of(new CategoryVO("stationery", "文具", true)));
        var service = new CatalogServiceImpl(repo, mock(ICatalogQueryRepository.class), imageRepo, mock(IProductImageMediaPort.class));
        var skus = List.of(new ProductSkuEntity(null, "黑", 100L, "ACTIVE", 0L));

        // 含 null 元素的图片列表拒绝。
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔", "描述", "stationery", "", skus, Arrays.asList(validLocal, null)))
        );
        // 超过 8 张图片拒绝。
        List<String> nineUrls = new ArrayList<>();
        for (int i = 0; i < 9; i++) nineUrls.add("/media/" + UUID.randomUUID() + ".png");
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.create(MERCHANT_A, STORE_A, new ProductCreateCommandEntity("笔", "描述", "stationery", "", skus, nineUrls))
        );
        verify(repo, never()).insert(any());
        verify(imageRepo, never()).insertInitial(anyString(), anyString(), anyList());
    }

    @Test
    void enforcesCrossMerchantOwnershipAndPermissionsBeforeSecondaryValidationAndPublishesEvents() {
        // 1. CatalogServiceImpl.edit: 跨商户编辑即便带有非法类目和控制字符标题，也必须先返回 AUTH_FORBIDDEN。
        var repo = mock(ICatalogRepository.class);
        var imageRepo = mock(IProductImageRepository.class);
        var productOfA = sampleProduct("p-owned-by-a", MERCHANT_A, STORE_A, 1L);
        when(repo.find("p-owned-by-a", true)).thenReturn(productOfA);
        var catalogService = new CatalogServiceImpl(repo, mock(ICatalogQueryRepository.class), imageRepo, mock(IProductImageMediaPort.class));

        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () ->
            catalogService.edit(MERCHANT_B, "p-owned-by-a", "坏标题\n", "描述", "nonexistent-category", "https://evil.com/x.png", null, 99L)
        );
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> catalogService.addSku(MERCHANT_B, "p-owned-by-a", "新规格", 500L));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> catalogService.changePrice(MERCHANT_B, "p-owned-by-a", "sku-1", 500L, 1L));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> catalogService.changeSkuStatus(MERCHANT_B, "p-owned-by-a", "sku-1", false, 1L));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> catalogService.publish(MERCHANT_B, "p-owned-by-a", true));
        verify(repo, never()).categories();
        verify(repo, never()).save(any());
        verifyNoInteractions(imageRepo);

        // 2. CatalogCaseImpl: 权限校验先于二级校验与领域写；跨商户补货被 AUTH_FORBIDDEN 拦截；SKU 初始化按升序加锁。
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var images = mock(IProductImageRepository.class);
        var events = new ArrayList<ProductCatalogChangedEvent>();
        ApplicationEventPublisher publisher = ev -> {
            if (ev instanceof ProductCatalogChangedEvent changed) events.add(changed);
        };
        var useCase = new CatalogCaseImpl(catalog, inventory, merchants, access, images, publisher);

        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("intruder", MERCHANT_A, "product.write");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("intruder");
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.editProduct("intruder", MERCHANT_A, "p-1", "bad\n", "", "bad", null, null, -1L));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.forceUnpublishProduct("intruder", "p-1\n"));
        verifyNoInteractions(catalog, inventory, merchants, images);

        // 跨商户 SKU 补货伪造（商户 B 尝试给商户 A 的 SKU 补货）以及 null SKU 不得变为 NPE。
        when(merchants.requireActiveForNewTrade(MERCHANT_B)).thenReturn(merchant(MERCHANT_B, STORE_B));
        when(catalog.offersForUpdate(List.of("sku-of-a"))).thenReturn(
            List.of(new SkuOfferVO("sku-of-a", "p-1", MERCHANT_A, STORE_A, "笔", "黑", 100L, 0L, "PUBLISHED", "ACTIVE", "", ""))
        );
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.replenishStock("actor-b", MERCHANT_B, "sku-of-a", 10, "req-1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.replenishStock("actor-b", MERCHANT_B, null, 10, "req-null"));
        verifyNoInteractions(inventory);

        // 创建多 SKU 商品及后续全部目录变更用例均按 skuId 升序加锁，并发布 ProductCatalogChangedEvent。
        ProductAggregate multiSku = new ProductAggregate(
            "p-ordered",
            MERCHANT_A,
            STORE_A,
            "套装",
            "描述",
            "stationery",
            "",
            "DRAFT",
            0L,
            List.of(
                new ProductSkuEntity("sku-z", "规格Z", 100L, "ACTIVE", 0L),
                new ProductSkuEntity("sku-a", "规格A", 200L, "ACTIVE", 0L),
                new ProductSkuEntity("sku-m", "规格M", 300L, "ACTIVE", 0L)
            )
        );
        when(merchants.requireActiveForNewTrade(MERCHANT_A)).thenReturn(merchant(MERCHANT_A, STORE_A));
        when(catalog.create(eq(MERCHANT_A), eq(STORE_A), any())).thenReturn(multiSku);
        when(catalog.addSku(MERCHANT_A, "p-ordered", "规格X", 400L)).thenReturn(multiSku);
        when(inventory.stocksForProductWrite(List.of("sku-a", "sku-m", "sku-z"))).thenReturn(
            List.of(
                new StockVO(MERCHANT_A, STORE_A, "sku-a", 0L, 0L, 0L),
                new StockVO(MERCHANT_A, STORE_A, "sku-m", 0L, 0L, 0L),
                new StockVO(MERCHANT_A, STORE_A, "sku-z", 0L, 0L, 0L)
            )
        );
        when(images.findAll("p-ordered")).thenReturn(List.of());
        when(images.findAllForUpdate("p-ordered")).thenReturn(List.of());

        useCase.createProduct("owner-a", MERCHANT_A, new ProductCreateCommandEntity("套装", "描述", "stationery", "", multiSku.getSkus(), List.of()));
        useCase.addSkuToProduct("owner-a", MERCHANT_A, "p-ordered", "规格X", 400L);
        useCase.changeSkuStatus("owner-a", MERCHANT_A, "p-ordered", "sku-a", false, 0L);
        useCase.changeSkuPrice("owner-a", MERCHANT_A, "p-ordered", "sku-a", 250L, 1L);
        useCase.editProduct("owner-a", MERCHANT_A, "p-ordered", "新套装", "新描述", "stationery", "", List.of(), 2L);
        useCase.setProductPublished("owner-a", MERCHANT_A, "p-ordered", true);
        useCase.setProductPublished("owner-a", MERCHANT_A, "p-ordered", false);
        useCase.forceUnpublishProduct("admin-1", "p-ordered");

        var order = inOrder(inventory);
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-a");
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-m");
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-z");
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-a");
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-m");
        order.verify(inventory).initialize(MERCHANT_A, STORE_A, "sku-z");
        order.verify(inventory).stocksForProductWrite(List.of("sku-a", "sku-m", "sku-z"));
        assertEquals(
            List.of(
                new ProductCatalogChangedEvent("p-ordered", "PRODUCT_CREATED"),
                new ProductCatalogChangedEvent("p-ordered", "SKU_CREATED"),
                new ProductCatalogChangedEvent("p-ordered", "SKU_STATUS_CHANGED"),
                new ProductCatalogChangedEvent("p-ordered", "SKU_PRICE_CHANGED"),
                new ProductCatalogChangedEvent("p-ordered", "PRODUCT_UPDATED"),
                new ProductCatalogChangedEvent("p-ordered", "PRODUCT_PUBLISHED"),
                new ProductCatalogChangedEvent("p-ordered", "PRODUCT_UNPUBLISHED"),
                new ProductCatalogChangedEvent("p-ordered", "PRODUCT_FORCE_UNPUBLISHED")
            ),
            events
        );
    }

    @Test
    void hardensStockBalanceAggregateAndRestockIdempotencyAndCrossMerchantSpoofing() {
        // 1. 聚合不变量与大额补货溢出保护（不得抛出未捕获 ArithmeticException）。
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> new StockBalanceAggregate(-1L, 0L));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> new StockBalanceAggregate(5L, -1L));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> new StockBalanceAggregate(3L, 4L));

        StockBalanceAggregate atCap = new StockBalanceAggregate(StockBalanceAggregate.MAX_ON_HAND, 0L);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> atCap.replenish(1));
        assertEquals(StockBalanceAggregate.MAX_ON_HAND, atCap.getOnHand());

        StockBalanceAggregate nearLongMax = new StockBalanceAggregate(Long.MAX_VALUE - 5L, 0L);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> nearLongMax.replenish(10));
        assertEquals(Long.MAX_VALUE - 5L, nearLongMax.getOnHand());

        StockBalanceAggregate normal = new StockBalanceAggregate(10L, 4L);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> normal.replenish(0));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> normal.replenish(-5));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> normal.replenish(StockBalanceAggregate.MAX_QUANTITY_PER_OP + 1));
        assertAppCode(ResponseCode.STOCK_NOT_ENOUGH, () -> normal.reserve(7));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> normal.release(5));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> normal.consume(5));
        assertEquals(10L, normal.getOnHand());
        assertEquals(4L, normal.getReserved());
        assertEquals(6L, normal.available());

        // 2. InventoryServiceImpl 拒绝空白/控制字符幂等键、拒绝跨商户/跨门店补货伪造、幂等重放不重复加库存。
        InMemoryLockingInventoryRepo repo = new InMemoryLockingInventoryRepo();
        repo.seed(MERCHANT_A, STORE_A, "sku-1", 20L, 5L);
        var service = new InventoryServiceImpl(repo, mock(IInventoryQueryRepository.class));

        for (String badKey : Arrays.asList(null, "", "   ", "req\r\n", "req\0key", "req\u0085key", "a".repeat(65))) {
            assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.replenish(MERCHANT_A, STORE_A, "sku-1", 10, badKey));
        }
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> service.replenish(MERCHANT_B, STORE_A, "sku-1", 10, "spoof-key"));
        assertAppCode(ResponseCode.NOT_FOUND, () -> service.replenish(MERCHANT_A, STORE_B, "sku-1", 10, "wrong-store-key"));

        // 首次补货 + 相同幂等键同数量重放（不重复加库存）+ 同键异数量冲突。
        service.replenish(MERCHANT_A, STORE_A, "sku-1", 15, "restock-key-1");
        assertEquals(35L, repo.snapshot(STORE_A, "sku-1").onHand());
        assertEquals(1, repo.movementCount());

        service.replenish(MERCHANT_A, STORE_A, "sku-1", 15, "restock-key-1");
        assertEquals(35L, repo.snapshot(STORE_A, "sku-1").onHand(), "幂等重放不得重复增加库存");
        assertEquals(1, repo.movementCount(), "幂等重放不得写入重复库存流水");

        assertAppCode(ResponseCode.REQUEST_CONFLICT, () -> service.replenish(MERCHANT_A, STORE_A, "sku-1", 16, "restock-key-1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.replenish(MERCHANT_A, STORE_A, "sku-1", -5, "restock-key-1"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            service.replenish(MERCHANT_A, STORE_A, "sku-1", StockBalanceAggregate.MAX_QUANTITY_PER_OP + 1, "restock-key-1")
        );
        assertEquals(35L, repo.snapshot(STORE_A, "sku-1").onHand());

        // 接近上限的大额补货通过 Service 路径也被拦截为 ILLEGAL_PARAMETER（绝不泄漏 ArithmeticException）。
        repo.seed(MERCHANT_A, STORE_A, "sku-cap", StockBalanceAggregate.MAX_ON_HAND - 2L, 0L);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> service.replenish(MERCHANT_A, STORE_A, "sku-cap", 5, "overflow-key"));
        assertEquals(StockBalanceAggregate.MAX_ON_HAND - 2L, repo.snapshot(STORE_A, "sku-cap").onHand());

        // finish 遇到混合损坏预占（RESERVED + CONSUMED）时必须在加任何库存行锁之前快速失败。
        var mockInvRepo = mock(IInventoryRepository.class);
        when(mockInvRepo.reservations("corrupt-order")).thenReturn(
            List.of(new ReservationVO("corrupt-order", STORE_A, "sku-a", 1, "RESERVED"), new ReservationVO("corrupt-order", STORE_A, "sku-b", 1, "CONSUMED"))
        );
        var failFastService = new InventoryServiceImpl(mockInvRepo, mock(IInventoryQueryRepository.class));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> failFastService.release("corrupt-order"));
        verify(mockInvRepo, never()).stock(anyString(), anyString(), anyBoolean());
    }

    @Test
    void controllersEnforceAuthBeforeBodyAndNeverEchoUnexpectedStackTraces() throws Exception {
        var catalogController = new CatalogController();
        var catalogCase = mock(ICatalogCase.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var redisHub = mock(ICampusRedisPort.class);
        ReflectionTestUtils.setField(catalogController, "catalogCase", catalogCase);
        ReflectionTestUtils.setField(catalogController, "catalogQuery", catalogQuery);
        ReflectionTestUtils.setField(catalogController, "redisHub", redisHub);

        var inventoryController = new InventoryController();
        ReflectionTestUtils.setField(inventoryController, "catalogCase", catalogCase);
        ReflectionTestUtils.setField(inventoryController, "catalogQuery", catalogQuery);

        ObjectMapper mapper = new ObjectMapper();
        MockMvc mvc = MockMvcBuilders.standaloneSetup(catalogController, inventoryController)
            .setControllerAdvice(new GlobalApiExceptionHandler(mapper))
            .build();

        // 未登录访问写接口与管理接口先返回 HTTP 401 + AUTH_UNAUTHENTICATED，即使请求体为空对象。
        for (var req : List.of(
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/products", MERCHANT_A),
            MockMvcRequestBuilders.put("/api/v1/merchants/{merchantId}/products/{productId}", MERCHANT_A, "p-1"),
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/products/{productId}/skus", MERCHANT_A, "p-1"),
            MockMvcRequestBuilders.put("/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/price", MERCHANT_A, "p-1", "s-1"),
            MockMvcRequestBuilders.put("/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/status", MERCHANT_A, "p-1", "s-1"),
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/products/{productId}/publish", MERCHANT_A, "p-1"),
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/images", MERCHANT_A),
            MockMvcRequestBuilders.post("/api/v1/admin/products/{productId}/unpublish", "p-1"),
            MockMvcRequestBuilders.post("/api/v1/admin/categories")
        )) {
            mvc.perform(req.contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(MockMvcResultMatchers.status().isUnauthorized())
                .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        }

        // 查询校验失败时不得将非法/带控制字符的搜索词写入 Redis 热词榜，并返回 HTTP 400 + 0002。
        when(catalogQuery.publicPage(isNull(), eq("bad\nquery"), isNull(), isNull(), isNull(), eq(1), eq(20), eq("NEWEST"))).thenThrow(
            new AppException(ResponseCode.ILLEGAL_PARAMETER)
        );
        mvc.perform(MockMvcRequestBuilders.get("/api/v1/products/page").param("q", "bad\nquery"))
            .andExpect(MockMvcResultMatchers.status().isBadRequest())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        verifyNoInteractions(redisHub);

        // InventoryController 同样在校验请求体前先校验登录态，且由 GlobalApiExceptionHandler 映射业务异常与未知运行时异常、绝不回显内部敏感堆栈。
        mvc.perform(
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/stocks/{skuId}/replenish", MERCHANT_A, "sku-a")
                .header("Idempotency-Key", "k-anon")
                .contentType(MediaType.APPLICATION_JSON)
                .content("{}")
        )
            .andExpect(MockMvcResultMatchers.status().isUnauthorized())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        Principal actor = () -> "user-1";

        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(catalogCase).replenishStock("user-1", MERCHANT_B, "sku-a", 10, "k-1");
        mvc.perform(
            MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/stocks/{skuId}/replenish", MERCHANT_B, "sku-a")
                .principal(actor)
                .header("Idempotency-Key", "k-1")
                .contentType(MediaType.APPLICATION_JSON)
                .content(mapper.writeValueAsString(ReplenishRequestDTO.builder().quantity(10).build()))
        )
            .andExpect(MockMvcResultMatchers.status().isForbidden())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));

        doThrow(new IllegalStateException("SECRET_DB_PASSWORD_LEAK_TOKEN")).when(catalogCase).replenishStock("user-1", MERCHANT_A, "sku-a", 10, "k-err");
        String invBody = mvc
            .perform(
                MockMvcRequestBuilders.post("/api/v1/merchants/{merchantId}/stocks/{skuId}/replenish", MERCHANT_A, "sku-a")
                    .principal(actor)
                    .header("Idempotency-Key", "k-err")
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(mapper.writeValueAsString(ReplenishRequestDTO.builder().quantity(10).build()))
            )
            .andExpect(MockMvcResultMatchers.status().isInternalServerError())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.UN_ERROR.getCode()))
            .andReturn()
            .getResponse()
            .getContentAsString();
        assertFalse(invBody.contains("SECRET_DB_PASSWORD_LEAK_TOKEN"));
        assertFalse(invBody.contains("IllegalStateException"));

        // CatalogController 同样屏蔽内部未预期异常正文。
        doThrow(new IllegalStateException("SECRET_CATALOG_INTERNAL_STACK")).when(catalogCase).changeSkuPrice("user-1", MERCHANT_A, "p-1", "sku-1", 500L, 0L);
        String catBody = mvc
            .perform(
                MockMvcRequestBuilders.put("/api/v1/merchants/{merchantId}/products/{productId}/skus/{skuId}/price", MERCHANT_A, "p-1", "sku-1")
                    .principal(actor)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(mapper.writeValueAsString(PriceRequestDTO.builder().priceCent(500L).expectedVersion(0L).build()))
            )
            .andExpect(MockMvcResultMatchers.status().isInternalServerError())
            .andExpect(MockMvcResultMatchers.jsonPath("$.code").value(ResponseCode.UN_ERROR.getCode()))
            .andReturn()
            .getResponse()
            .getContentAsString();
        assertFalse(catBody.contains("SECRET_CATALOG_INTERNAL_STACK"));
    }

    @Test
    @Timeout(20)
    void concurrentReversedMultiSkuReserveReleaseConsumeAndRestockIsDeadlockFreeAndConservesStock() throws Exception {
        InMemoryLockingInventoryRepo repo = new InMemoryLockingInventoryRepo();
        long initialStock = 60L;
        List<String> skus = List.of("sku-a", "sku-b", "sku-c");
        for (String sku : skus) {
            repo.seed(MERCHANT_A, STORE_A, sku, initialStock, 0L);
        }
        var service = new InventoryServiceImpl(repo, mock(IInventoryQueryRepository.class));

        // 预先创建若干跨三 SKU 预占订单，用于和并发逆序预占、补货同时进行释放与核销。
        int preReservedOrders = 12;
        for (int i = 0; i < preReservedOrders; i++) {
            String orderId = "pre-order-" + i;
            repo.inTx(() ->
                service.reserve(
                    orderId,
                    MERCHANT_A,
                    STORE_A,
                    List.of(new SkuQuantityVO("sku-c", 2), new SkuQuantityVO("sku-a", 2), new SkuQuantityVO("sku-b", 2))
                )
            );
        }
        // 确认初始状态：每 SKU onHand=60, reserved=24, available=36。
        for (String sku : skus) {
            StockVO s = repo.snapshot(STORE_A, sku);
            assertEquals(60L, s.onHand());
            assertEquals(24L, s.reserved());
        }

        // 18 个并发线程：6 个逆序/乱序多 SKU 预占、6 个释放(仓储故意逆序返回)、6 个核销(仓储故意逆序返回)、
        // 再加 6 个并发补货（含相同幂等键并发重放，验证不会重复加库存）+ 4 个逆序批量锁读。
        int reserveWorkers = 6;
        int releaseWorkers = 6;
        int consumeWorkers = 6;
        int restockWorkers = 6;
        int lockReadWorkers = 4;
        int totalThreads = reserveWorkers + releaseWorkers + consumeWorkers + restockWorkers + lockReadWorkers;

        ExecutorService pool = Executors.newFixedThreadPool(totalThreads);
        CountDownLatch ready = new CountDownLatch(totalThreads);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();
        List<List<String>> allLockTraces = Collections.synchronizedList(new ArrayList<>());
        AtomicLong reservedUnitsPerSku = new AtomicLong(preReservedOrders * 2L);
        AtomicLong releasedUnitsPerSku = new AtomicLong();
        AtomicLong consumedUnitsPerSku = new AtomicLong();
        AtomicInteger replaySucceeded = new AtomicInteger();

        try {
            // A. 逆序与交错多 SKU 预占（每次每 SKU 预占 3 件）
            for (int i = 0; i < reserveWorkers; i++) {
                final int idx = i;
                final List<SkuQuantityVO> items = switch (idx % 3) {
                    case 0 -> List.of(new SkuQuantityVO("sku-c", 3), new SkuQuantityVO("sku-b", 3), new SkuQuantityVO("sku-a", 3));
                    case 1 -> List.of(new SkuQuantityVO("sku-b", 3), new SkuQuantityVO("sku-a", 3), new SkuQuantityVO("sku-c", 3));
                    default -> List.of(new SkuQuantityVO("sku-a", 3), new SkuQuantityVO("sku-c", 3), new SkuQuantityVO("sku-b", 3));
                };
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = repo.captureLocks(() -> repo.inTx(() -> service.reserve("live-order-" + idx, MERCHANT_A, STORE_A, items)));
                        allLockTraces.add(trace);
                        reservedUnitsPerSku.addAndGet(3L);
                        return null;
                    })
                );
            }

            // B. 并发释放 pre-order-0..5（仓储刻意按 sku-c, sku-b, sku-a 逆序返回预占行）
            for (int i = 0; i < releaseWorkers; i++) {
                final String orderId = "pre-order-" + i;
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = repo.captureLocks(() -> repo.inTx(() -> service.release(orderId)));
                        allLockTraces.add(trace);
                        releasedUnitsPerSku.addAndGet(2L);
                        return null;
                    })
                );
            }

            // C. 并发核销 pre-order-6..11（仓储刻意按 sku-c, sku-b, sku-a 逆序返回预占行）
            for (int i = 0; i < consumeWorkers; i++) {
                final String orderId = "pre-order-" + (releaseWorkers + i);
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = repo.captureLocks(() -> repo.inTx(() -> service.consume(orderId)));
                        allLockTraces.add(trace);
                        consumedUnitsPerSku.addAndGet(2L);
                        return null;
                    })
                );
            }

            // D. 并发补货：每 SKU 分配 2 个线程使用相同幂等键并发重放 (+10 件)，最终每个 SKU 只能精确增加 10 件！
            for (int i = 0; i < restockWorkers; i++) {
                final String sku = skus.get(i % skus.size());
                final String sharedKey = "concurrent-restock-" + sku;
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        repo.inTx(() -> service.replenish(MERCHANT_A, STORE_A, sku, 10, sharedKey));
                        replaySucceeded.incrementAndGet();
                        return null;
                    })
                );
            }

            // E. 并发逆序 stocksForProductWrite / stocksForConfirmation 批量锁读
            for (int i = 0; i < lockReadWorkers; i++) {
                final boolean confirmation = i % 2 == 0;
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        assertTrue(start.await(5, TimeUnit.SECONDS));
                        List<String> trace = repo.captureLocks(() ->
                            repo.inTx(() -> {
                                if (confirmation) {
                                    service.stocksForConfirmation(List.of("sku-c", "sku-a", "sku-b", "sku-a"));
                                } else {
                                    service.stocksForProductWrite(List.of("sku-b", "sku-c", "sku-a"));
                                }
                            })
                        );
                        allLockTraces.add(trace);
                        return null;
                    })
                );
            }

            assertTrue(ready.await(5, TimeUnit.SECONDS));
            start.countDown();
            for (Future<?> future : futures) {
                future.get(15, TimeUnit.SECONDS);
            }
        } finally {
            pool.shutdownNow();
        }

        // 1. 所有多 SKU 操作均按严格升序 [sku-a, sku-b, sku-c] 加锁，彻底消除 AB-BA 死锁可能。
        assertEquals(reserveWorkers + releaseWorkers + consumeWorkers + lockReadWorkers, allLockTraces.size());
        for (List<String> trace : allLockTraces) {
            assertEquals(skus, trace, "所有多 SKU 加锁路径必须严格按 skuId 升序获取行锁");
        }

        // 2. 6 个并发重复补货重放全部幂等成功，且每 SKU 仅增加一次 +10。
        assertEquals(restockWorkers, replaySucceeded.get());

        // 3. 精确库存守恒不变量：available + reserved == onHand == initial + uniqueRestock - consumed。
        long expectedOnHand = initialStock + 10L - consumedUnitsPerSku.get();
        long expectedReserved = reservedUnitsPerSku.get() - releasedUnitsPerSku.get() - consumedUnitsPerSku.get();
        long expectedAvailable = expectedOnHand - expectedReserved;
        assertEquals(58L, expectedOnHand);
        assertEquals(18L, expectedReserved);
        assertEquals(40L, expectedAvailable);

        for (String sku : skus) {
            StockVO finalStock = repo.snapshot(STORE_A, sku);
            long available = finalStock.onHand() - finalStock.reserved();
            assertEquals(expectedOnHand, finalStock.onHand(), sku + " 实物库存守恒失败");
            assertEquals(expectedReserved, finalStock.reserved(), sku + " 预占库存守恒失败");
            assertEquals(expectedAvailable, available, sku + " 可售库存守恒失败");
            assertEquals(finalStock.onHand(), available + finalStock.reserved(), "available + reserved == total 不变量必须成立");
            assertTrue(finalStock.reserved() >= 0L && available >= 0L);
        }
    }

    /**
     * 带按行加锁（ReentrantLock）、事务提交/回滚与锁序追踪的内存库存仓储替身。
     * 刻意逆序返回 reservations(order)，用于验证领域层在任何仓储返回顺序下仍坚持升序加锁。
     */
    private static final class InMemoryLockingInventoryRepo implements IInventoryRepository {

        private final ConcurrentHashMap<String, ReentrantLock> rowLocks = new ConcurrentHashMap<>();
        private final Map<String, StockVO> committedStocks = new HashMap<>();
        private final Map<String, ReservationVO> committedReservations = new HashMap<>();
        private final Map<String, Integer> committedReplenishKeys = new HashMap<>();
        private final List<StockMovementVO> committedMovements = new ArrayList<>();
        private final ThreadLocal<TxContext> activeTx = new ThreadLocal<>();
        private final ThreadLocal<List<String>> lockTrace = new ThreadLocal<>();

        private static final class TxContext {

            final List<ReentrantLock> heldLocks = new ArrayList<>();
            final Map<String, StockVO> stagedStocks = new HashMap<>();
            final Map<String, ReservationVO> stagedReservations = new HashMap<>();
            final Map<String, Integer> stagedReplenishKeys = new HashMap<>();
            final List<StockMovementVO> stagedMovements = new ArrayList<>();
        }

        synchronized void seed(String merchantId, String storeId, String skuId, long onHand, long reserved) {
            committedStocks.put(stockKey(storeId, skuId), new StockVO(merchantId, storeId, skuId, onHand, reserved, 0L));
        }

        synchronized StockVO snapshot(String storeId, String skuId) {
            return committedStocks.get(stockKey(storeId, skuId));
        }

        synchronized int movementCount() {
            return committedMovements.size();
        }

        List<String> captureLocks(Runnable action) {
            List<String> trace = new ArrayList<>();
            lockTrace.set(trace);
            try {
                action.run();
                return List.copyOf(trace);
            } finally {
                lockTrace.remove();
            }
        }

        void inTx(Runnable action) {
            inTx(() -> {
                action.run();
                return null;
            });
        }

        <T> T inTx(Supplier<T> action) {
            TxContext tx = new TxContext();
            activeTx.set(tx);
            try {
                T result = action.get();
                synchronized (this) {
                    committedStocks.putAll(tx.stagedStocks);
                    committedReservations.putAll(tx.stagedReservations);
                    committedReplenishKeys.putAll(tx.stagedReplenishKeys);
                    committedMovements.addAll(tx.stagedMovements);
                }
                return result;
            } finally {
                activeTx.remove();
                for (int i = tx.heldLocks.size() - 1; i >= 0; i--) {
                    tx.heldLocks.get(i).unlock();
                }
            }
        }

        private void acquireStockLock(String skuId) {
            List<String> trace = lockTrace.get();
            if (trace != null) trace.add(skuId);
            TxContext tx = activeTx.get();
            if (tx == null) return;
            ReentrantLock lock = rowLocks.computeIfAbsent(skuId, k -> new ReentrantLock(true));
            if (!lock.isHeldByCurrentThread()) {
                lock.lock();
                tx.heldLocks.add(lock);
            }
        }

        private static String stockKey(String storeId, String skuId) {
            return storeId + "::" + skuId;
        }

        private static String resKey(String orderId, String skuId) {
            return orderId + "::" + skuId;
        }

        private static String movKey(String storeId, String skuId, String type, String key) {
            return storeId + "::" + skuId + "::" + type + "::" + key;
        }

        @Override
        public synchronized long countMovements(String merchant) {
            return committedMovements.size();
        }

        @Override
        public void initialize(String merchant, String store, String sku) {
            acquireStockLock(sku);
            String key = stockKey(store, sku);
            TxContext tx = activeTx.get();
            synchronized (this) {
                if (!committedStocks.containsKey(key) && (tx == null || !tx.stagedStocks.containsKey(key))) {
                    StockVO fresh = new StockVO(merchant, store, sku, 0L, 0L, 0L);
                    if (tx != null) tx.stagedStocks.put(key, fresh);
                    else committedStocks.put(key, fresh);
                }
            }
        }

        @Override
        public StockVO stock(String store, String sku, boolean lock) {
            if (lock) acquireStockLock(sku);
            TxContext tx = activeTx.get();
            String key = stockKey(store, sku);
            if (tx != null && tx.stagedStocks.containsKey(key)) return tx.stagedStocks.get(key);
            synchronized (this) {
                return committedStocks.get(key);
            }
        }

        @Override
        public synchronized List<StockVO> stocks(List<String> skus) {
            List<StockVO> result = new ArrayList<>();
            for (String sku : skus) {
                StockVO found = committedStocks.get(stockKey(STORE_A, sku));
                if (found != null) result.add(found);
            }
            return result;
        }

        @Override
        public List<StockVO> stocksForUpdate(List<String> skus) {
            List<StockVO> result = new ArrayList<>();
            for (String sku : skus) {
                StockVO s = stock(STORE_A, sku, true);
                if (s != null) result.add(s);
            }
            return result;
        }

        @Override
        public void save(StockVO stock) {
            StockVO next = new StockVO(stock.merchantId(), stock.storeId(), stock.skuId(), stock.onHand(), stock.reserved(), stock.version() + 1L);
            TxContext tx = activeTx.get();
            if (tx != null) tx.stagedStocks.put(stockKey(stock.storeId(), stock.skuId()), next);
            else synchronized (this) {
                committedStocks.put(stockKey(stock.storeId(), stock.skuId()), next);
            }
        }

        @Override
        public ReservationVO reservation(String order, String sku) {
            TxContext tx = activeTx.get();
            String key = resKey(order, sku);
            if (tx != null && tx.stagedReservations.containsKey(key)) return tx.stagedReservations.get(key);
            synchronized (this) {
                return committedReservations.get(key);
            }
        }

        @Override
        public List<ReservationVO> reservations(String order) {
            Map<String, ReservationVO> merged = new HashMap<>();
            synchronized (this) {
                for (ReservationVO r : committedReservations.values()) {
                    if (order.equals(r.orderId())) merged.put(r.skuId(), r);
                }
            }
            TxContext tx = activeTx.get();
            if (tx != null) {
                for (ReservationVO r : tx.stagedReservations.values()) {
                    if (order.equals(r.orderId())) merged.put(r.skuId(), r);
                }
            }
            // 刻意按 skuId 降序返回，考验 InventoryServiceImpl.finish 的升序重排加锁逻辑。
            List<ReservationVO> reversed = new ArrayList<>(merged.values());
            reversed.sort(Comparator.comparing(ReservationVO::skuId).reversed());
            return reversed;
        }

        @Override
        public void reserve(ReservationVO reservation) {
            TxContext tx = activeTx.get();
            String key = resKey(reservation.orderId(), reservation.skuId());
            if (tx != null) tx.stagedReservations.put(key, reservation);
            else synchronized (this) {
                committedReservations.put(key, reservation);
            }
        }

        @Override
        public void transition(String order, String sku, String status) {
            ReservationVO current = reservation(order, sku);
            if (current == null) throw new AppException(ResponseCode.STATE_CONFLICT);
            ReservationVO updated = new ReservationVO(current.orderId(), current.storeId(), current.skuId(), current.quantity(), status);
            reserve(updated);
        }

        @Override
        public Integer movementQuantity(String store, String sku, String type, String key) {
            String mk = movKey(store, sku, type, key);
            TxContext tx = activeTx.get();
            if (tx != null && tx.stagedReplenishKeys.containsKey(mk)) return tx.stagedReplenishKeys.get(mk);
            synchronized (this) {
                return committedReplenishKeys.get(mk);
            }
        }

        @Override
        public void movement(StockVO stock, String type, int quantity, String key) {
            String mk = movKey(stock.storeId(), stock.skuId(), type, key);
            StockMovementVO row = new StockMovementVO(UUID.randomUUID().toString(), stock.skuId(), type, quantity, key, Instant.now());
            TxContext tx = activeTx.get();
            if (tx != null) {
                tx.stagedReplenishKeys.put(mk, quantity);
                tx.stagedMovements.add(row);
            } else synchronized (this) {
                committedReplenishKeys.put(mk, quantity);
                committedMovements.add(row);
            }
        }

        @Override
        public synchronized List<StockMovementVO> movements(String merchant, int offset, int size) {
            return List.copyOf(committedMovements);
        }
    }
}
