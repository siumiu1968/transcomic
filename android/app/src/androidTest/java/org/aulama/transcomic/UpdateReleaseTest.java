package org.aulama.transcomic;

import android.Manifest;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ProviderInfo;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;

import androidx.core.content.FileProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.io.FileInputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.math.BigInteger;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class UpdateReleaseTest {
    private static final String BASE = "https://aulama.org/transcomic-downloads/aulama-transcomic-";
    private static final String SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private final Context app = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final PackageManager pm = app.getPackageManager();

    private static JSONObject manifest(String name, long code, long bytes, String hash) throws JSONException {
        return new JSONObject().put("versionName", name).put("versionCode", code).put("size", bytes)
                .put("sha256", hash).put("url", BASE + name + ".apk")
                .put("notes", new JSONObject().put("zh-Hant", "改善閱讀體驗。"));
    }

    private static JSONObject valid() throws JSONException {
        return manifest("1.0.1", 2, 12345, SHA);
    }

    private static void reject(String key, Object value) throws Exception {
        String raw = valid().put(key, value).toString();
        try {
            UpdateRelease.parse(raw);
            fail("Accepted invalid " + key);
        } catch (JSONException expected) {
            // Invalid release data must fail before any network or package operation.
        }
    }

    @Test public void acceptsOnlyTheCanonicalVersionedApk() throws Exception {
        UpdateRelease release = UpdateRelease.parse(valid().toString());
        assertEquals("改善閱讀體驗。", release.notes);
        assertEquals(2L, release.code);
        assertEquals(new File(app.getCacheDir(), "updates/aulama-transcomic-1.0.1.apk"), release.file(app));
        String url = release.url;
        for (String invalid : new String[]{
                url.replace("https:", "http:"), url.replace("aulama.org", "aulama.org.example"),
                url.replace("aulama.org", "aulama.org@example.org"), url.replace("aulama.org", "aulama.org:444"),
                url.replace("/transcomic-downloads/", "/%2e%2e/"), url.replace("1.0.1", "2.0.0"),
                url + "?token=test", url + "#other", url + ".zip", "file:///cache/base.apk"
        }) reject("url", invalid);
    }

    @Test public void notesAreOptionalAndLaterExpires() throws Exception {
        JSONObject data = manifest("1.0.1", 3, 142, SHA.toUpperCase(Locale.ROOT));
        data.remove("notes");
        assertEquals("", UpdateRelease.parse(data.toString()).notes);
        assertTrue(UpdateManager.postponed(3, 3, 123, 124));
        assertFalse(UpdateManager.postponed(4, 3, 123, 124));
        assertFalse(UpdateManager.postponed(3, 3, 123, 123 + 86_400_000));
        assertFalse(UpdateManager.postponed(3, 3, 123, 99));
    }

    @Test public void rejectsMissingOversizedOrMistypedFields() throws Exception {
        for (String key : new String[]{"versionName", "versionCode", "size", "url", "sha256"}) {
            reject(key, null);
        }
        for (Object bad : new Object[]{0, -1, 2.5, true, "2", JSONObject.NULL}) {
            reject("size", bad);
            reject("versionCode", bad);
        }
        reject("size", 64 * 1024 * 1024 + 1);
        reject("versionCode", 1L + Integer.MAX_VALUE);
        reject("sha256", SHA.substring(1));
        reject("sha256", "z" + SHA.substring(1));
        reject("notes", new JSONObject().put("zh-Hant", true));
        char[] large = new char[32 * 1024];
        Arrays.fill(large, 'a');
        reject("notes", new JSONObject().put("zh-Hant", new String(large)));
        for (String bad : new String[]{"1.2", "../1.2.3", "1.2.3.apk", "1.2.3?x", "1.2.3/../4"}) {
            try {
                UpdateRelease.parse(manifest(bad, 2, 12345, SHA).toString());
                fail("Accepted an invalid version in a matching URL");
            } catch (JSONException expected) { }
        }
    }

    private static String digest(File apk) throws Exception {
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(apk)) {
            byte[] bytes = new byte[32 * 1024];
            for (int n; (n = input.read(bytes)) != -1; ) sha.update(bytes, 0, n);
        }
        return String.format(Locale.ROOT, "%064x", new BigInteger(1, sha.digest()));
    }

    private static void rejectApk(Context context, JSONObject metadata, File apk, String reason) throws Exception {
        UpdateRelease release = UpdateRelease.parse(metadata.toString());
        try {
            release.verify(context, apk);
            fail("Accepted invalid APK");
        } catch (SecurityException expected) {
            assertEquals(reason, expected.getMessage());
        }
    }

    @Test public void rejectsTamperingReinstallationAndMismatchedMetadata() throws Exception {
        PackageInfo current = pm.getPackageInfo(app.getPackageName(), 0);
        File apk = new File(app.getApplicationInfo().sourceDir);
        long code = UpdateRelease.versionCode(current);
        String hash = digest(apk);
        String name = current.versionName;
        rejectApk(app, manifest(name, code, apk.length() - 1, hash), apk, "Size mismatch");
        rejectApk(app, manifest(name, code, apk.length(), SHA), apk, "Hash mismatch");
        rejectApk(app, manifest(name, code, apk.length(), hash), apk, "Unexpected APK");
        rejectApk(app, manifest(name, code + 1, apk.length(), hash), apk, "Unexpected APK");
        rejectApk(app, manifest("99.99.99", code, apk.length(), hash), apk, "Unexpected APK");
        Context otherPackage = new ContextWrapper(app) {
            @Override public String getPackageName() { return "android"; }
        };
        rejectApk(otherPackage, manifest(name, code, apk.length(), hash), apk, "Unexpected APK");
    }

    @Test @SuppressWarnings("deprecation")
    public void signerIdentityMatchesInstalledApkButNotPlatformOrMissingSigner() throws Exception {
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = pm.getPackageInfo(app.getPackageName(), flags);
        PackageInfo archive = pm.getPackageArchiveInfo(app.getApplicationInfo().sourceDir, flags);
        assertNotNull(archive);
        // An installed APK cannot pass the newer-version guard. Exercise signer extraction separately.
        Method signers = UpdateRelease.class.getDeclaredMethod("signers", PackageInfo.class);
        signers.setAccessible(true);
        Object own = signers.invoke(null, installed);
        assertEquals(own, signers.invoke(null, archive));
        assertNotEquals(own, signers.invoke(null, pm.getPackageInfo("android", flags)));
        try {
            signers.invoke(null, new PackageInfo());
            fail("Accepted missing certificate");
        } catch (InvocationTargetException expected) {
            assertTrue(expected.getCause() instanceof SecurityException);
        }
    }

    @Test public void apkHandoffUsesPrivateProviderAndResolvesSystemInstallerWithoutLaunchingIt() throws Exception {
        String authority = app.getPackageName() + ".files";
        ProviderInfo provider = pm.resolveContentProvider(authority, 0);
        assertNotNull(provider);
        assertFalse(provider.exported);
        assertTrue(provider.grantUriPermissions);
        PackageInfo info = pm.getPackageInfo(app.getPackageName(), PackageManager.GET_PERMISSIONS);
        assertTrue(Arrays.asList(info.requestedPermissions).contains(Manifest.permission.REQUEST_INSTALL_PACKAGES));
        File file = UpdateRelease.parse(valid().toString()).file(app);
        Uri apk = FileProvider.getUriForFile(app, authority, file);
        assertEquals("content", apk.getScheme());
        assertEquals(authority, apk.getAuthority());
        try {
            FileProvider.getUriForFile(app, authority, new File(app.getCacheDir(), "outside.apk"));
            fail("FileProvider exposed unrelated cache files");
        } catch (IllegalArgumentException expected) { }

        Intent open = new Intent(Intent.ACTION_VIEW).setDataAndType(apk, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        int flags = PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY;
        for (ResolveInfo handler : pm.queryIntentActivities(open, flags)) {
            if (handler.activityInfo.exported) return;
        }
        fail("No system APK installer visible to the app");
    }
}
