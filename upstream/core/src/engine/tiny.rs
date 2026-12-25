use super::{Dictation, Engine, Job, Partial};
use crate::capture;
use crate::models::ModelPaths;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tinyasr::{Event, Files, Models, Options, Session, Word};

/// TinyASR's `Models` is used by one dictation session at a time: the HTTP layer
/// allows one active dictation, and `serial` keeps a cancelled dictation thread
/// that is still finishing from overlapping with the next one.
struct SharedModels(Models);
unsafe impl Send for SharedModels {}
unsafe impl Sync for SharedModels {}

pub struct TinyAsrEngine {
    models: Arc<SharedModels>,
    serial: Arc<Mutex<()>>,
    language: String,
    chunk_samples: usize,
}

impl TinyAsrEngine {
    pub fn new(paths: &ModelPaths, language: &str) -> anyhow::Result<Self> {
        let asr = std::fs::read(&paths.asr)
            .map_err(|e| anyhow::anyhow!("cannot read model {}: {e}", paths.asr.display()))?;
        let vad = std::fs::read(&paths.vad)
            .map_err(|e| anyhow::anyhow!("cannot read model {}: {e}", paths.vad.display()))?;
        let mut models = Models::load(Files { asr: &asr, vad: &vad })
            .map_err(|e| anyhow::anyhow!("tinyasr: {e}"))?;
        let languages = models.langs();
        if !languages.iter().any(|l| l.eq_ignore_ascii_case(language)) {
            anyhow::bail!(
                "tinyasr model has no language `{language}` (available: {})",
                languages.join(", ")
            );
        }
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().min(16))
            .unwrap_or(4);
        models.set_threads(threads);
        let chunk_samples = ((models.chunk_ms() as usize) * 16).max(1600);
        Ok(Self {
            models: Arc::new(SharedModels(models)),
            serial: Arc::new(Mutex::new(())),
            language: language.to_string(),
            chunk_samples,
        })
    }

    /// Transcribe in-memory mono audio sampled at 16 kHz.
    pub fn transcribe(&self, samples: &[f32]) -> String {
        let _serial = self.serial.lock().unwrap_or_else(|e| e.into_inner());
        let options = Options {
            start_lang: self.language.clone(),
            ..Options::default()
        };
        let mut session = Session::new(&self.models.0, &[self.language.as_str()], options);
        let mut committed = Vec::new();
        let mut tentative = String::new();
        for chunk in samples.chunks(self.chunk_samples) {
            apply_events(session.push(chunk), &mut committed, &mut tentative);
        }
        apply_events(session.finish(), &mut committed, &mut tentative);
        join_words(&committed)
    }
}

impl Engine for TinyAsrEngine {
    fn name(&self) -> &'static str {
        "tinyasr"
    }

    fn supports_partials(&self) -> bool {
        true
    }

    fn start(&self) -> Result<Box<dyn Dictation>, String> {
        let models = self.models.clone();
        let serial = self.serial.clone();
        let language = self.language.clone();
        let chunk_samples = self.chunk_samples;
        Job::spawn(move |partial: Arc<Mutex<Partial>>, stop: &std::sync::mpsc::Receiver<()>| {
            run_dictation(&models.0, &serial, &language, chunk_samples, &partial, stop)
        })
    }
}

fn join_words(words: &[Word]) -> String {
    let mut out = String::new();
    for (i, w) in words.iter().enumerate() {
        if i > 0 && !w.join && !out.is_empty() {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
    out
}

fn apply_events(events: Vec<Event>, committed: &mut Vec<Word>, tentative: &mut String) {
    for event in events {
        match event {
            Event::Commit(words) => committed.extend(words),
            Event::Replace(words) => *committed = words,
            Event::Partial { open, tail } => {
                let mut all = open;
                all.extend(tail);
                *tentative = join_words(&all);
            }
            _ => {}
        }
    }
}

fn snapshot(committed: &[Word], tentative: &str) -> Partial {
    Partial {
        stable: join_words(committed),
        tentative: tentative.to_string(),
    }
}

fn run_dictation(
    models: &Models,
    serial: &Mutex<()>,
    language: &str,
    chunk_samples: usize,
    partial: &Mutex<Partial>,
    stop: &std::sync::mpsc::Receiver<()>,
) -> Result<String, String> {
    let _serial = serial.lock().unwrap_or_else(|e| e.into_inner());
    let started = std::time::Instant::now();
    let mut options = Options::default();
    options.start_lang = language.to_string();
    options.clock = Some(Box::new(move || started.elapsed().as_secs_f64()));
    let mut session = Session::new(models, &[language], options);
    let mut committed: Vec<Word> = Vec::new();
    let mut tentative = String::new();
    let capture = capture::start()?;
    let mut pending: Vec<f32> = Vec::with_capacity(chunk_samples);
    loop {
        match capture.rx.recv_timeout(Duration::from_millis(20)) {
            Ok(chunk) => {
                pending.extend_from_slice(&chunk);
                while pending.len() >= chunk_samples {
                    let rest = pending.split_off(chunk_samples);
                    let chunk = std::mem::replace(&mut pending, rest);
                    let events = session.push(&chunk);
                    apply_events(events, &mut committed, &mut tentative);
                }
                let snapshot = snapshot(&committed, &tentative);
                *partial.lock().unwrap_or_else(|e| e.into_inner()) = snapshot;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if stop.try_recv().is_ok() {
            break;
        }
    }
    drop(capture);
    if !pending.is_empty() {
        let events = session.push(&pending);
        apply_events(events, &mut committed, &mut tentative);
    }
    let events = session.finish();
    apply_events(events, &mut committed, &mut tentative);
    Ok(join_words(&committed))
}
