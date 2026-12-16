package cn.bugstack.ai.cases.merchant.impl;

import cn.bugstack.ai.cases.catalog.impl.ProductVectorMutationSupport;
import cn.bugstack.ai.cases.catalog.model.ProductCatalogChangedEvent;
import cn.bugstack.ai.cases.merchant.IMerchantAdmissionCase;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.*;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IVectorSyncRepository;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.common.FailureDiagnostics;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.List;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 申请、商户、首店和 Owner 关系只能全部提交或全部回滚。 */
@Service
public class MerchantAdmissionCaseImpl implements IMerchantAdmissionCase {

    private static final Logger log = LoggerFactory.getLogger(MerchantAdmissionCaseImpl.class);
    private static final int RESUME_SYNC_PAGE_SIZE = 100;
    private static final int RESUME_SYNC_MAX_PAGES = 100;

    private final IMerchantApplicationService applications;
    private final IMerchantService merchants;
    private final IAccessService access;
    private final IVectorSyncRepository vectorSync;
    private final ICatalogReadService catalogRead;
    private final ApplicationEventPublisher eventPublisher;

    public MerchantAdmissionCaseImpl(IMerchantApplicationService applications, IMerchantService merchants, IAccessService access) {
        this(applications, merchants, access, null, null, null);
    }

    @Autowired
    public MerchantAdmissionCaseImpl(
        IMerchantApplicationService applications,
        IMerchantService merchants,
        IAccessService access,
        @Nullable IVectorSyncRepository vectorSync,
        @Nullable ICatalogReadService catalogRead,
        @Nullable ApplicationEventPublisher eventPublisher
    ) {
        this.applications = applications;
        this.merchants = merchants;
        this.access = access;
        this.vectorSync = vectorSync;
        this.catalogRead = catalogRead;
        this.eventPublisher = eventPublisher;
    }

    @Transactional(rollbackFor = Exception.class)
    public MerchantVO approve(String actor, String id) {
        String normalizedActor = requireActor(actor);
        access.requireAdmin(normalizedActor);
        String applicationId = cleanText(id, "申请 ID", 64);
        MerchantVO m = applications.approveAndOpen(applicationId, normalizedActor);
        Checks.require(m != null && m.id() != null && !m.id().isBlank(), ResponseCode.STATE_CONFLICT);
        // 通过公开申请查询取归属，不能由客户端指定将 Owner 授给谁。
        String applicant = applications.applicantOf(applicationId);
        access.grantInitialOwner(m.id(), applicant, applicationId);
        access.audit(normalizedActor, "MERCHANT_APPROVED", applicationId, m.id(), "审核通过并原子开通");
        return m;
    }

    @Transactional(rollbackFor = Exception.class)
    public void reject(String actor, String id, String reason) {
        String normalizedActor = requireActor(actor);
        access.requireAdmin(normalizedActor);
        String applicationId = cleanText(id, "申请 ID", 64);
        String cleanReason = cleanText(reason, "驳回原因", 500);
        applications.reject(applicationId, normalizedActor, cleanReason);
        access.audit(normalizedActor, "MERCHANT_REJECTED", applicationId, null, cleanReason);
    }

    @Transactional(rollbackFor = Exception.class)
    public void setActive(String actor, String id, boolean active, String reason) {
        String normalizedActor = requireActor(actor);
        access.requireAdmin(normalizedActor);
        String merchantId = cleanText(id, "商户ID", 64);
        String cleanReason = cleanText(reason, "状态变更原因", 500);
        if (merchants.changeStatus(merchantId, active)) {
            access.audit(normalizedActor, active ? "MERCHANT_RESUMED" : "MERCHANT_SUSPENDED", merchantId, merchantId, cleanReason);
            if (!active) {
                ProductVectorMutationSupport.recordMerchantDeactivated(vectorSync, eventPublisher, merchantId);
            } else {
                reactivateMerchantProductVectors(merchantId);
            }
        }
    }

    private void reactivateMerchantProductVectors(String merchantId) {
        if (vectorSync == null || catalogRead == null) return;
        for (int page = 1; page <= RESUME_SYNC_MAX_PAGES; page++) {
            List<ProductAggregate> published = catalogRead.searchManaged(merchantId, "", null, "PUBLISHED", page, RESUME_SYNC_PAGE_SIZE);
            if (published == null || published.isEmpty()) break;
            for (ProductAggregate product : published) {
                ProductVectorMutationSupport.recordProductMutation(vectorSync, eventPublisher, product, true);
                if (eventPublisher != null) {
                    try {
                        eventPublisher.publishEvent(new ProductCatalogChangedEvent(product.getId(), "MERCHANT_RESUMED"));
                    } catch (RuntimeException error) {
                        log.warn("merchant_resume_vector_event_failed diagnostic={}", FailureDiagnostics.describe(error));
                    }
                }
            }
            if (published.size() < RESUME_SYNC_PAGE_SIZE) break;
        }
    }

    /** 停用商户也可以纠正经营资料；这不会恢复其新交易资格。 */
    @Transactional(rollbackFor = Exception.class)
    public MerchantVO updateProfile(String actor, String id, String name, String storeName, String location) {
        String normalizedActor = requireActor(actor);
        String merchantId = requireMerchantId(id);
        access.requirePermission(normalizedActor, merchantId, "store.manage");
        merchants.updateProfile(merchantId, name, storeName, location);
        access.audit(normalizedActor, "MERCHANT_PROFILE_CHANGED", merchantId, merchantId, "更新商户和自提门店资料");
        return merchants.find(merchantId);
    }

    /** 新增门店公开介绍、营业时段和图片；旧调用继续保留既有扩展字段。 */
    @Transactional(rollbackFor = Exception.class)
    public MerchantVO updateProfile(
        String actor,
        String id,
        String name,
        String storeName,
        String location,
        String description,
        String businessHours,
        String imageUrl
    ) {
        String normalizedActor = requireActor(actor);
        String merchantId = requireMerchantId(id);
        access.requirePermission(normalizedActor, merchantId, "store.manage");
        merchants.updateProfile(merchantId, name, storeName, location, description, businessHours, imageUrl);
        access.audit(normalizedActor, "MERCHANT_PROFILE_CHANGED", merchantId, merchantId, "更新商户和自提门店资料");
        return merchants.find(merchantId);
    }

    @Override
    public String uploadStoreImage(String actor, String id, byte[] bytes) {
        String normalizedActor = requireActor(actor);
        String merchantId = requireMerchantId(id);
        access.requirePermission(normalizedActor, merchantId, "store.manage");
        return merchants.storeImage(merchantId, bytes);
    }

    private static String requireActor(String actor) {
        Checks.require(actor != null && !actor.isBlank() && !hasControlChar(actor), ResponseCode.AUTH_UNAUTHENTICATED);
        String normalized = actor.strip();
        Checks.require(normalized.length() <= 64, ResponseCode.AUTH_UNAUTHENTICATED);
        return normalized;
    }

    private static String requireMerchantId(String merchantId) {
        Checks.require(merchantId != null && !merchantId.isBlank() && !hasControlChar(merchantId), ResponseCode.AUTH_FORBIDDEN);
        String normalized = merchantId.strip();
        Checks.require(normalized.length() <= 64, ResponseCode.AUTH_FORBIDDEN);
        return normalized;
    }

    private static String cleanText(String value, String field, int max) {
        Checks.require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return Checks.text(value, field, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
