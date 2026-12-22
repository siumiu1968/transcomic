package org.aulama.transcomic;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.text.format.Formatter;

import androidx.core.content.FileProvider;

import org.json.JSONException;

import java.io.File;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/** Checks in the foreground only. Download and installation always follow a user's choice. */
public final class UpdateManager {
    private static final long INTERVAL = TimeUnit.HOURS.toMillis(6);
    private static final long RETURN_LIMIT = TimeUnit.MINUTES.toMillis(15);
    private static final String APK_TYPE = "application/vnd.android.package-archive";
    private final Activity activity;
    private final PackageInfo installed;
    private final SharedPreferences prefs;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Runnable timer = this::poll;
    private UpdatePrompt prompt;
    private Future<?> task;
    private Runnable deferred;
    private int generation;
    private long nextCheck;
    private boolean active, destroyed;

    public UpdateManager(Activity activity) {
        this.activity = activity;
        prefs = activity.getSharedPreferences("transcomic-updates", Activity.MODE_PRIVATE);
        try {
            installed = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        } catch (PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
        worker.execute(this::removeOldFiles);
    }

    public void onResume() {
        if (destroyed) return;
        active = true;
        if (deferred != null) {
            Runnable ready = deferred;
            deferred = null;
            ready.run();
        } else if (prefs.contains("pending")) {
            resumeInstall();
        }
        poll();
    }

    public void onPause() {
        active = false;
        main.removeCallbacks(timer);
    }

    public void onDestroy() {
        destroyed = true;
        onPause();
        cancelTask();
        worker.shutdownNow();
        if (prompt != null) prompt.dismiss();
    }

    private void poll() {
        main.removeCallbacks(timer);
        if (!active) return;
        long delay = nextCheck - SystemClock.elapsedRealtime();
        if (delay <= 0 && task == null && !showing()) {
            check(false);
            return;
        }
        main.postDelayed(timer, delay > 0 ? delay : 60_000);
    }

    public void checkNow() {
        if (active && !showing()) check(true);
    }

    private void check(boolean manual) {
        nextCheck = SystemClock.elapsedRealtime() + INTERVAL;
        main.removeCallbacks(timer);
        main.postDelayed(timer, INTERVAL);
        if (manual) busy("正在檢查更新", -1);
        submit(id -> {
            UpdateRelease release = UpdateRelease.latest();
            return () -> {
                if (release.code > UpdateRelease.versionCode(installed)) {
                    if (manual || !postponed(release.code, prefs.getLong("later", 0),
                            prefs.getLong("laterAt", 0), System.currentTimeMillis())) offer(release);
                } else if (manual) {
                    message("已是最新版本", "TransComic " + installed.versionName);
                }
            };
        }, () -> {
            nextCheck = SystemClock.elapsedRealtime() + TimeUnit.MINUTES.toMillis(5);
            poll();
            if (manual) retry("無法檢查更新", "請檢查網絡連線再試。");
        });
    }

    static boolean postponed(long code, long later, long at, long now) {
        return code == later && at > 0 && now >= at && now - at < TimeUnit.DAYS.toMillis(1);
    }

    void offer(UpdateRelease release) {
        if (!active || release.code <= UpdateRelease.versionCode(installed)) return;
        cancelTask();
        String size = Formatter.formatFileSize(activity, release.size);
        String summary = release.notes.isEmpty() ? size : release.notes + "\n\n下載大小 " + size;
        ui().show("更新至 " + release.name, summary, "更新", () -> prepare(release, false),
                "稍後", () -> prefs.edit().putLong("later", release.code)
                        .putLong("laterAt", System.currentTimeMillis()).apply());
    }

    private void prepare(UpdateRelease release, boolean returning) {
        File apk = release.file(activity);
        boolean download = !returning && !apk.isFile();
        busy(download ? "正在下載更新" : "正在驗證更新", download ? 0 : -1);
        submit(id -> {
            if (download) {
                release.download(activity, percent -> main.post(() -> {
                    if (id == generation && showing()) prompt.progress(percent);
                }));
                main.post(() -> {
                    if (id == generation && showing()) busy("正在驗證更新", -1);
                });
            }
            try {
                release.verify(activity, apk);
            } catch (Exception invalid) {
                if (!Thread.currentThread().isInterrupted()) apk.delete();
                return () -> retry("無法驗證更新", "更新檔不符或已失效，請重新下載。");
            }
            return () -> installOrAsk(release);
        }, () -> retry("無法下載更新", "請檢查網絡連線和儲存空間。"));
    }

    private void installOrAsk(UpdateRelease release) {
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            permission(release);
            return;
        }
        try {
            Uri content = FileProvider.getUriForFile(activity, activity.getPackageName() + ".files", release.file(activity));
            Intent view = new Intent(Intent.ACTION_VIEW).setDataAndType(content, APK_TYPE)
                    .putExtra(Intent.EXTRA_ORIGINATING_URI, Uri.parse(release.url))
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            int flags = PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY;
            for (ResolveInfo handler : activity.getPackageManager().queryIntentActivities(view, flags)) {
                if (!handler.activityInfo.exported) continue;
                view.setClassName(handler.activityInfo.packageName, handler.activityInfo.name);
                activity.startActivity(view);
                prompt.close();
                return;
            }
        } catch (RuntimeException unavailable) {
            // A device policy or manufacturer setting may prevent opening the system installer.
        }
        message("無法開啟安裝程式", "請確認裝置允許安裝 APK。");
    }

