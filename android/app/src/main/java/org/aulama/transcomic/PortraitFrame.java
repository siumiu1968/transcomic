package org.aulama.transcomic;

import android.content.Context;
import android.view.Surface;
import android.widget.FrameLayout;

import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;

/** Keep a portrait viewport if a large-screen window manager ignores the manifest request. */
final class PortraitFrame extends FrameLayout {
    final FrameLayout content;
    private boolean rotate;

    public PortraitFrame(Context context) {
        super(context);
        setBackgroundColor(0xff0c0f16);
        content = new FrameLayout(context);
        addView(content);
        ViewCompat.setOnApplyWindowInsetsListener(this, (v, bars) -> {
            Insets safe = bars.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
    }

    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        int width = MeasureSpec.getSize(widthSpec);
        int height = MeasureSpec.getSize(heightSpec);
        setMeasuredDimension(width, height);
        // Never rotate a portrait window just because the keyboard has opened.
        rotate = width > height && getResources().getConfiguration().orientation ==
                android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        int w = Math.max(0, width - getPaddingLeft() - getPaddingRight());
        int h = Math.max(0, height - getPaddingTop() - getPaddingBottom());
        content.measure(MeasureSpec.makeMeasureSpec(rotate ? h : w, MeasureSpec.EXACTLY),
                MeasureSpec.makeMeasureSpec(rotate ? w : h, MeasureSpec.EXACTLY));
    }

    @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        int w = content.getMeasuredWidth();
        int h = content.getMeasuredHeight();
        int x = (getWidth() + getPaddingLeft() - getPaddingRight() - w) / 2;
        int y = (getHeight() + getPaddingTop() - getPaddingBottom() - h) / 2;
        content.layout(x, y, x + w, y + h);
        int orientation = getDisplay() == null ? Surface.ROTATION_0 : getDisplay().getRotation();
        content.setRotation(rotate ? (orientation == Surface.ROTATION_270 ? 90 : -90) : 0);
    }
}
