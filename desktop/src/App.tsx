import { useCallback, useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  api,
  errorText,
  onPresenceChanged,
  onBleEstimate,
  onSyncFinished,
  onSyncProgress,
  type BleEstimate,
  onSyncStarted,
  type Device,
  type ImportReport,
  type MicStatus,
  type Recording,
  type SyncEvent,
  type SyncReport,
  type User,
} from "./api";
import { Devices } from "./Devices";
import { Library } from "./Library";
import { Login } from "./Login";
import { RecordBar } from "./RecordBar";
import { Settings } from "./Settings";
import "./App.css";

type Page = "library" | "devices" | "settings";

/** An import of dropped or picked files: running, or its outcome. */
export interface ImportStatus {
  busy: boolean;
  report?: ImportReport;
  error?: string;
}

function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [page, setPage] = useState<Page>("library");
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [playing, setPlaying] = useState<Recording | null>(null);
  const [syncing, setSyncing] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<Record<string, SyncEvent | undefined>>({});
  const [results, setResults] = useState<
    Record<string, { report?: SyncReport; error?: string; automatic?: boolean } | undefined>
  >({});
  const [present, setPresent] = useState<Set<string>>(new Set());
  const [estimates, setEstimates] = useState<Record<string, BleEstimate | undefined>>({});
  const [dragging, setDragging] = useState(false);
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null);

  useEffect(() => {
    api.session().then(setUser);
  }, []);

  const refresh = useCallback(async () => {
    const [r, d] = await Promise.all([api.listRecordings(), api.listDevices()]);
    setRecordings(r);
    setDevices(d);
  }, []);

  // Stop playback when the playing recording leaves the library (deleted).
  useEffect(() => {
    setPlaying((p) => (p && !recordings.some((r) => r.id === p.id && r.deviceId === p.deviceId) ? null : p));
  }, [recordings]);

  useEffect(() => {
    if (user) {
      refresh();
      api.presentDevices().then((ids) => setPresent(new Set(ids)));
    }
  }, [user, refresh]);

  // Syncs can start in the background (discovery worker), so the UI follows
  // events rather than only the calls it made itself.
  useEffect(() => {
    const subscriptions = [
      onSyncStarted((e) => {
        setSyncing((s) => new Set(s).add(e.deviceId));
        setProgress((p) => ({ ...p, [e.deviceId]: undefined }));
        setResults((r) => ({ ...r, [e.deviceId]: undefined }));
        setEstimates((m) => ({ ...m, [e.deviceId]: undefined }));
      }),
      onBleEstimate((e) => setEstimates((m) => ({ ...m, [e.deviceId]: e }))),
      onSyncFinished((e) => {
        setSyncing((s) => {
          const next = new Set(s);
          next.delete(e.deviceId);
          return next;
        });
        setResults((r) => ({
          ...r,
          [e.deviceId]: { report: e.report ?? undefined, error: e.error ?? undefined, automatic: e.automatic },
        }));
        refresh();
      }),
      onPresenceChanged((ids) => {
        setPresent(new Set(ids));
        refresh();
      }),
    ];
    return () => {
      subscriptions.forEach((s) => s.then((f) => f()));
    };
  }, [refresh]);

  useEffect(() => {
    const unlisten = onSyncProgress((p) => {
      setProgress((prev) => ({ ...prev, [p.deviceId]: p.event }));
      if (p.event.phase === "saved") refresh();
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, [refresh]);

  const importPaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      setPage("library");
      setImportStatus({ busy: true });
      try {
        setImportStatus({ busy: false, report: await api.importRecordings(paths) });
      } catch (e) {
        setImportStatus({ busy: false, error: errorText(e) });
      }
      refresh();
    },
    [refresh],
  );

  // Audio files dropped anywhere on the window are imported into the library.
  useEffect(() => {
    if (!user) return;
    const unlisten = getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "enter" || p.type === "over") setDragging(true);
      else if (p.type === "leave") setDragging(false);
      else if (p.type === "drop") {
        setDragging(false);
        importPaths(p.paths);
      }
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, [user, importPaths]);

  const sync = useCallback(async (deviceId: string, bluetooth = false) => {
    try {
      await (bluetooth ? api.syncDeviceBle(deviceId) : api.syncDevice(deviceId));
    } catch (e) {
      // Errors after the sync started arrive as sync-finished; this covers
      // ones before it (no address, already syncing).
      setResults((r) => (r[deviceId] ? r : { ...r, [deviceId]: { error: errorText(e) } }));
    }
  }, []);

  // Recording with this computer's microphone; the bar shows on every page.
  const [mic, setMic] = useState<MicStatus | null>(null);
  const [micError, setMicError] = useState("");
  const [micBusy, setMicBusy] = useState(false);
  const startMic = useCallback(async () => {
    setMicError("");
    setPlaying(null);
    try {
      setMic(await api.micStart());
    } catch (e) {
      setMicError(errorText(e));
    }
  }, []);
  const stopMic = useCallback(
    async (save: boolean) => {
      setMicBusy(true);
      try {
        await api.micStop(save);
      } catch (e) {
        setMicError(errorText(e));
      }
      setMicBusy(false);
      setMic(null);
      if (save) setPage("library");
      refresh();
    },
    [refresh],
  );
  useEffect(() => {
    if (!user) return;
    // Picks up a recording that outlived a reload of the window.
    api.micStatus().then(setMic, () => {});
  }, [user]);
  useEffect(() => {
    if (!mic) return;
    const timer = setInterval(async () => {
      const status = await api.micStatus().catch(() => null);
      if (status) setMic(status);
    }, 120);
    return () => clearInterval(timer);
  }, [mic !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  if (user === undefined) return null;
  if (user === null) return <Login onLoggedIn={setUser} />;

  return (
    <div className="shell">
      <nav className="sidebar">
        <div className="brand">
          <span className="brand-dot" />
          Cardputer Sync
        </div>
        {(["library", "devices", "settings"] as Page[]).map((p) => (
          <button key={p} className={`nav ${page === p ? "current" : ""}`} onClick={() => setPage(p)}>
            {p[0].toUpperCase() + p.slice(1)}
            {p === "devices" && syncing.size > 0 && <span className="pulse" />}
          </button>
        ))}
        <div className="sidebar-foot">
          <div className="muted">{user.username}</div>
          <button
            className="link"
            onClick={async () => {
              await api.logout();
              setMic(null);
              setPlaying(null);
              setRecordings([]);
              setDevices([]);
              setUser(null);
            }}
          >
            Log out
          </button>
        </div>
      </nav>
      <main className="content">
        {mic && <RecordBar status={mic} busy={micBusy} onStop={stopMic} />}
        {micError && (
          <div className="error record-error" onClick={() => setMicError("")} title="Click to dismiss">
            Recording: {micError}
          </div>
        )}
        {page === "library" && (
          <Library
            recordings={recordings}
            playing={playing}
            onPlay={(r) => setPlaying(playing?.id === r.id && playing.deviceId === r.deviceId ? null : r)}
            onChanged={refresh}
            importStatus={importStatus}
            onImport={importPaths}
            onDismissImport={() => setImportStatus(null)}
            recording={mic !== null}
            onRecord={startMic}
          />
        )}
        {page === "devices" && (
          <Devices
            devices={devices}
            progress={progress}
            syncing={syncing}
            present={present}
            results={results}
            estimates={estimates}
            onSync={sync}
            onChanged={refresh}
          />
        )}
        {page === "settings" && <Settings user={user} onUser={setUser} />}
      </main>
      {dragging && (
        <div className="drop-overlay">
          <div className="drop-box">
            <strong>Drop to import</strong>
            <span className="muted">WAV, MP3, M4A/MP4, AAC, OGG, FLAC, AIFF, or a folder of them</span>
          </div>
        </div>
      )}
      {playing && (
        <footer className="player">
          <div className="player-title">{playing.displayName ?? playing.name}</div>
          <audio key={playing.path} src={convertFileSrc(playing.path)} controls autoPlay onEnded={() => setPlaying(null)} />
        </footer>
      )}
    </div>
  );
}

export default App;
