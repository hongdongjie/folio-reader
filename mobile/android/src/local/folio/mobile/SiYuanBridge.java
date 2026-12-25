package local.folio.mobile;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.SocketException;
import java.net.UnknownHostException;
import java.net.UnknownServiceException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONObject;

/**
 * SiYuan Notes native bridge supporting local Android SiYuan kernel (http://127.0.0.1:6806),
 * LAN mDNS / HTTPS endpoints, Keystore-encrypted API token, 8s timeout, UNREACHABLE classification,
 * launching org.b3log.siyuan, and deep-linking siyuan://blocks/<blockId>.
 */
public final class SiYuanBridge {
    public static final String SIYUAN_PACKAGE = "org.b3log.siyuan";

    private static final String PREFS_NAME = "folio_siyuan_prefs";
    private static final String KEY_SERVER_URL = "server_url";
    private static final MediaType JSON_MEDIA_TYPE = MediaType.get("application/json; charset=utf-8");

    private final Context appContext;
    private final SharedPreferences prefs;
    private final KeystoreVault vault;
    private final OkHttpClient http;
    private final OkHttpClient uploadHttp;

    public SiYuanBridge(Context context, KeystoreVault vault) {
        this.appContext = context.getApplicationContext();
        this.prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.vault = vault;
        this.http = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .writeTimeout(8, TimeUnit.SECONDS)
            .callTimeout(8, TimeUnit.SECONDS)
            .build();
        this.uploadHttp = this.http.newBuilder()
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(25, TimeUnit.SECONDS)
            .callTimeout(25, TimeUnit.SECONDS)
            .build();
    }

    public JSONObject getConfig() throws Exception {
        String serverUrl = prefs.getString(KEY_SERVER_URL, SecurityGuards.DEFAULT_SIYUAN_SERVER_URL);
        if (serverUrl == null || serverUrl.trim().isEmpty()) {
            serverUrl = SecurityGuards.DEFAULT_SIYUAN_SERVER_URL;
        }
        boolean hasToken = vault.hasSecret(KeystoreVault.SECRET_SIYUAN_TOKEN);
        return new JSONObject()
            .put("serverUrl", serverUrl)
            .put("hasToken", hasToken);
    }

    public JSONObject configure(JSONObject params) throws Exception {
        String normalizedUrl = SecurityGuards.validateSiYuanServerUrl(params.optString("serverUrl", ""));
        if (params.optBoolean("clearToken", false)) {
            vault.deleteSecret(KeystoreVault.SECRET_SIYUAN_TOKEN);
        } else if (params.has("token") && !params.isNull("token")) {
            String suppliedToken = params.optString("token", "").trim();
            if (!suppliedToken.isEmpty()) {
                if (suppliedToken.length() > 1024) {
                    throw new SecurityGuards.BridgeException("INVALID_CONFIG", "思源 API Token 长度超出限制。");
                }
                vault.saveSecret(KeystoreVault.SECRET_SIYUAN_TOKEN, suppliedToken);
            }
        }
        if (!prefs.edit().putString(KEY_SERVER_URL, normalizedUrl).commit()) {
            throw new IOException("无法保存思源配置。");
        }

        boolean hasToken = vault.hasSecret(KeystoreVault.SECRET_SIYUAN_TOKEN);
        JSONObject probeReq = new JSONObject()
            .put("endpoint", "/api/notebook/lsNotebooks")
            .put("bodyJson", "{}");
        JSONObject probeRes = request(probeReq);

        JSONObject result = new JSONObject()
            .put("serverUrl", normalizedUrl)
            .put("hasToken", hasToken);

        if (probeRes.optBoolean("ok", false)) {
            String body = probeRes.optString("body", "");
            try {
                JSONObject parsed = new JSONObject(body);
                int apiCode = parsed.optInt("code", -1);
                if (apiCode == 0) {
                    result.put("connected", true);
                    return result;
                }
                String msg = parsed.optString("msg", "思源接口返回错误（code=" + apiCode + "）");
                result.put("connected", false);
                result.put("error", SecurityGuards.redactSecret(msg, vault.getSecret(KeystoreVault.SECRET_SIYUAN_TOKEN)));
                return result;
            } catch (Exception e) {
                result.put("connected", false);
                result.put("error", "思源返回了无法解析的响应格式。");
                return result;
            }
        }

        String code = probeRes.optString("code", "");
        int status = probeRes.optInt("status", 0);
        String error;
        if ("UNREACHABLE".equals(code)) {
            error = "未能连接思源笔记，请确认思源已在运行或已唤醒。";
        } else if ("TIMEOUT".equals(code)) {
            error = "连接思源笔记超时（8 秒），请先唤醒思源后再试。";
        } else if (status == 401 || status == 403) {
            error = "思源 API Token 无效或未授权。";
        } else if ("INVALID_CONFIG".equals(code)) {
            String detail = probeRes.optString("body", "");
            error = detail.isEmpty() ? "思源服务地址配置不受系统网络安全策略允许。" : detail;
        } else {
            error = "思源笔记连接失败" + (status > 0 ? "（HTTP " + status + "）" : "。");
        }
        result.put("connected", false);
        result.put("error", error);
        return result;
    }

