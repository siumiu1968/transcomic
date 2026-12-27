package org.aulama.transcomic;

import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.Collections;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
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

    private static WebResourceRequest request(String url, boolean main) {
        return new WebResourceRequest() {
            @Override public Uri getUrl() { return Uri.parse(url); }
            @Override public boolean isForMainFrame() { return main; }
            @Override public boolean isRedirect() { return false; }
            @Override public boolean hasGesture() { return false; }
            @Override public String getMethod() { return "GET"; }
            @Override public Map<String,String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    private void http(String url, int code, boolean main) {
        web.getWebViewClient().onReceivedHttpError(web, request(url, main),
                new WebResourceResponse("text/plain", "utf-8", code, "Test", Collections.emptyMap(), null));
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

    @Test public void onlyTransientFailuresAndSafeEntriesAreRetryable() {
        assertTrue(MainActivity.transientNetwork(WebViewClient.ERROR_CONNECT));
        assertTrue(MainActivity.transientNetwork(WebViewClient.ERROR_TIMEOUT));
        assertFalse(MainActivity.transientNetwork(WebViewClient.ERROR_FAILED_SSL_HANDSHAKE));
        assertTrue(MainActivity.transientHttp(503));
        for (int code : new int[]{401,403,404,429}) assertFalse(MainActivity.transientHttp(code));
        assertTrue(MainActivity.retryEntry(HOME));
        assertTrue(MainActivity.retryEntry(entry(false, false, null).toString()));
        assertTrue(MainActivity.retryEntry(entry(true, false, null).toString()));
        assertFalse(MainActivity.retryEntry(entry(false, true, null).toString()));
        assertFalse(MainActivity.retryEntry(ORIGIN + "/hermes-auth/mobile-handoff/consume?code=unused"));
        assertFalse(MainActivity.workspacePage(Uri.parse(HOME + "api/jobs")));
        assertFalse(MainActivity.workspacePage(Uri.parse("https://example.org/transcomic/")));
    }
}
