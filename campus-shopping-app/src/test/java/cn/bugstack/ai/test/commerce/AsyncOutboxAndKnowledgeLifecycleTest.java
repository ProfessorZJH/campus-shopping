package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.merchant.impl.MerchantAdmissionCaseImpl;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.service.IMerchantApplicationService;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductVectorStateVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorIndexMetaVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorRuntimeVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.VectorSyncModels;
import cn.bugstack.ai.infrastructure.adapter.repository.KnowledgeRepository;
import cn.bugstack.ai.infrastructure.adapter.repository.VectorSyncRepository;
import cn.bugstack.ai.infrastructure.dao.IAiDao;
import cn.bugstack.ai.infrastructure.dao.IVectorSyncDao;
import cn.bugstack.ai.trigger.job.VectorSyncCompensator;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.sql.Connection;
import java.sql.Statement;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import org.apache.ibatis.builder.xml.XMLMapperBuilder;
import org.apache.ibatis.datasource.pooled.PooledDataSource;
import org.apache.ibatis.mapping.Environment;
import org.apache.ibatis.session.Configuration;
import org.apache.ibatis.session.LocalCacheScope;
import org.apache.ibatis.session.SqlSession;
import org.apache.ibatis.session.SqlSessionFactory;
import org.apache.ibatis.session.SqlSessionFactoryBuilder;
import org.apache.ibatis.transaction.jdbc.JdbcTransactionFactory;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.core.io.ClassPathResource;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/**
 * Wave 2 H2(MySQL 模式) 权威向量表与知识库生命周期回归测试（ADR-026，替代原 AsyncOutbox 测试）：
 * 1. 验证 ai_product_vector 租约领取、过期租约接管与 (source_version, content_hash, lease_token) CAS 乐观锁隔离；
 * 2. 验证 VectorSyncCompensator 零事务远程调用、指数退避重试与 Milvus 故障 EMBEDDED 向量零重复 Embedding 复用；
 * 3. 验证 KnowledgeRepository.countDocumentsByIndexStatus SQL GROUP BY 全表无截断聚合；
 * 4. 验证模型/维度漂移自动触发 REBUILDING 并在全量重算收敛后回到 IDLE。
 */
class AsyncOutboxAndKnowledgeLifecycleTest {

    private static final class MutableClock extends Clock {

        private Instant current;

        MutableClock(Instant initial) {
            this.current = initial;
        }

        void advanceSeconds(long seconds) {
            this.current = this.current.plusSeconds(seconds);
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
            return current;
        }
    }

