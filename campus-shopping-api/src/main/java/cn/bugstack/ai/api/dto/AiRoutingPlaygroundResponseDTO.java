package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 能力槽位实时路由演练与逐跳故障转移链路追踪响应。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiRoutingPlaygroundResponseDTO {

    private boolean ok;
    private String capability;
    private String strategy;
    private String winningProviderId;
    private String winningProviderName;
    private String winningKeyMask;
    private String winningModel;
    private boolean usedEnvFallback;
    private Integer ttftMs;
    private int totalMs;
    private Double tokensPerSec;
    private int promptTokens;
    private int completionTokens;
    private int totalTokens;
    private String outputPreview;
    private Integer detectedDimensions;
    private Double embeddingSimilarity;
    private List<AiPlaygroundRerankItemResponseDTO> rerankResults;
    private String errorCategory;
    private String safeMessage;
    private List<AiPlaygroundHopResponseDTO> hops;
}
