package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.shoppingai.impl.AsyncOutboxCaseImpl;
import cn.bugstack.ai.cases.shoppingai.impl.KnowledgeCaseImpl;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxPayload;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskStatusEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskTypeEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeBaseVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeIndexAttemptVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.infrastructure.adapter.repository.AsyncOutboxRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.KnowledgeRepository;
import cn.bugstack.ai.infrastructure.dao.IAiDao;
import cn.bugstack.ai.infrastructure.dao.IAsyncOutboxDao;
import cn.bugstack.ai.trigger.job.AsyncOutboxWorker;
import cn.bugstack.ai.trigger.job.ProductVectorSyncJob;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.Statement;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.apache.ibatis.session.SqlSession;
import org.apache.ibatis.session.SqlSessionFactory;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Phase 2.1 统一 MySQL 持久化 Outbox、知识文档异步索引生命周期与 CR-04 知识状态 SQL 聚合测试：
 * 1. H2(MySQL 模式) 验证 async_outbox_task 幂等去重入队、FOR UPDATE SKIP LOCKED 领取、过期租约接管与 attempt_token CAS 隔离；
 * 2. 证明 Phase 2 远端 Python 调用期间无活跃数据库事务（Zero-Long-Lock）；
 * 3. 验证指数退避与耗尽 max_attempts 进入 DEAD 终态；
 * 4. 验证 KnowledgeCaseImpl 异步模式落库 + Outbox 同事务与后台 Worker 恢复；
 * 5. 验证 ProductVectorSyncJob 持久化 PRODUCT_VECTOR_SYNC Outbox 与上下架差异同步；
 * 6. 验证 IAiDao.countDocumentsByIndexStatus() GROUP BY SQL 直接聚合零截断。
 */
class AsyncOutboxAndKnowledgeLifecycleTest {

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> now;

        MutableClock(Instant initial) {
            this.now = new AtomicReference<>(initial);
        }

        void advance(Duration delta) {
            now.updateAndGet(cur -> cur.plus(delta));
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
        public Instant instant() {
            return now.get();
        }
    }

    private static SqlSessionFactory newH2SessionFactory(String dbName) throws Exception {
        DriverManagerDataSource ds = new DriverManagerDataSource("jdbc:h2:mem:" + dbName + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1", "sa", "");
        try (Connection conn = ds.getConnection(); Statement stmt = conn.createStatement()) {
            stmt.execute(
                "CREATE TABLE async_outbox_task (" +
                    "id VARCHAR(36) PRIMARY KEY, " +
                    "task_type VARCHAR(40) NOT NULL, " +
                    "dedupe_key VARCHAR(128) NOT NULL, " +
                    "aggregate_id VARCHAR(64) NOT NULL, " +
                    "payload_json TEXT NOT NULL, " +
                    "status VARCHAR(24) NOT NULL DEFAULT 'PENDING', " +
                    "attempt_count INT NOT NULL DEFAULT 0, " +
                    "max_attempts INT NOT NULL DEFAULT 5, " +
                    "attempt_token VARCHAR(64) NULL, " +
                    "lease_expires_at DATETIME(3) NULL, " +
                    "next_run_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), " +
                    "last_error VARCHAR(500) NOT NULL DEFAULT '', " +
                    "created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), " +
                    "updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), " +
                    "CONSTRAINT chk_async_outbox_status CHECK (status IN ('PENDING','PROCESSING','SUCCEEDED','DEAD')), " +
                    "CONSTRAINT chk_async_outbox_attempts CHECK (attempt_count >= 0 AND max_attempts >= 1))"
            );
            stmt.execute(
                "CREATE TABLE ai_document (" +
                    "id VARCHAR(36) PRIMARY KEY, root_id VARCHAR(36) NOT NULL, base_id VARCHAR(36) NOT NULL, " +
                    "version INT NOT NULL, title VARCHAR(120) NOT NULL, status VARCHAR(20) NOT NULL, " +
                    "index_status VARCHAR(20) NOT NULL, index_attempt VARCHAR(36) NULL, index_expires_at DATETIME(3) NULL, " +
                    "index_version INT NULL, content LONGTEXT NOT NULL, error VARCHAR(500) NOT NULL DEFAULT '', " +
                    "created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))"
            );
        }
        SqlSessionFactoryBean factoryBean = new SqlSessionFactoryBean();
        factoryBean.setDataSource(ds);
        factoryBean.setMapperLocations(
            new ClassPathResource("mybatis/mapper/iasyncoutboxdao_mapper.xml"),
            new ClassPathResource("mybatis/mapper/iaidao_mapper.xml")
        );
        var cfg = new org.apache.ibatis.session.Configuration();
        cfg.setMapUnderscoreToCamelCase(true);
        factoryBean.setConfiguration(cfg);
        SqlSessionFactory factory = factoryBean.getObject();
        assertNotNull(factory);
        return factory;
    }

    private static AsyncOutboxRepository newRepository(SqlSession session, Clock clock) {
        AsyncOutboxRepository repo = new AsyncOutboxRepository();
        ReflectionTestUtils.setField(repo, "dao", session.getMapper(IAsyncOutboxDao.class));
        ReflectionTestUtils.setField(repo, "clock", clock);
        return repo;
    }

    @Test
    void outboxDeduplicatesActiveTasksSupportsStaleLeaseTakeoverAndEnforcesCasFencing() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T01:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_cas_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);

