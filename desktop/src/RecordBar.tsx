import { useEffect, useState } from "react";
import type { MicStatus } from "./api";

function clock(ms: number) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Shown on every page while this computer's microphone is recording. */
export function RecordBar({
  status,
  busy,
  onStop,
}: {
  status: MicStatus;
  busy: boolean;
  onStop: (save: boolean) => void;
}) {
  // The level falls back slowly so speech reads as a steady bar.
  const [meter, setMeter] = useState(0);
  useEffect(() => {
    // Perceptual scale: -60 dBFS empty, 0 dBFS full.
    const db = status.level > 0 ? 20 * Math.log10(status.level) : -60;
    const target = Math.min(1, Math.max(0, (db + 60) / 60));
    setMeter((m) => Math.max(target, m * 0.8));
  }, [status]);

  // Space or Enter saves, Escape discards (not while typing in a field).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      if (busy || t?.closest("input, textarea, select")) return;
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        onStop(true);
      } else if (e.key === "Escape") {
        onStop(false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onStop]);

  return (
    <div className="record-bar" role="status">
      <span className="rec-dot pulsing" />
      <span className="record-time">{clock(status.elapsedMs)}</span>
      <div className="record-meter" title="Input level">
        <div style={{ width: `${Math.round(meter * 100)}%` }} />
      </div>
      <span className="muted record-input" title={status.input}>
        {status.error ? <span className="warn-text">Input stopped: {status.error}</span> : status.input}
      </span>
      <button className="primary" disabled={busy} onClick={() => onStop(true)} title="Space or Enter">
        {busy ? "Saving…" : "Stop & save"}
      </button>
      <button disabled={busy} onClick={() => onStop(false)} title="Escape">
        Discard
      </button>
    </div>
  );
}
