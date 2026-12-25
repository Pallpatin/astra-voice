use opencode_voice_input_core::config::{self, Config};
use std::path::Path;

#[test]
fn default_config_has_expected_values() {
    let cfg = Config::default();
    assert_eq!(cfg.engine, "tinyasr");
    assert_eq!(cfg.language, "ru");
    assert_eq!(cfg.tinyasr.pack, "en-ru-uk");
    assert_eq!(cfg.speech_studio.url, "http://127.0.0.1:8797");
}

#[test]
fn paths_follow_appdata_layout() {
    let appdata = Path::new(r"C:\Users\test\AppData\Roaming");
    let local = Path::new(r"C:\Users\test\AppData\Local");
    assert_eq!(
        config::config_path_in(appdata),
        appdata.join("opencode-voice-input").join("config.json")
    );
    assert_eq!(
        config::models_dir_in(local),
        local.join("opencode-voice-input").join("models")
    );
    assert_eq!(config::endpoint_path_in(appdata), appdata.join("hex").join("local-api.json"));
    assert_eq!(
        config::bin_dir_in(local),
        local.join("opencode-voice-input").join("bin")
    );
}

#[test]
fn load_or_create_writes_defaults_and_roundtrips() {
    let dir = std::env::temp_dir().join(format!("ovi-config-test-{}", uuid::Uuid::new_v4().simple()));
    let path = dir.join("config.json");
    let created = config::load_or_create_at(&path).expect("create config");
    assert_eq!(created, Config::default());
    assert!(path.is_file());

    let mut changed = created.clone();
    changed.language = "en".into();
    changed.engine = "speech-studio".into();
    std::fs::write(&path, serde_json::to_string_pretty(&changed).unwrap()).unwrap();

    let read_back = config::load_or_create_at(&path).expect("read config");
    assert_eq!(read_back.language, "en");
    assert_eq!(read_back.engine, "speech-studio");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn camel_case_speech_studio_field() {
    let raw = r#"{"engine":"speech-studio","language":"ru","tinyasr":{"pack":"en-ru-uk"},"speechStudio":{"url":"http://127.0.0.1:9999"}}"#;
    let cfg: Config = serde_json::from_str(raw).unwrap();
    assert_eq!(cfg.speech_studio.url, "http://127.0.0.1:9999");
    let out = serde_json::to_string(&cfg).unwrap();
    assert!(out.contains("speechStudio"));
}
