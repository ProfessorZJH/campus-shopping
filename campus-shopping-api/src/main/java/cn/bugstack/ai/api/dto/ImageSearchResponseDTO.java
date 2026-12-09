package cn.bugstack.ai.api.dto;

import java.util.List;
import lombok.*;

/** 以图搜商品响应：商品价格、规格与库存均经 Java/MySQL 实时复验。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ImageSearchResponseDTO {

    private String mode;
    private String recognizedName;
    private String recognizedCategory;
    private List<String> keywords;
    private String summary;
    private String warning;
    private List<ProductResponseDTO> products;
}
