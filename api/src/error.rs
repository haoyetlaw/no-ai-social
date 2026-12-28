use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0}")]
    BadRequest(String),
    #[error("Please log in")]
    Unauthorized,
    #[error("{0}")]
    Forbidden(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    TooManyRequests(String),
    /// The password (or phone code, or Google) was right, and the account has a second sign-in
    /// step. Holds the ticket to finish with at `POST /auth/second-step`.
    #[error("Enter the code from your authenticator app")]
    SecondStep(String),
    /// The password was right, but the account is banned. Holds the key to appeal with.
    #[error("This account was banned")]
    Banned(String),
    /// Something this server depends on isn't answering right now. Trying again may work.
    #[error("{0}")]
    Unavailable(String),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let status = match &self {
            AppError::BadRequest(_) => StatusCode::BAD_REQUEST,
            AppError::Unauthorized => StatusCode::UNAUTHORIZED,
            AppError::Forbidden(_) | AppError::SecondStep(_) | AppError::Banned(_) => {
                StatusCode::FORBIDDEN
            }
            AppError::NotFound(_) => StatusCode::NOT_FOUND,
            AppError::Conflict(_) => StatusCode::CONFLICT,
            AppError::TooManyRequests(_) => StatusCode::TOO_MANY_REQUESTS,
            AppError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            AppError::Internal(e) => {
                tracing::error!("internal error: {e:?}");
                StatusCode::INTERNAL_SERVER_ERROR
            }
        };
        let message = match &self {
            AppError::Internal(_) => "Something went wrong".to_string(),
            other => other.to_string(),
        };
        let mut body = json!({ "error": message });
        match self {
            AppError::SecondStep(ticket) => body["second_step"] = ticket.into(),
            AppError::Banned(key) => body["appeal"] = key.into(),
            _ => {}
        }
        (status, Json(body)).into_response()
    }
}

const BUSY: &str = "The site is very busy. Try again in a moment";

impl From<sqlx::Error> for AppError {
    fn from(e: sqlx::Error) -> Self {
        if matches!(e, sqlx::Error::PoolTimedOut) {
            tracing::error!("no free database connection");
            return AppError::Unavailable(BUSY.into());
        }
        if let sqlx::Error::Database(db) = &e {
            // Cancelled by the statement timeout.
            if db.code().as_deref() == Some("57014") {
                tracing::error!("database query took too long: {e}");
                return AppError::Unavailable(BUSY.into());
            }
            // Text with a zero character in it, which Postgres can't store.
            if matches!(db.code().as_deref(), Some("22021" | "22P05")) {
                return AppError::BadRequest(
                    "There's a character in that text we can't save. Type it again".into(),
                );
            }
            // The account was deleted, or its session cleaned up, while this request was running.
            let gone = ["user_id_fkey", "session_id_fkey"];
            if db.code().as_deref() == Some("23503")
                && db
                    .constraint()
                    .is_some_and(|c| gone.iter().any(|g| c.ends_with(g)))
            {
                return AppError::NotFound("That account no longer exists".into());
            }
            if db.code().as_deref() == Some("23505") {
                let c = db.constraint().unwrap_or("");
                let what = if c.contains("username") {
                    "That username is taken"
                } else if c.contains("email") {
                    "An account with that email already exists"
                } else if c.contains("phone") {
                    "An account with that phone number already exists"
                } else {
                    "That already exists"
                };
                return AppError::Conflict(what.into());
            }
        }
        AppError::Internal(e.into())
    }
}

impl From<redis::RedisError> for AppError {
    fn from(e: redis::RedisError) -> Self {
        AppError::Internal(e.into())
    }
}

impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> Self {
        // Addresses can hold API keys, so they stay out of the log.
        let e = e.without_url();
        if e.is_builder() {
            // Only a file's type can make a request impossible to build.
            return AppError::BadRequest("We can't read that kind of file".into());
        }
        tracing::error!("a service didn't answer: {e:?}");
        AppError::Unavailable("That isn't working right now. Try again in a moment".into())
    }
}

pub type AppResult<T> = Result<T, AppError>;
