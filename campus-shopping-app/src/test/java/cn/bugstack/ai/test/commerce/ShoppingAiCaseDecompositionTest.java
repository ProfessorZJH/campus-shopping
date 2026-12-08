package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.cases.shoppingai.AiTurnCancelledException;
import cn.bugstack.ai.cases.shoppingai.IConversationTurnCase;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.shoppingai.IProposalConfirmationCase;
import cn.bugstack.ai.cases.shoppingai.IShoppingAiCase;
import cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiCaseImpl;
import cn.bugstack.ai.cases.shoppingai.model.ChatResult;
import cn.bugstack.ai.cases.shoppingai.model.KnowledgeDebugResult;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IConversationRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IProposalRepository;
import cn.bugstack.ai.domain.shoppingai.model.entity.AiQueryEntity;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiCitationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiProposalPreviewVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecommendationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationTurnVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ConversationVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.MessageVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalItemVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProposalVO;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.domain.shoppingai.service.IProposalService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.shoppingai.service.impl.ConversationServiceImpl;
import cn.bugstack.ai.domain.shoppingai.service.impl.ProposalServiceImpl;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.SmartLifecycle;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Wave 6 Track 6A：ShoppingAiCaseImpl 拆分与轮次/流式协调加固测试套件：
 * 1. 包级私有协作者边界、构造器兼容性与长耗时 AI 入口零事务契约；
 * 2. 控制字符/超长 Prompt 防护与历史消息条数收敛；
 * 3. 流式失败、取消竞态、已中断线程及包装 InterruptedException 路径下的 600s 租约可靠释放与零部分提案落库；
 * 4. 提案预览与最终提案双路径零幻觉 SKU 穿透；
 * 5. 跨用户会话访问拒绝（含领域层归属校验与租约用户不一致纵深防御）；
 * 6. 下游错误正文/凭据/URL/SQL/Prompt 在返回降级文案与日志中的全面脱敏。
 */
class ShoppingAiCaseDecompositionTest {

    private static final Instant BASE_TIME = Instant.parse("2026-12-07T00:30:00Z");
    private final Clock clock = Clock.fixed(BASE_TIME, ZoneOffset.UTC);

    @Test
    void decomposedCollaboratorBoundaryConstructorsAndZeroTransactionContracts() throws Exception {
        Class<?> coordinatorClass = Class.forName("cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiTurnCoordinator");
        int mods = coordinatorClass.getModifiers();
        assertFalse(Modifier.isPublic(mods), "ShoppingAiTurnCoordinator 必须保持包级私有协作者边界");
        assertFalse(Modifier.isProtected(mods), "ShoppingAiTurnCoordinator 不得声明为 protected");
        assertFalse(Modifier.isPrivate(mods), "ShoppingAiTurnCoordinator 不得声明为 private");
        assertTrue(Modifier.isFinal(mods), "ShoppingAiTurnCoordinator 应声明为 final");

        // 协作者类与所有方法均不得开启数据库事务。
        assertNull(
            AnnotatedElementUtils.findMergedAnnotation(coordinatorClass, Transactional.class),
            "ShoppingAiTurnCoordinator 类级别不得声明 @Transactional"
        );
        for (Method m : coordinatorClass.getDeclaredMethods()) {
            assertNull(AnnotatedElementUtils.findMergedAnnotation(m, Transactional.class), "ShoppingAiTurnCoordinator 方法不得开启事务: " + m.getName());
        }

        // ShoppingAiCaseImpl 契约与构造器兼容性校验。
        assertTrue(IShoppingAiCase.class.isAssignableFrom(ShoppingAiCaseImpl.class));
        assertTrue(SmartLifecycle.class.isAssignableFrom(ShoppingAiCaseImpl.class));
        assertTrue(DisposableBean.class.isAssignableFrom(ShoppingAiCaseImpl.class));
        assertNull(AnnotatedElementUtils.findMergedAnnotation(ShoppingAiCaseImpl.class, Transactional.class), "ShoppingAiCaseImpl 类级别不得开启事务");

        Constructor<ShoppingAiCaseImpl> ctor11 = ShoppingAiCaseImpl.class.getConstructor(
            IConversationService.class,
            IProposalService.class,
            IAiEnginePort.class,
            IKnowledgeCase.class,
            ICatalogService.class,
            IInventoryService.class,
            IUserAccountService.class,
            Clock.class,
            IConversationTurnCase.class,
            IProposalConfirmationCase.class,
            KnowledgeEgressPolicy.class
        );
        assertNotNull(ctor11);

        Constructor<ShoppingAiCaseImpl> ctor12 = ShoppingAiCaseImpl.class.getConstructor(
            IConversationService.class,
            IProposalService.class,
            IAiEnginePort.class,
            IKnowledgeCase.class,
            ICatalogService.class,
            IInventoryService.class,
            IUserAccountService.class,
            Clock.class,
            IConversationTurnCase.class,
            IProposalConfirmationCase.class,
            KnowledgeEgressPolicy.class,
            IOrderQueryCase.class
        );
        assertNotNull(ctor12.getAnnotation(Autowired.class), "12 参全量构造器必须保留 @Autowired 装配入口");

        // chat / chatStream（全部 5 个重载，含 SSE v2 reset 重载）与 debugRetrieval 均显式声明 Propagation.NEVER。
        List<Method> chatAndStreamMethods = Arrays.stream(ShoppingAiCaseImpl.class.getDeclaredMethods())
            .filter(m -> Modifier.isPublic(m.getModifiers()) && !m.isSynthetic())
            .filter(m -> Set.of("chat", "chatStream", "debugRetrieval").contains(m.getName()))
            .toList();
        assertEquals(7, chatAndStreamMethods.size(), "应精确覆盖 1 个 chat + 5 个 chatStream + 1 个 debugRetrieval");
        for (Method method : chatAndStreamMethods) {
            Transactional tx = AnnotatedElementUtils.findMergedAnnotation(method, Transactional.class);
            assertNotNull(tx, "长耗时 AI 入口必须显式声明 @Transactional(NEVER): " + method);
            assertEquals(Propagation.NEVER, tx.propagation(), "AI 入口绝不允许持有事务: " + method);
        }

        // SmartLifecycle 启停幂等。
        Fixture fx = new Fixture();
        ShoppingAiCaseImpl useCase = fx.newCase11();
        assertFalse(useCase.isRunning());
        useCase.start();
        assertTrue(useCase.isRunning());
        useCase.destroy();
        assertFalse(useCase.isRunning());
    }

