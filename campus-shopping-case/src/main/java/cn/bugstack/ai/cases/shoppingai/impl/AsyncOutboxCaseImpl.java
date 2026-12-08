package cn.bugstack.ai.cases.shoppingai.impl;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.cases.shoppingai.IAsyncOutboxCase;
import cn.bugstack.ai.domain.catalog.service.ICatalogService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAsyncOutboxRepository;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxPayload;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskTypeEnumVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AsyncOutboxTaskVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeDocumentVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.ProductIndexVO;
import cn.bugstack.ai.domain.shoppingai.service.IKnowledgeService;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * 统一 MySQL Outbox 三阶段零长锁执行器：
 * 1. Phase 1（短事务 REQUIRES_NEW）：FOR UPDATE SKIP LOCKED 领取任务并签发唯一 attempt_token 租约；
 * 2. Phase 2（Propagation.NEVER）：彻底释放数据库连接与行锁后再发起 Python AI 远端 I/O；
 * 3. Phase 3（短事务 REQUIRES_NEW）：按 attempt_token 执行 CAS 提交 SUCCEEDED 或退避重试 / DEAD。
 */
@Service
public class AsyncOutboxCaseImpl implements IAsyncOutboxCase {

    private static final Logger log = LoggerFactory.getLogger(AsyncOutboxCaseImpl.class);
    static final int DEFAULT_LEASE_SECONDS = 120;
    private static final long BASE_BACKOFF_SECONDS = 5L;
    private static final long LEASE_CONFLICT_BACKOFF_SECONDS = 60L;
    private static final long MAX_BACKOFF_SECONDS = 300L;

    private final IAsyncOutboxRepository outbox;
    private final IKnowledgeService knowledge;
    private final IAiEnginePort engine;
    private final IAccessService access;
    private final KnowledgeEgressPolicy egress;
    private final ICatalogService catalog;
    private final Clock clock;

    public AsyncOutboxCaseImpl(
        IAsyncOutboxRepository outbox,
        IKnowledgeService knowledge,
        IAiEnginePort engine,
        IAccessService access,
        KnowledgeEgressPolicy egress,
        ICatalogService catalog,
        Clock clock
    ) {
        this.outbox = outbox;
        this.knowledge = knowledge;
        this.engine = engine;
        this.access = access;
        this.egress = egress;
        this.catalog = catalog;
        this.clock = clock == null ? Clock.systemUTC() : clock;
    }

    @Override
    @Transactional(propagation = Propagation.NEVER)
    public int drainBatch(int batchSize) {
        int safeBatch = Math.max(1, Math.min(100, batchSize));
        int processed = 0;
        // 逐条就近领取租约，避免整批预领取时前序慢调用拖垮后续任务的 120s 租约并引发多实例乱序并发写。
        for (int i = 0; i < safeBatch; i++) {
            if (Thread.currentThread().isInterrupted()) {
                break;
            }
            List<AsyncOutboxTaskVO> claimed = outbox.claimBatch(1, DEFAULT_LEASE_SECONDS);
            if (claimed == null || claimed.isEmpty()) {
                break;
            }
            processClaimedTask(claimed.get(0), false);
            processed++;
        }
        return processed;
    }

    @Override
    @Transactional(propagation = Propagation.NEVER)
    public boolean executeNow(String taskId) {
        AsyncOutboxTaskVO claimed = outbox.claimById(taskId, DEFAULT_LEASE_SECONDS);
        if (claimed == null) {
            return false;
        }
        return processClaimedTask(claimed, true);
    }

    private boolean processClaimedTask(AsyncOutboxTaskVO task, boolean propagateUnexpected) {
        if (task.leaseExpiresAt() != null && !clock.instant().isBefore(task.leaseExpiresAt())) {
            log.warn("outbox_lease_expired_before_dispatch taskId={} taskType={} attempt={}", task.id(), task.taskType(), task.attemptCount());
            return false;
        }
        String previousReqId = MDC.get("requestId");
        boolean generatedReqId = previousReqId == null || previousReqId.isBlank();
        if (generatedReqId) {
            MDC.put("requestId", UUID.randomUUID().toString());
        }
        try {
            dispatchTask(task);
            boolean committed = outbox.completeSucceeded(task.id(), task.attemptToken());
            if (!committed) {
                log.warn("outbox_cas_lost_on_success taskId={} taskType={} attempt={}", task.id(), task.taskType(), task.attemptCount());
            }
            return committed;
        } catch (AppException e) {
            String diagnostic = FailureDiagnostics.describe(e);
            boolean retryable = isRetryableCode(e.getCode());
            boolean dead = !retryable || task.attemptCount() >= task.maxAttempts();
            long delaySec = ResponseCode.STATE_CONFLICT.getCode().equals(e.getCode())
                ? Math.max(LEASE_CONFLICT_BACKOFF_SECONDS, backoffSeconds(task.attemptCount()))
                : backoffSeconds(task.attemptCount());
            Instant nextRun = clock.instant().plusSeconds(delaySec);
            outbox.completeFailed(task.id(), task.attemptToken(), dead, nextRun, diagnostic);
            log.warn(
                "outbox_task_failed taskId={} taskType={} attempt={}/{} dead={} code={} diagnostic={}",
                task.id(),
                task.taskType(),
                task.attemptCount(),
                task.maxAttempts(),
                dead,
                e.getCode(),
                diagnostic
            );
            if (propagateUnexpected && !retryable) {
                throw e;
            }
            return false;
        } catch (RuntimeException e) {
            String diagnostic = FailureDiagnostics.describe(e);
            boolean dead = task.attemptCount() >= task.maxAttempts();
            Instant nextRun = clock.instant().plusSeconds(backoffSeconds(task.attemptCount()));
            outbox.completeFailed(task.id(), task.attemptToken(), dead, nextRun, diagnostic);
            log.error(
                "outbox_task_error taskId={} taskType={} attempt={}/{} dead={} diagnostic={}",
                task.id(),
                task.taskType(),
                task.attemptCount(),
                task.maxAttempts(),
                dead,
                diagnostic
            );
            if (propagateUnexpected) {
                throw e;
            }
            return false;
        } finally {
            if (generatedReqId) {
                MDC.remove("requestId");
            }
        }
    }

