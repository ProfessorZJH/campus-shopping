package cn.bugstack.ai.domain.merchant.service.impl;

import cn.bugstack.ai.domain.merchant.adapter.port.IStoreImagePort;
import cn.bugstack.ai.domain.merchant.adapter.repository.IMerchantRepository;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantStatusEnumVO;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.types.common.Checks;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.util.*;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 新交易持有商户行锁，与停用操作形成明确的先后顺序。 */
@Service
public class MerchantServiceImpl implements IMerchantService {

    private final IMerchantRepository repository;
    private final IStoreImagePort images;

    public MerchantServiceImpl(IMerchantRepository repository, IStoreImagePort images) {
        this.repository = repository;
        this.images = images;
    }

    public List<MerchantVO> findAll(List<String> ids) {
        Checks.require(ids != null && ids.size() <= 100, ResponseCode.ILLEGAL_PARAMETER);
        if (ids.isEmpty()) return List.of();
        List<String> normalized = new ArrayList<>(ids.size());
        for (String id : ids) {
            normalized.add(cleanText(id, "商户ID", 64));
        }
        return repository.findAll(normalized);
    }

    public MerchantVO publicDisplay(String id) {
        String merchantId = cleanText(id, "商户ID", 64);
        var m = repository.publicDisplay(merchantId);
        Checks.require(m != null, ResponseCode.NOT_FOUND);
        Checks.require(m.state() == MerchantStatusEnumVO.ACTIVE, ResponseCode.MERCHANT_SUSPENDED);
        return m;
    }

    public MerchantVO find(String id) {
        String merchantId = cleanText(id, "商户ID", 64);
        MerchantVO m = repository.find(merchantId, false);
        Checks.require(m != null, ResponseCode.NOT_FOUND);
        return m;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public MerchantVO requireActiveForNewTrade(String id) {
        String merchantId = cleanText(id, "商户ID", 64);
        MerchantVO m = repository.find(merchantId, true);
        Checks.require(m != null, ResponseCode.NOT_FOUND);
        Checks.require(m.state() == MerchantStatusEnumVO.ACTIVE, ResponseCode.MERCHANT_SUSPENDED);
        return m;
    }

    public List<MerchantVO> list(int page, int size, boolean activeOnly) {
        return list(page, size, activeOnly, "");
    }

    public List<MerchantVO> list(int page, int size, boolean activeOnly, String q) {
        return repository.list(Checks.offset(page, size), size, activeOnly, cleanOptional(q, 100));
    }

    public long count(boolean activeOnly) {
        return count(activeOnly, "");
    }

    public long count(boolean activeOnly, String q) {
        return repository.count(activeOnly, cleanOptional(q, 100));
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public boolean changeStatus(String id, boolean active) {
        String merchantId = cleanText(id, "商户ID", 64);
        MerchantVO m = repository.find(merchantId, true);
        Checks.require(m != null, ResponseCode.NOT_FOUND);
        MerchantStatusEnumVO state = active ? MerchantStatusEnumVO.ACTIVE : MerchantStatusEnumVO.SUSPENDED;
        if (m.state() == state) return false;
        repository.setStatus(merchantId, state.getCode());
        return true;
    }

    /** 旧调用只更新既有字段；新字段传 null，由加锁后的当前行保留原值。 */
    @org.springframework.transaction.annotation.Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public void updateProfile(String id, String name, String storeName, String location) {
        updateProfile(id, name, storeName, location, null, null, null);
    }

    /** 先验证所有字段和图片归属，再锁定并写入商户与门店，避免失败时留下部分变更。 */
    @org.springframework.transaction.annotation.Transactional(propagation = org.springframework.transaction.annotation.Propagation.MANDATORY)
    public void updateProfile(String id, String name, String storeName, String location, String description, String businessHours, String imageUrl) {
        String merchantId = cleanText(id, "商户ID", 64);
        String checkedName = cleanText(name, "商户名称", 100),
            checkedStore = cleanText(storeName, "门店名称", 100),
            checkedLocation = cleanText(location, "自提位置", 200);
        String parsedDescription = description == null ? null : cleanOptional(description, 2000),
            parsedHours = businessHours == null ? null : cleanOptional(businessHours, 200),
            parsedImage = imageUrl == null ? null : cleanOptional(imageUrl, 255);
        MerchantVO current = repository.find(merchantId, true);
        Checks.require(current != null, ResponseCode.NOT_FOUND);
        // 旧客户端未提交新字段时保留原值；显式空串才表示清空。
        String checkedDescription = parsedDescription == null ? nullToEmpty(current.description()) : parsedDescription,
            checkedHours = parsedHours == null ? nullToEmpty(current.businessHours()) : parsedHours,
            checkedImage = parsedImage == null ? nullToEmpty(current.imageUrl()) : parsedImage;
        if (!checkedImage.isBlank() && !checkedImage.equals(current.imageUrl())) images.requireOwned(merchantId, checkedImage);
        repository.updateProfile(merchantId, checkedName, checkedStore, checkedLocation, checkedDescription, checkedHours, checkedImage);
    }

    /** 门店图片可先上传后保存资料；上传本身不改变营业状态。 */
    public String storeImage(String merchantId, byte[] bytes) {
        String normalizedId = cleanText(merchantId, "商户ID", 64);
        Checks.require(bytes != null && bytes.length > 0, ResponseCode.UPLOAD_INVALID);
        Checks.require(repository.find(normalizedId, false) != null, ResponseCode.NOT_FOUND);
        return images.storeImage(bytes, normalizedId);
    }

    private static String cleanText(String value, String field, int max) {
        Checks.require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return Checks.text(value, field, max);
    }

    private static String cleanOptional(String value, int max) {
        if (value == null) return "";
        Checks.require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return Checks.optional(value, max);
    }

    private static String nullToEmpty(String value) {
        return value == null ? "" : value;
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
