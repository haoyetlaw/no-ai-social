package app.human.social;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;

/**
 * The secret behind signing in through the browser (PKCE, RFC 7636). The app keeps the secret and
 * shows the browser only its hash, so the one-time code the browser brings back is useless to
 * anything else on the phone. The server's half is api/src/routes/app_signin.rs.
 */
final class SignInSecret {

    private SignInSecret() {}

    /** 32 random bytes as 43 characters that are safe in a web address. */
    static String create() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    static String challenge(String verifier) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("Every Android version has SHA-256", e);
        }
    }
}
