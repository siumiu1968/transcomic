package org.aulama.transcomic;

import android.net.Uri;
import android.os.Bundle;

import androidx.test.ext.junit.runners.AndroidJUnit4;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class AccountFlowTest {
    private static final String CALLBACK = "https://aulama.org/transcomic-downloads/return";
    private static final String STATE = "abcdefghijklmnopqrstuvwxyz0123456789ABCDE_-";
    private static final String CODE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";

    private static Uri response(String state) {
        return Uri.parse(CALLBACK + "#state=" + state + "&code=" + CODE);
    }

    @Test public void loginAndRegistrationStayOnTheFirstPartySite() {
        Uri login = AccountFlow.entry(false, false, null);
        assertEquals("https://aulama.org/login.html?next=%2Ftranscomic%2F", login.toString());
        Uri switched = AccountFlow.entry(false, true, STATE);
        assertEquals("1", switched.getQueryParameter("switch"));
        assertEquals("/transcomic-downloads/signin.html#" + STATE, switched.getQueryParameter("next"));
        assertNull(switched.getFragment());
        Uri register = AccountFlow.entry(true, true, STATE);
        assertTrue(AccountFlow.internal(register));
        assertEquals("/register.html", register.getPath());
        assertNull(register.getQueryParameter("switch"));
        assertEquals(switched.getQueryParameter("next"), register.getQueryParameter("next"));
        for (String bad : new String[]{"", STATE.substring(1), STATE + "x", STATE.substring(1) + "&"}) {
            try {
                AccountFlow.entry(false, true, bad);
                fail("Accepted malformed sign-in state");
            } catch (IllegalArgumentException expected) { }
        }
    }

    @Test public void restoresOnlyThePendingChallengeAndConsumesItOnce() {
        Bundle original = new Bundle();
        String state = AccountFlow.begin(original, 100);
        assertTrue(state.matches("[a-zA-Z0-9_-]{43}"));
        Bundle saved = new Bundle(original);
        saved.putString("code", CODE);
        Bundle restored = AccountFlow.restore(saved, 350);
        assertEquals(2, restored.size());
        assertFalse(restored.containsKey("code"));
        assertEquals(CODE, AccountFlow.consume(restored, response(state), 351));
        assertTrue(restored.isEmpty());
        assertNull(AccountFlow.consume(restored, response(state), 352));
        assertTrue(AccountFlow.restore(restored, 353).isEmpty());
    }

    @Test public void wrongOrCancelledResultEndsTheAttempt() {
        Bundle attempt = new Bundle();
        String first = AccountFlow.begin(attempt, 100);
        String second = AccountFlow.begin(attempt, 200);
        assertNotEquals(first, second);
        assertNull(AccountFlow.consume(attempt, response(first), 201));
        assertNull(AccountFlow.consume(attempt, response(second), 202));
        String third = AccountFlow.begin(attempt, 300);
        assertNull(AccountFlow.consume(attempt, null, 301));
        assertNull(AccountFlow.consume(attempt, response(third), 302));
    }

    @Test public void recoveryNeverExtendsTheOriginalTimeLimit() {
        Bundle saved = new Bundle();
        String state = AccountFlow.begin(saved, 100);
        assertTrue(AccountFlow.restore(null, 100).isEmpty());
        assertTrue(AccountFlow.restore(saved, 99).isEmpty());
        assertTrue(AccountFlow.restore(saved, 900_101).isEmpty());
        assertEquals(CODE, AccountFlow.consume(AccountFlow.restore(saved, 900_099), response(state), 900_100));
        assertNull(AccountFlow.consume(AccountFlow.restore(saved, 900_099), response(state), 900_101));
        assertNull(AccountFlow.validate(response(state), state, -1));
        saved.remove("started");
        assertTrue(AccountFlow.restore(saved, 101).isEmpty());
        saved.putLong("started", 100);
        saved.putString("state", "invalid");
        assertTrue(AccountFlow.restore(saved, 101).isEmpty());
    }

    @Test public void acceptsOnlyExactHttpsPathAndBoundFragment() {
        String url = response(STATE).toString();
        assertEquals(CODE, AccountFlow.validate(Uri.parse(url), STATE, 0));
        assertNull(AccountFlow.validate(null, STATE, 0));
        assertNull(AccountFlow.validate(Uri.parse(url), null, 0));
        for (String bad : new String[]{
                url.replace("https:", "http:"), url.replace("aulama.org", "aulama.org.example"),
                url.replace("aulama.org", "user@aulama.org"), url.replace("aulama.org", "aulama.org:443"),
                url.replace("return#", "return/#"), url.replace("return#", "%72eturn#"),
                url.replace("#", "?x=1#"), url.replace("#", "?"), url.replace("&code=", "&other=1&code="),
                url.replace(STATE, STATE.substring(1)), url.replace("state=", "state=%20"),
                url.substring(0, url.length() - 1), url + "=", url + "&code=" + CODE,
                CALLBACK + "#code=" + CODE + "&state=" + STATE
        }) assertNull(AccountFlow.validate(Uri.parse(bad), STATE, 1));
    }

    @Test public void trustsOnlyAnEligibleDefaultExplicitChoiceOrStableChrome() {
        String chrome = "com.android.chrome";
        Set<String> capable = new HashSet<>(Arrays.asList("default", "chosen", "other", chrome));
        assertEquals("default", AccountFlow.preferred("default", "chosen", capable));
        capable.remove("default");
        assertEquals("chosen", AccountFlow.preferred("default", "chosen", capable));
        capable.remove("chosen");
        assertEquals(chrome, AccountFlow.preferred(null, "chosen", capable));
        capable.remove(chrome);
        assertNull(AccountFlow.preferred("default", null, capable));
        assertEquals("other", AccountFlow.preferred(null, "other", capable));
        capable.clear();
        assertNull(AccountFlow.preferred(null, "other", capable));
    }
}
