use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn transcribe_uses_local_russian_pack_without_creating_config() {
    let root = std::env::temp_dir().join(uuid::Uuid::new_v4().simple().to_string());
    let config = root.join("config.json");
    let mut child = Command::new(env!("CARGO_BIN_EXE_opencode-voice-input-core"))
        .arg("transcribe")
        .env("OVI_CONFIG", &config)
        .env("OVI_MODELS", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(
        b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\x02\0\0\0\0\0",
    ).unwrap();
    let output = child.wait_with_output().unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert!(error.contains("en-ru-uk.tzf"), "{error}");
    assert!(!root.exists());
}
