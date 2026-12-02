//! Recording from this computer's microphone (Library > Record).
//!
//! cpal captures the default input device on a thread of its own (a cpal
//! stream is not `Send` everywhere); the callback mixes to mono 16-bit and
//! hands blocks to that thread, which streams them to a WAV in
//! `<library>/.partial/`, so a long recording never sits in memory. Saving
//! moves the file into the library under the pseudo device `computer`
//! ("This computer") like an import: `<library>/This computer/<YYYY-MM-DD>/<name>__<id8>.wav`,
//! id = the first 32 hex digits of the WAV's SHA-256.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc,
    },
    thread::JoinHandle,
    time::Duration,
};

use chrono::{Local, TimeZone};
use cpal::{
    FromSample, SizedSample,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use serde::Serialize;

use crate::{
    audio_import::{LibraryEntry, add_to_library, hash_file},
    db::{Db, RecordingRow},
};

/// The pseudo device that recordings made on this computer belong to.
pub const MIC_DEVICE_ID: &str = "computer";
pub const MIC_DEVICE_NAME: &str = "This computer";

/// What the Record panel shows while recording.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MicStatus {
    pub elapsed_ms: u64,
    /// Peak level since the last status, 0 to 1.
    pub level: f32,
    pub input: String,
    /// Set when the input failed (e.g. unplugged); what was captured is kept.
    pub error: Option<String>,
}

struct Captured {
    frames: u64,
    sample_rate: u32,
}

/// A recording in progress. Dropping it without `finish` discards it.
pub struct MicRecording {
    stop: Arc<AtomicBool>,
    peak: Arc<AtomicU32>,
    error: Arc<Mutex<Option<String>>>,
    thread: Option<JoinHandle<Result<Captured, String>>>,
    partial: PathBuf,
    input: String,
    started_ms: i64,
    pub user_id: i64,
    pub library: PathBuf,
}

impl MicRecording {
    /// Opens the default input device and starts writing. Fails if there is
    /// no microphone or the system refuses access.
    pub fn start(library: &Path, user_id: i64, now_ms: i64) -> Result<Self, String> {
        let dir = library.join(".partial");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let partial = dir.join(format!("mic-{now_ms}.wav.part"));
        let stop = Arc::new(AtomicBool::new(false));
        let peak = Arc::new(AtomicU32::new(0));
        let error = Arc::new(Mutex::new(None));
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<String, String>>(1);

        let thread = {
            let (stop, peak, error, partial) = (stop.clone(), peak.clone(), error.clone(), partial.clone());
            std::thread::Builder::new()
                .name("mic-record".into())
                .spawn(move || capture(&partial, &stop, &peak, &error, ready_tx))
                .map_err(|e| e.to_string())?
        };
        match ready_rx.recv() {
            Ok(Ok(input)) => Ok(Self {
                stop,
                peak,
                error,
                thread: Some(thread),
                partial,
                input,
                started_ms: now_ms,
                user_id,
                library: library.to_path_buf(),
            }),
            Ok(Err(e)) => {
                let _ = thread.join();
                let _ = std::fs::remove_file(&partial);
                Err(e)
            }
            Err(_) => {
                let result = thread.join();
                let _ = std::fs::remove_file(&partial);
                Err(match result {
                    Ok(Err(e)) => e,
                    _ => "the recorder stopped unexpectedly".into(),
                })
            }
        }
    }

    pub fn status(&self, now_ms: i64) -> MicStatus {
        MicStatus {
            elapsed_ms: (now_ms - self.started_ms).max(0) as u64,
            level: f32::from_bits(self.peak.swap(0, Ordering::Relaxed)),
            input: self.input.clone(),
            error: self.error.lock().unwrap().clone(),
        }
    }

    /// Stops capturing. With `save`, adds the recording to the library and
    /// returns its row; otherwise (or if nothing was captured) deletes it.
    pub fn finish(mut self, db: &Mutex<Db>, save: bool, now_ms: i64) -> Result<Option<RecordingRow>, String> {
        let captured = self.stop_thread();
        let captured = match captured {
            Ok(c) if save && c.frames > 0 => c,
            Ok(_) => {
                let _ = std::fs::remove_file(&self.partial);
                return Ok(None);
            }
            Err(e) => {
                let _ = std::fs::remove_file(&self.partial);
                return Err(e);
            }
        };
        let id = match hash_file(&self.partial) {
            Ok(hash) => hash[..32].to_string(),
            Err(e) => {
                let _ = std::fs::remove_file(&self.partial);
                return Err(e.to_string());
            }
        };
        let name = recording_name(self.started_ms);
        let entry = LibraryEntry {
            device_id: MIC_DEVICE_ID,
            device_name: MIC_DEVICE_NAME,
            name: &name,
            id: &id,
            created_ms: self.started_ms,
            duration_ms: captured.frames * 1000 / captured.sample_rate.max(1) as u64,
        };
        add_to_library(db, self.user_id, &self.library, &self.partial, &entry, now_ms).map(Some)
    }

    fn stop_thread(&mut self) -> Result<Captured, String> {
        self.stop.store(true, Ordering::Release);
        match self.thread.take().map(|t| t.join()) {
            Some(Ok(result)) => result,
            Some(Err(_)) => Err("the recorder stopped unexpectedly".into()),
            None => Err("already stopped".into()),
        }
    }
}

