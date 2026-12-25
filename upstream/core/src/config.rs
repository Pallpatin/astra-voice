use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    pub engine: String,
    pub language: String,
    pub tinyasr: TinyAsrCfg,
    pub speech_studio: SpeechStudioCfg,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TinyAsrCfg {
    pub pack: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SpeechStudioCfg {
    pub url: String,
}

impl Default for TinyAsrCfg {
    fn default() -> Self {
        Self { pack: "en-ru-uk".into() }
    }
}

impl Default for SpeechStudioCfg {
    fn default() -> Self {
        Self { url: "http://127.0.0.1:8797".into() }
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            engine: "tinyasr".into(),
            language: "ru".into(),
            tinyasr: TinyAsrCfg::default(),
            speech_studio: SpeechStudioCfg::default(),
        }
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn home() -> PathBuf {
    env_path("USERPROFILE").unwrap_or_else(|| PathBuf::from("."))
}

fn appdata_in_env() -> PathBuf {
    env_path("APPDATA").unwrap_or_else(|| home().join("AppData").join("Roaming"))
}

fn localappdata_in_env() -> PathBuf {
    env_path("LOCALAPPDATA").unwrap_or_else(|| home().join("AppData").join("Local"))
}

pub fn config_path_in(appdata: &Path) -> PathBuf {
    appdata.join("opencode-voice-input").join("config.json")
}

pub fn models_dir_in(localappdata: &Path) -> PathBuf {
    localappdata.join("opencode-voice-input").join("models")
}

pub fn endpoint_path_in(appdata: &Path) -> PathBuf {
    appdata.join("hex").join("local-api.json")
}

pub fn bin_dir_in(localappdata: &Path) -> PathBuf {
    localappdata.join("opencode-voice-input").join("bin")
}

pub fn config_path() -> PathBuf {
    env_path("OVI_CONFIG").unwrap_or_else(|| config_path_in(&appdata_in_env()))
}

pub fn models_dir() -> PathBuf {
    env_path("OVI_MODELS").unwrap_or_else(|| models_dir_in(&localappdata_in_env()))
}

pub fn endpoint_path() -> PathBuf {
    env_path("OVI_ENDPOINT").unwrap_or_else(|| endpoint_path_in(&appdata_in_env()))
}

pub fn load_at(path: &Path) -> Result<Config> {
    let raw = std::fs::read_to_string(path).with_context(|| format!("cannot read config {}", path.display()))?;
    let cfg: Config = serde_json::from_str(&raw).with_context(|| format!("invalid config JSON {}", path.display()))?;
    Ok(cfg)
}

pub fn load_or_create_at(path: &Path) -> Result<Config> {
    if path.exists() {
        return load_at(path);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("cannot create {}", parent.display()))?;
    }
    let cfg = Config::default();
    let json = serde_json::to_string_pretty(&cfg)?;
    std::fs::write(path, json).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(cfg)
}

pub fn load_or_create() -> Result<Config> {
    load_or_create_at(&config_path())
}
