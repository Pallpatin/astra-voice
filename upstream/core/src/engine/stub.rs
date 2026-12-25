use super::{Dictation, Engine, Partial};
use std::time::Instant;

pub struct StubEngine;

struct StubDictation {
    started: Instant,
}

impl Dictation for StubDictation {
    fn partial(&self) -> Partial {
        if self.started.elapsed().as_millis() < 400 {
            Partial { stable: "hello".into(), tentative: String::new() }
        } else {
            Partial { stable: "hello".into(), tentative: "world".into() }
        }
    }

    fn finish(&self) -> Result<String, String> {
        Ok("hello world".into())
    }

    fn cancel(&self) {}
}

impl Engine for StubEngine {
    fn name(&self) -> &'static str {
        "stub"
    }

    fn supports_partials(&self) -> bool {
        true
    }

    fn start(&self) -> Result<Box<dyn Dictation>, String> {
        Ok(Box::new(StubDictation { started: Instant::now() }))
    }
}
