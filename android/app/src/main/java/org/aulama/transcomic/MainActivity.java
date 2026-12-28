package org.aulama.transcomic;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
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
import androidx.annotation.VisibleForTesting;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.view.WindowCompat;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import java.util.Collections;
import java.util.function.BiConsumer;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static org.aulama.transcomic.AccountFlow.*;

/** Native entry, protected reader and session boundaries. The server is the authority on access. */
public final class MainActivity extends ComponentActivity {
    private static final String WORKSPACE = "!!document.querySelector('transcomic-workspace')?.shadowRoot?.querySelector('.tc.android')";
    private static final String LOGIN = entry(false, false, null).toString();
    private static final String LIBRARY_LOGIN = LOGIN + Uri.encode("?view=library");
    private static final String JOBS_LOGIN = LOGIN + Uri.encode("?view=jobs");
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
    private int pausedWorkspace = -1;
    private int failedNavigation = -1;
    private int committed = -1, finished = -1;
    @VisibleForTesting BiConsumer<WebView, String> loadEntry = WebView::loadUrl;
    private EntryRecovery recovery;
    private boolean pendingEntry;
    private View connection;
    private String retry = HOME;
    private final Runnable timeout = () -> {
        if (web != null && progress.getVisibility() != View.GONE) unavailable(pendingEntry, 0);
    };
    private final Runnable slowEntry = () -> {
        if (web != null && !workspace && web.getAlpha() == 0 && progress.getVisibility() != View.GONE) {
            connecting(login(Uri.parse(retry).getPath()) ? "正在連接 Aulama ID…" : "正在連接 TransComic…");
        }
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
        recovery = new EntryRecovery(getSystemService(ConnectivityManager.class), () -> {
            if (error && web == null && retryEntry(retry) && !isFinishing() && !isDestroyed()) {
                loadEntry.accept(createWeb(retry), retry);
            }
        });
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
        View screen = Welcome.error(this, denied, () -> open(retry),
                () -> open(entry(false, true, null).toString()));
        container.addView(screen, MATCH_PARENT, MATCH_PARENT);
        Welcome.enter(screen);
    }

    private void connecting(String message) {
        if (connection != null) return;
        if (progress != null) progress.setVisibility(View.INVISIBLE);
        connection = Welcome.connecting(this, message, this::welcome);
        container.addView(connection, MATCH_PARENT, MATCH_PARENT);
    }

    private void unavailable(boolean retryable, long minimumDelay) {
        if (!retryable || !retryEntry(retry)) {
            showError(false);
            return;
        }
        // Keep a single, cancellable status screen across failed attempts.
        disposeWeb();
        error = true;
        connecting("正在重新連線…");
        recovery.failed(minimumDelay);
    }

    static boolean retryEntry(String url) {
        return HOME.equals(url) || LOGIN.equals(url) || LIBRARY_LOGIN.equals(url) || JOBS_LOGIN.equals(url)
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
        recovery.reset();
        disposeWeb();
        container.removeAllViews();
        connection = null;
    }

    private void disposeWeb() {
        container.removeCallbacks(timeout);
        container.removeCallbacks(slowEntry);
        navigation++;
        volumeTurns = false;
        pressedVolume = 0;
        container.setKeepScreenOn(false);
        studio.detach();
        WebView old = web;
        web = null;
        pendingEntry = false;
        if (progress != null) container.removeView(progress);
        progress = null;
        if (old != null) {
            container.removeView(old);
            old.stopLoading();
            old.destroy();
        }
        workspace = false;
    }

    private void open(String url) {
        loadEntry.accept(prepareWeb(url), url);
    }

    WebView prepareWeb(String url) {
        closeWeb();
        return createWeb(url);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createWeb(String url) {
        error = false;
        // Only a known initial GET can time out into another attempt. Once the
        // form or app is visible the next navigation may be a POST or handoff.
        pendingEntry = retryEntry(url);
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
        container.addView(web, 0, new FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT));
        progress = new ProgressBar(this);
        progress.setContentDescription("載入中");
        int dp = Math.round(36 * getResources().getDisplayMetrics().density);
        container.addView(progress, 1, new FrameLayout.LayoutParams(dp, dp, Gravity.CENTER));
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
        progress.setVisibility(connection == null ? View.VISIBLE : View.INVISIBLE);
        container.removeCallbacks(slowEntry);
        if (connection == null) container.postDelayed(slowEntry, 3_000);
        container.removeCallbacks(timeout);
        container.postDelayed(timeout, 35_000);
    }

    private static boolean login(String path) {
        return "/login.html".equals(path) || "/register.html".equals(path);
    }

    static String loginRetry(Uri uri) {
        // A replacement WebView loses the original account guard in sessionStorage.
        // Only generic tabs can be restored without carrying a reader's private route.
        if (LIBRARY_LOGIN.equals(uri.toString()) || JOBS_LOGIN.equals(uri.toString())) return uri.toString();
        Uri.Builder retry = Uri.parse(ORIGIN + uri.getPath()).buildUpon();
        for (String flag : new String[]{"switch", "logout", "idle"}) {
            if ("1".equals(uri.getQueryParameter(flag))) retry.appendQueryParameter(flag, "1");
        }
        return retry.appendQueryParameter("next", "/transcomic/").build().toString();
    }

    private boolean probing(WebView view, int request, boolean early) {
        return view == web && request == navigation && request != failedNavigation && request != mounted
                && (!early || request != finished && workspacePage(Uri.parse(String.valueOf(view.getUrl()))));
    }

