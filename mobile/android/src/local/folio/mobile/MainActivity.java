package local.folio.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.graphics.Insets;
import android.graphics.drawable.ColorDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.DisplayCutout;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.JSONObject;

/**
 * Folio Android thin native shell (local.folio.mobile).
 * Hosts the bundled mobile web app under virtual origin https://app.folio.local/index.html
 * and exposes the frozen window.FolioNative bridge contract.
 */
public final class MainActivity extends Activity {
    private static final String VIRTUAL_HOST = "app.folio.local";
    private static final String VIRTUAL_ORIGIN = "https://" + VIRTUAL_HOST;
    private static final int DEFAULT_LIGHT_BG = 0xFFF9F8F5; // Savor Sugar canvas
    private static final int DEFAULT_DARK_BG = 0xFF1C1B19;  // Savor Dark canvas

    private static final String WEB_CSP =
        "default-src 'self' https://app.folio.local; "
        + "script-src 'self' https://app.folio.local; "
        + "style-src 'self' 'unsafe-inline' blob: https://app.folio.local; "
        + "img-src 'self' data: blob: https://app.folio.local; "
        + "font-src 'self' data: blob: https://app.folio.local; "
        + "media-src 'self' data: blob: https://app.folio.local; "
        + "frame-src 'self' blob: https://app.folio.local; "
        + "connect-src 'self' blob: data: https://app.folio.local; "
        + "object-src 'none'; "
        + "base-uri 'self'";

    private FrameLayout frame;
    private WebView web;
    private KeystoreVault vault;
    private WebDavBridge webDavBridge;
    private SiYuanBridge siYuanBridge;
    private AiStreamBridge aiStreamBridge;

    private final ExecutorService bridgeWorker = Executors.newFixedThreadPool(4);
    private final AtomicBoolean pageLoaded = new AtomicBoolean(false);
    private final AtomicBoolean destroyed = new AtomicBoolean(false);
    private final AtomicBoolean networkRegistered = new AtomicBoolean(false);
    private final AtomicBoolean sawInitialNetwork = new AtomicBoolean(false);

    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private OnBackInvokedCallback backInvokedCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        vault = new KeystoreVault(this);
        webDavBridge = new WebDavBridge(this, vault, VIRTUAL_ORIGIN);
        siYuanBridge = new SiYuanBridge(this, vault);
        aiStreamBridge = new AiStreamBridge(this, vault, new AiStreamBridge.EventSink() {
            @Override
            public void emit(String eventName, JSONObject payload) {
                emitEventToWeb(eventName, payload);
            }
        });

