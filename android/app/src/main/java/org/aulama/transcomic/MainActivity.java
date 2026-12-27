package org.aulama.transcomic;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ProgressBar;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.view.WindowCompat;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.util.Collections;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static org.aulama.transcomic.AccountFlow.*;

/** Native entry, protected reader and session boundaries. The server is the authority on access. */
public final class MainActivity extends ComponentActivity {
    private static final String WORKSPACE = "!!document.querySelector('transcomic-workspace')?.shadowRoot?.querySelector('.tc.android')";
    private FrameLayout container;
    private SharedPreferences prefs;
    private UpdateManager updates;
    private AccountFlow accounts;
    private StudioFiles studio;
    private WebView web;
    private ProgressBar progress;
    private boolean workspace;
    private boolean error;
    private boolean resetHistory;
    private boolean volumeTurns;
    private int pressedVolume;
    private int navigation;
    private int mounted = -1;
    private int attempts;
    private ConnectivityManager.NetworkCallback reconnect;
    private String retry = HOME;
    private final Runnable timeout = () -> {
        if (web != null && progress.getVisibility() == View.VISIBLE) unavailable(true);
    };

    private final Runnable resumeEntry = () -> {
        if (error && retryEntry(retry) && !isFinishing() && !isDestroyed()) open(retry);
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        PortraitFrame frame = new PortraitFrame(this);
        container = frame.content;
        setContentView(frame);
        updates = new UpdateManager(this);
        accounts = new AccountFlow(this, this::fromBrowser);
        studio = new StudioFiles(this);
        prefs = getSharedPreferences("entry", MODE_PRIVATE);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (web != null && workspace && !resetHistory) dismissOverlayOrBack(web);
                else navigateBack();
            }
        });
        if (prefs.getBoolean("entered", false)) open(HOME);
        else welcome();
    }

    private void navigateBack() {
        if (web != null && web.canGoBack() && !resetHistory) web.goBack();
        else if (error || web != null && !workspace) welcome();
        else finish();
    }

    private void dismissOverlayOrBack(WebView current) {
        int request = navigation;
        current.evaluateJavascript("""
            (() => {
              const root = document.querySelector('transcomic-workspace')?.shadowRoot;
              if (!root) return false;
              const menu = root.querySelector('.glass-select-trigger[aria-expanded=true],.account .profile[aria-expanded=true]');
              if (menu) { menu.click(); return true; }
              const dialogs = root.querySelectorAll('dialog[open]');
              if (dialogs.length) {
                dialogs[dialogs.length-1].dispatchEvent(new Event('cancel', {cancelable:true}));
                return true;
              }
              if (root.querySelector('.reader')) {
                window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}));
                return true;
              }
              return false;
            })()
            """, handled -> {
            if (web == current && request == navigation && !"true".equals(handled)) navigateBack();
        });
    }

    private void welcome() {
        closeWeb();
        error = false;
        View home = Welcome.home(this, () -> open(entry(false, false, null).toString()),
                () -> open(entry(true, false, null).toString()), updates::checkNow);
        container.addView(home, MATCH_PARENT, MATCH_PARENT);
        Welcome.enter(home);
    }

    private void showError(boolean denied) {
        closeWeb();
        if (denied) prefs.edit().remove("entered").apply();
        error = true;
        View screen = Welcome.error(this, denied, () -> { attempts = 0; open(retry); },
                () -> open(entry(false, true, null).toString()));
        container.addView(screen, MATCH_PARENT, MATCH_PARENT);
        Welcome.enter(screen);
    }

    private void unavailable(boolean retryable) {
        showError(false);
        // Never replay a form, account switch or one-time handoff.
        if (!retryable || !retryEntry(retry)) return;
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        if (manager != null && !online(manager.getNetworkCapabilities(manager.getActiveNetwork()))) {
            reconnect = new ConnectivityManager.NetworkCallback() {
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    if (online(caps)) container.post(() -> {
                        if (this == reconnect) resumeEntry.run();
                    });
                }
            };
            try {
                manager.registerDefaultNetworkCallback(reconnect);
                return;
            } catch (RuntimeException unavailable) {
                reconnect = null;
            }
        }
        if (attempts < 2) {
            attempts++;
            container.postDelayed(resumeEntry, attempts == 1 ? 1500 : 5000);
        }
    }

    private static boolean online(NetworkCapabilities caps) {
        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
    }

    static boolean retryEntry(String url) {
        return HOME.equals(url) || entry(false, false, null).toString().equals(url)
                || entry(true, false, null).toString().equals(url);
    }

    private void fromBrowser(String code) {
        if (code == null) {
            Toast.makeText(this, "未能完成登入，請更新瀏覽器或使用電郵登入。", Toast.LENGTH_LONG).show();
            return;
        }
        open(ORIGIN + "/hermes-auth/mobile-handoff/consume?code=" + code + "&next=%2Ftranscomic%2F");
    }

    private void closeWeb() {
        container.removeCallbacks(timeout);
        container.removeCallbacks(resumeEntry);
        if (reconnect != null) {
            getSystemService(ConnectivityManager.class).unregisterNetworkCallback(reconnect);
            reconnect = null;
        }
        navigation++;
        volumeTurns = false;
        pressedVolume = 0;
        container.setKeepScreenOn(false);
        studio.detach();
        WebView old = web;
        web = null;
        container.removeAllViews();
        if (old != null) {
            old.stopLoading();
            old.destroy();
        }
        workspace = false;
    }

    private void open(String url) {
        prepareWeb(url).loadUrl(url);
    }

    @SuppressLint("SetJavaScriptEnabled")
    WebView prepareWeb(String url) {
        closeWeb();
        error = false;
        retry = url.contains("/mobile-handoff/") ? entry(false, true, null).toString() : url;
        resetHistory = true;
        web = new WebView(this);
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        web.setBackgroundColor(0xff0c0f16);
        web.setAlpha(0);
        web.setSaveEnabled(false);
        WebSettings settings = web.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " TransComicAndroid/" + BuildConfig.VERSION_NAME);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        // A same-origin main frame can only toggle these two reader-specific options.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "TransComicReader", Collections.singleton(ORIGIN),
                    (view, message, origin, main, reply) -> {
                        if (view != web || !main || !internal(origin) || message.getType() != WebMessageCompat.TYPE_STRING) return;
                        String flags = message.getData();
                        if (flags == null || !flags.matches("[01]{2}")) return;
                        Uri page = Uri.parse(String.valueOf(view.getUrl()));
                        boolean reader = internal(page) && "/transcomic/".equals(page.getEncodedPath())
                                && page.getQueryParameter("read") != null;
                        volumeTurns = reader && flags.charAt(0) == '1';
                        // Chromium manages the WebView flag independently during rendering.
                        container.setKeepScreenOn(reader && flags.charAt(1) == '1');
                    });
        }
        web.setWebViewClient(new Pages());
        container.addView(web, MATCH_PARENT, MATCH_PARENT);
        progress = new ProgressBar(this);
        progress.setContentDescription("載入中");
        int dp = Math.round(36 * getResources().getDisplayMetrics().density);
        container.addView(progress, new FrameLayout.LayoutParams(dp, dp, Gravity.CENTER));
        busy();
        return web;
    }

    @Override public boolean onKeyDown(int key, KeyEvent event) {
        if ((key == KeyEvent.KEYCODE_VOLUME_UP || key == KeyEvent.KEYCODE_VOLUME_DOWN)
                && web != null && workspace && volumeTurns && web.hasWindowFocus() && !event.isCanceled()) {
            if (event.getRepeatCount() == 0) {
                pressedVolume = key;
                int step = key == KeyEvent.KEYCODE_VOLUME_DOWN ? 1 : -1;
                web.evaluateJavascript("window.dispatchEvent(new CustomEvent('transcomic:page',{detail:" + step + "}))", null);
            }
            return true;
        }
        return super.onKeyDown(key, event);
    }

    @Override public boolean onKeyUp(int key, KeyEvent event) {
        if (pressedVolume != 0 && key == pressedVolume) {
            pressedVolume = 0;
            return true;
        }
        return super.onKeyUp(key, event);
    }

    private void busy() {
        progress.setVisibility(View.VISIBLE);
        container.removeCallbacks(timeout);
        container.postDelayed(timeout, 35_000);
    }

    private static boolean login(String path) {
        return "/login.html".equals(path) || "/register.html".equals(path);
    }

    static String loginRetry(Uri uri) {
        Uri.Builder retry = Uri.parse(ORIGIN + uri.getPath()).buildUpon();
        for (String flag : new String[]{"switch", "logout", "idle"}) {
            if ("1".equals(uri.getQueryParameter(flag))) retry.appendQueryParameter(flag, "1");
        }
        String next = uri.getQueryParameter("next");
        if (next == null || !(next.equals("/transcomic/") || next.startsWith("/transcomic/?"))) {
            next = "/transcomic/";
        }
        return retry.appendQueryParameter("next", next).build().toString();
    }

    private void ready(WebView view, int request, int tries) {
        if (view != web || request != navigation) return;
        view.evaluateJavascript(WORKSPACE,
                result -> {
                    if (view != web || request != navigation) return;
                    if ("true".equals(result)) {
                        if (mounted == request) return;
                        attempts = 0;
                        mounted = request;
                        prefs.edit().putBoolean("entered", true).apply();
                        workspace = true;
                        retry = HOME;
                        studio.attach(view);
                        reveal(view);
                    } else if (tries > 0) {
                        container.postDelayed(() -> ready(view, request, tries - 1), 200);
                    } else {
                        unavailable(true);
                    }
                });
    }

    private void reveal(WebView view) {
        container.removeCallbacks(timeout);
        progress.setVisibility(View.GONE);
        view.animate().alpha(1).setDuration(220).start();
    }

    static boolean workspacePage(Uri uri) {
        return internal(uri) && "/transcomic/".equals(uri.getEncodedPath());
    }

    static boolean transientHttp(int status) {
        return status == 500 || status == 502 || status == 503 || status == 504;
    }

    static boolean transientNetwork(int code) {
        return code == WebViewClient.ERROR_HOST_LOOKUP || code == WebViewClient.ERROR_CONNECT
                || code == WebViewClient.ERROR_TIMEOUT || code == WebViewClient.ERROR_IO;
    }

    private void pageFailure(WebView view, WebResourceRequest request, boolean denied,
                             boolean temporary, boolean retryable) {
        if (view != web || !request.isForMainFrame()) return;
        int generation = navigation;
        Uri dest = request.getUrl();
        boolean get = "GET".equals(request.getMethod());
        boolean safeEntry = get && (workspacePage(dest) || retryEntry(dest.toString()));
        Runnable fail = () -> {
            if (view != web || generation != navigation) return;
            if (denied) showError(true);
            else unavailable(safeEntry && retryable);
        };
        // WebView can report a main-frame 503 after pushState, while the original
        // document and all three tabs are healthy. A new document always gets a
        // new generation in onPageStarted. Never suppress an access decision.
        if (get && temporary && mounted == generation && workspacePage(dest)
                && workspacePage(Uri.parse(String.valueOf(view.getUrl())))) {
            view.evaluateJavascript("document.readyState==='complete' && " + WORKSPACE,
                    alive -> { if (!"true".equals(alive)) fail.run(); });
        } else container.post(fail);
    }

    private final class Pages extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (view != web) return true;
            if (!request.isForMainFrame()) return false;
            Uri dest = request.getUrl();
            if (internal(dest)) {
                String path = dest.getPath();
                if (CHECK.equals(dest.toString())) {
                    if (workspace && request.hasGesture()) updates.checkNow();
                    return true;
                }
                if ("/transcomic-downloads/browser".equals(path)) {
                    Uri from = Uri.parse(String.valueOf(view.getUrl()));
                    if (internal(from) && login(from.getPath()) && request.hasGesture()) {
                        accounts.launch("/register.html".equals(from.getPath()));
                    }
                    return true;
                }
                if (login(path) || path.startsWith("/transcomic/") || "/transcomic".equals(path)
                        || path.startsWith("/account/") || path.startsWith("/__/auth/")) return false;
                if ("/translate/".equals(path) && !request.hasGesture()) {
                    int generation = navigation;
                    container.post(() -> { if (view == web && generation == navigation) showError(true); });
                    return true;
                }
            }
            if ("https".equals(dest.getScheme()) && request.hasGesture()) {
                try {
                    new CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(MainActivity.this, dest);
                } catch (ActivityNotFoundException unavailable) {
                    Toast.makeText(MainActivity.this, "此裝置沒有可用的瀏覽器。", Toast.LENGTH_SHORT).show();
                }
            }
            return true;
        }

        @Override public void onPageStarted(WebView view, String url, Bitmap icon) {
            if (view != web) return;
            studio.detach();
            volumeTurns = false;
            container.setKeepScreenOn(false);
            navigation++;
            Uri uri = Uri.parse(url);
            if (!internal(uri)) {
                view.stopLoading();
                return;
            }
            if (login(uri.getPath())) {
                if (workspace) resetHistory = true;
                workspace = false;
                retry = loginRetry(uri);
                prefs.edit().remove("entered").apply();
            } else if (uri.getPath().startsWith("/transcomic/")) {
                retry = HOME;
            }
            if (resetHistory) {
                view.animate().cancel();
                view.setAlpha(0);
            }
            busy();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view != web || !url.equals(view.getUrl())) return;
            Uri uri = Uri.parse(url);
            if (!internal(uri)) return;
            if (mounted == navigation && workspacePage(uri)) return;
            String path = uri.getPath();
            if ("/hermes-auth/mobile-handoff/consume".equals(path)) return;
            boolean entered = path.startsWith("/transcomic/");
            if (resetHistory || entered && !workspace) {
                view.clearHistory();
                resetHistory = false;
            }
            CookieManager.getInstance().flush();
            if (entered) {
                retry = HOME;
                ready(view, navigation, 24);
                return;
            }
            if (login(path)) {
                // Google and passkeys use a browser-owned authentication session.
                view.evaluateJavascript("""
                    (() => {
                      if (window.__transcomicAuth) return;
                      window.__transcomicAuth = true;
                      const style = document.createElement('style');
                      style.textContent = `
                        #turnstile-zone { min-width:0; grid-template-columns:minmax(0, 1fr); }
                        #turnstile-zone .turnstile-shell { grid-template-columns:minmax(0, 1fr); justify-items:center; }
                        #turnstile-copy, #turnstile-copy-text, #turnstile-widget .turnstile-load-state {
                          box-sizing:border-box; min-width:0; max-width:100%;
                          white-space:normal !important; overflow-wrap:anywhere;
                          height:auto !important; line-height:1.45 !important;
                        }
                        #turnstile-copy { width:100%; text-align:center; }
                        @media(max-width:350px) {
                          #turnstile-zone #turnstile-widget { transform:scale(.82); transform-origin:center; }
                        }
                        #login-options .auth-alt-row > button { min-height:46px; height:auto; padding-block:9px; }
                        #login-options .auth-alt-row > button:focus-visible {
                          outline:2px solid currentColor; outline-offset:2px;
                        }
                      `;
                      document.head.append(style);
                      // WebView can lack WebAuthn even when the system browser
                      // supports passkeys. Keep the browser option inside the
                      // existing gated sign-in panel.
                      const key = document.querySelector('#login-options #passkey-login');
                      if (key && (!window.PublicKeyCredential || !navigator.credentials)) {
                        const browser = key.cloneNode(true);
                        browser.id = 'tc-browser-login';
                        browser.hidden = browser.disabled = false;
                        browser.removeAttribute('aria-label');
                        key.after(browser);
                      }
                      document.addEventListener('click', event => {
                        if (!event.isTrusted || !(event.target instanceof Element)) return;
                        const el = event.target.closest('button');
                        if (!el || el.disabled || el.closest('[inert],[aria-hidden="true"]')) return;
                        const google = el.matches('.device-account-select') &&
                          /Google/i.test(el.querySelector('.device-account-state')?.textContent || '');
                        if (!google && !el.matches('#google-login,#google-register,#passkey-login,#tc-browser-login')) return;
                        if (el.id === 'google-register' && !document.getElementById('terms-agree')?.checked) return;
                        event.preventDefault();
                        event.stopImmediatePropagation();
                        location.assign('/transcomic-downloads/browser');
                      }, true);
                    })()
                    """, null);
            }
            reveal(view);
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view != web || !request.isForMainFrame()) return;
            int status = response.getStatusCode();
            boolean reader = internal(request.getUrl()) && request.getUrl().getPath().startsWith("/transcomic/");
            boolean wait = response.getResponseHeaders() != null && response.getResponseHeaders().keySet()
                    .stream().anyMatch("Retry-After"::equalsIgnoreCase);
            pageFailure(view, request, status == 403 && reader, transientHttp(status), transientHttp(status) && !wait);
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError failure) {
            boolean temporary = transientNetwork(failure.getErrorCode());
            pageFailure(view, request, false, temporary, temporary);
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == web) showError(false);
            return true;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        updates.onResume();
    }

    @Override protected void onPause() {
        updates.onPause();
        if (web != null) web.onPause();
        super.onPause();
    }

    @Override protected void onDestroy() {
        updates.onDestroy();
        closeWeb();
        studio.destroy();
        super.onDestroy();
    }
}