    private void ready(WebView view, int request, int tries, boolean early) {
        if (!probing(view, request, early)) return;
        view.evaluateJavascript(WORKSPACE, result -> {
            if (!probing(view, request, early)) return;
            if ("true".equals(result)) {
                mounted = request;
                acceptDocument(view, true);
                prefs.edit().putBoolean("entered", true).apply();
                workspace = true;
                retry = HOME;
                studio.attach(view);
                reveal(view);
            } else if (tries > 0) {
                container.postDelayed(() -> ready(view, request, tries - 1, early), 200);
            } else if (!early) {
                unavailable(pendingEntry, 0);
            }
        });
    }

    private void acceptDocument(WebView view, boolean entered) {
        if (resetHistory || entered && !workspace) {
            view.clearHistory();
            resetHistory = false;
        }
        CookieManager.getInstance().flush();
    }

    private void reveal(WebView view) {
        recovery.reset();
        pendingEntry = false;
        container.removeCallbacks(timeout);
        container.removeCallbacks(slowEntry);
        if (connection != null) container.removeView(connection);
        connection = null;
        progress.setVisibility(View.GONE);
        view.animate().alpha(1).setDuration(220).start();
    }

    static boolean workspacePage(Uri uri) {
        return internal(uri) && "/transcomic/".equals(uri.getEncodedPath());
    }

    static boolean transientHttp(int status) {
        return status == 408 || status == 500 || status == 502 || status == 503 || status == 504
                || status >= 520 && status <= 524;
    }

    static boolean transientNetwork(int code) {
        return code == WebViewClient.ERROR_HOST_LOOKUP || code == WebViewClient.ERROR_CONNECT
                || code == WebViewClient.ERROR_TIMEOUT || code == WebViewClient.ERROR_IO;
    }

    private void pageFailure(WebView view, WebResourceRequest request, boolean denied,
                             boolean temporary, long minimumDelay) {
        if (view != web || !request.isForMainFrame()) return;
        int generation = navigation;
        Uri dest = request.getUrl();
        boolean get = "GET".equals(request.getMethod());
        boolean safeEntry = get && (pendingEntry && retryEntry(dest.toString())
                || mounted == generation && workspacePage(dest) && HOME.equals(retry));
        Runnable fail = () -> {
            if (view != web || generation != navigation) return;
            if (denied) showError(true);
            else unavailable(safeEntry && temporary, minimumDelay);
        };
        // WebView can report a main-frame 503 after pushState, while the original
        // document and all three tabs are healthy. A new document always gets a
        // new generation in onPageStarted. Never suppress an access decision.
        if (get && temporary && mounted == generation && workspacePage(dest)
                && workspacePage(Uri.parse(String.valueOf(view.getUrl())))) {
            view.evaluateJavascript(WORKSPACE,
                    alive -> { if (!"true".equals(alive)) fail.run(); });
        } else {
            // An error document also receives onPageFinished. Do not reveal it
            // or let that callback reset a running retry sequence.
            failedNavigation = generation;
            container.post(fail);
        }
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
                        || path.startsWith("/account/") || path.startsWith("/__/auth/")) {
                    if (!request.isRedirect()) {
                        pendingEntry = "GET".equals(request.getMethod()) && retryEntry(dest.toString());
                    }
                    return false;
                }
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
            pendingEntry &= retryEntry(url);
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

        @Override public void onPageCommitVisible(WebView view, String url) {
            // Cover images may still be loading. A committed app shell can be
            // shown now, but only the normal finish path may declare a failure.
            if (view != web || committed == navigation || !workspacePage(Uri.parse(url))) return;
            committed = navigation;
            ready(view, navigation, 24, true);
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view != web || failedNavigation == navigation || !url.equals(view.getUrl())) return;
            Uri uri = Uri.parse(url);
            if (!internal(uri)) return;
            if (mounted == navigation && workspacePage(uri)) return;
            String path = uri.getPath();
            if ("/hermes-auth/mobile-handoff/consume".equals(path)) return;
            if (path.startsWith("/transcomic/")) {
                if (finished == navigation) return;
                finished = navigation;
                retry = HOME;
                ready(view, navigation, 24, false);
                return;
            }
            acceptDocument(view, false);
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
            var headers = response.getResponseHeaders();
            long minimumDelay = EntryRecovery.retryAfter(EntryRecovery.header(headers, "Retry-After"),
                    System.currentTimeMillis());
            boolean challenge = "challenge".equalsIgnoreCase(EntryRecovery.header(headers, "CF-Mitigated"))
                    || EntryRecovery.header(headers, "WWW-Authenticate") != null;
            boolean temporary = !challenge && (transientHttp(status) || status == 429 && minimumDelay >= 0);
            pageFailure(view, request, status == 403 && reader, temporary, minimumDelay);
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError failure) {
            boolean temporary = transientNetwork(failure.getErrorCode());
            pageFailure(view, request, false, temporary, 0);
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == web) unavailable(pendingEntry || mounted == navigation && workspace, 0);
            return true;
        }
    }

    @Override protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        // Closing a Custom Tab may resume the activity without a visibility change.
        // Only wake pending reads in the same document. Never re-open its URL.
        if (pausedWorkspace == navigation && activeWorkspace()) {
            web.evaluateJavascript("if (location.origin === '" + ORIGIN
                    + "' && location.pathname === '/transcomic/' && " + WORKSPACE
                    + ") window.dispatchEvent(new Event('transcomic:resume'))", null);
        }
        pausedWorkspace = -1;
        recovery.resume();
        updates.onResume();
    }

    private boolean activeWorkspace() {
        return web != null && workspace && !resetHistory && navigation == mounted
                && failedNavigation != navigation && workspacePage(Uri.parse(String.valueOf(web.getUrl())));
    }

    @Override protected void onPause() {
        pausedWorkspace = activeWorkspace() ? navigation : -1;
        recovery.pause();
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
