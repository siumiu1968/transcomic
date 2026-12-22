package org.aulama.transcomic;

import android.graphics.Bitmap;
import android.os.CancellationSignal;
import android.os.OperationCanceledException;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.util.Arrays;
import java.util.UUID;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class StudioFilesTest {
    private File directory;
    private byte[] png;

    @Before public void setUp() {
        File cache = InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir();
        directory = new File(cache, "studio-test-" + UUID.randomUUID());
        assertTrue(directory.mkdir());
        Bitmap bitmap = Bitmap.createBitmap(3, 2, Bitmap.Config.ARGB_8888);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            assertTrue(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out));
            png = out.toByteArray();
        } finally {
            bitmap.recycle();
        }
    }

    @After public void tearDown() {
        assertTrue("A named sheet file was left in the cache", directory.delete());
    }

    @Test public void onlyAcceptsSupportedStillImages() {
        assertTrue(StudioFiles.accepted(new String[]{"image/png,image/jpeg", "image/webp"}));
        assertFalse(StudioFiles.accepted(null));
        assertFalse(StudioFiles.accepted(new String[]{}));
        for (String type : new String[]{null, "", "image/*", "image/svg+xml", "image/png,", "*/*"}) {
            assertFalse(StudioFiles.accepted(new String[]{"image/png", type}));
        }
    }

    @Test public void bytesAreUnlinkedBeforeReadingAndRewoundForThePicker() throws IOException {
        for (long length : new long[]{-1, png.length}) {
            ByteArrayInputStream source = new ByteArrayInputStream(png) {
                @Override public int read(byte[] block, int offset, int size) {
                    assertArrayEquals(new String[0], directory.list());
                    return super.read(block, offset, Math.min(size, 7));
                }
            };
            try (RandomAccessFile staged = StudioFiles.stage(directory, source, length, new CancellationSignal())) {
                assertArrayEquals(new String[0], directory.list());
                assertEquals(0, staged.getFilePointer());
                byte[] bytes = new byte[png.length];
                staged.readFully(bytes);
                assertArrayEquals(png, bytes);
                assertEquals(-1, staged.read());
            }
        }
    }

    @Test public void badOrIncompleteDownloadsNeverReachThePicker() {
        reject(new ByteArrayInputStream(png), 0);
        reject(new ByteArrayInputStream(png), 32L * 1024 * 1024 + 1);
        reject(new ByteArrayInputStream(png), png.length - 1);
        reject(new ByteArrayInputStream(png), png.length + 1);
        reject(new ByteArrayInputStream(Arrays.copyOf(png, png.length - 1)), -1);
        byte[] bad = png.clone();
        bad[0] ^= 1;
        reject(new ByteArrayInputStream(bad), -1);
        reject(new InputStream() {
            @Override public int read() throws IOException { throw new IOException("Offline"); }
        }, -1);
    }

    private void reject(InputStream source, long length) {
        try (RandomAccessFile ignored = StudioFiles.stage(directory, source, length, new CancellationSignal())) {
            fail("Accepted an invalid sheet");
        } catch (IOException expected) {
            assertArrayEquals(new String[0], directory.list());
        }
    }

    @Test public void cancellationWhileReceivingTheSheetLeavesNoFile() throws IOException {
        CancellationSignal signal = new CancellationSignal();
        ByteArrayInputStream source = new ByteArrayInputStream(png) {
            @Override public int read(byte[] block, int offset, int size) {
                if (available() < png.length) signal.cancel();
                return super.read(block, offset, Math.min(size, 8));
            }
        };
        try (RandomAccessFile ignored = StudioFiles.stage(directory, source, png.length, signal)) {
            fail("Accepted a cancelled download");
        } catch (OperationCanceledException expected) {
            assertArrayEquals(new String[0], directory.list());
        }
    }
}
