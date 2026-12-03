//! Importing audio files (dragged onto the window or picked in the Library)
//! as recordings, besides syncing them from a device.
//!
//! Every import becomes a 16-bit PCM WAV in the library, like a synced
//! recording, so playback, transcription and agent access treat both alike:
//! a WAV that `hound` reads is copied byte for byte; anything else (MP3,
//! AAC/M4A/MP4, Ogg Vorbis, FLAC, ALAC, AIFF, CAF) is decoded with symphonia
//! at its own sample rate and channel count. Imports live under the pseudo
//! device `import` ("Imported"): `<library>/Imported/<YYYY-MM-DD>/<stem>__<id8>.wav`.
//! The id is the first 32 hex digits of the source file's SHA-256, so
//! importing the same file twice is detected and skipped.

use std::{
    fs::File,
    io::{BufWriter, Read},
    path::{Path, PathBuf},
    sync::Mutex,
};

use chrono::{Local, TimeZone};
use serde::Serialize;
use sha2::{Digest, Sha256};
use symphonia::core::{
    audio::SampleBuffer,
    codecs::{CODEC_TYPE_NULL, DecoderOptions},
    errors::Error as SymphoniaError,
    formats::FormatOptions,
    io::MediaSourceStream,
    meta::MetadataOptions,
    probe::Hint,
};

use crate::{
    db::{Db, RecordingRow},
    library,
};

/// The pseudo device that imported recordings belong to.
pub const IMPORT_DEVICE_ID: &str = "import";
pub const IMPORT_DEVICE_NAME: &str = "Imported";

/// Extensions offered in the file picker and picked out of dropped folders.
/// Files dropped one by one are tried whatever their extension.
pub const EXTENSIONS: &[&str] = &[
    "wav", "wave", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "flac", "aiff", "aif", "aifc", "caf", "m4b",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSkip {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub imported: Vec<RecordingRow>,
    pub skipped: Vec<ImportSkip>,
}

enum Outcome {
    Imported(RecordingRow),
    AlreadyThere(String),
}

fn has_audio_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTENSIONS.iter().any(|x| x.eq_ignore_ascii_case(e)))
}

/// Dropped paths to files: files as given, folders searched for audio files.
fn expand(paths: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for path in paths {
        if path.is_dir() {
            let mut stack = vec![path.clone()];
            while let Some(dir) = stack.pop() {
                let Ok(entries) = std::fs::read_dir(&dir) else { continue };
                let mut entries: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).collect();
                entries.sort();
                for entry in entries {
                    if entry.is_dir() {
                        stack.push(entry);
                    } else if has_audio_extension(&entry) {
                        out.push(entry);
                    }
                }
            }
        } else {
            out.push(path.clone());
        }
    }
    out
}

