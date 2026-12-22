package org.aulama.transcomic;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.os.Build;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Set;
import java.util.function.IntConsumer;

import javax.net.ssl.HttpsURLConnection;

/** A production release. Its URL and filename are derived from the version, never supplied by WebView. */
final class UpdateRelease {
    private static final String BASE = "https://aulama.org/transcomic-downloads/aulama-transcomic";
    private static final int MANIFEST_LIMIT = 32 * 1024;
    private static final int APK_LIMIT = 64 * 1024 * 1024;

    final String json;
    final String name;
    final long code;
    final long size;
    final String url;
    final String notes;
    private final String sha256;

    static UpdateRelease parse(String json) throws JSONException {
        return new UpdateRelease(json);
    }

    private UpdateRelease(String raw) throws JSONException {
        if (raw.length() > MANIFEST_LIMIT) throw new JSONException("Manifest too large");
        JSONObject item = new JSONObject(raw);
        json = raw;
        name = item.getString("versionName");
        code = positiveInteger(item.get("versionCode"), Integer.MAX_VALUE);
        size = positiveInteger(item.get("size"), APK_LIMIT);
        url = BASE + "-" + name + ".apk";
        sha256 = item.getString("sha256");
        Object note = item.has("notes") ? item.getJSONObject("notes").opt("zh-Hant") : null;
        if (!name.matches("[0-9]{1,8}([.][0-9]{1,8}){2}") || !url.equals(item.get("url"))
                || !sha256.matches("[0-9a-fA-F]{64}") || note != null && !(note instanceof String)) {
            throw new JSONException("Invalid release");
        }
        notes = note == null ? "" : ((String) note).trim();
    }

    private static long positiveInteger(Object value, long limit) throws JSONException {
        if (value instanceof Integer || value instanceof Long) {
            long number = ((Number) value).longValue();
            if (number > 0 && number <= limit) return number;
        }
        throw new JSONException("Invalid release number");
    }

    File file(Context context) {
        return new File(new File(context.getCacheDir(), "updates"), "aulama-transcomic-" + name + ".apk");
    }

    static UpdateRelease latest() throws IOException, JSONException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        fetch(BASE + ".json", out, MANIFEST_LIMIT, null);
        return parse(new String(out.toByteArray(), StandardCharsets.UTF_8));
    }

    void download(Context context, IntConsumer progress) throws IOException {
        File apk = file(context);
        File directory = apk.getParentFile();
        if (directory == null || (!directory.isDirectory() && !directory.mkdirs())) throw new IOException("Storage");
        File staging = File.createTempFile("pending-", ".part", directory);
        try {
            try (OutputStream out = new FileOutputStream(staging)) {
                fetch(url, out, size, progress);
            }
            if (Thread.currentThread().isInterrupted() || !staging.renameTo(apk)) throw new IOException("Storage");
        } finally {
            if (staging.exists()) staging.delete();
        }
    }

    /** No login, cookies or redirects. A missing Content-Length does not remove the transfer limit. */
    private static void fetch(String url, OutputStream out, long limit, IntConsumer progress) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(url).openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12_000);
            connection.setReadTimeout(20_000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept-Encoding", "identity");
            connection.setRequestProperty("Cache-Control", "no-cache");
            if (connection.getResponseCode() != 200 || connection.getContentLengthLong() > limit) {
                throw new IOException("Release unavailable");
            }
            try (InputStream input = connection.getInputStream()) {
                byte[] buffer = new byte[32 * 1024];
                long total = 0;
                int previous = -1;
                for (int n; (n = input.read(buffer)) != -1; ) {
                    if (Thread.currentThread().isInterrupted()) throw new IOException("Cancelled");
                    total += n;
                    if (total > limit) throw new IOException("Transfer too large");
                    out.write(buffer, 0, n);
                    int percent = (int) (100 * total / limit);
                    if (progress != null && percent != previous) progress.accept(percent);
                    previous = percent;
                }
            }
        } finally {
            connection.disconnect();
        }
    }

    @SuppressWarnings("deprecation")
    static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    /** Recheck the whole file, including when returning from the external permission screen. */
    @SuppressWarnings("deprecation")
    void verify(Context context, File apk) throws Exception {
        if (!apk.isFile() || apk.length() != size) throw new SecurityException("Size mismatch");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(apk)) {
            byte[] buffer = new byte[32 * 1024];
            for (int n; (n = input.read(buffer)) != -1; ) {
                if (Thread.currentThread().isInterrupted()) throw new IOException("Cancelled");
                digest.update(buffer, 0, n);
            }
        }
        if (!sha256.equalsIgnoreCase(hex(digest.digest()))) throw new SecurityException("Hash mismatch");

        PackageManager pm = context.getPackageManager();
        int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo current = pm.getPackageInfo(context.getPackageName(), flags);
        PackageInfo archive = pm.getPackageArchiveInfo(apk.getAbsolutePath(), flags);
        if (archive == null || !current.packageName.equals(archive.packageName)
                || !name.equals(archive.versionName) || code != versionCode(archive) || code <= versionCode(current)
                || archive.applicationInfo == null || archive.applicationInfo.minSdkVersion > Build.VERSION.SDK_INT
                || !signers(current).equals(signers(archive))) {
            throw new SecurityException("Unexpected APK");
        }
    }

    @SuppressWarnings("deprecation")
    private static Set<String> signers(PackageInfo info) throws NoSuchAlgorithmException {
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= 28) {
            if (info.signingInfo == null) throw new SecurityException("Missing signer");
            if (info.signingInfo.hasMultipleSigners()) {
                signatures = info.signingInfo.getApkContentsSigners();
            } else {
                Signature[] history = info.signingInfo.getSigningCertificateHistory();
                if (history == null || history.length == 0) throw new SecurityException("Missing signer");
                signatures = new Signature[]{history[history.length - 1]};
            }
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) throw new SecurityException("Missing signer");
        Set<String> result = new HashSet<>();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signature : signatures) result.add(hex(digest.digest(signature.toByteArray())));
        return result;
    }

    private static String hex(byte[] value) {
        StringBuilder out = new StringBuilder(value.length * 2);
        for (byte b : value) out.append(Character.forDigit((b >>> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return out.toString();
    }
}
