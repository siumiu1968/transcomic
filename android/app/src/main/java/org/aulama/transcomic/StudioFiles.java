package org.aulama.transcomic;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.lifecycle.Lifecycle;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.URI;
import java.nio.ByteBuffer;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;

/** One user-selected Studio sheet at a time. No persistent file, URI or session. */
final class StudioFiles {
    private static final String PNG = "image/png";
    private static final String[] IMAGES = {PNG, "image/jpeg", "image/webp"};
    private static final int LIMIT = 32 * 1024 * 1024;
    private static final long TIMEOUT = TimeUnit.MINUTES.toMillis(5);
    private static final String EXPIRED = "選擇檔案已逾時，請再試。";
    private static final String READ_FAILED = "未能讀取譯圖，請確認檔案可用後再試。";
    private static final Pattern SOURCE = Pattern.compile(Pattern.quote(AccountFlow.HOME)
            + "api/premium/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/source");

    // Neither WebView callback identifies the requesting frame or gives a user-gesture flag.
    // Remember one trusted click in the top-level Studio dialog. No JavaScript-to-Java bridge.
    private static final String WATCH = """
            (() => {
              if (self !== top || window.__tcStudioClick) return;
              let click, bound;
              const sheet = () => document.querySelector('transcomic-workspace')?.shadowRoot
                ?.querySelector('dialog.studio[open][data-closing=false] .sheet-result .sheet-actions');
              document.addEventListener('click', e => {
                if (!e.isTrusted) return;
                click = null;
                const group = sheet(), link = group?.querySelector('a[download]');
                if (!link) return;
                const path = e.composedPath(), input = group.querySelector('input[type=file]');
                const save = path.includes(link);
                if (save || (input && (path.includes(input) || path.includes(group.querySelector('label.file'))))) {
                  click = {link, input, save, href:link.href, page:location.href, time:performance.now()};
                }
              }, true);
              Object.defineProperty(window, '__tcStudioClick', {value:(mode) => {
                if (mode === 'clear') { click = bound = null; return; }
                if (mode !== 'check') {
                  bound = click;
                  click = null;
                  if (bound && performance.now() - bound.time > 10000) bound = null;
                }
                const action = bound, group = sheet();
                if (!action || !group || action.page !== location.href || !action.link.isConnected ||
                    action.link.href !== action.href || !group.contains(action.link)) return null;
                if (!action.save && (!action.input?.isConnected || action.input.disabled ||
                    group.querySelector('input[type=file]') !== action.input)) return null;
                return (action.save ? 'S' : 'I') + action.href;
              }});
            })()
            """;

    private final ComponentActivity activity;
    private final ActivityResultLauncher<Intent> picker;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private WebView web;
    private boolean picking;
    private boolean expired;
    private Request active;
    private final Runnable timeout = () -> {
        if (active == null) return;
        expired = picking;
        finish(active, null, picking ? null : EXPIRED);
    };

    private static final class Request {
        final String page;
        final String source;
        final CancellationSignal cancel = new CancellationSignal();
        final long deadline = SystemClock.elapsedRealtime() + TIMEOUT;
        String expected;
        String session;
        RandomAccessFile image;
        ValueCallback<Uri[]> callback;
        Future<?> task;
        volatile HttpsURLConnection connection;

        Request(String page, String source, ValueCallback<Uri[]> callback) {
            this.page = page;
            this.source = source;
            this.callback = callback;
        }
    }

