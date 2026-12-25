use std::io::{self, Read};

const PCM_FORMAT: [u8; 16] = [1, 0, 1, 0, 128, 62, 0, 0, 0, 125, 0, 0, 2, 0, 16, 0];
const MAX_DATA_BYTES: u32 = 120 * 16_000 * 2;

pub fn read_pcm_wav(mut input: impl Read) -> io::Result<Vec<f32>> {
    let invalid = |message| io::Error::new(io::ErrorKind::InvalidData, message);
    let mut header = [0; 12];
    input.read_exact(&mut header)?;
    let size = u32::from_le_bytes(header[4..8].try_into().unwrap());
    if &header[..4] != b"RIFF" || &header[8..] != b"WAVE" || size < 4 {
        return Err(invalid("expected a RIFF/WAVE header"));
    }

    let mut chunks = input.take(u64::from(size - 4));
    let mut pcm_format = false;
    let mut samples = None;
    while chunks.limit() != 0 {
        let mut header = [0; 8];
        chunks.read_exact(&mut header)?;
        let size = u32::from_le_bytes(header[4..].try_into().unwrap());
        let padded = u64::from(size) + u64::from(size % 2);
        if padded > chunks.limit() {
            return Err(invalid("WAV chunk exceeds RIFF size"));
        }

        let mut chunk = chunks.by_ref().take(padded);
        match &header[..4] {
            b"fmt " => {
                if pcm_format || size < 16 {
                    return Err(invalid("invalid WAV format chunk"));
                }
                let mut format = [0; 16];
                chunk.read_exact(&mut format)?;
                if format != PCM_FORMAT {
                    return Err(invalid("expected 16 kHz mono PCM16 WAV"));
                }
                pcm_format = true;
            }
            b"data" => {
                if !pcm_format || samples.is_some() {
                    return Err(invalid("expected one WAV data chunk after the format chunk"));
                }
                if size == 0 || size % 2 != 0 || size > MAX_DATA_BYTES {
                    return Err(invalid("expected 1 to 1920000 PCM16 samples"));
                }
                let mut bytes = vec![0; size as usize];
                chunk.read_exact(&mut bytes)?;
                samples = Some(
                    bytes.chunks_exact(2)
                        .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0)
                        .collect(),
                );
            }
            _ => {}
        }
        let remaining = chunk.limit();
        if io::copy(&mut chunk, &mut io::sink())? != remaining {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated WAV chunk"));
        }
    }
    samples.ok_or_else(|| invalid("missing WAV data chunk"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(wav: &mut Vec<u8>, id: &[u8; 4], bytes: &[u8]) {
        wav.extend(id);
        wav.extend((bytes.len() as u32).to_le_bytes());
        wav.extend(bytes);
        if bytes.len() % 2 != 0 {
            wav.push(0);
        }
    }

    fn wav(format: &[u8], data: &[u8]) -> Vec<u8> {
        let mut wav = b"RIFF\0\0\0\0WAVE".to_vec();
        chunk(&mut wav, b"JUNK", &[1]);
        chunk(&mut wav, b"fmt ", format);
        chunk(&mut wav, b"data", data);
        let size = (wav.len() - 8) as u32;
        wav[4..8].copy_from_slice(&size.to_le_bytes());
        wav
    }

    const PCM: [u8; 16] = [1, 0, 1, 0, 128, 62, 0, 0, 0, 125, 0, 0, 2, 0, 16, 0];

    #[test]
    fn decodes_short_pcm_with_padded_metadata() {
        let input = wav(&PCM, &[0, 128, 0, 64, 255, 127]);
        assert_eq!(read_pcm_wav(&input[..]).unwrap(), [-1.0, 0.5, 32767.0 / 32768.0]);
    }

    #[test]
    fn rejects_wrong_format_and_malformed_data() {
        let mut stereo = PCM;
        stereo[2] = 2;
        assert!(read_pcm_wav(&wav(&stereo, &[0, 0])[..]).is_err());
        assert!(read_pcm_wav(&wav(&PCM, &[0])[..]).is_err());
        assert!(read_pcm_wav(&wav(&PCM, &[])[..]).is_err());
        let input = wav(&PCM, &[0, 0]);
        assert!(read_pcm_wav(&input[..input.len() - 1]).is_err());
    }

    #[test]
    fn accepts_at_most_120_seconds() {
        let data = vec![0; 120 * 16_000 * 2];
        assert_eq!(read_pcm_wav(&wav(&PCM, &data)[..]).unwrap().len(), data.len() / 2);
        let data = vec![0; data.len() + 2];
        assert!(read_pcm_wav(&wav(&PCM, &data)[..]).is_err());
    }
}