impl Drop for MicRecording {
    fn drop(&mut self) {
        if self.thread.is_some() {
            let _ = self.stop_thread();
            let _ = std::fs::remove_file(&self.partial);
        }
    }
}

/// "Recording 2026-12-03 14-05-12.wav", local time.
fn recording_name(started_ms: i64) -> String {
    let when = Local.timestamp_millis_opt(started_ms).single().unwrap_or_else(Local::now);
    format!("Recording {}.wav", when.format("%Y-%m-%d %H-%M-%S"))
}

/// The capture thread: opens the stream, reports readiness, writes blocks
/// until `stop`, then finalizes the WAV.
fn capture(
    partial: &Path,
    stop: &AtomicBool,
    peak: &Arc<AtomicU32>,
    error: &Arc<Mutex<Option<String>>>,
    ready: mpsc::SyncSender<Result<String, String>>,
) -> Result<Captured, String> {
    let fail = |e: String| {
        let _ = ready.send(Err(e.clone()));
        Err(e)
    };
    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        return fail("No microphone found. Connect one or pick an input in the system sound settings.".into());
    };
    let input = device.name().unwrap_or_else(|_| "Microphone".into());
    let config = match device.default_input_config() {
        Ok(c) => c,
        Err(e) => return fail(format!("Cannot use {input}: {e}")),
    };
    let sample_rate = config.sample_rate().0;
    let channels = config.channels().max(1) as usize;
    let spec = hound::WavSpec { channels: 1, sample_rate, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut writer = match hound::WavWriter::create(partial, spec) {
        Ok(w) => w,
        Err(e) => return fail(format!("Cannot write the recording: {e}")),
    };

    let (tx, rx) = mpsc::channel::<Vec<i16>>();
    let stream_config: cpal::StreamConfig = config.config();
    let stream = match config.sample_format() {
        cpal::SampleFormat::F32 => build::<f32>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        cpal::SampleFormat::I16 => build::<i16>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        cpal::SampleFormat::I32 => build::<i32>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        cpal::SampleFormat::U16 => build::<u16>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        cpal::SampleFormat::U8 => build::<u8>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        cpal::SampleFormat::F64 => build::<f64>(&device, &stream_config, channels, tx, peak.clone(), error.clone()),
        other => Err(format!("unsupported sample format {other}")),
    };
    let stream = match stream.and_then(|s| s.play().map(|_| s).map_err(|e| e.to_string())) {
        Ok(s) => s,
        Err(e) => {
            drop(writer);
            return fail(format!("Cannot record from {input}: {e}"));
        }
    };
    let _ = ready.send(Ok(input));

    let mut frames = 0u64;
    let mut write = |block: Vec<i16>, writer: &mut hound::WavWriter<_>| -> Result<(), String> {
        frames += block.len() as u64;
        let mut w = writer.get_i16_writer(block.len() as u32);
        for s in block {
            w.write_sample(s);
        }
        w.flush().map_err(|e| e.to_string())
    };
    while !stop.load(Ordering::Acquire) {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(block) => write(block, &mut writer)?,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    drop(stream);
    while let Ok(block) = rx.try_recv() {
        write(block, &mut writer)?;
    }
    writer.finalize().map_err(|e| e.to_string())?;
    Ok(Captured { frames, sample_rate })
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    channels: usize,
    tx: mpsc::Sender<Vec<i16>>,
    peak: Arc<AtomicU32>,
    error: Arc<Mutex<Option<String>>>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                let mut max = 0f32;
                let block: Vec<i16> = data
                    .chunks(channels)
                    .map(|frame| {
                        let sum: f32 = frame.iter().map(|&s| s.to_sample::<f32>()).sum();
                        let v = (sum / frame.len() as f32).clamp(-1.0, 1.0);
                        max = max.max(v.abs());
                        (v * i16::MAX as f32) as i16
                    })
                    .collect();
                let _ = peak.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
                    (max > f32::from_bits(old)).then_some(max.to_bits())
                });
                let _ = tx.send(block);
            },
            move |e| {
                *error.lock().unwrap() = Some(e.to_string());
            },
            None,
        )
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_recordings_by_local_time() {
        let ms = Local.with_ymd_and_hms(2026, 12, 3, 14, 5, 12).unwrap().timestamp_millis();
        assert_eq!(recording_name(ms), "Recording 2026-12-03 14-05-12.wav");
    }

    /// Records 1.5 s from the real default microphone. Needs one.
    #[test]
    #[ignore]
    fn records_from_the_default_microphone() {
        let dir = tempfile::tempdir().unwrap();
        let db = Mutex::new(Db::open_in_memory().unwrap());
        let user = db.lock().unwrap().create_user("u", "h", &dir.path().to_string_lossy(), 0).unwrap();
        let now = crate::sync::now_ms();
        let rec = MicRecording::start(dir.path(), user.id, now).unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        println!("{:?}", rec.status(crate::sync::now_ms()));
        let row = rec.finish(&db, true, crate::sync::now_ms()).unwrap().expect("saved");
        println!("{row:?}");
        assert!(row.duration_ms > 1000, "{}", row.duration_ms);
        assert!(Path::new(&row.path).exists());
        assert!(!dir.path().join(".partial").read_dir().unwrap().any(|_| true));
    }
}
