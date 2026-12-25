use opencode_voice_input_core::engine::speech_studio::{SpeechStudioEngine, transcribe};
use opencode_voice_input_core::engine::Engine;
use opencode_voice_input_core::wav;
use std::sync::{Arc, Mutex};

fn start_stub_studio(status: u16, response: &'static str) -> (u16, Arc<Mutex<String>>) {
    let (tx, rx) = std::sync::mpsc::channel();
    let seen: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let seen_clone = seen.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async move {
            use axum::routing::post;
            let app = axum::Router::new().route(
                "/v1/audio/transcriptions",
                post(move |headers: axum::http::HeaderMap, body: axum::body::Bytes| {
                    let seen = seen_clone.clone();
                    async move {
                        let content_type = headers
                            .get("content-type")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        *seen.lock().unwrap() =
                            format!("{content_type}\n{}", String::from_utf8_lossy(&body));
                        (
                            axum::http::StatusCode::from_u16(status).unwrap(),
                            [("content-type", "application/json")],
                            response,
                        )
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            tx.send(listener.local_addr().unwrap().port()).unwrap();
            axum::serve(listener, app).await.unwrap();
        });
    });
    let port = rx.recv().unwrap();
    (port, seen)
}

#[test]
fn wav_header_and_size() {
    let bytes = wav::encode_16k_mono(&vec![0.0; 16_000]);
    assert_eq!(&bytes[0..4], b"RIFF");
    assert_eq!(bytes.len(), 44 + 16_000 * 2);
}

#[test]
fn transcribe_uploads_multipart_wav_and_returns_text() {
    let (port, seen) = start_stub_studio(200, r#"{"text":"привет из студии"}"#);
    let url = format!("http://127.0.0.1:{port}");
    let result = transcribe(&url, &vec![0.0; 16_000]).expect("transcribe should succeed");
    assert_eq!(result, "привет из студии");

    let seen = seen.lock().unwrap().clone();
    assert!(seen.starts_with("multipart/form-data; boundary="), "content-type: {seen}");
    assert!(seen.contains("name=\"file\"; filename=\"audio.wav\""), "body: {seen}");
    assert!(seen.contains("RIFF"), "body should carry wav magic");
    assert!(seen.contains("Content-Type: audio/wav"));
}

#[test]
fn transcribe_reports_http_error() {
    let (port, _seen) = start_stub_studio(500, r#"{"error":"boom"}"#);
    let url = format!("http://127.0.0.1:{port}");
    let error = transcribe(&url, &vec![0.0; 1600]).unwrap_err();
    assert!(error.contains("speech-studio"), "unexpected error: {error}");
}

#[test]
fn transcribe_reports_missing_text_field() {
    let (port, _seen) = start_stub_studio(200, r#"{"not_text":"x"}"#);
    let url = format!("http://127.0.0.1:{port}");
    let error = transcribe(&url, &vec![0.0; 1600]).unwrap_err();
    assert!(error.contains("text"), "unexpected error: {error}");
}

#[test]
fn engine_constructs_with_trimmed_url() {
    let engine = SpeechStudioEngine::new("http://127.0.0.1:8797/");
    assert_eq!(engine.name(), "speech-studio");
}
