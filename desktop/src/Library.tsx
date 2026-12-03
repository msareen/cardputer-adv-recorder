import { ask, open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { api, errorText, IMPORT_DEVICE_ID, MIC_DEVICE_ID, onAttributesChanged, onTranscribeProgress, onTranscribeStatus, type Attribute, type Recording } from "./api";
import { formatBytes, formatDay, formatDuration, formatTime } from "./format";
import { DayView, RecordingView, isoDay, recordingTitle as title, recordingWhen as when, sortAttributes } from "./Details";
import type { ImportStatus } from "./App";

interface Props {
  recordings: Recording[];
  playing: Recording | null;
  onPlay: (r: Recording) => void;
  onChanged: () => void;
  importStatus: ImportStatus | null;
  onImport: (paths: string[]) => void;
  onDismissImport: () => void;
  recording: boolean;
  onRecord: () => void;
}

/** Outcome of the last import, above the list. */
function ImportBanner({ status, onDismiss }: { status: ImportStatus; onDismiss: () => void }) {
  if (status.busy) return <div className="notice">Importing… long files take a few seconds to convert.</div>;
  if (status.error) {
    return (
      <div className="error" onClick={onDismiss}>
        Import failed: {status.error}
      </div>
    );
  }
  const imported = status.report?.imported.length ?? 0;
  const skipped = status.report?.skipped ?? [];
  return (
    <div className={skipped.length && !imported ? "error" : "notice"} onClick={onDismiss} title="Click to dismiss">
      {imported > 0 && `Imported ${imported} recording${imported === 1 ? "" : "s"}.`}
      {imported === 0 && skipped.length === 0 && "No audio files found."}
      {skipped.length > 0 && (
        <ul className="import-skips">
          {skipped.map((s, i) => (
            <li key={i}>
              Skipped {s.name}: {s.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Confirms deleting the selection. Only the library copy by default; the
 *  device copy goes too only when the box is ticked. */
function DeleteDialog({
  items,
  busy,
  onCancel,
  onConfirm,
}: {
  items: Recording[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: (onDevice: boolean) => void;
}) {
  const [alsoDevice, setAlsoDevice] = useState(false);
  const onDevice = items.filter((r) => r.onDevice).length;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onCancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  const what = items.length === 1 ? `"${title(items[0])}"` : `${items.length} recordings`;
  return (
    <div className="modal-backdrop" onClick={() => !busy && onCancel()}>
      <div className="modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3>Delete {what}?</h3>
        <p className="muted">
          This deletes the audio file{items.length === 1 ? "" : "s"} and any transcripts or summaries from your library on
          this computer. A later sync will not download {items.length === 1 ? "it" : "them"} again.
        </p>
        {onDevice > 0 && (
          <label className="check">
            <input type="checkbox" checked={alsoDevice} disabled={busy} onChange={(e) => setAlsoDevice(e.target.checked)} />
            <span>
              Also delete from the Cardputer ({onDevice} still on the device)
              <span className="muted small"> · the device must be in sync mode (press S)</span>
            </span>
          </label>
        )}
        <div className="modal-actions">
          <button onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="danger" autoFocus onClick={() => onConfirm(alsoDevice)} disabled={busy}>
            {busy ? "Deleting…" : alsoDevice ? "Delete everywhere" : "Delete from library"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** What the Library shows: the list, one day, or one recording. */
type View =
  | { kind: "list" }
  | { kind: "day"; day: string }
  | { kind: "recording"; key: string; attrKind?: string; from?: View };

function attrKey(scope: string, target: string) {
  return `${scope}:${target}`;
}

/** Chips for the attributes agents saved; clicking one opens it. */
function AttributeChips({ items, onOpen }: { items: Attribute[] | undefined; onOpen: (a: Attribute) => void }) {
  if (!items?.length) return null;
  return (
    <span className="attr-chips">
      {sortAttributes(items).map((a) => (
        <button key={a.kind} className="attr-chip" title={`${a.mime} · by ${a.author}`} onClick={() => onOpen(a)}>
          {a.kind}
        </button>
      ))}
    </span>
  );
}

export function Library({ recordings, playing, onPlay, onChanged, importStatus, onImport, onDismissImport, recording, onRecord }: Props) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [attributes, setAttributes] = useState<Map<string, Attribute[]>>(new Map());
  const [view, setView] = useState<View>({ kind: "list" });
  // Recording ref -> transcription state (queued / running with a fraction / failed).
  const [jobs, setJobs] = useState<Map<string, { state: string; fraction: number; error?: string }>>(new Map());
  // Multi-select: "device/id" keys; `anchor` is the last clicked, for shift-click ranges.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const status = onTranscribeStatus((e) =>
      setJobs((prev) => {
        const next = new Map(prev);
        if (e.state === "done") next.delete(e.recording);
        else next.set(e.recording, { state: e.state, fraction: 0, error: e.error ?? undefined });
        return next;
      }),
    );
    const progress = onTranscribeProgress((recording, fraction) =>
      setJobs((prev) => new Map(prev).set(recording, { state: "started", fraction })),
    );
    return () => {
      status.then((f) => f());
      progress.then((f) => f());
    };
  }, []);

  /** Makes sure a speech model is installed; false if the user declined. */
  async function ensureModel() {
    if ((await api.transcribeSettings()).ready) return true;
    const yes = await ask(
      "Transcription needs a speech model. Download the default one (Whisper tiny.en, about 110 MB) now?",
      { kind: "info" },
    );
    if (!yes) return false;
    await api.downloadDefaultModel();
    return true;
  }

  async function transcribe(r: Recording) {
    setError("");
    try {
      if (!(await ensureModel())) return;
      await api.transcribeRecording(`${r.deviceId}/${r.id}`);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const loadAttributes = useCallback(async () => {
    try {
      const map = new Map<string, Attribute[]>();
      for (const a of await api.listAttributes()) {
        const key = attrKey(a.scope, a.target);
        map.set(key, [...(map.get(key) ?? []), a]);
      }
      setAttributes(map);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    loadAttributes();
    const unlisten = onAttributesChanged(loadAttributes);
    return () => {
      unlisten.then((f) => f());
    };
  }, [loadAttributes, recordings]);

  // Drop selected keys whose recording is gone (deleted, or a new account).
  useEffect(() => {
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(recordings.map((r) => `${r.deviceId}/${r.id}`));
      const next = new Set([...prev].filter((k) => live.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [recordings]);

  const openRecording = (r: Recording, attrKind?: string, from: View = view) =>
    setView({ kind: "recording", key: `${r.deviceId}/${r.id}`, attrKind, from });

  /** A chip in the list: recording attributes open the recording, day ones the day. */
  function openAttribute(attr: Attribute) {
    if (attr.scope === "day") {
      setView({ kind: "day", day: attr.target });
      return;
    }
    const r = recordings.find((x) => `${x.deviceId}/${x.id}` === attr.target);
    if (r) openRecording(r, attr.kind);
  }

  // Grouped by device, then by day, newest first (the list arrives sorted).
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = recordings.filter(
      (r) => !q || title(r).toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || r.deviceName.toLowerCase().includes(q),
    );
    const byDevice = new Map<string, Map<string, Recording[]>>();
    for (const r of matches) {
      const days = byDevice.get(r.deviceName) ?? new Map<string, Recording[]>();
      const day = formatDay(when(r));
      days.set(day, [...(days.get(day) ?? []), r]);
      byDevice.set(r.deviceName, days);
    }
    return byDevice;
  }, [recordings, query]);

  // The visible recordings in display order, for shift-click and select all.
  const visible = useMemo(() => {
    const out: Recording[] = [];
    for (const days of groups.values()) for (const items of days.values()) out.push(...items);
    return out;
  }, [groups]);
  const selectedRecordings = useMemo(
    () => recordings.filter((r) => selected.has(`${r.deviceId}/${r.id}`)),
    [recordings, selected],
  );
  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(`${r.deviceId}/${r.id}`));

  function toggleSelect(key: string, shift: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      const keys = visible.map((r) => `${r.deviceId}/${r.id}`);
      const from = anchor ? keys.indexOf(anchor) : -1;
      const to = keys.indexOf(key);
      if (shift && from >= 0 && to >= 0) {
        // Range takes the state of the clicked row's new value.
        const on = !prev.has(key);
        for (const k of keys.slice(Math.min(from, to), Math.max(from, to) + 1)) {
          if (on) next.add(k);
          else next.delete(k);
        }
      } else if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setAnchor(key);
  }

  function toggleAllVisible() {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const r of visible) {
        const k = `${r.deviceId}/${r.id}`;
        if (allVisibleSelected) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  }

  async function transcribeSelected() {
    setError("");
    try {
      if (!(await ensureModel())) return;
      await api.transcribeRecordings(selectedRecordings.map((r) => `${r.deviceId}/${r.id}`));
      setSelected(new Set());
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function deleteSelected(onDevice: boolean) {
    setDeleting(true);
    setError("");
    try {
      const failures = await api.deleteRecordings(
        selectedRecordings.map((r) => `${r.deviceId}/${r.id}`),
        onDevice,
      );
      if (failures.length) {
        const names = new Map(recordings.map((r) => [`${r.deviceId}/${r.id}`, title(r)]));
        setError(
          `${failures.length} not deleted (kept in the library): ` +
            failures.map((f) => `${names.get(f.recording) ?? f.recording}: ${f.message}`).join("; "),
        );
        setSelected(new Set(failures.map((f) => f.recording)));
      } else {
        setSelected(new Set());
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setDeleting(false);
      setConfirmDelete(false);
      onChanged();
    }
  }

  async function saveRename(r: Recording) {
    try {
      await api.renameRecording(r.deviceId, r.id, draft);
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function pickFiles() {
    try {
      const picked = await open({
        multiple: true,
        title: "Import recordings",
        filters: [{ name: "Audio", extensions: await api.importExtensions() }],
      });
      if (picked) onImport(Array.isArray(picked) ? picked : [picked]);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function deleteFromDevice(r: Recording) {
    if (!(await ask(`Delete "${title(r)}" from the device? The copy in your library is kept.`, { kind: "warning" }))) return;
    try {
      await api.deleteFromDevice(r.deviceId, r.id);
      onChanged();
    } catch (e) {
      setError(errorText(e));
    }
  }

  if (view.kind === "day") {
    return (
      <DayView
        day={view.day}
        recordings={recordings}
        attributes={attributes}
        playing={playing}
        onPlay={onPlay}
        onOpenRecording={(r, k) => openRecording(r, k, view)}
        onBack={() => setView({ kind: "list" })}
      />
    );
  }
  if (view.kind === "recording") {
    const r = recordings.find((x) => `${x.deviceId}/${x.id}` === view.key);
    if (r) {
      return (
        <RecordingView
          key={view.key}
          recording={r}
          attributes={attributes}
          initialKind={view.attrKind}
          playing={playing}
          onPlay={onPlay}
          onOpenDay={(day) => setView({ kind: "day", day })}
          onBack={() => setView(view.from ?? { kind: "list" })}
        />
      );
    }
  }

  return (
    <section className="page">
      <header className="page-head">
        <div>
          <h2>Library</h2>
          <p className="muted">
            {recordings.length} recording{recordings.length === 1 ? "" : "s"} ·{" "}
            {formatDuration(recordings.reduce((sum, r) => sum + r.durationMs, 0))} total
          </p>
        </div>
        <div className="head-actions">
          <button className="record-btn" onClick={onRecord} disabled={recording} title="Record with this computer's microphone">
            <span className="rec-dot" /> Record
          </button>
          <button onClick={pickFiles} disabled={importStatus?.busy} title="Or drop audio files on the window">
            Import…
          </button>
          <input className="search" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </header>
      {importStatus && <ImportBanner status={importStatus} onDismiss={onDismissImport} />}
      {recordings.length > 0 && (
        <div className={`select-bar ${selected.size ? "has-selection" : ""}`}>
          <label className="check">
            <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} />
            <span>{selected.size ? `${selected.size} selected` : "Select all"}</span>
          </label>
          {selected.size > 0 && (
            <>
              <button onClick={() => setSelected(new Set())}>Clear</button>
              <span className="spacer" />
              <button onClick={transcribeSelected}>Transcribe</button>
              <button className="danger" onClick={() => setConfirmDelete(true)}>
                Delete…
              </button>
            </>
          )}
        </div>
      )}
      {confirmDelete && selectedRecordings.length > 0 && (
        <DeleteDialog
          items={selectedRecordings}
          busy={deleting}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={deleteSelected}
        />
      )}
      {error && (
        <div className="error" onClick={() => setError("")}>
          {error}
        </div>
      )}
      {recordings.length === 0 && (
        <div className="empty">
          <p>No recordings yet.</p>
          <p className="muted">Add your Cardputer under Devices and sync it, press Record to use this computer's microphone, or drop audio files here.</p>
        </div>
      )}
      {[...groups.entries()].map(([device, days]) => (
        <div key={device} className="device-group">
          <h3>{device}</h3>
          {[...days.entries()].map(([day, items]) => (
            <div key={day} className="day-group">
              <div className="day">
                <button className="link day-link" onClick={() => setView({ kind: "day", day: isoDay(when(items[0])) })}>
                  {day} ›
                </button>
                <AttributeChips items={attributes.get(attrKey("day", isoDay(when(items[0]))))} onOpen={openAttribute} />
              </div>
              {items.map((r) => {
                const key = `${r.deviceId}/${r.id}`;
                const isPlaying = playing?.id === r.id && playing.deviceId === r.deviceId;
                return (
                  <div key={key} className={`rec ${isPlaying ? "active" : ""} ${selected.has(key) ? "selected" : ""}`}>
                    <input
                      type="checkbox"
                      className="rec-check"
                      title="Select (Shift+click for a range)"
                      checked={selected.has(key)}
                      onChange={() => {}}
                      onClick={(e) => toggleSelect(key, e.shiftKey)}
                    />
                    <button className="play" onClick={() => onPlay(r)} title="Play">
                      {isPlaying ? "■" : "▶"}
                    </button>
                    <div className="rec-main">
                      {editing === key ? (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            saveRename(r);
                          }}
                        >
                          <input
                            autoFocus
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                            onBlur={() => setEditing(null)}
                            onKeyDown={(e) => e.key === "Escape" && setEditing(null)}
                          />
                        </form>
                      ) : (
                        <button className="rec-title link-title" onClick={() => openRecording(r)}>
                          {title(r)}
                        </button>
                      )}
                      <div className="rec-meta">
                        {r.createdMs > 0 ? formatTime(r.createdMs) : "time unknown"} · {formatDuration(r.durationMs)} ·{" "}
                        {formatBytes(r.size)}
                        {r.displayName && <> · on device as {r.name}</>}
                        {r.deviceId === IMPORT_DEVICE_ID ? (
                          <span className="tag">imported</span>
                        ) : r.deviceId === MIC_DEVICE_ID ? null : (
                          !r.onDevice && <span className="tag">removed from device</span>
                        )}
                        {!r.acked && <span className="tag warn">ack pending</span>}
                        {(() => {
                          const job = jobs.get(`${r.deviceId}/${r.id}`);
                          if (!job) return null;
                          if (job.state === "failed") return <span className="tag warn" title={job.error}>transcript failed</span>;
                          if (job.state === "queued") return <span className="tag live">transcribing: queued</span>;
                          return <span className="tag live">transcribing {Math.round(job.fraction * 100)}%</span>;
                        })()}
                      </div>
                      <AttributeChips
                        items={attributes.get(attrKey("recording", `${r.deviceId}/${r.id}`))}
                        onOpen={openAttribute}
                      />
                    </div>
                    <div className="rec-actions">
                      <button onClick={() => openRecording(r)}>Details</button>
                      <button
                        onClick={() => {
                          setEditing(key);
                          setDraft(title(r));
                        }}
                      >
                        Rename
                      </button>
                      {!jobs.has(`${r.deviceId}/${r.id}`) || jobs.get(`${r.deviceId}/${r.id}`)?.state === "failed" ? (
                        <button onClick={() => transcribe(r)}>
                          {attributes.get(attrKey("recording", `${r.deviceId}/${r.id}`))?.some((a) => a.kind === "transcript")
                            ? "Re-transcribe"
                            : "Transcribe"}
                        </button>
                      ) : null}
                      <button onClick={() => revealItemInDir(r.path).catch((e) => setError(errorText(e)))}>
                        Show file
                      </button>
                      {r.onDevice && (
                        <button className="danger" onClick={() => deleteFromDevice(r)}>
                          Delete on device
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ))}
    </section>
  );
}
