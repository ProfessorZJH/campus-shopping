package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.DiscoveryHomeResponseDTO;
import cn.bugstack.ai.api.dto.ProductAttributesDTO;
import cn.bugstack.ai.api.dto.ProductRecommendationsResponseDTO;
import cn.bugstack.ai.api.dto.ProductRequestDTO;
import cn.bugstack.ai.api.dto.ProductResponseDTO;
import cn.bugstack.ai.api.dto.RecommendationReasonDTO;
import cn.bugstack.ai.api.dto.SkuRequestDTO;
import cn.bugstack.ai.cases.catalog.ICatalogQueryCase;
import cn.bugstack.ai.cases.catalog.impl.CatalogCaseImpl;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryCaseImpl;
import cn.bugstack.ai.cases.catalog.impl.DiscoveryRankingPolicy;
import cn.bugstack.ai.cases.catalog.impl.ProductVectorMutationSupport;
import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import cn.bugstack.ai.cases.catalog.model.ProductSnapshot;
import cn.bugstack.ai.cases.shoppingai.impl.CandidateResolver;
import cn.bugstack.ai.domain.catalog.adapter.port.IProductImageMediaPort;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogQueryRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.ICatalogRepository;
import cn.bugstack.ai.domain.catalog.adapter.repository.IProductImageRepository;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.model.valobj.CategoryVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.catalog.service.impl.CatalogServiceImpl;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiOfferVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageBlockVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorRuntimeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.domain.shoppingai.service.GenUiBlockHydrator;
import cn.bugstack.ai.infrastructure.dao.typehandler.JsonAttributesTypeHandler;
import cn.bugstack.ai.trigger.http.ApiViews;
import cn.bugstack.ai.trigger.http.CatalogController;
import cn.bugstack.ai.trigger.http.DiscoveryController;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.Types;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.apache.ibatis.type.JdbcType;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 3 Lane A 专项测试套件：
 * 1. 商品与 SKU 结构化属性白名单、枚举、长度、数值边界与控制字符校验；
 * 2. JsonAttributesTypeHandler 序列化与反序列化契约；
 * 3. CatalogController -> CatalogCase -> CatalogService -> ApiViews -> api_response_rules.py 全链路对齐；
 * 4. CandidateResolver (AiOfferVO.attributes)、GenUiBlockHydrator (compare_matrix) 与 VectorSyncCompensator (filter_meta_json + index_text + content_hash)；
 * 5. DiscoveryRankingPolicy 结构化 scenarios 时段亲和度、新品冷启动探索及可解释推荐理由生成。
 */
class Wave3StructuredAttributesAndDiscoveryTest {

