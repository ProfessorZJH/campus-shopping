package cn.bugstack.ai.domain.shoppingai.model.valobj;

import java.util.LinkedHashMap;
import java.util.Map;

/** 轻量无外部依赖的 Outbox 扁平字符串 JSON 载荷编解码器，保持 domain/case 模块零 Jackson 依赖。 */
public final class AsyncOutboxPayload {

    private AsyncOutboxPayload() {}

    public static String encode(Map<String, String> fields) {
        if (fields == null || fields.isEmpty()) {
            return "{}";
        }
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, String> entry : fields.entrySet()) {
            if (entry.getKey() == null) continue;
            if (!first) sb.append(',');
            first = false;
            appendJsonString(sb, entry.getKey());
            sb.append(':');
            appendJsonString(sb, entry.getValue() == null ? "" : entry.getValue());
        }
        sb.append('}');
        return sb.toString();
    }

    public static Map<String, String> decode(String json) {
        Map<String, String> result = new LinkedHashMap<>();
        if (json == null || json.isBlank()) {
            return result;
        }
        int len = json.length();
        int idx = skipWhitespace(json, 0, len);
        if (idx >= len || json.charAt(idx) != '{') {
            return result;
        }
        idx = skipWhitespace(json, idx + 1, len);
        while (idx < len && json.charAt(idx) != '}') {
            if (json.charAt(idx) != '"') {
                break;
            }
            ParsedString key = parseJsonString(json, idx, len);
            if (key == null) break;
            idx = skipWhitespace(json, key.nextIndex, len);
            if (idx >= len || json.charAt(idx) != ':') break;
            idx = skipWhitespace(json, idx + 1, len);
            if (idx >= len || json.charAt(idx) != '"') break;
            ParsedString val = parseJsonString(json, idx, len);
            if (val == null) break;
            result.put(key.value, val.value);
            idx = skipWhitespace(json, val.nextIndex, len);
            if (idx < len && json.charAt(idx) == ',') {
                idx = skipWhitespace(json, idx + 1, len);
            }
        }
        return result;
    }

    private static void appendJsonString(StringBuilder sb, String raw) {
        sb.append('"');
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        sb.append('"');
    }

    private static int skipWhitespace(String s, int idx, int len) {
        while (idx < len && Character.isWhitespace(s.charAt(idx))) {
            idx++;
        }
        return idx;
    }

    private static ParsedString parseJsonString(String s, int startQuote, int len) {
        StringBuilder sb = new StringBuilder();
        int i = startQuote + 1;
        while (i < len) {
            char c = s.charAt(i++);
            if (c == '"') {
                return new ParsedString(sb.toString(), i);
            }
            if (c == '\\' && i < len) {
                char esc = s.charAt(i++);
                switch (esc) {
                    case '"', '\\', '/' -> sb.append(esc);
                    case 'b' -> sb.append('\b');
                    case 'f' -> sb.append('\f');
                    case 'n' -> sb.append('\n');
                    case 'r' -> sb.append('\r');
                    case 't' -> sb.append('\t');
                    case 'u' -> {
                        if (i + 4 <= len) {
                            try {
                                sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                                i += 4;
                            } catch (NumberFormatException ignored) {
                                return null;
                            }
                        } else {
                            return null;
                        }
                    }
                    default -> sb.append(esc);
                }
            } else {
                sb.append(c);
            }
        }
        return null;
    }

    private record ParsedString(String value, int nextIndex) {}
}
