package org.aulama.transcomic;

import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Base64;

import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.browser.auth.AuthTabIntent;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsService;
import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleEventObserver;

import java.security.SecureRandom;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/** System browser sign-in for providers which do not permit embedded browser authentication. */
final class AccountFlow {
    static final String HOST = "aulama.org";
    static final String ORIGIN = "https://" + HOST;
    static final String HOME = ORIGIN + "/transcomic/";
    static final String CHECK = ORIGIN + "/transcomic-downloads/check";
    static final String RETURN = "/transcomic-downloads/return";
    private static final long MAX_AGE = 900_000;
    private static final String SAVED = "transcomic.auth";
    private static final String CHROME = "com.android.chrome";
    private final ComponentActivity activity;
    private final ActivityResultLauncher<Intent> launcher;
    private final Consumer<String> complete;
    private final SharedPreferences preferences;
    private final Bundle pending;
    private AlertDialog chooser;

    AccountFlow(ComponentActivity owner, Consumer<String> callback) {
        activity = owner;
        complete = callback;
        preferences = owner.getSharedPreferences("entry", Context.MODE_PRIVATE);
        // The OS may reclaim this activity while the browser is in front. Never save a returned code.
        var registry = owner.getSavedStateRegistry();
        pending = restore(registry.consumeRestoredStateForKey(SAVED), SystemClock.elapsedRealtime());
        registry.registerSavedStateProvider(SAVED, () -> new Bundle(pending));
        owner.getLifecycle().addObserver((LifecycleEventObserver) (source, event) -> {
            if (event == Lifecycle.Event.ON_DESTROY && chooser != null) chooser.dismiss();
        });
        launcher = AuthTabIntent.registerActivityResultLauncher(owner, result -> {
            if (pending.isEmpty()) return;
            Uri response = result.resultCode == AuthTabIntent.RESULT_OK ? result.resultUri : null;
            String code = consume(pending, response, SystemClock.elapsedRealtime());
            if (result.resultCode != AuthTabIntent.RESULT_CANCELED) complete.accept(code);
        });
    }

    static String begin(Bundle pending, long now) {
        byte[] nonce = new byte[32];
        new SecureRandom().nextBytes(nonce);
        String challenge = Base64.encodeToString(nonce, Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE);
        pending.clear();
        pending.putString("state", challenge);
        pending.putLong("started", now);
        return challenge;
    }

    static Bundle restore(Bundle saved, long now) {
        Bundle pending = new Bundle();
        if (saved == null) return pending;
        String challenge = saved.getString("state");
        long started = saved.getLong("started", -1);
        if (validChallenge(challenge) && started >= 0 && now >= started && now - started <= MAX_AGE) {
            pending.putString("state", challenge);
            pending.putLong("started", started);
        }
        return pending;
    }

    static String consume(Bundle pending, Uri response, long now) {
        String challenge = pending.getString("state");
        long started = pending.getLong("started", -1);
        pending.clear(); // A failed or cancelled result also ends this attempt.
        return started < 0 || now < started ? null : validate(response, challenge, now - started);
    }

    private static boolean validChallenge(String challenge) {
        return challenge != null && challenge.matches("[A-Za-z0-9_-]{43}");
    }

    static boolean internal(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) && HOST.equals(uri.getEncodedAuthority());
    }

    static String validate(Uri uri, String challenge, long elapsed) {
        if (!validChallenge(challenge) || elapsed < 0 || elapsed > MAX_AGE
                || !internal(uri) || !RETURN.equals(uri.getEncodedPath()) || uri.getEncodedQuery() != null) return null;
        String fragment = uri.getEncodedFragment();
        String prefix = "state=" + challenge + "&code=";
        if (fragment == null || !fragment.startsWith(prefix)) return null;
        String code = fragment.substring(prefix.length());
        return code.matches("[A-Za-z0-9_-]{54}") ? code : null;
    }

    static Uri entry(boolean register, boolean switchAccount, String challenge) {
        if (challenge != null && !validChallenge(challenge)) throw new IllegalArgumentException("Invalid sign-in state");
        String next = challenge == null ? "/transcomic/" : "/transcomic-downloads/signin.html#" + challenge;
        Uri.Builder url = Uri.parse(ORIGIN + (register ? "/register.html" : "/login.html")).buildUpon();
        if (!register && switchAccount) url.appendQueryParameter("switch", "1");
        return url.appendQueryParameter("next", next).build();
    }

    static String preferred(String defaultBrowser, String selected, Set<String> eligible) {
        if (defaultBrowser != null && eligible.contains(defaultBrowser)) return defaultBrowser;
        if (selected != null && eligible.contains(selected)) return selected;
        return eligible.contains(CHROME) ? CHROME : null;
    }

    private Map<String, String> browsers() {
        PackageManager pm = activity.getPackageManager();
        Map<String, String> available = new LinkedHashMap<>();
        Intent tabs = new Intent(CustomTabsService.ACTION_CUSTOM_TABS_CONNECTION)
                .addCategory(CustomTabsService.CATEGORY_AUTH_TAB);
        for (ResolveInfo result : pm.queryIntentServices(tabs, 0)) {
            ServiceInfo service = result.serviceInfo;
            if (service == null || !service.exported) continue;
            // An app handling only a specific site's links is not a browser.
            Intent browse = new Intent(Intent.ACTION_VIEW, Uri.parse("https://"))
                    .addCategory(Intent.CATEGORY_BROWSABLE).setPackage(service.packageName);
            ResolveInfo page = pm.resolveActivity(browse, PackageManager.MATCH_DEFAULT_ONLY);
            if (page == null || page.activityInfo == null || !page.activityInfo.exported) continue;
            available.put(service.packageName, pm.getApplicationLabel(service.applicationInfo).toString());
        }
        return available;
    }

    void launch(boolean register) {
        if (chooser != null || !restore(pending, SystemClock.elapsedRealtime()).isEmpty()) return;
        Map<String, String> available = browsers();
        String device = CustomTabsClient.getPackageName(activity, Collections.emptyList());
        String browser = preferred(device, preferences.getString("browser", null), available.keySet());
        if (browser != null) {
            launchIn(browser, register);
        } else if (available.isEmpty()) {
            complete.accept(null);
        } else {
            // Never pick a third-party provider just because it is the first result.
            String[] packages = available.keySet().toArray(new String[0]);
            String[] names = available.values().toArray(new String[0]);
            chooser = new AlertDialog.Builder(activity).setTitle("選擇登入用瀏覽器")
                    .setItems(names, (dialog, index) -> {
                        preferences.edit().putString("browser", packages[index]).apply();
                        launchIn(packages[index], register);
                    }).setNegativeButton("取消", null).create();
            chooser.setOnDismissListener(dialog -> chooser = null);
            chooser.show();
        }
    }

    private void launchIn(String browser, boolean register) {
        try {
            if (!CustomTabsClient.isAuthTabSupported(activity, browser)) {
                complete.accept(null);
                return;
            }
            String state = begin(pending, SystemClock.elapsedRealtime());
            // A regular browser session can redirect a new registration straight
            // back to the account that is already signed in on the device.
            AuthTabIntent intent = new AuthTabIntent.Builder()
                    .setEphemeralBrowsingEnabled(register).build();
            intent.intent.setPackage(browser);
            intent.launch(launcher, entry(register, true, state), HOST, RETURN);
        } catch (ActivityNotFoundException | SecurityException e) {
            pending.clear();
            complete.accept(null);
        }
    }
}
