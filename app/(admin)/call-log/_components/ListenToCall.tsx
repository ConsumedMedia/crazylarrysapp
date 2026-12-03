"use client";

import { useState } from "react";

/**
 * "Listen to call" on /call-log. Opens a popup with the browser's own audio
 * player (play/pause, seek, volume) for the call's recording, and a Close
 * button. Esc or a click outside the box also closes it.
 *
 * The popup and its player exist only while open: closing removes the <audio>
 * element, which stops playback. The audio is served by this app
 * (/call-log/<id>/recording), never by Quo's own link.
 */

export interface RecordingPartInfo {
  part: number;
  duration: number | null;
  startTime: string | null;
}

type State =
  | { kind: "closed" }
  | { kind: "loading" }
  | { kind: "ready"; parts: RecordingPartInfo[] }
  | { kind: "error"; message: string };

const FALLBACK = "Couldn't reach Quo for this recording. Try again in a minute.";

function fmtLen(sec: number | null) {
  if (sec === null) return "";
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function ListenToCall({
  callId,
  title,
  load = defaultLoad,
}: {
  /** Our call_transcripts row id (not Quo's). */
  callId: string;
  /** Shown at the top of the popup, e.g. "Larry Smith · Nov 30, 3:35 PM". */
  title: string;
  /** Tests replace this; the page uses the default. */
  load?: (callId: string) => Promise<{ ok: true; parts: RecordingPartInfo[] } | { ok: false; message?: string }>;
}) {
  const [state, setState] = useState<State>({ kind: "closed" });
  const [part, setPart] = useState(0);
  const headingId = `listen-${callId}`;

  const open = () => {
    setPart(0);
    setState({ kind: "loading" });
    return load(callId).then(
      (r) => setState(r.ok ? { kind: "ready", parts: r.parts } : { kind: "error", message: r.message || FALLBACK }),
      () => setState({ kind: "error", message: FALLBACK }),
    );
  };
  const close = () => setState({ kind: "closed" });

  return (
    <>
      <button
        type="button"
        onClick={open}
        className="border-2 border-line px-2.5 py-1 text-[12px] font-extrabold hover:border-ink"
      >
        ▶ Listen to call
      </button>

      {state.kind !== "closed" && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(6,8,11,0.72)] p-3"
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") close();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={headingId}
            className="w-full max-w-md border-2 border-line-strong bg-surface shadow-2xl"
          >
            <div className="flex items-center justify-between gap-3 border-b-2 border-line-strong px-4 py-3">
              <div id={headingId} className="min-w-0 truncate text-[15px] font-extrabold tracking-[-0.01em]">
                {title}
              </div>
              <button
                type="button"
                onClick={close}
                autoFocus
                className="border-2 border-ink px-3 py-1.5 text-[12px] font-extrabold hover:bg-tint"
              >
                Close
              </button>
            </div>

            <div className="flex flex-col gap-3 px-4 py-4 text-[13px]">
              {state.kind === "loading" && <p className="text-ink-2">Getting the recording from Quo…</p>}

              {state.kind === "error" && (
                <p role="alert" className="text-ink-2">
                  {state.message}
                </p>
              )}

              {state.kind === "ready" && state.parts.length === 0 && (
                <p className="text-ink-2">There&apos;s no recording for this call.</p>
              )}

              {state.kind === "ready" && state.parts.length > 0 && (
                <>
                  {state.parts.length > 1 && (
                    <div className="flex flex-wrap gap-2" aria-label="Recording parts">
                      {state.parts.map((p) => (
                        <button
                          key={p.part}
                          type="button"
                          onClick={() => setPart(p.part)}
                          aria-pressed={p.part === part}
                          className={`border-2 px-2.5 py-1 text-[12px] font-extrabold ${
                            p.part === part ? "border-ink bg-tint" : "border-line hover:border-ink"
                          }`}
                        >
                          Part {p.part + 1}
                          {p.duration !== null && <span className="cl-nums font-normal text-ink-2"> · {fmtLen(p.duration)}</span>}
                        </button>
                      ))}
                    </div>
                  )}
                  {/* key: a new part gets a fresh player instead of reusing the old stream. */}
                  <audio
                    key={part}
                    controls
                    autoPlay
                    preload="metadata"
                    src={`/call-log/${encodeURIComponent(callId)}/recording?part=${part}`}
                    className="w-full"
                  >
                    Your browser can&apos;t play this recording.
                  </audio>
                  <p className="text-[11px] text-ink-3">
                    Played from Quo through this app. The app doesn&apos;t keep a copy.
                  </p>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

async function defaultLoad(callId: string) {
  const res = await fetch(`/call-log/${encodeURIComponent(callId)}/recordings`, { cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; parts?: RecordingPartInfo[]; message?: string } | null;
  if (res.ok && body?.ok && Array.isArray(body.parts)) return { ok: true as const, parts: body.parts };
  return { ok: false as const, message: body?.message };
}