        frame = new FrameLayout(this);
        web = new WebView(this);
        frame.addView(web, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));
        setContentView(frame);

        applyAppearance(false, "#F9F8F5");
        setupWindowInsets();
        setupWebView();
        registerNetworkObserver();
        registerBackHandler();

        web.loadUrl(VIRTUAL_ORIGIN + "/index.html");
    }

    private void setupWindowInsets() {
        // Apply systemBars + displayCutout + ime insets directly to the WebView container margins
        // so fixed headers/footers, bottom sheets, and foliate-js iframes never overlap system bars
        // or soft keyboards on Android 15/16 / HyperOS 3. Consume insets so WebView env(safe-area-*)
        // remains 0 and emit residual zero insets via insets-changed to prevent double padding.
        frame.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int left;
                int top;
                int right;
                int bottom;

                if (Build.VERSION.SDK_INT >= 30) {
                    Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                    );
                    Insets ime = insets.getInsets(WindowInsets.Type.ime());
                    left = bars.left;
                    top = bars.top;
                    right = bars.right;
                    bottom = Math.max(bars.bottom, ime.bottom);
                } else {
                    left = insets.getSystemWindowInsetLeft();
                    top = insets.getSystemWindowInsetTop();
                    right = insets.getSystemWindowInsetRight();
                    bottom = insets.getSystemWindowInsetBottom();
                    if (Build.VERSION.SDK_INT >= 28) {
                        DisplayCutout cutout = insets.getDisplayCutout();
                        if (cutout != null) {
                            left = Math.max(left, cutout.getSafeInsetLeft());
                            top = Math.max(top, cutout.getSafeInsetTop());
                            right = Math.max(right, cutout.getSafeInsetRight());
                            bottom = Math.max(bottom, cutout.getSafeInsetBottom());
                        }
                    }
                }

                FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) web.getLayoutParams();
                if (lp.leftMargin != left || lp.topMargin != top
                        || lp.rightMargin != right || lp.bottomMargin != bottom) {
                    lp.setMargins(left, top, right, bottom);
                    web.setLayoutParams(lp);
                }

                emitResidualInsets();
                if (Build.VERSION.SDK_INT >= 30) {
                    return WindowInsets.CONSUMED;
                }
                return insets.consumeSystemWindowInsets();
            }
        });
        frame.requestApplyInsets();
    }

    private void emitResidualInsets() {
        try {
            JSONObject payload = new JSONObject()
                .put("top", 0)
                .put("bottom", 0)
                .put("left", 0)
                .put("right", 0)
                .put("imeBottom", 0);
            emitEventToWeb("insets-changed", payload);
        } catch (Exception ignored) {
        }
    }

    private void setupWebView() {
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptCookie(false);

        web.addJavascriptInterface(new FolioNativeBridge(), "FolioNative");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (target == null) {
                    return true;
                }
                String scheme = target.getScheme();
                if (!request.isForMainFrame() && ("blob".equals(scheme) || "about".equals(scheme))) {
                    return false;
                }
                if (request.isForMainFrame()
                        && "https".equals(scheme)
                        && VIRTUAL_HOST.equals(target.getHost())) {
                    return false;
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url == null) {
                    return errorResponse(403, "Blocked");
                }
                String scheme = url.getScheme();
                if ("blob".equals(scheme) || "data".equals(scheme)) {
                    return null;
                }
                if (!"https".equals(scheme) || !VIRTUAL_HOST.equals(url.getHost())) {
                    return errorResponse(403, "Blocked");
                }
                String method = request.getMethod();
                if (!"GET".equals(method) && !"HEAD".equals(method)) {
                    return errorResponse(405, "Method Not Allowed");
                }

                String rawPath = url.getPath();
                if (rawPath == null || rawPath.isEmpty() || "/".equals(rawPath)) {
                    rawPath = "/index.html";
                }

                // One-time EPUB download endpoint: /downloads/<uuid>
                if (rawPath.startsWith("/downloads/")) {
                    String token = rawPath.substring("/downloads/".length());
                    return serveOneTimeDownload(token);
                }

                return serveWebAsset(rawPath);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pageLoaded.set(true);
                emitResidualInsets();
            }
        });
    }

    private WebResourceResponse serveOneTimeDownload(String token) {
        final File file = webDavBridge.claimDownload(token);
        if (file == null) {
            return errorResponse(404, "Not Found");
        }
        try {
            InputStream stream = new FilterInputStream(new FileInputStream(file)) {
                private boolean deleted = false;

                @Override
                public void close() throws IOException {
                    try {
                        super.close();
                    } finally {
                        if (!deleted) {
                            deleted = true;
                            file.delete();
                        }
                    }
                }
            };
            Map<String, String> headers = new HashMap<String, String>();
            headers.put("Cache-Control", "no-store");
            headers.put("X-Content-Type-Options", "nosniff");
            return new WebResourceResponse("application/epub+zip", null, 200, "OK", headers, stream);
        } catch (IOException e) {
            file.delete();
            return errorResponse(404, "Not Found");
        }
    }

    private WebResourceResponse serveWebAsset(String rawPath) {
        String assetRelative;
        try {
            assetRelative = SecurityGuards.validateWebAssetPath(rawPath);
        } catch (SecurityGuards.BridgeException e) {
            return errorResponse(403, "Blocked");
        }
        try {
            InputStream assetStream = getAssets().open("web/" + assetRelative);
            String mime = mimeTypeFor(assetRelative);
            String encoding = isTextMime(mime) ? "UTF-8" : null;
            Map<String, String> headers = new HashMap<String, String>();
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Cache-Control", "no-cache");
            if ("text/html".equals(mime)) {
                headers.put("Content-Security-Policy", WEB_CSP);
            }
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, assetStream);
        } catch (IOException e) {
            return errorResponse(404, "Not Found");
        }
    }

    private static WebResourceResponse errorResponse(int status, String reason) {
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            status,
            reason,
            Collections.<String, String>emptyMap(),
            new ByteArrayInputStream(new byte[0])
        );
    }

    private static String mimeTypeFor(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "application/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json") || lower.endsWith(".map") || lower.endsWith(".webmanifest")) return "application/json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".gif")) return "image/gif";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".ttf")) return "font/ttf";
        if (lower.endsWith(".otf")) return "font/otf";
        if (lower.endsWith(".wasm")) return "application/wasm";
        if (lower.endsWith(".xml")) return "application/xml";
        if (lower.endsWith(".txt")) return "text/plain";
        return "application/octet-stream";
    }

    private static boolean isTextMime(String mime) {
        return mime.startsWith("text/")
            || "application/javascript".equals(mime)
            || "application/json".equals(mime)
            || "application/xml".equals(mime)
            || "image/svg+xml".equals(mime);
    }

    @SuppressWarnings("deprecation")
    private void applyAppearance(boolean dark, String bgHex) {
        int color = SecurityGuards.parseColorHex(bgHex, dark ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG);
        frame.setBackgroundColor(color);
        web.setBackgroundColor(color);
        getWindow().setBackgroundDrawable(new ColorDrawable(color));
        getWindow().setStatusBarColor(color);
        getWindow().setNavigationBarColor(color);

        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(dark ? 0 : mask, mask);
            }
        } else {
            View decor = getWindow().getDecorView();
            int flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            int current = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(dark ? (current & ~flags) : (current | flags));
        }
    }

    private JSONObject copyTextToClipboard(final String text) throws Exception {
        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicBoolean ok = new AtomicBoolean(false);
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("Folio", text == null ? "" : text));
                        ok.set(true);
                    }
                } finally {
                    latch.countDown();
                }
            }
        });
        latch.await(3, TimeUnit.SECONDS);
        if (!ok.get()) {
            throw new SecurityGuards.BridgeException("CLIPBOARD_ERROR", "写入系统剪贴板失败。");
        }
        return new JSONObject().put("ok", true);
    }

    @SuppressWarnings("deprecation")
    private JSONObject collectDeviceInfo() throws Exception {
        String appVersion = "0.1.0";
        int versionCode = 1;
        try {
            PackageInfo pkg = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (pkg.versionName != null) {
                appVersion = pkg.versionName;
            }
            if (Build.VERSION.SDK_INT >= 28) {
                versionCode = (int) pkg.getLongVersionCode();
            } else {
                versionCode = pkg.versionCode;
            }
        } catch (Exception ignored) {
        }

        String webViewVersion = "unknown";
        try {
            PackageInfo wvPkg = WebView.getCurrentWebViewPackage();
            if (wvPkg != null && wvPkg.versionName != null) {
                webViewVersion = wvPkg.versionName;
            }
        } catch (Exception ignored) {
        }

        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        String deviceModel;
        if (model.toLowerCase(Locale.ROOT).startsWith(manufacturer.toLowerCase(Locale.ROOT))) {
            deviceModel = model;
        } else {
            deviceModel = (manufacturer + " " + model).trim();
        }

        return new JSONObject()
            .put("appVersion", appVersion)
            .put("versionCode", versionCode)
            .put("androidSdk", Build.VERSION.SDK_INT)
            .put("webViewVersion", webViewVersion)
            .put("deviceModel", deviceModel);
    }

    private void registerNetworkObserver() {
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) {
                return;
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    if (sawInitialNetwork.compareAndSet(false, true)) {
                        return;
                    }
                    if (!pageLoaded.get()) {
                        return;
                    }
                    try {
                        emitEventToWeb("network-online", new JSONObject().put("timestamp", System.currentTimeMillis()));
                    } catch (Exception ignored) {
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
            networkRegistered.set(true);
        } catch (Exception ignored) {
        }
    }

    private void registerBackHandler() {
        if (Build.VERSION.SDK_INT >= 33) {
            backInvokedCallback = new OnBackInvokedCallback() {
                @Override
                public void onBackInvoked() {
                    handleBack();
                }
            };
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                backInvokedCallback
            );
        }
    }

    private void handleBack() {
        if (destroyed.get() || web == null) {
            finishOrBackground();
            return;
        }
        web.evaluateJavascript(
            "(function(){try{return typeof window.__folioHandleBack==='function'&&Boolean(window.__folioHandleBack());}catch(e){return false;}})()",
            new android.webkit.ValueCallback<String>() {
                @Override
                public void onReceiveValue(String value) {
                    if (!"true".equals(value)) {
                        finishOrBackground();
                    }
                }
            }
        );
    }

    private void finishOrBackground() {
        if (isTaskRoot()) {
            moveTaskToBack(true);
        } else {
            finish();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBack();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (pageLoaded.get()) {
            try {
                emitEventToWeb("app-resume", new JSONObject().put("timestamp", System.currentTimeMillis()));
            } catch (Exception ignored) {
            }
        }
    }

    @Override
    protected void onDestroy() {
        destroyed.set(true);
        if (Build.VERSION.SDK_INT >= 33 && backInvokedCallback != null) {
            try {
                getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback);
            } catch (Exception ignored) {
            }
        }
        if (networkRegistered.compareAndSet(true, false) && connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
        }
        if (aiStreamBridge != null) {
            aiStreamBridge.shutdown();
        }
        if (webDavBridge != null) {
            webDavBridge.clearAllDownloads();
        }
        bridgeWorker.shutdownNow();
        if (web != null) {
            web.removeJavascriptInterface("FolioNative");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    private void replyToWeb(final String requestId, final JSONObject envelope) {
        final String js = "window.__folioNativeReply&&window.__folioNativeReply("
            + jsQuote(requestId) + "," + jsQuote(envelope.toString()) + ")";
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (!destroyed.get() && !isFinishing() && web != null) {
                    web.evaluateJavascript(js, null);
                }
            }
        });
    }

    private void emitEventToWeb(final String eventName, final JSONObject payload) {
        final String js = "window.__folioNativeEvent&&window.__folioNativeEvent("
            + jsQuote(eventName) + "," + jsQuote(payload.toString()) + ")";
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (!destroyed.get() && !isFinishing() && web != null) {
                    web.evaluateJavascript(js, null);
                }
            }
        });
    }

    private static String jsQuote(String value) {
        return JSONObject.quote(value == null ? "" : value)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029");
    }

    private static JSONObject okEnvelope(JSONObject data) {
        JSONObject env = new JSONObject();
        try {
            env.put("ok", true);
            env.put("data", data);
        } catch (Exception ignored) {
        }
        return env;
    }

    private static JSONObject errorEnvelope(String error, String code) {
        JSONObject env = new JSONObject();
        try {
            env.put("ok", false);
            env.put("error", error == null || error.isEmpty() ? "操作失败。" : error);
            if (code != null && !code.isEmpty()) {
                env.put("code", code);
            }
        } catch (Exception ignored) {
        }
        return env;
    }

    public final class FolioNativeBridge {
        @JavascriptInterface
        public void call(final String requestId, final String action, final String payloadJson) {
            if (!SecurityGuards.isValidRequestId(requestId)) {
                return;
            }
            if (payloadJson != null && payloadJson.length() > SecurityGuards.MAX_BRIDGE_PAYLOAD_CHARS) {
                replyToWeb(requestId, errorEnvelope("请求数据超过大小限制。", "PAYLOAD_TOO_LARGE"));
                return;
            }

            bridgeWorker.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        String safeJson = (payloadJson == null || payloadJson.trim().isEmpty()) ? "{}" : payloadJson;
                        JSONObject params = new JSONObject(safeJson);
                        JSONObject data = dispatchAction(action, params);
                        replyToWeb(requestId, okEnvelope(data));
                    } catch (SecurityGuards.BridgeException e) {
                        replyToWeb(requestId, errorEnvelope(e.getMessage(), e.getCode()));
                    } catch (Exception e) {
                        String sanitized = SecurityGuards.redactSecret(
                            e.getMessage() == null ? "原生接口执行失败。" : e.getMessage(),
                            vault.getSecret(KeystoreVault.SECRET_WEBDAV_PASSWORD),
                            vault.getSecret(KeystoreVault.SECRET_S3_SECRET_KEY),
                            vault.getSecret(KeystoreVault.SECRET_SIYUAN_TOKEN),
                            vault.getSecret(KeystoreVault.SECRET_AI_API_KEY)
                        );
                        replyToWeb(requestId, errorEnvelope(sanitized, "NATIVE_ERROR"));
                    }
                }
            });
        }
    }

    private JSONObject dispatchAction(String action, final JSONObject params) throws Exception {
        if (action == null) {
            throw new SecurityGuards.BridgeException("UNKNOWN_ACTION", "未知原生动作。");
        }
        switch (action) {
            case "appearance": {
                final boolean dark = params.optBoolean("dark", false);
                final String bgHex = params.optString("bgHex", dark ? "#1C1B19" : "#F9F8F5");
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        if (!destroyed.get() && !isFinishing() && web != null) {
                            applyAppearance(dark, bgHex);
                        }
                    }
                });
                return new JSONObject().put("ok", true);
            }
            case "copyText":
                return copyTextToClipboard(params.optString("text", ""));
            case "getDeviceInfo":
                return collectDeviceInfo();
            case "webdavStatus":
                return webDavBridge.status();
            case "webdavConnect":
                return webDavBridge.connect(params);
            case "webdavDisconnect":
                return webDavBridge.disconnect();
            case "webdavRequest":
                return webDavBridge.request(params);
            case "siyuanGetConfig":
                return siYuanBridge.getConfig();
            case "siyuanConfigure":
                return siYuanBridge.configure(params);
            case "siyuanRequest":
                return siYuanBridge.request(params);
            case "siyuanUploadAsset":
                return siYuanBridge.uploadAsset(params);
            case "siyuanOpenApp":
                return siYuanBridge.openApp();
            case "siyuanOpenBlock":
                return siYuanBridge.openBlock(params);
            case "aiGetConfig":
                return aiStreamBridge.getConfig();
            case "aiConfigure":
                return aiStreamBridge.configure(params);
            case "aiTestConnection":
                return aiStreamBridge.testConnection();
            case "aiStreamStart":
                return aiStreamBridge.startStream(params);
            case "aiStreamCancel":
                return aiStreamBridge.cancelStream(params);
            default:
                throw new SecurityGuards.BridgeException("UNKNOWN_ACTION", "不支持的原生动作：" + action);
        }
    }
}
