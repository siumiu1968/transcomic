package org.aulama.transcomic;

import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/** One foreground retry at a time. A network change may shorten our backoff, never the server's. */
final class EntryRecovery {
    private static final long[] DELAYS = {1_500, 3_000, 6_000, 12_000, 24_000, 30_000};
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ConnectivityManager connectivity;
    private final Runnable retry;
    private final Runnable wake = this::schedule;
    private ConnectivityManager.NetworkCallback watcher;
    private Network lastOnline;
    private boolean foreground, pending;
    private int step;
    private long retryAt, serverAt;

    EntryRecovery(ConnectivityManager connectivity, Runnable retry) {
        this.connectivity = connectivity;
        this.retry = retry;
    }

    static String header(Map<String, String> headers, String name) {
        if (headers != null) for (Map.Entry<String, String> value : headers.entrySet()) {
            if (name.equalsIgnoreCase(value.getKey())) return value.getValue();
        }
        return null;
    }

    static long retryAfter(String value, long now) {
        if (value == null) return -1;
        String text = value.trim();
        try {
            if (text.matches("[0-9]+")) return TimeUnit.SECONDS.toMillis(Long.parseLong(text));
            long date = ZonedDateTime.parse(text, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli();
            return Math.max(0, date - now);
        } catch (NumberFormatException | DateTimeParseException | ArithmeticException invalid) {
            return -1;
        }
    }

    void failed(long minimumDelay) {
        long now = SystemClock.elapsedRealtime();
        serverAt = now + Math.min(Long.MAX_VALUE - now, Math.max(0, minimumDelay));
        retryAt = Math.max(serverAt, now + DELAYS[step]);
        step = Math.min(step + 1, DELAYS.length - 1);
        lastOnline = onlineNetwork();
        pending = true;
        schedule();
    }

    void resume() {
        foreground = true;
        schedule();
    }

    void pause() {
        foreground = false;
        disarm();
    }

    void reset() {
        pending = false;
        step = 0;
        disarm();
    }

    private Network onlineNetwork() {
        if (connectivity == null) return null;
        Network network = connectivity.getActiveNetwork();
        if (network == null) return null;
        NetworkCapabilities caps = connectivity.getNetworkCapabilities(network);
        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) ? network : null;
    }

    private void schedule() {
        main.removeCallbacks(wake);
        if (!foreground || !pending) return;
        if (connectivity != null && watcher == null) {
            watcher = new ConnectivityManager.NetworkCallback() {
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    if (this == watcher) schedule();
                }

                @Override public void onLost(Network network) {
                    if (this == watcher) schedule();
                }
            };
            try {
                connectivity.registerDefaultNetworkCallback(watcher, main);
            } catch (RuntimeException unavailable) {
                // A timer still recovers when the OS cannot register another listener.
                watcher = null;
            }
        }
        Network current = onlineNetwork();
        if (current != null && !current.equals(lastOnline)) retryAt = serverAt;
        lastOnline = current;
        long remaining = retryAt - SystemClock.elapsedRealtime();
        if (connectivity != null && connectivity.getActiveNetwork() == null) {
            main.postDelayed(wake, DELAYS[DELAYS.length - 1]);
        } else if (remaining > 0) {
            main.postDelayed(wake, Math.min(remaining, TimeUnit.DAYS.toMillis(1)));
        } else {
            pending = false;
            disarm();
            retry.run();
        }
    }

    private void disarm() {
        main.removeCallbacks(wake);
        if (watcher != null) {
            connectivity.unregisterNetworkCallback(watcher);
            watcher = null;
        }
    }
}
