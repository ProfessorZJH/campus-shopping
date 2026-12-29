package cn.bugstack.ai.cases.shoppingai;

import java.util.concurrent.CancellationException;

/** 当前会话轮次已收到取消请求，禁止继续提交模型结果。 */
public final class AiTurnCancelledException extends CancellationException {

    public AiTurnCancelledException() {
        super("AI turn cancelled");
    }
}
