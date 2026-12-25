use std::sync::mpsc::Receiver;

pub fn resample_to_16k(samples: &[f32], rate: u32) -> Vec<f32> {
    if rate == 16_000 {
        return samples.to_vec();
    }
    if samples.is_empty() || rate == 0 {
        return Vec::new();
    }
    let ratio = rate as f64 / 16_000.0;
    let out_len = ((samples.len() as f64) / ratio).round().max(1.0) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let idx = ((i as f64) * ratio).round() as usize;
        out.push(samples[idx.min(samples.len() - 1)]);
    }
    out
}

/// An open default microphone. The stream stays alive until this value is dropped;
/// `rx` yields 16 kHz mono f32 chunks.
pub struct Capture {
    _stream: cpal::Stream,
    pub rx: Receiver<Vec<f32>>,
}

pub fn start() -> Result<Capture, String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

    let host = cpal::default_host();
    let device = host.default_input_device().ok_or_else(|| "no default input microphone".to_string())?;
    let supported = device.default_input_config().map_err(|e| format!("microphone input config: {e}"))?;
    let format = supported.sample_format();
    let channels = (supported.channels() as usize).max(1);
    let rate = supported.sample_rate();
    let config: cpal::StreamConfig = supported.into();
    let (tx, rx) = std::sync::mpsc::channel::<Vec<f32>>();

    macro_rules! callback {
        ($ty:ty, $to_f:expr) => {{
            let tx = tx.clone();
            move |data: &[$ty], _: &cpal::InputCallbackInfo| {
                let mut mono = Vec::with_capacity(data.len() / channels);
                for frame in data.chunks(channels) {
                    mono.push(frame.iter().map(|&s| $to_f(s)).sum::<f32>() / channels as f32);
                }
                let chunk = resample_to_16k(&mono, rate);
                let _ = tx.send(chunk);
            }
        }};
    }
    let on_error = |e| eprintln!("[opencode-voice-input] microphone stream error: {e}");
    let stream = match format {
        cpal::SampleFormat::F32 => device.build_input_stream(config, callback!(f32, |s: f32| s), on_error, None),
        cpal::SampleFormat::I16 => {
            device.build_input_stream(config, callback!(i16, |s: i16| s as f32 / i16::MAX as f32), on_error, None)
        }
        cpal::SampleFormat::U16 => {
            device.build_input_stream(config, callback!(u16, |s: u16| (s as f32 - 32768.0) / 32768.0), on_error, None)
        }
        other => return Err(format!("microphone sample format {other:?} is not supported")),
    }
    .map_err(|e| format!("cannot open the microphone: {e}"))?;
    stream.play().map_err(|e| format!("cannot start the microphone: {e}"))?;
    Ok(Capture { _stream: stream, rx })
}
