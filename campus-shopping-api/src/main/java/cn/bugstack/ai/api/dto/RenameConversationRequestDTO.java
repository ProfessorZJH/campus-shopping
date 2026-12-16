package cn.bugstack.ai.api.dto;

import lombok.*;

/** 重命名本人导购会话标题请求体。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class RenameConversationRequestDTO {

    private String title;
}
