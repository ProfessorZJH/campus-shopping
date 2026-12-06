package cn.bugstack.ai.domain.trading.model.aggregate;

import static cn.bugstack.ai.types.common.Checks.*;

import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleStatusEnumVO;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.types.enums.ResponseCode;
import java.time.Instant;
import java.util.regex.Pattern;

/** 退款申请、争议、裁决和提货互斥规则；外层用例负责与订单、库存的原子提交。 */
public final class AfterSaleAggregate {

    private static final Pattern MEDIA_URL = Pattern.compile(
        "^/media/(?:[a-f0-9-]+|qiniu/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\\.png$"
    );

    private final AfterSaleVO original;
    private AfterSaleStatusEnumVO status;
    private String decision;

    public AfterSaleAggregate(AfterSaleVO value) {
        original = java.util.Objects.requireNonNull(value);
        status = AfterSaleStatusEnumVO.fromCode(value.status());
        decision = value.decisionReason();
    }

    public static AfterSaleVO request(OrderAggregate order, String buyer, String reason, AfterSaleVO previous, String id, Instant now) {
        return request(order, buyer, reason, "", previous, id, now);
    }

    public static AfterSaleVO request(
        OrderAggregate order,
        String buyer,
        String reason,
        String evidenceImageUrl,
        AfterSaleVO previous,
        String id,
        Instant now
    ) {
        java.util.Objects.requireNonNull(order, "订单不能为空");
        java.util.Objects.requireNonNull(now, "当前时间不能为空");
        order.requireBuyer(buyer);
        order.requirePaidForRefund();
        String clean = cleanText(reason, "退款原因", 500);
        String cleanEvidence = validateEvidenceImage(evidenceImageUrl);
        if (previous != null) {
            require(
                order.getId().equals(previous.orderId()) &&
                    buyer.equals(previous.buyerId()) &&
                    order.getMerchantId().equals(previous.merchantId()) &&
                    previous.state() == AfterSaleStatusEnumVO.REQUESTED &&
                    clean.equals(previous.reason()) &&
                    cleanEvidence.equals(previous.evidenceImageUrl()),
                ResponseCode.REFUND_STATE_INVALID
            );
            return previous;
        }
        String cleanId = cleanText(id, "售后编号", 64);
        return new AfterSaleVO(cleanId, order.getId(), buyer, order.getMerchantId(), AfterSaleStatusEnumVO.REQUESTED.getCode(), clean, "", now, cleanEvidence);
    }

    private static String validateEvidenceImage(String value) {
        if (value == null) return "";
        require(!hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        if (value.isBlank()) return "";
        require(value.length() <= 255 && MEDIA_URL.matcher(value).matches(), ResponseCode.ILLEGAL_PARAMETER);
        return value;
    }

    public boolean reject(String reason) {
        String clean = cleanText(reason, "驳回理由", 500);
        if (status == AfterSaleStatusEnumVO.REJECTED) return false;
        requireReviewable();
        decision = clean;
        status = AfterSaleStatusEnumVO.REJECTED;
        return true;
    }

    public boolean appeal(OrderAggregate order, String buyer) {
        java.util.Objects.requireNonNull(order, "订单不能为空");
        require(
            original.orderId().equals(order.getId()) && original.buyerId().equals(order.getBuyerId()) && original.merchantId().equals(order.getMerchantId()),
            ResponseCode.REFUND_STATE_INVALID
        );
        order.requireBuyer(buyer);
        order.requirePaidForRefund();
        if (status == AfterSaleStatusEnumVO.DISPUTED) return false;
        require(status == AfterSaleStatusEnumVO.REJECTED, ResponseCode.REFUND_STATE_INVALID);
        status = AfterSaleStatusEnumVO.DISPUTED;
        return true;
    }

    public void approve(String reason) {
        String clean = cleanText(reason, "退款审核说明", 500);
        requireReviewable();
        decision = clean;
        status = AfterSaleStatusEnumVO.APPROVED;
    }

    public void requireMerchantReview() {
        require(status != AfterSaleStatusEnumVO.DISPUTED, ResponseCode.AUTH_FORBIDDEN);
        require(status == AfterSaleStatusEnumVO.REQUESTED || status == AfterSaleStatusEnumVO.REJECTED, ResponseCode.REFUND_STATE_INVALID);
    }

    /** 平台仅裁决买家已申诉的争议；不得跳过商户审核。 */
    public void requirePlatformReview() {
        require(status == AfterSaleStatusEnumVO.DISPUTED, ResponseCode.REFUND_STATE_INVALID);
    }

    public void requirePickupAllowed() {
        require(status == AfterSaleStatusEnumVO.REJECTED, ResponseCode.REFUND_STATE_INVALID);
    }

    private void requireReviewable() {
        require(status == AfterSaleStatusEnumVO.REQUESTED || status == AfterSaleStatusEnumVO.DISPUTED, ResponseCode.REFUND_STATE_INVALID);
    }

    private static String cleanText(String value, String field, int max) {
        require(value != null && !hasControlChar(value), ResponseCode.ILLEGAL_PARAMETER);
        return text(value, field, max);
    }

    private static boolean hasControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }

    public AfterSaleStatusEnumVO state() {
        return status;
    }

    public boolean isTerminal() {
        return status == AfterSaleStatusEnumVO.APPROVED;
    }

    public AfterSaleVO view() {
        return new AfterSaleVO(
            original.id(),
            original.orderId(),
            original.buyerId(),
            original.merchantId(),
            status.getCode(),
            original.reason(),
            decision,
            original.createdAt(),
            original.evidenceImageUrl()
        );
    }
}
