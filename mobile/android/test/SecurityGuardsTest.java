package local.folio.mobile;

/**
 * Pure JVM security unit tests executing directly against SecurityGuards.class.
 */
public final class SecurityGuardsTest {
    private static int passed = 0;

    private static void check(boolean condition, String msg) {
        if (!condition) {
            throw new AssertionError("FAILED: " + msg);
        }
        passed++;
    }

    private static void checkThrows(ThrowingRunnable r, String expectedCode, String label) {
        try {
            r.run();
        } catch (SecurityGuards.BridgeException e) {
            if (expectedCode != null && !expectedCode.equals(e.getCode())) {
                throw new AssertionError("FAILED (" + label + "): expected code " + expectedCode + ", got " + e.getCode());
            }
            passed++;
            return;
        } catch (Exception e) {
            throw new AssertionError("FAILED (" + label + "): unexpected exception " + e);
        }
        throw new AssertionError("FAILED (" + label + "): expected BridgeException");
    }

    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    public static void main(String[] args) throws Exception {
        testAccountId();
        testWebDavPathsAndWrites();
        testS3GuardsAndSigner();
        testSiYuanGuards();
        testAiGuards();
        testAssetAndDownloadGuards();
        testRedactionAndColor();
        System.out.println("SECURITY_GUARDS_JAVA_TESTS_PASSED count=" + passed);
    }

    private static void testAccountId() throws Exception {
        String id1 = SecurityGuards.computeAccountId("User@Example.COM ");
        String id2 = SecurityGuards.computeAccountId("user@example.com");
        check(id1.equals(id2), "accountId must normalize case and whitespace");
        check(id1.length() == 64 && id1.matches("[0-9a-f]{64}"), "accountId must be 64-char lowercase sha256");
        check(SecurityGuards.computeAccountId("").isEmpty(), "empty username yields empty accountId");
    }