    StudioFiles(ComponentActivity activity) {
        this.activity = activity;
        picker = activity.registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), this::picked);
    }

    void attach(WebView view) {
        detach();
        if (view.getUrl() == null || !workspace(Uri.parse(view.getUrl()))) return;
        web = view;
        view.evaluateJavascript(WATCH, null);
        view.setDownloadListener((url, agent, disposition, mime, length) -> {
            if (url != null && SOURCE.matcher(url).matches() && length <= LIMIT) begin(view, url, null);
        });
        view.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView from, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (params.getMode() != FileChooserParams.MODE_OPEN || params.isCaptureEnabled()
                        || !accepted(params.getAcceptTypes())) return false;
                begin(from, null, callback);
                return true;
            }
        });
    }

    private static boolean workspace(Uri uri) {
        return AccountFlow.internal(uri) && "/transcomic/".equals(uri.getEncodedPath()) && uri.getEncodedFragment() == null;
    }

    static boolean accepted(String[] types) {
        if (types == null || types.length == 0) return false;
        for (String type : types) {
            if (type == null) return false;
            for (String part : type.split(",", -1)) if (!Arrays.asList(IMAGES).contains(part.trim())) return false;
        }
        return true;
    }

    private void begin(WebView view, String source, ValueCallback<Uri[]> callback) {
        String page = view.getUrl();
        Uri uri = Uri.parse(String.valueOf(page));
        String chapter = workspace(uri) ? uri.getQueryParameter("read") : null;
        if (web != view || active != null || picking || !view.isShown() || chapter == null
                || !chapter.matches("[1-9][0-9]{0,13}")) {
            if (callback != null) callback.onReceiveValue(null);
            return;
        }
        Request request = active = new Request(page, source, callback);
        main.postDelayed(timeout, TIMEOUT);
        view.evaluateJavascript("window.__tcStudioClick?.()", result -> {
            if (active != request) return;
            boolean save = source != null;
            if (!current(request) || result == null || !result.startsWith(save ? "\"S" : "\"I")
                    || !result.endsWith("\"") || !SOURCE.matcher(result.substring(2, result.length()-1)).matches()
                    || save && !result.equals("\"S" + source + "\"")) {
                finish(request, null, null);
                return;
            }
            request.expected = result;
            if (save) prepare(request, chapter);
            else choose(request, chapter);
        });
    }

    private void prepare(Request request, String chapter) {
        Toast.makeText(activity, "正在準備合圖…", Toast.LENGTH_SHORT).show();
        request.task = worker.submit(() -> {
            try {
                RandomAccessFile image = download(request);
                main.post(() -> {
                    if (active != request) {
                        close(image);
                        return;
                    }
                    request.image = image;
                    recheck(request, () -> choose(request, chapter));
                });
            } catch (IOException | RuntimeException failure) {
                main.post(() -> finish(request, null, "未能下載合圖，請檢查網絡連線後再試。"));
            }
        });
    }

    private void choose(Request request, String chapter) {
        if (!activity.getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) {
            finish(request, null, null);
            return;
        }
        boolean save = request.source != null;
        Intent intent = new Intent(save ? Intent.ACTION_CREATE_DOCUMENT : Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE).setType(save ? PNG : "image/*");
        if (save) intent.putExtra(Intent.EXTRA_TITLE, "TransComic-" + chapter + ".png");
        else intent.putExtra(Intent.EXTRA_MIME_TYPES, IMAGES.clone());
        try {
            picking = true;
            picker.launch(intent);
        } catch (RuntimeException unavailable) {
            picking = false;
            finish(request, null, "未能開啟檔案選擇器。");
        }
    }

    private boolean current(Request request) {
        return active == request && web != null && request.page.equals(web.getUrl());
    }

    // Selecting another Studio sheet does not change the chapter URL.
    private void recheck(Request request, Runnable valid) {
        if (!current(request)) {
            finish(request, null, null);
            return;
        }
        web.evaluateJavascript("window.__tcStudioClick?.('check')", result -> {
            if (!current(request) || !request.expected.equals(result)) finish(request, null, null);
            else if (SystemClock.elapsedRealtime() >= request.deadline) finish(request, null, EXPIRED);
            else valid.run();
        });
    }

    private void picked(ActivityResult result) {
        if (!picking) return;
        picking = false;
        if (expired) {
            expired = false;
            if (result.getResultCode() == Activity.RESULT_OK) Toast.makeText(activity, EXPIRED, Toast.LENGTH_SHORT).show();
            return;
        }
        Request request = active;
        if (request == null) return;
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (!current(request) || result.getResultCode() != Activity.RESULT_OK) {
            finish(request, null, null);
            return;
        }
        if (uri == null
                || !"content".equals(uri.getScheme()) || uri.getAuthority() == null
                || (activity.getPackageName() + ".files").equals(uri.getAuthority())
                || !DocumentsContract.isDocumentUri(activity, uri)) {
            finish(request, null, request.source == null ? READ_FAILED : "未能使用此儲存位置，請另選位置。");
            return;
        }
        if (SystemClock.elapsedRealtime() >= request.deadline) {
            finish(request, null, EXPIRED);
            return;
        }
        if (request.source != null) recheck(request, () -> transfer(request, uri));
        else transfer(request, uri);
    }

    private void transfer(Request request, Uri uri) {
        boolean save = request.source != null;
        request.task = worker.submit(() -> {
            try {
                if (save) {
                    save(request, uri);
                    main.post(() -> finish(request, null, "已儲存合圖"));
                } else {
                    checkImport(request, uri);
                    main.post(() -> recheck(request, () -> finish(request, new Uri[]{uri}, null)));
                }
            } catch (InvalidImage invalid) {
                main.post(() -> finish(request, null, invalid.getMessage()));
            } catch (IOException | RuntimeException failure) {
                main.post(() -> finish(request, null, save ? "未能儲存合圖，請再試。" : READ_FAILED));
            }
        });
    }

    private void finish(Request request, Uri[] files, String message) {
        if (active != request) return;
        boolean valid = current(request);
        active = null;
        release(request);
        if (web != null) web.evaluateJavascript("window.__tcStudioClick?.('clear')", null);
        if (valid && message != null) Toast.makeText(activity, message, Toast.LENGTH_SHORT).show();
        ValueCallback<Uri[]> callback = request.callback;
        request.callback = null;
        if (callback != null) callback.onReceiveValue(valid ? files : null);
    }

    private void checkImport(Request request, Uri uri) throws IOException {
        ContentResolver resolver = activity.getContentResolver();
        String mime = resolver.getType(uri);
        if (mime == null) throw new IOException();
        if (!Arrays.asList(IMAGES).contains(mime)) throw new InvalidImage();
        try (AssetFileDescriptor file = resolver.openAssetFileDescriptor(uri, "r", request.cancel)) {
            if (file == null) throw new IOException();
            try (InputStream in = file.createInputStream(); Image image = new Image(file.getLength())) {
                image.read(in, mime, file.getLength(), request.cancel, null);
            }
        }
    }

    private RandomAccessFile download(Request request) throws IOException {
        request.cancel.throwIfCanceled();
        String session = CookieManager.getInstance().getCookie(request.source);
        if (session == null || session.isEmpty()) throw new IOException();
        HttpsURLConnection connection = (HttpsURLConnection) URI.create(request.source).toURL().openConnection();
        request.connection = connection;
        RandomAccessFile image = null;
        try {
            request.cancel.throwIfCanceled();
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("Cookie", session);
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (connection.getResponseCode() != 200 || !PNG.equalsIgnoreCase(connection.getContentType())) throw new IOException();
            try (InputStream in = connection.getInputStream()) {
                image = stage(activity.getCacheDir(), in, connection.getContentLengthLong(), request.cancel);
            }
            if (!session.equals(CookieManager.getInstance().getCookie(request.source))) throw new IOException();
            request.session = session;
            return image;
        } catch (IOException | RuntimeException failure) {
            close(image);
            throw failure;
        } finally {
            connection.disconnect();
            request.connection = null;
        }
    }

    // Unlink the empty private file before writing any bytes. Only the open handle survives
    // until the picker returns, the request expires, the page closes or the process exits.
    static RandomAccessFile stage(File directory, InputStream in, long size, CancellationSignal cancel) throws IOException {
        cancel.throwIfCanceled();
        File empty = File.createTempFile("sheet-", ".part", directory);
        RandomAccessFile image = null;
        try {
            image = new RandomAccessFile(empty, "rw");
            if (!empty.delete()) throw new IOException();
            try (Image validator = new Image(-1)) {
                validator.read(in, PNG, size, cancel, image);
            }
            image.seek(0);
            return image;
        } catch (IOException | RuntimeException failure) {
            close(image);
            if (empty.exists()) empty.delete();
            throw failure;
        }
    }

    private void save(Request request, Uri destination) throws IOException {
        request.cancel.throwIfCanceled();
        if (!request.session.equals(CookieManager.getInstance().getCookie(request.source))) throw new IOException();
        try (AssetFileDescriptor file = activity.getContentResolver()
                .openAssetFileDescriptor(destination, "wt", request.cancel)) {
            if (file == null) throw new IOException();
            try (OutputStream out = file.createOutputStream()) {
                byte[] block = new byte[16384];
                for (int n; (n = request.image.read(block)) != -1; ) {
                    request.cancel.throwIfCanceled();
                    out.write(block, 0, n);
                }
            }
        }
    }

    private static final class InvalidImage extends IOException {
        InvalidImage() { super("請選擇有效的 PNG、JPEG 或 WebP 圖片。"); }
        InvalidImage(String message) { super(message); }
    }

    private static final class Image extends ByteArrayOutputStream {
        Image(long length) throws IOException {
            if (length > LIMIT) throw new InvalidImage("請選擇不超過 32 MB 的圖片。");
            if (length == 0) throw new InvalidImage();
            buf = new byte[length > 0 ? (int) length : 16384];
        }

        void read(InputStream in, String mime, long length, CancellationSignal cancel, RandomAccessFile target) throws IOException {
            if (length > LIMIT || length == 0) throw new InvalidImage();
            byte[] block = new byte[16384];
            int total = 0;
            for (int n; (n = in.read(block)) != -1; ) {
                cancel.throwIfCanceled();
                if (n > LIMIT - total) throw new InvalidImage("請選擇不超過 32 MB 的圖片。");
                total += n;
                if (length > 0 && total > length) throw new IOException();
                if (target != null) target.write(block, 0, n);
                else write(block, 0, n);
            }
            if (length > 0 && total != length) throw new IOException();
            if (PNG.equals(mime)) {
                if (total < 45) throw new InvalidImage();
                long start, end;
                if (target == null) {
                    ByteBuffer png = ByteBuffer.wrap(buf);
                    start = png.getLong(0);
                    end = png.getLong(total - 8);
                } else {
                    target.seek(0);
                    start = target.readLong();
                    target.seek(total - 8);
                    end = target.readLong();
                }
                if (start != 0x89504e470d0a1a0aL || end != 0x49454e44ae426082L) throw new InvalidImage();
            }
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            if (target == null) BitmapFactory.decodeByteArray(buf, 0, count, bounds);
            else {
                target.seek(0);
                BitmapFactory.decodeFileDescriptor(target.getFD(), null, bounds);
            }
            if (!mime.equals(bounds.outMimeType) || bounds.outWidth < 1 || bounds.outHeight < 1) throw new InvalidImage();
            if ((long) bounds.outWidth * bounds.outHeight > 8_294_400L)
                throw new InvalidImage("圖片像素過多，請按合圖原有尺寸匯出。");
        }

        @Override public void close() { Arrays.fill(buf, (byte) 0); }
    }

    private static void close(RandomAccessFile image) {
        if (image == null) return;
        try { image.close(); } catch (IOException ignored) { }
    }

    private void release(Request request) {
        main.removeCallbacks(timeout);
        request.cancel.cancel();
        if (request.task != null) request.task.cancel(true);
        HttpsURLConnection connection = request.connection;
        if (connection != null) connection.disconnect();
        close(request.image);
    }

    void detach() {
        Request old = active;
        active = null;
        expired = false;
        if (web != null) {
            web.setDownloadListener(null);
            web.setWebChromeClient(null);
            web = null;
        }
        // Keep the picker reserved until its result returns, even if a new account opens.
        if (old != null) {
            release(old);
            ValueCallback<Uri[]> callback = old.callback;
            old.callback = null;
            if (callback != null) callback.onReceiveValue(null);
        }
    }

    void destroy() {
        detach();
        worker.shutdownNow();
    }
}