    private void permission(UpdateRelease release) {
        ui().show("允許安裝更新", "請在 Android 設定開啟「允許來自此來源」，再返回 TransComic 確認安裝。",
                "前往設定", () -> {
                    // Android can recreate the activity while the permission screen is open.
                    prefs.edit().putString("pending", release.json).putLong("since", System.currentTimeMillis()).apply();
                    try {
                        activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.fromParts("package", activity.getPackageName(), null)));
                        prompt.close();
                    } catch (RuntimeException unavailable) {
                        clearPending();
                        message("無法開啟設定", "請在 Android 設定的「安裝未知應用程式」中選擇 TransComic。");
                    }
                }, "取消", null);
    }

    private void resumeInstall() {
        String raw = prefs.getString("pending", "");
        long elapsed = System.currentTimeMillis() - prefs.getLong("since", 0);
        clearPending();
        if (elapsed < 0 || elapsed > RETURN_LIMIT) return;
        try {
            UpdateRelease release = UpdateRelease.parse(raw);
            if (release.code <= UpdateRelease.versionCode(installed)) return;
            if (activity.getPackageManager().canRequestPackageInstalls()) prepare(release, true);
            else message("尚未允許安裝", "可以繼續閱讀，稍後再按「檢查更新」完成安裝。");
        } catch (JSONException invalid) {
            retry("無法繼續安裝", "請重新檢查更新。");
        }
    }

    private void clearPending() {
        prefs.edit().remove("pending").remove("since").apply();
    }

    private interface Job {
        Runnable run(int id) throws Exception;
    }

    private void submit(Job job, Runnable failure) {
        cancelTask();
        int id = generation;
        task = worker.submit(() -> {
            Runnable result;
            try {
                result = job.run(id);
            } catch (Exception error) {
                result = failure;
            }
            Runnable finished = result;
            main.post(() -> {
                if (id != generation || destroyed) return;
                task = null;
                if (active && !activity.isFinishing()) finished.run();
                else deferred = finished;
            });
        });
    }

    private void cancelTask() {
        generation++;
        if (task != null) task.cancel(true);
        task = null;
        deferred = null;
    }

    private void removeOldFiles() {
        File[] files = new File(activity.getCacheDir(), "updates").listFiles();
        if (files == null) return;
        String installedFile = "aulama-transcomic-" + installed.versionName + ".apk";
        long yesterday = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1);
        for (File file : files) {
            String name = file.getName();
            if (name.equals(installedFile) || (file.lastModified() < yesterday
                    && (name.matches("pending-[0-9]+[.]part") || name.matches("aulama-transcomic-[0-9.]+[.]apk")))) {
                file.delete();
            }
        }
    }

    private UpdatePrompt ui() {
        if (prompt == null) prompt = new UpdatePrompt(activity);
        return prompt;
    }

    private boolean showing() {
        return prompt != null && prompt.isShowing();
    }

    private void busy(String title, int progress) {
        ui().show(title, null, null, null, "取消", this::cancelTask);
        prompt.progress(progress);
    }

    private void message(String title, String body) {
        ui().show(title, body, "關閉", null, null, null);
    }

    private void retry(String title, String body) {
        ui().show(title, body, "重試", () -> check(true), "取消", null);
    }
}
