use anyhow::{Context, Result, anyhow};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelPaths {
    pub asr: PathBuf,
    pub vad: PathBuf,
}

pub fn model_paths(dir: &Path, pack: &str) -> ModelPaths {
    ModelPaths {
        asr: dir.join(format!("{pack}.tzf")),
        vad: dir.join("silero_vad.onnx"),
    }
}

pub fn gunzip_bytes(data: &[u8]) -> Result<Vec<u8>> {
    let mut decoder = flate2::read::GzDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).context("not a valid gzip stream")?;
    Ok(out)
}

pub fn url_for(file: &str) -> String {
    format!("https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/{file}")
}

pub fn fetch_url(url: &str) -> Result<Vec<u8>> {
    let resp = ureq::get(url)
        .timeout(Duration::from_secs(300))
        .call()
        .map_err(|e| anyhow!("cannot download {url}: {e}"))?;
    let mut buf = Vec::new();
    resp.into_reader().read_to_end(&mut buf).with_context(|| format!("cannot read {url}"))?;
    Ok(buf)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, bytes).with_context(|| format!("cannot write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("cannot write {}", path.display()))
}

pub fn install_with(dir: &Path, pack: &str, mut fetch: impl FnMut(&str) -> Result<Vec<u8>>) -> Result<ModelPaths> {
    let paths = model_paths(dir, pack);
    if paths.asr.is_file() && paths.vad.is_file() {
        return Ok(paths);
    }
    std::fs::create_dir_all(dir).with_context(|| format!("cannot create models dir {}", dir.display()))?;
    if !paths.asr.is_file() {
        let url = url_for(&format!("{pack}.tzf.gz"));
        let gz = fetch(&url)?;
        let raw = gunzip_bytes(&gz).with_context(|| format!("bad gzip from {url}"))?;
        write_atomic(&paths.asr, &raw)?;
    }
    if !paths.vad.is_file() {
        let url = url_for("silero_vad.onnx.gz");
        let gz = fetch(&url)?;
        let raw = gunzip_bytes(&gz).with_context(|| format!("bad gzip from {url}"))?;
        write_atomic(&paths.vad, &raw)?;
    }
    Ok(paths)
}

pub fn install(dir: &Path, pack: &str) -> Result<ModelPaths> {
    install_with(dir, pack, fetch_url)
}
