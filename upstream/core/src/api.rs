//! Hex-compatible local capture API (the contract OpenCode Desktop's hex-client talks to).
use crate::engine::{Dictation, Engine};
use axum::Json;
use axum::extract::{Path as AxPath, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde::Deserialize;
use serde_json::json;
use std::convert::Infallible;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

#[derive(Clone)]
pub struct ApiState {
    inner: Arc<Inner>,
}

struct Inner {
    token: String,
    engine: Arc<dyn Engine>,
    active: Mutex<Option<Active>>,
    heartbeat_timeout: Duration,
    next_id: Mutex<u64>,
}

struct Active {
    id: u64,
    owner: String,
    dictation: Arc<dyn Dictation>,
    last_hb: Instant,
    close: Arc<Notify>,
    done: Arc<AtomicBool>,
}

impl ApiState {
    pub fn new(engine: Arc<dyn Engine>, token: impl Into<String>) -> Self {
        Self::with_timeout(engine, token, Duration::from_secs(10))
    }

    pub fn with_timeout(engine: Arc<dyn Engine>, token: impl Into<String>, heartbeat_timeout: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                token: token.into(),
                engine,
                active: Mutex::new(None),
                heartbeat_timeout,
                next_id: Mutex::new(0),
            }),
        }
    }

    pub fn token(&self) -> &str {
        &self.inner.token
    }

    /// Cancels a dictation whose heartbeat stopped arriving.
    pub fn spawn_watchdog(&self) -> tokio::task::JoinHandle<()> {
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            loop {
                tick.tick().await;
                let expired = {
                    let mut guard = inner.active.lock().unwrap_or_else(|e| e.into_inner());
                    let is_expired = guard
                        .as_ref()
                        .map(|a| a.last_hb.elapsed() > inner.heartbeat_timeout)
                        .unwrap_or(false);
                    if is_expired { guard.take() } else { None }
                };
                if let Some(active) = expired {
                    active.done.store(true, Ordering::SeqCst);
                    active.dictation.cancel();
                    active.close.notify_waiters();
                }
            }
        })
    }
}

pub fn router(state: ApiState) -> Router {
    Router::new()
        .route("/capabilities", get(capabilities))
        .route("/dictations", post(start_dictation))
        .route("/dictations/{id}/heartbeat", post(heartbeat))
        .route("/dictations/{id}/finish", post(finish))
        .route("/dictations/{id}/cancel", post(cancel))
        .route("/dictations/{id}/partials", get(partials))
        .with_state(state)
}

pub fn write_endpoint(path: &Path, port: u16, token: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let value = json!({ "port": port, "token": token });
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    let bytes = serde_json::to_vec(&value)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    file.write_all(&bytes)
}

pub fn remove_endpoint(path: &Path, token: &str) {
    let owned = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value["token"].as_str().map(str::to_owned))
        .is_some_and(|existing| existing == token);
    if owned {
        let _ = std::fs::remove_file(path);
    }
}

fn err(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "code": code, "message": message }))).into_response()
}

fn check_auth(inner: &Inner, headers: &HeaderMap) -> Option<Response> {
    let ok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(|token| token == inner.token)
        .unwrap_or(false);
    if ok {
        None
    } else {
        Some(err(StatusCode::UNAUTHORIZED, "unauthorized", "missing or invalid bearer token"))
    }
}

fn owner_header(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-hex-dictation-token").and_then(|v| v.to_str().ok())
}

