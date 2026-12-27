package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.List;
import java.util.Map;

/** Agent v5 远程运行时请求与终态结果领域值对象。 */
public final class AiAgentTurnModels {

    private AiAgentTurnModels() {}

    public record HistoryMessage(String role, String content, Map<String, Object> turnSummary) {}

    public record AgentTurnRequest(
        String question,
        List<HistoryMessage> history,
        Map<String, Object> rollingSummary,
        Map<String, Object> userPreferences,
        Map<String, Object> uiCanvasState,
        String javaToolBaseUrl,
        String capabilityToken,
        List<String> nonPublicTitles,
        boolean enableIntelligentUi,
        List<Map<String, Object>> preVerifiedCandidates
    ) {
        public AgentTurnRequest {
            preVerifiedCandidates = preVerifiedCandidates == null ? List.of() : List.copyOf(preVerifiedCandidates);
        }

        public AgentTurnRequest(
            String question,
            List<HistoryMessage> history,
            Map<String, Object> rollingSummary,
            Map<String, Object> userPreferences,
            Map<String, Object> uiCanvasState,
            String javaToolBaseUrl,
            String capabilityToken,
            List<String> nonPublicTitles,
            boolean enableIntelligentUi
        ) {
            this(
                question,
                history,
                rollingSummary,
                userPreferences,
                uiCanvasState,
                javaToolBaseUrl,
                capabilityToken,
                nonPublicTitles,
                enableIntelligentUi,
                List.of()
            );
        }
    }

    public record AgentTurnResponse(
        String answer,
        String mode,
        Map<String, Object> lockedDraft,
        List<Map<String, Object>> artifacts,
        List<Map<String, Object>> citations,
        List<Map<String, Object>> toolTrace,
        String turnSummaryJson,
        String thoughtSummaryJson,
        AiTurnDiagnosticsVO diagnostics,
        long latencyMs
    ) {}
}
