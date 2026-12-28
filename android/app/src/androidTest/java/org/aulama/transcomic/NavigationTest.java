package org.aulama.transcomic;

import android.content.SharedPreferences;
import android.net.Uri;
import android.os.SystemClock;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleCallback;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.ByteArrayInputStream;
import java.lang.reflect.Field;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;

import static org.aulama.transcomic.AccountFlow.*;
import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class NavigationTest {
    private static final String SHELL = """
            <!doctype html><transcomic-workspace></transcomic-workspace>
            <script>
            const root = document.querySelector('transcomic-workspace').attachShadow({mode:'open'});
            root.innerHTML = '<main class="tc android"></main>';
            </script>
            """;
    private WebView web;
    private SharedPreferences preferences;
    private boolean entered;

    // Keep these tests local, including the unrelated automatic update poll.
    private final ActivityLifecycleCallback localOnly = (activity, stage) -> {
        if (!(activity instanceof MainActivity) || stage != Stage.CREATED) return;
        try {
            Field updates = MainActivity.class.getDeclaredField("updates");
            updates.setAccessible(true);
            Field check = UpdateManager.class.getDeclaredField("nextCheck");
            check.setAccessible(true);
            check.setLong(updates.get(activity), SystemClock.elapsedRealtime() + TimeUnit.HOURS.toMillis(1));
        } catch (ReflectiveOperationException e) {
            throw new AssertionError(e);
        }
    };

    @Before public void isolateEntry() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        preferences = instrumentation.getTargetContext().getSharedPreferences("entry", 0);
        entered = preferences.getBoolean("entered", false);
        preferences.edit().remove("entered").apply();
        instrumentation.runOnMainSync(() ->
                ActivityLifecycleMonitorRegistry.getInstance().addLifecycleCallback(localOnly));
    }

    @After public void restoreEntry() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() ->
                ActivityLifecycleMonitorRegistry.getInstance().removeLifecycleCallback(localOnly));
        if (entered) preferences.edit().putBoolean("entered", true).apply();
        else preferences.edit().remove("entered").apply();
    }

    private static WebResourceRequest request(String url, boolean main) {
        return request(url, main, "GET");
    }

    private static WebResourceRequest request(String url, boolean main, String method) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return main; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return method; }
            @Override public Map<String,String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    private void http(String url, int code, boolean main) {
        http(request(url, main), code, Collections.emptyMap());
    }

    private void http(WebResourceRequest request, int code, Map<String, String> headers) {
        web.getWebViewClient().onReceivedHttpError(web, request,
                new WebResourceResponse("text/plain", "utf-8", code, "Test", headers, null));
    }

    private static View text(View view, String label) {
        if (view instanceof TextView && label.contentEquals(((TextView) view).getText())) return view;
        if (view instanceof ViewGroup group) for (int i = 0; i < group.getChildCount(); i++) {
            View found = text(group.getChildAt(i), label);
            if (found != null) return found;
        }
        return null;
    }

    private void waitFor(ActivityScenario<MainActivity> activity, BooleanSupplier condition) throws Exception {
        AtomicBoolean done = new AtomicBoolean();
        for (int i = 0; i < 120; i++) {
            activity.onActivity(a -> done.set(condition.getAsBoolean()));
            if (done.get()) return;
            Thread.sleep(50);
        }
        fail("WebView did not reach the expected state");
    }

    private String script(ActivityScenario<MainActivity> activity, String js) throws Exception {
        CountDownLatch completed = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        activity.onActivity(a -> web.evaluateJavascript(js, value -> {
            result.set(value);
            completed.countDown();
        }));
        assertTrue(completed.await(4, TimeUnit.SECONDS));
        return result.get();
    }

    @Test public void returningFromBrowserWakesSameWorkspaceWithoutReloadingOrResubmitting() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            String reader = HOME + "?book=abc&read=12";
            activity.onActivity(a -> {
                web = a.prepareWeb(reader);
                web.loadDataWithBaseURL(reader, SHELL, "text/html", "utf-8", reader);
                a.loadEntry = (v, url) -> fail("Unexpected navigation on resume");
            });
            waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
            script(activity, """
                    window.checks = 0;
                    window.addEventListener('transcomic:resume', () => ++window.checks);
                    history.replaceState({page:17}, '', location.href);
                    """);
            // A Custom Tab can leave the activity visible. Returning from a
            // separate browser can instead restart it from the stopped state.
            int count = 0;
            for (Lifecycle.State background : new Lifecycle.State[]{Lifecycle.State.STARTED, Lifecycle.State.CREATED}) {
                activity.moveToState(background);
                activity.moveToState(Lifecycle.State.RESUMED);
                assertEquals(String.valueOf(++count), script(activity, "window.checks"));
                assertEquals("17", script(activity, "history.state.page"));
                assertEquals("true", script(activity, "location.href === '" + reader + "'"));
            }
            script(activity, "history.replaceState({}, '', '/login.html')");
            activity.moveToState(Lifecycle.State.STARTED);
            activity.moveToState(Lifecycle.State.RESUMED);
            assertEquals("2", script(activity, "window.checks"));
        }
    }

    @Test public void resumeDoesNotWakeAnUncommittedNavigation() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                web.loadDataWithBaseURL(HOME, SHELL, "text/html", "utf-8", HOME);
            });
            waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
            script(activity, "window.checks = 0; window.addEventListener('transcomic:resume', () => ++window.checks)");
            activity.moveToState(Lifecycle.State.STARTED);
            activity.onActivity(a -> web.getWebViewClient().onPageStarted(web, HOME, null));
            activity.moveToState(Lifecycle.State.RESUMED);
            assertEquals("0", script(activity, "window.checks"));
        }
    }

    @Test public void sameDocumentServerErrorsKeepWorkingTabsButNotDeniedPages() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                web.loadDataWithBaseURL(HOME, SHELL, "text/html", "utf-8", HOME);
            });
            waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
            for (String suffix : new String[]{"?view=library", "?view=jobs", "", "?book=abc&read=12"}) {
                String url = HOME + suffix;
                assertEquals("true", script(activity, "history.pushState({},'', '" + url + "');location.href==='" + url + "'"));
                activity.onActivity(a -> {
                    http(url, 503, true);
                    http(url, 403, false);
                });
                script(activity, "document.readyState");
                activity.onActivity(a -> assertTrue(web.isAttachedToWindow()));
            }
            activity.onActivity(a -> http(web.getUrl(), 403, true));
            waitFor(activity, () -> !web.isAttachedToWindow());
        }
    }

    @Test public void realFailureAndStaleNotificationHaveDifferentOutcomes() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                http(HOME, 503, true);
                web.getWebViewClient().onPageStarted(web, HOME, null);
            });
            activity.onActivity(a -> {
                assertTrue(web.isAttachedToWindow());
                http(HOME, 503, true);
            });
            waitFor(activity, () -> !web.isAttachedToWindow());
        }
    }

    @Test public void slowLoginCanBeCancelledAndNeverCoversTheLoadedForm() throws Exception {
        String login = entry(false, false, null).toString();
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> web = a.prepareWeb(login));
            waitFor(activity, () -> text(web.getRootView(), "正在連接 Aulama ID…") != null);
            activity.onActivity(a -> {
                View root = web.getRootView();
                assertTrue(text(root, "返回").performClick());
                assertFalse(web.isAttachedToWindow());
                assertNotNull(text(root, "使用 Aulama ID 登入"));
                web = a.prepareWeb(login);
                web.loadDataWithBaseURL(login, "<form></form>", "text/html", "utf-8", login);
            });
            waitFor(activity, () -> web.getAlpha() == 1);
            Thread.sleep(3_100);
            activity.onActivity(a -> assertNull(text(web.getRootView(), "正在連接 Aulama ID…")));
        }
    }

    @Test public void neverReplaysSubmissionsChallengesOrHandoffs() throws Exception {
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            for (String kind : new String[]{"submit", "challenge", "authenticate", "handoff", "switch", "denied", "auth"}) {
                String url = switch (kind) {
                    case "handoff" -> ORIGIN + "/hermes-auth/mobile-handoff/consume?code=unused";
                    case "switch" -> entry(false, true, null).toString();
                    case "submit", "challenge", "authenticate" -> ORIGIN + "/login.html?next=%2Ftranscomic%2F%3Fview%3Dlibrary";
                    default -> HOME;
                };
                int code = kind.equals("denied") ? 403 : kind.equals("auth") ? 401 : 522;
                Map<String, String> headers = switch (kind) {
                    case "challenge" -> Collections.singletonMap("cf-mitigated", "challenge");
                    case "authenticate" -> Collections.singletonMap("WWW-Authenticate", "Basic");
                    default -> Collections.emptyMap();
                };
                activity.onActivity(a -> {
                    web = a.prepareWeb(url);
                    http(request(url, true, kind.equals("submit") ? "POST" : "GET"), code, headers);
                });
                waitFor(activity, () -> !web.isAttachedToWindow());
                activity.onActivity(a -> {
                    View root = a.getWindow().getDecorView();
                    assertNull(kind, text(root, "正在重新連線…"));
                    assertNotNull(kind, text(root, kind.equals("denied") ? "此帳戶未獲授權" : "暫時無法連線"));
                });
            }
        }
    }

    @Test public void expiredLibrarySessionRecoversOnlyTheLoginGet() throws Exception {
        String login = ORIGIN + "/login.html?next=%2Ftranscomic%2F%3Fview%3Dlibrary";
        CountDownLatch recovered = new CountDownLatch(1);
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                web.loadDataWithBaseURL(HOME, SHELL, "text/html", "utf-8", HOME);
            });
            waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
            activity.onActivity(a -> {
                a.loadEntry = (next, url) -> {
                    assertEquals(login, url);
                    web = next;
                    web.loadDataWithBaseURL(url, "<form>Login</form>", "text/html", "utf-8", url);
                    recovered.countDown();
                };
                WebViewClient pages = web.getWebViewClient();
                assertFalse(pages.shouldOverrideUrlLoading(web, request(login, true)));
                pages.onPageStarted(web, login, null);
                http(login, 524, true);
            });
            assertTrue(recovered.await(15, TimeUnit.SECONDS));
            waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
            assertEquals("\"Login\"", script(activity, "document.querySelector('form').textContent"));
            activity.onActivity(a -> assertNull(text(web.getRootView(), "正在重新連線…")));
        }
    }

    @Test public void replacementWebViewOnlyRestoresAccountIndependentTabs() {
        String login = entry(false, false, null).toString();
        String library = login + "%3Fview%3Dlibrary";
        for (String tab : new String[]{library, login + "%3Fview%3Djobs"}) {
            assertTrue(MainActivity.retryEntry(tab));
            assertEquals(tab, MainActivity.loginRetry(Uri.parse(tab)));
        }
        for (String unsafe : new String[]{
                library.replace("https:", "http:"), library.replace("aulama.org", "aulama.org.example"),
                library.replace("login.html", "register.html"), library + "#code=unused",
                library + "&next=%2Ftranscomic%2F", library + "&code=unused",
                library + "%26book%3Dabc%26read%3D12", login + "%3Fq%3Dprivate",
                login + "%3Fbook%3Dabc%26read%3D12", login + "%3Fview%3Dshelf"}) {
            assertFalse(unsafe, MainActivity.retryEntry(unsafe));
            assertEquals("/transcomic/", Uri.parse(MainActivity.loginRetry(Uri.parse(unsafe))).getQueryParameter("next"));
        }
        for (String flag : new String[]{"switch", "logout", "idle"}) {
            String marked = library.replace("?next=", "?" + flag + "=1&next=");
            assertFalse(MainActivity.retryEntry(marked));
            Uri manual = Uri.parse(MainActivity.loginRetry(Uri.parse(marked)));
            assertEquals("1", manual.getQueryParameter(flag));
            assertEquals("/transcomic/", manual.getQueryParameter("next"));
        }
    }

    @Test public void retriesPastTwoFailuresInForegroundOnlyAndRestoresTheReader() throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        AtomicLong firstRetry = new AtomicLong();
        String seconds = InstrumentationRegistry.getArguments().getString("entryRetryAfter", "3");
        long minimum = TimeUnit.SECONDS.toMillis(Long.parseLong(seconds));
        CountDownLatch recovered = new CountDownLatch(1);
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                long start = SystemClock.elapsedRealtime();
                a.loadEntry = (next, url) -> {
                    firstRetry.compareAndSet(0, SystemClock.elapsedRealtime() - start);
                    assertEquals(HOME, url);
                    web = next;
                    if (attempts.incrementAndGet() < 3) http(HOME, 503, true);
                    else {
                        next.loadDataWithBaseURL(HOME, SHELL, "text/html", "utf-8", HOME);
                        recovered.countDown();
                    }
                };
                http(request(HOME, true), 503, Collections.singletonMap("retry-after", seconds));
            });
            waitFor(activity, () -> !web.isAttachedToWindow());
            activity.moveToState(Lifecycle.State.CREATED);
            Thread.sleep(3_300);
            assertEquals(0, attempts.get());
            activity.moveToState(Lifecycle.State.RESUMED);
            assertTrue(recovered.await(minimum + 45_000, TimeUnit.MILLISECONDS));
            assertTrue("Retry-After shortened", firstRetry.get() >= minimum);
            waitFor(activity, () -> web.isAttachedToWindow() && web.getAlpha() == 1);
            activity.onActivity(a -> assertNull(text(web.getRootView(), "正在重新連線…")));
            assertEquals(3, attempts.get());
        }
    }

    @Test public void mountedWorkspaceIsVisibleBeforeSlowCoverFinishes() throws Exception {
        CountDownLatch requested = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicBoolean finished = new AtomicBoolean();
        try (ActivityScenario<MainActivity> activity = ActivityScenario.launch(MainActivity.class)) {
            activity.onActivity(a -> {
                web = a.prepareWeb(HOME);
                WebViewClient pages = web.getWebViewClient();
                web.setWebViewClient(new WebViewClient() {
                    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        if (request.isForMainFrame()) return null;
                        return new WebResourceResponse("image/png", null, new ByteArrayInputStream(new byte[0]) {
                            @Override public int read(byte[] b, int off, int length) {
                                requested.countDown();
                                try {
                                    release.await(30, TimeUnit.SECONDS);
                                } catch (InterruptedException cancelled) {
                                    Thread.currentThread().interrupt();
                                }
                                return -1;
                            }
                        });
                    }
                    @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                        pages.onPageStarted(view, url, icon);
                    }
                    @Override public void onPageCommitVisible(WebView view, String url) {
                        pages.onPageCommitVisible(view, url);
                    }
                    @Override public void onPageFinished(WebView view, String url) {
                        finished.set(true);
                        pages.onPageFinished(view, url);
                    }
                    @Override public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                                               WebResourceResponse response) {
                        pages.onReceivedHttpError(view, request, response);
                    }
                });
                web.loadDataWithBaseURL(HOME, SHELL + "<p>漫畫書庫</p><img src='/transcomic/slow-cover.png'>",
                        "text/html", "utf-8", HOME);
            });
            try {
                assertTrue(requested.await(15, TimeUnit.SECONDS));
                waitFor(activity, () -> web.getAlpha() == 1 && web.isAttachedToWindow());
                assertFalse("the cover was still pending", finished.get());
                activity.onActivity(a -> http(HOME + "?view=library", 503, true));
                script(activity, "document.readyState");
                activity.onActivity(a -> assertTrue(web.isAttachedToWindow()));
            } finally {
                release.countDown();
            }
            waitFor(activity, finished::get);
            activity.onActivity(a -> assertEquals(1f, web.getAlpha(), 0f));
        }
    }

    @Test public void retryAfterAcceptsDeltaAndHttpDateWithoutTreatingMalformedHeadersAsPermanent() {
        assertEquals(31_000, EntryRecovery.retryAfter(" 31 ", 0));
        assertEquals(60_000, EntryRecovery.retryAfter("Thu, 1 Jan 1970 00:01:05 GMT", 5_000));
        assertEquals(0, EntryRecovery.retryAfter("Thu, 01 Jan 1970 00:01:05 GMT", 75_000));
        for (String invalid : new String[]{"", null, "-2", "invalid", "1.5"}) {
            assertEquals(-1, EntryRecovery.retryAfter(invalid, 0));
        }
    }

    @Test public void onlyTransientFailuresAndSafeEntriesAreRetryable() {
        assertTrue(MainActivity.transientNetwork(WebViewClient.ERROR_CONNECT));
        assertTrue(MainActivity.transientNetwork(WebViewClient.ERROR_TIMEOUT));
        assertFalse(MainActivity.transientNetwork(WebViewClient.ERROR_FAILED_SSL_HANDSHAKE));
        for (int code : new int[]{503,520,521,522,523,524}) assertTrue(MainActivity.transientHttp(code));
        for (int code : new int[]{401,403,404,429,519,525,526}) assertFalse(MainActivity.transientHttp(code));
        assertTrue(MainActivity.retryEntry(HOME));
        assertTrue(MainActivity.retryEntry(entry(false, false, null).toString()));
        assertTrue(MainActivity.retryEntry(entry(true, false, null).toString()));
        assertFalse(MainActivity.retryEntry(entry(false, true, null).toString()));
        assertFalse(MainActivity.retryEntry(ORIGIN + "/hermes-auth/mobile-handoff/consume?code=unused"));
        assertFalse(MainActivity.workspacePage(Uri.parse(HOME + "api/jobs")));
        assertFalse(MainActivity.workspacePage(Uri.parse("https://example.org/transcomic/")));
    }
}