            // 1. 幂等去重入队：同 (taskType, dedupeKey) 在未完成时返回既有任务，不产生重复行。
            AsyncOutboxTaskVO first = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.KNOWLEDGE_INDEX.getCode(),
                "doc-1:1",
                "doc-1",
                "{\"documentId\":\"doc-1\",\"actor\":\"admin-1\"}",
                3
            );
            AsyncOutboxTaskVO duplicate = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.KNOWLEDGE_INDEX.getCode(),
                "doc-1:1",
                "doc-1",
                "{\"documentId\":\"doc-1\",\"actor\":\"admin-1\"}",
                3
            );
            assertEquals(first.id(), duplicate.id());
            assertEquals(1L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.PENDING.getCode()));

            // 2. Worker A 领取租约（attemptCount=1），未过期前 Worker B 无法重复领取。
            List<AsyncOutboxTaskVO> batchA = repo.claimBatch(10, 120);
            assertEquals(1, batchA.size());
            AsyncOutboxTaskVO claimedA = batchA.get(0);
            assertEquals(AsyncOutboxTaskStatusEnumVO.PROCESSING.getCode(), claimedA.status());
            assertEquals(1, claimedA.attemptCount());
            assertNotNull(claimedA.attemptToken());
            assertTrue(repo.claimBatch(10, 120).isEmpty(), "租约未过期前绝不能被第二个 Worker 重复领取");

            // 3. 推进时钟超过 120s 租约上限，Worker B 接管任务并签发新 attemptToken（attemptCount=2）。
            clock.advance(Duration.ofSeconds(121));
            List<AsyncOutboxTaskVO> batchB = repo.claimBatch(10, 120);
            assertEquals(1, batchB.size());
            AsyncOutboxTaskVO claimedB = batchB.get(0);
            assertEquals(2, claimedB.attemptCount());
            assertNotEquals(claimedA.attemptToken(), claimedB.attemptToken());

            // 4. 迟到的 Worker A 无论是成功还是失败回写，均被 attempt_token CAS 拒绝，绝不污染 Worker B。
            assertFalse(repo.completeSucceeded(claimedA.id(), claimedA.attemptToken()));
            assertFalse(repo.completeFailed(claimedA.id(), claimedA.attemptToken(), true, clock.instant(), "stale-error"));
            assertEquals(AsyncOutboxTaskStatusEnumVO.PROCESSING.getCode(), repo.findById(claimedA.id()).status());

            // 5. Worker B 凭新令牌成功提交 SUCCEEDED；随后迟到的 Worker A 仍被拒绝。
            assertTrue(repo.completeSucceeded(claimedB.id(), claimedB.attemptToken()));
            assertEquals(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode(), repo.findById(claimedB.id()).status());
            assertNull(repo.findById(claimedB.id()).attemptToken());
            assertFalse(repo.completeFailed(claimedA.id(), claimedA.attemptToken(), true, clock.instant(), "late-fail"));
            assertEquals(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode(), repo.findById(claimedB.id()).status());
        }
    }

    @Test
    void outboxWorkerRunsZeroTransactionRemoteCallsRetriesWithBackoffAndTransitionsToDead() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T02:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_worker_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);

            IKnowledgeService knowledge = mock(IKnowledgeService.class);
            IAiEnginePort engine = mock(IAiEnginePort.class);
            IAccessService access = mock(IAccessService.class);
            ICatalogService catalog = mock(ICatalogService.class);
            KnowledgeEgressPolicy egress = new KnowledgeEgressPolicy("", "");

            KnowledgeDocumentVO pendingDoc = new KnowledgeDocumentVO(
                "doc-async-1",
                "root-1",
                "base-1",
                "校园退款规范",
                null,
                "PUBLIC",
                1,
                "DRAFT",
                "PENDING",
                "未核销订单支持全额退款",
                "",
                clock.instant()
            );
            when(knowledge.document("doc-async-1")).thenReturn(pendingDoc);
            when(knowledge.beginIndex("doc-async-1")).thenAnswer(inv -> new KnowledgeIndexAttemptVO("doc-async-1", UUID.randomUUID().toString()));
            when(knowledge.completeIndex(any(), anyBoolean(), anyString())).thenReturn(true);

            // 1. 首次调用 Python 抛 AI_UNAVAILABLE（同时断言远端调用期间无活跃数据库事务！），进入退避 PENDING。
            AtomicBoolean txActiveDuringRemoteCall = new AtomicBoolean(true);
            doAnswer(inv -> {
                txActiveDuringRemoteCall.set(TransactionSynchronizationManager.isActualTransactionActive());
                throw new AppException(ResponseCode.AI_UNAVAILABLE);
            })
                .when(engine)
                .index(eq("doc-async-1"), anyString(), anyString(), eq(1), anyBoolean());

            AsyncOutboxCaseImpl outboxCase = new AsyncOutboxCaseImpl(repo, knowledge, engine, access, egress, catalog, clock);
            AsyncOutboxWorker worker = new AsyncOutboxWorker(outboxCase, 10);

            AsyncOutboxTaskVO task = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.KNOWLEDGE_INDEX.getCode(),
                "doc-async-1:1",
                "doc-async-1",
                "{\"documentId\":\"doc-async-1\",\"actor\":\"admin-1\"}",
                2
            );

            worker.poll();
            assertFalse(txActiveDuringRemoteCall.get(), "Phase 2 远端 AI 调用绝不能持有数据库事务");
            AsyncOutboxTaskVO afterFail1 = repo.findById(task.id());
            assertEquals(AsyncOutboxTaskStatusEnumVO.PENDING.getCode(), afterFail1.status());
            assertEquals(1, afterFail1.attemptCount());
            assertTrue(afterFail1.nextRunAt().isAfter(clock.instant()), "失败后必须设置未来退避时间");
            assertEquals(0, outboxCase.drainBatch(10), "退避窗口内不得立即重试");

            // 2. 推进时钟过退避时间后第 2 次依然失败（达到 maxAttempts=2）-> 进入 DEAD 终态。
            clock.advance(Duration.ofSeconds(10));
            worker.poll();
            AsyncOutboxTaskVO afterFail2 = repo.findById(task.id());
            assertEquals(AsyncOutboxTaskStatusEnumVO.DEAD.getCode(), afterFail2.status());
            assertEquals(2, afterFail2.attemptCount());
            assertEquals(1L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.DEAD.getCode()));

            // 3. 新文档在异步模式下上传（asyncIndexOnly=true）先落 PENDING + Outbox，随后由 Worker 异步建成 READY。
            IUserAccountService accounts = mock(IUserAccountService.class);
            IMerchantService merchants = mock(IMerchantService.class);
            when(access.isAdmin("admin-1")).thenReturn(true);
            when(knowledge.base("base-1")).thenReturn(new KnowledgeBaseVO("base-1", "平台库", null, "PUBLIC"));
            byte[] fileBytes = "校园自提规则正文".getBytes(StandardCharsets.UTF_8);
            when(engine.extract("rules.txt", "text/plain", fileBytes)).thenReturn("校园自提规则正文");
            KnowledgeDocumentVO doc2 = new KnowledgeDocumentVO(
                "doc-async-2",
                "root-2",
                "base-1",
                "自提规则",
                null,
                "PUBLIC",
                1,
                "DRAFT",
                "PENDING",
                "校园自提规则正文",
                "",
                clock.instant()
            );
            when(knowledge.createDocument(isNull(), eq("base-1"), eq("自提规则"), eq("校园自提规则正文"))).thenReturn(doc2);
            when(knowledge.document("doc-async-2")).thenReturn(doc2);
            when(knowledge.beginIndex("doc-async-2")).thenAnswer(inv -> new KnowledgeIndexAttemptVO("doc-async-2", UUID.randomUUID().toString()));
            doNothing().when(engine).index(eq("doc-async-2"), eq("自提规则"), eq("校园自提规则正文"), eq(1), anyBoolean());

            KnowledgeCaseImpl knowledgeCase = new KnowledgeCaseImpl(knowledge, engine, access, accounts, merchants, egress);
            ReflectionTestUtils.setField(knowledgeCase, "outbox", repo);
            ReflectionTestUtils.setField(knowledgeCase, "outboxCase", outboxCase);
            ReflectionTestUtils.setField(knowledgeCase, "asyncIndexOnly", true);

            KnowledgeDocumentVO uploaded = knowledgeCase.upload("admin-1", "base-1", null, "自提规则", "rules.txt", "text/plain", fileBytes);
            assertEquals("PENDING", uploaded.indexStatus(), "asyncIndexOnly=true 时上传应立即返回 PENDING 且不阻塞等待建索引");
            assertEquals(1L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.PENDING.getCode()));

            worker.poll();
            verify(engine, times(1)).index(eq("doc-async-2"), eq("自提规则"), eq("校园自提规则正文"), eq(1), anyBoolean());
            assertEquals(0L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.PENDING.getCode()));
            assertEquals(1L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode()));
        }
    }

    @Test
    void productVectorSyncOutboxPersistsDeduplicatesAndReconcilesPublishedVersusUnpublished() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T03:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_prod_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);
            ICatalogService catalog = mock(ICatalogService.class);
            IAiEnginePort engine = mock(IAiEnginePort.class);

            ProductVectorSyncJob job = new ProductVectorSyncJob(catalog, engine);
            ReflectionTestUtils.setField(job, "outbox", repo);

            // 1. 商品变更事件在 BEFORE_COMMIT 写入持久化 Outbox（每次变更追加独立 PENDING 行，杜绝无锁合并丢更新，消费端按 dedupe_key FIFO 串行化）。
            job.persistOutboxOnProductCatalogChanged(new ProductCatalogChangedEvent("prod-pub-1", "UPDATED"));
            job.persistOutboxOnProductCatalogChanged(new ProductCatalogChangedEvent("prod-pub-1", "PRICE_CHANGED"));
            job.persistOutboxOnProductCatalogChanged(new ProductCatalogChangedEvent("prod-off-2", "UNPUBLISHED"));
            assertEquals(3L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.PENDING.getCode()));

            // 挂载持久化 Outbox 后，AFTER_COMMIT 内存队列不再重复堆积。
            job.onProductCatalogChanged(new ProductCatalogChangedEvent("prod-pub-1", "UPDATED"));
            assertEquals(0, job.pendingDirtyCount());

            var publishedAgg = mock(cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate.class);
            when(publishedAgg.getId()).thenReturn("prod-pub-1");
            when(publishedAgg.getMerchantId()).thenReturn("m-1");
            when(publishedAgg.getTitle()).thenReturn("无糖乌龙茶");
            when(publishedAgg.getDescription()).thenReturn("校园饮品");
            when(publishedAgg.getCategoryCode()).thenReturn("beverage");
            when(publishedAgg.getStatus()).thenReturn("PUBLISHED");
            when(publishedAgg.getSkus()).thenReturn(List.of());
            when(catalog.recallByIds(List.of("prod-pub-1"))).thenReturn(List.of(publishedAgg));
            when(catalog.recallByIds(List.of("prod-off-2"))).thenReturn(List.of());

            IKnowledgeService knowledge = mock(IKnowledgeService.class);
            IAccessService access = mock(IAccessService.class);
            AsyncOutboxCaseImpl outboxCase = new AsyncOutboxCaseImpl(repo, knowledge, engine, access, new KnowledgeEgressPolicy("", ""), catalog, clock);

            assertEquals(3, outboxCase.drainBatch(10));
            verify(engine, times(2)).indexProducts(List.of(new ProductIndexVO("prod-pub-1", "m-1", "无糖乌龙茶", "校园饮品", "beverage", List.of())));
            verify(engine, times(1)).deleteProducts(List.of("prod-off-2"));
            assertEquals(3L, repo.countByStatus(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode()));
        }
    }

    @Test
    void knowledgeRepositoryCountsDocumentsByIndexStatusDirectlyInSqlWithoutTruncation() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T04:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("knw_group_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            Connection conn = session.getConnection();
            try (Statement stmt = conn.createStatement()) {
                for (int i = 0; i < 4; i++) {
                    stmt.execute(
                        "INSERT INTO ai_document(id,root_id,base_id,version,title,status,index_status,content,error) " +
                            "VALUES('f-" +
                            i +
                            "','rf-" +
                            i +
                            "','b-1',1,'t','DRAFT','FAILED','body','err')"
                    );
                }
                for (int i = 0; i < 3; i++) {
                    stmt.execute(
                        "INSERT INTO ai_document(id,root_id,base_id,version,title,status,index_status,content,error) " +
                            "VALUES('p-" +
                            i +
                            "','rp-" +
                            i +
                            "','b-2',1,'t','DRAFT','PENDING','body','')"
                    );
                }
                for (int i = 0; i < 5; i++) {
                    stmt.execute(
                        "INSERT INTO ai_document(id,root_id,base_id,version,title,status,index_status,content,error) " +
                            "VALUES('r-" +
                            i +
                            "','rr-" +
                            i +
                            "','b-2',1,'t','PUBLISHED','READY','body','')"
                    );
                }
            }
            KnowledgeRepository repo = new KnowledgeRepository();
            ReflectionTestUtils.setField(repo, "dao", session.getMapper(IAiDao.class));
            ReflectionTestUtils.setField(repo, "clock", clock);

            Map<String, Long> counts = repo.countDocumentsByIndexStatus();
            assertEquals(4L, counts.get("FAILED"));
            assertEquals(3L, counts.get("PENDING"));
            assertEquals(5L, counts.get("READY"));
        }
    }

    @Test
    void knowledgeOutboxDefersActiveIndexLeaseConflictAndRateLimitInsteadOfMarkingDead() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T05:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_lease_retry_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);
            IKnowledgeService knowledge = mock(IKnowledgeService.class);
            IAiEnginePort engine = mock(IAiEnginePort.class);
            IAccessService access = mock(IAccessService.class);
            ICatalogService catalog = mock(ICatalogService.class);

            KnowledgeDocumentVO pendingDoc = new KnowledgeDocumentVO(
                "doc-lease-1",
                "root-lease",
                "base-1",
                "校园导购手册",
                null,
                "PUBLIC",
                1,
                "DRAFT",
                "PENDING",
                "内容正文",
                "",
                clock.instant()
            );
            when(knowledge.document("doc-lease-1")).thenReturn(pendingDoc);
            KnowledgeIndexAttemptVO attempt = new KnowledgeIndexAttemptVO("doc-lease-1", "tok-recovered");
            when(knowledge.beginIndex("doc-lease-1"))
                .thenThrow(new AppException(ResponseCode.STATE_CONFLICT))
                .thenThrow(new AppException(ResponseCode.AUTH_RATE_LIMITED))
                .thenReturn(attempt);
            when(knowledge.completeIndex(attempt, true, "")).thenReturn(true);

            AsyncOutboxTaskVO task = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.KNOWLEDGE_INDEX.getCode(),
                "doc-lease-1:1",
                "doc-lease-1",
                AsyncOutboxPayload.encode(Map.of("documentId", "doc-lease-1", "actor", "admin-1")),
                12
            );
            AsyncOutboxCaseImpl outboxCase = new AsyncOutboxCaseImpl(repo, knowledge, engine, access, new KnowledgeEgressPolicy("", ""), catalog, clock);

            // 第 1 次：命中崩溃遗留 600s 文档租约（STATE_CONFLICT），不得标记 DEAD，应至少推迟 60s 且不破坏文档原 attempt。
            assertEquals(1, outboxCase.drainBatch(10));
            AsyncOutboxTaskVO afterConflict = repo.findById(task.id());
            assertEquals(AsyncOutboxTaskStatusEnumVO.PENDING.getCode(), afterConflict.status());
            assertFalse(afterConflict.nextRunAt().isBefore(clock.instant().plusSeconds(60)));
            verify(knowledge, never()).completeIndex(any(), anyBoolean(), anyString());

            // 第 2 次：60s 后遇到索引配额限流（AUTH_RATE_LIMITED），同样保持 PENDING 可重试。
            clock.advance(Duration.ofSeconds(61));
            assertEquals(1, outboxCase.drainBatch(10));
            AsyncOutboxTaskVO afterRateLimit = repo.findById(task.id());
            assertEquals(AsyncOutboxTaskStatusEnumVO.PENDING.getCode(), afterRateLimit.status());

            // 第 3 次：租约过期后成功领取并完成建索引。
            clock.advance(Duration.ofSeconds(60));
            assertEquals(1, outboxCase.drainBatch(10));
            assertEquals(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode(), repo.findById(task.id()).status());
            verify(engine, times(1)).index("doc-lease-1", "校园导购手册", "内容正文", 1, true);
        }
    }

    @Test
    void productVectorOutboxPreservesMutationsArrivingWhileSyncIsInFlight() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T06:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_inflight_prod_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);

            // 1. 同一商品在 BEFORE_COMMIT 连续变更均追加独立 PENDING 行（绝不靠无锁 SELECT 合并吞掉未提交变更）。
            AsyncOutboxTaskVO first = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(),
                "prod-mut-1",
                "prod-mut-1",
                AsyncOutboxPayload.encode(Map.of("productId", "prod-mut-1")),
                5
            );
            clock.advance(Duration.ofMillis(10));
            AsyncOutboxTaskVO second = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(),
                "prod-mut-1",
                "prod-mut-1",
                AsyncOutboxPayload.encode(Map.of("productId", "prod-mut-1")),
                5
            );
            assertNotEquals(first.id(), second.id());

            // 2. Worker 1 领取最早任务 first；只要 first 仍在未过期 PROCESSING 中（哪怕推迟 30s），Worker 2 绝不能并发领取同商品后继任务 second！
            List<AsyncOutboxTaskVO> claimed1 = repo.claimBatch(1, 120);
            assertEquals(1, claimed1.size());
            assertEquals(first.id(), claimed1.get(0).id());

            clock.advance(Duration.ofSeconds(30));
            assertTrue(repo.claimBatch(1, 120).isEmpty(), "前序同商品同步任务未完成前，后继任务绝不能被其他实例并发乱序领取");

            // 3. 在途 PROCESSING 期间再次发生第三次商品变更：同样持久化 third 且被串行门禁阻塞至前序完成。
            AsyncOutboxTaskVO third = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(),
                "prod-mut-1",
                "prod-mut-1",
                AsyncOutboxPayload.encode(Map.of("productId", "prod-mut-1")),
                5
            );
            assertNotEquals(second.id(), third.id());
            assertTrue(repo.claimBatch(1, 120).isEmpty());

            // 4. first 完成后按严格 FIFO 顺序依次领取 second -> third，绝不乱序并发写向量库。
            assertTrue(repo.completeSucceeded(claimed1.get(0).id(), claimed1.get(0).attemptToken()));
            List<AsyncOutboxTaskVO> claimed2 = repo.claimBatch(1, 120);
            assertEquals(1, claimed2.size());
            assertEquals(second.id(), claimed2.get(0).id());
            assertTrue(repo.claimBatch(1, 120).isEmpty(), "second 在途期间 third 同样必须串行等待");

            assertTrue(repo.completeSucceeded(claimed2.get(0).id(), claimed2.get(0).attemptToken()));
            List<AsyncOutboxTaskVO> claimed3 = repo.claimBatch(1, 120);
            assertEquals(1, claimed3.size());
            assertEquals(third.id(), claimed3.get(0).id());
        }
    }

    @Test
    void drainBatchClaimsEachTaskJustBeforeExecutionPreventingStaleLeaseAcrossSlowCalls() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-08T07:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("outbox_jit_lease_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            AsyncOutboxRepository repo = newRepository(session, clock);
            IKnowledgeService knowledge = mock(IKnowledgeService.class);
            IAiEnginePort engine = mock(IAiEnginePort.class);
            IAccessService access = mock(IAccessService.class);
            ICatalogService catalog = mock(ICatalogService.class);

            AsyncOutboxTaskVO t1 = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(),
                "prod-slow-1",
                "prod-slow-1",
                AsyncOutboxPayload.encode(Map.of("productId", "prod-slow-1")),
                5
            );
            clock.advance(Duration.ofMillis(10));
            AsyncOutboxTaskVO t2 = repo.enqueueIfAbsentActive(
                AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC.getCode(),
                "prod-slow-2",
                "prod-slow-2",
                AsyncOutboxPayload.encode(Map.of("productId", "prod-slow-2")),
                5
            );
            when(catalog.recallByIds(anyList())).thenReturn(List.of());
            doAnswer(inv -> {
                List<String> ids = inv.getArgument(0);
                if (ids.contains("prod-slow-1")) {
                    // 模拟第一条远端调用耗时 150s（超过单条 120s 租约）；若批量预领取，第二条此时租约已过期。
                    clock.advance(Duration.ofSeconds(150));
                    assertEquals(
                        AsyncOutboxTaskStatusEnumVO.PENDING.getCode(),
                        repo.findById(t2.id()).status(),
                        "第二条任务应在执行前就近领取，而非提前占锁过期"
                    );
                }
                return null;
            })
                .when(engine)
                .deleteProducts(anyList());

            AsyncOutboxCaseImpl outboxCase = new AsyncOutboxCaseImpl(repo, knowledge, engine, access, new KnowledgeEgressPolicy("", ""), catalog, clock);
            assertEquals(2, outboxCase.drainBatch(10));
            // 第一条虽已超 120s 租约，无其他实例接管时 CAS 仍凭唯一 attemptToken 提交；第二条在 t+150s 才领取并带全新租约成功提交。
            assertEquals(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode(), repo.findById(t1.id()).status());
            assertEquals(AsyncOutboxTaskStatusEnumVO.SUCCEEDED.getCode(), repo.findById(t2.id()).status());
        }
    }
}