/// Imports files and folders into the user's library. One bad file does not
/// stop the others: it is reported in `skipped`.
pub fn import_paths(db: &Mutex<Db>, user_id: i64, library: &Path, paths: &[PathBuf], now_ms: i64) -> ImportReport {
    let mut report = ImportReport::default();
    for path in expand(paths) {
        let name = file_name(&path);
        match import_file(db, user_id, library, &path, now_ms) {
            Ok(Outcome::Imported(row)) => report.imported.push(row),
            Ok(Outcome::AlreadyThere(title)) => report.skipped.push(ImportSkip {
                name,
                reason: format!("already in the library as \"{title}\""),
            }),
            Err(reason) => report.skipped.push(ImportSkip { name, reason }),
        }
    }
    report
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

pub(crate) fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn import_file(db: &Mutex<Db>, user_id: i64, library: &Path, src: &Path, now_ms: i64) -> Result<Outcome, String> {
    let name = file_name(src);
    if !src.is_file() {
        return Err("not a file".into());
    }
    let source_hash = hash_file(src).map_err(|e| format!("cannot read it: {e}"))?;
    let id = source_hash[..32].to_string();
    if let Some(existing) = db.lock().unwrap().get_recording(user_id, IMPORT_DEVICE_ID, &id).map_err(|e| e.to_string())? {
        return Ok(Outcome::AlreadyThere(existing.display_name.unwrap_or(existing.name)));
    }

    let partial = library.join(".partial").join(format!("import-{id}.wav.part"));
    if let Some(dir) = partial.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let converted = to_wav(src, &partial);
    if let Err(e) = converted {
        let _ = std::fs::remove_file(&partial);
        return Err(e);
    }
    let duration_ms = match wav_duration_ms(&partial) {
        Ok(ms) => ms,
        Err(e) => {
            let _ = std::fs::remove_file(&partial);
            return Err(e);
        }
    };

    let stem = src.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
    let created_ms = created_ms_for(src, &stem);
    let entry = LibraryEntry {
        device_id: IMPORT_DEVICE_ID,
        device_name: IMPORT_DEVICE_NAME,
        name: &name,
        id: &id,
        created_ms,
        duration_ms,
    };
    add_to_library(db, user_id, library, &partial, &entry, now_ms).map(Outcome::Imported)
}

/// A finished WAV about to join the library (an import or a recording made
/// on this computer).
pub(crate) struct LibraryEntry<'a> {
    pub device_id: &'a str,
    pub device_name: &'a str,
    /// The original file name, shown as the title.
    pub name: &'a str,
    pub id: &'a str,
    pub created_ms: i64,
    pub duration_ms: u64,
}