async fn capabilities(State(state): State<ApiState>, headers: HeaderMap) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    Json(json!({
        "serviceCapture": true,
        "dictationPartials": state.inner.engine.supports_partials(),
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
struct StartBody {
    #[serde(default)]
    #[allow(dead_code)]
    source: String,
    #[serde(default)]
    #[allow(dead_code)]
    partials: bool,
}

async fn start_dictation(State(state): State<ApiState>, headers: HeaderMap, Json(_body): Json<StartBody>) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    let mut guard = state.inner.active.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return err(StatusCode::CONFLICT, "dictation-busy", "already recording");
    }
    let dictation = match state.inner.engine.start() {
        Ok(d) => d,
        Err(message) => return err(StatusCode::INTERNAL_SERVER_ERROR, "engine-error", &message),
    };
    let id = {
        let mut next = state.inner.next_id.lock().unwrap_or_else(|e| e.into_inner());
        *next += 1;
        *next
    };
    let owner = uuid::Uuid::new_v4().simple().to_string();
    let dictation: Arc<dyn Dictation> = Arc::from(dictation);
    *guard = Some(Active {
        id,
        owner: owner.clone(),
        dictation,
        last_hb: Instant::now(),
        close: Arc::new(Notify::new()),
        done: Arc::new(AtomicBool::new(false)),
    });
    Json(json!({ "id": id, "ownerToken": owner })).into_response()
}

fn take_matching(guard: &mut Option<Active>, id: u64, owner: Option<&str>) -> Result<Active, ()> {
    let matches = guard
        .as_ref()
        .map(|a| a.id == id && Some(a.owner.as_str()) == owner)
        .unwrap_or(false);
    if matches {
        Ok(guard.take().expect("checked above"))
    } else {
        Err(())
    }
}

async fn heartbeat(State(state): State<ApiState>, AxPath(id): AxPath<u64>, headers: HeaderMap) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    let mut guard = state.inner.active.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = guard
        .as_mut()
        .filter(|a| a.id == id && Some(a.owner.as_str()) == owner_header(&headers))
    {
        active.last_hb = Instant::now();
        return StatusCode::NO_CONTENT.into_response();
    }
    err(StatusCode::NOT_FOUND, "dictation-not-found", "no active dictation with this id")
}

async fn finish(State(state): State<ApiState>, AxPath(id): AxPath<u64>, headers: HeaderMap) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    let active = {
        let mut guard = state.inner.active.lock().unwrap_or_else(|e| e.into_inner());
        match take_matching(&mut guard, id, owner_header(&headers)) {
            Ok(active) => active,
            Err(()) => return err(StatusCode::NOT_FOUND, "dictation-not-found", "no active dictation with this id"),
        }
    };
    active.done.store(true, Ordering::SeqCst);
    let dictation = active.dictation.clone();
    let result = tokio::task::spawn_blocking(move || dictation.finish()).await;
    active.close.notify_waiters();
    match result {
        Ok(Ok(text)) => Json(json!({ "transcript": text })).into_response(),
        Ok(Err(message)) => err(StatusCode::INTERNAL_SERVER_ERROR, "engine-error", &message),
        Err(e) => err(StatusCode::INTERNAL_SERVER_ERROR, "engine-error", &format!("finish task failed: {e}")),
    }
}

async fn cancel(State(state): State<ApiState>, AxPath(id): AxPath<u64>, headers: HeaderMap) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    let active = {
        let mut guard = state.inner.active.lock().unwrap_or_else(|e| e.into_inner());
        match take_matching(&mut guard, id, owner_header(&headers)) {
            Ok(active) => active,
            Err(()) => return err(StatusCode::NOT_FOUND, "dictation-not-found", "no active dictation with this id"),
        }
    };
    active.done.store(true, Ordering::SeqCst);
    active.dictation.cancel();
    active.close.notify_waiters();
    StatusCode::NO_CONTENT.into_response()
}

async fn partials(State(state): State<ApiState>, AxPath(id): AxPath<u64>, headers: HeaderMap) -> Response {
    if let Some(r) = check_auth(&state.inner, &headers) {
        return r;
    }
    let found = {
        let guard = state.inner.active.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .as_ref()
            .filter(|a| a.id == id && Some(a.owner.as_str()) == owner_header(&headers))
            .map(|a| (a.dictation.clone(), a.close.clone(), a.done.clone()))
    };
    let Some((dictation, close, done)) = found else {
        return err(StatusCode::NOT_FOUND, "dictation-not-found", "no active dictation with this id");
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Event, Infallible>>(16);
    tokio::spawn(async move {
        let first = dictation.partial();
        let data = serde_json::to_string(&first).unwrap_or_else(|_| "{}".into());
        if tx.send(Ok(Event::default().data(data))).await.is_err() {
            return;
        }
        let mut last = first;
        loop {
            if done.load(Ordering::SeqCst) {
                break;
            }
            tokio::select! {
                _ = close.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
            if done.load(Ordering::SeqCst) {
                break;
            }
            let current = dictation.partial();
            if current != last {
                last = current.clone();
                let data = serde_json::to_string(&current).unwrap_or_else(|_| "{}".into());
                if tx.send(Ok(Event::default().data(data))).await.is_err() {
                    break;
                }
            }
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    Sse::new(stream).into_response()
}
