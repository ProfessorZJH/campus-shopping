package cn.bugstack.ai.api;

import cn.bugstack.ai.api.dto.ObservabilitySnapshotResponseDTO;
import cn.bugstack.ai.api.response.Response;
import java.security.Principal;

/** 平台可观测性快照对外契约，由 Trigger 的 ObservabilityController 实现。 */
public interface IObservabilityApi {
    /** 平台管理员获取运行态延迟分位、请求计数与 JVM 健康快照。 */
    Response<ObservabilitySnapshotResponseDTO> snapshot(Principal principal);
}