    private static void testWebDavPathsAndWrites() throws Exception {
        // Valid reads
        SecurityGuards.ValidatedWebDavPath root = SecurityGuards.validateWebDavPath("/AI阅读卡片");
        check(root.relativeSegments.isEmpty() && !root.trailingSlash, "root path");
        SecurityGuards.ValidatedWebDavPath lib = SecurityGuards.validateWebDavPath("/AI阅读卡片/library-v2.json");
        check(lib.relativeSegments.size() == 1 && !lib.isEpub(), "library-v2.json");
        SecurityGuards.ValidatedWebDavPath ext = SecurityGuards.validateWebDavPath("/AI阅读卡片/folio-ext-v1.json");
        SecurityGuards.validateWebDavMethodAndTarget("GET", ext);
        SecurityGuards.ValidatedWebDavPath epub = SecurityGuards.validateWebDavPath(
            "/AI阅读卡片/book-0123456789abcdef0123456789abcdef-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.epub"
        );
        check(epub.isEpub(), "epub detection");
        SecurityGuards.validateWebDavMethodAndTarget("GET", epub);

        // Valid writes: MKCOL on progress/ and state/, PUT on progress-*.json and state-*.json
        SecurityGuards.validateWebDavMethodAndTarget("MKCOL", SecurityGuards.validateWebDavPath("/AI阅读卡片/progress"));
        SecurityGuards.validateWebDavMethodAndTarget("MKCOL", SecurityGuards.validateWebDavPath("/AI阅读卡片/progress/"));
        SecurityGuards.validateWebDavMethodAndTarget("MKCOL", SecurityGuards.validateWebDavPath("/AI阅读卡片/state"));
        SecurityGuards.validateWebDavMethodAndTarget("MKCOL", SecurityGuards.validateWebDavPath("/AI阅读卡片/state/"));
        SecurityGuards.validateWebDavMethodAndTarget("PUT", SecurityGuards.validateWebDavPath("/AI阅读卡片/progress/progress-phone_01.json"));
        SecurityGuards.validateWebDavMethodAndTarget("PUT", SecurityGuards.validateWebDavPath("/AI阅读卡片/state/state-phone-01.json"));
        SecurityGuards.validateWebDavMethodAndTarget("PROPFIND", SecurityGuards.validateWebDavPath("/AI阅读卡片/state/"));

        // Reject traversal & out-of-scope paths
        checkThrows(() -> SecurityGuards.validateWebDavPath("/other/library-v2.json"), "INVALID_PATH", "outside root");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片/../secret.json"), "INVALID_PATH", "dotdot traversal");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片/progress/../../secret.json"), "INVALID_PATH", "deep dotdot");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片/%2e%2e/secret.json"), "INVALID_PATH", "percent traversal");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片\\library-v2.json"), "INVALID_PATH", "backslash");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片/library-v2.json?x=1"), "INVALID_PATH", "query");
        checkThrows(() -> SecurityGuards.validateWebDavPath("/AI阅读卡片/a/b/c.json"), "INVALID_PATH", "depth > 2");

        // Reject forbidden methods & write targets
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("DELETE", lib), "INVALID_METHOD", "DELETE blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("MOVE", lib), "INVALID_METHOD", "MOVE blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("POST", lib), "INVALID_METHOD", "POST blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("PUT", lib), "WRITE_FORBIDDEN", "PUT library-v2 blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("PUT", ext), "WRITE_FORBIDDEN", "PUT folio-ext blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("PUT", epub), "WRITE_FORBIDDEN", "PUT epub blocked");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("PUT", SecurityGuards.validateWebDavPath("/AI阅读卡片/progress/state-dev1.json")), "WRITE_FORBIDDEN", "wrong file prefix in progress");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("PUT", SecurityGuards.validateWebDavPath("/AI阅读卡片/state/progress-dev1.json")), "WRITE_FORBIDDEN", "wrong file prefix in state");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("MKCOL", SecurityGuards.validateWebDavPath("/AI阅读卡片/other")), "WRITE_FORBIDDEN", "MKCOL other dir");
        checkThrows(() -> SecurityGuards.validateWebDavMethodAndTarget("MKCOL", root), "WRITE_FORBIDDEN", "MKCOL root blocked");
    }

    private static void testS3GuardsAndSigner() throws Exception {
        check("webdav".equals(SecurityGuards.validateSyncProvider("")), "empty provider defaults to webdav");
        check("s3".equals(SecurityGuards.validateSyncProvider("S3")), "s3 provider normalized");
        checkThrows(() -> SecurityGuards.validateSyncProvider("ftp"), "INVALID_CONFIG", "unknown provider rejected");

        check("https://s3.cn-east-1.qiniucs.com".equals(
            SecurityGuards.validateS3Endpoint("https://s3.cn-east-1.qiniucs.com/")
        ), "qiniu https endpoint");
        check("http://127.0.0.1:9000".equals(
            SecurityGuards.validateS3Endpoint("http://127.0.0.1:9000/")
        ), "local minio http endpoint");
        checkThrows(() -> SecurityGuards.validateS3Endpoint("http://s3.cn-east-1.qiniucs.com"), "INVALID_CONFIG", "public http s3 blocked");
        checkThrows(() -> SecurityGuards.validateS3Endpoint("https://cloudcode-pa.googleapis.com"), "INVALID_CONFIG", "internal host blocked");

        check("cn-east-1".equals(SecurityGuards.validateS3Region(" CN-EAST-1 ")), "region normalized");
        checkThrows(() -> SecurityGuards.validateS3Region("cn_east_1"), "INVALID_CONFIG", "invalid region");

        check("my-qiniu-bucket".equals(SecurityGuards.validateS3Bucket(" my-qiniu-bucket ")), "valid bucket");
        checkThrows(() -> SecurityGuards.validateS3Bucket("../evil"), "INVALID_CONFIG", "traversal bucket blocked");

        check("folio-sync".equals(SecurityGuards.validateS3Prefix("")), "default s3 prefix");
        check("books/folio".equals(SecurityGuards.validateS3Prefix("/books/folio/")), "trim prefix slashes");
        checkThrows(() -> SecurityGuards.validateS3Prefix("a/../b"), "INVALID_CONFIG", "prefix traversal blocked");

        check("\"abc123\"".equals(SecurityGuards.normalizeEtag("abc123")), "normalize unquoted etag");
        check("\"abc123\"".equals(SecurityGuards.normalizeEtag(" \"abc123\" ")), "normalize quoted etag");
        check("W/\"weak\"".equals(SecurityGuards.normalizeEtag("W/\"weak\"")), "preserve weak etag");

        // Official AWS S3 SigV4 GET Object test vector (2013-05-24T00:00:00Z = 1369353600000L)
        java.util.Map<String, String> extra = new java.util.HashMap<String, String>();
        extra.put("Range", "bytes=0-9");
        S3Signer.SigV4Result sig = S3Signer.signV4(
            "GET",
            "/test.txt",
            null,
            "examplebucket.s3.amazonaws.com",
            extra,
            new byte[0],
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "us-east-1",
            1369353600000L
        );
        check(S3Signer.EMPTY_PAYLOAD_SHA256.equals(sig.payloadSha256), "empty payload sha256");
        check(
            "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
                .equals(sig.authorization),
            "AWS SigV4 official GET vector exact match: got " + sig.authorization
        );

        // RFC 3986 Chinese & space encoding
        check("AI%E9%98%85%E8%AF%BB%20%E5%8D%A1%E7%89%87%2Ftest".equals(S3Signer.awsUriEncode("AI阅读 卡片/test", true)), "awsUriEncode slash");
        check("AI%E9%98%85%E8%AF%BB%20%E5%8D%A1%E7%89%87/test".equals(S3Signer.awsUriEncode("AI阅读 卡片/test", false)), "awsUriEncode preserve slash");

        // ListObjectsV2 XML parser + Propfind conversion
        String listXml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
            + "<ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">"
            + "<IsTruncated>true</IsTruncated>"
            + "<NextContinuationToken>tok-2</NextContinuationToken>"
            + "<Contents><Key>folio-sync/progress/progress-phone.json</Key><ETag>&quot;etag-p1&quot;</ETag><Size>42</Size></Contents>"
            + "<Contents><Key>folio-sync/progress/nested/skip.json</Key><ETag>&quot;etag-skip&quot;</ETag><Size>10</Size></Contents>"
            + "</ListBucketResult>";
        S3Signer.ListPage page = S3Signer.parseListObjectsV2Xml(listXml, "folio-sync/progress/");
        check(page.isTruncated && "tok-2".equals(page.nextContinuationToken), "pagination metadata");
        check(page.objects.size() == 1, "only direct children parsed");
        check("progress-phone.json".equals(page.objects.get(0).name), "parsed filename");
        check("\"etag-p1\"".equals(page.objects.get(0).etag), "parsed normalized etag");

        String propXml = S3Signer.buildPropfindMultistatusXml("/AI阅读卡片/progress/", page.objects);
        check(propXml.contains("progress-phone.json") && propXml.contains("&quot;etag-p1&quot;"), "propfind xml includes href and getetag");
    }

    private static void testSiYuanGuards() throws Exception {
        check("http://127.0.0.1:6806".equals(SecurityGuards.validateSiYuanServerUrl("")), "default siyuan url");
        check("http://127.0.0.1:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://127.0.0.1:6806/")), "trim trailing slash");
        check("http://localhost:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://localhost:6806")), "localhost http");
        check("http://192.168.1.50:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://192.168.1.50:6806")), "rfc1918 192.168");
        check("http://10.0.0.5:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://10.0.0.5:6806")), "rfc1918 10.x");
        check("http://172.16.4.2:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://172.16.4.2:6806")), "rfc1918 172.16");
        check("http://my-pc.local:6806".equals(SecurityGuards.validateSiYuanServerUrl("http://my-pc.local:6806")), "mDNS .local");
        check("https://siyuan.example.com".equals(SecurityGuards.validateSiYuanServerUrl("https://siyuan.example.com/")), "public https");

        checkThrows(() -> SecurityGuards.validateSiYuanServerUrl("http://siyuan.example.com:6806"), "INVALID_CONFIG", "public http blocked");
        checkThrows(() -> SecurityGuards.validateSiYuanServerUrl("http://8.8.8.8:6806"), "INVALID_CONFIG", "public ipv4 http blocked");
        checkThrows(() -> SecurityGuards.validateSiYuanServerUrl("http://172.32.0.1:6806"), "INVALID_CONFIG", "non-rfc1918 172.32 blocked");
        checkThrows(() -> SecurityGuards.validateSiYuanServerUrl("https://user:pass@siyuan.example.com"), "INVALID_CONFIG", "userinfo blocked");
        checkThrows(() -> SecurityGuards.validateSiYuanServerUrl("file:///etc/passwd"), "INVALID_CONFIG", "file scheme blocked");

        check("/api/notebook/lsNotebooks".equals(SecurityGuards.validateSiYuanEndpoint("/api/notebook/lsNotebooks")), "valid siyuan endpoint");
        checkThrows(() -> SecurityGuards.validateSiYuanEndpoint("/notebook/lsNotebooks"), "INVALID_ENDPOINT", "missing /api/");
        checkThrows(() -> SecurityGuards.validateSiYuanEndpoint("/api/../etc/passwd"), "INVALID_ENDPOINT", "endpoint traversal");
        checkThrows(() -> SecurityGuards.validateSiYuanEndpoint("/api/test?a=1"), "INVALID_ENDPOINT", "endpoint query");

        check("20261128143000-abc1234".equals(SecurityGuards.validateSiYuanBlockId("20261128143000-abc1234")), "valid blockId");
        checkThrows(() -> SecurityGuards.validateSiYuanBlockId("20261128143000-ABC1234"), "INVALID_BLOCK_ID", "uppercase blockId rejected");
        checkThrows(() -> SecurityGuards.validateSiYuanBlockId("2026112814300-abc1234"), "INVALID_BLOCK_ID", "short blockId rejected");
        checkThrows(() -> SecurityGuards.validateSiYuanBlockId("20261128143000-abc1234/../../x"), "INVALID_BLOCK_ID", "blockId traversal rejected");

        check("fig_1-stock.png".equals(SecurityGuards.validateSiYuanAssetFilename("fig_1-stock.png")), "valid siyuan asset filename");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetFilename(""), "INVALID_FILENAME", "empty asset filename");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetFilename("../secret.png"), "INVALID_FILENAME", "traversal asset filename");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetFilename("sub/fig.png"), "INVALID_FILENAME", "slash asset filename");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetFilename("fig\".png"), "INVALID_FILENAME", "quote asset filename");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetFilename(".hidden.png"), "INVALID_FILENAME", "dotfile asset filename");

        check("image/png".equals(SecurityGuards.validateSiYuanAssetMime("image/png")), "png mime");
        check("image/svg+xml".equals(SecurityGuards.validateSiYuanAssetMime("IMAGE/SVG+XML")), "svg mime case-insensitive");
        check("image/webp".equals(SecurityGuards.validateSiYuanAssetMime("image/webp")), "webp mime");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetMime("text/html"), "INVALID_MIME", "html mime rejected");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetMime("application/octet-stream"), "INVALID_MIME", "octet-stream mime rejected");
        checkThrows(() -> SecurityGuards.validateSiYuanAssetMime("image/png; charset=utf-8"), "INVALID_MIME", "mime with params rejected");
    }

    private static void testAiGuards() throws Exception {
        check("https://api.openai.com/v1".equals(SecurityGuards.validateAiBaseUrl("openai", "")), "default openai url");
        check("https://generativelanguage.googleapis.com/v1beta".equals(SecurityGuards.validateAiBaseUrl("gemini", "")), "default gemini url");
        check("http://127.0.0.1:11434/v1".equals(SecurityGuards.validateAiBaseUrl("openai", "http://127.0.0.1:11434/v1/")), "local ollama openai");
        check("gemini-2.5-flash".equals(SecurityGuards.validateAiModelId("gemini-2.5-flash", true)), "valid gemini model");

        checkThrows(() -> SecurityGuards.validateAiProvider("antigravity"), "INVALID_CONFIG", "unknown provider blocked");
        checkThrows(() -> SecurityGuards.validateAiBaseUrl("openai", "http://api.openai.com/v1"), "INVALID_CONFIG", "public http openai blocked");
        checkThrows(() -> SecurityGuards.validateAiBaseUrl("gemini", "http://127.0.0.1:8080"), "INVALID_CONFIG", "http gemini blocked");
        checkThrows(() -> SecurityGuards.validateAiBaseUrl("openai", "https://cloudcode-pa.googleapis.com/v1"), "INVALID_CONFIG", "antigravity internal host blocked");
        checkThrows(() -> SecurityGuards.validateAiBaseUrl("gemini", "https://daily-cloudcode-pa.googleapis.com/v1"), "INVALID_CONFIG", "antigravity daily host blocked");
        checkThrows(() -> SecurityGuards.validateAiModelId("../models?key=secret", true), "INVALID_CONFIG", "malicious modelId blocked");
    }

    private static void testAssetAndDownloadGuards() throws Exception {
        check("index.html".equals(SecurityGuards.validateWebAssetPath("/")), "root asset maps to index.html");
        check("assets/chunks/foliate-123.js".equals(SecurityGuards.validateWebAssetPath("/assets/chunks/foliate-123.js")), "nested asset");
        checkThrows(() -> SecurityGuards.validateWebAssetPath("../AndroidManifest.xml"), "INVALID_ASSET_PATH", "asset dotdot");
        checkThrows(() -> SecurityGuards.validateWebAssetPath("assets\\app.js"), "INVALID_ASSET_PATH", "asset backslash");
        checkThrows(() -> SecurityGuards.validateWebAssetPath("assets/%2e%2e/app.js"), "INVALID_ASSET_PATH", "asset percent");

        check(SecurityGuards.isValidDownloadToken("550e8400-e29b-41d4-a716-446655440000"), "valid uuid token");
        check(!SecurityGuards.isValidDownloadToken("../550e8400-e29b-41d4-a716-446655440000"), "traversal token rejected");
        check(!SecurityGuards.isValidDownloadToken("NOT-A-UUID"), "invalid token rejected");
    }

    private static void testRedactionAndColor() {
        String key = "sk-live-super-secret-999+abc";
        String raw = "Failed: Bearer " + key + " header x-goog-api-key: " + key + " url ?key=" + key + " Token mytoken123";
        String redacted = SecurityGuards.redactSecret(raw, key);
        check(!redacted.contains(key), "raw key must be redacted");
        check(!redacted.contains("mytoken123"), "SiYuan Token header must be redacted");
        check(redacted.contains("[REDACTED]"), "redacted placeholder present");

        check(SecurityGuards.parseColorHex("#F9F8F5", 0) == 0xFFF9F8F5, "parse #RRGGBB");
        check(SecurityGuards.parseColorHex("#1C1B19", 0) == 0xFF1C1B19, "parse dark #RRGGBB");
        check(SecurityGuards.parseColorHex("invalid", 0xFFF9F8F5) == 0xFFF9F8F5, "fallback on invalid color");
    }
}
