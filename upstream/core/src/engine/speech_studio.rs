use super::{Dictation, Engine, Job, Partial};
use crate::capture;
use crate::wav;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub struct SpeechStudioEngine {
    url: String,
}

impl SpeechStudioEngine {
    pub fn new(url: impl Into<String>) -> Self {
        Self { url: url.into().trim_end_matches('/').to_string() }
    }
}

impl Engine for SpeechStudioEngine {
    fn name(&self) -> &'static str {
        "speech-studio"
    }

    fn start(&self) -> Result<Box<dyn Dictation>, String> {
        let url = self.url.clone();
        Job::spawn(move |_partial: Arc<Mutex<Partial>>, stop: &std::sync::mpsc::Receiver<()>| {
            let capture = capture::start()?;
            let mut audio: Vec<f32> = Vec::with_capacity(16_000 * 8);
            loop {
                match capture.rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(chunk) => audio.extend_from_slice(&chunk),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
                if stop.try_recv().is_ok() {
                    break;
                }
            }
            drop(capture);
            transcribe(&url, &audio)
        })
    }
}

pub fn transcribe(url: &str, samples: &[f32]) -> Result<String, String> {
    let wav = wav::encode_16k_mono(samples);
    let boundary = format!("----ovi{}", uuid::Uuid::new_v4().simple());
    let mut body = Vec::with_capacity(wav.len() + 256);
    let head = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\nContent-Type: audio/wav\r\n\r\n"
    );
    body.extend_from_slice(head.as_bytes());
    body.extend_from_slice(&wav);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let endpoint = format!("{url}/v1/audio/transcriptions");
    let resp = ureq::post(&endpoint)
        .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
        .timeout(Duration::from_secs(110))
        .send_bytes(&body)
        .map_err(|e| format!("speech-studio request failed: {e}"))?;
    let text = resp.into_string().map_err(|e| format!("speech-studio response: {e}"))?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("speech-studio response is not JSON: {e}"))?;
    value
        .get("text")
        .and_then(|t| t.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "speech-studio response has no `text`".to_string())
}
