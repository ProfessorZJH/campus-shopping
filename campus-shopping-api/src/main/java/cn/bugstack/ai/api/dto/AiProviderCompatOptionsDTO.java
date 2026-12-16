package cn.bugstack.ai.api.dto;

import lombok.*;

/** AI 供应商协议兼容选项（适配精排适配器、Token 上限参数及流式用量回传）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class AiProviderCompatOptionsDTO {

    private String rerankAdapter;
    private String tokenParam;
    private Boolean supportsJsonMode;
    private Boolean supportsStreamUsage;
}
