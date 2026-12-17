package cn.bugstack.ai.api.dto;

import java.time.*;
import java.util.*;
import lombok.*;

/** 商品读模型。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ProductResponseDTO {

    private String productId;
    private String merchantId;
    private String merchantName;
    private String merchantStoreName;
    private String merchantLocation;
    private String storeId;
    private String title;
    private String description;
    private String categoryCode;
    private String imageUrl;
    private List<ImageResponseDTO> images;
    private String status;
    private Long version;

    @Builder.Default
    private ProductAttributesDTO attributes = ProductAttributesDTO.empty();

    private List<SkuResponseDTO> skus;
}
