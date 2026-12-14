package cn.bugstack.ai.api.dto;

import java.util.*;
import lombok.*;

/** 导购画布前端当前交互态上下文（纯辅助上下文，不替代服务端交易与库存复验）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class UiStateDTO {

    private List<String> selectedSkuIds;
    private Map<String, Integer> itemQuantities;
    private String activeCanvasTab;
}