    @Test
    void inputSanitizationRejectsControlCharsAndOversizedPromptsAndBoundsHistory() {
        Fixture fx = new Fixture();
        ShoppingAiCaseImpl useCase = fx.newCase12();

        // 1. actor 含控制字符（\0 / \r / \n / \t）或超长 -> 直接 ILLEGAL_PARAMETER，不访问账号或会话服务。
        for (String badActor : List.of("", "   ", "buyer\0id", "buyer\rid", "buyer\nid", "buyer\tid", "a".repeat(65))) {
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chat(badActor, "conv-1", "推荐笔"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chatStream(badActor, "conv-1", "推荐笔", id -> {}, b -> {}));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.turnStatus(badActor, "conv-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.requestTurnCancel(badActor, "conv-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.history(badActor, "conv-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.proposals(badActor, "conv-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.proposalViews(badActor, "conv-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.reject(badActor, "prop-1"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.debugRetrieval(badActor, "退款规则", false));
        }
        verifyNoInteractions(fx.accounts, fx.conversations, fx.engine, fx.turns);

        // 2. conversationId 含控制字符（\0 / \r / \n）或空白串或超长 -> ILLEGAL_PARAMETER，绝不申请租约。
        for (String badConv : List.of("   ", "conv\0x", "conv\r\n1", "conv\n1", "c".repeat(65))) {
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chat("buyer-1", badConv, "推荐笔记本"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chatStream("buyer-1", badConv, "推荐笔记本", id -> {}, b -> {}));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.turnStatus("buyer-1", badConv));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.requestTurnCancel("buyer-1", badConv));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.history("buyer-1", badConv));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.proposals("buyer-1", badConv));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.proposalViews("buyer-1", badConv));
        }
        verifyNoInteractions(fx.conversations, fx.engine, fx.turns);

        // 3. 含非法控制字符（\0 / BEL / ESC）或超长 prompt -> ILLEGAL_PARAMETER，绝不申请租约。
        String over2000 = "字".repeat(2001);
        String paddedOver = " ".repeat(200) + "字".repeat(1950);
        String over1000 = "查".repeat(1001);
        for (String badPrompt : List.of("", "   ", "买\0笔", "买\u0007笔", "买\u001B笔", over2000, paddedOver)) {
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chat("buyer-1", "conv-1", badPrompt));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.chatStream("buyer-1", "conv-1", badPrompt, id -> {}, b -> {}));
        }
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.debugRetrieval("buyer-1", over1000, false));
        assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.debugRetrieval("buyer-1", "含空字符\0检索", false));
        verifyNoInteractions(fx.conversations, fx.engine, fx.turns);

        // 4. 合法多行提问与空串 conversationId（新建会话）可正常放行，且超量历史消息被收敛至最新 12 条。
        ConversationTurnVO newTurn = new ConversationTurnVO("conv-new", "buyer-1", "tok-new");
        List<MessageVO> oversizedHistory = new ArrayList<>();
        for (int i = 1; i <= 25; i++) {
            oversizedHistory.add(new MessageVO("m-" + i, "conv-new", "user", "历史提问-" + i, BASE_TIME.plusSeconds(i), null));
        }
        when(fx.conversations.beginTurn("buyer-1", null, "第一行\n第二行\t补充")).thenReturn(newTurn);
        when(fx.conversations.messages("buyer-1", "conv-new", 12)).thenReturn(oversizedHistory);
        when(fx.engine.query(any())).thenReturn(new AiAnswerVO("正常回答", "LLM", "REMOTE_EMBEDDING", "第一行", "", List.of(), List.of(), 15));

        ChatResult result = useCase.chat("buyer-1", "", "第一行\n第二行\t补充");
        assertEquals("conv-new", result.conversationId());
        ArgumentCaptor<AiQueryEntity> queryCaptor = ArgumentCaptor.forClass(AiQueryEntity.class);
        verify(fx.engine).query(queryCaptor.capture());
        List<MessageVO> forwardedHistory = queryCaptor.getValue().history();
        assertEquals(12, forwardedHistory.size(), "进入 AI 引擎的历史上下文必须收敛到最新 12 条");
        assertEquals("m-14", forwardedHistory.get(0).id());
        assertEquals("m-25", forwardedHistory.get(11).id());
    }

    @Test
    void streamingFailureCancellationAndInterruptAlwaysReleaseLeaseWithoutWritingPartialProposal() {
        Fixture fx = new Fixture();
        fx.stubLiveSku("sku-1", "p-1", 600L, 5);
        ShoppingAiCaseImpl useCase = fx.newCase11();

        // 场景 A：流式已发出 proposal_preview 后发生未捕获 RuntimeException -> 租约释放、零提案落库、无敏感异常泄漏。
        ConversationTurnVO previewFailTurn = new ConversationTurnVO("conv-pfail", "buyer-1", "tok-pfail");
        when(fx.conversations.beginTurn("buyer-1", "conv-pfail", "推荐乌龙茶")).thenReturn(previewFailTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-pfail")).thenReturn(new ConversationTurnStatusVO("conv-pfail", "RUNNING", null));
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            previewCb.accept(new AiProposalPreviewVO(List.of(new AiRecommendationVO("sku-1", 1, "推荐")), "preview"));
            throw new IllegalStateException("downstream crash Bearer sk-secret-abc");
        })
            .when(fx.engine)
            .queryStream(any(), any(), any(), any());

        List<List<ProposalItemVO>> previews = new ArrayList<>();
        AppException streamErr = assertThrows(AppException.class, () ->
            useCase.chatStream("buyer-1", "conv-pfail", "推荐乌龙茶", id -> {}, s -> {}, d -> {}, previews::add, b -> {})
        );
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), streamErr.getCode());
        assertEquals(ResponseCode.AI_UNAVAILABLE.getInfo(), streamErr.getInfo());
        assertEquals(1, previews.size());
        verify(fx.conversations).releaseTurn(previewFailTurn);
        verifyNoInteractions(fx.turns);

        // 场景 B：下游抛出包装了 InterruptedException 的运行时异常（未提前置位线程中断）-> 释放租约时中断位为 false，返回后恢复为 true！
        ConversationTurnVO wrappedIntTurn = new ConversationTurnVO("conv-wint", "buyer-1", "tok-wint");
        when(fx.conversations.beginTurn("buyer-1", "conv-wint", "推荐乌龙茶")).thenReturn(wrappedIntTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-wint")).thenReturn(new ConversationTurnStatusVO("conv-wint", "RUNNING", null));
        AtomicBoolean interruptedDuringRelease = new AtomicBoolean(true);
        doAnswer(inv -> {
            interruptedDuringRelease.set(Thread.currentThread().isInterrupted());
            return null;
        })
            .when(fx.conversations)
            .releaseTurn(wrappedIntTurn);
        doAnswer(inv -> {
            throw new RuntimeException("stream interrupted", new InterruptedException("shutdown-now"));
        })
            .when(fx.engine)
            .queryStream(any(), any(), any());

        try {
            AppException err = assertThrows(AppException.class, () ->
                useCase.chatStream("buyer-1", "conv-wint", "推荐乌龙茶", id -> {}, s -> {}, d -> {}, b -> {})
            );
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            assertFalse(interruptedDuringRelease.get(), "释放租约访问数据库时必须临时清除中断标志");
            assertTrue(Thread.currentThread().isInterrupted(), "包装的 InterruptedException 不得被吞掉，必须恢复线程中断位");
            verify(fx.conversations).releaseTurn(wrappedIntTurn);
            verifyNoInteractions(fx.turns);
        } finally {
            Thread.interrupted();
        }

        // 场景 C：已中断线程上的取消异常 -> 租约释放且线程中断位保持为 true。
        ConversationTurnVO cancelIntTurn = new ConversationTurnVO("conv-cint", "buyer-1", "tok-cint");
        when(fx.conversations.beginTurn("buyer-1", "conv-cint", "推荐乌龙茶")).thenReturn(cancelIntTurn);
        AtomicReference<String> cancelState = new AtomicReference<>("RUNNING");
        when(fx.conversations.turnStatus("buyer-1", "conv-cint")).thenAnswer(inv -> new ConversationTurnStatusVO("conv-cint", cancelState.get(), null));
        AtomicBoolean interruptedDuringCancelRelease = new AtomicBoolean(true);
        doAnswer(inv -> {
            interruptedDuringCancelRelease.set(Thread.currentThread().isInterrupted());
            return null;
        })
            .when(fx.conversations)
            .releaseTurn(cancelIntTurn);
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            cancelState.set("CANCEL_REQUESTED");
            Thread.currentThread().interrupt();
            deltaCb.accept("部分输出");
            return new AiAnswerVO("不应完成", "LLM", "REMOTE_EMBEDDING", "乌龙茶", "", List.of(), List.of(), 5);
        })
            .when(fx.engine)
            .queryStream(any(), any(), any());

        try {
            assertThrows(AiTurnCancelledException.class, () -> useCase.chatStream("buyer-1", "conv-cint", "推荐乌龙茶", id -> {}, s -> {}, d -> {}, b -> {}));
            assertFalse(interruptedDuringCancelRelease.get());
            assertTrue(Thread.currentThread().isInterrupted());
            verify(fx.conversations).releaseTurn(cancelIntTurn);
            verifyNoInteractions(fx.turns);
        } finally {
            Thread.interrupted();
        }

        // 场景 D：turns.complete 因并发取消竞态返回 STATE_CONFLICT 且此时状态已变为 CANCEL_REQUESTED -> 准确抛出 AiTurnCancelledException 并释放租约。
        ConversationTurnVO raceCancelTurn = new ConversationTurnVO("conv-race-cancel", "buyer-1", "tok-race-cancel");
        when(fx.conversations.beginTurn("buyer-1", "conv-race-cancel", "推荐乌龙茶")).thenReturn(raceCancelTurn);
        AtomicReference<String> raceState = new AtomicReference<>("RUNNING");
        when(fx.conversations.turnStatus("buyer-1", "conv-race-cancel")).thenAnswer(inv ->
            new ConversationTurnStatusVO("conv-race-cancel", raceState.get(), null)
        );
        when(fx.engine.query(any())).thenReturn(
            new AiAnswerVO("推荐这款乌龙茶", "LLM", "REMOTE_EMBEDDING", "乌龙茶", "", List.of(), List.of(new AiRecommendationVO("sku-1", 1, "清爽")), 10)
        );
        when(fx.turns.complete(eq(raceCancelTurn), anyString(), anyString(), anyList(), anyList(), any(), anyString())).thenAnswer(inv -> {
            raceState.set("CANCEL_REQUESTED");
            throw new AppException(ResponseCode.STATE_CONFLICT);
        });

        assertThrows(AiTurnCancelledException.class, () -> useCase.chat("buyer-1", "conv-race-cancel", "推荐乌龙茶"));
        verify(fx.conversations).releaseTurn(raceCancelTurn);

        // 场景 E：conversationReady 回调抛错或流式期间抛出致命 Error -> 同样必须释放租约。
        ConversationTurnVO readyFailTurn = new ConversationTurnVO("conv-ready-fail", "buyer-1", "tok-ready-fail");
        when(fx.conversations.beginTurn("buyer-1", "conv-ready-fail", "推荐乌龙茶")).thenReturn(readyFailTurn);
        AppException readyErr = assertThrows(AppException.class, () ->
            useCase.chatStream(
                "buyer-1",
                "conv-ready-fail",
                "推荐乌龙茶",
                id -> {
                    throw new IllegalStateException("emitter exploded");
                },
                b -> {}
            )
        );
        assertEquals(ResponseCode.UN_ERROR.getCode(), readyErr.getCode());
        verify(fx.conversations).releaseTurn(readyFailTurn);

        ConversationTurnVO fatalTurn = new ConversationTurnVO("conv-fatal", "buyer-1", "tok-fatal");
        when(fx.conversations.beginTurn("buyer-1", "conv-fatal", "推荐乌龙茶")).thenReturn(fatalTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-fatal")).thenReturn(new ConversationTurnStatusVO("conv-fatal", "RUNNING", null));
        doThrow(new AssertionError("simulated fatal error")).when(fx.engine).queryStream(any(), any(), any());
        assertThrows(AssertionError.class, () -> useCase.chatStream("buyer-1", "conv-fatal", "推荐乌龙茶", id -> {}, s -> {}, d -> {}, b -> {}));
        verify(fx.conversations).releaseTurn(fatalTurn);
    }

    @Test
    void hallucinatedSkusAreStrippedFromBothProposalPreviewAndFinalProposal() {
        Fixture fx = new Fixture();
        fx.stubLiveSku("sku-real-1", "p-real-1", 600L, 2);
        ShoppingAiCaseImpl useCase = fx.newCase11();

        // 1. 混合输出：伪造 SKU、控制字符 SKU 与真实 SKU 混在一起 -> 预览与最终提案均只保留经 Java 复核的真实 SKU。
        ConversationTurnVO mixedTurn = new ConversationTurnVO("conv-mixed", "buyer-1", "tok-mixed");
        when(fx.conversations.beginTurn("buyer-1", "conv-mixed", "推荐无糖乌龙茶")).thenReturn(mixedTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-mixed")).thenReturn(new ConversationTurnStatusVO("conv-mixed", "RUNNING", null));
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            previewCb.accept(
                new AiProposalPreviewVO(
                    List.of(
                        new AiRecommendationVO("sku-hallucinated-999", 1, "模型编造的商品"),
                        new AiRecommendationVO("sku-bad\ninjected", 1, "注入SKU"),
                        new AiRecommendationVO("sku-real-1", 50, "真实乌龙茶"),
                        new AiRecommendationVO("sku-real-1", 1, "重复条目")
                    ),
                    "preview"
                )
            );
            return new AiAnswerVO(
                "为你推荐这款无糖乌龙茶。",
                "LLM",
                "REMOTE_EMBEDDING",
                "无糖乌龙茶",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-hallucinated-999", 1, "模型编造的商品"), new AiRecommendationVO("sku-real-1", 1, "低糖清爽")),
                30
            );
        })
            .when(fx.engine)
            .queryStream(any(), any(), any(), any());

        List<List<ProposalItemVO>> previews = new ArrayList<>();
        ChatResult mixedResult = useCase.chatStream("buyer-1", "conv-mixed", "推荐无糖乌龙茶", id -> {}, s -> {}, d -> {}, previews::add, b -> {});

        assertEquals(1, previews.size());
        assertEquals(1, previews.get(0).size(), "提案预览必须剥离全部幻觉与非法 SKU");
        assertEquals("sku-real-1", previews.get(0).get(0).skuId());
        assertEquals(2, previews.get(0).get(0).quantity(), "预览数量必须受实时库存上限约束");
        assertEquals(600L, previews.get(0).get(0).priceCent());

        assertEquals(1, mixedResult.answer().recommendations().size());
        assertEquals("sku-real-1", mixedResult.answer().recommendations().get(0).skuId());

        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<ProposalItemVO>> itemsCaptor = ArgumentCaptor.forClass(List.class);
        verify(fx.turns).complete(eq(mixedTurn), eq("推荐无糖乌龙茶"), anyString(), itemsCaptor.capture(), eq(List.of()), any(), anyString());
        assertEquals(1, itemsCaptor.getValue().size());
        assertEquals("sku-real-1", itemsCaptor.getValue().get(0).skuId());
        assertEquals(600L, itemsCaptor.getValue().get(0).priceCent());

        // 2. 纯幻觉输出：AI 仅返回不存在的 SKU -> 预览不触发、最终提案为空且拒绝模型幻觉文案。
        reset(fx.turns);
        ConversationTurnVO ghostTurn = new ConversationTurnVO("conv-ghost", "buyer-1", "tok-ghost");
        when(fx.conversations.beginTurn("buyer-1", "conv-ghost", "推荐无糖乌龙茶")).thenReturn(ghostTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-ghost")).thenReturn(new ConversationTurnStatusVO("conv-ghost", "RUNNING", null));
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            previewCb.accept(new AiProposalPreviewVO(List.of(new AiRecommendationVO("sku-ghost-only", 1, "幻觉商品")), "preview"));
            return new AiAnswerVO(
                "强推这款不存在的神秘特价商品 sku-ghost-only！",
                "LLM",
                "REMOTE_EMBEDDING",
                "无糖乌龙茶",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-ghost-only", 1, "幻觉商品")),
                25
            );
        })
            .when(fx.engine)
            .queryStream(any(), any(), any(), any());

        List<List<ProposalItemVO>> ghostPreviews = new ArrayList<>();
        ChatResult ghostResult = useCase.chatStream("buyer-1", "conv-ghost", "推荐无糖乌龙茶", id -> {}, s -> {}, d -> {}, ghostPreviews::add, b -> {});
        assertTrue(ghostPreviews.isEmpty(), "仅含幻觉 SKU 的提案预览绝不得下发给前端");
        assertTrue(ghostResult.answer().recommendations().isEmpty());
        assertFalse(ghostResult.answer().answer().contains("sku-ghost-only"), "全部推荐被剔除后必须丢弃模型幻觉文案");
        assertTrue(ghostResult.answer().answer().contains("当前没有可核实且满足要求的商品"));
        verify(fx.turns).complete(eq(ghostTurn), eq("推荐无糖乌龙茶"), anyString(), eq(List.of()), eq(List.of()), any(), anyString());
    }

    @Test
    void crossUserConversationAccessIsDeniedAcrossAllOperations() {
        // 1. 真实 ConversationServiceImpl + ProposalServiceImpl 归属隔离验证。
        InMemoryConversationRepo convRepo = new InMemoryConversationRepo();
        InMemoryProposalRepo proposalRepo = new InMemoryProposalRepo();
        ConversationServiceImpl realConversations = new ConversationServiceImpl(convRepo, clock);
        ProposalServiceImpl realProposals = new ProposalServiceImpl(proposalRepo, clock, realConversations);
        convRepo.createConversation(new ConversationVO("conv-owner", "buyer-owner", "隐私会话", BASE_TIME));

        Fixture fx = new Fixture();
        ShoppingAiCaseImpl useCase = new ShoppingAiCaseImpl(
            realConversations,
            realProposals,
            fx.engine,
            fx.knowledge,
            fx.catalog,
            fx.inventory,
            fx.accounts,
            clock,
            fx.turns,
            fx.confirmation,
            new KnowledgeEgressPolicy("", "")
        );

        assertCode(ResponseCode.NOT_FOUND, () -> useCase.chat("attacker", "conv-owner", "偷看他人会话"));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.chatStream("attacker", "conv-owner", "偷看他人会话", id -> {}, b -> {}));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.turnStatus("attacker", "conv-owner"));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.requestTurnCancel("attacker", "conv-owner"));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.history("attacker", "conv-owner"));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.proposals("attacker", "conv-owner"));
        assertCode(ResponseCode.NOT_FOUND, () -> useCase.proposalViews("attacker", "conv-owner"));
        verifyNoInteractions(fx.engine, fx.turns);

        // 2. 纵深防御：即使底层 IConversationService 异常返回了其他用户的租约，Coordinator 也直接拒绝 AUTH_FORBIDDEN 且绝不误释放他人租约。
        IConversationService leakyConversations = mock(IConversationService.class);
        ConversationTurnVO foreignTurn = new ConversationTurnVO("conv-owner", "buyer-owner", "tok-victim");
        when(leakyConversations.beginTurn("attacker", "conv-owner", "越权提问")).thenReturn(foreignTurn);
        ShoppingAiCaseImpl defended = new ShoppingAiCaseImpl(
            leakyConversations,
            fx.proposals,
            fx.engine,
            fx.knowledge,
            fx.catalog,
            fx.inventory,
            fx.accounts,
            clock,
            fx.turns,
            fx.confirmation,
            new KnowledgeEgressPolicy("", "")
        );

        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> defended.chat("attacker", "conv-owner", "越权提问"));
        verify(leakyConversations, never()).releaseTurn(any());
        verifyNoInteractions(fx.engine, fx.turns);
    }

    @Test
    void fallbackRedactionNeverLeaksDownstreamErrorBodySecretsUrlsSqlOrPromptInOutputOrLogs() {
        Logger coordinatorLogger = (Logger) LoggerFactory.getLogger("cn.bugstack.ai.cases.shoppingai.impl.ShoppingAiTurnCoordinator");
        Logger caseLogger = (Logger) LoggerFactory.getLogger(ShoppingAiCaseImpl.class);
        ListAppender<ILoggingEvent> appender = new ListAppender<>();
        appender.start();
        coordinatorLogger.addAppender(appender);
        caseLogger.addAppender(appender);

        String secretToken = "sk-live-SUPERSECRET999";
        String internalUrl = "http://10.9.8.7:8000/v1/chat";
        String sqlFragment = "SELECT * FROM iam_user WHERE id=1";
        String userPrompt = "请帮我挑一款二十元以内宿舍静音无糖乌龙茶饮品";
        String releaseSecret = "jdbc:mysql://10.0.0.2:3306/campus?password=db-secret-xyz";

        try {
            Fixture fx = new Fixture();
            fx.stubLiveSku("sku-1", "p-1", 600L, 10);
            ShoppingAiCaseImpl useCase = fx.newCase11();

            // 1. 下游抛出含密钥/URL/SQL/Prompt 的原始异常，同时释放租约失败携带数据库密码 -> 返回异常与日志均零泄漏。
            ConversationTurnVO leakTurn = new ConversationTurnVO("conv-leak-ex", "buyer-1", "tok-leak-ex");
            when(fx.conversations.beginTurn("buyer-1", "conv-leak-ex", userPrompt)).thenReturn(leakTurn);
            when(fx.conversations.turnStatus("buyer-1", "conv-leak-ex")).thenReturn(new ConversationTurnStatusVO("conv-leak-ex", "RUNNING", null));
            doThrow(new IllegalStateException("HTTP/1.1 502 Bearer " + secretToken + " url=" + internalUrl + " sql=" + sqlFragment + " prompt=" + userPrompt))
                .when(fx.engine)
                .query(any());
            doThrow(new IllegalStateException("pool error " + releaseSecret))
                .when(fx.conversations)
                .releaseTurn(leakTurn);

            AppException thrown = assertThrows(AppException.class, () -> useCase.chat("buyer-1", "conv-leak-ex", userPrompt));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), thrown.getCode());
            assertEquals(ResponseCode.AI_UNAVAILABLE.getInfo(), thrown.getInfo());
            assertRedacted(thrown.getInfo(), secretToken, internalUrl, sqlFragment, userPrompt, releaseSecret, "Bearer");

            // 2. 下游返回带泄露消息的运维 AppException -> 同样归一化为安全标准提示。
            ConversationTurnVO appLeakTurn = new ConversationTurnVO("conv-app-leak", "buyer-1", "tok-app-leak");
            when(fx.conversations.beginTurn("buyer-1", "conv-app-leak", userPrompt)).thenReturn(appLeakTurn);
            when(fx.conversations.turnStatus("buyer-1", "conv-app-leak")).thenReturn(new ConversationTurnStatusVO("conv-app-leak", "RUNNING", null));
            doThrow(new AppException(ResponseCode.AI_UNAVAILABLE.getCode(), "raw body Bearer " + secretToken))
                .when(fx.engine)
                .query(any());

            AppException normalized = assertThrows(AppException.class, () -> useCase.chat("buyer-1", "conv-app-leak", userPrompt));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), normalized.getCode());
            assertEquals(ResponseCode.AI_UNAVAILABLE.getInfo(), normalized.getInfo());
            assertRedacted(normalized.getInfo(), secretToken, "Bearer");

            // 3. LOCAL_FALLBACK 返回体在 answer / warning / rewrittenQuery 中夹带下游错误正文、密钥与 Prompt -> 全面脱敏。
            ConversationTurnVO fbTurn = new ConversationTurnVO("conv-fallback", "buyer-1", "tok-fallback");
            when(fx.conversations.beginTurn("buyer-1", "conv-fallback", userPrompt)).thenReturn(fbTurn);
            when(fx.conversations.turnStatus("buyer-1", "conv-fallback")).thenReturn(new ConversationTurnStatusVO("conv-fallback", "RUNNING", null));
            doReturn(
                new AiAnswerVO(
                    "Traceback (most recent call last): Bearer " + secretToken + " " + internalUrl,
                    "LOCAL_FALLBACK",
                    "BM25_DEGRADED",
                    "Bearer " + secretToken,
                    "Upstream failed for " + userPrompt + " via " + internalUrl + " Bearer " + secretToken,
                    List.of(),
                    List.of(new AiRecommendationVO("sku-1", 1, "报错来源 " + internalUrl)),
                    40
                )
            )
                .when(fx.engine)
                .query(any());

            ChatResult fallbackResult = useCase.chat("buyer-1", "conv-fallback", userPrompt);
            assertEquals("智能服务已降级为安全模式，未执行任何购物操作。", fallbackResult.answer().warning());
            assertEquals("", fallbackResult.answer().rewrittenQuery());
            assertRedacted(fallbackResult.answer().answer(), secretToken, internalUrl, sqlFragment, "Traceback", "Bearer");
            assertRedacted(fallbackResult.answer().warning(), secretToken, internalUrl, userPrompt, "Bearer");
            assertEquals(1, fallbackResult.answer().recommendations().size());
            assertRedacted(fallbackResult.answer().recommendations().get(0).reason(), internalUrl);
            assertTrue(fallbackResult.answer().recommendations().get(0).reason().contains("以当前商品卡片为准"));

            // 4. LLM 模式文案夹带下游密钥/堆栈时回退为 Java 确定性安全文案，且合法中文降级告警不受误伤。
            ConversationTurnVO llmLeakTurn = new ConversationTurnVO("conv-llm-leak", "buyer-1", "tok-llm-leak");
            when(fx.conversations.beginTurn("buyer-1", "conv-llm-leak", "推荐无糖乌龙茶")).thenReturn(llmLeakTurn);
            when(fx.conversations.turnStatus("buyer-1", "conv-llm-leak")).thenReturn(new ConversationTurnStatusVO("conv-llm-leak", "RUNNING", null));
            doReturn(
                new AiAnswerVO(
                    "抱歉，调用失败 java.sql.SQLException: " + sqlFragment + " Bearer " + secretToken,
                    "LLM",
                    "REMOTE_EMBEDDING",
                    "无糖乌龙茶",
                    "远程模型不可用或未提供有效建议，已降级为本地检索；未执行任何购物操作。",
                    List.of(),
                    List.of(new AiRecommendationVO("sku-1", 1, "低糖解腻")),
                    35
                )
            )
                .when(fx.engine)
                .query(any());

            ChatResult llmFallback = useCase.chat("buyer-1", "conv-llm-leak", "推荐无糖乌龙茶");
            assertRedacted(llmFallback.answer().answer(), secretToken, sqlFragment, "SQLException", "Bearer");
            assertTrue(llmFallback.answer().answer().contains("无糖乌龙茶"));
            assertEquals("远程模型不可用或未提供有效建议，已降级为本地检索；未执行任何购物操作。", llmFallback.answer().warning());

            // 5. debugRetrieval 同样对泄露的预览正文与告警做脱敏。
            when(fx.knowledge.readableScope("admin-1")).thenReturn(List.of(new KnowledgeScopeVO("doc-1", "退款说明", "PUBLIC")));
            when(fx.knowledge.citationDocuments("admin-1", List.of("doc-1"))).thenReturn(
                List.of(
                    new KnowledgeDocumentVO("doc-1", "root-1", "base-1", "退款说明", null, "PUBLIC", 1, "PUBLISHED", "READY", "七天无理由退款", "", BASE_TIME)
                )
            );
            doReturn(
                new AiAnswerVO(
                    "调试泄露 Bearer " + secretToken,
                    "LLM",
                    "REMOTE_EMBEDDING",
                    "退款规则",
                    "X-Service-Key: " + secretToken,
                    List.of(new AiCitationVO("doc-1", "c-1", "退款说明", "七天无理由退款", 1.0)),
                    List.of(),
                    12
                )
            )
                .when(fx.engine)
                .query(any());
            KnowledgeDebugResult debugResult = useCase.debugRetrieval("admin-1", "退款规则", true);
            assertRedacted(debugResult.answerPreview(), secretToken, "Bearer");
            assertRedacted(debugResult.warning(), secretToken, "X-Service-Key");
            assertEquals("智能服务已降级为安全模式，未执行任何购物操作。", debugResult.warning());

            // 6. 核对全部捕获日志：不得出现密钥、URL、SQL、数据库密码或用户 Prompt 原文。
            String allLogs = appender.list
                .stream()
                .map(ILoggingEvent::getFormattedMessage)
                .reduce("", (a, b) -> a + "\n" + b);
            assertFalse(allLogs.isBlank(), "故障路径应记录脱敏诊断日志");
            assertRedacted(allLogs, secretToken, internalUrl, sqlFragment, userPrompt, releaseSecret, "db-secret-xyz");
        } finally {
            coordinatorLogger.detachAppender(appender);
            caseLogger.detachAppender(appender);
            appender.stop();
        }
    }

    @Test
    void releaseTurnDbFailureNeverMasksCancelOrInterruptAndKnowledgeRevocationBlocksOutput() {
        Fixture fx = new Fixture();
        fx.stubLiveSku("sku-1", "p-1", 600L, 5);
        ShoppingAiCaseImpl useCase = fx.newCase11();

        // 1. 取消 + 线程已中断 + releaseTurn 抛出瞬时数据库异常 -> 绝不掩盖 AiTurnCancelledException，也不丢失中断位。
        ConversationTurnVO cancelDbFailTurn = new ConversationTurnVO("conv-cancel-dbfail", "buyer-1", "tok-cancel-dbfail");
        when(fx.conversations.beginTurn("buyer-1", "conv-cancel-dbfail", "推荐乌龙茶")).thenReturn(cancelDbFailTurn);
        AtomicReference<String> turnState = new AtomicReference<>("RUNNING");
        when(fx.conversations.turnStatus("buyer-1", "conv-cancel-dbfail")).thenAnswer(inv ->
            new ConversationTurnStatusVO("conv-cancel-dbfail", turnState.get(), null)
        );
        AtomicBoolean interruptedDuringDbFail = new AtomicBoolean(true);
        IllegalStateException transientDbFailure = new IllegalStateException("transient jdbc:mysql://10.0.0.9:3306/campus");
        doAnswer(inv -> {
            interruptedDuringDbFail.set(Thread.currentThread().isInterrupted());
            throw transientDbFailure;
        })
            .when(fx.conversations)
            .releaseTurn(cancelDbFailTurn);
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            turnState.set("CANCEL_REQUESTED");
            Thread.currentThread().interrupt();
            deltaCb.accept("已取消片段");
            return new AiAnswerVO("不应落库", "LLM", "REMOTE_EMBEDDING", "乌龙茶", "", List.of(), List.of(), 5);
        })
            .when(fx.engine)
            .queryStream(any(), any(), any());

        try {
            AiTurnCancelledException cancelled = assertThrows(AiTurnCancelledException.class, () ->
                useCase.chatStream("buyer-1", "conv-cancel-dbfail", "推荐乌龙茶", id -> {}, s -> {}, d -> {}, b -> {})
            );
            assertFalse(interruptedDuringDbFail.get(), "释放租约访问数据库时必须临时清除中断标志");
            assertTrue(Thread.currentThread().isInterrupted(), "releaseTurn 失败后必须恢复原线程中断状态");
            assertEquals(1, cancelled.getSuppressed().length);
            assertSame(transientDbFailure, cancelled.getSuppressed()[0]);
            verifyNoInteractions(fx.turns);
        } finally {
            Thread.interrupted();
        }

        // 2. 轮次中撤销知识 ACL：在“召回后/AI 响应后”与“提交前”任一检查点撤销，均阻断输出、零落库并释放租约。
        KnowledgeScopeVO secretDoc = new KnowledgeScopeVO("doc-acl-1", "内部退款细则", "MERCHANT_INTERNAL", "base-1", "m-1");
        KnowledgeDocumentVO secretDocBody = new KnowledgeDocumentVO(
            "doc-acl-1",
            "root-acl-1",
            "base-1",
            "内部退款细则",
            "m-1",
            "MERCHANT_INTERNAL",
            1,
            "PUBLISHED",
            "READY",
            "仅限授权商户查看的内部核销流程",
            "",
            BASE_TIME
        );
        when(fx.knowledge.citationDocuments("buyer-1", List.of("doc-acl-1"))).thenReturn(List.of(secretDocBody));
        when(fx.engine.query(any())).thenReturn(
            new AiAnswerVO(
                "内部规则正文",
                "LLM",
                "REMOTE_EMBEDDING",
                "退款流程",
                "",
                List.of(new AiCitationVO("doc-acl-1", "chunk-acl", "内部退款细则", "仅限授权商户查看的内部核销流程", 0.9)),
                List.of(),
                12
            )
        );

        // 2a. Check 1 -> Check 2 之间撤权。
        ConversationTurnVO revokeMidTurn = new ConversationTurnVO("conv-revoke-mid", "buyer-1", "tok-revoke-mid");
        when(fx.conversations.beginTurn("buyer-1", "conv-revoke-mid", "退款流程怎么走？")).thenReturn(revokeMidTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-revoke-mid")).thenReturn(new ConversationTurnStatusVO("conv-revoke-mid", "RUNNING", null));
        when(fx.knowledge.readableScope("buyer-1")).thenReturn(List.of(secretDoc), List.of());
        assertCode(ResponseCode.KNOWLEDGE_NOT_READY, () -> useCase.chat("buyer-1", "conv-revoke-mid", "退款流程怎么走？"));
        verify(fx.conversations).releaseTurn(revokeMidTurn);
        verifyNoInteractions(fx.turns);

        // 2b. Check 2 -> Check 3（落库前）撤权。
        ConversationTurnVO revokeCommitTurn = new ConversationTurnVO("conv-revoke-commit", "buyer-1", "tok-revoke-commit");
        when(fx.conversations.beginTurn("buyer-1", "conv-revoke-commit", "退款流程怎么走？")).thenReturn(revokeCommitTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-revoke-commit")).thenReturn(new ConversationTurnStatusVO("conv-revoke-commit", "RUNNING", null));
        when(fx.knowledge.readableScope("buyer-1")).thenReturn(List.of(secretDoc), List.of(secretDoc), List.of());
        assertCode(ResponseCode.KNOWLEDGE_NOT_READY, () -> useCase.chat("buyer-1", "conv-revoke-commit", "退款流程怎么走？"));
        verify(fx.conversations).releaseTurn(revokeCommitTurn);
        verifyNoInteractions(fx.turns);

        // 2c. AI 返回含 null 引用条目时 fail-closed（KNOWLEDGE_NOT_READY），不抛未捕获 NPE。
        ConversationTurnVO nullCitationTurn = new ConversationTurnVO("conv-null-cit", "buyer-1", "tok-null-cit");
        when(fx.conversations.beginTurn("buyer-1", "conv-null-cit", "退款流程怎么走？")).thenReturn(nullCitationTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-null-cit")).thenReturn(new ConversationTurnStatusVO("conv-null-cit", "RUNNING", null));
        when(fx.knowledge.readableScope("buyer-1")).thenReturn(List.of(secretDoc));
        when(fx.engine.query(any())).thenReturn(
            new AiAnswerVO("回答", "LLM", "REMOTE_EMBEDDING", "退款流程", "", Arrays.asList((AiCitationVO) null), List.of(), 8)
        );
        assertCode(ResponseCode.KNOWLEDGE_NOT_READY, () -> useCase.chat("buyer-1", "conv-null-cit", "退款流程怎么走？"));
        verify(fx.conversations).releaseTurn(nullCitationTurn);
        verifyNoInteractions(fx.turns);
    }

    @Test
    void proposalQuantityBoundsNullRecommendationsStreamingDeltaRedactionAndDebugRecallSanitization() {
        Fixture fx = new Fixture();
        fx.stubLiveSku("sku-live-1", "p-live-1", 850L, 4);
        ShoppingAiCaseImpl useCase = fx.newCase12();

        // 1. 预览与最终提案：负数/0/超过 99 的数量、null 推荐项均被剥离，仅合法条目使用 Java 实时候选价格与商户归属。
        ConversationTurnVO qtyTurn = new ConversationTurnVO("conv-qty", "buyer-1", "tok-qty");
        when(fx.conversations.beginTurn("buyer-1", "conv-qty", "预算20元以内推荐一款无糖乌龙茶，自习提神")).thenReturn(qtyTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-qty")).thenReturn(new ConversationTurnStatusVO("conv-qty", "RUNNING", null));
        doAnswer(inv -> {
            @SuppressWarnings("unchecked")
            Consumer<String> deltaCb = inv.getArgument(2);
            @SuppressWarnings("unchecked")
            Consumer<AiProposalPreviewVO> previewCb = inv.getArgument(3);
            // 先下发安全文本与预览卡片（验证非法数量过滤与库存收敛），再注入敏感分片触发 CR-09 熔断中止后续未检流。
            deltaCb.accept("为你推荐这款无糖乌龙茶，");
            deltaCb.accept("兼容 disk-123456 便携杯套，");
            deltaCb.accept("清爽解腻。");
            previewCb.accept(
                new AiProposalPreviewVO(
                    List.of(
                        new AiRecommendationVO("sku-live-1", 0, "零数量"),
                        new AiRecommendationVO("sku-live-1", -3, "负数量"),
                        new AiRecommendationVO("sku-live-1", 120, "超限数量")
                    ),
                    "preview"
                )
            );
            previewCb.accept(new AiProposalPreviewVO(List.of(new AiRecommendationVO("sku-live-1", 10, "合法范围但超库存需收敛")), "preview"));
            deltaCb.accept("泄露 Bearer sk-live-STREAMSECRET999 不得下发");
            deltaCb.accept("Bear");
            deltaCb.accept("er sk-live-SPLITSECRET888");
            deltaCb.accept("X-Service-Key 内部头泄露");
            deltaCb.accept("rediss://:redispass@10.0.0.8:6379/0");
            deltaCb.accept("敏感触发后不得继续透传");
            return new AiAnswerVO(
                "为你推荐这款无糖乌龙茶（兼容 disk-123456 便携杯套），价格实惠。",
                "LLM",
                "REMOTE_EMBEDDING",
                "无糖乌龙茶",
                "File \"/app/main.py\", line 42, in handle",
                List.of(),
                Arrays.asList(
                    null,
                    new AiRecommendationVO("sku-live-1", -2, "负数量"),
                    new AiRecommendationVO("sku-live-1", 0, "零数量"),
                    new AiRecommendationVO("sku-live-1", 100, "超99数量"),
                    new AiRecommendationVO("sku-live-1", 2, "key_sk-live-REASONSECRET777")
                ),
                18
            );
        })
            .when(fx.engine)
            .queryStream(any(), any(), any(), any());

        List<String> receivedDeltas = new ArrayList<>();
        List<List<ProposalItemVO>> receivedPreviews = new ArrayList<>();
        ChatResult result = useCase.chatStream(
            "buyer-1",
            "conv-qty",
            "预算20元以内推荐一款无糖乌龙茶，自习提神",
            id -> {},
            s -> {},
            receivedDeltas::add,
            receivedPreviews::add,
            b -> {}
        );

        String joinedDeltas = String.join("", receivedDeltas);
        assertTrue(joinedDeltas.contains("为你推荐这款无糖乌龙茶"), "合法中文流式增量应正常透传");
        assertTrue(joinedDeltas.contains("disk-123456"), "正常英文编号 disk-123456 不得被误判为 sk- 密钥");
        assertTrue(joinedDeltas.contains("清爽解腻。"));
        assertFalse(joinedDeltas.contains("敏感触发后不得继续透传"), "触发敏感流熔断后后续未检草稿不得继续透传");
        assertRedacted(joinedDeltas, "STREAMSECRET999", "SPLITSECRET888", "X-Service-Key", "rediss://", "redispass");

        assertEquals(1, receivedPreviews.size(), "全非法数量(<=0 或 >99)的预览批次不得下发");
        assertEquals(1, receivedPreviews.get(0).size());
        assertEquals("sku-live-1", receivedPreviews.get(0).get(0).skuId());
        assertEquals("m-1", receivedPreviews.get(0).get(0).merchantId());
        assertEquals(850L, receivedPreviews.get(0).get(0).priceCent());
        assertEquals(4, receivedPreviews.get(0).get(0).quantity(), "合法数量超出实时库存时必须收敛至实时可售库存");

        assertEquals("智能服务已降级为安全模式，未执行任何购物操作。", result.answer().warning());
        assertTrue(result.answer().answer().contains("disk-123456"));
        assertEquals(1, result.answer().recommendations().size());
        assertEquals(2, result.answer().recommendations().get(0).quantity());
        assertRedacted(result.answer().recommendations().get(0).reason(), "REASONSECRET777", "sk-live");

        @SuppressWarnings("unchecked")
        ArgumentCaptor<List<ProposalItemVO>> finalItemsCaptor = ArgumentCaptor.forClass(List.class);
        verify(fx.turns).complete(eq(qtyTurn), anyString(), anyString(), finalItemsCaptor.capture(), eq(List.of()), any(), anyString());
        assertEquals(1, finalItemsCaptor.getValue().size());
        assertEquals("m-1", finalItemsCaptor.getValue().get(0).merchantId());
        assertEquals(850L, finalItemsCaptor.getValue().get(0).priceCent());
        assertEquals(2, finalItemsCaptor.getValue().get(0).quantity());

        // 2. 非运维类 AppException 携带凭据 URL 或控制字符时也必须被归一化脱敏。
        ConversationTurnVO badAppTurn = new ConversationTurnVO("conv-app-cred", "buyer-1", "tok-app-cred");
        when(fx.conversations.beginTurn("buyer-1", "conv-app-cred", "第一行\r\n第二行（含中文标点：？！；《》）")).thenReturn(badAppTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-app-cred")).thenReturn(new ConversationTurnStatusVO("conv-app-cred", "RUNNING", null));
        doThrow(new AppException(ResponseCode.KNOWLEDGE_NOT_READY.getCode(), "mysql://root:superpass@10.0.0.3:3306/campus")).when(fx.engine).query(any());
        AppException sanitizedNonOp = assertThrows(AppException.class, () ->
            useCase.chat("buyer-1", "conv-app-cred", "第一行\r\n第二行（含中文标点：？！；《》）")
        );
        assertEquals(ResponseCode.KNOWLEDGE_NOT_READY.getCode(), sanitizedNonOp.getCode());
        assertEquals(ResponseCode.KNOWLEDGE_NOT_READY.getInfo(), sanitizedNonOp.getInfo());
        assertRedacted(sanitizedNonOp.getInfo(), "mysql://", "superpass");

        // 3. debugRetrieval 必须对 recall.query()（rewrittenQuery）中的密钥/凭据 URL 脱敏。
        when(fx.knowledge.readableScope("admin-1")).thenReturn(List.of(new KnowledgeScopeVO("doc-1", "退款说明", "PUBLIC")));
        when(fx.knowledge.citationDocuments("admin-1", List.of("doc-1"))).thenReturn(
            List.of(new KnowledgeDocumentVO("doc-1", "root-1", "base-1", "退款说明", null, "PUBLIC", 1, "PUBLISHED", "READY", "七天无理由退款", "", BASE_TIME))
        );
        when(fx.engine.recall(eq("退款规则"), anyList())).thenReturn(new AiRecallVO("postgres://admin:pw123@10.0.0.4:5432/db", List.of("退款")));
        when(fx.engine.retrieve(any())).thenReturn(
            new AiAnswerVO(
                "",
                "LOCAL_RETRIEVAL_DEMO",
                "LOCAL_CHAR_NGRAM_DEMO",
                "",
                "",
                List.of(new AiCitationVO("doc-1", "c-1", "退款说明", "七天无理由退款", 1.0)),
                List.of(),
                5
            )
        );
        KnowledgeDebugResult debugResult = useCase.debugRetrieval("admin-1", "退款规则", false);
        assertEquals("", debugResult.query());
        assertRedacted(debugResult.query(), "postgres://", "pw123");
    }

    @Test
    void structuredBudgetGuardAndSpecConstrainedRefusalEnforcedWithoutJavaNlp() {
        Fixture fx = new Fixture();
        when(fx.catalog.candidateRecall(anyList(), anyInt())).thenReturn(
            List.of(new ProductCandidateSnapshot("p-1", List.of("sku-a")), new ProductCandidateSnapshot("p-2", List.of("sku-b")))
        );
        when(fx.catalog.availableOffers(anyList())).thenReturn(
            List.of(
                new SkuOfferVO("sku-a", "p-1", "m-1", "s-1", "考试黑色签字笔", "单支黑色", 600L, 1L, "PUBLISHED", "ACTIVE", "", "顺滑"),
                new SkuOfferVO("sku-b", "p-2", "m-1", "s-1", "考试蓝色签字笔", "单支蓝色", 600L, 1L, "PUBLISHED", "ACTIVE", "", "顺滑")
            )
        );
        when(fx.inventory.stocks(anyList())).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-a", 10, 0, 1), new StockVO("m-1", "s-1", "sku-b", 10, 0, 1)));
        ShoppingAiCaseImpl useCase = fx.newCase12();

        // 1. Python 传回结构化预算 1000 分（10 元）但返回两个 600 分 SKU 时，Java 最终护栏必须按累计预算截断为仅 1 个 SKU。
        ConversationTurnVO budgetTurn = new ConversationTurnVO("conv-budget", "buyer-1", "tok-budget");
        when(fx.conversations.beginTurn("buyer-1", "conv-budget", "十块钱以内买签字笔")).thenReturn(budgetTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-budget")).thenReturn(new ConversationTurnStatusVO("conv-budget", "RUNNING", null));
        when(fx.engine.query(any())).thenReturn(
            new AiAnswerVO(
                "推荐两款签字笔",
                "LLM",
                "LOCAL_CHAR_NGRAM_DEMO",
                "签字笔",
                "",
                List.of(),
                List.of(new AiRecommendationVO("sku-a", 1, "推荐A"), new AiRecommendationVO("sku-b", 1, "推荐B")),
                12,
                1000L,
                false
            )
        );
        ChatResult budgetResult = useCase.chat("buyer-1", "conv-budget", "十块钱以内买签字笔");
        assertEquals(1, budgetResult.answer().recommendations().size(), "累计价格超预算的第二条 SKU 必须被 Java 结构化预算护栏拒绝");
        assertEquals("sku-a", budgetResult.answer().recommendations().get(0).skuId());

        // 2. Python 标记 specConstrained=true 且返回空推荐（即使存在公开知识引用），Java 不得被知识摘要覆盖，必须明确提示核实规格且零提案。
        KnowledgeScopeVO pubScope = new KnowledgeScopeVO("doc-pub", "文具店自提规则", "PUBLIC");
        when(fx.knowledge.readableScope("buyer-1")).thenReturn(List.of(pubScope));
        when(fx.knowledge.citationDocuments("buyer-1", List.of("doc-pub"))).thenReturn(
            List.of(
                new KnowledgeDocumentVO(
                    "doc-pub",
                    "root-pub",
                    "base-pub",
                    "文具店自提规则",
                    "m-1",
                    "PUBLIC",
                    1,
                    "PUBLISHED",
                    "READY",
                    "西门自提",
                    "",
                    BASE_TIME
                )
            )
        );
        ConversationTurnVO specTurn = new ConversationTurnVO("conv-spec", "buyer-1", "tok-spec");
        when(fx.conversations.beginTurn("buyer-1", "conv-spec", "考试黑色签字笔要单支黑色大杯")).thenReturn(specTurn);
        when(fx.conversations.turnStatus("buyer-1", "conv-spec")).thenReturn(new ConversationTurnStatusVO("conv-spec", "RUNNING", null));
        when(fx.engine.query(any())).thenReturn(
            new AiAnswerVO(
                "无法从当前商品规格核实这些要求，请明确需要的规格及排除项；不会改用其他规格。",
                "LOCAL_RETRIEVAL_DEMO",
                "LOCAL_CHAR_NGRAM_DEMO",
                "考试黑色签字笔要单支黑色大杯",
                "规格要求冲突或无法核实。",
                List.of(new AiCitationVO("doc-pub", "c-pub", "文具店自提规则", "西门自提", 0.9)),
                List.of(),
                9,
                null,
                true
            )
        );
        ChatResult specResult = useCase.chat("buyer-1", "conv-spec", "考试黑色签字笔要单支黑色大杯");
        assertNull(specResult.proposal(), "无法核实未知规格时不得创建提案");
        assertTrue(specResult.answer().recommendations().isEmpty());
        assertTrue(specResult.answer().answer().contains("规格"), "拒答文案必须明确提及规格要求而非退化为纯知识引用");
    }

    private static void assertCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static void assertRedacted(String actual, String... forbiddenTokens) {
        assertNotNull(actual);
        for (String token : forbiddenTokens) {
            assertFalse(actual.contains(token), "输出或日志不得泄露敏感片段 [" + token + "], 实际值: " + actual);
        }
    }

    private final class Fixture {

        final IConversationService conversations = mock(IConversationService.class);
        final IProposalService proposals = mock(IProposalService.class);
        final IAiEnginePort engine = mock(IAiEnginePort.class);
        final IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        final ICatalogService catalog = mock(ICatalogService.class);
        final IInventoryService inventory = mock(IInventoryService.class);
        final IUserAccountService accounts = mock(IUserAccountService.class);
        final IConversationTurnCase turns = mock(IConversationTurnCase.class);
        final IProposalConfirmationCase confirmation = mock(IProposalConfirmationCase.class);
        final IOrderQueryCase orderQuery = mock(IOrderQueryCase.class);

        Fixture() {
            when(conversations.messages(anyString(), anyString(), anyInt())).thenReturn(List.of());
            when(proposals.proposals(anyString(), anyString())).thenReturn(List.of());
            when(knowledge.readableScope(anyString())).thenReturn(List.of());
            when(engine.recall(anyString(), anyList())).thenReturn(new AiRecallVO("无糖乌龙茶", List.of("乌龙茶")));
            when(engine.semanticProductRanks(anyString(), anyInt())).thenReturn(List.of());
            when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of());
            when(catalog.candidateRecallByIds(anyList())).thenReturn(List.of());
            when(catalog.availableOffers(anyList())).thenReturn(List.of());
            when(inventory.stocks(anyList())).thenReturn(List.of());
        }

        void stubLiveSku(String skuId, String productId, long priceCent, int stockQty) {
            when(catalog.candidateRecall(anyList(), anyInt())).thenReturn(List.of(new ProductCandidateSnapshot(productId, List.of(skuId))));
            when(catalog.availableOffers(List.of(skuId))).thenReturn(
                List.of(new SkuOfferVO(skuId, productId, "m-1", "s-1", "无糖乌龙茶", "500ml", priceCent, 1L, "PUBLISHED", "ACTIVE", "", "清爽"))
            );
            when(inventory.stocks(List.of(skuId))).thenReturn(List.of(new StockVO("m-1", "s-1", skuId, stockQty, 0, 1)));
        }

        ShoppingAiCaseImpl newCase11() {
            return new ShoppingAiCaseImpl(
                conversations,
                proposals,
                engine,
                knowledge,
                catalog,
                inventory,
                accounts,
                clock,
                turns,
                confirmation,
                new KnowledgeEgressPolicy("", "")
            );
        }

        ShoppingAiCaseImpl newCase12() {
            return new ShoppingAiCaseImpl(
                conversations,
                proposals,
                engine,
                knowledge,
                catalog,
                inventory,
                accounts,
                clock,
                turns,
                confirmation,
                new KnowledgeEgressPolicy("", ""),
                orderQuery
            );
        }
    }

    private static final class InMemoryConversationRepo implements IConversationRepository {

        private final Map<String, ConversationVO> conversations = new ConcurrentHashMap<>();
        private final Map<String, List<MessageVO>> messages = new ConcurrentHashMap<>();

        @Override
        public void createConversation(ConversationVO c) {
            conversations.put(c.id(), c);
            messages.computeIfAbsent(c.id(), ignored -> new CopyOnWriteArrayList<>());
        }

        @Override
        public ConversationVO conversation(String id) {
            return conversations.get(id);
        }

        @Override
        public List<ConversationVO> conversations(String user, int offset, int size) {
            return conversations
                .values()
                .stream()
                .filter(c -> user.equals(c.userId()))
                .toList();
        }

        @Override
        public List<MessageVO> messages(String id, int limit) {
            return List.copyOf(messages.getOrDefault(id, List.of()));
        }

        @Override
        public void append(MessageVO m) {
            messages.computeIfAbsent(m.conversationId(), ignored -> new CopyOnWriteArrayList<>()).add(m);
        }

        @Override
        public boolean updateActivity(String id, String actor, Instant lastActiveAt, String summary) {
            return true;
        }

        @Override
        public boolean claimTurn(String id, String actor, String token) {
            ConversationVO c = conversations.get(id);
            return c != null && actor.equals(c.userId());
        }

        @Override
        public boolean finishTurn(ConversationTurnVO turn) {
            return true;
        }

        @Override
        public void releaseTurn(ConversationTurnVO turn) {}

        @Override
        public ConversationTurnStatusVO turnStatus(String id, String actor) {
            ConversationVO c = conversations.get(id);
            return c != null && actor.equals(c.userId()) ? new ConversationTurnStatusVO(id, "IDLE", null) : null;
        }

        @Override
        public boolean requestTurnCancel(String id, String actor) {
            return false;
        }
    }

    private static final class InMemoryProposalRepo implements IProposalRepository {

        private final Map<String, ProposalVO> proposals = new ConcurrentHashMap<>();

        @Override
        public void insert(ProposalVO proposal) {
            proposals.put(proposal.id(), proposal);
        }

        @Override
        public ProposalVO proposal(String id, boolean lock) {
            return proposals.get(id);
        }

        @Override
        public List<ProposalVO> proposals(String actor, String conversation) {
            return proposals
                .values()
                .stream()
                .filter(p -> actor.equals(p.userId()) && conversation.equals(p.conversationId()))
                .toList();
        }

        @Override
        public void proposalState(String id, String status, String selectionHash) {}
    }
}
