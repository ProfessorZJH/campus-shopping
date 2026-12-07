package cn.bugstack.ai.domain.shoppingai.model.valobj;

import static cn.bugstack.ai.types.common.Checks.require;

import cn.bugstack.ai.types.enums.ResponseCode;

/** 一次索引请求的持久化比较令牌；迟到结果不能覆盖后续请求。 */
public record KnowledgeIndexAttemptVO(String documentId, String token) {
    public KnowledgeIndexAttemptVO {
        require(documentId != null && !documentId.isBlank() && token != null && !token.isBlank(), ResponseCode.ILLEGAL_PARAMETER);
    }
}