    private static final ZoneId SHANGHAI = ZoneId.of("Asia/Shanghai");
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void productAndSkuStructuredAttributesEnforceCanonicalWhitelistsAndImmutability() {
        ProductAttributesVO attrs = new ProductAttributesVO(
            " Original ",
            "SUGAR_FREE",
            "high",
            List.of("dairy_free", "low_fat", "dairy_free"),
            List.of("study", "late_night"),
            List.of("refreshing", "portable"),
            List.of("0糖乌龙", "宿舍囤货", "0糖乌龙", "  "),
            " 三得利 "
        );
        assertEquals("original", attrs.flavor());
        assertEquals("sugar_free", attrs.sugarLevel());
        assertEquals("high", attrs.caffeine());
        assertEquals(List.of("dairy_free", "low_fat"), attrs.dietaryTags());
        assertEquals(List.of("study", "late_night"), attrs.scenarios());
        assertEquals(List.of("refreshing", "portable"), attrs.traits());
        assertEquals(List.of("0糖乌龙", "宿舍囤货"), attrs.tags());
        assertEquals("三得利", attrs.brand());
        assertThrows(UnsupportedOperationException.class, () -> attrs.scenarios().add("morning"));

        // 空串下拉项自动归一化为未设置 (null)
        ProductAttributesVO emptyFromBlanks = new ProductAttributesVO("  ", "", " ", List.of(), List.of(), List.of(), List.of(), "  ");
        assertTrue(emptyFromBlanks.isEmpty());
        assertEquals(Map.of(), emptyFromBlanks.toCanonicalMap());

        // 非法键、非法枚举、控制字符、超长品牌、超量/超长标签全部拒绝 (0002 ILLEGAL_PARAMETER)
        assertIllegal(() -> ProductAttributesVO.fromMap(Map.of("unknownKey", "x")));
        assertIllegal(() -> new ProductAttributesVO("extra_spicy", null, null, List.of(), List.of(), List.of(), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, "half_sugar", null, List.of(), List.of(), List.of(), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, null, "ultra", List.of(), List.of(), List.of(), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, null, null, List.of("keto"), List.of(), List.of(), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, null, null, List.of(), List.of("party"), List.of(), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of("luxury"), List.of(), null));
        assertIllegal(() -> new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of(), List.of("含换行\n标签"), null));
        assertIllegal(() ->
            new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of(), List.of("超过十六个字符的非常长商家自定义短标签"), null)
        );
        assertIllegal(() ->
            new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of(), List.of("t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"), null)
        );
        assertIllegal(() -> new ProductAttributesVO(null, null, null, List.of(), List.of(), List.of(), List.of(), "B".repeat(33)));

        // SKU 结构化规格属性校验
        SkuSpecAttributesVO skuSpec = SkuSpecAttributesVO.fromMap(
            Map.of("netVolumeMl", 500, "packCount", "6", "color", " 冰川白 ", "powerWatt", 18.5, "rechargeable", true, "unitLabel", "500ml*6")
        );
        assertEquals(500, skuSpec.netVolumeMl());
        assertEquals(6, skuSpec.packCount());
        assertEquals("冰川白", skuSpec.color());
        assertEquals(18.5d, skuSpec.powerWatt());
        assertEquals(Boolean.TRUE, skuSpec.rechargeable());
        assertEquals("500ml*6", skuSpec.unitLabel());

        Map<String, String> flat = ProductAttributesVO.flattenForOffer(attrs, skuSpec);
        assertEquals("sugar_free", flat.get("sugarLevel"));
        assertEquals("study,late_night", flat.get("scenarios"));
        assertEquals("500", flat.get("netVolumeMl"));
        assertEquals("18.5", flat.get("powerWatt"));
        assertEquals("true", flat.get("rechargeable"));

        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("hackedField", 1)));
        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("netVolumeMl", 0)));
        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("netWeightG", -10)));
        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("packCount", 1.5)));
        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("powerWatt", Double.NaN)));
        assertIllegal(() -> SkuSpecAttributesVO.fromMap(Map.of("color", "红\0色")));
    }

    @Test
    void jsonAttributesTypeHandlerSerializesCompactJsonAndHydratesNonNullValueObjects() throws Exception {
        JsonAttributesTypeHandler prodHandler = new JsonAttributesTypeHandler(ProductAttributesVO.class);
        JsonAttributesTypeHandler skuHandler = new JsonAttributesTypeHandler(SkuSpecAttributesVO.class);

        PreparedStatement ps = mock(PreparedStatement.class);
        prodHandler.setNonNullParameter(ps, 1, ProductAttributesVO.empty(), JdbcType.VARCHAR);
        verify(ps).setNull(1, Types.VARCHAR);

        ProductAttributesVO vo = new ProductAttributesVO(
            "savory",
            "low_sugar",
            null,
            List.of("non_fried"),
            List.of("late_night"),
            List.of("filling"),
            List.of("夜宵爆款"),
            "良品铺子"
        );
        ArgumentCaptor<String> jsonCaptor = ArgumentCaptor.forClass(String.class);
        prodHandler.setNonNullParameter(ps, 2, vo, JdbcType.VARCHAR);
        verify(ps).setString(eq(2), jsonCaptor.capture());
        String savedJson = jsonCaptor.getValue();
        assertFalse(savedJson.contains("null"), "持久化 JSON 不得包含 null 占位字段，确保 MySQL JSON_EXTRACT 缺失键返回 SQL NULL: " + savedJson);

        ResultSet rs = mock(ResultSet.class);
        when(rs.getString("attributes_json")).thenReturn(savedJson);
        when(rs.getString("empty_col")).thenReturn(null);
        ProductAttributesVO restored = (ProductAttributesVO) prodHandler.getNullableResult(rs, "attributes_json");
        assertEquals(vo, restored);
        assertEquals(ProductAttributesVO.empty(), prodHandler.getNullableResult(rs, "empty_col"));

        SkuSpecAttributesVO skuVo = SkuSpecAttributesVO.fromMap(Map.of("netWeightG", 120, "packCount", 1, "unitLabel", "120g/袋"));
        ArgumentCaptor<String> skuJsonCaptor = ArgumentCaptor.forClass(String.class);
        skuHandler.setNonNullParameter(ps, 3, skuVo, JdbcType.VARCHAR);
        verify(ps).setString(eq(3), skuJsonCaptor.capture());
        when(rs.getString("spec_attributes_json")).thenReturn(skuJsonCaptor.getValue());
        assertEquals(skuVo, skuHandler.getNullableResult(rs, "spec_attributes_json"));
        assertEquals(SkuSpecAttributesVO.empty(), skuHandler.getNullableResult(rs, "empty_col"));
    }

    @Test
    void catalogControllerCreateEditAddSkuAndVectorSyncPropagateStructuredAttributesAndRehashOnEdit() throws Exception {
        Map<String, ProductAggregate> dbProducts = new HashMap<>();
        ICatalogRepository catalogRepo = mock(ICatalogRepository.class);
        ICatalogQueryRepository queryRepo = mock(ICatalogQueryRepository.class);
        IProductImageRepository imageRepo = mock(IProductImageRepository.class);
        IProductImageMediaPort mediaPort = mock(IProductImageMediaPort.class);
        when(catalogRepo.categories()).thenReturn(List.of(new CategoryVO("drink", "饮品茶水", true)));
        when(catalogRepo.displayCategories()).thenReturn(List.of(new CategoryVO("drink", "饮品茶水", true)));
        doAnswer(inv -> {
            ProductAggregate p = inv.getArgument(0);
            dbProducts.put(p.getId(), p);
            return null;
        })
            .when(catalogRepo)
            .insert(any());
        doAnswer(inv -> {
            ProductAggregate p = inv.getArgument(0);
            dbProducts.put(
                p.getId(),
                new ProductAggregate(
                    p.getId(),
                    p.getMerchantId(),
                    p.getStoreId(),
                    p.getTitle(),
                    p.getDescription(),
                    p.getCategoryCode(),
                    p.getImageUrl(),
                    p.getStatus(),
                    p.getVersion() + 1,
                    p.getSkus(),
                    p.getAttributes(),
                    p.getCreatedAt()
                )
            );
            return null;
        })
            .when(catalogRepo)
            .save(any());
        when(catalogRepo.find(anyString(), anyBoolean())).thenAnswer(inv -> dbProducts.get(inv.getArgument(0)));
        when(imageRepo.findAll(anyString())).thenReturn(List.of());
        when(imageRepo.findAllForUpdate(anyString())).thenReturn(List.of());

        CatalogServiceImpl catalogService = new CatalogServiceImpl(catalogRepo, queryRepo, imageRepo, mediaPort);
        IInventoryService inventory = mock(IInventoryService.class);
        when(inventory.stocksForProductWrite(anyList())).thenAnswer(inv -> {
            List<String> ids = inv.getArgument(0);
            return ids
                .stream()
                .map(id -> new StockVO("m-1", "s-1", id, 20L, 0L, 1L))
                .toList();
        });
        IMerchantService merchants = mock(IMerchantService.class);
        MerchantVO activeMerchant = new MerchantVO("m-1", "app-1", "东区茶饮铺", "drink", "ACTIVE", "s-1", "东区一店", "东区广场", "", "", "");
        when(merchants.requireActiveForNewTrade("m-1")).thenReturn(activeMerchant);
        when(merchants.find("m-1")).thenReturn(activeMerchant);
        IAccessService access = mock(IAccessService.class);

        Map<String, ProductVectorStateVO> vectorRows = new HashMap<>();
        IVectorSyncRepository vectorRepo = mock(IVectorSyncRepository.class);
        when(vectorRepo.upsertProductMutation(anyString(), anyString(), anyString(), anyBoolean(), anyString(), anyString(), anyString())).thenAnswer(inv -> {
            String pid = inv.getArgument(0);
            ProductVectorStateVO prev = vectorRows.get(pid);
            long nextVer = prev == null ? 1L : prev.sourceVersion() + 1L;
            boolean active = inv.getArgument(3);
            ProductVectorStateVO state = new ProductVectorStateVO(
                pid,
                inv.getArgument(1),
                inv.getArgument(2),
                active,
                nextVer,
                0L,
                0L,
                inv.getArgument(4),
                "",
                inv.getArgument(5),
                inv.getArgument(6),
                "",
                0,
                null,
                0.0d,
                active ? ProductVectorStateVO.STATUS_PENDING : ProductVectorStateVO.STATUS_DELETED,
                null,
                null,
                0,
                Instant.now(),
                "",
                null
            );
            vectorRows.put(pid, state);
            return state;
        });

        CatalogCaseImpl catalogCase = new CatalogCaseImpl(catalogService, inventory, merchants, access, imageRepo, e -> {}, vectorRepo);
        CatalogController controller = new CatalogController();
        ReflectionTestUtils.setField(controller, "catalogCase", catalogCase);

        ProductRequestDTO createReq = ProductRequestDTO.builder()
            .title("三得利无糖乌龙茶")
            .description("0糖清爽解腻")
            .categoryCode("drink")
            .attributes(
                ProductAttributesDTO.builder()
                    .flavor("original")
                    .sugarLevel("sugar_free")
                    .caffeine("low")
                    .scenarios(List.of("study", "lunch"))
                    .traits(List.of("refreshing"))
                    .tags(List.of("0糖乌龙"))
                    .brand("三得利")
                    .build()
            )
            .skus(List.of(new SkuRequestDTO("500ml单瓶", 450L, Map.of("netVolumeMl", 500, "packCount", 1, "unitLabel", "500ml*1"))))
            .build();

        var createResp = controller.create("m-1", createReq, () -> "owner-1");
        assertEquals("0000", createResp.getCode());
        ProductResponseDTO createdDto = createResp.getData();
        assertNotNull(createdDto.getAttributes());
        assertEquals("sugar_free", createdDto.getAttributes().getSugarLevel());
        assertEquals(List.of("study", "lunch"), createdDto.getAttributes().getScenarios());
        assertEquals(500, createdDto.getSkus().get(0).getSpecAttributes().get("netVolumeMl"));

        String productId = createdDto.getProductId();
        controller.publish("m-1", productId, new cn.bugstack.ai.api.dto.PublishRequestDTO(true), () -> "owner-1");
        ProductVectorStateVO v1 = vectorRows.get(productId);
        assertNotNull(v1);
        assertTrue(v1.active());
        assertTrue(v1.indexText().contains("sugar_free") && v1.indexText().contains("无糖") && v1.indexText().contains("500ml"));
        assertTrue(v1.filterMetaJson().contains("\"sugarLevel\":\"sugar_free\""));
        assertTrue(v1.filterMetaJson().contains("\"netVolumeMl\":\"500\""));
        String hashBeforeEdit = v1.contentHash();
        long sourceVerBeforeEdit = v1.sourceVersion();

        // 修改结构化属性（标题/描述不变，仅将 sugarLevel 改为 low_sugar 并追加 late_night）-> 商品 version 递增、向量 source_version 递增、content_hash 重算
        ProductRequestDTO editReq = ProductRequestDTO.builder()
            .title("三得利无糖乌龙茶")
            .description("0糖清爽解腻")
            .categoryCode("drink")
            .expectedVersion(1L)
            .attributes(
                ProductAttributesDTO.builder()
                    .flavor("original")
                    .sugarLevel("low_sugar")
                    .caffeine("low")
                    .scenarios(List.of("study", "late_night"))
                    .traits(List.of("refreshing"))
                    .tags(List.of("微糖乌龙"))
                    .brand("三得利")
                    .build()
            )
            .build();
        var editResp = controller.edit("m-1", productId, editReq, () -> "owner-1");
        assertEquals("0000", editResp.getCode());
        ProductVectorStateVO v2 = vectorRows.get(productId);
        assertEquals(sourceVerBeforeEdit + 1L, v2.sourceVersion());
        assertNotEquals(hashBeforeEdit, v2.contentHash(), "修改结构化属性必须重算 content_hash");
        assertTrue(v2.filterMetaJson().contains("\"sugarLevel\":\"low_sugar\""));
        assertTrue(v2.filterMetaJson().contains("\"scenarios\":\"study,late_night\""));

        // 新增带规格属性的整箱 SKU
        var addSkuResp = controller.addSku(
            "m-1",
            productId,
            new SkuRequestDTO("500ml*15整箱", 5900L, Map.of("netVolumeMl", 500, "packCount", 15)),
            () -> "owner-1"
        );
        assertEquals("0000", addSkuResp.getCode());
        assertEquals(2, addSkuResp.getData().getSkus().size());
        assertEquals(15, addSkuResp.getData().getSkus().get(1).getSpecAttributes().get("packCount"));

        // 验证 VectorSyncCompensator 将 filter_meta_json 中的规范属性完整解析并透传给引擎 upsertProductVectors
        ProductVectorStateVO claimedRow = new ProductVectorStateVO(
            v2.productId(),
            v2.merchantId(),
            v2.categoryCode(),
            true,
            v2.sourceVersion(),
            0L,
            0L,
            v2.contentHash(),
            "",
            v2.indexText(),
            v2.filterMetaJson(),
            "",
            0,
            null,
            0.0d,
            ProductVectorStateVO.STATUS_PENDING,
            "lease-1",
            Instant.now().plusSeconds(60),
            0,
            Instant.now(),
            "",
            null
        );
        when(vectorRepo.claimDueProductVectors(anyInt(), anyString(), anyInt()))
            .thenReturn(List.of(claimedRow))
            .thenReturn(List.of());
        when(
            vectorRepo.persistProductEmbeddedKeepLeaseCas(anyString(), anyLong(), anyString(), anyString(), anyString(), anyInt(), any(), anyDouble())
        ).thenReturn(true);
        when(
            vectorRepo.completeProductVectorCas(
                anyString(),
                anyLong(),
                anyString(),
                anyString(),
                anyString(),
                anyInt(),
                any(),
                anyDouble(),
                anyBoolean(),
                anyString()
            )
        ).thenReturn(true);

        IAiEnginePort engine = mock(IAiEnginePort.class);
        byte[] vec4d = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN).putFloat(1.0f).putFloat(0f).putFloat(0f).putFloat(0f).array();
        String vecB64 = Base64.getEncoder().encodeToString(vec4d);
        when(engine.vectorRuntime()).thenReturn(
            new VectorRuntimeVO("milvus", "fail_fast", true, "emb-v1", 4, "campus_prod_4d", "campus_kb_4d", 512, 0, 0, true)
        );
        when(engine.embedVectors(anyString(), anyList())).thenReturn(
            new VectorSyncModels.EmbedBatchResult(
                "emb-v1",
                4,
                List.of(new VectorSyncModels.EmbeddedVector(productId, v2.sourceVersion(), v2.contentHash(), vec4d, vecB64, 1.0d))
            )
        );

        VectorSyncCompensator compensator = new VectorSyncCompensator(vectorRepo, engine);
        compensator.setConfiguredBackend("milvus");
        compensator.runCoordinated();

        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<VectorSyncModels.ProductUpsertItem>> upsertCaptor = ArgumentCaptor.forClass(List.class);
        verify(engine).upsertProductVectors(eq("emb-v1"), eq(4), upsertCaptor.capture());
        VectorSyncModels.ProductUpsertItem upserted = upsertCaptor.getValue().get(0);
        assertEquals("low_sugar", upserted.attributes().get("sugarLevel"));
        assertEquals("study,late_night", upserted.attributes().get("scenarios"));
        assertEquals("500", upserted.attributes().get("netVolumeMl"));
    }

    @Test
    void candidateResolverAndGenUiBlockHydratorForwardStructuredAttributesToPythonAndFrontend() {
        IAiEnginePort engine = mock(IAiEnginePort.class);
        when(engine.semanticProductSearch(anyString(), anyInt())).thenReturn(new VectorSyncModels.SemanticSearchResult(List.of(), "EXACT", null));
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);

        ProductAttributesVO teaAttrs = new ProductAttributesVO(
            "original",
            "sugar_free",
            "low",
            List.of("dairy_free"),
            List.of("study"),
            List.of("refreshing"),
            List.of("0糖茶饮"),
            "东方树叶"
        );
        SkuSpecAttributesVO teaSpec = SkuSpecAttributesVO.fromMap(Map.of("netVolumeMl", 500, "unitLabel", "500ml"));
        SkuOfferVO teaOffer = new SkuOfferVO(
            "sku-tea-1",
            "p-tea-1",
            "m-1",
            "s-1",
            "东方树叶乌龙茶",
            "500ml",
            500L,
            1L,
            "PUBLISHED",
            "ACTIVE",
            "/media/tea.png",
            "0糖0卡",
            "drink",
            teaAttrs,
            teaSpec
        );
        SkuOfferVO coffeeOffer = new SkuOfferVO(
            "sku-coffee-2",
            "p-coffee-2",
            "m-1",
            "s-1",
            "冷萃黑咖啡",
            "330ml",
            850L,
            1L,
            "PUBLISHED",
            "ACTIVE",
            "/media/coffee.png",
            "深度烘焙",
            "drink",
            new ProductAttributesVO(
                "bitter",
                "sugar_free",
                "high",
                List.of("dairy_free"),
                List.of("morning", "study"),
                List.of("refreshing"),
                List.of(),
                "隅田川"
            ),
            SkuSpecAttributesVO.fromMap(Map.of("netVolumeMl", 330))
        );

        when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(
            List.of(new ProductCandidateSnapshot("p-tea-1", List.of("sku-tea-1")), new ProductCandidateSnapshot("p-coffee-2", List.of("sku-coffee-2")))
        );
        when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
        when(catalog.availableOffers(anyList())).thenReturn(List.of(teaOffer, coffeeOffer));
        when(inventory.stocks(anyList())).thenReturn(
            List.of(new StockVO("m-1", "s-1", "sku-tea-1", 15L, 0L, 1L), new StockVO("m-1", "s-1", "sku-coffee-2", 8L, 0L, 1L))
        );

        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory)) {
            CandidateResolver.CandidateSnapshot snap = resolver.resolve("推荐无糖自习饮品", new AiRecallVO("无糖饮品", List.of("无糖饮品")), null);
            assertEquals(2, snap.candidates().size());
            AiOfferVO first = snap.candidates().get(0);
            assertEquals("sugar_free", first.attributes().get("sugarLevel"));
            assertEquals("study", first.attributes().get("scenarios"));
            assertEquals("500", first.attributes().get("netVolumeMl"));
            assertEquals("东方树叶", first.attributes().get("brand"));

            // 验证 GenUiBlockHydrator 水合 compare_matrix 时保留权威结构化属性供 GenUiCompareMatrixBlock.vue 读取
            Map<String, Map<String, String>> attrsBySku = Map.of(
                first.skuId(),
                first.attributes(),
                snap.candidates().get(1).skuId(),
                snap.candidates().get(1).attributes()
            );
            GenUiBlockHydrator.AuthorityMetadata meta = new GenUiBlockHydrator.AuthorityMetadata(
                Map.of("m-1", "东区饮品站"),
                snap.categoryCodeBySku(),
                Map.of("drink", "饮品茶水"),
                attrsBySku
            );
            Map<String, ProposalItemVO> liveQuotes = Map.of(
                snap.quotes().get(0).skuId(),
                snap.quotes().get(0),
                snap.quotes().get(1).skuId(),
                snap.quotes().get(1)
            );
            Optional<MessageBlockVO> hydratedMatrix = GenUiBlockHydrator.hydrateDraftUiBlock(
                "blk-cmp-1",
                GenUiBlockHydrator.COMP_COMPARE_MATRIX,
                Map.of("skuIds", List.of("sku-tea-1", "sku-coffee-2"), "dimensions", List.of("单价", "sugarLevel", "caffeine", "netVolumeMl")),
                liveQuotes,
                snap.available(),
                snap.quotes(),
                2000L,
                List.of(),
                null,
                false,
                false,
                meta
            );
            assertTrue(hydratedMatrix.isPresent());
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> matrixItems = (List<Map<String, Object>>) hydratedMatrix.get().props().get("items");
            @SuppressWarnings("unchecked")
            Map<String, String> hydratedTeaAttrs = (Map<String, String>) matrixItems.get(0).get("attributes");
            assertEquals("sugar_free", hydratedTeaAttrs.get("sugarLevel"));
            assertEquals("500", hydratedTeaAttrs.get("netVolumeMl"));
            assertEquals("¥5.00", hydratedTeaAttrs.get("单价"));
        }
    }

    @Test
    void structuredScenariosOverrideLegacyKeywordsAndDiscoveryGeneratesExplainableReasonsAndMatchesApiRules() throws Exception {
        Instant studyInstant = ZonedDateTime.of(2026, 12, 17, 15, 30, 0, 0, SHANGHAI).toInstant();
        Clock clock = Clock.fixed(studyInstant, ZoneOffset.UTC);

        // 标题含“早八咖啡”但结构化 scenarios 明确标注为 ["late_night"] -> 在早八时段不得误加分，在夜宵时段精准加主分 (+0.26)
        ProductReadModel lateNightSnackWithCoffeeFlavor = readModel(
            "p-late-biscuit",
            "m-1",
            "早八咖啡味浓香饼干",
            "浓醇曲奇",
            "food",
            600L,
            12L,
            new ProductAttributesVO("sweet", "regular", "low", List.of(), List.of("late_night"), List.of("filling"), List.of(), null),
            studyInstant.minus(Duration.ofDays(30))
        );
        assertEquals(0.0d, DiscoveryRankingPolicy.daypartAffinity(lateNightSnackWithCoffeeFlavor, DiscoveryRankingPolicy.CampusDaypart.MORNING));
        assertEquals(
            DiscoveryRankingPolicy.DAYPART_PRIMARY_BONUS,
            DiscoveryRankingPolicy.daypartAffinity(lateNightSnackWithCoffeeFlavor, DiscoveryRankingPolicy.CampusDaypart.LATE_NIGHT)
        );

        // 标题不含任何文具/学习关键词，但结构化 scenarios=["study"] -> 自习时段精准命中主分 (+0.26)
        ProductReadModel structuredStudyDrink = readModel(
            "p-study-oolong",
            "m-1",
            "山茶花乌龙",
            "清香回甘",
            "drink",
            500L,
            20L,
            new ProductAttributesVO("original", "sugar_free", "low", List.of(), List.of("study"), List.of("refreshing"), List.of(), "三得利"),
            studyInstant.minus(Duration.ofDays(25))
        );
        assertEquals(
            DiscoveryRankingPolicy.DAYPART_PRIMARY_BONUS,
            DiscoveryRankingPolicy.daypartAffinity(structuredStudyDrink, DiscoveryRankingPolicy.CampusDaypart.STUDY)
        );

        // 验证 DiscoveryCaseImpl + DiscoveryController 的新品冷启动理由、属性契合理由与商详共购理由
        ProductReadModel userSeedTea = readModel(
            "p-seed-tea",
            "m-1",
            "无糖茉莉茶",
            "清爽",
            "drink",
            450L,
            15L,
            new ProductAttributesVO("original", "sugar_free", "low", List.of(), List.of("study"), List.of("refreshing"), List.of(), null),
            studyInstant.minus(Duration.ofDays(40))
        );
        ProductReadModel brandNewMatchingTea = readModel(
            "p-new-tea",
            "m-1",
            "新品0糖青柑普洱",
            "新上架茶饮",
            "drink",
            520L,
            10L,
            new ProductAttributesVO("original", "sugar_free", "low", List.of(), List.of("study"), List.of("refreshing"), List.of("新品"), null),
            studyInstant.minus(Duration.ofDays(2))
        );
        ProductReadModel establishedMatchingTea = structuredStudyDrink;

        ICatalogReadService catalogRead = mock(ICatalogReadService.class);
        ICatalogQueryCase catalogQuery = mock(ICatalogQueryCase.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAccessService access = mock(IAccessService.class);
        ICampusRedisPort redis = mock(ICampusRedisPort.class);

        when(catalogRead.hotProductIds()).thenReturn(List.of("p-study-oolong"));
        when(catalogRead.favoriteProductIds("u-1", 100)).thenReturn(List.of("p-seed-tea"));
        when(redis.recentFootprintProductIds("u-1", 8)).thenReturn(List.of());
        when(catalogRead.homeRecommendationIds("u-1", List.of())).thenReturn(List.of("p-new-tea", "p-study-oolong"));
        when(catalogQuery.publicByIds(anyList())).thenReturn(List.of(userSeedTea, brandNewMatchingTea, establishedMatchingTea));
        when(catalogQuery.detail("p-seed-tea")).thenReturn(userSeedTea);
        when(redis.coPurchasedProductIds("p-seed-tea", 12)).thenReturn(List.of("p-study-oolong"));
        when(catalogQuery.publicProductsSorted("m-1", "", null, null, null, 1, 7, "SALES_DESC")).thenReturn(List.of(userSeedTea, brandNewMatchingTea));

        DiscoveryCaseImpl discoveryCase = new DiscoveryCaseImpl(catalogRead, catalogQuery, accounts, access, clock);
        ReflectionTestUtils.setField(discoveryCase, "redisHub", redis);
        DiscoveryController discoveryController = new DiscoveryController();
        ReflectionTestUtils.setField(discoveryController, "discovery", discoveryCase);

        DiscoveryHomeResponseDTO homeDto = discoveryController.home(() -> "u-1").getData();
        assertNotNull(homeDto.getRecommendationReasons());
        RecommendationReasonDTO newItemReason = homeDto.getRecommendationReasons().get("p-new-tea");
        assertNotNull(newItemReason);
        assertEquals("NEW_ITEM_EXPLORE", newItemReason.code());
        assertEquals("新品尝鲜", newItemReason.label());
        assertTrue(newItemReason.detail().contains("无糖") && newItemReason.detail().length() <= 32);

        RecommendationReasonDTO attrReason = homeDto.getRecommendationReasons().get("p-study-oolong");
        assertNotNull(attrReason);
        assertEquals("ATTRIBUTE_MATCH", attrReason.code());
        assertEquals("0糖匹配", attrReason.label());
        assertTrue(attrReason.detail().length() <= 32);

        ProductRecommendationsResponseDTO recDto = discoveryController.recommendations("p-seed-tea").getData();
        assertNotNull(recDto.getRecommendationReasons());
        assertEquals("CO_PURCHASE", recDto.getRecommendationReasons().get("p-study-oolong").code());
        assertEquals("ATTRIBUTE_MATCH", recDto.getRecommendationReasons().get("p-new-tea").code());

        // 核对 JSON 序列化顶层字段与 scripts/api_response_rules.py 1:1 完全对齐
        String rulesSource = Files.readString(Path.of("..", "scripts", "api_response_rules.py"));
        assertDtoFieldsMatchRules(rulesSource, "ProductResponseDTO", ApiViews.product(brandNewMatchingTea));
        assertDtoFieldsMatchRules(rulesSource, "SkuResponseDTO", ApiViews.product(brandNewMatchingTea).getSkus().get(0));
        assertDtoFieldsMatchRules(rulesSource, "DiscoveryHomeResponseDTO", homeDto);
        assertDtoFieldsMatchRules(rulesSource, "ProductRecommendationsResponseDTO", recDto);
    }

    private static void assertDtoFieldsMatchRules(String rulesSource, String dtoName, Object dtoInstance) throws Exception {
        Pattern p = Pattern.compile("'" + Pattern.quote(dtoName) + "'\\s*:\\s*\\('([^']*)'\\s*,\\s*'([^']*)'\\)");
        Matcher m = p.matcher(rulesSource);
        assertTrue(m.find(), "api_response_rules.py 必须登记 " + dtoName);
        Set<String> expected = new HashSet<>();
        for (String token : (m.group(1) + " " + m.group(2)).trim().split("\\s+")) {
            if (!token.isEmpty()) expected.add(token);
        }
        JsonNode tree = JSON.valueToTree(dtoInstance);
        Set<String> actual = new HashSet<>();
        tree.fieldNames().forEachRemaining(actual::add);
        assertEquals(expected, actual, dtoName + " 序列化字段集合必须与 api_response_rules.py 严格一致");
        for (String nonNullField : m.group(1).trim().split("\\s+")) {
            if (!nonNullField.isEmpty()) {
                assertFalse(tree.get(nonNullField).isNull(), dtoName + "." + nonNullField + " 在契约中声明为非 null");
            }
        }
    }

    private static ProductReadModel readModel(
        String id,
        String merchantId,
        String title,
        String desc,
        String category,
        long priceCent,
        long available,
        ProductAttributesVO attributes,
        Instant createdAt
    ) {
        String skuId = "sku-" + id;
        ProductSnapshot snap = new ProductSnapshot(
            id,
            merchantId,
            "store-1",
            title,
            desc,
            category,
            "",
            "PUBLISHED",
            1L,
            List.of(new ProductSkuEntity(skuId, "标准", priceCent, "ACTIVE", 0L)),
            attributes,
            createdAt
        );
        return new ProductReadModel(snap, "校园自营店", "东区门店", "东区一楼", Map.of(skuId, available), List.of());
    }

    private static void assertIllegal(Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), ex.getCode());
    }
}
