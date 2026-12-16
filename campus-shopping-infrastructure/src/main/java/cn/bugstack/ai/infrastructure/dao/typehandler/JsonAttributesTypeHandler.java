package cn.bugstack.ai.infrastructure.dao.typehandler;

import cn.bugstack.ai.domain.catalog.model.valobj.ProductAttributesVO;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuSpecAttributesVO;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.sql.CallableStatement;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Types;
import java.util.Map;
import org.apache.ibatis.type.BaseTypeHandler;
import org.apache.ibatis.type.JdbcType;
import org.apache.ibatis.type.MappedTypes;

/**
 * 商品与 SKU 结构化属性受控 JSON TypeHandler（ADR-025 Wave 3）。
 * 统一负责 ProductAttributesVO 与 SkuSpecAttributesVO 的规范化 JSON 读写；空结构落库为 SQL NULL 或空对象，反序列化始终返回不可变值对象。
 */
@MappedTypes({ ProductAttributesVO.class, SkuSpecAttributesVO.class })
public class JsonAttributesTypeHandler extends BaseTypeHandler<Object> {

    private static final ObjectMapper OBJECT_MAPPER = new ObjectMapper();
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    private final Class<?> targetType;

    public JsonAttributesTypeHandler() {
        this(ProductAttributesVO.class);
    }

    public JsonAttributesTypeHandler(Class<?> targetType) {
        this.targetType = targetType == null ? ProductAttributesVO.class : targetType;
    }

    @Override
    public void setNonNullParameter(PreparedStatement ps, int i, Object parameter, JdbcType jdbcType) throws SQLException {
        final Map<String, Object> canonical;
        if (parameter instanceof ProductAttributesVO prod) {
            canonical = prod.toCanonicalMap();
        } else if (parameter instanceof SkuSpecAttributesVO sku) {
            canonical = sku.toMap();
        } else if (parameter instanceof Map<?, ?> rawMap) {
            @SuppressWarnings("unchecked")
            Map<String, Object> casted = (Map<String, Object>) rawMap;
            canonical = casted;
        } else {
            throw new SQLException("Unsupported structured attributes type: " + parameter.getClass().getName());
        }
        if (canonical == null || canonical.isEmpty()) {
            ps.setNull(i, Types.VARCHAR);
            return;
        }
        try {
            ps.setString(i, OBJECT_MAPPER.writeValueAsString(canonical));
        } catch (Exception error) {
            throw new SQLException("Failed to serialize structured attributes JSON", error);
        }
    }

    @Override
    public Object getNullableResult(ResultSet rs, String columnName) throws SQLException {
        return parseJson(rs.getString(columnName));
    }

    @Override
    public Object getNullableResult(ResultSet rs, int columnIndex) throws SQLException {
        return parseJson(rs.getString(columnIndex));
    }

    @Override
    public Object getNullableResult(CallableStatement cs, int columnIndex) throws SQLException {
        return parseJson(cs.getString(columnIndex));
    }

    private Object parseJson(String raw) {
        boolean skuMode = SkuSpecAttributesVO.class.isAssignableFrom(targetType);
        if (raw == null || raw.isBlank()) {
            return skuMode ? SkuSpecAttributesVO.empty() : ProductAttributesVO.empty();
        }
        try {
            Map<String, Object> parsed = OBJECT_MAPPER.readValue(raw, MAP_TYPE);
            return skuMode ? SkuSpecAttributesVO.fromDatabaseMap(parsed) : ProductAttributesVO.fromDatabaseMap(parsed);
        } catch (Exception ignored) {
            return skuMode ? SkuSpecAttributesVO.empty() : ProductAttributesVO.empty();
        }
    }
}
