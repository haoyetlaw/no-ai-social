package app.human.social;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.util.Map;
import java.util.Set;
import org.junit.Test;

public class HumanAppTest {

    @Test
    public void keepsOnlyTheOriginOfAnAddress() {
        assertEquals("http://192.168.1.20:8080", HumanAppPlugin.toOrigin(" http://192.168.1.20:8080/login?x=1 "));
        assertEquals("https://human.example", HumanAppPlugin.toOrigin("HTTPS://Human.Example/"));
        assertEquals("http://[::1]:8080", HumanAppPlugin.toOrigin("http://[::1]:8080/"));
    }

    @Test
    public void refusesAnythingThatIsNotAWebAddress() {
        for (String bad : new String[] { null, "", "human.example", "javascript:alert(1)", "file:///etc/hosts", "ftp://human.example", "https://" }) {
            assertNull(bad, HumanAppPlugin.toOrigin(bad));
        }
    }

    /** The example from RFC 7636, appendix B. The server's test uses the same pair. */
    @Test
    public void challengeMatchesTheServer() {
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", SignInSecret.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
    }

    @Test
    public void secretsAreLongAndDifferent() {
        assertTrue(SignInSecret.create().matches("[A-Za-z0-9_-]{43}"));
        assertNotEquals(SignInSecret.create(), SignInSecret.create());
    }

    @Test
    public void knowsTheHomeNetwork() {
        for (String home : new String[] { "http://192.168.1.20:8080", "http://10.0.2.2:8080", "http://172.16.0.4", "http://169.254.1.1", "http://100.64.0.1", "http://[fd00::1]:8080" }) {
            assertTrue(home, HumanAppPlugin.isLocal(home));
        }
        for (String away : new String[] { null, "http://127.0.0.1:8080", "https://1.1.1.1", "http://172.32.0.1", "http://100.128.0.1" }) {
            assertFalse(away, HumanAppPlugin.isLocal(away));
        }
    }

    @Test
    public void takesSharedFilesOnlyFromOtherApps() {
        String us = "app.human.social";
        assertTrue(HumanPhonePlugin.allowedSource("content", "media", us));
        assertTrue(HumanPhonePlugin.allowedSource("content", "com.google.android.apps.photos.contentprovider", us));
        for (String ours : new String[] { "app.human.social.fileprovider", "10@app.human.social.fileprovider", "App.Human.Social.FileProvider", "" }) {
            assertFalse(ours, HumanPhonePlugin.allowedSource("content", ours, us));
        }
        assertFalse(HumanPhonePlugin.allowedSource("file", "", us));
        assertFalse(HumanPhonePlugin.allowedSource("content", null, us));
    }

    @Test
    public void joinsATitleAndItsLink() {
        assertEquals("A video\nhttps://example.com", HumanPhonePlugin.sharedText("A video", "https://example.com"));
        assertEquals("A video https://example.com", HumanPhonePlugin.sharedText("A video", "A video https://example.com"));
        assertEquals("Only a title", HumanPhonePlugin.sharedText(" Only a title ", null));
        assertEquals("", HumanPhonePlugin.sharedText(null, null));
    }

    @Test
    public void readsACallFromAPush() {
        Rings.Ring ring = RingMessagingService.ringFrom(Map.of("type", "call", "call", "c1", "name", "@ann", "video", "true", "group", "false"));
        assertEquals(R.string.ring_video, ring.incoming());
        assertEquals("", ring.decline());
        assertNull(RingMessagingService.ringFrom(Map.of("type", "call")));
    }

    @Test
    public void messagesNeedAPlainChatId() {
        String id = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        assertEquals(new Chats.Chat(id, "@ana", "Sent you a message"), RingMessagingService.chatFrom(Map.of("conversation", id, "title", "@ana", "body", "Sent you a message")));
        for (String bad : new String[] { "", "../../settings", id + "/x", id.substring(1) }) {
            assertNull(bad, RingMessagingService.chatFrom(Map.of("conversation", bad)));
        }
        assertNull(RingMessagingService.chatFrom(Map.of()));
    }

    @Test
    public void callsAreHeardWherePeopleExpect() {
        CallSound.Out ear = CallSound.Out.EARPIECE, speaker = CallSound.Out.SPEAKER, wired = CallSound.Out.WIRED, bluetooth = CallSound.Out.BLUETOOTH;
        assertEquals(ear, CallSound.choose(Set.of(ear, speaker), null, false));
        assertEquals(speaker, CallSound.choose(Set.of(ear, speaker), null, true));
        assertEquals(speaker, CallSound.choose(Set.of(ear, speaker), speaker, false));
        assertEquals(wired, CallSound.choose(Set.of(wired, speaker), null, true));
        assertEquals(bluetooth, CallSound.choose(Set.of(bluetooth, ear, speaker), null, false));
        // A tablet has no earpiece, and a picked headset can be gone.
        assertEquals(speaker, CallSound.choose(Set.of(speaker), null, false));
        assertEquals(ear, CallSound.choose(Set.of(ear, speaker), bluetooth, false));
        assertNull(CallSound.Out.of("somewhere"));
    }
}
