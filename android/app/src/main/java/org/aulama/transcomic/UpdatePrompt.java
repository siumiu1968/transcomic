package org.aulama.transcomic;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.animation.DecelerateInterpolator;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** One native dialog for the user-initiated update flow, independent of the page being read. */
final class UpdatePrompt {
    private static final int INK = 0xFF0C0F16, PANEL = 0xFF1A1E28, TEXT = 0xFFF4F6FC, GOLD = 0xFFFFD338;
    private final Activity activity;
    private final Dialog dialog;
    private final ScrollView scroll;
    private final TextView heading, body;
    private final Button back, accept;
    private final ProgressBar bar;
    private boolean closing;

    UpdatePrompt(Activity activity) {
        this.activity = activity;
        dialog = new Dialog(activity, android.R.style.Theme_Material_Dialog_NoActionBar);
        Window window = dialog.getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        window.setWindowAnimations(0);
        window.setDimAmount(.58f);

        scroll = new ScrollView(activity);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setDefaultFocusHighlightEnabled(false);
        StateListDrawable surface = new StateListDrawable();
        surface.addState(new int[]{android.R.attr.state_focused}, shape(PANEL, 24, GOLD));
        surface.addState(new int[]{}, shape(PANEL, 24, 0));
        scroll.setBackground(surface);
        LinearLayout panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(dp(24), dp(24), dp(24), dp(20));
        scroll.addView(panel, MATCH_PARENT, WRAP_CONTENT);
        dialog.setContentView(scroll);

        heading = new TextView(activity);
        heading.setTextSize(21);
        heading.setTextColor(TEXT);
        heading.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        heading.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        panel.addView(heading, MATCH_PARENT, WRAP_CONTENT);
        body = new TextView(activity);
        body.setTextSize(16);
        body.setTextColor(0xFFCDD2DF);
        body.setLineSpacing(dp(3), 1);
        body.setPadding(0, dp(10), 0, 0);
        panel.addView(body, MATCH_PARENT, WRAP_CONTENT);

        bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        bar.setProgressTintList(ColorStateList.valueOf(GOLD));
        bar.setIndeterminateTintList(ColorStateList.valueOf(GOLD));
        bar.setProgressBackgroundTintList(ColorStateList.valueOf(0xFF383E4B));
        bar.setMax(100);
        LinearLayout.LayoutParams progressLayout = new LinearLayout.LayoutParams(MATCH_PARENT, dp(12));
        progressLayout.topMargin = dp(14);
        panel.addView(bar, progressLayout);

        LinearLayout actions = new LinearLayout(activity);
        actions.setGravity(Gravity.CENTER_VERTICAL);
        actions.setPadding(0, dp(22), 0, 0);
        panel.addView(actions, MATCH_PARENT, WRAP_CONTENT);
        back = button(false);
        accept = button(true);
        actions.addView(back, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
        actions.addView(accept, new LinearLayout.LayoutParams(0, WRAP_CONTENT, 1));
    }

    void show(String title, String message, String confirm, Runnable action, String cancel, Runnable onCancel) {
        scroll.scrollTo(0, 0);
        heading.setText(title);
        body.setText(message);
        body.setVisibility(message == null || message.isEmpty() ? View.GONE : View.VISIBLE);
        bar.setVisibility(View.GONE);
        back.setVisibility(cancel == null ? View.GONE : View.VISIBLE);
        back.setText(cancel);
        back.setOnClickListener(v -> {
            if (!isShowing()) return;
            close();
            if (onCancel != null) onCancel.run();
        });
        dialog.setOnCancelListener(d -> { if (onCancel != null) onCancel.run(); });
        accept.setVisibility(confirm == null ? View.GONE : View.VISIBLE);
        accept.setText(confirm);
        accept.setOnClickListener(v -> {
            if (!isShowing()) return;
            if (action != null) action.run();
            else close();
        });
        ((LinearLayout.LayoutParams) accept.getLayoutParams()).leftMargin = cancel == null ? 0 : dp(10);
        if (isShowing()) return;
        closing = false;
        View root = dialog.getWindow().getDecorView();
        root.animate().cancel();
        int width = activity.getWindow().getDecorView().getWidth();
        if (width == 0) width = activity.getResources().getDisplayMetrics().widthPixels;
        dialog.getWindow().setLayout(Math.min(dp(420), width - dp(40)), WRAP_CONTENT);
        dialog.show();
        root.setAlpha(0);
        root.setTranslationY(dp(12));
        root.animate().alpha(1).translationY(0).setDuration(190).setInterpolator(new DecelerateInterpolator()).start();
    }

    void progress(int percent) {
        bar.setVisibility(View.VISIBLE);
        bar.setIndeterminate(percent < 0);
        if (percent >= 0) bar.setProgress(percent, percent > 0);
    }

    boolean isShowing() {
        return dialog.isShowing() && !closing;
    }

    void close() {
        if (!isShowing()) return;
        if (!ValueAnimator.areAnimatorsEnabled()) {
            dismiss();
            return;
        }
        closing = true;
        dialog.getWindow().getDecorView().animate().alpha(0).translationY(dp(8)).setDuration(130)
                .withEndAction(dialog::dismiss).start();
    }

    void dismiss() {
        dialog.getWindow().getDecorView().animate().cancel();
        dialog.dismiss();
    }

    private Button button(boolean primary) {
        Button button = new Button(activity, null, 0);
        button.setTextSize(16);
        button.setTextColor(primary ? INK : TEXT);
        button.setGravity(Gravity.CENTER);
        button.setPadding(dp(10), dp(10), dp(10), dp(10));
        button.setMinimumHeight(dp(48));
        button.setFocusable(true);
        button.setDefaultFocusHighlightEnabled(false);
        StateListDrawable surface = new StateListDrawable();
        surface.addState(new int[]{android.R.attr.state_pressed}, shape(primary ? 0xFFE2B51B : 0xFF404654, 14, 0));
        surface.addState(new int[]{android.R.attr.state_focused}, shape(primary ? TEXT : INK, 14, GOLD));
        surface.addState(new int[]{}, shape(primary ? GOLD : 0xFF2B303C, 14, 0));
        button.setBackground(surface);
        Welcome.animatePress(button);
        return button;
    }

    private GradientDrawable shape(int color, int radius, int outline) {
        GradientDrawable box = new GradientDrawable();
        box.setColor(color);
        box.setCornerRadius(dp(radius));
        if (outline != 0) box.setStroke(dp(2), outline);
        return box;
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }
}