    private void dispatchTask(AsyncOutboxTaskVO task) {
        AsyncOutboxTaskTypeEnumVO type = task.taskTypeEnum();
        if (type == AsyncOutboxTaskTypeEnumVO.KNOWLEDGE_INDEX) {
            executeKnowledgeIndex(task);
            return;
        }
        if (type == AsyncOutboxTaskTypeEnumVO.PRODUCT_VECTOR_SYNC) {
            executeProductVectorSync(task);
            return;
        }
        throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
    }

    private void executeKnowledgeIndex(AsyncOutboxTaskVO task) {
        Map<String, String> payload = AsyncOutboxPayload.decode(task.payloadJson());
        String documentId = textField(payload, "documentId", task.aggregateId());
        String actor = textField(payload, "actor", "");
        KnowledgeDocumentVO doc = knowledge.document(documentId);
        // 不可变文档版本若已由在途或先前尝试完成建索引，幂等视为成功。
        if ("READY".equals(doc.indexStatus())) {
            return;
        }
        var attempt = knowledge.beginIndex(doc.id());
        require(attempt != null && doc.id().equals(attempt.documentId()), ResponseCode.STATE_CONFLICT);
        boolean indexed = false;
        try {
            boolean external = egress.allows(doc.visibility(), doc.baseId(), doc.merchantId());
            if (external && !actor.isBlank()) {
                access.audit(actor, "AI_EXTERNAL_INDEX_REQUESTED", doc.id(), doc.merchantId(), "知识嵌入范围：已批准知识版本；不记录正文");
            }
            engine.index(doc.id(), doc.title(), doc.content(), doc.version(), external);
            indexed = true;
        } catch (AppException e) {
            if (!ResponseCode.AI_UNAVAILABLE.getCode().equals(e.getCode())) {
                knowledge.completeIndex(attempt, false, "索引构建中断，请重试");
                throw e;
            }
            require(knowledge.completeIndex(attempt, false, "索引构建失败，可检查服务配置后重试"), ResponseCode.STATE_CONFLICT);
            throw e;
        } catch (RuntimeException e) {
            require(knowledge.completeIndex(attempt, false, "索引构建失败，可检查服务配置后重试"), ResponseCode.STATE_CONFLICT);
            throw e;
        }
        if (indexed) {
            require(knowledge.completeIndex(attempt, true, ""), ResponseCode.STATE_CONFLICT);
        }
    }

    private static boolean isRetryableCode(String code) {
        return (
            ResponseCode.AI_UNAVAILABLE.getCode().equals(code) ||
            ResponseCode.AUTH_RATE_LIMITED.getCode().equals(code) ||
            ResponseCode.STATE_CONFLICT.getCode().equals(code) ||
            ResponseCode.UN_ERROR.getCode().equals(code)
        );
    }

    private void executeProductVectorSync(AsyncOutboxTaskVO task) {
        Map<String, String> payload = AsyncOutboxPayload.decode(task.payloadJson());
        String productId = textField(payload, "productId", task.aggregateId());
        if (productId == null || productId.isBlank()) {
            return;
        }
        // 实时复核 MySQL 公开上架与商户经营状态，仅同步有效公开商品；下架/停业商品立即从向量索引删除。
        var recalled = catalog.recallByIds(List.of(productId));
        List<ProductIndexVO> batch =
            recalled == null
                ? List.of()
                : recalled
                      .stream()
                      .filter(product -> product != null && productId.equals(product.getId()) && "PUBLISHED".equals(product.getStatus()))
                      .map(product -> {
                          var skus = product.getSkus();
                          List<String> activeSpecs =
                              skus == null
                                  ? List.of()
                                  : skus
                                        .stream()
                                        .filter(sku -> sku != null && "ACTIVE".equals(sku.status()) && sku.specKey() != null)
                                        .map(sku -> sku.specKey())
                                        .toList();
                          return new ProductIndexVO(
                              product.getId(),
                              product.getMerchantId(),
                              product.getTitle(),
                              product.getDescription(),
                              product.getCategoryCode(),
                              activeSpecs
                          );
                      })
                      .toList();
        if (!batch.isEmpty()) {
            engine.indexProducts(batch);
        } else {
            engine.deleteProducts(List.of(productId));
        }
    }

    private static String textField(Map<String, String> payload, String field, String fallback) {
        if (payload != null) {
            String value = payload.get(field);
            if (value != null && !value.isBlank()) {
                return value.strip();
            }
        }
        return fallback == null ? "" : fallback.strip();
    }

    static long backoffSeconds(int attemptCount) {
        int shift = Math.max(0, Math.min(6, attemptCount - 1));
        return Math.min(MAX_BACKOFF_SECONDS, BASE_BACKOFF_SECONDS * (1L << shift));
    }
}
