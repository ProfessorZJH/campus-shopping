package cn.bugstack.ai.cases.identity;

import cn.bugstack.ai.cases.identity.model.PlatformGovernanceSnapshot;

/** 平台运营治理总览只读用例，基于既有领域只读能力汇总全站治理健康度与风险告警。 */
public interface IPlatformGovernanceCase {
    /**
     * 计算平台治理健康总览快照（默认窗口 7 天，合法范围 1～30 天）。
     * 仅允许处于启用状态的平台管理员访问。
     */
    PlatformGovernanceSnapshot overview(String actor, Integer days);
}
