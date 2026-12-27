package app.human.social;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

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
}
