package org.aulama.transcomic;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.StateListAnimator;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Matrix;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.os.Build;
import android.os.SystemClock;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.animation.PathInterpolator;
import android.widget.Button;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** Native entry and recovery views, available before the first page loads. */
final class Welcome extends ScrollView {
    private static final int INK = 0xFF0C0F16, GOLD = 0xFFFFD338, TEXT = 0xFFF4F6FC, MUTED = 0xFFB3BBCD;
    private static final int PRIMARY = 0, SECONDARY = 1, LINK = 2;
    private static final PathInterpolator EASE = new PathInterpolator(.2f, .8f, .25f, 1f);
    private final LinearLayout content, actions;
    private final TextView brand;
    private final ImageView logo;
    private View art;
    private Button previous;
    private long blockedUntil;

    static View home(Activity a, Runnable login, Runnable register, Runnable checkUpdate) {
        Welcome screen = new Welcome(a);
        screen.art = screen.illustration();
        screen.content.addView(screen.art, new LinearLayout.LayoutParams(MATCH_PARENT, 0));
        screen.controls("使用 Aulama ID 登入", login, "註冊 Aulama ID", register);
        screen.footer(a, checkUpdate);
        return screen;
    }

    static View connecting(Activity a, String message, Runnable back) {
        Welcome screen = new Welcome(a);
        TextView status = screen.label(message, 17, TEXT);
        status.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        screen.content.addView(status, screen.row(24));
        screen.actions.addView(screen.button("返回", SECONDARY, back), screen.row(0));
        screen.content.addView(screen.actions, screen.row(28));
        return screen;
    }

    static View error(Activity a, boolean forbidden, Runnable retry, Runnable changeAccount) {
        Welcome screen = new Welcome(a);
        TextView title = screen.label(forbidden ? "此帳戶未獲授權" : "暫時無法連線", 23, TEXT);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        screen.content.addView(title, screen.row(36));
        String message = forbidden ? "請切換至可使用 TransComic 的 Aulama ID。" : "請檢查網絡連線，然後再試。";
        screen.content.addView(screen.label(message, 16, MUTED), screen.row(10));
        if (forbidden) screen.controls("切換帳戶", changeAccount, "重試", retry);
        else screen.controls("重新連線", retry, "切換帳戶", changeAccount);
        return screen;
    }

    static void enter(View view) {
        if (!(view instanceof Welcome) || !ValueAnimator.areAnimatorsEnabled()) return;
        LinearLayout content = ((Welcome) view).content;
        for (int i = 0; i < content.getChildCount(); i++) {
            View item = content.getChildAt(i);
            item.animate().cancel();
            item.setAlpha(0);
            item.setTranslationY(14 * view.getResources().getDisplayMetrics().density);
            item.animate().alpha(1).translationY(0).setInterpolator(EASE)
                    .setStartDelay(i * 42L).setDuration(320).start();
        }
    }

    public Welcome(Context a) {
        super(a);
        setBackgroundColor(INK);
        setFillViewport(true);
        setVerticalScrollBarEnabled(false);
        setOverScrollMode(OVER_SCROLL_NEVER);
        setFocusable(false);
        content = new LinearLayout(a);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setGravity(Gravity.CENTER);
        content.setClipChildren(false);
        content.setClipToPadding(false);
        addView(content, MATCH_PARENT, WRAP_CONTENT);

        LinearLayout header = new LinearLayout(a);
        header.setGravity(Gravity.CENTER);
        logo = new ImageView(a);
        logo.setImageResource(R.drawable.tc_logo);
        logo.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        header.addView(logo, dp(48), dp(48));
        brand = label("TransComic", 34, TEXT);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        brand.setLetterSpacing(-.04f);
        brand.setPadding(dp(10), 0, 0, 0);
        brand.setSingleLine(true);
        if (Build.VERSION.SDK_INT >= 28) brand.setAccessibilityHeading(true);
        header.addView(brand, WRAP_CONTENT, WRAP_CONTENT);
        content.addView(header, row(0));
        actions = new LinearLayout(a);
        actions.setOrientation(LinearLayout.VERTICAL);
        actions.setClipChildren(false);
    }

