package cn.bugstack.ai.api.dto;

import lombok.*;

/** 以图搜商品请求体：由服务端校验真实图片魔数并转发多模态视觉引擎，不信任客户端声明类型。 */
@Data
@Builder
@NoArgsConstructor
@AllArgsConstructor
public class ImageSearchRequestDTO {

    private String filename;
    private String contentType;
    private String base64;
    private String hint;
    private String merchantId;
    private Integer limit;
}
