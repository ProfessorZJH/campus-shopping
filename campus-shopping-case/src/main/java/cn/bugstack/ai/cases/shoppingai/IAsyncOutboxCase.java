package cn.bugstack.ai.cases.shoppingai;

/** 统一持久化异步 Outbox 任务编排用例：严格三阶段无长锁（短事务领取 -> 零事务远端执行 -> 短事务 CAS 确认）。 */
public interface IAsyncOutboxCase {
    /** 批量领取并执行到期任务，返回本轮实际处理条数。 */
    int drainBatch(int batchSize);

    /** 精确领取并立即执行指定任务 ID（复用同一套租约与 CAS 状态机），返回是否成功完成。 */
    boolean executeNow(String taskId);
}
