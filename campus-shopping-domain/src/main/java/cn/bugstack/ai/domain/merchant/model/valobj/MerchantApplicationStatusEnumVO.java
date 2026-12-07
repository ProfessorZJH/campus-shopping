package cn.bugstack.ai.domain.merchant.model.valobj;

import cn.bugstack.ai.types.common.EnumValues;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;

/** 商户入驻申请的审核状态值对象。 */
public enum MerchantApplicationStatusEnumVO {
    SUBMITTED,
    APPROVED,
    REJECTED;

    public static String filter(String code) {
        if (code != null) {
            for (int i = 0; i < code.length(); i++) {
                if (Character.isISOControl(code.charAt(i))) {
                    throw new AppException(ResponseCode.ILLEGAL_PARAMETER);
                }
            }
        }
        return EnumValues.filter(MerchantApplicationStatusEnumVO.class, code);
    }
}
