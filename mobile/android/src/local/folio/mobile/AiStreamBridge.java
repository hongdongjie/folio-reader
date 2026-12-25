package local.folio.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.Call;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Native OkHttp SSE streaming AI client supporting standard OpenAI-compatible APIs
 * and Google Gemini native REST SSE API (API key strictly via x-goog-api-key header,
 * never appended to URL query parameters).
 */
public final class AiStreamBridge {
    public interface EventSink {
        void emit(String eventName, JSONObject payload);
    }

    private static final class ActiveStream {
        final Call call;
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        final AtomicBoolean terminated = new AtomicBoolean(false);

        ActiveStream(Call call) {
            this.call = call;
        }
    }

    private static final String PREFS_NAME = "folio_ai_prefs";
    private static final String KEY_PROVIDER = "provider";
    private static final String KEY_BASE_URL = "base_url";
    private static final String KEY_MODEL_ID = "model_id";
    private static final int MAX_ERROR_BODY_BYTES = 128 * 1024;
    private static final MediaType JSON_MEDIA_TYPE = MediaType.get("application/json; charset=utf-8");

    private final SharedPreferences prefs;
    private final KeystoreVault vault;
    private final EventSink eventSink;
    private final OkHttpClient streamHttp;
    private final OkHttpClient testHttp;
    private final ExecutorService streamExecutor = Executors.newCachedThreadPool();
    private final ConcurrentHashMap<String, ActiveStream> activeStreams = new ConcurrentHashMap<String, ActiveStream>();

    public AiStreamBridge(Context context, KeystoreVault vault, EventSink eventSink) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.vault = vault;
        this.eventSink = eventSink;
        this.streamHttp = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(90, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .callTimeout(0, TimeUnit.MILLISECONDS)
            .build();
        this.testHttp = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(12, TimeUnit.SECONDS)
            .callTimeout(20, TimeUnit.SECONDS)
            .build();
    }

