package cn.bugstack.ai.cases.merchant.impl;

import cn.bugstack.ai.cases.merchant.IMerchantAdmissionCase;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.*;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** 申请、商户、首店和 Owner 关系只能全部提交或全部回滚。 */
@Service
public class MerchantAdmissionCaseImpl implements IMerchantAdmissionCase {

    private final IMerchantApplicationService applications;
    private final IMerchantService merchants;
    private final IAccessService access;

    public MerchantAdmissionCaseImpl(IMerchantApplicationService applications, IMerchantService merchants, IAccessService access) {
        this.applications = applications;
        this.merchants = merchants;
        this.access = access;
    }

    @Transactional(rollbackFor = Exception.class)
    public MerchantVO approve(String actor, String id) {
        access.requireAdmin(actor);
        String applicationId = cleanText(id, "申请 ID", 64);
        MerchantVO m = applications.approveAndOpen(applicationId, actor);
        Checks.require(m != null && m.id() != null && !m.id().isBlank(), ResponseCode.STATE_CONFLICT);
        // 通过公开申请查询取归属，不能由客户端指定将 Owner 授给谁。
        String applicant = applications.applicantOf(applicationId);
        access.grantInitialOwner(m.id(), applicant, applicationId);
        access.audit(actor, "MERCHANT_APPROVED", applicationId, m.id(), "审核通过并原子开通");
        return m;
    }

    @Transactional(rollbackFor = Exception.class)
    public void reject(String actor, String id, String reason) {
        access.requireAdmin(actor);
        String applicationId = cleanText(id, "申请 ID", 64);
        applications.reject(applicationId, actor, reason);
        access.audit(actor, "MERCHANT_REJECTED", applicationId, null, cleanText(reason, "驳回原因", 500));
    }

    @Transactional(rollbackFor = Exception.class)
    public void setActive(String actor, String id, boolean active, String reason) {
        access.requireAdmin(actor);
        String merchantId = cleanText(id, "商户ID", 64);
        String cleanReason = cleanText(reason, "状态变更原因", 500);
        if (merchants.changeStatus(merchantId, active)) {
            access.audit(actor, active ? "MERCHANT_RESUMED" : "MERCHANT_SUSPENDED", merchantId, merchantId, cleanReason);
        }
    }

    /** 停用商户也可以纠正经营资料；这不会恢复其新交易资格。 */
    @Transactional(rollbackFor = Exception.class)
    public MerchantVO updateProfile(String actor, String id, String name, String storeName, String location) {
        access.requirePermission(actor, id, "store.manage");
        merchants.updateProfile(id, name, storeName, location);
        access.audit(actor, "MERCHANT_PROFILE_CHANGED", id, id, "更新商户和自提门店资料");
        return merchants.find(id);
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
        access.requirePermission(actor, id, "store.manage");
        merchants.updateProfile(id, name, storeName, location, description, businessHours, imageUrl);
        access.audit(actor, "MERCHANT_PROFILE_CHANGED", id, id, "更新商户和自提门店资料");
        return merchants.find(id);
    }

    @Override
    public String uploadStoreImage(String actor, String id, byte[] bytes) {
        access.requirePermission(actor, id, "store.manage");
        return merchants.storeImage(id, bytes);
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