    public JSONObject request(JSONObject params) throws Exception {
        String endpoint = SecurityGuards.validateSiYuanEndpoint(params.optString("endpoint", ""));
        String bodyJson = params.isNull("bodyJson") ? "{}" : params.optString("bodyJson", "{}");
        if (bodyJson.trim().isEmpty()) {
            bodyJson = "{}";
        }

        String rawServerUrl = prefs.getString(KEY_SERVER_URL, SecurityGuards.DEFAULT_SIYUAN_SERVER_URL);
        String serverUrl;
        try {
            serverUrl = SecurityGuards.validateSiYuanServerUrl(rawServerUrl);
        } catch (SecurityGuards.BridgeException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "INVALID_CONFIG")
                .put("body", e.getMessage());
        }

        String token = vault.getSecret(KeystoreVault.SECRET_SIYUAN_TOKEN);
        Request.Builder reqBuilder = new Request.Builder()
            .url(serverUrl + endpoint)
            .post(RequestBody.create(bodyJson.getBytes(StandardCharsets.UTF_8), JSON_MEDIA_TYPE))
            .header("Accept", "application/json");
        if (!token.isEmpty()) {
            reqBuilder.header("Authorization", "Token " + token);
        }

        try (Response response = http.newCall(reqBuilder.build()).execute()) {
            int status = response.code();
            String respText = readBoundedUtf8(response.body(), SecurityGuards.MAX_SIYUAN_RESPONSE_BYTES);
            JSONObject out = new JSONObject()
                .put("ok", status >= 200 && status < 300)
                .put("status", status)
                .put("body", respText);
            if (status < 200 || status >= 300) {
                out.put("code", "HTTP_ERROR");
            }
            return out;
        } catch (UnknownServiceException e) {
            // Android network_security_config.xml blocks raw cleartext IPv4 ranges because XML
            // domain-config cannot declare CIDR wildcards. Surface an actionable explanation.
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "INVALID_CONFIG")
                .put("body", "Android 系统网络安全策略禁止直接访问纯 IP 明文 HTTP；局域网电脑思源请改用 http://<主机名>.local:6806 或 HTTPS。");
        } catch (UnknownHostException | SocketException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "UNREACHABLE");
        } catch (InterruptedIOException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "TIMEOUT");
        } catch (Exception e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "UNREACHABLE")
                .put("body", SecurityGuards.redactSecret(e.getMessage(), token));
        }
    }

    public JSONObject uploadAsset(JSONObject params) throws Exception {
        String filename = SecurityGuards.validateSiYuanAssetFilename(params.optString("filename", ""));
        String mimeType = SecurityGuards.validateSiYuanAssetMime(params.optString("mimeType", ""));
        String base64Data = params.isNull("base64Data") ? "" : params.optString("base64Data", "").trim();
        if (base64Data.isEmpty()) {
            throw new SecurityGuards.BridgeException("INVALID_PAYLOAD", "插图数据不能为空。");
        }
        int maxBase64Chars = ((SecurityGuards.MAX_SIYUAN_ASSET_BYTES + 2) / 3) * 4 + 64;
        if (base64Data.length() > maxBase64Chars) {
            throw new SecurityGuards.BridgeException("PAYLOAD_TOO_LARGE", "插图文件超过 8MB 限制。");
        }

        byte[] bytes;
        try {
            bytes = Base64.decode(base64Data, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            throw new SecurityGuards.BridgeException("INVALID_PAYLOAD", "插图 Base64 数据格式无效。");
        }
        if (bytes == null || bytes.length == 0) {
            throw new SecurityGuards.BridgeException("INVALID_PAYLOAD", "插图解码数据为空。");
        }
        if (bytes.length > SecurityGuards.MAX_SIYUAN_ASSET_BYTES) {
            throw new SecurityGuards.BridgeException("PAYLOAD_TOO_LARGE", "插图文件超过 8MB 限制。");
        }

        String rawServerUrl = prefs.getString(KEY_SERVER_URL, SecurityGuards.DEFAULT_SIYUAN_SERVER_URL);
        String serverUrl;
        try {
            serverUrl = SecurityGuards.validateSiYuanServerUrl(rawServerUrl);
        } catch (SecurityGuards.BridgeException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "INVALID_CONFIG")
                .put("body", e.getMessage());
        }

        String token = vault.getSecret(KeystoreVault.SECRET_SIYUAN_TOKEN);
        MultipartBody multipartBody = new MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("assetsDirPath", "/assets/")
            .addFormDataPart("file[]", filename, RequestBody.create(bytes, MediaType.parse(mimeType)))
            .build();

        Request.Builder reqBuilder = new Request.Builder()
            .url(serverUrl + "/api/asset/upload")
            .post(multipartBody)
            .header("Accept", "application/json");
        if (!token.isEmpty()) {
            reqBuilder.header("Authorization", "Token " + token);
        }

        try (Response response = uploadHttp.newCall(reqBuilder.build()).execute()) {
            int status = response.code();
            String respText = readBoundedUtf8(response.body(), SecurityGuards.MAX_SIYUAN_RESPONSE_BYTES);
            JSONObject out = new JSONObject()
                .put("ok", status >= 200 && status < 300)
                .put("status", status)
                .put("body", respText);
            if (status < 200 || status >= 300) {
                out.put("code", "HTTP_ERROR");
            }
            return out;
        } catch (UnknownServiceException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "INVALID_CONFIG")
                .put("body", "Android 系统网络安全策略禁止直接访问纯 IP 明文 HTTP；局域网电脑思源请改用 http://<主机名>.local:6806 或 HTTPS。");
        } catch (UnknownHostException | SocketException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "UNREACHABLE");
        } catch (InterruptedIOException e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "TIMEOUT");
        } catch (Exception e) {
            return new JSONObject()
                .put("ok", false)
                .put("status", 0)
                .put("code", "UNREACHABLE")
                .put("body", SecurityGuards.redactSecret(e.getMessage(), token));
        }
    }

    public JSONObject openApp() throws Exception {
        Intent launchIntent = appContext.getPackageManager().getLaunchIntentForPackage(SIYUAN_PACKAGE);
        if (launchIntent == null) {
            return new JSONObject().put("launched", false);
        }
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            appContext.startActivity(launchIntent);
            return new JSONObject().put("launched", true);
        } catch (ActivityNotFoundException | SecurityException e) {
            return new JSONObject().put("launched", false);
        }
    }

    public JSONObject openBlock(JSONObject params) throws Exception {
        String blockId = SecurityGuards.validateSiYuanBlockId(params.optString("blockId", "").trim());
        Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse("siyuan://blocks/" + blockId));
        viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            appContext.startActivity(viewIntent);
            return new JSONObject().put("launched", true);
        } catch (ActivityNotFoundException | SecurityException e) {
            return new JSONObject().put("launched", false);
        }
    }

    private static String readBoundedUtf8(ResponseBody body, int maxBytes) throws IOException {
        if (body == null) {
            return "";
        }
        try (InputStream in = body.byteStream();
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384];
            int read;
            while ((read = in.read(buf)) != -1) {
                if (out.size() + read > maxBytes) {
                    throw new IOException("思源响应数据超出限制。");
                }
                out.write(buf, 0, read);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