    public JSONObject getConfig() throws Exception {
        String provider = prefs.getString(KEY_PROVIDER, "openai");
        if (!"openai".equals(provider) && !"gemini".equals(provider)) {
            provider = "openai";
        }
        String defaultUrl = "gemini".equals(provider)
            ? SecurityGuards.DEFAULT_GEMINI_BASE_URL
            : SecurityGuards.DEFAULT_OPENAI_BASE_URL;
        String baseUrl = prefs.getString(KEY_BASE_URL, defaultUrl);
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            baseUrl = defaultUrl;
        }
        String modelId = prefs.getString(KEY_MODEL_ID, "");
        if (modelId == null) {
            modelId = "";
        }
        return new JSONObject()
            .put("provider", provider)
            .put("baseUrl", baseUrl)
            .put("modelId", modelId)
            .put("hasApiKey", vault.hasSecret(KeystoreVault.SECRET_AI_API_KEY));
    }

    public JSONObject configure(JSONObject params) throws Exception {
        String provider = SecurityGuards.validateAiProvider(params.optString("provider", "openai").trim());
        String baseUrl = SecurityGuards.validateAiBaseUrl(provider, params.optString("baseUrl", ""));
        String modelId = SecurityGuards.validateAiModelId(params.optString("modelId", ""), false);

        if (params.optBoolean("clearApiKey", false)) {
            vault.deleteSecret(KeystoreVault.SECRET_AI_API_KEY);
        } else if (params.has("apiKey") && !params.isNull("apiKey")) {
            String suppliedKey = params.optString("apiKey", "").trim();
            if (!suppliedKey.isEmpty()) {
                if (suppliedKey.length() > 2048) {
                    throw new SecurityGuards.BridgeException("INVALID_CONFIG", "API Key 长度超出限制。");
                }
                vault.saveSecret(KeystoreVault.SECRET_AI_API_KEY, suppliedKey);
            }
        }

        if (!prefs.edit()
                .putString(KEY_PROVIDER, provider)
                .putString(KEY_BASE_URL, baseUrl)
                .putString(KEY_MODEL_ID, modelId)
                .commit()) {
            throw new IOException("无法保存 AI 配置。");
        }
        return getConfig();
    }

    public JSONObject testConnection() throws Exception {
        JSONObject cfg = getConfig();
        String provider = cfg.getString("provider");
        String baseUrl = SecurityGuards.validateAiBaseUrl(provider, cfg.getString("baseUrl"));
        String modelId = SecurityGuards.validateAiModelId(cfg.getString("modelId"), false);
        String apiKey = vault.getSecret(KeystoreVault.SECRET_AI_API_KEY);

        if (apiKey.isEmpty()) {
            return new JSONObject().put("ok", false).put("detail", "尚未配置 API Key。");
        }
        if (modelId.isEmpty()) {
            return new JSONObject().put("ok", false).put("detail", "尚未填写模型名称。");
        }

        try {
            if ("gemini".equals(provider)) {
                return testGeminiConnection(baseUrl, modelId, apiKey);
            }
            return testOpenAiConnection(baseUrl, modelId, apiKey);
        } catch (Exception e) {
            return new JSONObject()
                .put("ok", false)
                .put("detail", SecurityGuards.redactSecret(e.getMessage() == null ? "连接失败。" : e.getMessage(), apiKey));
        }
    }

    private JSONObject testGeminiConnection(String baseUrl, String modelId, String apiKey) throws Exception {
        String url = baseUrl + "/models/" + encodePathSegment(modelId);
        Request req = new Request.Builder()
            .url(url)
            .get()
            .header("x-goog-api-key", apiKey)
            .header("Accept", "application/json")
            .build();
        try (Response resp = testHttp.newCall(req).execute()) {
            if (resp.isSuccessful()) {
                return new JSONObject().put("ok", true).put("detail", "Gemini 连接成功（" + modelId + "）。");
            }
            String err = extractRedactedHttpError(resp, apiKey);
            return new JSONObject().put("ok", false).put("detail", err);
        }
    }

    private JSONObject testOpenAiConnection(String baseUrl, String modelId, String apiKey) throws Exception {
        Request modelsReq = new Request.Builder()
            .url(baseUrl + "/models")
            .get()
            .header("Authorization", "Bearer " + apiKey)
            .header("Accept", "application/json")
            .build();
        try (Response resp = testHttp.newCall(modelsReq).execute()) {
            if (resp.isSuccessful()) {
                return new JSONObject().put("ok", true).put("detail", "OpenAI 兼容接口连接成功（" + modelId + "）。");
            }
            if (resp.code() != 404 && resp.code() != 405) {
                return new JSONObject().put("ok", false).put("detail", extractRedactedHttpError(resp, apiKey));
            }
        }

        // Fallback for gateways that do not expose GET /models: minimal 1-token chat completion probe.
        JSONObject payload = new JSONObject()
            .put("model", modelId)
            .put("stream", false)
            .put("max_tokens", 1)
            .put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", "hi")));
        Request chatReq = new Request.Builder()
            .url(baseUrl + "/chat/completions")
            .post(RequestBody.create(payload.toString().getBytes(StandardCharsets.UTF_8), JSON_MEDIA_TYPE))
            .header("Authorization", "Bearer " + apiKey)
            .header("Accept", "application/json")
            .build();
        try (Response resp = testHttp.newCall(chatReq).execute()) {
            if (resp.isSuccessful()) {
                return new JSONObject().put("ok", true).put("detail", "OpenAI 兼容接口连接成功（" + modelId + "）。");
            }
            return new JSONObject().put("ok", false).put("detail", extractRedactedHttpError(resp, apiKey));
        }
    }

    public JSONObject startStream(JSONObject params) throws Exception {
        String streamId = params.optString("streamId", "").trim();
        if (!SecurityGuards.isValidRequestId(streamId)) {
            throw new SecurityGuards.BridgeException("INVALID_STREAM_ID", "无效的流式会话 ID。");
        }

        JSONObject cfg = getConfig();
        String provider = cfg.getString("provider");
        String baseUrl = SecurityGuards.validateAiBaseUrl(provider, cfg.getString("baseUrl"));
        String modelId = SecurityGuards.validateAiModelId(cfg.getString("modelId"), true);
        String apiKey = vault.getSecret(KeystoreVault.SECRET_AI_API_KEY);
        if (apiKey.isEmpty()) {
            throw new SecurityGuards.BridgeException("MISSING_API_KEY", "请先在设置中配置 AI API Key。");
        }

        String systemPrompt = params.optString("systemPrompt", "");
        JSONArray messages = params.optJSONArray("messages");
        if (messages == null || messages.length() == 0) {
            throw new SecurityGuards.BridgeException("INVALID_MESSAGES", "对话消息不能为空。");
        }
        int maxTokens = params.optInt("maxTokens", 0);

        final Request request = "gemini".equals(provider)
            ? buildGeminiStreamRequest(baseUrl, modelId, apiKey, systemPrompt, messages, maxTokens)
            : buildOpenAiStreamRequest(baseUrl, modelId, apiKey, systemPrompt, messages, maxTokens);

        // Cancel any previous stream reusing the same streamId.
        cancelStreamInternal(streamId, false);

        final Call call = streamHttp.newCall(request);
        final ActiveStream session = new ActiveStream(call);
        activeStreams.put(streamId, session);

        final String finalProvider = provider;
        final String finalApiKey = apiKey;
        streamExecutor.execute(new Runnable() {
            @Override
            public void run() {
                runStreamLoop(streamId, finalProvider, finalApiKey, session);
            }
        });

        return new JSONObject().put("started", true);
    }

    public JSONObject cancelStream(JSONObject params) throws Exception {
        String streamId = params.optString("streamId", "").trim();
        if (!streamId.isEmpty()) {
            cancelStreamInternal(streamId, true);
        }
        return new JSONObject().put("ok", true);
    }

    public void cancelAll() {
        for (String streamId : activeStreams.keySet()) {
            cancelStreamInternal(streamId, false);
        }
        activeStreams.clear();
    }

    public void shutdown() {
        cancelAll();
        streamExecutor.shutdownNow();
    }

    private void cancelStreamInternal(String streamId, boolean emitEvent) {
        ActiveStream session = activeStreams.remove(streamId);
        if (session == null) {
            return;
        }
        session.cancelled.set(true);
        session.call.cancel();
        if (emitEvent) {
            emitErrorOnce(streamId, session, "已停止生成", "CANCELLED", true);
        } else {
            session.terminated.set(true);
        }
    }

    private Request buildOpenAiStreamRequest(
            String baseUrl,
            String modelId,
            String apiKey,
            String systemPrompt,
            JSONArray messages,
            int maxTokens) throws Exception {
        JSONArray wireMessages = new JSONArray();
        if (systemPrompt != null && !systemPrompt.trim().isEmpty()) {
            wireMessages.put(new JSONObject().put("role", "system").put("content", systemPrompt));
        }
        for (int i = 0; i < messages.length(); i++) {
            JSONObject msg = messages.getJSONObject(i);
            String role = msg.optString("role", "user");
            if (!"user".equals(role) && !"assistant".equals(role)) {
                role = "user";
            }
            wireMessages.put(new JSONObject()
                .put("role", role)
                .put("content", msg.optString("content", "")));
        }

        JSONObject body = new JSONObject()
            .put("model", modelId)
            .put("stream", true)
            .put("messages", wireMessages);
        if (maxTokens > 0) {
            body.put("max_tokens", maxTokens);
        }

        return new Request.Builder()
            .url(baseUrl + "/chat/completions")
            .post(RequestBody.create(body.toString().getBytes(StandardCharsets.UTF_8), JSON_MEDIA_TYPE))
            .header("Authorization", "Bearer " + apiKey)
            .header("Accept", "text/event-stream")
            .build();
    }

    private Request buildGeminiStreamRequest(
            String baseUrl,
            String modelId,
            String apiKey,
            String systemPrompt,
            JSONArray messages,
            int maxTokens) throws Exception {
        JSONArray contents = new JSONArray();
        for (int i = 0; i < messages.length(); i++) {
            JSONObject msg = messages.getJSONObject(i);
            String role = "assistant".equals(msg.optString("role", "user")) ? "model" : "user";
            JSONArray parts = new JSONArray().put(new JSONObject().put("text", msg.optString("content", "")));
            contents.put(new JSONObject().put("role", role).put("parts", parts));
        }

        JSONObject body = new JSONObject().put("contents", contents);
        if (systemPrompt != null && !systemPrompt.trim().isEmpty()) {
            JSONObject sysPart = new JSONObject().put("text", systemPrompt);
            body.put("system_instruction", new JSONObject().put("parts", new JSONArray().put(sysPart)));
        }
        if (maxTokens > 0) {
            body.put("generationConfig", new JSONObject().put("maxOutputTokens", maxTokens));
        }

        // Security invariant: Gemini API key MUST be passed in x-goog-api-key header, NEVER in URL query.
        String url = baseUrl + "/models/" + encodePathSegment(modelId) + ":streamGenerateContent?alt=sse";
        return new Request.Builder()
            .url(url)
            .post(RequestBody.create(body.toString().getBytes(StandardCharsets.UTF_8), JSON_MEDIA_TYPE))
            .header("x-goog-api-key", apiKey)
            .header("Accept", "text/event-stream")
            .build();
    }

    private void runStreamLoop(String streamId, String provider, String apiKey, ActiveStream session) {
        try (Response response = session.call.execute()) {
            if (session.cancelled.get()) {
                emitErrorOnce(streamId, session, "已停止生成", "CANCELLED", true);
                return;
            }
            if (!response.isSuccessful()) {
                String err = extractRedactedHttpError(response, apiKey);
                emitErrorOnce(streamId, session, err, "HTTP_" + response.code(), false);
                return;
            }
            ResponseBody body = response.body();
            if (body == null) {
                emitErrorOnce(streamId, session, "AI 服务返回空响应。", "EMPTY_RESPONSE", false);
                return;
            }

            String finishReason = null;
            StringBuilder eventDataBuffer = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(body.byteStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    if (session.cancelled.get()) {
                        emitErrorOnce(streamId, session, "已停止生成", "CANCELLED", true);
                        return;
                    }
                    if (line.isEmpty()) {
                        if (eventDataBuffer.length() > 0) {
                            String chunk = eventDataBuffer.toString().trim();
                            eventDataBuffer.setLength(0);
                            String parsedReason = handleSsePayload(streamId, provider, chunk, session);
                            if ("__DONE__".equals(parsedReason)) {
                                emitDoneOnce(streamId, session, finishReason);
                                return;
                            }
                            if (parsedReason != null && !parsedReason.isEmpty()) {
                                finishReason = parsedReason;
                            }
                        }
                        continue;
                    }
                    if (line.startsWith(":")) {
                        continue; // SSE comment / keepalive
                    }
                    if (line.startsWith("data:")) {
                        String dataPart = line.substring(5);
                        if (dataPart.startsWith(" ")) {
                            dataPart = dataPart.substring(1);
                        }
                        if (eventDataBuffer.length() > 0) {
                            eventDataBuffer.append('\n');
                        }
                        eventDataBuffer.append(dataPart);
                    }
                }
            }

            if (eventDataBuffer.length() > 0 && !session.cancelled.get()) {
                String parsedReason = handleSsePayload(streamId, provider, eventDataBuffer.toString().trim(), session);
                if (parsedReason != null && !parsedReason.isEmpty() && !"__DONE__".equals(parsedReason)) {
                    finishReason = parsedReason;
                }
            }

            if (session.cancelled.get()) {
                emitErrorOnce(streamId, session, "已停止生成", "CANCELLED", true);
            } else {
                emitDoneOnce(streamId, session, finishReason);
            }
        } catch (Exception e) {
            if (session.cancelled.get() || session.call.isCanceled()) {
                emitErrorOnce(streamId, session, "已停止生成", "CANCELLED", true);
            } else {
                String msg = SecurityGuards.redactSecret(
                    e.getMessage() == null ? "AI 流式请求中断，请检查网络与接口配置。" : e.getMessage(),
                    apiKey
                );
                emitErrorOnce(streamId, session, msg, "STREAM_ERROR", false);
            }
        } finally {
            activeStreams.remove(streamId, session);
        }
    }

    private String handleSsePayload(String streamId, String provider, String payload, ActiveStream session) {
        if (payload == null || payload.isEmpty()) {
            return null;
        }
        if ("[DONE]".equals(payload)) {
            return "__DONE__";
        }
        try {
            JSONObject obj = new JSONObject(payload);
            if ("gemini".equals(provider)) {
                JSONArray candidates = obj.optJSONArray("candidates");
                if (candidates == null || candidates.length() == 0) {
                    return null;
                }
                JSONObject first = candidates.optJSONObject(0);
                if (first == null) {
                    return null;
                }
                JSONObject content = first.optJSONObject("content");
                if (content != null) {
                    JSONArray parts = content.optJSONArray("parts");
                    if (parts != null) {
                        StringBuilder deltaBuilder = new StringBuilder();
                        for (int i = 0; i < parts.length(); i++) {
                            JSONObject part = parts.optJSONObject(i);
                            if (part != null && !part.optBoolean("thought", false)) {
                                String text = part.optString("text", "");
                                if (!text.isEmpty()) {
                                    deltaBuilder.append(text);
                                }
                            }
                        }
                        if (deltaBuilder.length() > 0 && !session.cancelled.get()) {
                            emitDelta(streamId, deltaBuilder.toString());
                        }
                    }
                }
                String reason = first.optString("finishReason", "");
                return reason.isEmpty() ? null : reason;
            }

            // OpenAI-compatible SSE chunk
            JSONArray choices = obj.optJSONArray("choices");
            if (choices == null || choices.length() == 0) {
                return null;
            }
            JSONObject first = choices.optJSONObject(0);
            if (first == null) {
                return null;
            }
            JSONObject delta = first.optJSONObject("delta");
            if (delta != null && !delta.isNull("content")) {
                String text = delta.optString("content", "");
                if (!text.isEmpty() && !session.cancelled.get()) {
                    emitDelta(streamId, text);
                }
            }
            if (!first.isNull("finish_reason")) {
                String reason = first.optString("finish_reason", "");
                if (!reason.isEmpty()) {
                    return reason;
                }
            }
        } catch (Exception ignored) {
            // Skip non-JSON SSE keepalive fragments cleanly.
        }
        return null;
    }

    private void emitDelta(String streamId, String delta) {
        try {
            eventSink.emit("ai-stream-delta", new JSONObject()
                .put("streamId", streamId)
                .put("delta", delta));
        } catch (Exception ignored) {
        }
    }

    private void emitDoneOnce(String streamId, ActiveStream session, String finishReason) {
        if (!session.terminated.compareAndSet(false, true)) {
            return;
        }
        try {
            JSONObject payload = new JSONObject().put("streamId", streamId);
            if (finishReason != null && !finishReason.isEmpty()) {
                payload.put("finishReason", finishReason);
            }
            eventSink.emit("ai-stream-done", payload);
        } catch (Exception ignored) {
        }
    }

    private void emitErrorOnce(String streamId, ActiveStream session, String error, String code, boolean cancelled) {
        if (!session.terminated.compareAndSet(false, true)) {
            return;
        }
        try {
            JSONObject payload = new JSONObject()
                .put("streamId", streamId)
                .put("error", error == null ? "AI 请求失败。" : error)
                .put("cancelled", cancelled);
            if (code != null && !code.isEmpty()) {
                payload.put("code", code);
            }
            eventSink.emit("ai-stream-error", payload);
        } catch (Exception ignored) {
        }
    }

    private static String extractRedactedHttpError(Response response, String apiKey) {
        int code = response.code();
        String snippet = "";
        try {
            ResponseBody body = response.body();
            if (body != null) {
                try (InputStream in = body.byteStream();
                     ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[4096];
                    int read;
                    while ((read = in.read(buf)) != -1) {
                        int remaining = MAX_ERROR_BODY_BYTES - out.size();
                        if (remaining <= 0) {
                            break;
                        }
                        out.write(buf, 0, Math.min(read, remaining));
                    }
                    String raw = new String(out.toByteArray(), StandardCharsets.UTF_8).trim();
                    if (!raw.isEmpty()) {
                        try {
                            JSONObject parsed = new JSONObject(raw);
                            JSONObject errObj = parsed.optJSONObject("error");
                            if (errObj != null && !errObj.optString("message", "").isEmpty()) {
                                snippet = errObj.optString("message");
                            } else if (!parsed.optString("message", "").isEmpty()) {
                                snippet = parsed.optString("message");
                            } else {
                                snippet = raw;
                            }
                        } catch (Exception ignored) {
                            snippet = raw;
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        if (snippet.length() > 300) {
            snippet = snippet.substring(0, 300) + "...";
        }
        String base = "AI 接口返回 HTTP " + code + (snippet.isEmpty() ? "" : "：" + snippet);
        return SecurityGuards.redactSecret(base, apiKey);
    }

    private static String encodePathSegment(String segment) throws Exception {
        // URLEncoder encodes space as '+'; replace with '%20' for path segments.
        return URLEncoder.encode(segment, "UTF-8").replace("+", "%20");
    }
}
