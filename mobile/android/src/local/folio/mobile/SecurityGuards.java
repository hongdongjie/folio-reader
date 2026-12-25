package local.folio.mobile;

import java.net.URI;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Pure-Java security validation and redaction helpers shared across all native bridges.
 * Zero Android framework runtime dependencies so this class can be unit-tested directly on JVM.
 */
public final class SecurityGuards {
    public static final String NUTSTORE_WEBDAV_BASE = "https://dav.jianguoyun.com/dav/";
    public static final String REMOTE_ROOT_SEGMENT = "AI阅读卡片";
    public static final String REMOTE_ROOT_PATH = "/" + REMOTE_ROOT_SEGMENT;
    public static final String DEFAULT_S3_PREFIX = "folio-sync";
    public static final String DEFAULT_SIYUAN_SERVER_URL = "http://127.0.0.1:6806";
    public static final String DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
    public static final String DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

    public static final long MAX_EPUB_BYTES = 150L * 1024L * 1024L;
    public static final int MAX_TEXT_RESPONSE_BYTES = 16 * 1024 * 1024;
    public static final int MAX_WEBDAV_PUT_BYTES = 4 * 1024 * 1024;
    public static final int MAX_SIYUAN_RESPONSE_BYTES = 8 * 1024 * 1024;
    public static final int MAX_SIYUAN_ASSET_BYTES = 8 * 1024 * 1024;
    public static final int MAX_BRIDGE_PAYLOAD_CHARS = 12 * 1024 * 1024;

    private static final Set<String> ALLOWED_WEBDAV_METHODS = Collections.unmodifiableSet(
        new HashSet<String>(Arrays.asList("GET", "PUT", "PROPFIND", "MKCOL"))
    );

    private static final Set<String> BLOCKED_INTERNAL_HOSTS = Collections.unmodifiableSet(
        new HashSet<String>(Arrays.asList(
            "cloudcode-pa.googleapis.com",
            "daily-cloudcode-pa.googleapis.com"
        ))
    );

    private static final Pattern SAFE_WEBDAV_SEGMENT = Pattern.compile("^[a-zA-Z0-9._-]{1,240}$");
    private static final Pattern S3_REGION_PATTERN = Pattern.compile("^[a-z0-9-]{1,64}$");
    private static final Pattern S3_BUCKET_PATTERN = Pattern.compile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$");
    private static final Pattern PROGRESS_FILE_PATTERN = Pattern.compile("^progress-[a-zA-Z0-9_-]{1,80}\\.json$");
    private static final Pattern STATE_FILE_PATTERN = Pattern.compile("^state-[a-zA-Z0-9_-]{1,80}\\.json$");
    private static final Pattern SIYUAN_ENDPOINT_PATTERN = Pattern.compile("^/api/[a-zA-Z0-9/_-]{1,200}$");
    private static final Pattern SIYUAN_BLOCK_ID_PATTERN = Pattern.compile("^[0-9]{14}-[a-z0-9]{7}$");
    private static final Pattern SIYUAN_ASSET_FILENAME_PATTERN = Pattern.compile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$");
    private static final Set<String> ALLOWED_SIYUAN_ASSET_MIMES = Collections.unmodifiableSet(
        new HashSet<String>(Arrays.asList(
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
            "image/svg+xml"
        ))
    );
    private static final Pattern AI_MODEL_ID_PATTERN = Pattern.compile("^[a-zA-Z0-9._:/-]{1,128}$");
    private static final Pattern ASSET_SEGMENT_PATTERN = Pattern.compile("^[a-zA-Z0-9._-]{1,180}$");
    private static final Pattern UUID_LOWER_PATTERN = Pattern.compile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$");
    private static final Pattern REQUEST_ID_PATTERN = Pattern.compile("^[a-zA-Z0-9._:-]{1,128}$");
    private static final Pattern COLOR_HEX_PATTERN = Pattern.compile("^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$");
    private static final Pattern IPV4_PATTERN = Pattern.compile("^([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})\\.([0-9]{1,3})$");
    private static final Pattern BEARER_REDACT_PATTERN = Pattern.compile("(?i)(Bearer\\s+)[^\\s\"',;]+");
    private static final Pattern TOKEN_REDACT_PATTERN = Pattern.compile("(?i)(Token\\s+)[^\\s\"',;]+");
    private static final Pattern GOOG_KEY_HEADER_REDACT = Pattern.compile("(?i)(x-goog-api-key\\s*[:=]\\s*)[^\\s\"',;]+");
    private static final Pattern QUERY_KEY_REDACT = Pattern.compile("(?i)([?&](?:key|api_key|token)=)[^&#\\s\"']+");

