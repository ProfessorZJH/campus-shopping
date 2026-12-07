package cn.bugstack.ai.domain.shoppingai.model.valobj;

import static cn.bugstack.ai.types.common.Checks.optional;
import static cn.bugstack.ai.types.common.Checks.require;
import static cn.bugstack.ai.types.common.Checks.text;

import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.Set;

/** 知识上传文件的领域边界校验：在调用外部解析服务前拦截伪造 PDF、NUL 字节、非法文件名和超限正文。 */
public record KnowledgeUploadPayloadVO(String filename, String contentType, String extension) {
    public static final int MAX_FILE_BYTES = 2_000_000;
    public static final int MAX_CONTENT_CHARS = 100_000;
    public static final int MAX_FILENAME_LENGTH = 120;
    public static final int MAX_MIME_LENGTH = 100;

    private static final Set<String> ALLOWED_EXTENSIONS = Set.of(".txt", ".md", ".pdf");
    private static final Set<String> PDF_MIME_TYPES = Set.of("application/pdf", "application/x-pdf", "application/octet-stream");
    private static final Set<String> TEXT_MIME_TYPES = Set.of("text/plain", "text/markdown", "text/x-markdown", "application/octet-stream");

    public KnowledgeUploadPayloadVO {
        require(filename != null && !filename.isBlank() && filename.length() <= MAX_FILENAME_LENGTH, ResponseCode.UPLOAD_INVALID);
        require(!containsControlChar(filename), ResponseCode.UPLOAD_INVALID);
        require(contentType != null && contentType.length() <= MAX_MIME_LENGTH && !containsControlChar(contentType), ResponseCode.UPLOAD_INVALID);
        require(extension != null && ALLOWED_EXTENSIONS.contains(extension), ResponseCode.UPLOAD_INVALID);
    }

    public static KnowledgeUploadPayloadVO validate(String filename, String contentType, byte[] bytes) {
        if (filename != null) {
            require(!containsControlChar(filename), ResponseCode.UPLOAD_INVALID);
        }
        if (contentType != null) {
            require(!containsControlChar(contentType), ResponseCode.UPLOAD_INVALID);
        }
        String cleanFilename = text(filename, "文件名", MAX_FILENAME_LENGTH);
        String cleanMime = optional(contentType, MAX_MIME_LENGTH);
        require(bytes != null && bytes.length > 0 && bytes.length <= MAX_FILE_BYTES, ResponseCode.UPLOAD_INVALID);
        require(!cleanFilename.contains("..") && cleanFilename.indexOf('/') < 0 && cleanFilename.indexOf('\\') < 0, ResponseCode.UPLOAD_INVALID);

        int dot = cleanFilename.lastIndexOf('.');
        require(dot > 0 && dot < cleanFilename.length() - 1, ResponseCode.UPLOAD_INVALID);
        String extension = cleanFilename.substring(dot).toLowerCase(Locale.ROOT);
        require(ALLOWED_EXTENSIONS.contains(extension), ResponseCode.UPLOAD_INVALID);

        validateMimeType(extension, cleanMime);
        if (".pdf".equals(extension)) {
            require(hasPdfMagicHeader(bytes), ResponseCode.UPLOAD_INVALID);
        } else {
            validateUtf8Text(bytes);
        }
        return new KnowledgeUploadPayloadVO(cleanFilename, cleanMime, extension);
    }

    /** 校验解析后的文本正文不包含 NUL 字节且长度在安全边界内。 */
    public static String requireValidExtractedContent(String content) {
        require(content != null && content.indexOf('\0') < 0, ResponseCode.UPLOAD_INVALID);
        String trimmed = stripBom(content).strip();
        require(!trimmed.isEmpty() && trimmed.length() <= MAX_CONTENT_CHARS, ResponseCode.UPLOAD_INVALID);
        return trimmed;
    }

    private static void validateMimeType(String extension, String cleanMime) {
        if (cleanMime.isEmpty()) return;
        String mediaType = cleanMime.split(";", 2)[0].strip().toLowerCase(Locale.ROOT);
        Set<String> allowed = ".pdf".equals(extension) ? PDF_MIME_TYPES : TEXT_MIME_TYPES;
        require(allowed.contains(mediaType), ResponseCode.UPLOAD_INVALID);
    }

    private static boolean hasPdfMagicHeader(byte[] bytes) {
        return (
            bytes.length >= 8 &&
            bytes[0] == '%' &&
            bytes[1] == 'P' &&
            bytes[2] == 'D' &&
            bytes[3] == 'F' &&
            bytes[4] == '-' &&
            (bytes[5] == '1' || bytes[5] == '2') &&
            bytes[6] == '.' &&
            bytes[7] >= '0' &&
            bytes[7] <= '9'
        );
    }

    private static void validateUtf8Text(byte[] bytes) {
        for (byte b : bytes) {
            if (b == 0) {
                throw new AppException(ResponseCode.UPLOAD_INVALID);
            }
        }
        String decoded;
        try {
            decoded = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString();
        } catch (CharacterCodingException e) {
            throw new AppException(ResponseCode.UPLOAD_INVALID, e);
        }
        String trimmed = stripBom(decoded).strip();
        require(!trimmed.isEmpty() && trimmed.length() <= MAX_CONTENT_CHARS, ResponseCode.UPLOAD_INVALID);
    }

    private static String stripBom(String text) {
        return !text.isEmpty() && text.charAt(0) == '\uFEFF' ? text.substring(1) : text;
    }

    private static boolean containsControlChar(String value) {
        for (int i = 0; i < value.length(); i++) {
            if (Character.isISOControl(value.charAt(i))) return true;
        }
        return false;
    }
}