    private View illustration() {
        ImageView hero = new ImageView(getContext());
        hero.setBackground(surface(GOLD, 24, 0));
        hero.setClipToOutline(true);
        hero.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        hero.setScaleType(ImageView.ScaleType.MATRIX);
        hero.setImageResource(R.drawable.tc_reading);
        hero.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
            float w = hero.getDrawable().getIntrinsicWidth(), h = hero.getDrawable().getIntrinsicHeight();
            float width = r - l, height = b - t;
            float scale = Math.max(width / w, height / h);
            // The face and open book sit together two thirds across the original wide banner.
            float x = Math.max(width - w * scale, Math.min(0, width * .5f - w * scale * .665f));
            Matrix crop = new Matrix();
            crop.setScale(scale, scale);
            crop.postTranslate(x, (height - h * scale) * .5f);
            hero.setImageMatrix(crop);
        });
        return hero;
    }

    private void controls(String first, Runnable primary, String second, Runnable secondary) {
        actions.addView(button(first, PRIMARY, primary), row(0));
        actions.addView(button(second, SECONDARY, secondary), row(12));
        content.addView(actions, row(28));
    }

    private void footer(Activity activity, Runnable checkUpdate) {
        LinearLayout footer = new LinearLayout(activity);
        footer.setGravity(Gravity.CENTER);
        footer.setClipChildren(false);
        try {
            String version = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName;
            if (version != null) {
                TextView text = label("v" + version, 14, MUTED);
                text.setPadding(dp(12), 0, dp(4), 0);
                footer.addView(text, WRAP_CONTENT, WRAP_CONTENT);
            }
        } catch (PackageManager.NameNotFoundException ignored) { }
        footer.addView(button("檢查更新", LINK, checkUpdate), WRAP_CONTENT, WRAP_CONTENT);
        content.addView(footer, row(12));
    }

    private TextView label(String value, int size, int color) {
        TextView text = new TextView(getContext());
        text.setText(value);
        text.setTextSize(size);
        text.setTextColor(color);
        text.setGravity(Gravity.CENTER);
        return text;
    }

    private Button button(String text, int style, Runnable action) {
        Button button = new Button(getContext(), null, 0);
        boolean primary = style == PRIMARY, link = style == LINK;
        button.setId(generateViewId());
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(link ? 14 : 17);
        button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        button.setGravity(Gravity.CENTER);
        button.setTextColor(primary ? INK : TEXT);
        button.setMinimumHeight(dp(link ? 48 : 56));
        button.setPadding(dp(12), dp(10), dp(12), dp(10));
        button.setFocusable(true);
        button.setDefaultFocusHighlightEnabled(false);
        if (previous != null) {
            previous.setNextFocusDownId(button.getId());
            previous.setNextFocusForwardId(button.getId());
            button.setNextFocusUpId(previous.getId());
        }
        previous = button;

        int radius = link ? 12 : 17;
        StateListDrawable background = new StateListDrawable();
        background.addState(new int[]{android.R.attr.state_pressed}, surface(primary ? 0xFFEABB25 : 0xFF383F50, radius, 0));
        background.addState(new int[]{android.R.attr.state_focused}, surface(primary ? TEXT : 0xFF292F3D, radius, GOLD));
        background.addState(new int[]{android.R.attr.state_hovered}, surface(primary ? 0xFFFFDF70 : 0xFF2B3040, radius, 0));
        background.addState(new int[]{}, surface(primary ? GOLD : link ? 0 : 0xFF1D222E, radius, 0));
        button.setBackground(background);
        animatePress(button);
        button.setOnClickListener(v -> {
            long now = SystemClock.elapsedRealtime();
            if (now < blockedUntil) return;
            blockedUntil = now + 400;
            action.run();
        });
        return button;
    }

    static void animatePress(Button button) {
        StateListAnimator states = new StateListAnimator();
        states.addState(new int[]{android.R.attr.state_pressed}, scale(.97f, 90));
        states.addState(new int[]{android.R.attr.state_focused}, scale(1.012f, 150));
        states.addState(new int[]{}, scale(1, 190));
        button.setStateListAnimator(states);
    }

    private static ObjectAnimator scale(float size, int duration) {
        ObjectAnimator motion = ObjectAnimator.ofPropertyValuesHolder((Object)null,
                PropertyValuesHolder.ofFloat(View.SCALE_X, size), PropertyValuesHolder.ofFloat(View.SCALE_Y, size));
        motion.setInterpolator(EASE);
        motion.setDuration(duration);
        return motion;
    }

    private GradientDrawable surface(int color, int radius, int border) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(dp(radius));
        if (border != 0) drawable.setStroke(dp(2), border);
        return drawable;
    }

    private LinearLayout.LayoutParams row(int gap) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT);
        params.topMargin = dp(gap);
        return params;
    }

    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        int w = MeasureSpec.getSize(widthSpec), h = MeasureSpec.getSize(heightSpec);
        boolean compact = h < dp(640), tablet = w >= dp(600);
        int margin = Math.max(w < dp(360) ? dp(20) : dp(24), (w - dp(696)) / 2);
        int inner = Math.max(0, w - margin * 2);
        content.setPadding(margin, dp(16), margin, dp(16));
        int mark = dp(tablet ? 60 : compact ? 42 : 48);
        logo.getLayoutParams().width = logo.getLayoutParams().height = mark;
        float title = Math.min(dp(tablet ? 43 : 35), Math.max(dp(16), (inner - mark - dp(12)) / 5.7f));
        brand.setTextSize(TypedValue.COMPLEX_UNIT_PX, title);
        if (art != null) {
            LinearLayout.LayoutParams p = (LinearLayout.LayoutParams) art.getLayoutParams();
            p.topMargin = dp(compact ? 18 : tablet ? 36 : 26);
            p.height = Math.max(inner / 3, Math.min(dp(540), Math.min((int) (inner * .96f), (int) (h * .48f))));
        }
        LinearLayout.LayoutParams buttons = (LinearLayout.LayoutParams) actions.getLayoutParams();
        buttons.topMargin = dp(compact ? 20 : tablet ? 36 : 28);
        buttons.width = Math.min(dp(460), inner);
        super.onMeasure(widthSpec, heightSpec);

        // Give the actions room first on short screens. Keep scrolling for larger text sizes.
        int overflow = content.getMeasuredHeight() - getMeasuredHeight();
        if (art != null && overflow > 0 && art.getMeasuredHeight() > inner / 3) {
            art.getLayoutParams().height = Math.max(inner / 3, art.getMeasuredHeight() - overflow);
            art.forceLayout();
            content.forceLayout();
            super.onMeasure(widthSpec, heightSpec);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