    private SecurityGuards() {}

    public static final class BridgeException extends Exception {
        private final String code;

        public BridgeException(String code, String message) {
            super(message);
            this.code = code;
        }

        public String getCode() {
            return code;
        }
    }

    public static final class ValidatedWebDavPath {
        public final List<String> relativeSegments;
        public final boolean trailingSlash;
        public final String normalizedPath;

        public ValidatedWebDavPath(List<String> relativeSegments, boolean trailingSlash, String normalizedPath) {
            this.relativeSegments = Collections.unmodifiableList(relativeSegments);
            this.trailingSlash = trailingSlash;
            this.normalizedPath = normalizedPath;
        }

        public boolean isEpub() {
            return relativeSegments.size() == 1 && relativeSegments.get(0).toLowerCase(Locale.ROOT).endsWith(".epub");
        }
    }

    public static boolean isValidRequestId(String requestId) {
        return requestId != null && REQUEST_ID_PATTERN.matcher(requestId).matches();
    }

    public static String sha256Hex(String input) throws BridgeException {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest((input == null ? "" : input).getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Exception e) {
            throw new BridgeException("CRYPTO_ERROR", "SHA-256 计算失败。");
        }
    }

    public static String computeAccountId(String username) throws BridgeException {
        if (username == null) {
            return "";
        }
        String normalized = username.trim().toLowerCase(Locale.ROOT);
        if (normalized.isEmpty()) {
            return "";
        }
        return sha256Hex(normalized);
    }

    public static ValidatedWebDavPath validateWebDavPath(String rawPath) throws BridgeException {
        if (rawPath == null || rawPath.isEmpty() || rawPath.length() > 512) {
            throw new BridgeException("INVALID_PATH", "WebDAV 路径无效。");
        }
        if (containsControlChars(rawPath) || rawPath.indexOf('\\') >= 0 || rawPath.indexOf('%') >= 0
            || rawPath.indexOf('?') >= 0 || rawPath.indexOf('#') >= 0) {
            throw new BridgeException("INVALID_PATH", "WebDAV 路径包含非法字符。");
        }
        if (!rawPath.equals(REMOTE_ROOT_PATH) && !rawPath.startsWith(REMOTE_ROOT_PATH + "/")) {
            throw new BridgeException("INVALID_PATH", "WebDAV 路径必须限定在 /AI阅读卡片/ 目录内。");
        }

        String suffix = rawPath.substring(REMOTE_ROOT_PATH.length());
        boolean trailingSlash = suffix.endsWith("/");
        if (suffix.isEmpty() || suffix.equals("/")) {
            return new ValidatedWebDavPath(Collections.<String>emptyList(), trailingSlash, REMOTE_ROOT_PATH + (trailingSlash ? "/" : ""));
        }

        // Remove leading '/' and optional single trailing '/'.
        String inner = suffix.substring(1);
        if (trailingSlash) {
            inner = inner.substring(0, inner.length() - 1);
        }
        if (inner.isEmpty() || inner.startsWith("/") || inner.endsWith("/") || inner.contains("//")) {
            throw new BridgeException("INVALID_PATH", "WebDAV 路径格式不合法。");
        }

        String[] parts = inner.split("/", -1);
        if (parts.length > 2) {
            throw new BridgeException("INVALID_PATH", "WebDAV 路径层级超出允许范围。");
        }

        List<String> segments = new ArrayList<String>(parts.length);
        StringBuilder normalized = new StringBuilder(REMOTE_ROOT_PATH);
        for (String seg : parts) {
            if (seg.isEmpty() || seg.equals(".") || seg.equals("..") || seg.contains("..")
                || !SAFE_WEBDAV_SEGMENT.matcher(seg).matches()) {
                throw new BridgeException("INVALID_PATH", "WebDAV 路径段不安全。");
            }
            segments.add(seg);
            normalized.append('/').append(seg);
        }
        if (trailingSlash) {
            normalized.append('/');
        }
        return new ValidatedWebDavPath(segments, trailingSlash, normalized.toString());
    }

