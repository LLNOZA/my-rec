//! 音声ファイル：取得中の5分ごとの WAV、区間の WAV、停止後の圧縮（設計書 4.4）
use anyhow::Result;
use std::path::{Path, PathBuf};

pub const RATE: u32 = 16_000;
const CHUNK_SAMPLES: usize = RATE as usize * 300; // 5分

fn spec() -> hound::WavSpec {
    hound::WavSpec { channels: 1, sample_rate: RATE, bits_per_sample: 16, sample_format: hound::SampleFormat::Int }
}

pub fn write_wav(path: &Path, samples: &[i16]) -> Result<()> {
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    let tmp = path.with_extension("wav.part");
    {
        let mut w = hound::WavWriter::create(&tmp, spec())?;
        for &s in samples {
            w.write_sample(s)?;
        }
        w.finalize()?;
    }
    std::fs::rename(&tmp, path)?; // 書き終えてから名前を変える：途中で落ちても壊れたファイルを残さない
    Ok(())
}

pub fn read_wav_16k_mono(path: &Path) -> Result<Vec<i16>> {
    let mut r = hound::WavReader::open(path)?;
    let sp = r.spec();
    anyhow::ensure!(sp.sample_rate == RATE && sp.channels == 1 && sp.bits_per_sample == 16, "need 16kHz mono s16: {}", path.display());
    Ok(r.samples::<i16>().collect::<Result<Vec<_>, _>>()?)
}

/// 取得中の音声を5分ごとの WAV に書く。各ファイルは書き込みのたびにヘッダーを更新するので、落ちても読める
pub struct ChunkWriter {
    dir: PathBuf,
    prefix: String,
    index: usize,
    written: usize,
    w: Option<hound::WavWriter<std::io::BufWriter<std::fs::File>>>,
    pub files: Vec<PathBuf>,
}
impl ChunkWriter {
    pub fn new(dir: &Path, prefix: &str) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        Ok(ChunkWriter { dir: dir.to_path_buf(), prefix: prefix.to_string(), index: 0, written: 0, w: None, files: vec![] })
    }
    pub fn write(&mut self, samples: &[i16]) -> Result<()> {
        let mut rest = samples;
        while !rest.is_empty() {
            if self.w.is_none() {
                let p = self.dir.join(format!("{}-{:03}.wav", self.prefix, self.index));
                self.w = Some(hound::WavWriter::create(&p, spec())?);
                self.files.push(p);
                self.written = 0;
            }
            let n = (CHUNK_SAMPLES - self.written).min(rest.len());
            let w = self.w.as_mut().unwrap();
            for &s in &rest[..n] {
                w.write_sample(s)?;
            }
            w.flush()?;
            self.written += n;
            rest = &rest[n..];
            if self.written >= CHUNK_SAMPLES {
                if let Some(w) = self.w.take() {
                    w.finalize()?;
                }
                self.index += 1;
            }
        }
        Ok(())
    }
    pub fn finish(&mut self) -> Result<Vec<PathBuf>> {
        if let Some(w) = self.w.take() {
            w.finalize()?;
        }
        Ok(self.files.clone())
    }
}

/// 5分ごとの WAV をつないで、1つの圧縮ファイル（AAC .m4a）にする。成功したら WAV を消す。
/// macOS は afconvert（OS 標準）を使う。失敗したら WAV を1つにまとめて残す。
pub fn finalize_track(chunks: &[PathBuf], out_m4a: &Path) -> Result<PathBuf> {
    let mut all: Vec<i16> = Vec::new();
    for c in chunks {
        if let Ok(mut r) = hound::WavReader::open(c) {
            all.extend(r.samples::<i16>().filter_map(|s| s.ok()));
        }
    }
    let joined = out_m4a.with_extension("wav");
    write_wav(&joined, &all)?;
    let ok = std::process::Command::new("/usr/bin/afconvert")
        .args(["-f", "m4af", "-d", "aac", "-b", "32000"])
        .arg(&joined)
        .arg(out_m4a)
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    for c in chunks {
        let _ = std::fs::remove_file(c);
    }
    if ok {
        let _ = std::fs::remove_file(&joined);
        Ok(out_m4a.to_path_buf())
    } else {
        Ok(joined)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chunk_writer_is_readable_without_finish() {
        let d = tempfile::tempdir().unwrap();
        let mut w = ChunkWriter::new(d.path(), "mic").unwrap();
        w.write(&vec![100i16; 16000]).unwrap();
        // finish せずに（落ちた想定で）読める
        let p = &w.files[0];
        let r = hound::WavReader::open(p).unwrap();
        assert_eq!(r.len(), 16000);
    }
}