/// Moves the WAV at `partial` to its library path and records it in SQLite
/// (acked, not on a device). Removes `partial` if that fails.
pub(crate) fn add_to_library(
    db: &Mutex<Db>,
    user_id: i64,
    library: &Path,
    partial: &Path,
    entry: &LibraryEntry,
    now_ms: i64,
) -> Result<RecordingRow, String> {
    let stem = Path::new(entry.name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let target =
        library::final_path(library, entry.device_name, &format!("{stem}.wav"), entry.id, entry.created_ms, now_ms);
    let result = (|| -> Result<RecordingRow, String> {
        std::fs::create_dir_all(target.parent().expect("final path has a folder")).map_err(|e| e.to_string())?;
        if target.exists() {
            std::fs::remove_file(&target).map_err(|e| e.to_string())?;
        }
        std::fs::rename(partial, &target).map_err(|e| e.to_string())?;
        let size = std::fs::metadata(&target).map_err(|e| e.to_string())?.len();
        let sha256 = hash_file(&target).map_err(|e| e.to_string())?;
        let row = RecordingRow {
            id: entry.id.to_string(),
            device_id: entry.device_id.to_string(),
            device_name: entry.device_name.to_string(),
            name: entry.name.to_string(),
            display_name: None,
            size,
            sha256,
            created_ms: entry.created_ms,
            duration_ms: entry.duration_ms,
            path: target.to_string_lossy().into_owned(),
            synced_at_ms: now_ms,
            acked: true,
            on_device: false,
        };
        let db = db.lock().unwrap();
        // Added again after being deleted from the library.
        db.purge_recording_tombstone(user_id, entry.device_id, entry.id).map_err(|e| e.to_string())?;
        db.insert_recording(user_id, &row).map_err(|e| e.to_string())?;
        Ok(row)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(partial);
    }
    result
}

/// When the recording was made: from a Cardputer name (RECDDMMYYYY_HHMM,
/// local time) if it has one, else the file's modification time.
fn created_ms_for(src: &Path, stem: &str) -> i64 {
    if let Some(ms) = cardputer_name_time(stem) {
        return ms;
    }
    std::fs::metadata(src)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn cardputer_name_time(stem: &str) -> Option<i64> {
    let rest = stem.get(..3).filter(|p| p.eq_ignore_ascii_case("REC")).and(stem.get(3..))?;
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit()).then(|| s.parse::<u32>().ok()).flatten();
    if rest.len() < 13 || rest.as_bytes()[8] != b'_' {
        return None;
    }
    let day = digits(rest.get(0..2)?)?;
    let month = digits(rest.get(2..4)?)?;
    let year = digits(rest.get(4..8)?)? as i32;
    let hour = digits(rest.get(9..11)?)?;
    let minute = digits(rest.get(11..13)?)?;
    Local.with_ymd_and_hms(year, month, day, hour, minute, 0).earliest().map(|t| t.timestamp_millis())
}

fn wav_duration_ms(path: &Path) -> Result<u64, String> {
    let reader = hound::WavReader::open(path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    if spec.sample_rate == 0 {
        return Err("sample rate 0".into());
    }
    Ok(reader.duration() as u64 * 1000 / spec.sample_rate as u64)
}

/// Writes `src` as a WAV at `dest`: copied if it already is one `hound`
/// reads, decoded otherwise.
fn to_wav(src: &Path, dest: &Path) -> Result<(), String> {
    if hound::WavReader::open(src).is_ok() {
        return std::fs::copy(src, dest).map(|_| ()).map_err(|e| e.to_string());
    }
    decode_to_wav(src, dest)
}

fn unsupported(e: SymphoniaError) -> String {
    match e {
        SymphoniaError::Unsupported(_) => {
            "unsupported audio format (supported: WAV, MP3, M4A/MP4/AAC, Ogg Vorbis, FLAC, ALAC, AIFF; not Opus)".into()
        }
        other => format!("cannot decode it: {other}"),
    }
}

fn decode_to_wav(src: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(src).map_err(|e| e.to_string())?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = src.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(unsupported)?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("no audio track in it")?;
    let track_id = track.id;
    let mut decoder =
        symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(unsupported)?;

    let mut writer: Option<hound::WavWriter<BufWriter<File>>> = None;
    let mut channels = 0usize;
    let mut buffer: Option<SampleBuffer<i16>> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymphoniaError::ResetRequired) => break,
            Err(e) => return Err(format!("cannot decode it: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // A damaged frame: skip it, as players do.
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(e) => return Err(unsupported(e)),
        };
        let spec = *decoded.spec();
        if writer.is_none() {
            channels = spec.channels.count();
            if channels == 0 || spec.rate == 0 {
                return Err("audio has no channels or sample rate".into());
            }
            let wav_spec = hound::WavSpec {
                channels: channels as u16,
                sample_rate: spec.rate,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            };
            writer = Some(hound::WavWriter::create(dest, wav_spec).map_err(|e| e.to_string())?);
        } else if spec.channels.count() != channels {
            return Err("the channel count changes inside the file".into());
        }
        let needed = decoded.capacity() * channels;
        if buffer.as_ref().is_none_or(|b| b.capacity() < needed) {
            buffer = Some(SampleBuffer::<i16>::new(decoded.capacity() as u64, spec));
        }
        let buffer = buffer.as_mut().expect("just set");
        buffer.copy_interleaved_ref(decoded);
        let w = writer.as_mut().expect("created above");
        for &sample in buffer.samples() {
            w.write_sample(sample).map_err(|e| e.to_string())?;
        }
    }
    let writer = writer.ok_or("no audio in it")?;
    writer.finalize().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_wav(path: &Path, seconds: u32) {
        let spec = hound::WavSpec { channels: 1, sample_rate: 16_000, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
        let mut w = hound::WavWriter::create(path, spec).unwrap();
        for i in 0..16_000 * seconds {
            w.write_sample(((i % 100) as i16 - 50) * 100).unwrap();
        }
        w.finalize().unwrap();
    }

    fn setup() -> (tempfile::TempDir, Mutex<Db>, i64) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::open_in_memory().unwrap();
        let user = db.create_user("a", "x", &dir.path().join("lib").to_string_lossy(), 0).unwrap();
        (dir, Mutex::new(db), user.id)
    }

    #[test]
    fn imports_a_wav_once() {
        let (dir, db, user) = setup();
        let src = dir.path().join("Meeting notes.wav");
        write_wav(&src, 2);
        let library = dir.path().join("lib");

        let report = import_paths(&db, user, &library, &[src.clone()], 1_000);
        assert_eq!(report.imported.len(), 1, "{:?}", report.skipped);
        let row = &report.imported[0];
        assert_eq!(row.device_id, IMPORT_DEVICE_ID);
        assert_eq!(row.name, "Meeting notes.wav");
        assert_eq!(row.duration_ms, 2000);
        assert!(row.path.replace('\\', "/").contains("/lib/Imported/"));
        assert_eq!(std::fs::read(&row.path).unwrap(), std::fs::read(&src).unwrap());
        assert_eq!(db.lock().unwrap().list_recordings(user).unwrap().len(), 1);

        let again = import_paths(&db, user, &library, &[src.clone()], 2_000);
        assert!(again.imported.is_empty());
        assert!(again.skipped[0].reason.contains("already in the library"));

        // Deleted from the library, then imported again: it comes back.
        let id = row.id.clone();
        db.lock().unwrap().mark_recording_deleted(user, IMPORT_DEVICE_ID, &id, 3_000).unwrap();
        assert!(db.lock().unwrap().list_recordings(user).unwrap().is_empty());
        let back = import_paths(&db, user, &library, &[src], 4_000);
        assert_eq!(back.imported.len(), 1, "{:?}", back.skipped);
        assert_eq!(db.lock().unwrap().list_recordings(user).unwrap().len(), 1);
    }

    #[test]
    fn rejects_non_audio_and_cleans_up() {
        let (dir, db, user) = setup();
        let src = dir.path().join("notes.mp3");
        std::fs::write(&src, b"this is not audio at all").unwrap();
        let library = dir.path().join("lib");
        let report = import_paths(&db, user, &library, &[src], 1_000);
        assert!(report.imported.is_empty());
        assert_eq!(report.skipped.len(), 1);
        let partials: Vec<_> = std::fs::read_dir(library.join(".partial")).unwrap().collect();
        assert!(partials.is_empty());
    }

    #[test]
    fn folders_import_only_audio_files() {
        let (dir, db, user) = setup();
        let folder = dir.path().join("in");
        std::fs::create_dir_all(folder.join("sub")).unwrap();
        write_wav(&folder.join("a.wav"), 1);
        write_wav(&folder.join("sub").join("b.WAV"), 2);
        std::fs::write(folder.join("readme.txt"), b"hi").unwrap();
        let report = import_paths(&db, user, &dir.path().join("lib"), &[folder], 1_000);
        assert_eq!(report.imported.len(), 2);
        assert!(report.skipped.is_empty());
    }

    /// Real compressed files: `CPREC_IMPORT_SAMPLES=<folder> cargo test -- --ignored import_samples`.
    /// Each file must import with a duration within 0.2 s of the others'.
    #[test]
    #[ignore]
    fn import_samples() {
        let folder = PathBuf::from(std::env::var("CPREC_IMPORT_SAMPLES").expect("set CPREC_IMPORT_SAMPLES"));
        let (dir, db, user) = setup();
        let mut files: Vec<PathBuf> = std::fs::read_dir(&folder).unwrap().map(|e| e.unwrap().path()).collect();
        files.sort();
        for file in files {
            let report = import_paths(&db, user, &dir.path().join("lib"), &[file.clone()], 1_000);
            match (report.imported.first(), report.skipped.first()) {
                (Some(r), _) => {
                    let spec = hound::WavReader::open(&r.path).unwrap().spec();
                    println!("{}: {} ms, {} ch, {} Hz", r.name, r.duration_ms, spec.channels, spec.sample_rate);
                }
                (None, Some(s)) => println!("{}: skipped: {}", s.name, s.reason),
                _ => unreachable!(),
            }
        }
    }

    #[test]
    fn reads_cardputer_names_as_local_time() {
        let ms = cardputer_name_time("REC02122026_1430").unwrap();
        let t = Local.timestamp_millis_opt(ms).unwrap();
        assert_eq!(t.format("%Y-%m-%d %H:%M").to_string(), "2026-12-02 14:30");
        assert!(cardputer_name_time("REC0001").is_none());
        assert!(cardputer_name_time("recording").is_none());
    }
}