    public static void validateWebDavMethodAndTarget(String method, ValidatedWebDavPath path) throws BridgeException {
        if (method == null || !ALLOWED_WEBDAV_METHODS.contains(method)) {
            throw new BridgeException("INVALID_METHOD", "不允许的 WebDAV 请求方法。");
        }
        List<String> segs = path.relativeSegments;

        if ("MKCOL".equals(method)) {
            if (segs.size() == 1 && ("progress".equals(segs.get(0)) || "state".equals(segs.get(0)))) {
                return;
            }
            throw new BridgeException("WRITE_FORBIDDEN", "仅允许创建 progress/ 或 state/ 目录。");
        }

        if ("PUT".equals(method)) {
            if (path.trailingSlash || segs.size() != 2) {
                throw new BridgeException("WRITE_FORBIDDEN", "仅允许写入 progress-*.json 或 state-*.json。");
            }
            String dir = segs.get(0);
            String file = segs.get(1);
            if ("progress".equals(dir) && PROGRESS_FILE_PATTERN.matcher(file).matches()) {
                return;
            }
            if ("state".equals(dir) && STATE_FILE_PATTERN.matcher(file).matches()) {
                return;
            }
            throw new BridgeException("WRITE_FORBIDDEN", "仅允许写入 progress/progress-<id>.json 或 state/state-<id>.json。");
        }
    }

