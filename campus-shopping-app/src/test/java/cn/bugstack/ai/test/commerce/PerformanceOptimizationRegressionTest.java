package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.impl.CatalogQueryCaseImpl;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryCaseImpl;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.trigger.http.AccountStatusFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.logout.LogoutHandler;
import org.springframework.test.util.ReflectionTestUtils;

/** 性能优化回归保护：确保单次批量水化、避免多余 COUNT/查库以及静态资源免回查 iam_user 的同时保持业务与安全语义不变。 */
class PerformanceOptimizationRegressionTest {

    @AfterEach
    void clearSecurityContext() {
        SecurityContextHolder.clearContext();
    }

    private ProductAggregate product(String id, String merchantId) {
        return new ProductAggregate(
            id,
            merchantId,
            "store-1",
            "商品-" + id,
            "描述",
            "drink",
            "",
            "PUBLISHED",
            0,
            List.of(new ProductSkuEntity("sku-" + id, "500ml", 500, "ACTIVE", 0))
        );
    }

    private ProductReadModel readModel(String id, String merchantId) {
        return ProductReadModel.from(
            product(id, merchantId),
            "校园门店",
            Map.of("sku-" + id, new StockVO(merchantId, "store-1", "sku-" + id, 10L, 0L, 0L)),
            List.of()
        );
    }

    private MerchantVO merchant(String id) {
        return new MerchantVO(id, null, "校园门店", "饮品", "ACTIVE", "store-1", "一食堂店", "学一食堂", "", "", "");
    }

    @Test
    void discoveryHomeHydratesAllSectionsInSingleBatchAndPreservesSectionOrder() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);
        var redis = mock(ICampusRedisPort.class);

        when(redis.topHotKeywords(10)).thenReturn(List.of("乌龙茶"));
        when(catalogRead.hotProductIds()).thenReturn(List.of("p1", "p2"));
        when(catalogRead.favoriteProductIds("u1", 100)).thenReturn(List.of("p2"));
        when(redis.recentFootprintProductIds("u1", 8)).thenReturn(List.of("p2", "p3"));
        when(catalogRead.homeRecommendationIds("u1", List.of("p2", "p3"))).thenReturn(List.of("p4", "p1"));
        when(catalogQuery.publicByIds(List.of("p1", "p2", "p3", "p4"))).thenReturn(
            List.of(readModel("p1", "m1"), readModel("p2", "m1"), readModel("p3", "m1"), readModel("p4", "m1"))
        );

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access);
        ReflectionTestUtils.setField(useCase, "redisHub", redis);

        var snapshot = useCase.home("u1");

        assertEquals(
            List.of("p1", "p2"),
            snapshot
                .hotProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p2", "p3"),
            snapshot
                .recentProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        assertEquals(
            List.of("p4", "p1"),
            snapshot
                .recommendedProducts()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogQuery, times(1)).publicByIds(List.of("p1", "p2", "p3", "p4"));
    }

    @Test
    void discoveryRecommendationsAvoidsWastedCountQuery() {
        var catalogRead = mock(ICatalogReadService.class);
        var catalogQuery = mock(ICatalogQueryCase.class);
        var accounts = mock(IUserAccountService.class);
        var access = mock(IAccessService.class);

        when(catalogQuery.detail("p1")).thenReturn(readModel("p1", "m1"));
        when(catalogQuery.publicByIds(List.of())).thenReturn(List.of());
        when(catalogQuery.publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC")).thenReturn(
            List.of(readModel("p1", "m1"), readModel("p2", "m1"))
        );

        var useCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access);
        var snap = useCase.recommendations("p1");

        assertEquals(
            List.of("p2"),
            snap
                .sameStoreHot()
                .stream()
                .map(m -> m.product().getId())
                .toList()
        );
        verify(catalogQuery, times(1)).publicProductsSorted("m1", "", null, null, null, 1, 7, "SALES_DESC");
        verify(catalogQuery, never()).publicPage(any(), any(), any(), any(), any(), anyInt(), anyInt(), any());
    }

    @Test
    void productDetailReusesCheckedMerchantAndStockPageChecksPermissionOnce() {
        var catalogRead = mock(ICatalogReadService.class);
        var inventory = mock(IInventoryService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var images = mock(IProductImageRepository.class);
        var query = new CatalogQueryCaseImpl(catalogRead, inventory, merchants, access, images);

        var p = product("p1", "m1");
        when(catalogRead.findForDisplay("p1")).thenReturn(p);
        when(merchants.find("m1")).thenReturn(merchant("m1"));
        when(inventory.stocks(List.of("sku-p1"))).thenReturn(List.of(new StockVO("m1", "store-1", "sku-p1", 10, 2, 0)));
        when(images.findAll(List.of("p1"))).thenReturn(Map.of());

        var detail = query.detail("p1");
        assertEquals("校园门店", detail.merchantName());
        verify(merchants, times(1)).find("m1");
        verify(merchants, never()).findAll(anyList());

        when(inventory.list("m1", 1, 20, "")).thenReturn(List.of(new StockVO("m1", "store-1", "sku-p1", 10, 2, 0)));
        when(catalogRead.offers(List.of("sku-p1"))).thenReturn(List.of());
        when(inventory.countStocks("m1", "")).thenReturn(1L);

        query.stockPage("u1", "m1", 1, 20, "");
        verify(access, times(1)).requirePermission("u1", "m1", "stock.read");
    }

    @Test
    void accountStatusFilterSkipsPublicStaticAssetsButEnforcesApiAndPageEntry() throws Exception {
        var accountService = mock(IUserAccountService.class);
        var logoutHandler = mock(LogoutHandler.class);
        var filter = new AccountStatusFilter(accountService, logoutHandler, new ObjectMapper());
        SecurityContextHolder.getContext().setAuthentication(new UsernamePasswordAuthenticationToken("u1", "n/a", List.of()));

        for (String staticPath : List.of("/ui.bundle.js", "/src/styles/app.css", "/images/prod-oolong-tea.jpg", "/media/a.png")) {
            var req = new MockHttpServletRequest("GET", staticPath);
            var res = new MockHttpServletResponse();
            var chain = mock(FilterChain.class);
            filter.doFilter(req, res, chain);
            verify(chain, times(1)).doFilter(req, res);
        }
        verify(accountService, never()).requireActive(anyString());

        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accountService).requireActive("u1");
        var apiReq = new MockHttpServletRequest("GET", "/api/v1/orders/mine");
        var apiRes = new MockHttpServletResponse();
        var apiChain = mock(FilterChain.class);
        filter.doFilter(apiReq, apiRes, apiChain);

        assertEquals(403, apiRes.getStatus());
        verify(accountService, times(1)).requireActive("u1");
        verify(apiChain, never()).doFilter(any(), any());
    }
}