    private static byte[] unitVec(int dim, int hotIndex) {
        ByteBuffer buf = ByteBuffer.allocate(dim * 4).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < dim; i++) {
            buf.putFloat(i == hotIndex ? 1.0f : 0.0f);
        }
        return buf.array();
    }

    private static SqlSessionFactory newH2SessionFactory(String dbName) throws Exception {
        String url = "jdbc:h2:mem:" + dbName + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;CASE_INSENSITIVE_IDENTIFIERS=TRUE;DB_CLOSE_DELAY=-1";
        PooledDataSource ds = new PooledDataSource("org.h2.Driver", url, "sa", "");
        try (Connection conn = ds.getConnection(); Statement stmt = conn.createStatement()) {
            stmt.execute(
                "CREATE TABLE ai_vector_index_meta (" +
                    "index_scope VARCHAR(32) PRIMARY KEY," +
                    "active_model VARCHAR(128) NOT NULL DEFAULT ''," +
                    "active_dim INT NOT NULL DEFAULT 0," +
                    "milvus_collection VARCHAR(64) NOT NULL DEFAULT ''," +
                    "rebuild_status VARCHAR(24) NOT NULL DEFAULT 'IDLE'," +
                    "rebuild_generation BIGINT NOT NULL DEFAULT 1," +
                    "rebuild_started_at TIMESTAMP NULL," +
                    "rebuild_completed_at TIMESTAMP NULL," +
                    "updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" +
                    ")"
            );
            stmt.execute(
                "INSERT INTO ai_vector_index_meta(index_scope, active_model, active_dim, milvus_collection, rebuild_status, rebuild_generation) " +
                    "VALUES ('PRODUCT', '', 0, '', 'IDLE', 1), ('KNOWLEDGE', '', 0, '', 'IDLE', 1)"
            );
            stmt.execute(
                "CREATE TABLE ai_product_vector (" +
                    "product_id VARCHAR(36) PRIMARY KEY," +
                    "merchant_id VARCHAR(36) NOT NULL," +
                    "category_code VARCHAR(32) NOT NULL DEFAULT ''," +
                    "is_active TINYINT NOT NULL DEFAULT 1," +
                    "source_version BIGINT NOT NULL DEFAULT 1," +
                    "synced_version BIGINT NOT NULL DEFAULT 0," +
                    "milvus_synced_version BIGINT NOT NULL DEFAULT 0," +
                    "content_hash CHAR(64) NOT NULL DEFAULT ''," +
                    "vector_content_hash CHAR(64) NOT NULL DEFAULT ''," +
                    "index_text VARCHAR(2000) NOT NULL DEFAULT ''," +
                    "filter_meta_json TEXT NULL," +
                    "embedding_model VARCHAR(128) NOT NULL DEFAULT ''," +
                    "embedding_dim INT NOT NULL DEFAULT 0," +
                    "vector_blob BLOB NULL," +
                    "vector_norm DOUBLE NOT NULL DEFAULT 0," +
                    "sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING'," +
                    "lease_token VARCHAR(36) NULL," +
                    "lease_expires_at TIMESTAMP NULL," +
                    "retry_count INT NOT NULL DEFAULT 0," +
                    "next_retry_at TIMESTAMP NULL," +
                    "last_error_code VARCHAR(64) NOT NULL DEFAULT ''," +
                    "last_synced_at TIMESTAMP NULL," +
                    "created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP," +
                    "updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" +
                    ")"
            );
            stmt.execute(
                "CREATE TABLE ai_knowledge_base (" +
                    "id VARCHAR(36) PRIMARY KEY," +
                    "name VARCHAR(100) NOT NULL," +
                    "merchant_id VARCHAR(36) NULL," +
                    "visibility VARCHAR(32) NOT NULL" +
                    ")"
            );
            stmt.execute(
                "CREATE TABLE ai_document_root (" +
                    "id VARCHAR(36) PRIMARY KEY," +
                    "base_id VARCHAR(36) NOT NULL," +
                    "current_version INT NOT NULL DEFAULT 1," +
                    "active_document_id VARCHAR(36) NULL" +
                    ")"
            );
            stmt.execute(
                "CREATE TABLE ai_document (" +
                    "id VARCHAR(36) PRIMARY KEY," +
                    "root_id VARCHAR(36) NOT NULL," +
                    "base_id VARCHAR(36) NOT NULL," +
                    "version INT NOT NULL," +
                    "title VARCHAR(120) NOT NULL," +
                    "status VARCHAR(20) NOT NULL," +
                    "index_status VARCHAR(20) NOT NULL," +
                    "index_attempt VARCHAR(36) NULL," +
                    "index_expires_at TIMESTAMP NULL," +
                    "index_version INT NULL," +
                    "content LONGTEXT NOT NULL," +
                    "content_hash CHAR(64) NOT NULL DEFAULT ''," +
                    "embedding_model VARCHAR(128) NOT NULL DEFAULT ''," +
                    "embedding_dim INT NOT NULL DEFAULT 0," +
                    "milvus_sync_status VARCHAR(24) NOT NULL DEFAULT 'NOT_REQUIRED'," +
                    "retry_count INT NOT NULL DEFAULT 0," +
                    "next_retry_at TIMESTAMP NULL," +
                    "last_error_code VARCHAR(64) NOT NULL DEFAULT ''," +
                    "last_synced_at TIMESTAMP NULL," +
                    "updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP," +
                    "error VARCHAR(500) NOT NULL DEFAULT ''," +
                    "created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" +
                    ")"
            );
            stmt.execute(
                "CREATE TABLE ai_knowledge_chunk (" +
                    "chunk_id VARCHAR(64) PRIMARY KEY," +
                    "document_id VARCHAR(36) NOT NULL," +
                    "root_id VARCHAR(36) NOT NULL," +
                    "base_id VARCHAR(36) NOT NULL," +
                    "merchant_id VARCHAR(36) NULL," +
                    "visibility VARCHAR(32) NOT NULL," +
                    "document_version INT NOT NULL," +
                    "source_version BIGINT NOT NULL DEFAULT 1," +
                    "ordinal INT NOT NULL," +
                    "title VARCHAR(120) NOT NULL," +
                    "body TEXT NOT NULL," +
                    "content_hash CHAR(64) NOT NULL," +
                    "external_allowed TINYINT NOT NULL DEFAULT 0," +
                    "is_active TINYINT NOT NULL DEFAULT 1," +
                    "embedding_model VARCHAR(128) NOT NULL DEFAULT ''," +
                    "embedding_dim INT NOT NULL DEFAULT 0," +
                    "vector_blob BLOB NOT NULL," +
                    "vector_norm DOUBLE NOT NULL DEFAULT 0," +
                    "sync_status VARCHAR(24) NOT NULL DEFAULT 'PENDING'," +
                    "retry_count INT NOT NULL DEFAULT 0," +
                    "next_retry_at TIMESTAMP NULL," +
                    "last_error_code VARCHAR(64) NOT NULL DEFAULT ''," +
                    "last_synced_at TIMESTAMP NULL," +
                    "created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP," +
                    "updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP" +
                    ")"
            );
        }
        Environment environment = new Environment("test", new JdbcTransactionFactory(), ds);
        Configuration configuration = new Configuration(environment);
        configuration.setMapUnderscoreToCamelCase(true);
        configuration.setLocalCacheScope(LocalCacheScope.STATEMENT);
        for (String xml : List.of("mybatis/mapper/ivectorsyncdao_mapper.xml", "mybatis/mapper/iaidao_mapper.xml")) {
            try (InputStream in = new ClassPathResource(xml).getInputStream()) {
                new XMLMapperBuilder(in, configuration, xml, configuration.getSqlFragments()).parse();
            }
        }
        return new SqlSessionFactoryBuilder().build(configuration);
    }

    private static VectorSyncRepository newVectorRepo(SqlSession session, Clock clock) {
        VectorSyncRepository repo = new VectorSyncRepository();
        ReflectionTestUtils.setField(repo, "dao", session.getMapper(IVectorSyncDao.class));
        ReflectionTestUtils.setField(repo, "clock", clock);
        ReflectionTestUtils.setField(repo, "mapper", new ObjectMapper());
        return repo;
    }

    @Test
    void productVectorLeaseTakeoverAndSourceVersionCasFencingPreventStaleOverwrite() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-16T04:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("vec_lease_cas_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            VectorSyncRepository repo = newVectorRepo(session, clock);
            String h1 = VectorSyncModels.sha256Hex("商品 冰美式 v1");
            repo.upsertProductMutation("p-1", "m-1", "drink", true, h1, "商品 冰美式 v1", "{\"minPriceCent\":600,\"attributes\":{}}");

            List<ProductVectorStateVO> batchA = repo.claimDueProductVectors(10, "lease-A", 120);
            assertEquals(1, batchA.size());
            assertEquals("lease-A", batchA.get(0).leaseToken());

            // 租约未过期前，另一实例无法重复领取同一行
            assertTrue(repo.claimDueProductVectors(10, "lease-B", 120).isEmpty());

            // 推进 125s 租约过期后，实例 B 接管租约
            clock.advanceSeconds(125);
            List<ProductVectorStateVO> batchB = repo.claimDueProductVectors(10, "lease-B", 120);
            assertEquals(1, batchB.size());
            assertEquals("lease-B", batchB.get(0).leaseToken());

            byte[] vec4 = unitVec(4, 0);
            // 旧实例 A 迟到回写必须因 lease_token 失配被 CAS 拒绝（affected_rows == 0）
            assertFalse(repo.completeProductVectorCas("p-1", 1L, h1, "lease-A", "emb@4d", 4, vec4, 1.0d, false, "SYNCED"));

            // 业务并发编辑商品推进 source_version=2 并清空旧租约
            String h2 = VectorSyncModels.sha256Hex("商品 冰美式 v2 无糖");
            repo.upsertProductMutation("p-1", "m-1", "drink", true, h2, "商品 冰美式 v2 无糖", "{\"minPriceCent\":600,\"attributes\":{}}");

            // 实例 B 持有旧版本 v=1 回写也必须因 (source_version, content_hash, lease_token) 失配被 CAS 拒绝
            assertFalse(repo.completeProductVectorCas("p-1", 1L, h1, "lease-B", "emb@4d", 4, vec4, 1.0d, false, "SYNCED"));

            // 领取最新 v=2 并成功完成 CAS
            List<ProductVectorStateVO> batchV2 = repo.claimDueProductVectors(10, "lease-C", 120);
            assertEquals(1, batchV2.size());
            assertEquals(2L, batchV2.get(0).sourceVersion());
            assertTrue(repo.completeProductVectorCas("p-1", 2L, h2, "lease-C", "emb@4d", 4, unitVec(4, 1), 1.0d, false, "SYNCED"));

            ProductVectorStateVO finalState = repo.findProductVector("p-1");
            assertEquals("SYNCED", finalState.syncStatus());
            assertEquals(2L, finalState.sourceVersion());
            assertEquals(2L, finalState.syncedVersion());
            assertEquals(h2, finalState.vectorContentHash());
        }
    }

    @Test
    void compensatorRunsZeroTransactionRemoteCallsReusesEmbeddedVectorOnMilvusRecoveryAndHandlesModelDrift() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-16T06:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("vec_comp_milvus_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            VectorSyncRepository repo = newVectorRepo(session, clock);
            String h1 = VectorSyncModels.sha256Hex("商品 燕麦拿铁");
            repo.upsertProductMutation("p-latte", "m-1", "drink", true, h1, "商品 燕麦拿铁", "{\"minPriceCent\":950,\"attributes\":{}}");

            IAiEnginePort engine = mock(IAiEnginePort.class);
            AtomicInteger embedCalls = new AtomicInteger();
            AtomicInteger milvusUpsertCalls = new AtomicInteger();

            when(engine.vectorRuntime()).thenReturn(
                new VectorRuntimeVO("milvus", "fail_fast", true, "emb-v1@4d", 4, "prod__v1_4d", "kb__v1_4d", 512, 0, 0, true)
            );
            when(engine.embedVectors(eq("passage"), anyList())).thenAnswer(inv -> {
                assertFalse(TransactionSynchronizationManager.isActualTransactionActive(), "远程 Embedding 期间严禁持有数据库事务");
                embedCalls.incrementAndGet();
                List<VectorSyncModels.EmbedItem> items = inv.getArgument(1);
                byte[] v = unitVec(4, 2);
                return new VectorSyncModels.EmbedBatchResult(
                    "emb-v1@4d",
                    4,
                    items
                        .stream()
                        .map(it ->
                            new VectorSyncModels.EmbeddedVector(it.id(), it.sourceVersion(), it.contentHash(), v, VectorSyncModels.encodeBase64(v), 1.0d)
                        )
                        .toList()
                );
            });
            // 第 1 次 Milvus Upsert 注入 503 故障，第 2 次恢复成功
            doAnswer(inv -> {
                assertFalse(TransactionSynchronizationManager.isActualTransactionActive(), "远程 Milvus Upsert 期间严禁持有数据库事务");
                if (milvusUpsertCalls.incrementAndGet() == 1) {
                    throw new VectorSyncModels.VectorUnavailableException("MILVUS_UNAVAILABLE", true);
                }
                return null;
            })
                .when(engine)
                .upsertProductVectors(anyString(), anyInt(), anyList());

            VectorSyncCompensator comp = new VectorSyncCompensator(repo, engine);
            ReflectionTestUtils.setField(comp, "clock", clock);
            comp.setConfiguredBackend("milvus");
            comp.setJitterEnabled(false);

            // 第 1 轮：Embedding 成功落库 vector_blob，Milvus 503 失败进入退避 FAILED
            assertFalse(comp.compensateOnce());
            assertEquals(1, embedCalls.get());
            assertEquals(1, milvusUpsertCalls.get());
            ProductVectorStateVO afterMilvusDown = repo.findProductVector("p-latte");
            assertEquals("FAILED", afterMilvusDown.syncStatus());
            assertEquals("MILVUS_UNAVAILABLE", afterMilvusDown.lastErrorCode());
            assertNotNull(afterMilvusDown.vectorBlob());
            assertEquals(16, afterMilvusDown.vectorBlob().length);
            assertNull(afterMilvusDown.lastSyncedAt(), "同步失败严禁更新成功时间");

            // 跨越 5s 指数退避窗口后第 2 轮：Milvus 恢复，直接复用 MySQL vector_blob（零重复 Embedding 调用！）
            clock.advanceSeconds(6);
            assertTrue(comp.compensateOnce());
            assertEquals(1, embedCalls.get(), "Milvus 恢复时必须复用已持久化的向量，Embedding 新增调用次数须严格为 0");
            assertEquals(2, milvusUpsertCalls.get());
            ProductVectorStateVO synced = repo.findProductVector("p-latte");
            assertEquals("SYNCED", synced.syncStatus());
            assertEquals(1L, synced.milvusSyncedVersion());
            assertNotNull(synced.lastSyncedAt());

            // Scenario 7：模拟运行态模型/维度切换为 emb-v2@8d -> 自动进入 REBUILDING 并全量重建回 IDLE
            when(engine.vectorRuntime()).thenReturn(
                new VectorRuntimeVO("milvus", "fail_fast", true, "emb-v2@8d", 8, "prod__v2_8d", "kb__v2_8d", 512, 0, 0, true)
            );
            when(engine.embedVectors(eq("passage"), anyList())).thenAnswer(inv -> {
                embedCalls.incrementAndGet();
                List<VectorSyncModels.EmbedItem> items = inv.getArgument(1);
                byte[] v8 = unitVec(8, 3);
                return new VectorSyncModels.EmbedBatchResult(
                    "emb-v2@8d",
                    8,
                    items
                        .stream()
                        .map(it ->
                            new VectorSyncModels.EmbeddedVector(it.id(), it.sourceVersion(), it.contentHash(), v8, VectorSyncModels.encodeBase64(v8), 1.0d)
                        )
                        .toList()
                );
            });

            assertTrue(comp.compensateOnce());
            VectorIndexMetaVO meta = repo.findIndexMeta(VectorIndexMetaVO.SCOPE_PRODUCT);
            assertEquals("emb-v2@8d", meta.activeModel());
            assertEquals(8, meta.activeDim());
            assertEquals(VectorIndexMetaVO.REBUILD_IDLE, meta.rebuildStatus());
            ProductVectorStateVO rebuilt = repo.findProductVector("p-latte");
            assertEquals("SYNCED", rebuilt.syncStatus());
            assertEquals("emb-v2@8d", rebuilt.embeddingModel());
            assertEquals(8, rebuilt.embeddingDim());
            assertEquals(32, rebuilt.vectorBlob().length);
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
    void merchantDeactivationAndReactivationSynchronizeProductVectorIsActiveAndFenceStaleWrites() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-12-16T08:00:00Z"));
        SqlSessionFactory factory = newH2SessionFactory("vec_merchant_status_" + UUID.randomUUID().toString().replace("-", ""));

        try (SqlSession session = factory.openSession(true)) {
            VectorSyncRepository repo = newVectorRepo(session, clock);
            repo.initializeIndexMetaIfBlank(VectorIndexMetaVO.SCOPE_PRODUCT, "emb-v1@4d", 4, "prod__v1_4d");

            ProductAggregate published = new ProductAggregate(
                "p-m1",
                "m-suspend",
                "store-1",
                "手冲冷萃",
                "清爽提神",
                "drink",
                "",
                "PUBLISHED",
                0,
                List.of(new ProductSkuEntity("sku-m1", "大杯", 1200L, "ACTIVE", 0))
            );
            String canonicalText = cn.bugstack.ai.cases.catalog.impl.ProductVectorMutationSupport.buildCanonicalIndexText(published);
            String canonicalHash = VectorSyncModels.sha256Hex(canonicalText);
            repo.upsertProductMutation("p-m1", "m-suspend", "drink", true, canonicalHash, canonicalText, "{\"minPriceCent\":1200,\"attributes\":{}}");
            List<ProductVectorStateVO> claimed = repo.claimDueProductVectors(10, "lease-sync-1", 120);
            assertEquals(1, claimed.size());
            assertTrue(repo.completeProductVectorCas("p-m1", 1L, canonicalHash, "lease-sync-1", "emb-v1@4d", 4, unitVec(4, 0), 1.0d, true, "SYNCED"));

            IMerchantApplicationService apps = mock(IMerchantApplicationService.class);
            IMerchantService merchants = mock(IMerchantService.class);
            IAccessService access = mock(IAccessService.class);
            ICatalogReadService catalogRead = mock(ICatalogReadService.class);
            when(merchants.changeStatus("m-suspend", false)).thenReturn(true);
            when(merchants.changeStatus("m-suspend", true)).thenReturn(true);
            when(catalogRead.searchManaged("m-suspend", "", null, "PUBLISHED", 1, 100)).thenReturn(List.of(published));

            List<Object> publishedEvents = new ArrayList<>();
            ApplicationEventPublisher publisher = publishedEvents::add;
            MerchantAdmissionCaseImpl admission = new MerchantAdmissionCaseImpl(apps, merchants, access, repo, catalogRead, publisher);

            // 1) 商户停业：同事务批量置 is_active=0 + PENDING_DELETE，并推进 source_version 隔离旧租约
            admission.setActive("admin-1", "m-suspend", false, "违规停业");
            ProductVectorStateVO suspended = repo.findProductVector("p-m1");
            assertFalse(suspended.active());
            assertEquals(ProductVectorStateVO.STATUS_PENDING_DELETE, suspended.syncStatus());
            assertEquals(2L, suspended.sourceVersion());
            assertTrue(
                publishedEvents
                    .stream()
                    .anyMatch(
                        e ->
                            e instanceof VectorSyncModels.ProductVectorInvalidationEvent inv &&
                            inv.items().size() == 1 &&
                            "p-m1".equals(inv.items().get(0).productId())
                    )
            );
            // 旧版本 CAS 回写必须被拒绝
            assertFalse(repo.completeProductVectorCas("p-m1", 1L, canonicalHash, "lease-sync-1", "emb-v1@4d", 4, unitVec(4, 0), 1.0d, true, "SYNCED"));

            // 停业失效完成清理 -> DELETED (is_active=0)
            List<ProductVectorStateVO> delClaimed = repo.claimDueProductVectors(10, "lease-del-2", 120);
            assertEquals(1, delClaimed.size());
            assertTrue(repo.completeProductDeleteCas("p-m1", 2L, "lease-del-2", true));
            assertEquals(ProductVectorStateVO.STATUS_DELETED, repo.findProductVector("p-m1").syncStatus());

            // 2) 商户恢复营业：重新激活名下 PUBLISHED 商品为 is_active=1，文本未变直接复用既有向量进入 EMBEDDED
            publishedEvents.clear();
            admission.setActive("admin-1", "m-suspend", true, "整改恢复");
            ProductVectorStateVO resumed = repo.findProductVector("p-m1");
            assertTrue(resumed.active());
            assertEquals(3L, resumed.sourceVersion());
            assertEquals(ProductVectorStateVO.STATUS_EMBEDDED, resumed.syncStatus());
            assertTrue(
                publishedEvents
                    .stream()
                    .anyMatch(e -> e instanceof ProductCatalogChangedEvent ev && "p-m1".equals(ev.productId()) && "MERCHANT_RESUMED".equals(ev.reason()))
            );
        }
    }
}
