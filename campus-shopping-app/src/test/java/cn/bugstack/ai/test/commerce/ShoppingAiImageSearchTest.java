package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.model.ProductPage;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.ProductSnapshot;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiImageSearchVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.trigger.http.RequestBodyLimitFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;

/** 多模态以图搜商品用例与 3MB 请求体白名单门禁单测。 */
class ShoppingAiImageSearchTest {

    private static final byte[] TINY_PNG = Base64.getDecoder().decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    );

    @Test
    void imageSearchRouteReceivesUploadBodyLimitAndRejectsTraversal() {
        MockHttpServletRequest valid = new MockHttpServletRequest("POST", "/api/v1/ai/image-search");
        assertEquals(RequestBodyLimitFilter.MAX_BODY_BYTES, RequestBodyLimitFilter.resolveMaxBodyBytes(valid));

        MockHttpServletRequest getReq = new MockHttpServletRequest("GET", "/api/v1/ai/image-search");
        assertEquals(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, RequestBodyLimitFilter.resolveMaxBodyBytes(getReq));

        MockHttpServletRequest traversal = new MockHttpServletRequest("POST", "/api/v1/ai/../ai/image-search");
        assertEquals(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, RequestBodyLimitFilter.resolveMaxBodyBytes(traversal));
    }

    @Test
    void imageSearchRejectsNonImageBytesBeforeCallingAiEngine() throws Exception {
        IAiEnginePort engine = mock(IAiEnginePort.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        ShoppingAiCaseImpl useCase = newUseCase(engine, accounts, mock(ICatalogQueryCase.class));

        AppException err = assertThrows(AppException.class, () ->
            useCase.imageSearch("u-1", "fake.png", "image/png", "not-an-image".getBytes(StandardCharsets.UTF_8), "", null, 6)
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), err.getCode());
        verifyNoInteractions(engine);
    }

    @Test
    void imageSearchHydratesRankedPublishedProductsFromMySqlAndDropsUnpublished() throws Exception {
        IAiEnginePort engine = mock(IAiEnginePort.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        ICatalogQueryCase catalogQuery = mock(ICatalogQueryCase.class);
        ShoppingAiCaseImpl useCase = newUseCase(engine, accounts, catalogQuery);

        ProductReadModel tea = product("prod-tea", "m-1", "无糖原叶乌龙茶", "drink", "PUBLISHED", "sku-1", 600L, 18L);
        ProductReadModel draft = product("prod-draft", "m-1", "已下架饮品", "drink", "UNPUBLISHED", "sku-2", 500L, 5L);

        when(catalogQuery.publicPage(null, "", null, null, null, 1, 200, "STOCK_DESC")).thenReturn(new ProductPage(List.of(tea), 1L));
        when(engine.imageSearch(eq("tea.png"), eq("image/png"), any(), eq("要无糖"), anyList(), eq(6))).thenReturn(
            new AiImageSearchVO("VISION_LLM", "无糖乌龙茶", "drink", List.of("乌龙茶", "无糖"), "瓶装无糖乌龙茶", List.of("prod-draft", "prod-tea"), "")
        );
        when(catalogQuery.publicByIds(List.of("prod-draft", "prod-tea"))).thenReturn(List.of(draft, tea));

        var result = useCase.imageSearch("u-1", "tea.png", "image/png", TINY_PNG, "要无糖", null, 6);
        assertEquals("VISION_LLM", result.mode());
        assertEquals("无糖乌龙茶", result.recognizedName());
        assertEquals(1, result.products().size());
        assertEquals("prod-tea", result.products().get(0).product().id());
    }

    private static ShoppingAiCaseImpl newUseCase(IAiEnginePort engine, IUserAccountService accounts, ICatalogQueryCase catalogQuery) throws Exception {
        ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
            mock(IConversationService.class),
            mock(IProposalService.class),
            engine,
            mock(IKnowledgeCase.class),
            mock(ICatalogService.class),
            mock(IInventoryService.class),
            accounts,
            Clock.systemUTC(),
            mock(IConversationTurnCase.class),
            mock(IProposalConfirmationCase.class),
            new KnowledgeEgressPolicy("", "")
        );
        Field f = ShoppingAiCaseImpl.class.getDeclaredField("catalogQuery");
        f.setAccessible(true);
        f.set(useCase, catalogQuery);
        return useCase;
    }

    private static ProductReadModel product(
        String id,
        String merchantId,
        String title,
        String category,
        String status,
        String skuId,
        long priceCent,
        long avail
    ) {
        ProductSkuEntity sku = new ProductSkuEntity(skuId, "500ml", priceCent, "ACTIVE", 1L);
        ProductSnapshot snap = new ProductSnapshot(id, merchantId, "s-1", title, "校园现货", category, "", status, 1L, List.of(sku));
        return new ProductReadModel(snap, "北苑便利仓", "北苑仓", "北苑三号楼", Map.of(skuId, avail), List.of());
    }
}
