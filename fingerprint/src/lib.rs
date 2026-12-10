use base64::Engine;
use rusty_chromaprint::{Configuration, FingerprintCompressor, Fingerprinter};
use wasm_bindgen::prelude::*;

/// AcoustID-compatible Chromaprint fingerprint (compressed, URL-safe base64, no pad)
/// of interleaved i16 PCM. Returns null on too-short/failed input.
#[wasm_bindgen]
pub fn fingerprint(samples: &[i16], sample_rate: u32, channels: u32) -> Option<String> {
    let config = Configuration::preset_test2(); // AcoustID algorithm 2
    let mut printer = Fingerprinter::new(&config);
    printer.start(sample_rate, channels).ok()?;
    printer.consume(samples);
    printer.finish();
    let raw = printer.fingerprint();
    if raw.is_empty() {
        return None;
    }
    let compressed = FingerprintCompressor::from(&config).compress(raw);
    Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(compressed))
}

#[cfg(feature = "decode")]
mod decode {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    /// The first `max_seconds` of an encoded file (MP4/AAC), decoded and downmixed to mono i16 —
    /// the same shape the browser hands `fingerprint` (src/htl/fingerprint/downmix.ts: the mean of
    /// the first two channels, clamped, scaled asymmetrically). Returns (samples, sample_rate).
    pub fn decode_mono(bytes: Vec<u8>, max_seconds: u32) -> Option<(Vec<i16>, u32)> {
        let mss = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
        let mut hint = Hint::new();
        hint.with_extension("m4a");
        let probed = symphonia::default::get_probe()
            .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
            .ok()?;
        let mut format = probed.format;
        let track = format.tracks().iter().find(|t| t.codec_params.codec != CODEC_TYPE_NULL)?;
        let track_id = track.id;
        let sample_rate = track.codec_params.sample_rate?;
        let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).ok()?;
        let want = (sample_rate as usize) * (max_seconds as usize);
        let mut mono: Vec<i16> = Vec::with_capacity(want);
        let mut buf: Option<SampleBuffer<f32>> = None;
        while mono.len() < want {
            let packet = match format.next_packet() {
                Ok(p) => p,
                Err(_) => break, // end of stream, or a container error: fingerprint what we have
            };
            if packet.track_id() != track_id {
                continue;
            }
            let decoded = match decoder.decode(&packet) {
                Ok(d) => d,
                Err(Error::DecodeError(_)) => continue, // one bad packet is not the whole file
                Err(_) => break,
            };
            let spec = *decoded.spec();
            let ch = spec.channels.count().max(1);
            let b = buf.get_or_insert_with(|| SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
            if b.capacity() < decoded.capacity() * ch {
                *b = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
            }
            b.copy_interleaved_ref(decoded);
            for frame in b.samples().chunks(ch) {
                let mut s = if ch >= 2 { (frame[0] + frame[1]) * 0.5 } else { frame[0] };
                s = s.clamp(-1.0, 1.0);
                mono.push((if s < 0.0 { s * 32768.0 } else { s * 32767.0 }).round() as i16);
                if mono.len() >= want {
                    break;
                }
            }
        }
        if mono.is_empty() {
            None
        } else {
            Some((mono, sample_rate))
        }
    }
}

/// The server's own fingerprint of an encoded file (MP4/AAC): decode the first `max_seconds`,
/// downmix, fingerprint. Null when the file cannot be decoded or is under 10 s — the caller then
/// identifies from the catalogues alone, never from a client's fingerprint.
#[cfg(feature = "decode")]
#[wasm_bindgen]
pub fn fingerprint_encoded(bytes: Vec<u8>, max_seconds: u32) -> Option<String> {
    let (mono, sr) = decode::decode_mono(bytes, max_seconds)?;
    if mono.len() < (sr as usize) * 10 {
        return None;
    }
    fingerprint(&mono, sr, 1)
}

#[cfg(all(test, feature = "decode"))]
mod tests {
    // Native check against a real cached file: HTL_FP_SAMPLE=/path/to.m4a cargo test --features decode
    #[test]
    fn decodes_a_cached_dash_mp4() {
        let Ok(path) = std::env::var("HTL_FP_SAMPLE") else { return };
        let bytes = std::fs::read(path).expect("sample");
        let (mono, sr) = super::decode::decode_mono(bytes.clone(), 120).expect("decodes");
        assert_eq!(sr, 44100);
        assert!(mono.len() >= 44100 * 100, "got {} samples", mono.len());
        let fp = super::fingerprint_encoded(bytes, 120).expect("fingerprints");
        println!("FP {} chars: {}…", fp.len(), &fp[..40]);
    }

    fn raw(mono: &[i16], sr: u32) -> Vec<u32> {
        let config = rusty_chromaprint::Configuration::preset_test2();
        let mut p = rusty_chromaprint::Fingerprinter::new(&config);
        p.start(sr, 1).unwrap();
        p.consume(mono);
        p.finish();
        p.fingerprint().to_vec()
    }

    // Parity with the BROWSER's input: HTL_FP_REF_PCM = s16le mono PCM of the same file at 48 kHz
    // (what decodeAudioData hands the client at a 48 kHz AudioContext, downmixed the same way).
    #[test]
    fn matches_the_browser_shape() {
        let (Ok(path), Ok(refp)) = (std::env::var("HTL_FP_SAMPLE"), std::env::var("HTL_FP_REF_PCM")) else { return };
        let (mono, sr) = super::decode::decode_mono(std::fs::read(path).unwrap(), 120).unwrap();
        let bytes = std::fs::read(refp).unwrap();
        let reference: Vec<i16> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).take(48_000 * 120).collect();
        let (a, b) = (raw(&mono, sr), raw(&reference, 48_000));
        let n = a.len().min(b.len());
        let bits: u32 = a.iter().zip(&b).take(n).map(|(x, y)| (x ^ y).count_ones()).sum();
        let ber = bits as f64 / (n as f64 * 32.0);
        println!("server {} items, browser-shape {} items, bit error rate {:.4}", a.len(), b.len(), ber);
        assert!(ber < 0.10, "fingerprints diverge: BER {ber}");
    }
}
