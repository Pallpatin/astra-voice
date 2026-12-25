use serde::Serialize;
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub mod speech_studio;
pub mod stub;
pub mod tiny;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Partial {
    pub stable: String,
    pub tentative: String,
}

pub trait Dictation: Send + Sync {
    fn partial(&self) -> Partial;
    fn finish(&self) -> Result<String, String>;
    fn cancel(&self);
}

pub trait Engine: Send + Sync {
    fn name(&self) -> &'static str;
    fn supports_partials(&self) -> bool {
        false
    }
    fn start(&self) -> Result<Box<dyn Dictation>, String>;
}

/// Channels shared between a dictation thread and the HTTP handler.
struct Job {
    partial: Arc<Mutex<Partial>>,
    stop: Mutex<Option<Sender<()>>>,
    result: Mutex<Option<Receiver<Result<String, String>>>>,
    join: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl Job {
    fn spawn<F>(runner: F) -> Result<Box<dyn Dictation>, String>
    where
        F: FnOnce(Arc<Mutex<Partial>>, &Receiver<()>) -> Result<String, String> + Send + 'static,
    {
        let partial = Arc::new(Mutex::new(Partial::default()));
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<Result<String, String>>();
        let partial_thread = partial.clone();
        let handle = std::thread::Builder::new()
            .name("dictation".into())
            .spawn(move || {
                let res = runner(partial_thread, &stop_rx);
                let _ = done_tx.send(res);
            })
            .map_err(|e| format!("cannot start dictation thread: {e}"))?;
        Ok(Box::new(Job {
            partial,
            stop: Mutex::new(Some(stop_tx)),
            result: Mutex::new(Some(done_rx)),
            join: Mutex::new(Some(handle)),
        }))
    }
}

impl Dictation for Job {
    fn partial(&self) -> Partial {
        self.partial.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn finish(&self) -> Result<String, String> {
        if let Some(tx) = self.stop.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(());
        }
        let rx = self
            .result
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| "dictation already finished".to_string())?;
        let res = rx
            .recv_timeout(Duration::from_secs(120))
            .map_err(|_| "recognition timed out".to_string())?;
        if let Some(join) = self.join.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = join.join();
        }
        res
    }

    fn cancel(&self) {
        if let Some(tx) = self.stop.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(());
        }
    }
}
