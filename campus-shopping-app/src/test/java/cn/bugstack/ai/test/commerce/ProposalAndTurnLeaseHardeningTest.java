package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.api.dto.ChatRequestDTO;
import cn.bugstack.ai.api.dto.ConfirmProposalRequestDTO;
import cn.bugstack.ai.api.dto.KnowledgeDebugRequestDTO;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.impl.CandidateResolver;
import cn.bugstack.ai.cases.shoppingai.impl.ConversationTurnCaseImpl;
import cn.bugstack.ai.cases.shoppingai.impl.ProposalConfirmationCaseImpl;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IProposalRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.SemanticProductRankVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.impl.ConversationServiceImpl;
import cn.bugstack.ai.domain.shoppingai.service.impl.ProposalServiceImpl;
import cn.bugstack.ai.domain.trading.service.ICartService;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.trigger.http.ShoppingAiController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.lang.reflect.Method;
import java.security.Principal;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.annotation.Transactional;

/** Wave 4 Track 4D：提案确认信任边界、600s 会话轮次租约原子性、全量商品召回与 HTTP 边界加固测试。 */
class ProposalAndTurnLeaseHardeningTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-06T12:00:00Z");
    private static final ObjectMapper MAPPER = new ObjectMapper();

    // ==================== 1. ProposalConfirmationCaseImpl ====================

    @Test
    void proposalConfirmationRejectsUnpublishedProductInactiveSkuAndMissingOfferBeforeCartMutation() {
        var clock = new MutableClock(BASE_TIME);
        var proposals = mock(IProposalService.class);
        var accounts = mock(IUserAccountService.class);
        var trading = mock(ICartService.class);
        var merchants = mock(IMerchantService.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var useCase = new ProposalConfirmationCaseImpl(proposals, accounts, trading, merchants, catalog, inventory, clock);

        ProposalItemVO item = new ProposalItemVO("sku-1", "m-1", "保温杯", "500ml", 3900, 2L, 1, "", "prod-1");
        ProposalVO pending = new ProposalVO("prop-1", "buyer-1", "conv-1", "PENDING", List.of(item), null, BASE_TIME.plusSeconds(600));
        when(proposals.confirmSelection("buyer-1", "prop-1", List.of("sku-1"))).thenReturn(pending);
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 10, 0)));

        // 商品已下架（UNPUBLISHED）
        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "prod-1", "m-1", 3900, 2L, "UNPUBLISHED", "ACTIVE")));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));

        // 规格已停用（INACTIVE）
        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "prod-1", "m-1", 3900, 2L, "PUBLISHED", "INACTIVE")));
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));

        // 商品在实时锁读中缺失
        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of());
        assertAppCode(ResponseCode.PRODUCT_UNAVAILABLE, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));

        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());
    }

    @Test
    void proposalConfirmationRejectsSuspendedMerchantPriceDriftInsufficientStockAndMultiSkuPartialFailure() {
        var clock = new MutableClock(BASE_TIME);
        var proposals = mock(IProposalService.class);
        var accounts = mock(IUserAccountService.class);
        var trading = mock(ICartService.class);
        var merchants = mock(IMerchantService.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var useCase = new ProposalConfirmationCaseImpl(proposals, accounts, trading, merchants, catalog, inventory, clock);

        ProposalItemVO item1 = new ProposalItemVO("sku-1", "m-1", "商品1", "标准", 1500, 1L, 2, "", "prod-1");
        ProposalItemVO item2 = new ProposalItemVO("sku-2", "m-1", "商品2", "标准", 2500, 1L, 2, "", "prod-2");
        ProposalVO pending = new ProposalVO("prop-1", "buyer-1", "conv-1", "PENDING", List.of(item1, item2), null, BASE_TIME.plusSeconds(600));
        when(proposals.confirmSelection("buyer-1", "prop-1", List.of("sku-1"))).thenReturn(pending);
        when(proposals.confirmSelection("buyer-1", "prop-1", List.of("sku-1", "sku-2"))).thenReturn(pending);

        // 1) 商户暂停经营（M0004）必须在查报价与加购前阻断。
        doThrow(new AppException(ResponseCode.MERCHANT_SUSPENDED)).when(merchants).requireActiveForNewTrade("m-1");
        assertAppCode(ResponseCode.MERCHANT_SUSPENDED, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));
        verifyNoInteractions(catalog, inventory);
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());
        reset(merchants);

        // 2) 实时价格/版本漂移 -> PRICE_CHANGED（C0002），零加购。
        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "prod-1", "m-1", 1600, 1L, "PUBLISHED", "ACTIVE")));
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 10, 0)));
        assertAppCode(ResponseCode.PRICE_CHANGED, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));

        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "prod-1", "m-1", 1500, 2L, "PUBLISHED", "ACTIVE")));
        assertAppCode(ResponseCode.PRICE_CHANGED, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 3) 实时可售库存不足（onHand - reserved < quantity）-> STOCK_NOT_ENOUGH（I0001），零加购。
        when(catalog.saleOffersForUpdate(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "prod-1", "m-1", 1500, 1L, "PUBLISHED", "ACTIVE")));
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 5, 4)));
        assertAppCode(ResponseCode.STOCK_NOT_ENOUGH, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 4) 多 SKU 确认：第 1 个正常、第 2 个缺货 -> 第一遍纯复验直接拦截，连第 1 个都不会写入购物车。
        when(catalog.saleOffersForUpdate(List.of("sku-1", "sku-2"))).thenReturn(
            List.of(offer("sku-1", "prod-1", "m-1", 1500, 1L, "PUBLISHED", "ACTIVE"), offer("sku-2", "prod-2", "m-1", 2500, 1L, "PUBLISHED", "ACTIVE"))
        );
        when(inventory.stocksForConfirmation(List.of("sku-1", "sku-2"))).thenReturn(List.of(stock("m-1", "sku-1", 10, 0), stock("m-1", "sku-2", 1, 0)));
        assertAppCode(ResponseCode.STOCK_NOT_ENOUGH, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-2", "sku-1")));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 5) 异常负库存（reserved < 0 试图虚增可售量）-> STOCK_STATE_INVALID（I0002），零加购。
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 0, -5)));
        assertAppCode(ResponseCode.STOCK_STATE_INVALID, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));
        verify(trading, never()).addCart(anyString(), anyString(), anyString(), anyInt());

        // 6) 购物车累加后超过实时可售库存 -> STOCK_NOT_ENOUGH（触发 @Transactional 整体回滚）。
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 3, 0)));
        when(trading.addCart("buyer-1", "m-1", "sku-1", 2)).thenReturn(4);
        assertAppCode(ResponseCode.STOCK_NOT_ENOUGH, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));

        // 7) 异常 addCart 返回值（< item.quantity() 或 > 99）-> CART_QUANTITY_LIMIT（T0005）。
        when(inventory.stocksForConfirmation(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 10, 0)));
        when(trading.addCart("buyer-1", "m-1", "sku-1", 2)).thenReturn(1);
        assertAppCode(ResponseCode.CART_QUANTITY_LIMIT, () -> useCase.confirm("buyer-1", "prop-1", List.of("sku-1")));
    }

    @Test
    void proposalConfirmationRejectsCrossUserHijackExpiredProposalAndInvalidQuantityBounds() {
        var clock = new MutableClock(BASE_TIME);
        var proposals = mock(IProposalService.class);
        var accounts = mock(IUserAccountService.class);
        var trading = mock(ICartService.class);
        var merchants = mock(IMerchantService.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);
        var useCase = new ProposalConfirmationCaseImpl(proposals, accounts, trading, merchants, catalog, inventory, clock);

        ProposalItemVO validItem = new ProposalItemVO("sku-1", "m-1", "钢笔", "黑色", 1200, 1L, 1, "", "prod-1");
        ProposalVO ownerProposal = new ProposalVO("prop-1", "buyer-owner", "conv-1", "PENDING", List.of(validItem), null, BASE_TIME.plusSeconds(600));

        // 1) 跨用户劫持（attacker != proposal.userId）在首次确认路径直接抛 A0006，零购物车/商户/商品/库存访问。
        when(proposals.confirmSelection("attacker", "prop-1", List.of("sku-1"))).thenReturn(ownerProposal);
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.confirm("attacker", "prop-1", List.of("sku-1")));
        verifyNoInteractions(trading, merchants, catalog, inventory);

        // 2) 跨用户劫持在幂等重放路径（confirmSelection 返回 null）同样抛 A0006，且必须走 FOR UPDATE 当前读避免 MVCC 旧快照。
        when(proposals.confirmSelection("attacker", "prop-1", List.of("sku-1"))).thenReturn(null);
        when(proposals.lockedProposal("attacker", "prop-1")).thenReturn(ownerProposal);
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.confirm("attacker", "prop-1", List.of("sku-1")));
        verify(proposals, never()).proposal(anyString(), anyString());
        verifyNoInteractions(trading, merchants, catalog, inventory);

        // 2b) 幂等重放路径若当前读仍返回非 CONFIRMED 状态（如 PENDING/REJECTED）-> STATE_CONFLICT（G0002）。
        when(proposals.confirmSelection("buyer-owner", "prop-1", List.of("sku-1"))).thenReturn(null);
        when(proposals.lockedProposal("buyer-owner", "prop-1")).thenReturn(ownerProposal);
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> useCase.confirm("buyer-owner", "prop-1", List.of("sku-1")));
        verify(proposals, never()).proposal(anyString(), anyString());
        verifyNoInteractions(trading, merchants, catalog, inventory);

        // 3) 过期提案（now >= expiresAt）被 ProposalConfirmationCaseImpl 时钟复核拦截 -> AI0002；6 参构造默认启用系统时钟同样不得跳过过期复核。
        ProposalVO expired = new ProposalVO("prop-exp", "buyer-owner", "conv-1", "PENDING", List.of(validItem), null, BASE_TIME);
        when(proposals.confirmSelection("buyer-owner", "prop-exp", List.of("sku-1"))).thenReturn(expired);
        assertAppCode(ResponseCode.PROPOSAL_EXPIRED, () -> useCase.confirm("buyer-owner", "prop-exp", List.of("sku-1")));
        var defaultClockCase = new ProposalConfirmationCaseImpl(proposals, accounts, trading, merchants, catalog, inventory);
        ProposalVO longExpired = new ProposalVO("prop-old", "buyer-owner", "conv-1", "PENDING", List.of(validItem), null, Instant.EPOCH);
        when(proposals.confirmSelection("buyer-owner", "prop-old", List.of("sku-1"))).thenReturn(longExpired);
        assertAppCode(ResponseCode.PROPOSAL_EXPIRED, () -> defaultClockCase.confirm("buyer-owner", "prop-old", List.of("sku-1")));
        verifyNoInteractions(trading, merchants, catalog, inventory);

        // 4) 非法数量边界（0 或 100，超出 1..99）被拦截 -> 0002，零加购。
        ProposalVO qtyZero = new ProposalVO(
            "prop-q0",
            "buyer-owner",
            "conv-1",
            "PENDING",
            List.of(new ProposalItemVO("sku-1", "m-1", "钢笔", "黑色", 1200, 1L, 0, "", "prod-1")),
            null,
            BASE_TIME.plusSeconds(600)
        );
        ProposalVO qtyTooLarge = new ProposalVO(
            "prop-q100",
            "buyer-owner",
            "conv-1",
            "PENDING",
            List.of(new ProposalItemVO("sku-1", "m-1", "钢笔", "黑色", 1200, 1L, 100, "", "prod-1")),
            null,
            BASE_TIME.plusSeconds(600)
        );
        when(proposals.confirmSelection("buyer-owner", "prop-q0", List.of("sku-1"))).thenReturn(qtyZero);
        when(proposals.confirmSelection("buyer-owner", "prop-q100", List.of("sku-1"))).thenReturn(qtyTooLarge);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-owner", "prop-q0", List.of("sku-1")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-owner", "prop-q100", List.of("sku-1")));
        verifyNoInteractions(trading, merchants, catalog, inventory);
    }

    @Test
    void proposalConfirmationHandlesReplayConflictWhitespaceDuplicatesControlCharsAndConcurrentRace() throws Exception {
        var clock = new MutableClock(BASE_TIME);
        var proposalRepo = new InMemoryProposalRepository();
        var conversationService = mock(IConversationService.class);
        when(conversationService.conversation(eq("buyer-1"), eq("conv-1"), anyString())).thenReturn(new ConversationVO("conv-1", "buyer-1", "导购", BASE_TIME));
        var proposalService = new ProposalServiceImpl(proposalRepo, clock, conversationService);

        var accounts = mock(IUserAccountService.class);
        var trading = mock(ICartService.class);
        var merchants = mock(IMerchantService.class);
        var catalog = mock(ICatalogService.class);
        var inventory = mock(IInventoryService.class);

        AtomicInteger cartAddCalls = new AtomicInteger();
        when(trading.addCart(eq("buyer-1"), eq("m-1"), anyString(), anyInt())).thenAnswer(inv -> {
            cartAddCalls.incrementAndGet();
            return (Integer) inv.getArgument(3);
        });
        when(catalog.saleOffersForUpdate(anyList())).thenReturn(
            List.of(offer("sku-1", "prod-1", "m-1", 1200, 1L, "PUBLISHED", "ACTIVE"), offer("sku-2", "prod-2", "m-1", 1800, 1L, "PUBLISHED", "ACTIVE"))
        );
        when(inventory.stocksForConfirmation(anyList())).thenReturn(List.of(stock("m-1", "sku-1", 20, 0), stock("m-1", "sku-2", 20, 0)));

        var useCase = new ProposalConfirmationCaseImpl(proposalService, accounts, trading, merchants, catalog, inventory, clock);

        ProposalVO created = proposalService.create(
            "buyer-1",
            "conv-1",
            List.of(
                new ProposalItemVO("sku-1", "m-1", "签字笔", "黑色", 1200, 1L, 1, "", "prod-1"),
                new ProposalItemVO("sku-2", "m-1", "笔记本", "A5", 1800, 1L, 1, "", "prod-2")
            ),
            BASE_TIME.plusSeconds(600)
        );

        // 非法输入：重复 SKU、带空白重复 SKU、纯空白 SKU、控制字符 -> 全部 0002 且零加购。
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1", created.id(), List.of("sku-1", "sku-1")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1", created.id(), List.of("sku-1", " sku-1 ")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1", created.id(), List.of("   ")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1", created.id(), List.of("sku-1\n")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1", created.id() + "\u0000", List.of("sku-1")));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.confirm("buyer-1\r", created.id(), List.of("sku-1")));
        assertEquals(0, cartAddCalls.get());

        // 8 线程并发确认同一选择（含规范化前后空白）-> CAS 竞争下成功与冲突均安全收敛，购物车严格只加购一次！
        int threads = 8;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        AtomicInteger confirmedCount = new AtomicInteger();
        AtomicInteger casConflicts = new AtomicInteger();
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                String skuInput = i % 2 == 0 ? "sku-1" : " sku-1 ";
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        try {
                            assertTrue(start.await(3, TimeUnit.SECONDS));
                            ProposalVO res = useCase.confirm("buyer-1", created.id(), List.of(skuInput));
                            assertEquals("CONFIRMED", res.status());
                            confirmedCount.incrementAndGet();
                        } catch (AppException conflict) {
                            assertEquals(ResponseCode.STATE_CONFLICT.getCode(), conflict.getCode());
                            casConflicts.incrementAndGet();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            fail("线程不应被中断");
                        }
                    })
                );
            }
            assertTrue(ready.await(3, TimeUnit.SECONDS));
            start.countDown();
            for (Future<?> future : futures) future.get(5, TimeUnit.SECONDS);
        } finally {
            pool.shutdownNow();
        }
        assertTrue(confirmedCount.get() >= 1, "至少一次并发确认必须成功");
        assertEquals(threads, confirmedCount.get() + casConflicts.get());
        assertEquals(1, cartAddCalls.get(), "并发竞争下只能执行一次加购");

        // 确认完成后的重复重放（含空白规范化）必须幂等返回 CONFIRMED 且绝不二次加购。
        ProposalVO replayed = useCase.confirm("buyer-1", created.id(), List.of(" sku-1 "));
        assertEquals("CONFIRMED", replayed.status());
        assertEquals(1, cartAddCalls.get(), "幂等重放不得再次加购");

        // 已确认提案换用不同 SKU 组合重放 -> REQUEST_CONFLICT（G0003），不加购。
        assertAppCode(ResponseCode.REQUEST_CONFLICT, () -> useCase.confirm("buyer-1", created.id(), List.of("sku-2")));
        assertEquals(1, cartAddCalls.get());

        // 过期提案不可确认 -> PROPOSAL_EXPIRED（AI0002）。
        ProposalVO willExpire = proposalService.create(
            "buyer-1",
            "conv-1",
            List.of(new ProposalItemVO("sku-1", "m-1", "签字笔", "黑色", 1200, 1L, 1, "", "prod-1")),
            BASE_TIME.plusSeconds(60)
        );
        clock.advance(Duration.ofSeconds(60));
        assertAppCode(ResponseCode.PROPOSAL_EXPIRED, () -> useCase.confirm("buyer-1", willExpire.id(), List.of("sku-1")));
        assertEquals(1, cartAddCalls.get());
    }

    // ==================== 2. ConversationTurnCaseImpl (SDD-12 600s Turn Lease) ====================

    @Test
    void conversationTurnLeaseBlocksConcurrentActiveTurnAndAllowsExpiredTakeover() throws Exception {
        var clock = new MutableClock(BASE_TIME);
        var repo = new InMemoryLeaseRepository(clock);
        var conversationService = new ConversationServiceImpl(repo, clock);
        var proposalService = mock(IProposalService.class);
        var turnCase = new ConversationTurnCaseImpl(conversationService, proposalService);

        String convId = "conv-lease-race";
        repo.createConversation(new ConversationVO(convId, "buyer-1", "租约并发测试", clock.instant()));

        // 8 线程并发争夺同一会话的 600 秒租约：严格只有 1 个线程拿到租约，其余 7 个全部被 G0002 拒绝。
        int threads = 8;
        ExecutorService pool = Executors.newFixedThreadPool(threads);
        CountDownLatch ready = new CountDownLatch(threads);
        CountDownLatch start = new CountDownLatch(1);
        List<ConversationTurnVO> winners = new ArrayList<>();
        AtomicInteger conflicts = new AtomicInteger();
        try {
            List<Future<?>> futures = new ArrayList<>();
            for (int i = 0; i < threads; i++) {
                futures.add(
                    pool.submit(() -> {
                        ready.countDown();
                        try {
                            assertTrue(start.await(3, TimeUnit.SECONDS));
                            ConversationTurnVO claimed = turnCase.beginTurn("buyer-1", convId, "推荐宿舍台灯");
                            synchronized (winners) {
                                winners.add(claimed);
                            }
                        } catch (AppException conflict) {
                            assertEquals(ResponseCode.STATE_CONFLICT.getCode(), conflict.getCode());
                            conflicts.incrementAndGet();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                            fail("线程不应被中断");
                        }
                    })
                );
            }
            assertTrue(ready.await(3, TimeUnit.SECONDS));
            start.countDown();
            for (Future<?> f : futures) f.get(5, TimeUnit.SECONDS);
        } finally {
            pool.shutdownNow();
        }
        assertEquals(1, winners.size(), "同会话未过期租约只能被一个执行者持有");
        assertEquals(threads - 1, conflicts.get());
        ConversationTurnVO firstTurn = winners.get(0);

        // 599 秒时租约仍有效，并发重复轮次继续被拒绝。
        clock.advance(Duration.ofSeconds(599));
        assertAppCode(ResponseCode.STATE_CONFLICT, () -> turnCase.beginTurn("buyer-1", convId, "重复提问"));
        assertEquals("RUNNING", turnCase.turnStatus("buyer-1", convId).status());

        // 满 600 秒（turn_expires_at <= now）后，新轮次干净接管并获得全新 turn_token。
        clock.advance(Duration.ofSeconds(1));
        assertEquals("IDLE", turnCase.turnStatus("buyer-1", convId).status());
        ConversationTurnVO takeoverTurn = turnCase.beginTurn("buyer-1", convId, "超时后新提问");
        assertNotEquals(firstTurn.token(), takeoverTurn.token(), "过期接管必须签发全新的 turn_token");
        assertEquals(takeoverTurn.token(), repo.activeToken(convId));
    }

    @Test
    void conversationTurnCompleteIsAtomicAndRejectsStaleTokenAndProposalFailure() throws Exception {
        // 1) 反射校验事务边界：complete 双重载均声明 @Transactional(rollbackFor=Exception.class)，而租约申请/取消/释放绝不开启长事务。
        for (Method m : ConversationTurnCaseImpl.class.getDeclaredMethods()) {
            Transactional tx = AnnotatedElementUtils.findMergedAnnotation(m, Transactional.class);
            if ("complete".equals(m.getName())) {
                assertNotNull(tx, "complete 必须声明短事务边界: " + m);
                assertTrue(List.of(tx.rollbackFor()).contains(Exception.class));
            } else if (Set.of("beginTurn", "cancelTurn", "releaseTurn", "turnStatus").contains(m.getName())) {
                assertNull(tx, "租约申请/查询/取消/释放不得持有数据库事务: " + m);
            }
        }

        var clock = new MutableClock(BASE_TIME);
        var repo = new InMemoryLeaseRepository(clock);
        var conversationService = new ConversationServiceImpl(repo, clock);
        var proposalRepo = new InMemoryProposalRepository();
        var proposalService = new ProposalServiceImpl(proposalRepo, clock, conversationService);
        var turnCase = new ConversationTurnCaseImpl(conversationService, proposalService);

        String convId = "conv-atomic";
        repo.createConversation(new ConversationVO(convId, "buyer-1", "原子提交测试", clock.instant()));

        ConversationTurnVO staleTurn = turnCase.beginTurn("buyer-1", convId, "旧问题");
        clock.advance(Duration.ofSeconds(601));
        ConversationTurnVO newerTurn = turnCase.beginTurn("buyer-1", convId, "新问题");

        // 2) 陈旧 turn_token 试图提交 -> 被 finishTurn CAS 拒绝（G0002），零消息、零提案，且不破坏新轮次租约。
        AiCitationVO citation = new AiCitationVO("doc-1", "chunk-1", "规则", "公开片段", 1.0, "root-1", 1);
        ProposalItemVO item = new ProposalItemVO("sku-1", "m-1", "笔", "黑色", 500, 1L, 1, "", "prod-1");
        assertAppCode(ResponseCode.STATE_CONFLICT, () ->
            turnCase.complete(staleTurn, "旧问题", "旧答案", List.of(item), List.of(citation), clock.instant().plusSeconds(600), "fp-old")
        );
        assertTrue(repo.messages(convId, 20).isEmpty(), "过期 token 提交不得写入消息");
        assertTrue(proposalRepo.proposals("buyer-1", convId).isEmpty(), "过期 token 提交不得写入提案");
        assertEquals(newerTurn.token(), repo.activeToken(convId), "过期 token 提交不得清除新租约");

        // 3) 有效 turn_token 在短事务内原子提交消息、引用、提案并释放租约。
        ProposalVO created = turnCase.complete(
            newerTurn,
            "新问题\n带换行",
            "新答案",
            List.of(item),
            List.of(citation),
            clock.instant().plusSeconds(600),
            "fp-new"
        );
        assertNotNull(created);
        assertEquals("PENDING", created.status());
        assertNull(repo.activeToken(convId), "成功提交后租约必须同步释放");
        assertEquals("IDLE", turnCase.turnStatus("buyer-1", convId).status());
        List<MessageVO> savedMessages = repo.messages(convId, 20);
        assertEquals(2, savedMessages.size());
        assertEquals("新问题\n带换行", savedMessages.get(0).content());
        assertEquals(1, savedMessages.get(1).citations().size());
        assertEquals(1, proposalRepo.proposals("buyer-1", convId).size());

        // 4) 已取消轮次（CANCEL_REQUESTED）的 complete 也必须被拒绝（G0002），不能落库。
        ConversationTurnVO cancelledTurn = turnCase.beginTurn("buyer-1", convId, "待取消问题");
        ConversationTurnStatusVO cancelStatus = turnCase.cancelTurn("buyer-1", convId);
        assertEquals("CANCEL_REQUESTED", cancelStatus.status());
        assertNotNull(cancelStatus.cancelRequestedAt());
        assertAppCode(ResponseCode.STATE_CONFLICT, () ->
            turnCase.complete(cancelledTurn, "待取消问题", "迟到回答", List.of(), List.of(), clock.instant().plusSeconds(600), "fp")
        );
        assertEquals(2, repo.messages(convId, 20).size(), "已取消轮次不得追加消息");

        // 5) 非法提案项（数量越界/重复 SKU/缺 expiresAt）必须在 appendTurn 之前被拦截，不消耗租约也不落消息；
        //    带前后空白的伪造 fencing token 必须直接拒绝（0002）。
        turnCase.releaseTurn("buyer-1", cancelledTurn);
        ConversationTurnVO activeTurn = turnCase.beginTurn("buyer-1", convId, "提案失败验证");
        ConversationTurnVO paddedToken = new ConversationTurnVO(activeTurn.conversationId(), activeTurn.userId(), " " + activeTurn.token() + " ");
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(paddedToken, "提案失败验证", "回答", List.of(), List.of(), clock.instant().plusSeconds(600), "fp")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.releaseTurn("buyer-1", paddedToken));
        ProposalItemVO badQty = new ProposalItemVO("sku-1", "m-1", "笔", "黑色", 500, 1L, 100, "", "prod-1");
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(activeTurn, "提案失败验证", "回答", List.of(badQty), List.of(citation), clock.instant().plusSeconds(600), "fp")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(activeTurn, "提案失败验证", "回答", List.of(item, item), List.of(citation), clock.instant().plusSeconds(600), "fp")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(activeTurn, "提案失败验证", "回答", List.of(item), List.of(citation), null, "fp")
        );
        assertEquals(activeTurn.token(), repo.activeToken(convId), "前置参数拦截不得提前消耗轮次租约");
        assertEquals(2, repo.messages(convId, 20).size(), "前置参数拦截不得写入消息");

        // 6) 若提案落库抛出异常，complete 必须原样抛出异常触发 @Transactional(rollbackFor=Exception.class) 整体回滚。
        IProposalService failingProposals = mock(IProposalService.class);
        when(failingProposals.create(anyString(), anyString(), anyList(), any())).thenThrow(new AppException(ResponseCode.STATE_CONFLICT));
        var failingCase = new ConversationTurnCaseImpl(conversationService, failingProposals);
        assertAppCode(ResponseCode.STATE_CONFLICT, () ->
            failingCase.complete(activeTurn, "提案失败验证", "回答", List.of(item), List.of(citation), clock.instant().plusSeconds(600), "fp")
        );
    }

    @Test
    void conversationTurnCancelReleaseAndReadEnforceStrictOwnerCheckAndRejectBadPrompts() {
        var conversations = mock(IConversationService.class);
        var proposals = mock(IProposalService.class);
        var turnCase = new ConversationTurnCaseImpl(conversations, proposals);

        ConversationVO ownerConv = new ConversationVO("conv-1", "buyer-owner", "我的会话", BASE_TIME);
        ConversationTurnVO ownerTurn = new ConversationTurnVO("conv-1", "buyer-owner", "tok-1");
        when(conversations.conversation("attacker", "conv-1", "开始会话轮次")).thenReturn(ownerConv);
        when(conversations.conversation("attacker", "conv-1", "取消会话轮次")).thenReturn(ownerConv);
        when(conversations.conversation("attacker", "conv-1", "会话状态")).thenReturn(ownerConv);

        // 跨用户开轮次、跨用户取消、跨用户读取状态、跨用户释放租约 -> 全部 AUTH_FORBIDDEN（A0006），绝不触发底层修改！
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> turnCase.beginTurn("attacker", "conv-1", "劫持会话"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> turnCase.cancelTurn("attacker", "conv-1"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> turnCase.turnStatus("attacker", "conv-1"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> turnCase.releaseTurn("attacker", ownerTurn));
        verify(conversations, never()).beginTurn(anyString(), any(), anyString());
        verify(conversations, never()).requestTurnCancel(anyString(), anyString());
        verify(conversations, never()).turnStatus(anyString(), anyString());
        verify(conversations, never()).releaseTurn(any());

        // 会话所有者合法释放租约 -> 放行。
        turnCase.releaseTurn("buyer-owner", ownerTurn);
        verify(conversations).releaseTurn(ownerTurn);

        // 控制字符与超长 prompt 校验（拒绝 NUL/ESC/BEL 与 >2000 字问题，避免垃圾入库）。
        String oversized = "文".repeat(2001);
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.beginTurn("buyer-owner", "conv-1", "含空字符\u0000提问"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.beginTurn("buyer-owner", "conv-1", "含ESC\u001B提问"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.beginTurn("buyer-owner", "conv-1", oversized));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.beginTurn("buyer-owner", "   ", "正常提问"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.cancelTurn("buyer-owner", "   "));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> turnCase.cancelTurn("buyer-owner", "conv-1\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(ownerTurn, "正常提问", "回答含\u0007响铃", List.of(), List.of(), BASE_TIME.plusSeconds(600), "")
        );
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () ->
            turnCase.complete(ownerTurn, oversized, "正常回答", List.of(), List.of(), BASE_TIME.plusSeconds(600), "")
        );
        verify(conversations, never()).beginTurn(anyString(), any(), anyString());
        verify(conversations, never()).appendTurn(any(), anyString(), anyString(), anyList(), any());
    }

    // ==================== 3. CandidateResolver ====================

    @Test
    void candidateResolverFullCatalogRecallAvoids100TruncationAndFiltersUnsellableSkus() {
        var engine = mock(IAiEnginePort.class);
        when(engine.semanticProductSearch(anyString(), anyInt())).thenCallRealMethod();
        var catalog = mock(ICatalogCandidateQuery.class);
        var inventory = mock(IInventoryService.class);

        // 构造 150 个已上架公开商品（>100），证明全量召回使用 200 上限而非退化为“最新 100 件”预截断。
        List<ProductCandidateSnapshot> all150 = new ArrayList<>();
        List<SkuOfferVO> offers = new ArrayList<>();
        List<StockVO> stocks = new ArrayList<>();
        for (int i = 1; i <= 150; i++) {
            String prodId = String.format("p-%03d", i);
            String skuId = String.format("sku-%03d", i);
            all150.add(new ProductCandidateSnapshot(prodId, List.of(skuId)));
            offers.add(offer(skuId, prodId, "m-1", 500L + i, 1L, "PUBLISHED", "ACTIVE"));
            stocks.add(stock("m-1", skuId, 5, 0));
        }
        // 混入不可售 SKU：下架商品、草稿商品、停用 SKU、零库存、全预占、负预占损坏库存、缺失库存、跨商户库存错配。
        offers.add(offer("sku-unpub", "p-unpub", "m-1", 500, 1L, "UNPUBLISHED", "ACTIVE"));
        offers.add(offer("sku-draft", "p-draft", "m-1", 500, 1L, "DRAFT", "ACTIVE"));
        offers.add(offer("sku-inactive", "p-inact", "m-1", 500, 1L, "PUBLISHED", "INACTIVE"));
        offers.add(offer("sku-oos", "p-oos", "m-1", 500, 1L, "PUBLISHED", "ACTIVE"));
        offers.add(offer("sku-reserved-all", "p-res", "m-1", 500, 1L, "PUBLISHED", "ACTIVE"));
        offers.add(offer("sku-neg-reserved", "p-negres", "m-1", 500, 1L, "PUBLISHED", "ACTIVE"));
        offers.add(offer("sku-no-stock", "p-nostock", "m-1", 500, 1L, "PUBLISHED", "ACTIVE"));
        offers.add(offer("sku-wrong-merchant", "p-wrongm", "m-1", 500, 1L, "PUBLISHED", "ACTIVE"));
        stocks.add(stock("m-1", "sku-unpub", 10, 0));
        stocks.add(stock("m-1", "sku-draft", 10, 0));
        stocks.add(stock("m-1", "sku-inactive", 10, 0));
        stocks.add(stock("m-1", "sku-oos", 0, 0));
        stocks.add(stock("m-1", "sku-reserved-all", 5, 5));
        stocks.add(stock("m-1", "sku-neg-reserved", 0, -5));
        stocks.add(stock("m-other", "sku-wrong-merchant", 10, 0));

        when(catalog.candidateRecall(List.of("文具"), CandidateResolver.LEXICAL_RECALL_LIMIT)).thenReturn(all150);
        when(catalog.candidateRecallByIds(List.of())).thenReturn(List.of());
        // 同时注入含控制字符和空白包裹的异常语义商品 ID，验证不会穿透到 MySQL 回查。
        when(engine.semanticProductRanks("校园文具", CandidateResolver.SEMANTIC_RECALL_LIMIT)).thenReturn(
            List.of(new SemanticProductRankVO("p-bad\n", 1), new SemanticProductRankVO(" p-pad ", 2), new SemanticProductRankVO("p-001", 3))
        );
        when(catalog.availableOffers(anyList())).thenReturn(offers);
        when(inventory.stocks(anyList())).thenReturn(stocks);

        try (CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory)) {
            CandidateResolver.CandidateSnapshot snap = resolver.resolve("推荐校园文具", new AiRecallVO("校园文具", List.of("文具")), null);

            verify(catalog).candidateRecall(List.of("文具"), 200);
            verify(catalog).candidateRecallByIds(List.of());
            assertEquals(150, snap.candidates().size(), "应完整保留 150 个可售商品（不得截断为 100），且过滤全部不可售 SKU");
            assertTrue(
                snap
                    .candidates()
                    .stream()
                    .anyMatch(c -> "sku-145".equals(c.skuId())),
                "超过 100 条的老商品必须保留在候选集"
            );
            Set<String> forbidden = Set.of(
                "sku-unpub",
                "sku-draft",
                "sku-inactive",
                "sku-oos",
                "sku-reserved-all",
                "sku-neg-reserved",
                "sku-no-stock",
                "sku-wrong-merchant"
            );
            assertTrue(
                snap
                    .candidates()
                    .stream()
                    .noneMatch(c -> forbidden.contains(c.skuId()))
            );
            assertTrue(
                snap
                    .quotes()
                    .stream()
                    .noneMatch(q -> forbidden.contains(q.skuId()))
            );
            assertTrue(snap.available().keySet().stream().noneMatch(forbidden::contains), "available 映射不得泄露不可售或跨商户异常库存");
            assertEquals(150, snap.available().size());
        }
    }

    @Test
    void candidateResolverGracefullyFallsBackOnVectorRuntimeErrorsAndSupportsDisposableBeanShutdown() throws Exception {
        var engine = mock(IAiEnginePort.class);
        when(engine.semanticProductSearch(anyString(), anyInt())).thenCallRealMethod();
        var catalog = mock(ICatalogCandidateQuery.class);
        var inventory = mock(IInventoryService.class);

        when(catalog.candidateRecall(List.of("乌龙茶"), 200)).thenReturn(List.of(new ProductCandidateSnapshot("p-1", List.of("sku-1"))));
        when(catalog.candidateRecallByIds(List.of())).thenReturn(List.of());
        when(catalog.availableOffers(List.of("sku-1"))).thenReturn(List.of(offer("sku-1", "p-1", "m-1", 500, 1L, "PUBLISHED", "ACTIVE")));
        when(inventory.stocks(List.of("sku-1"))).thenReturn(List.of(stock("m-1", "sku-1", 8, 0)));

        // 1) 向量检索抛出运行期异常（如 Milvus gRPC 断开）-> 优雅降级为纯词面召回，绝不阻断导购轮次。
        doThrow(new IllegalStateException("Milvus channel closed")).when(engine).semanticProductRanks("无糖乌龙茶", 80);
        CandidateResolver resolver = new CandidateResolver(engine, catalog, inventory);
        assertTrue(resolver instanceof DisposableBean, "CandidateResolver 应实现 DisposableBean 保障容器停机清理");
        var runtimeFallback = resolver.resolve("推荐无糖乌龙茶", new AiRecallVO("无糖乌龙茶", List.of("乌龙茶")), null);
        assertEquals(1, runtimeFallback.candidates().size());
        assertEquals("sku-1", runtimeFallback.candidates().get(0).skuId());
        assertTrue(runtimeFallback.semanticSkuIds().isEmpty());

        // 2) 向量检索抛出 UN_ERROR 运营故障 -> 同样优雅降级纯词面。
        doThrow(new AppException(ResponseCode.UN_ERROR)).when(engine).semanticProductRanks("无糖乌龙茶", 80);
        var opFallback = resolver.resolve("推荐无糖乌龙茶", new AiRecallVO("无糖乌龙茶", List.of("乌龙茶")), null);
        assertEquals(1, opFallback.candidates().size());

        // 3) DisposableBean.destroy() 干净关闭内部守护线程池，释放资源且后续调用不再复活线程池。
        ExecutorService poolBefore = (ExecutorService) ReflectionTestUtils.getField(resolver, "recallExecutor");
        assertNotNull(poolBefore);
        assertFalse(poolBefore.isShutdown());

        resolver.destroy();
        assertTrue(resolver.isClosed());
        assertTrue(poolBefore.isShutdown());
        assertTrue(poolBefore.awaitTermination(2, TimeUnit.SECONDS));
        assertNull(ReflectionTestUtils.getField(resolver, "recallExecutor"));
        // 幂等二次关闭不抛异常。
        resolver.destroy();
        resolver.close();

        reset(engine);
        var postShutdown = resolver.resolve("推荐无糖乌龙茶", new AiRecallVO("无糖乌龙茶", List.of("乌龙茶")), null);
        assertEquals(1, postShutdown.candidates().size());
        verify(engine, never()).semanticProductRanks(anyString(), anyInt());
    }

    // ==================== 4. ShoppingAiController MockMvc & Boundary Contracts ====================

    @Test
    void shoppingAiControllerEnforcesBoundaryValidationAndMockMvcErrorContracts() throws Exception {
        ShoppingAiController controller = new ShoppingAiController();
        IShoppingAiCase shopping = mock(IShoppingAiCase.class);
        ReflectionTestUtils.setField(controller, "shopping", shopping);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).setControllerAdvice(new GlobalApiExceptionHandler(MAPPER)).build();
        Principal buyer = () -> "buyer-1";

        // 1) 未登录调用 -> 401 A0004，不触发 Case。
        mvc.perform(
            post("/api/v1/ai/chat")
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest(null, "推荐钢笔")))
        )
            .andExpect(status().isUnauthorized())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        // 2) POST /ai/chat：空白问题、控制字符问题、超长问题、纯空白/控制字符 conversationId -> 400 0002。
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest(null, "   ")))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest(null, "问题含\u0000空字节")))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest("   ", "推荐文具")))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest("conv-1\n", "推荐文具")))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest(null, "a".repeat(2001))))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));

        // 3) 路径参数空白 / 控制字符 / 超长 conversationId & proposalId -> 400 0002，防止空 ID 穿透到 ConversationService。
        mvc.perform(get("/api/v1/ai/conversations/{conversationId}/messages", "   ").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(get("/api/v1/ai/conversations/{conversationId}/turn/status", "conv\t1").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(post("/api/v1/ai/conversations/{conversationId}/turn/cancel", "   ").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(get("/api/v1/ai/conversations/{conversationId}/proposals", "c".repeat(65)).principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(post("/api/v1/ai/proposals/{proposalId}/reject", "prop\n1").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));

        // 4) POST /ai/proposals/{proposalId}/confirm：空白 proposalId、重复/空白重复/控制字符/空/含 null/超 20 个 SKU 列表 -> 400 0002。
        List<String> twentyOneSkus = new ArrayList<>();
        for (int i = 1; i <= 21; i++) twentyOneSkus.add("sku-" + i);
        List<String> withNullSku = new ArrayList<>();
        withNullSku.add("sku-1");
        withNullSku.add(null);
        for (List<String> badSkus : List.of(
            List.<String>of(),
            List.of("sku-1", "sku-1"),
            List.of("sku-1", " sku-1 "),
            List.of("  "),
            List.of("sku-1\n"),
            withNullSku,
            twentyOneSkus
        )) {
            mvc.perform(
                post("/api/v1/ai/proposals/{proposalId}/confirm", "prop-1")
                    .principal(buyer)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(MAPPER.writeValueAsString(confirmRequest(badSkus)))
            )
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        }
        mvc.perform(
            post("/api/v1/ai/proposals/{proposalId}/confirm", "   ")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(confirmRequest(List.of("sku-1"))))
        )
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));

        // 5) 非法分页参数 & 调试检索控制字符/超长问题 -> 400 0002。
        mvc.perform(get("/api/v1/ai/conversations").param("page", "0").param("size", "20").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc.perform(get("/api/v1/ai/conversations").param("page", "1").param("size", "101").principal(buyer))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        KnowledgeDebugRequestDTO badDebug = new KnowledgeDebugRequestDTO();
        badDebug.setQuestion("debug\u0000query");
        mvc.perform(post("/api/v1/ai/debug/retrieval").principal(buyer).contentType(MediaType.APPLICATION_JSON).content(MAPPER.writeValueAsString(badDebug)))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));

        verifyNoInteractions(shopping);

        // 6) 正常请求与全局异常映射契约：AppException / AiTurnCancelledException / 未知异常均安全映射，不泄露内部堆栈或 SQL。
        when(shopping.chat("buyer-1", null, "推荐签字笔")).thenReturn(
            new ChatResult("conv-new", new AiAnswerVO("推荐黑色中性笔", "LOCAL_RETRIEVAL_DEMO", "BM25_DEGRADED", "签字笔", "", List.of(), List.of(), 12), null)
        );
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest("", "推荐签字笔")))
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.conversationId").value("conv-new"));

        when(shopping.chat("buyer-1", "conv-cancel", "继续")).thenThrow(new AiTurnCancelledException());
        mvc.perform(
            post("/api/v1/ai/chat")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(chatRequest("conv-cancel", "继续")))
        )
            .andExpect(status().isConflict())
            .andExpect(jsonPath("$.code").value(ResponseCode.AI_TURN_CANCELLED.getCode()));

        when(shopping.chat("buyer-1", "conv-boom", "触发故障")).thenThrow(new RuntimeException("secret-jdbc-url-password"));
        String unexpectedBody = mvc
            .perform(
                post("/api/v1/ai/chat")
                    .principal(buyer)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(MAPPER.writeValueAsString(chatRequest("conv-boom", "触发故障")))
            )
            .andExpect(status().isInternalServerError())
            .andExpect(jsonPath("$.code").value(ResponseCode.UN_ERROR.getCode()))
            .andReturn()
            .getResponse()
            .getContentAsString();
        assertFalse(unexpectedBody.contains("secret-jdbc-url-password"), "错误响应绝不得泄露内部异常正文");

        when(shopping.confirm("buyer-1", "prop-hijack", List.of("sku-1"))).thenThrow(new AppException(ResponseCode.AUTH_FORBIDDEN));
        mvc.perform(
            post("/api/v1/ai/proposals/{proposalId}/confirm", "prop-hijack")
                .principal(buyer)
                .contentType(MediaType.APPLICATION_JSON)
                .content(MAPPER.writeValueAsString(confirmRequest(List.of("sku-1"))))
        )
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));

        when(shopping.turnStatus("buyer-1", "conv-missing")).thenReturn(null);
        mvc.perform(get("/api/v1/ai/conversations/{conversationId}/turn/status", "conv-missing").principal(buyer))
            .andExpect(status().isNotFound())
            .andExpect(jsonPath("$.code").value(ResponseCode.NOT_FOUND.getCode()));

        when(shopping.turnStatus("buyer-1", "conv-run")).thenReturn(new ConversationTurnStatusVO("conv-run", "RUNNING", null));
        String statusBody = mvc
            .perform(get("/api/v1/ai/conversations/{conversationId}/turn/status", "conv-run").principal(buyer))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.status").value("RUNNING"))
            .andReturn()
            .getResponse()
            .getContentAsString();
        assertFalse(statusBody.contains("token"), "状态响应绝不得暴露内部 turn_token");
    }

    // ==================== Helpers & In-Memory Repositories ====================

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException error = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), error.getCode());
    }

    private static SkuOfferVO offer(String skuId, String productId, String merchantId, long priceCent, long version, String productStatus, String skuStatus) {
        return new SkuOfferVO(skuId, productId, merchantId, "store-1", "测试商品-" + skuId, "标准装", priceCent, version, productStatus, skuStatus, "", "描述");
    }

    private static StockVO stock(String merchantId, String skuId, long onHand, long reserved) {
        return new StockVO(merchantId, "store-1", skuId, onHand, reserved, 1L);
    }

    private static ChatRequestDTO chatRequest(String conversationId, String question) {
        ChatRequestDTO dto = new ChatRequestDTO();
        dto.setConversationId(conversationId);
        dto.setQuestion(question);
        return dto;
    }

    private static ConfirmProposalRequestDTO confirmRequest(List<String> skuIds) {
        ConfirmProposalRequestDTO dto = new ConfirmProposalRequestDTO();
        dto.setSelectedSkuIds(skuIds);
        return dto;
    }

    private static final class MutableClock extends Clock {

        private Instant current;

        MutableClock(Instant initial) {
            this.current = initial;
        }

        synchronized void advance(Duration delta) {
            this.current = this.current.plus(delta);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public synchronized Instant instant() {
            return current;
        }
    }

    /** 模拟 MySQL 行锁（SELECT ... FOR UPDATE + WHERE status='PENDING'）语义的线程安全提案仓储。 */
    private static final class InMemoryProposalRepository implements IProposalRepository {

        private final Map<String, ProposalVO> store = new HashMap<>();

        @Override
        public synchronized void insert(ProposalVO proposal) {
            store.put(proposal.id(), proposal);
        }

        @Override
        public synchronized ProposalVO proposal(String id, boolean lock) {
            return store.get(id);
        }

        @Override
        public synchronized void proposalState(String id, String status, String selectionHash) {
            ProposalVO current = store.get(id);
            if (current == null || !"PENDING".equals(current.status())) {
                throw new AppException(ResponseCode.STATE_CONFLICT);
            }
            store.put(
                id,
                new ProposalVO(current.id(), current.userId(), current.conversationId(), status, current.items(), selectionHash, current.expiresAt())
            );
        }

        @Override
        public synchronized List<ProposalVO> proposals(String user, String conversation) {
            return store
                .values()
                .stream()
                .filter(p -> user.equals(p.userId()) && conversation.equals(p.conversationId()))
                .toList();
        }
    }

    /** 严格等价于 iaidao_mapper.xml 600 秒租约 SQL CAS 语义的内存仓储。 */
    private static final class InMemoryLeaseRepository implements IConversationRepository {

        private static final class LeaseState {

            ConversationVO conversation;
            String turnToken;
            Instant turnExpiresAt;
            String turnStatus = "IDLE";
            Instant cancelRequestedAt;
        }

        private final Clock clock;
        private final Map<String, LeaseState> states = new HashMap<>();
        private final Map<String, List<MessageVO>> messages = new HashMap<>();

        InMemoryLeaseRepository(Clock clock) {
            this.clock = clock;
        }

        synchronized String activeToken(String conversationId) {
            LeaseState s = states.get(conversationId);
            return s == null ? null : s.turnToken;
        }

        @Override
        public synchronized void createConversation(ConversationVO c) {
            LeaseState state = new LeaseState();
            state.conversation = c;
            states.put(c.id(), state);
            messages.computeIfAbsent(c.id(), ignored -> new ArrayList<>());
        }

        @Override
        public synchronized ConversationVO conversation(String id) {
            LeaseState state = states.get(id);
            return state == null ? null : state.conversation;
        }

        @Override
        public synchronized List<ConversationVO> conversations(String user, int offset, int size) {
            return states
                .values()
                .stream()
                .map(s -> s.conversation)
                .filter(c -> user.equals(c.userId()))
                .skip(offset)
                .limit(size)
                .toList();
        }

        @Override
        public synchronized List<MessageVO> messages(String conversation, int limit) {
            List<MessageVO> list = messages.getOrDefault(conversation, List.of());
            int from = Math.max(0, list.size() - limit);
            return List.copyOf(list.subList(from, list.size()));
        }

        @Override
        public synchronized void append(MessageVO message) {
            messages.computeIfAbsent(message.conversationId(), ignored -> new ArrayList<>()).add(message);
        }

        @Override
        public synchronized boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
            LeaseState state = states.get(id);
            if (state == null || !actor.equals(state.conversation.userId())) return false;
            ConversationVO c = state.conversation;
            state.conversation = new ConversationVO(c.id(), c.userId(), c.title(), c.createdAt(), lastActiveAt, summary);
            return true;
        }

        @Override
        public synchronized boolean claimTurn(String id, String actor, String token) {
            LeaseState state = states.get(id);
            Instant now = clock.instant();
            if (state == null || !actor.equals(state.conversation.userId())) return false;
            boolean available = state.turnToken == null || state.turnExpiresAt == null || !state.turnExpiresAt.isAfter(now);
            if (!available) return false;
            state.turnToken = token;
            state.turnExpiresAt = now.plusSeconds(600);
            state.turnStatus = "RUNNING";
            state.cancelRequestedAt = null;
            return true;
        }

        @Override
        public synchronized boolean finishTurn(ConversationTurnVO turn) {
            LeaseState state = states.get(turn.conversationId());
            Instant now = clock.instant();
            if (state == null || !turn.userId().equals(state.conversation.userId())) return false;
            if (!turn.token().equals(state.turnToken) || !"RUNNING".equals(state.turnStatus)) return false;
            if (state.turnExpiresAt == null || !state.turnExpiresAt.isAfter(now)) return false;
            state.turnToken = null;
            state.turnExpiresAt = null;
            state.turnStatus = "IDLE";
            state.cancelRequestedAt = null;
            return true;
        }

        @Override
        public synchronized void releaseTurn(ConversationTurnVO turn) {
            LeaseState state = states.get(turn.conversationId());
            if (state == null || !turn.userId().equals(state.conversation.userId())) return;
            if (turn.token().equals(state.turnToken)) {
                state.turnToken = null;
                state.turnExpiresAt = null;
                state.turnStatus = "IDLE";
                state.cancelRequestedAt = null;
            }
        }

        @Override
        public synchronized ConversationTurnStatusVO turnStatus(String id, String actor) {
            LeaseState state = states.get(id);
            if (state == null || !actor.equals(state.conversation.userId())) return null;
            Instant now = clock.instant();
            String effective = state.turnToken == null || state.turnExpiresAt == null || !state.turnExpiresAt.isAfter(now) ? "IDLE" : state.turnStatus;
            return new ConversationTurnStatusVO(id, effective, state.cancelRequestedAt);
        }

        @Override
        public synchronized boolean requestTurnCancel(String id, String actor) {
            LeaseState state = states.get(id);
            Instant now = clock.instant();
            if (state == null || !actor.equals(state.conversation.userId())) return false;
            if (state.turnToken == null || !"RUNNING".equals(state.turnStatus) || state.turnExpiresAt == null || !state.turnExpiresAt.isAfter(now)) {
                return false;
            }
            state.turnStatus = "CANCEL_REQUESTED";
            state.cancelRequestedAt = now;
            return true;
        }
    }
}