    public static boolean isPrivateOrLocalHost(String host) {
        if (host == null || host.isEmpty()) {
            return false;
        }
        String h = host.trim().toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) {
            h = h.substring(1, h.length() - 1);
        }
        if ("localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h) || "0:0:0:0:0:0:0:1".equals(h)) {
            return true;
        }
        if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home.arpa")) {
            return true;
        }
        java.util.regex.Matcher m = IPV4_PATTERN.matcher(h);
        if (!m.matches()) {
            return false;
        }
        int a = Integer.parseInt(m.group(1));
        int b = Integer.parseInt(m.group(2));
        int c = Integer.parseInt(m.group(3));
        int d = Integer.parseInt(m.group(4));
        if (a > 255 || b > 255 || c > 255 || d > 255) {
            return false;
        }
        if (a == 127) {
            return true; // 127.0.0.0/8 loopback
        }
        if (a == 10) {
            return true; // 10.0.0.0/8 RFC1918
        }
        if (a == 172 && b >= 16 && b <= 31) {
            return true; // 172.16.0.0/12 RFC1918
        }
        if (a == 192 && b == 168) {
            return true; // 192.168.0.0/16 RFC1918
        }
        return false;
    }

    public static boolean isLoopbackHost(String host) {
        if (host == null) {
            return false;
        }
        String h = host.trim().toLowerCase(Locale.ROOT);
        if (h.startsWith("[") && h.endsWith("]")) {
            h = h.substring(1, h.length() - 1);
        }
        return "localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h);
    }

    public static String validateSyncProvider(String rawProvider) throws BridgeException {
        String normalized = rawProvider == null ? "" : rawProvider.trim().toLowerCase(Locale.ROOT);
        if (normalized.isEmpty() || "webdav".equals(normalized)) {
            return "webdav";
        }
        if ("s3".equals(normalized)) {
            return "s3";
        }
        throw new BridgeException("INVALID_CONFIG", "仅支持 webdav 或 s3 同步协议。");
    }

    public static String validateS3Endpoint(String rawEndpoint) throws BridgeException {
        String trimmed = rawEndpoint == null ? "" : rawEndpoint.trim();
        if (trimmed.isEmpty()) {
            throw new BridgeException("INVALID_CONFIG", "请填写 S3 服务地址（Endpoint）。");
        }
        return validateServiceBaseUrl(trimmed, true, "S3 服务地址");
    }

    public static String validateS3Region(String rawRegion) throws BridgeException {
        String normalized = rawRegion == null ? "" : rawRegion.trim().toLowerCase(Locale.ROOT);
        if (normalized.isEmpty()) {
            throw new BridgeException("INVALID_CONFIG", "请填写 S3 区域（Region，如 cn-east-1）。");
        }
        if (!S3_REGION_PATTERN.matcher(normalized).matches()) {
            throw new BridgeException("INVALID_CONFIG", "S3 区域格式无效（如 cn-east-1 或 auto）。");
        }
        return normalized;
    }

    public static String validateS3Bucket(String rawBucket) throws BridgeException {
        String trimmed = rawBucket == null ? "" : rawBucket.trim();
        if (trimmed.isEmpty()) {
            throw new BridgeException("INVALID_CONFIG", "请填写 S3 空间名称（Bucket）。");
        }
        if (trimmed.contains("..") || !S3_BUCKET_PATTERN.matcher(trimmed).matches()) {
            throw new BridgeException("INVALID_CONFIG", "S3 空间名称格式无效。");
        }
        return trimmed;
    }

    public static String validateS3Prefix(String rawPrefix) throws BridgeException {
        String trimmed = rawPrefix == null ? "" : rawPrefix.trim();
        while (trimmed.startsWith("/")) {
            trimmed = trimmed.substring(1);
        }
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        if (trimmed.isEmpty()) {
            return DEFAULT_S3_PREFIX;
        }
        if (trimmed.length() > 128 || containsControlChars(trimmed) || trimmed.indexOf('\\') >= 0
            || trimmed.indexOf('?') >= 0 || trimmed.indexOf('#') >= 0 || trimmed.indexOf('%') >= 0) {
            throw new BridgeException("INVALID_CONFIG", "同步目录前缀包含非法字符。");
        }
        String[] segments = trimmed.split("/", -1);
        if (segments.length > 4) {
            throw new BridgeException("INVALID_CONFIG", "同步目录前缀层级不能超过 4 层。");
        }
        StringBuilder normalized = new StringBuilder();
        for (int i = 0; i < segments.length; i++) {
            String seg = segments[i];
            if (seg.isEmpty() || ".".equals(seg) || "..".equals(seg) || seg.contains("..")) {
                throw new BridgeException("INVALID_CONFIG", "同步目录前缀不能包含空分段或相对路径。");
            }
            if (i > 0) {
                normalized.append('/');
            }
            normalized.append(seg);
        }
        return normalized.toString();
    }

    public static String validateS3AccessKeyId(String rawAk) throws BridgeException {
        String trimmed = rawAk == null ? "" : rawAk.trim();
        if (trimmed.isEmpty() || trimmed.length() > 256 || containsControlChars(trimmed)) {
            throw new BridgeException("INVALID_CONFIG", "请填写有效的 AccessKey（AK）。");
        }
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) {
                throw new BridgeException("INVALID_CONFIG", "AccessKey 不能包含空白字符。");
            }
        }
        return trimmed;
    }

    public static String computeS3AccountId(
        String endpoint,
        String region,
        String bucket,
        String prefix,
        String accessKeyId
    ) throws BridgeException {
        if (endpoint == null || endpoint.trim().isEmpty() || bucket == null || bucket.trim().isEmpty()) {
            return "";
        }
        String normEndpoint = endpoint.trim();
        while (normEndpoint.endsWith("/")) {
            normEndpoint = normEndpoint.substring(0, normEndpoint.length() - 1);
        }
        String normPrefix = prefix == null ? "" : prefix.trim();
        while (normPrefix.startsWith("/")) {
            normPrefix = normPrefix.substring(1);
        }
        while (normPrefix.endsWith("/")) {
            normPrefix = normPrefix.substring(0, normPrefix.length() - 1);
        }
        String raw = "s3|"
            + normEndpoint.toLowerCase(Locale.ROOT) + "|"
            + (region == null ? "" : region.trim().toLowerCase(Locale.ROOT)) + "|"
            + bucket.trim() + "|"
            + normPrefix + "|"
            + (accessKeyId == null ? "" : accessKeyId.trim());
        return sha256Hex(raw);
    }

    public static String normalizeEtag(String raw) {
        if (raw == null) {
            return "";
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > 256 || containsControlChars(trimmed)) {
            return "";
        }
        if (trimmed.startsWith("W/\"") && trimmed.endsWith("\"") && trimmed.length() >= 4) {
            return trimmed;
        }
        if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length() >= 2) {
            return trimmed;
        }
        String unquoted = trimmed;
        while (unquoted.startsWith("\"")) {
            unquoted = unquoted.substring(1);
        }
        while (unquoted.endsWith("\"")) {
            unquoted = unquoted.substring(0, unquoted.length() - 1);
        }
        if (unquoted.isEmpty()) {
            return "";
        }
        return "\"" + unquoted + "\"";
    }

    public static String validateSiYuanServerUrl(String rawUrl) throws BridgeException {
        String trimmed = rawUrl == null ? "" : rawUrl.trim();
        if (trimmed.isEmpty()) {
            return DEFAULT_SIYUAN_SERVER_URL;
        }
        return validateServiceBaseUrl(trimmed, true, "思源笔记地址");
    }

    public static String validateSiYuanEndpoint(String endpoint) throws BridgeException {
        if (endpoint == null || endpoint.isEmpty()) {
            throw new BridgeException("INVALID_ENDPOINT", "思源接口路径不能为空。");
        }
        if (containsControlChars(endpoint) || endpoint.contains("..") || endpoint.indexOf('\\') >= 0
            || endpoint.indexOf('?') >= 0 || endpoint.indexOf('#') >= 0 || endpoint.contains("//")) {
            throw new BridgeException("INVALID_ENDPOINT", "思源接口路径包含非法字符。");
        }
        if (!SIYUAN_ENDPOINT_PATTERN.matcher(endpoint).matches()) {
            throw new BridgeException("INVALID_ENDPOINT", "思源接口路径必须以 /api/ 开头且仅包含安全字符。");
        }
        return endpoint;
    }

    public static String validateSiYuanBlockId(String blockId) throws BridgeException {
        if (blockId == null || !SIYUAN_BLOCK_ID_PATTERN.matcher(blockId).matches()) {
            throw new BridgeException("INVALID_BLOCK_ID", "思源块 ID 格式无效。");
        }
        return blockId;
    }

    public static String validateSiYuanAssetFilename(String filename) throws BridgeException {
        String trimmed = filename == null ? "" : filename.trim();
        if (trimmed.isEmpty() || trimmed.contains("..") || trimmed.indexOf('/') >= 0
            || trimmed.indexOf('\\') >= 0 || trimmed.indexOf('"') >= 0
            || containsControlChars(trimmed)
            || !SIYUAN_ASSET_FILENAME_PATTERN.matcher(trimmed).matches()) {
            throw new BridgeException("INVALID_FILENAME", "思源插图文件名无效。");
        }
        return trimmed;
    }

    public static String validateSiYuanAssetMime(String mimeType) throws BridgeException {
        String normalized = mimeType == null ? "" : mimeType.trim().toLowerCase(Locale.ROOT);
        if (!ALLOWED_SIYUAN_ASSET_MIMES.contains(normalized)) {
            throw new BridgeException("INVALID_MIME", "仅支持上传 PNG/JPEG/GIF/WebP/SVG 图片资源。");
        }
        return normalized;
    }

    public static String validateAiProvider(String provider) throws BridgeException {
        if ("openai".equals(provider) || "gemini".equals(provider)) {
            return provider;
        }
        throw new BridgeException("INVALID_CONFIG", "仅支持 openai 或 gemini 接口协议。");
    }

    public static String validateAiBaseUrl(String provider, String rawBaseUrl) throws BridgeException {
        String validProvider = validateAiProvider(provider);
        String trimmed = rawBaseUrl == null ? "" : rawBaseUrl.trim();
        if (trimmed.isEmpty()) {
            return "gemini".equals(validProvider) ? DEFAULT_GEMINI_BASE_URL : DEFAULT_OPENAI_BASE_URL;
        }
        boolean allowPrivateHttp = "openai".equals(validProvider);
        return validateServiceBaseUrl(trimmed, allowPrivateHttp, "AI 接口地址");
    }

    public static String validateAiModelId(String modelId, boolean required) throws BridgeException {
        String trimmed = modelId == null ? "" : modelId.trim();
        if (trimmed.isEmpty()) {
            if (required) {
                throw new BridgeException("INVALID_CONFIG", "请先填写 AI 模型名称。");
            }
            return "";
        }
        if (trimmed.contains("..") || !AI_MODEL_ID_PATTERN.matcher(trimmed).matches()) {
            throw new BridgeException("INVALID_CONFIG", "AI 模型名称格式无效。");
        }
        return trimmed;
    }

    private static String validateServiceBaseUrl(String trimmed, boolean allowPrivateHttp, String label)
            throws BridgeException {
        if (trimmed.length() > 512 || containsControlChars(trimmed) || trimmed.indexOf('\\') >= 0) {
            throw new BridgeException("INVALID_CONFIG", label + "格式无效。");
        }
        URI uri;
        try {
            uri = new URI(trimmed);
        } catch (Exception e) {
            throw new BridgeException("INVALID_CONFIG", label + "不是合法的 URL。");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost();
        if (host == null || host.trim().isEmpty()) {
            throw new BridgeException("INVALID_CONFIG", label + "缺少有效主机名。");
        }
        String lowerHost = host.toLowerCase(Locale.ROOT);
        if (BLOCKED_INTERNAL_HOSTS.contains(lowerHost)) {
            throw new BridgeException("INVALID_CONFIG", "禁止连接受限内部接口地址。");
        }
        if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) {
            throw new BridgeException("INVALID_CONFIG", label + "不能包含用户名或密码。");
        }
        if (uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new BridgeException("INVALID_CONFIG", label + "不能包含查询参数或锚点。");
        }
        String rawPath = uri.getRawPath();
        if (rawPath != null && (rawPath.contains("..") || rawPath.contains("//"))) {
            throw new BridgeException("INVALID_CONFIG", label + "路径不合法。");
        }
        if ("https".equals(scheme)) {
            // Allowed for any valid non-blocked host.
        } else if ("http".equals(scheme)) {
            if (!allowPrivateHttp || !isPrivateOrLocalHost(lowerHost)) {
                throw new BridgeException("INVALID_CONFIG", "公网" + label + "必须使用 HTTPS，仅本机或局域网允许 HTTP。");
            }
        } else {
            throw new BridgeException("INVALID_CONFIG", label + "仅支持 HTTP/HTTPS 协议。");
        }
        int port = uri.getPort();
        if (port == 0 || port > 65535) {
            throw new BridgeException("INVALID_CONFIG", label + "端口号无效。");
        }
        String normalized = trimmed;
        while (normalized.endsWith("/")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        return normalized;
    }

    public static String validateWebAssetPath(String rawPath) throws BridgeException {
        String p = rawPath == null ? "" : rawPath;
        if (p.startsWith("/")) {
            p = p.substring(1);
        }
        if (p.isEmpty()) {
            return "index.html";
        }
        if (p.length() > 512 || containsControlChars(p) || p.indexOf('\\') >= 0
            || p.indexOf('%') >= 0 || p.startsWith("/") || p.endsWith("/") || p.contains("//")) {
            throw new BridgeException("INVALID_ASSET_PATH", "资源路径无效。");
        }
        String[] parts = p.split("/", -1);
        if (parts.length > 12) {
            throw new BridgeException("INVALID_ASSET_PATH", "资源路径层级过深。");
        }
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part) || part.contains("..")
                || !ASSET_SEGMENT_PATTERN.matcher(part).matches()) {
                throw new BridgeException("INVALID_ASSET_PATH", "资源路径不安全。");
            }
        }
        return p;
    }

    public static boolean isValidDownloadToken(String token) {
        return token != null && UUID_LOWER_PATTERN.matcher(token).matches();
    }

    public static int parseColorHex(String bgHex, int fallbackColor) {
        if (bgHex == null) {
            return fallbackColor;
        }
        String trimmed = bgHex.trim();
        if (!COLOR_HEX_PATTERN.matcher(trimmed).matches()) {
            return fallbackColor;
        }
        long val = Long.parseLong(trimmed.substring(1), 16);
        if (trimmed.length() == 7) {
            return (int) (0xFF000000L | val);
        }
        return (int) val;
    }

    public static String redactSecret(String text, String... secrets) {
        if (text == null || text.isEmpty()) {
            return "";
        }
        String result = text;
        if (secrets != null) {
            for (String secret : secrets) {
                if (secret != null && !secret.isEmpty()) {
                    result = result.replace(secret, "[REDACTED]");
                    try {
                        String encoded = URLEncoder.encode(secret, "UTF-8");
                        if (!encoded.isEmpty() && !encoded.equals(secret)) {
                            result = result.replace(encoded, "[REDACTED]");
                        }
                    } catch (Exception ignored) {
                    }
                }
            }
        }
        result = BEARER_REDACT_PATTERN.matcher(result).replaceAll("$1[REDACTED]");
        result = TOKEN_REDACT_PATTERN.matcher(result).replaceAll("$1[REDACTED]");
        result = GOOG_KEY_HEADER_REDACT.matcher(result).replaceAll("$1[REDACTED]");
        result = QUERY_KEY_REDACT.matcher(result).replaceAll("$1[REDACTED]");
        return result;
    }

    private static boolean containsControlChars(String s) {
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch < 0x20 || ch == 0x7F) {
                return true;
            }
        }
        return false;
    }
}
