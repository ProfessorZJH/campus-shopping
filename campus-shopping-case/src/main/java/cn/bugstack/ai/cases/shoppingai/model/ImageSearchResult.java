package cn.bugstack.ai.cases.shoppingai.model;

import cn.bugstack.ai.cases.catalog.model.ProductReadModel;
import java.util.List;

/** 以图搜商品用例结果：所有商品均由 MySQL 实时水化并核验在售状态。 */
public record ImageSearchResult(
    String mode,
    String recognizedName,
    String recognizedCategory,
    List<String> keywords,
    String summary,
    String warning,
    List<ProductReadModel> products
) {}
