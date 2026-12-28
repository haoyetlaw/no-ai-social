//! Proof that a reported encrypted message is genuine.
//!
//! The server keeps every encrypted message exactly as the sender's app sent it (see
//! routes/e2ee.rs), under the account that sent it, but can't open it. Someone who reports one
//! hands over that message's own random key. If the key opens the stored bytes, the text inside
//! is what the sender sent: the encryption (`crypto_secretbox`) is authenticated, so a reporter
//! can't find another key that turns the same bytes into other words. (Only the sender could
//! prepare bytes that two keys open, and then both readings are theirs.) The key opens this one
//! message and nothing else in the chat.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use crypto_secretbox::{aead::Aead, KeyInit, XSalsa20Poly1305};
use serde_json::{json, Value};
use uuid::Uuid;

/// Removes libsodium's padding: a 0x80 byte and then zeros.
fn unpad(bytes: &[u8]) -> Option<&[u8]> {
    let end = bytes.iter().rposition(|b| *b != 0)?;
    (bytes[end] == 0x80).then(|| &bytes[..end])
}

/// Opens a stored message with the key from a report. None unless the key is the right one and
/// the message says it belongs to this chat and is of this kind, which every app checks before
/// it shows a message.
pub fn open(nonce: &str, sealed: &str, key: &str, chat: Uuid, kind: &str) -> Option<Value> {
    let key: [u8; 32] = B64.decode(key).ok()?.try_into().ok()?;
    let nonce: [u8; 24] = B64.decode(nonce).ok()?.try_into().ok()?;
    let sealed = B64.decode(sealed).ok()?;
    let plain = XSalsa20Poly1305::new(&key.into())
        .decrypt(&nonce.into(), sealed.as_slice())
        .ok()?;
    let inner: Value = serde_json::from_slice(unpad(&plain)?).ok()?;
    (inner["c"].as_str() == Some(&chat.to_string()) && inner["kind"].as_str() == Some(kind))
        .then_some(inner)
}

/// The parts of an opened message that moderators need. `gif` is an address the sender chose,
/// so it keeps a name of its own: fields called `url` get signed (see media_links.rs).
pub fn evidence(inner: &Value) -> Value {
    let media = &inner["media"];
    json!({
        "kind": inner["kind"],
        "body": inner["body"].as_str().unwrap_or(""),
        "gif": inner["url"].as_str(),
        "post": inner["post"].as_str().and_then(|id| id.parse::<Uuid>().ok()),
        "media": media.is_object().then(|| json!({
            "key": media["key"], "type": media["type"], "size": media["size"],
            "ms": media["ms"], "w": media["w"], "h": media["h"],
        })),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7; 32];
    const NONCE: [u8; 24] = [9; 24];

    fn seal(inner: &Value) -> String {
        let mut plain = inner.to_string().into_bytes();
        plain.push(0x80);
        plain.resize(plain.len().next_multiple_of(160), 0);
        let boxed = XSalsa20Poly1305::new(&KEY.into())
            .encrypt(&NONCE.into(), plain.as_slice())
            .unwrap();
        B64.encode(boxed)
    }

    #[test]
    fn only_the_right_key_opens_a_message() {
        let chat = Uuid::nil();
        let sealed = seal(&json!({ "c": chat, "kind": "text", "body": "go away" }));
        let (key, nonce) = (B64.encode(KEY), B64.encode(NONCE));
        let inner = open(&nonce, &sealed, &key, chat, "text").unwrap();
        assert_eq!(evidence(&inner)["body"], "go away");
        assert_eq!(evidence(&inner)["post"], Value::Null);
        // A shared post comes as its id, and nothing else a sender puts there gets through.
        let post = json!({ "kind": "post", "post": chat });
        assert_eq!(evidence(&post)["post"], json!(chat));
        let odd = json!({ "kind": "post", "post": "../admin" });
        assert_eq!(evidence(&odd)["post"], Value::Null);
        assert!(open(&nonce, &sealed, &B64.encode([8; 32]), chat, "text").is_none());
        assert!(open(&nonce, &sealed, "not a key", chat, "text").is_none());
        // Changed on the way, moved to another chat, or passed off as another kind.
        let mut bytes = B64.decode(&sealed).unwrap();
        bytes[20] ^= 1;
        assert!(open(&nonce, &B64.encode(bytes), &key, chat, "text").is_none());
        assert!(open(&nonce, &sealed, &key, Uuid::max(), "text").is_none());
        assert!(open(&nonce, &sealed, &key, chat, "image").is_none());
    }

    /// Made in the browser library (libsodium-wrappers) the way lib/e2ee.js does it.
    #[test]
    fn opens_what_the_app_seals() {
        let chat = "018f0000-0000-7000-8000-000000000001".parse().unwrap();
        let inner = open(VECTOR_NONCE, VECTOR_SEALED, VECTOR_KEY, chat, "text").unwrap();
        assert_eq!(inner["body"], "Héllo 👋");
    }

    const VECTOR_KEY: &str = "qcnIZMj1DZKSgjQfXcBtpbfkfrNOLgNoINtLXyBGeJI=";
    const VECTOR_NONCE: &str = "9LA6ZqMp2RbTX+u2OPJ2tNRnZxnvla1U";
    const VECTOR_SEALED: &str = "/4/rEJjVUqlhnz8M4WL6YrN0FQZk+YCVY6htr4dcA1ffFqYXOVqQ5YnGXCxJn6jhMgcbQcHXTm+ssznVgqQ3IYmZEfH/TTvh8p6LnNQNhdxwxr+yWhT5ZSDmpo/gbwHyvwVdya6tLdvSj+vYXuzM+CO1RQsX1Zs2v8bgnB805L9sB0F2WbczOwfy6O8wPlCE4zyiL74eSTkQHn3RvOuzLIiy8cw+JSS3xoJZ1n+lKFU=";
}
