use opencode_voice_input_core::api::{self, ApiState};
use opencode_voice_input_core::engine::speech_studio::SpeechStudioEngine;
use opencode_voice_input_core::engine::stub::StubEngine;
use serde_json::Value;
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::Duration;

fn start_server(state: ApiState) -> u16 {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            state.spawn_watchdog();
            tx.send(port).unwrap();
            axum::serve(listener, api::router(state)).await.unwrap();
        });
    });
    rx.recv().unwrap()
}

fn start_default() -> (u16, String) {
    let token = "test-token".to_string();
    let state = ApiState::new(Arc::new(StubEngine), token.clone());
    (start_server(state), token)
}

fn read_json(response: ureq::Response) -> Value {
    serde_json::from_str(&response.into_string().unwrap()).unwrap()
}

fn post_json(url: &str, token: &str, body: &Value) -> Result<ureq::Response, ureq::Error> {
    ureq::post(url)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
}

fn error_code(error: ureq::Error) -> (u16, String) {
    match error {
        ureq::Error::Status(status, response) => {
            let text = response.into_string().unwrap_or_default();
            let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            (status, value["code"].as_str().unwrap_or("").to_string())
        }
        other => panic!("unexpected transport error: {other}"),
    }
}

#[test]
fn unauthorized_without_bearer() {
    let (port, _token) = start_default();
    let error = ureq::get(&format!("http://127.0.0.1:{port}/capabilities")).call().unwrap_err();
    let (status, _) = error_code(error);
    assert_eq!(status, 401);

    let error = ureq::get(&format!("http://127.0.0.1:{port}/capabilities"))
        .set("Authorization", "Bearer wrong")
        .call()
        .unwrap_err();
    assert_eq!(error_code(error).0, 401);
}

