package local.folio.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import okhttp3.Credentials;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;

/**
 * Unified cloud sync native bridge supporting:
 * 1) Universal S3-compatible object storage (Qiniu Kodo, Cloudflare R2, Aliyun OSS, Tencent COS, MinIO, AWS S3)
 *    with pure-Java AWS SigV4 signing, ETag conditional GET, and strict path/write confinement.
 * 2) Nutstore WebDAV (https://dav.jianguoyun.com/dav/AI阅读卡片/) with 100% backward compatibility.
 *
 * Handles webdavStatus, webdavConnect, webdavDisconnect, webdavRequest, and one-time
 * streaming EPUB delivery via https://app.folio.local/downloads/<uuid>.
 */
public final class WebDavBridge {
    private static final String PREFS_NAME = "folio_webdav_prefs";
    private static final String KEY_PROVIDER = "sync_provider";
    private static final String KEY_USERNAME = "username";
    private static final String KEY_S3_ENDPOINT = "s3_endpoint";
    private static final String KEY_S3_REGION = "s3_region";
    private static final String KEY_S3_BUCKET = "s3_bucket";
    private static final String KEY_S3_PREFIX = "s3_prefix";
    private static final String KEY_S3_ACCESS_KEY_ID = "s3_access_key_id";

    private static final long STALE_DOWNLOAD_MS = 30L * 60L * 1000L;
    private static final int MAX_S3_LIST_PAGES = 50;
    private static final MediaType JSON_MEDIA_TYPE = MediaType.get("application/json; charset=utf-8");

    private final SharedPreferences prefs;
    private final KeystoreVault vault;
    private final String virtualOrigin;
    private final File downloadsDir;
    private final ConcurrentHashMap<String, File> pendingDownloads = new ConcurrentHashMap<String, File>();
    private final OkHttpClient http;

    public WebDavBridge(Context context, KeystoreVault vault, String virtualOrigin) {
        Context app = context.getApplicationContext();
        this.prefs = app.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.vault = vault;
        this.virtualOrigin = virtualOrigin;
        this.downloadsDir = new File(app.getCacheDir(), "downloads");
        if (!this.downloadsDir.exists()) {
            this.downloadsDir.mkdirs();
        }
        this.http = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .callTimeout(180, TimeUnit.SECONDS)
            .build();
        clearAllDownloads();
    }

    private String currentProvider() {
        String raw = prefs.getString(KEY_PROVIDER, "webdav");
        return "s3".equalsIgnoreCase(raw) ? "s3" : "webdav";
    }

    private String prefString(String key, String fallback) {
        String v = prefs.getString(key, fallback);
        return v == null ? fallback : v;
    }

    public JSONObject status() throws Exception {
        String provider = currentProvider();
        String user = prefString(KEY_USERNAME, "");
        String s3Endpoint = prefString(KEY_S3_ENDPOINT, "");
        String s3Region = prefString(KEY_S3_REGION, "");
        String s3Bucket = prefString(KEY_S3_BUCKET, "");
        String s3Prefix = prefString(KEY_S3_PREFIX, SecurityGuards.DEFAULT_S3_PREFIX);
        if (s3Prefix.trim().isEmpty()) {
            s3Prefix = SecurityGuards.DEFAULT_S3_PREFIX;
        }
        String s3Ak = prefString(KEY_S3_ACCESS_KEY_ID, "");
        boolean hasS3Sk = vault.hasSecret(KeystoreVault.SECRET_S3_SECRET_KEY);

        String accountId;
        boolean connected;
        if ("s3".equals(provider)) {
            accountId = SecurityGuards.computeS3AccountId(s3Endpoint, s3Region, s3Bucket, s3Prefix, s3Ak);
            connected = !s3Endpoint.isEmpty() && !s3Region.isEmpty()
                && !s3Bucket.isEmpty() && !s3Ak.isEmpty() && hasS3Sk;
        } else {
            accountId = SecurityGuards.computeAccountId(user);
            connected = !user.isEmpty() && vault.hasSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD);
        }

