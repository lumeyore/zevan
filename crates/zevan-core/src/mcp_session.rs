//! Streamable HTTP session manager wrapper and stream lifecycle guards for MCP gateway connections.

use std::{
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
};

use futures::Stream;
use rmcp::{
    model::{ClientJsonRpcMessage, GetExtensions, ServerJsonRpcMessage},
    transport::streamable_http_server::session::{
        EventStore, RestoreOutcome, ServerSseMessage, SessionId, SessionManager,
        local::{LocalSessionManager, LocalSessionManagerError, LocalSessionWorker},
    },
};

use crate::state::GatewayState;

/// Active session ID injected into `initialize` request extensions.
#[derive(Debug, Clone)]
pub(crate) struct CurrentSessionId(pub String);

/// Wraps `LocalSessionManager` to track session creation, activity, SSE disconnects, and DELETE closes.
pub(crate) struct TrackingSessionManager {
    inner: Arc<LocalSessionManager>,
    state: Arc<GatewayState>,
}

impl TrackingSessionManager {
    pub(crate) fn new(inner: Arc<LocalSessionManager>, state: Arc<GatewayState>) -> Self {
        Self { inner, state }
    }
}

struct StreamActivityGuard<S> {
    inner: S,
    state: Arc<GatewayState>,
    session_id: String,
}

impl<S: Stream + Unpin> Stream for StreamActivityGuard<S> {
    type Item = S::Item;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.inner).poll_next(cx)
    }
}

impl<S> Drop for StreamActivityGuard<S> {
    fn drop(&mut self) {
        self.state.on_stream_closed(&self.session_id);
    }
}

impl SessionManager for TrackingSessionManager {
    type Error = LocalSessionManagerError;
    type Transport = rmcp::transport::WorkerTransport<LocalSessionWorker>;

    async fn create_session(&self) -> Result<(SessionId, Self::Transport), Self::Error> {
        self.inner.create_session().await
    }

    async fn initialize_session(
        &self,
        id: &SessionId,
        mut message: ClientJsonRpcMessage,
    ) -> Result<ServerJsonRpcMessage, Self::Error> {
        if let ClientJsonRpcMessage::Request(ref mut req) = message {
            req.request
                .extensions_mut()
                .insert(CurrentSessionId(id.to_string()));
        }
        self.inner.initialize_session(id, message).await
    }

    async fn has_session(&self, id: &SessionId) -> Result<bool, Self::Error> {
        self.inner.has_session(id).await
    }

    async fn close_session(&self, id: &SessionId) -> Result<(), Self::Error> {
        self.state.finalize_session(id.as_ref(), "closed");
        self.inner.close_session(id).await
    }

    async fn create_stream(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        self.state.touch_session(id.as_ref());
        self.inner.create_stream(id, message).await
    }

    async fn accept_message(
        &self,
        id: &SessionId,
        message: ClientJsonRpcMessage,
    ) -> Result<(), Self::Error> {
        self.state.touch_session(id.as_ref());
        self.inner.accept_message(id, message).await
    }

    async fn create_standalone_stream(
        &self,
        id: &SessionId,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        let stream = self.inner.create_standalone_stream(id).await?;
        let sid = id.to_string();
        self.state.on_stream_opened(&sid);
        Ok(StreamActivityGuard {
            inner: stream,
            state: self.state.clone(),
            session_id: sid,
        })
    }

    async fn resume(
        &self,
        id: &SessionId,
        last_event_id: String,
    ) -> Result<impl Stream<Item = ServerSseMessage> + Send + Sync + 'static, Self::Error> {
        let stream = self.inner.resume(id, last_event_id).await?;
        let sid = id.to_string();
        self.state.on_stream_opened(&sid);
        Ok(StreamActivityGuard {
            inner: stream,
            state: self.state.clone(),
            session_id: sid,
        })
    }

    async fn restore_session(
        &self,
        id: SessionId,
    ) -> Result<RestoreOutcome<Self::Transport>, Self::Error> {
        self.inner.restore_session(id).await
    }

    fn event_store(&self) -> Option<Arc<dyn EventStore>> {
        self.inner.event_store()
    }
}

/// Converges session offline state when `subscriptions/listen` exits or drops.
pub(crate) struct SubscriptionSessionGuard {
    pub(crate) state: Arc<GatewayState>,
    pub(crate) session_id: String,
}

impl Drop for SubscriptionSessionGuard {
    fn drop(&mut self) {
        self.state
            .finalize_session(&self.session_id, "subscription_closed");
    }
}
