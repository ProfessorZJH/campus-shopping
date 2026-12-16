package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.AllArgsConstructor;
import lombok.Builder;
import lombok.Data;
import lombok.NoArgsConstructor;

/** 商品级受控结构化属性传输对象；对外响应始终返回非 null 实例（列表字段默认空数组）。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ProductAttributesDTO {

    private String flavor;
    private String sugarLevel;
    private String caffeine;

    @Builder.Default
    private List<String> dietaryTags = List.of();

    @Builder.Default
    private List<String> scenarios = List.of();

    @Builder.Default
    private List<String> traits = List.of();

    @Builder.Default
    private List<String> tags = List.of();

    private String brand;

    public static ProductAttributesDTO empty() {
        return new ProductAttributesDTO(null, null, null, List.of(), List.of(), List.of(), List.of(), null);
    }
}