#[test]
fn capabilities_and_full_dictation_flow() {
    let (port, token) = start_default();
    let base = format!("http://127.0.0.1:{port}");

    let capabilities = read_json(
        ureq::get(&format!("{base}/capabilities"))
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .unwrap(),
    );
    assert_eq!(capabilities["serviceCapture"], true);
    assert_eq!(capabilities["dictationPartials"], true);

    let started = read_json(
        post_json(&format!("{base}/dictations"), &token, &serde_json::json!({ "source": "test", "partials": true })).unwrap(),
    );
    let id = started["id"].as_u64().unwrap();
    let owner_token = started["ownerToken"].as_str().unwrap().to_string();

    // busy while recording
    let (status, code) = error_code(
        post_json(&format!("{base}/dictations"), &token, &serde_json::json!({ "source": "test", "partials": true }))
            .unwrap_err(),
    );
    assert_eq!((status, code.as_str()), (409, "dictation-busy"));

    // heartbeat with wrong owner -> 404 dictation-not-found
    let (status, code) = error_code(
        ureq::post(&format!("{base}/dictations/{id}/heartbeat"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("x-hex-dictation-token", "wrong")
            .call()
            .unwrap_err(),
    );
    assert_eq!((status, code.as_str()), (404, "dictation-not-found"));

    // heartbeat with owner -> 204
    let hb = ureq::post(&format!("{base}/dictations/{id}/heartbeat"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("x-hex-dictation-token", &owner_token)
        .call()
        .unwrap();
    assert_eq!(hb.status(), 204);

    // partials: first line is an SSE data event with stable/tentative
    let reader = ureq::get(&format!("{base}/dictations/{id}/partials"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("x-hex-dictation-token", &owner_token)
        .call()
        .unwrap()
        .into_reader();
    let mut lines = BufReader::new(reader).lines();
    let first_line = lines.next().expect("sse line").unwrap();
    assert!(first_line.starts_with("data:"), "unexpected line: {first_line}");
    let partial: Value = serde_json::from_str(first_line.trim_start_matches("data:").trim()).unwrap();
    assert!(partial.get("stable").is_some());
    assert!(partial.get("tentative").is_some());
    drop(lines);

    // finish -> transcript
    let finished = read_json(
        ureq::post(&format!("{base}/dictations/{id}/finish"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("x-hex-dictation-token", &owner_token)
            .call()
            .unwrap(),
    );
    assert_eq!(finished["transcript"], "hello world");

    // second finish -> 404
    let (status, code) = error_code(
        ureq::post(&format!("{base}/dictations/{id}/finish"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("x-hex-dictation-token", &owner_token)
            .call()
            .unwrap_err(),
    );
    assert_eq!((status, code.as_str()), (404, "dictation-not-found"));

    // after finish a new dictation can start and can be cancelled
    let started = read_json(
        post_json(&format!("{base}/dictations"), &token, &serde_json::json!({ "source": "test", "partials": true })).unwrap(),
    );
    let id2 = started["id"].as_u64().unwrap();
    let owner2 = started["ownerToken"].as_str().unwrap().to_string();
    let cancelled = ureq::post(&format!("{base}/dictations/{id2}/cancel"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("x-hex-dictation-token", &owner2)
        .call()
        .unwrap();
    assert_eq!(cancelled.status(), 204);
    let (status, code) = error_code(
        ureq::post(&format!("{base}/dictations/{id2}/cancel"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("x-hex-dictation-token", &owner2)
            .call()
            .unwrap_err(),
    );
    assert_eq!((status, code.as_str()), (404, "dictation-not-found"));
}

#[test]
fn heartbeat_timeout_cancels_recording() {
    let token = "timeout-token".to_string();
    let state = ApiState::with_timeout(Arc::new(StubEngine), token.clone(), Duration::from_millis(300));
    let port = start_server(state);
    let base = format!("http://127.0.0.1:{port}");

    let started = read_json(
        post_json(&format!("{base}/dictations"), &token, &serde_json::json!({ "source": "test", "partials": true })).unwrap(),
    );
    let id = started["id"].as_u64().unwrap();
    let owner_token = started["ownerToken"].as_str().unwrap().to_string();

    std::thread::sleep(Duration::from_millis(1100));

    // the expired dictation is gone
    let (status, _) = error_code(
        ureq::post(&format!("{base}/dictations/{id}/finish"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("x-hex-dictation-token", &owner_token)
            .call()
            .unwrap_err(),
    );
    assert_eq!(status, 404);

    // and a new dictation starts fine
    let restarted = post_json(
        &format!("{base}/dictations"),
        &token,
        &serde_json::json!({ "source": "test", "partials": true }),
    );
    assert!(restarted.is_ok());
}

#[test]
fn capabilities_report_partials_only_for_streaming_engine() {
    let state = ApiState::new(Arc::new(SpeechStudioEngine::new("http://127.0.0.1:1")), "token");
    let port = start_server(state);
    let capabilities = read_json(
        ureq::get(&format!("http://127.0.0.1:{port}/capabilities"))
            .set("Authorization", "Bearer token")
            .call()
            .unwrap(),
    );
    assert_eq!(capabilities["serviceCapture"], true);
    assert_eq!(capabilities["dictationPartials"], false);
}

#[test]
fn endpoint_file_roundtrip() {
    let dir = std::env::temp_dir().join(format!("ovi-endpoint-test-{}", uuid::Uuid::new_v4().simple()));
    let file = dir.join("local-api.json");
    api::write_endpoint(&file, 4567, "tok").unwrap();
    let value: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(value["port"], 4567);
    assert_eq!(value["token"], "tok");
    api::remove_endpoint(&file, "tok");
    assert!(!file.exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn endpoint_write_refuses_to_replace_an_existing_endpoint() {
    let dir = std::env::temp_dir().join(format!("ovi-endpoint-test-{}", uuid::Uuid::new_v4().simple()));
    let file = dir.join("local-api.json");
    std::fs::create_dir_all(&dir).unwrap();
    let foreign = r#"{"port":1234,"token":"other-process"}"#;
    std::fs::write(&file, foreign).unwrap();

    assert!(api::write_endpoint(&file, 4567, "tok").is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), foreign);
    api::remove_endpoint(&file, "tok");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), foreign);
    let _ = std::fs::remove_dir_all(&dir);
}
