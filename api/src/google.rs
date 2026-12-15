//! Google sign-in: checks the ID token that Google Identity Services hands the browser.
//!
//! The token is a JWT signed by Google. We check its signature against Google's published
//! keys (fetched once and cached), that it was issued by Google, that it is for our
//! GOOGLE_CLIENT_ID, that it hasn't expired, and that Google verified the email address.
//! No client secret is needed for this flow.
use std::time::{Duration, Instant};

use jsonwebtoken::{decode, decode_header, jwk::JwkSet, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Deserializer};
use tokio::sync::RwLock;

use crate::{error::AppError, state::AppState};

const CERTS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
const KEYS_MAX_AGE: Duration = Duration::from_secs(6 * 3600);
/// Unknown key ids trigger a refetch at most this often, so junk tokens can't hammer Google.
const MIN_REFETCH: Duration = Duration::from_secs(60);

static KEYS: RwLock<Option<(Instant, JwkSet)>> = RwLock::const_new(None);

#[derive(Debug, Deserialize)]
pub struct GoogleClaims {
    pub sub: String,
    pub email: Option<String>,
    #[serde(default, deserialize_with = "bool_or_string")]
    pub email_verified: bool,
    pub name: Option<String>,
    pub picture: Option<String>,
}

/// Google sends true in ID tokens and "true" from older endpoints.
fn bool_or_string<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum B {
        B(bool),
        S(String),
    }
    Ok(match B::deserialize(d)? {
        B::B(b) => b,
        B::S(s) => s == "true",
    })
}

/// Checks a token against a given key set. Kept separate so tests can use their own keys.
pub fn check_with_keys(
    keys: &JwkSet,
    client_id: &str,
    token: &str,
) -> Result<GoogleClaims, String> {
    let header = decode_header(token).map_err(|e| format!("bad token: {e}"))?;
    if header.alg != Algorithm::RS256 {
        return Err("unexpected algorithm".into());
    }
    let kid = header.kid.ok_or("no key id")?;
    let jwk = keys.find(&kid).ok_or("unknown key")?;
    let key = DecodingKey::from_jwk(jwk).map_err(|e| e.to_string())?;
    let mut v = Validation::new(Algorithm::RS256);
    v.set_audience(&[client_id]);
    v.set_issuer(&["accounts.google.com", "https://accounts.google.com"]);
    v.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    v.leeway = 60;
    let claims = decode::<GoogleClaims>(token, &key, &v)
        .map_err(|e| e.to_string())?
        .claims;
    if !claims.email_verified || claims.email.as_deref().unwrap_or("").is_empty() {
        return Err("Google hasn't verified this email address".into());
    }
    Ok(claims)
}

async fn fetch_keys(s: &AppState) -> Result<JwkSet, AppError> {
    let res = s
        .http
        .get(CERTS_URL)
        .timeout(Duration::from_secs(10))
        .send()
        .await?
        .error_for_status()?;
    Ok(res.json::<JwkSet>().await?)
}

/// Verifies a Google ID token for this site.
pub async fn verify(s: &AppState, client_id: &str, token: &str) -> Result<GoogleClaims, AppError> {
    let fail = |why: String| {
        tracing::info!("google sign-in refused: {why}");
        AppError::BadRequest("Google sign-in failed. Try again".into())
    };
    let kid = decode_header(token)
        .ok()
        .and_then(|h| h.kid)
        .ok_or_else(|| fail("no key id".into()))?;
    {
        let cached = KEYS.read().await;
        if let Some((at, keys)) = cached.as_ref() {
            if at.elapsed() < KEYS_MAX_AGE && keys.find(&kid).is_some() {
                return check_with_keys(keys, client_id, token).map_err(fail);
            }
            if at.elapsed() < MIN_REFETCH {
                return Err(fail("unknown key".into()));
            }
        }
    }
    let keys = fetch_keys(s).await?;
    let out = check_with_keys(&keys, client_id, token).map_err(fail);
    *KEYS.write().await = Some((Instant::now(), keys));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use jsonwebtoken::{encode, EncodingKey, Header};
    use serde_json::json;

    const KEY: &[u8] = include_bytes!("testdata/test_rsa_key.pem");
    const N: &str = "uIih5p19XcMNatJHC6dOY12dP_GWEb8LZk8HHzPYUZE3YGqiw4iRosXffnBIACHiNV99dcflfu2K0WqUAf1R7yU_cQe0K3kn2r1bP7z-wafOiAyRvP1EZt_pk91BqK1C-jdIE9eQmwMlKrV5jSOzMiNfNxg0dsuWmbWvPdOoz3HGtPNG6cU9uKNGuJbZrvIjVSuXp1oFYodmGJ3oe_nwVSieJZYNPxUtGdH7X1kHe_iLAoPDk8PVMB8VUgBUwhb06e2Rc0qeJOD8VKSjTx3KO8h8PT6LVPjw0_YWI_0RgLmnqXv-SRUBd6_tkawWL-jgAo3hCsMY3r9PU2DpI7oxDQ";

    fn keys() -> JwkSet {
        serde_json::from_value(json!({ "keys": [{ "kty": "RSA", "alg": "RS256", "use": "sig", "kid": "k1", "n": N, "e": "AQAB" }] })).unwrap()
    }

    fn token(kid: &str, claims: serde_json::Value) -> String {
        let mut h = Header::new(Algorithm::RS256);
        h.kid = Some(kid.into());
        encode(&h, &claims, &EncodingKey::from_rsa_pem(KEY).unwrap()).unwrap()
    }

    fn claims() -> serde_json::Value {
        json!({
            "iss": "https://accounts.google.com", "aud": "my-client", "sub": "1234",
            "email": "ana@gmail.com", "email_verified": true, "name": "Ana",
            "exp": chrono::Utc::now().timestamp() + 600,
        })
    }

    #[test]
    fn accepts_a_good_token() {
        let c = check_with_keys(&keys(), "my-client", &token("k1", claims())).unwrap();
        assert_eq!(c.sub, "1234");
        assert_eq!(c.email.as_deref(), Some("ana@gmail.com"));
        assert!(c.email_verified);
    }

    #[test]
    fn refuses_other_audience() {
        assert!(check_with_keys(&keys(), "someone-else", &token("k1", claims())).is_err());
    }

    #[test]
    fn refuses_other_issuer() {
        let mut c = claims();
        c["iss"] = json!("https://evil.example");
        assert!(check_with_keys(&keys(), "my-client", &token("k1", c)).is_err());
    }

    #[test]
    fn refuses_expired() {
        let mut c = claims();
        c["exp"] = json!(chrono::Utc::now().timestamp() - 3600);
        assert!(check_with_keys(&keys(), "my-client", &token("k1", c)).is_err());
    }

    #[test]
    fn refuses_unverified_email() {
        let mut c = claims();
        c["email_verified"] = json!(false);
        assert!(check_with_keys(&keys(), "my-client", &token("k1", c)).is_err());
        let mut c = claims();
        c["email_verified"] = json!("true");
        assert!(check_with_keys(&keys(), "my-client", &token("k1", c)).is_ok());
    }

    #[test]
    fn refuses_unknown_key_and_forged_hs256() {
        assert!(check_with_keys(&keys(), "my-client", &token("k2", claims())).is_err());
        // An attacker signing with HMAC and the public modulus as the secret.
        let mut h = Header::new(Algorithm::HS256);
        h.kid = Some("k1".into());
        let forged = encode(&h, &claims(), &EncodingKey::from_secret(N.as_bytes())).unwrap();
        assert!(check_with_keys(&keys(), "my-client", &forged).is_err());
    }
}