        return new JSONObject()
            .put("provider", provider)
            .put("username", user)
            .put("accountId", accountId)
            .put("connected", connected)
            .put("s3Endpoint", s3Endpoint)
            .put("s3Region", s3Region)
            .put("s3Bucket", s3Bucket)
            .put("s3Prefix", s3Prefix)
            .put("s3AccessKeyId", s3Ak)
            .put("hasS3SecretKey", hasS3Sk);
    }

    public JSONObject connect(JSONObject params) throws Exception {
        String provider = SecurityGuards.validateSyncProvider(params.optString("provider", "webdav"));
        if ("s3".equals(provider)) {
            return connectS3(params);
        }
        return connectWebDav(params);
    }

    private JSONObject connectWebDav(JSONObject params) throws Exception {
        String user = params.optString("username", "").trim();
        String suppliedPassword = params.isNull("password") ? "" : params.optString("password", "");
        if (user.isEmpty() || user.length() > 254) {
            throw new SecurityGuards.BridgeException("INVALID_CREDENTIALS", "请输入有效的坚果云账号。");
        }

        String effectivePassword = suppliedPassword;
        if (effectivePassword.isEmpty()) {
            String previousUser = prefString(KEY_USERNAME, "");
            if (previousUser.trim().equalsIgnoreCase(user)) {
                effectivePassword = vault.getSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD);
            }
        }
        if (effectivePassword.isEmpty() || effectivePassword.length() > 1024) {
            throw new SecurityGuards.BridgeException("INVALID_CREDENTIALS", "请输入坚果云应用密码。");
        }

        Request probe = new Request.Builder()
            .url(SecurityGuards.NUTSTORE_WEBDAV_BASE)
            .header("Authorization", Credentials.basic(user, effectivePassword, StandardCharsets.UTF_8))
            .header("Depth", "0")
            .method("PROPFIND", null)
            .build();

        try (Response response = http.newCall(probe).execute()) {
            int code = response.code();
            if (code == 401 || code == 403) {
                throw new SecurityGuards.BridgeException("AUTH_FAILED", "坚果云账号或应用密码不正确。");
            }
            if (code != 207 && code != 200) {
                throw new SecurityGuards.BridgeException("HTTP_ERROR", "连接坚果云失败（HTTP " + code + "）。");
            }
        } catch (SecurityGuards.BridgeException e) {
            throw e;
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("NETWORK_ERROR", "无法连接坚果云，请检查网络后重试。");
        }

        vault.saveSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD, effectivePassword);
        if (!prefs.edit()
                .putString(KEY_PROVIDER, "webdav")
                .putString(KEY_USERNAME, user)
                .commit()) {
            throw new IOException("无法保存坚果云账号信息。");
        }
        return status();
    }

    private JSONObject connectS3(JSONObject params) throws Exception {
        String endpoint = SecurityGuards.validateS3Endpoint(params.optString("s3Endpoint", ""));
        String region = SecurityGuards.validateS3Region(params.optString("s3Region", ""));
        String bucket = SecurityGuards.validateS3Bucket(params.optString("s3Bucket", ""));
        String prefix = SecurityGuards.validateS3Prefix(params.optString("s3Prefix", ""));
        String accessKeyId = SecurityGuards.validateS3AccessKeyId(params.optString("s3AccessKeyId", ""));
        String suppliedSk = params.isNull("s3SecretAccessKey") ? "" : params.optString("s3SecretAccessKey", "");

        String effectiveSk = suppliedSk;
        if (effectiveSk.isEmpty()) {
            boolean sameS3Identity =
                endpoint.equalsIgnoreCase(prefString(KEY_S3_ENDPOINT, ""))
                && region.equalsIgnoreCase(prefString(KEY_S3_REGION, ""))
                && bucket.equals(prefString(KEY_S3_BUCKET, ""))
                && accessKeyId.equals(prefString(KEY_S3_ACCESS_KEY_ID, ""));
            if (sameS3Identity) {
                effectiveSk = vault.getSecret(KeystoreVault.SECRET_S3_SECRET_KEY);
            }
        }
        if (effectiveSk.isEmpty() || effectiveSk.length() > 512) {
            throw new SecurityGuards.BridgeException("INVALID_CREDENTIALS", "请填写有效的 SecretKey（SK）。");
        }

        // Probe bucket & credentials with a lightweight 1-key ListObjectsV2
        List<String[]> probeQuery = new ArrayList<String[]>();
        probeQuery.add(new String[] { "list-type", "2" });
        probeQuery.add(new String[] { "max-keys", "1" });
        probeQuery.add(new String[] { "prefix", prefix + "/" });

        Request probe = buildSignedS3Request(
            "GET",
            endpoint,
            region,
            bucket,
            null,
            probeQuery,
            null,
            new byte[0],
            accessKeyId,
            effectiveSk
        );

        try (Response response = http.newCall(probe).execute()) {
            int code = response.code();
            if (code == 401 || code == 403) {
                throw new SecurityGuards.BridgeException(
                    "AUTH_FAILED",
                    "对象存储授权失败，请检查 AccessKey、SecretKey、区域与空间权限。"
                );
            }
            if (code == 404) {
                throw new SecurityGuards.BridgeException(
                    "HTTP_ERROR",
                    "找不到对应的 S3 存储空间，请核对空间名称（Bucket）与所属区域。"
                );
            }
            if (code != 200) {
                throw new SecurityGuards.BridgeException(
                    "HTTP_ERROR",
                    "连接对象存储空间失败（HTTP " + code + "）。"
                );
            }
        } catch (SecurityGuards.BridgeException e) {
            throw e;
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("NETWORK_ERROR", "无法连接对象存储服务，请检查网络和 Endpoint。");
        }

        vault.saveSecret(KeystoreVault.SECRET_S3_SECRET_KEY, effectiveSk);
        if (!prefs.edit()
                .putString(KEY_PROVIDER, "s3")
                .putString(KEY_S3_ENDPOINT, endpoint)
                .putString(KEY_S3_REGION, region)
                .putString(KEY_S3_BUCKET, bucket)
                .putString(KEY_S3_PREFIX, prefix)
                .putString(KEY_S3_ACCESS_KEY_ID, accessKeyId)
                .commit()) {
            throw new IOException("无法保存对象存储配置。");
        }
        return status();
    }

    public JSONObject disconnect() {
        String provider = currentProvider();
        SharedPreferences.Editor editor = prefs.edit();
        if ("s3".equals(provider)) {
            editor.remove(KEY_S3_ACCESS_KEY_ID);
            vault.deleteSecret(KeystoreVault.SECRET_S3_SECRET_KEY);
        } else {
            editor.remove(KEY_USERNAME);
            vault.deleteSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD);
        }
        editor.commit();
        clearAllDownloads();
        JSONObject out = new JSONObject();
        try {
            out.put("ok", true);
        } catch (Exception ignored) {
        }
        return out;
    }

    public JSONObject request(JSONObject params) throws Exception {
        String provider = currentProvider();
        if ("s3".equals(provider)) {
            return requestS3(params);
        }
        return requestWebDav(params);
    }

    private JSONObject requestWebDav(JSONObject params) throws Exception {
        String user = prefString(KEY_USERNAME, "");
        String pass = vault.getSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD);
        if (user.isEmpty() || pass.isEmpty()) {
            throw new SecurityGuards.BridgeException("NOT_CONNECTED", "请先连接坚果云。");
        }

        String currentAccountId = SecurityGuards.computeAccountId(user);
        String expectedAccountId = params.optString("accountId", "").trim();
        if (!expectedAccountId.isEmpty() && !expectedAccountId.equals(currentAccountId)) {
            throw new SecurityGuards.BridgeException("ACCOUNT_MISMATCH", "账号已切换，已取消旧同步请求。");
        }

        String rawPath = params.optString("path", "");
        String method = params.optString("method", "GET").trim().toUpperCase(Locale.ROOT);
        SecurityGuards.ValidatedWebDavPath validatedPath = SecurityGuards.validateWebDavPath(rawPath);
        SecurityGuards.validateWebDavMethodAndTarget(method, validatedPath);

        HttpUrl targetUrl = buildNutstoreUrl(validatedPath, method);
        Request.Builder reqBuilder = new Request.Builder()
            .url(targetUrl)
            .header("Authorization", Credentials.basic(user, pass, StandardCharsets.UTF_8));

        JSONObject customHeaders = params.optJSONObject("headers");
        if ("PROPFIND".equals(method)) {
            String depth = "1";
            if (customHeaders != null && customHeaders.has("Depth")) {
                String requestedDepth = customHeaders.optString("Depth", "1").trim();
                if ("0".equals(requestedDepth) || "1".equals(requestedDepth)) {
                    depth = requestedDepth;
                }
            }
            reqBuilder.header("Depth", depth);
        }
        if (customHeaders != null) {
            Iterator<String> keys = customHeaders.keys();
            while (keys.hasNext()) {
                String headerName = keys.next();
                if ("If-None-Match".equalsIgnoreCase(headerName) || "Accept".equalsIgnoreCase(headerName)) {
                    String headerVal = customHeaders.optString(headerName, "").trim();
                    if (!headerVal.isEmpty() && headerVal.length() <= 512
                        && headerVal.indexOf('\r') < 0 && headerVal.indexOf('\n') < 0) {
                        reqBuilder.header(headerName, headerVal);
                    }
                }
            }
        }

        RequestBody body = null;
        if ("PUT".equals(method)) {
            String bodyStr = params.isNull("body") ? "" : params.optString("body", "");
            byte[] payloadBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
            if (payloadBytes.length > SecurityGuards.MAX_WEBDAV_PUT_BYTES) {
                throw new SecurityGuards.BridgeException("SIZE_LIMIT", "写入文件超出 4MB 上限。");
            }
            body = RequestBody.create(payloadBytes, JSON_MEDIA_TYPE);
        }

        Request request = reqBuilder.method(method, body).build();
        return executeAndPackResponse(request, method, validatedPath, "坚果云同步请求失败，请检查网络连接。");
    }

    private JSONObject requestS3(JSONObject params) throws Exception {
        String endpoint = prefString(KEY_S3_ENDPOINT, "");
        String region = prefString(KEY_S3_REGION, "");
        String bucket = prefString(KEY_S3_BUCKET, "");
        String prefix = prefString(KEY_S3_PREFIX, SecurityGuards.DEFAULT_S3_PREFIX);
        String accessKeyId = prefString(KEY_S3_ACCESS_KEY_ID, "");
        String secretKey = vault.getSecret(KeystoreVault.SECRET_S3_SECRET_KEY);

        if (endpoint.isEmpty() || region.isEmpty() || bucket.isEmpty()
                || accessKeyId.isEmpty() || secretKey.isEmpty()) {
            throw new SecurityGuards.BridgeException("NOT_CONNECTED", "请先配置并连接 S3 对象存储。");
        }
        prefix = SecurityGuards.validateS3Prefix(prefix);

        String currentAccountId = SecurityGuards.computeS3AccountId(endpoint, region, bucket, prefix, accessKeyId);
        String expectedAccountId = params.optString("accountId", "").trim();
        if (!expectedAccountId.isEmpty() && !expectedAccountId.equals(currentAccountId)) {
            throw new SecurityGuards.BridgeException("ACCOUNT_MISMATCH", "同步配置已切换，已取消旧同步请求。");
        }

        String rawPath = params.optString("path", "");
        String method = params.optString("method", "GET").trim().toUpperCase(Locale.ROOT);
        SecurityGuards.ValidatedWebDavPath validatedPath = SecurityGuards.validateWebDavPath(rawPath);
        SecurityGuards.validateWebDavMethodAndTarget(method, validatedPath);

        // S3 uses flat key prefixes; MKCOL is an instant no-op.
        if ("MKCOL".equals(method)) {
            return new JSONObject().put("status", 204).put("body", "");
        }

        if ("PROPFIND".equals(method)) {
            String subDir = validatedPath.relativeSegments.isEmpty()
                ? ""
                : String.join("/", validatedPath.relativeSegments);
            String listPrefix = subDir.isEmpty() ? (prefix + "/") : (prefix + "/" + subDir + "/");
            List<S3Signer.ListedObject> listed = listS3Objects(
                endpoint, region, bucket, listPrefix, accessKeyId, secretKey
            );
            String virtualDir = subDir.isEmpty()
                ? (SecurityGuards.REMOTE_ROOT_PATH + "/")
                : (SecurityGuards.REMOTE_ROOT_PATH + "/" + subDir + "/");
            String xml = S3Signer.buildPropfindMultistatusXml(virtualDir, listed);
            return new JSONObject().put("status", 207).put("body", xml);
        }

        String relKey = String.join("/", validatedPath.relativeSegments);
        if (relKey.isEmpty()) {
            throw new SecurityGuards.BridgeException("INVALID_PATH", "对象路径不能为空。");
        }
        String objectKey = prefix + "/" + relKey;

        Map<String, String> extraHeaders = new HashMap<String, String>();
        JSONObject customHeaders = params.optJSONObject("headers");
        if (customHeaders != null && "GET".equals(method)) {
            String inm = customHeaders.optString("If-None-Match", "").trim();
            if (!inm.isEmpty()) {
                String normalizedInm = SecurityGuards.normalizeEtag(inm);
                if (!normalizedInm.isEmpty()) {
                    extraHeaders.put("If-None-Match", normalizedInm);
                }
            }
        }

        byte[] payloadBytes = new byte[0];
        if ("PUT".equals(method)) {
            String bodyStr = params.isNull("body") ? "" : params.optString("body", "");
            payloadBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
            if (payloadBytes.length > SecurityGuards.MAX_WEBDAV_PUT_BYTES) {
                throw new SecurityGuards.BridgeException("SIZE_LIMIT", "写入文件超出 4MB 上限。");
            }
            extraHeaders.put("Content-Type", "application/json; charset=utf-8");
        }

        Request signed = buildSignedS3Request(
            method,
            endpoint,
            region,
            bucket,
            objectKey,
            null,
            extraHeaders,
            payloadBytes,
            accessKeyId,
            secretKey
        );
        return executeAndPackResponse(signed, method, validatedPath, "对象存储同步请求失败，请检查网络连接。");
    }

    private List<S3Signer.ListedObject> listS3Objects(
        String endpoint,
        String region,
        String bucket,
        String listPrefix,
        String accessKeyId,
        String secretKey
    ) throws Exception {
        List<S3Signer.ListedObject> all = new ArrayList<S3Signer.ListedObject>();
        Set<String> seen = new HashSet<String>();
        String continuationToken = "";

        for (int pageIdx = 0; pageIdx < MAX_S3_LIST_PAGES; pageIdx++) {
            List<String[]> query = new ArrayList<String[]>();
            query.add(new String[] { "delimiter", "/" });
            query.add(new String[] { "list-type", "2" });
            query.add(new String[] { "prefix", listPrefix });
            if (!continuationToken.isEmpty()) {
                query.add(new String[] { "continuation-token", continuationToken });
            }

            Request req = buildSignedS3Request(
                "GET",
                endpoint,
                region,
                bucket,
                null,
                query,
                null,
                new byte[0],
                accessKeyId,
                secretKey
            );

            try (Response response = http.newCall(req).execute()) {
                int code = response.code();
                if (code == 401 || code == 403) {
                    throw new SecurityGuards.BridgeException(
                        "AUTH_FAILED",
                        "对象存储授权失败，请检查 AccessKey、SecretKey 与空间权限。"
                    );
                }
                if (code == 404) {
                    return all;
                }
                if (code != 200) {
                    throw new SecurityGuards.BridgeException(
                        "HTTP_ERROR",
                        "读取对象存储目录失败（HTTP " + code + "）。"
                    );
                }
                ResponseBody rb = response.body();
                String xml = rb == null ? "" : readBoundedText(rb);
                S3Signer.ListPage page = S3Signer.parseListObjectsV2Xml(xml, listPrefix);
                for (S3Signer.ListedObject obj : page.objects) {
                    if (seen.add(obj.name)) {
                        all.add(obj);
                    }
                }
                if (!page.isTruncated || page.nextContinuationToken == null || page.nextContinuationToken.isEmpty()) {
                    break;
                }
                continuationToken = page.nextContinuationToken;
            } catch (SecurityGuards.BridgeException e) {
                throw e;
            } catch (Exception e) {
                throw new SecurityGuards.BridgeException("NETWORK_ERROR", "对象存储列举目录失败，请检查网络连接。");
            }
        }

        return all;
    }

    private Request buildSignedS3Request(
        String method,
        String endpoint,
        String region,
        String bucket,
        String objectKey,
        List<String[]> queryParams,
        Map<String, String> extraHeaders,
        byte[] payloadBytes,
        String accessKeyId,
        String secretKey
    ) throws Exception {
        URI uri = new URI(endpoint);
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost();
        int port = uri.getPort();
        boolean isDefaultPort = (port < 0)
            || ("https".equals(scheme) && port == 443)
            || ("http".equals(scheme) && port == 80);
        String hostHeader = isDefaultPort ? host : (host + ":" + port);

        String basePath = uri.getPath() == null ? "" : uri.getPath();
        while (basePath.endsWith("/")) {
            basePath = basePath.substring(0, basePath.length() - 1);
        }

        StringBuilder canonicalUri = new StringBuilder();
        if (!basePath.isEmpty()) {
            canonicalUri.append(S3Signer.awsUriEncode(basePath, false));
        }
        canonicalUri.append('/').append(S3Signer.awsUriEncode(bucket, true));
        if (objectKey != null && !objectKey.isEmpty()) {
            String[] segs = objectKey.split("/", -1);
            for (String seg : segs) {
                canonicalUri.append('/').append(S3Signer.awsUriEncode(seg, true));
            }
        }

        S3Signer.SigV4Result sig = S3Signer.signV4(
            method,
            canonicalUri.toString(),
            queryParams,
            hostHeader,
            extraHeaders,
            payloadBytes,
            accessKeyId,
            secretKey,
            region,
            System.currentTimeMillis()
        );

        String fullUrl = scheme + "://" + hostHeader + canonicalUri.toString();
        if (!sig.canonicalQuery.isEmpty()) {
            fullUrl = fullUrl + "?" + sig.canonicalQuery;
        }

        Request.Builder rb = new Request.Builder()
            .url(fullUrl)
            .header("Host", hostHeader)
            .header("x-amz-content-sha256", sig.payloadSha256)
            .header("x-amz-date", sig.amzDate)
            .header("Authorization", sig.authorization);

        if (extraHeaders != null) {
            for (Map.Entry<String, String> entry : extraHeaders.entrySet()) {
                rb.header(entry.getKey(), entry.getValue());
            }
        }

        RequestBody body = null;
        if ("PUT".equals(method)) {
            body = RequestBody.create(payloadBytes, JSON_MEDIA_TYPE);
        }
        return rb.method(method, body).build();
    }

    private JSONObject executeAndPackResponse(
        Request request,
        String method,
        SecurityGuards.ValidatedWebDavPath validatedPath,
        String networkErrMsg
    ) throws Exception {
        try (Response response = http.newCall(request).execute()) {
            int statusCode = response.code();
            JSONObject result = new JSONObject().put("status", statusCode);
            String etag = SecurityGuards.normalizeEtag(response.header("ETag"));
            if (!etag.isEmpty()) {
                result.put("etag", etag);
            }
            if (statusCode == 304) {
                result.put("body", "");
                return result;
            }

            ResponseBody responseBody = response.body();
            if ("GET".equals(method) && validatedPath.isEpub() && statusCode == 200) {
                if (responseBody == null) {
                    throw new SecurityGuards.BridgeException("EMPTY_RESPONSE", "EPUB 下载响应为空。");
                }
                cleanupStaleDownloads();
                if (!downloadsDir.exists()) {
                    downloadsDir.mkdirs();
                }
                String token = UUID.randomUUID().toString().toLowerCase(Locale.ROOT);
                File tempFile = new File(downloadsDir, token);
                try (InputStream in = responseBody.byteStream();
                     OutputStream out = new FileOutputStream(tempFile)) {
                    byte[] buffer = new byte[65536];
                    int read;
                    long total = 0;
                    while ((read = in.read(buffer)) != -1) {
                        total += read;
                        if (total > SecurityGuards.MAX_EPUB_BYTES) {
                            throw new SecurityGuards.BridgeException("SIZE_LIMIT", "EPUB 文件超出 150MB 上限。");
                        }
                        out.write(buffer, 0, read);
                    }
                } catch (Exception e) {
                    tempFile.delete();
                    throw e;
                }
                pendingDownloads.put(token, tempFile);
                result.put("downloadUrl", virtualOrigin + "/downloads/" + token);
                return result;
            }

            if (responseBody != null) {
                result.put("body", readBoundedText(responseBody));
            } else {
                result.put("body", "");
            }
            return result;
        } catch (SecurityGuards.BridgeException e) {
            throw e;
        } catch (Exception e) {
            throw new SecurityGuards.BridgeException("NETWORK_ERROR", networkErrMsg);
        }
    }

    private String readBoundedText(ResponseBody responseBody) throws Exception {
        try (InputStream in = responseBody.byteStream();
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16384];
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (out.size() + read > SecurityGuards.MAX_TEXT_RESPONSE_BYTES) {
                    throw new SecurityGuards.BridgeException("SIZE_LIMIT", "同步响应体超出 16MB 上限。");
                }
                out.write(buffer, 0, read);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    /**
     * Atomically claims a one-time EPUB download token. A second request for the same token returns null.
     */
    public File claimDownload(String token) {
        if (!SecurityGuards.isValidDownloadToken(token)) {
            return null;
        }
        File file = pendingDownloads.remove(token);
        if (file == null || !file.isFile()) {
            return null;
        }
        try {
            String canonicalDir = downloadsDir.getCanonicalPath();
            String canonicalFile = file.getCanonicalPath();
            if (!canonicalFile.startsWith(canonicalDir + File.separator)) {
                return null;
            }
            return file;
        } catch (IOException e) {
            return null;
        }
    }

    public void cleanupStaleDownloads() {
        long cutoff = System.currentTimeMillis() - STALE_DOWNLOAD_MS;
        for (Map.Entry<String, File> entry : pendingDownloads.entrySet()) {
            File f = entry.getValue();
            if (f == null || !f.exists() || f.lastModified() < cutoff) {
                pendingDownloads.remove(entry.getKey());
                if (f != null && f.exists()) {
                    f.delete();
                }
            }
        }
        File[] files = downloadsDir.listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile() && f.lastModified() < cutoff && !pendingDownloads.containsKey(f.getName())) {
                    f.delete();
                }
            }
        }
    }

    public void clearAllDownloads() {
        pendingDownloads.clear();
        File[] files = downloadsDir.listFiles();
        if (files != null) {
            for (File f : files) {
                if (f.isFile()) {
                    f.delete();
                }
            }
        }
    }

    private HttpUrl buildNutstoreUrl(SecurityGuards.ValidatedWebDavPath validatedPath, String method)
            throws SecurityGuards.BridgeException {
        HttpUrl base = HttpUrl.parse(SecurityGuards.NUTSTORE_WEBDAV_BASE);
        if (base == null) {
            throw new SecurityGuards.BridgeException("INVALID_CONFIG", "坚果云基地址无效。");
        }
        HttpUrl.Builder builder = base.newBuilder().addPathSegment(SecurityGuards.REMOTE_ROOT_SEGMENT);
        for (String seg : validatedPath.relativeSegments) {
            builder.addPathSegment(seg);
        }
        boolean isCollectionTarget = validatedPath.relativeSegments.isEmpty()
            || (validatedPath.relativeSegments.size() == 1
                && ("progress".equals(validatedPath.relativeSegments.get(0))
                    || "state".equals(validatedPath.relativeSegments.get(0))));
        if (validatedPath.trailingSlash
                || ("MKCOL".equals(method) && isCollectionTarget)
                || ("PROPFIND".equals(method) && isCollectionTarget)) {
            builder.addPathSegment("");
        }
        HttpUrl built = builder.build();
        if (!"https".equals(built.scheme()) || !"dav.jianguoyun.com".equals(built.host())
            || !built.toString().startsWith(SecurityGuards.NUTSTORE_WEBDAV_BASE)) {
            throw new SecurityGuards.BridgeException("INVALID_PATH", "目标地址超出坚果云允许范围。");
        }
        return built;
    }
}
