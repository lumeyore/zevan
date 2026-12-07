//! 统一错误类型、结构化错误码与请求追踪标识

use std::future::Future;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// 请求追踪标识响应头名
pub(crate) const REQUEST_ID_HEADER: &str = "x-zevan-request-id";

tokio::task_local! {
    static CURRENT_REQUEST_ID: String;
}

/// 在当前异步任务作用域内绑定请求标识
pub(crate) async fn scope_request_id<F>(request_id: String, fut: F) -> F::Output
where
    F: Future,
{
    CURRENT_REQUEST_ID.scope(request_id, fut).await
}

/// 读取当前异步任务绑定的请求标识
pub(crate) fn current_request_id() -> Option<String> {
    CURRENT_REQUEST_ID.try_with(Clone::clone).ok()
}

/// 管理面结构化错误码
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    ValidationError,
    RevisionConflict,
    Conflict,
    NotFound,
    Unauthorized,
    Forbidden,
    UpstreamOffline,
    UpstreamTimeout,
    ConfigNewerVersion,
    StorageError,
    InternalError,
}

/// 管理面统一错误响应体
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApiErrorBody {
    // 结构化错误码
    pub(crate) code: ErrorCode,
    // 面向用户的错误描述
    pub(crate) error: String,
    // 关联请求追踪标识
    pub(crate) request_id: String,
}

#[derive(Debug, Error)]
pub enum ZevanError {
    #[error("配置校验失败: {0}")]
    Validation(String),

    #[error("文件修订号冲突（当前版本已变更，请刷新后重试）")]
    RevisionConflict,

    #[error("配置版本高于当前程序支持版本，已进入只读保护模式: {0}")]
    ConfigNewerVersion(String),

    #[error("{0}")]
    Conflict(String),

    #[error("目标不存在: {0}")]
    NotFound(String),

    #[error("未授权访问: {0}")]
    Unauthorized(String),

    #[error("禁止访问: {0}")]
    Forbidden(String),

    #[error("上游服务不可用: {0}")]
    UpstreamOffline(String),

    #[error("上游调用超时: {0}")]
    UpstreamTimeout(String),

    #[error("存储操作失败: {0}")]
    Storage(String),

    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),

    #[error("{0}")]
    Internal(String),
}

impl From<rusqlite::Error> for ZevanError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Storage(err.to_string())
    }
}

impl From<serde_json::Error> for ZevanError {
    fn from(err: serde_json::Error) -> Self {
        Self::Validation(err.to_string())
    }
}

impl IntoResponse for ZevanError {
    fn into_response(self) -> Response {
        let request_id = current_request_id().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let (status, code, error) = match &self {
            Self::Validation(_) => (
                StatusCode::BAD_REQUEST,
                ErrorCode::ValidationError,
                self.to_string(),
            ),
            Self::RevisionConflict => (
                StatusCode::CONFLICT,
                ErrorCode::RevisionConflict,
                self.to_string(),
            ),
            Self::Conflict(_) => (StatusCode::CONFLICT, ErrorCode::Conflict, self.to_string()),
            Self::ConfigNewerVersion(_) => (
                StatusCode::BAD_REQUEST,
                ErrorCode::ConfigNewerVersion,
                self.to_string(),
            ),
            Self::NotFound(_) => (StatusCode::NOT_FOUND, ErrorCode::NotFound, self.to_string()),
            Self::Unauthorized(_) => (
                StatusCode::UNAUTHORIZED,
                ErrorCode::Unauthorized,
                self.to_string(),
            ),
            Self::Forbidden(_) => (
                StatusCode::FORBIDDEN,
                ErrorCode::Forbidden,
                self.to_string(),
            ),
            Self::UpstreamOffline(_) => (
                StatusCode::BAD_GATEWAY,
                ErrorCode::UpstreamOffline,
                self.to_string(),
            ),
            Self::UpstreamTimeout(_) => (
                StatusCode::GATEWAY_TIMEOUT,
                ErrorCode::UpstreamTimeout,
                self.to_string(),
            ),
            Self::Storage(detail) => {
                tracing::error!(request_id = %request_id, error = %detail, "存储操作失败");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    ErrorCode::StorageError,
                    "存储操作失败，请稍后重试或查看服务端日志".to_string(),
                )
            }
            Self::Io(err) => {
                tracing::error!(request_id = %request_id, error = %err, "IO 错误");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    ErrorCode::InternalError,
                    "服务端文件读写失败，请稍后重试或查看服务端日志".to_string(),
                )
            }
            Self::Internal(_) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::InternalError,
                self.to_string(),
            ),
        };
        let body = ApiErrorBody {
            code,
            error,
            request_id,
        };
        (status, Json(body)).into_response()
    }
}

pub type ZevanResult<T> = Result<T, ZevanError>;

#[cfg(test)]
mod tests {
    use axum::body::to_bytes;
    use serde_json::Value;

    use super::*;

    #[test]
    fn error_code_serializes_to_expected_screaming_snake_case() {
        let cases = [
            (ErrorCode::ValidationError, "VALIDATION_ERROR"),
            (ErrorCode::RevisionConflict, "REVISION_CONFLICT"),
            (ErrorCode::Conflict, "CONFLICT"),
            (ErrorCode::NotFound, "NOT_FOUND"),
            (ErrorCode::Unauthorized, "UNAUTHORIZED"),
            (ErrorCode::Forbidden, "FORBIDDEN"),
            (ErrorCode::UpstreamOffline, "UPSTREAM_OFFLINE"),
            (ErrorCode::UpstreamTimeout, "UPSTREAM_TIMEOUT"),
            (ErrorCode::ConfigNewerVersion, "CONFIG_NEWER_VERSION"),
            (ErrorCode::StorageError, "STORAGE_ERROR"),
            (ErrorCode::InternalError, "INTERNAL_ERROR"),
        ];
        for (code, expected) in cases {
            assert_eq!(
                serde_json::to_value(code).unwrap(),
                Value::String(expected.into())
            );
        }
    }

    #[tokio::test]
    async fn storage_and_io_errors_hide_internal_details_and_carry_request_id() {
        let req_id = "req-t08-storage-001".to_string();
        let storage_resp = scope_request_id(req_id.clone(), async {
            ZevanError::Storage("no such table: calls in /var/tmp/secret_db/zevan.db".into())
                .into_response()
        })
        .await;
        assert_eq!(storage_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let bytes = to_bytes(storage_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let parsed: ApiErrorBody = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed.code, ErrorCode::StorageError);
        assert_eq!(parsed.request_id, req_id);
        assert!(!parsed.error.contains("calls"));
        assert!(!parsed.error.contains("secret_db"));
        assert!(!parsed.error.contains("zevan.db"));

        let io_req_id = "req-t08-io-002".to_string();
        let io_resp = scope_request_id(io_req_id.clone(), async {
            let io_err = std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "failed to open /srv/private/config.json",
            );
            ZevanError::Io(io_err).into_response()
        })
        .await;
        assert_eq!(io_resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let io_bytes = to_bytes(io_resp.into_body(), usize::MAX).await.unwrap();
        let io_parsed: ApiErrorBody = serde_json::from_slice(&io_bytes).unwrap();
        assert_eq!(io_parsed.code, ErrorCode::InternalError);
        assert_eq!(io_parsed.request_id, io_req_id);
        assert!(!io_parsed.error.contains("private"));
        assert!(!io_parsed.error.contains("config.json"));
    }
}
