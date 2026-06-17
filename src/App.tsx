import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  RealtimeKitProvider,
  useRealtimeKitClient,
  useRealtimeKitMeeting,
} from "@cloudflare/realtimekit-react";
import { RtkMeeting } from "@cloudflare/realtimekit-react-ui";
import {
  createDefaultConfig,
  defaultIconPack,
  generateConfig,
  type UIConfig,
} from "@cloudflare/realtimekit-ui";

/** С учётом base: /call/ → запросы на /call/api/... */
const api = (path: string, body?: object) =>
  fetch(`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg =
        typeof j.error === "string"
          ? j.error
          : JSON.stringify(j.details ?? j);
      throw new Error(msg);
    }
    return j as { meetingId?: string; authToken?: string };
  });

function roomUrl(roomId: string): string {
  const u = new URL(window.location.href);
  u.searchParams.set("room", roomId);
  return u.toString();
}

function clearRoomQuery() {
  const u = new URL(window.location.href);
  u.searchParams.delete("room");
  const q = u.searchParams.toString();
  window.history.replaceState(
    {},
    "",
    q ? `${u.pathname}?${q}` : `${u.pathname}${u.hash}`,
  );
}

/** Ссылка с ?room= или просто uuid */
function parseRoomFromInput(raw: string): string {
  const t = raw.trim();
  if (!t) return "";
  try {
    const u = new URL(t);
    const r = u.searchParams.get("room");
    if (r?.trim()) return r.trim();
  } catch {
    /* не URL */
  }
  return t;
}

/** Один участник в комнате без гостей — только вы. */
function isAloneInRoom(meeting: {
  participants: { joined: { size: number } };
}): boolean {
  return meeting.participants.joined.size === 0;
}

const ALONE_IDLE_MS_DEFAULT = 30 * 60 * 1000;
/** Тестовая комната: попап «session active?» через 3 мин одного, не 30. */
const ALONE_IDLE_MS_TEST_ROOM = 3 * 60 * 1000;
const TEST_ROOM_SHORT_IDLE_ID = "bbb0d585-c536-40bc-a207-eb5a5774c32f";

function aloneIdleMsForMeeting(meetingId: string): number {
  return meetingId === TEST_ROOM_SHORT_IDLE_ID
    ? ALONE_IDLE_MS_TEST_ROOM
    : ALONE_IDLE_MS_DEFAULT;
}

const IDLE_SESSION_COUNTDOWN_SEC = 30;

function formatMmSs(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const MORE_MENU_KEYS = [
  "rtk-more-toggle.activeMoreMenu",
  "rtk-more-toggle.activeMoreMenu.sm",
  "rtk-more-toggle.activeMoreMenu.md",
] as const;

function inviteMenuEntry(): [string, Record<string, string | undefined>] {
  return [
    "rtk-controlbar-button",
    {
      variant: "horizontal",
      slot: "more-elements",
      label: "Invite",
      icon: defaultIconPack.copy,
    },
  ];
}

function recordMenuEntry(
  label: "Record" | "Stop recording",
  opts?: { disabled?: boolean },
): [string, Record<string, string | boolean | undefined>] {
  const isStop = label === "Stop recording";
  const disabled = Boolean(opts?.disabled) && label === "Record";
  return [
    "rtk-controlbar-button",
    {
      variant: "horizontal",
      slot: "more-elements",
      label,
      icon: isStop ? defaultIconPack.stop_recording : defaultIconPack.recording,
      ...(disabled ? { disabled: true } : {}),
    },
  ];
}

/** Invite и Record в меню «⋯» (как у Invite), штатный recording-toggle вырезается отдельно. */
function prependInviteAndRecordToMoreMenus(
  cfg: UIConfig,
  recordLabel: "Record" | "Stop recording",
  recordDisabled: boolean,
): UIConfig {
  let next: UIConfig;
  try {
    next = structuredClone(cfg);
  } catch {
    next = JSON.parse(JSON.stringify(cfg)) as UIConfig;
  }
  const root = next.root as Record<string, unknown>;
  const invite = inviteMenuEntry();
  const record = recordMenuEntry(recordLabel, { disabled: recordDisabled });

  function filterOurMenuButtons(rows: unknown[]): unknown[] {
    return rows.filter((row) => {
      if (!Array.isArray(row) || row.length < 2) return true;
      const p = row[1] as Record<string, unknown>;
      if (row[0] !== "rtk-controlbar-button") return true;
      const lab = p.label;
      return (
        lab !== "Invite" && lab !== "Record" && lab !== "Stop recording"
      );
    });
  }

  for (const key of MORE_MENU_KEYS) {
    const cur = root[key];
    if (!Array.isArray(cur)) continue;
    const filtered = filterOurMenuButtons(cur);
    root[key] = [invite, record, ...filtered];
  }
  return next;
}

/** Убирает livestream из layout (кнопка Go Live / Streamer, индикатор в шапке). */
function stripLivestreamFromConfig(cfg: UIConfig): UIConfig {
  let next: UIConfig;
  try {
    next = structuredClone(cfg);
  } catch {
    next = JSON.parse(JSON.stringify(cfg)) as UIConfig;
  }
  const walk = (v: unknown, parentKey?: string): void => {
    if (parentKey === "remove") return;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const item = v[i];
        if (
          item === "rtk-livestream-toggle" ||
          item === "rtk-livestream-indicator"
        ) {
          v.splice(i, 1);
          continue;
        }
        if (
          Array.isArray(item) &&
          (item[0] === "rtk-livestream-toggle" ||
            item[0] === "rtk-livestream-indicator")
        ) {
          v.splice(i, 1);
          continue;
        }
        walk(item, undefined);
      }
    } else if (v && typeof v === "object") {
      for (const k of Object.keys(v as object)) {
        walk((v as Record<string, unknown>)[k], k);
      }
    }
  };
  walk(next.root, "root");
  return next;
}

/** Убирает штатную кнопку записи — вместо неё своя (попап email). */
function stripRecordingToggleFromConfig(cfg: UIConfig): UIConfig {
  let next: UIConfig;
  try {
    next = structuredClone(cfg);
  } catch {
    next = JSON.parse(JSON.stringify(cfg)) as UIConfig;
  }
  const walk = (v: unknown, parentKey?: string): void => {
    if (parentKey === "remove") return;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const item = v[i];
        if (item === "rtk-recording-toggle") {
          v.splice(i, 1);
          continue;
        }
        if (Array.isArray(item) && item[0] === "rtk-recording-toggle") {
          v.splice(i, 1);
          continue;
        }
        walk(item, undefined);
      }
    } else if (v && typeof v === "object") {
      for (const k of Object.keys(v as object)) {
        walk((v as Record<string, unknown>)[k], k);
      }
    }
  };
  walk(next.root, "root");
  return next;
}

/** Портретное видео вписывается в плитку 16:9 без обрезки (полосы по краям). */
function withVideoFitContain(cfg: UIConfig): UIConfig {
  let next: UIConfig;
  try {
    next = structuredClone(cfg);
  } catch {
    next = JSON.parse(JSON.stringify(cfg)) as UIConfig;
  }
  next.config = {
    ...(next.config ?? {}),
    videoFit: "contain",
  };
  return next;
}

function applyMeetingUiConfig(
  cfg: UIConfig,
  recordLabel: "Record" | "Stop recording" = "Record",
  recordDisabled = false,
): UIConfig {
  return withVideoFitContain(
    stripRecordingToggleFromConfig(
      stripLivestreamFromConfig(
        prependInviteAndRecordToMoreMenus(cfg, recordLabel, recordDisabled),
      ),
    ),
  );
}

/** Без права на запись убираем только наш пункт Record (Invite остаётся). */
function stripRecordMenuFromConfig(cfg: UIConfig): UIConfig {
  let next: UIConfig;
  try {
    next = structuredClone(cfg);
  } catch {
    next = JSON.parse(JSON.stringify(cfg)) as UIConfig;
  }
  const root = next.root as Record<string, unknown>;
  for (const key of MORE_MENU_KEYS) {
    const cur = root[key];
    if (!Array.isArray(cur)) continue;
    root[key] = cur.filter((row) => {
      if (!Array.isArray(row) || row.length < 2) return true;
      const p = row[1] as Record<string, unknown>;
      if (
        row[0] === "rtk-controlbar-button" &&
        (p.label === "Record" || p.label === "Stop recording")
      )
        return false;
      return true;
    });
  }
  return next;
}

/**
 * Плагин «Streamer» в панели Plugins приходит из пресета Cloudflare.
 * Список строится из `meeting.plugins.all` и скрывает только id из `disabledPlugins` пресета.
 * Здесь скрываем строку по имени — надёжнее отключить плагин в пресете в дашборде Realtime.
 */
function hideStreamerPluginRows(): void {
  try {
    document.querySelectorAll("rtk-plugins").forEach((host) => {
      const root = host.shadowRoot;
      if (!root) return;
      root.querySelectorAll("li.plugin").forEach((li) => {
        const name = li.querySelector(".name")?.textContent?.trim() ?? "";
        if (/^Streamer$/i.test(name)) {
          li.setAttribute("hidden", "");
          (li as HTMLElement).style.display = "none";
        }
      });
    });
  } catch {
    /* ignore */
  }
}

function recordingEmailSessionKey(meetingId: string): string {
  return `recording_notify_email_${meetingId}`;
}

function postRecordingNotify(
  meetingId: string,
  opts: { email?: string; useDefault?: boolean },
) {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  return fetch(`${base}/api/meetings/recording-notify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ meetingId, ...opts }),
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(
        typeof j.error === "string" ? j.error : "recording-notify failed",
      );
    }
    return j;
  });
}

function MeetingUI({
  inviteUrl,
  displayName,
  meetingId,
}: {
  inviteUrl: string;
  displayName: string;
  meetingId: string;
}) {
  const { meeting } = useRealtimeKitMeeting();
  const wrapRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!meeting) return;
    const n = displayName.trim() || "Гость";
    meeting.self.setName(n);
  }, [meeting, displayName]);
  const copyToastTimerRef = useRef<number>(0);
  const [copyToast, setCopyToast] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [meetingConfig, setMeetingConfig] = useState<UIConfig>(() =>
    applyMeetingUiConfig(createDefaultConfig()),
  );
  const [recModalOpen, setRecModalOpen] = useState(false);
  const recModalOpenRef = useRef(false);
  recModalOpenRef.current = recModalOpen;
  const [recEmail, setRecEmail] = useState("");
  const [recEmailErr, setRecEmailErr] = useState<string | null>(null);
  /** Пока Cloudflare не прислал STARTING/RECORDING — сразу показываем «Stop recording». */
  const [optimisticRecordingStop, setOptimisticRecordingStop] =
    useState(false);

  const aloneSinceRef = useRef<number | null>(null);
  const idleTerminateSentRef = useRef(false);
  const [idleModalOpen, setIdleModalOpen] = useState(false);
  const [idleSecondsLeft, setIdleSecondsLeft] = useState(
    IDLE_SESSION_COUNTDOWN_SEC,
  );

  useEffect(() => {
    if (!recModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setRecModalOpen(false);
        setRecEmailErr(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [recModalOpen]);

  useEffect(() => {
    if (!meeting) return;
    const syncAloneTimer = () => {
      const alone = isAloneInRoom(meeting);
      if (!alone) {
        aloneSinceRef.current = null;
        setIdleModalOpen(false);
        return;
      }
      if (idleModalOpen) return;
      if (aloneSinceRef.current === null) {
        aloneSinceRef.current = Date.now();
      }
    };
    syncAloneTimer();
    meeting.participants.joined.addListener("participantJoined", syncAloneTimer);
    meeting.participants.joined.addListener("participantLeft", syncAloneTimer);
    return () => {
      meeting.participants.joined.removeListener(
        "participantJoined",
        syncAloneTimer,
      );
      meeting.participants.joined.removeListener(
        "participantLeft",
        syncAloneTimer,
      );
    };
  }, [meeting, idleModalOpen]);

  useEffect(() => {
    if (!meeting) return;
    const id = window.setInterval(() => {
      if (idleModalOpen || recModalOpenRef.current) return;
      const alone = isAloneInRoom(meeting);
      if (!alone || aloneSinceRef.current === null) return;
      if (
        Date.now() - aloneSinceRef.current >=
        aloneIdleMsForMeeting(meetingId)
      ) {
        setIdleModalOpen(true);
        setIdleSecondsLeft(IDLE_SESSION_COUNTDOWN_SEC);
        aloneSinceRef.current = null;
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [meeting, meetingId, idleModalOpen]);

  useEffect(() => {
    if (!idleModalOpen) return;
    idleTerminateSentRef.current = false;
    setIdleSecondsLeft(IDLE_SESSION_COUNTDOWN_SEC);
  }, [idleModalOpen]);

  useEffect(() => {
    if (!idleModalOpen) return;
    const id = window.setInterval(() => {
      setIdleSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [idleModalOpen]);

  useEffect(() => {
    if (!idleModalOpen || idleSecondsLeft > 0 || !meeting) return;
    if (idleTerminateSentRef.current) return;
    idleTerminateSentRef.current = true;
    setIdleModalOpen(false);
    void meeting.leave();
  }, [idleModalOpen, idleSecondsLeft, meeting]);

  useEffect(() => {
    if (!meeting) return;
    const apply = () => {
      window.setTimeout(() => {
        if (!meeting.self?.config) return;
        try {
          const { config } = generateConfig(meeting.self.config, meeting);
          const rs = meeting.recording.recordingState;
          const showStop =
            optimisticRecordingStop ||
            rs === "RECORDING" ||
            rs === "STARTING" ||
            rs === "STOPPING";
          const recordLabel: "Record" | "Stop recording" = showStop
            ? "Stop recording"
            : "Record";
          const recordingActive =
            optimisticRecordingStop ||
            rs === "RECORDING" ||
            rs === "STARTING" ||
            rs === "STOPPING" ||
            rs === "PAUSED";
          const recordDisabled =
            isAloneInRoom(meeting) &&
            !recordingActive &&
            meeting.self.permissions.canRecord === true;
          let merged = applyMeetingUiConfig(
            config,
            recordLabel,
            recordDisabled,
          );
          if (meeting.self.permissions.canRecord !== true) {
            merged = stripRecordMenuFromConfig(merged);
          }
          setMeetingConfig(merged);
          if (
            optimisticRecordingStop &&
            (rs === "STARTING" || rs === "RECORDING")
          ) {
            setOptimisticRecordingStop(false);
          }
        } catch {
          return;
        }
      }, 0);
    };
    apply();
    meeting.self.addListener("roomJoined", apply);
    meeting.self.permissions.addListener("permissionsUpdate", apply);
    meeting.recording.addListener("recordingUpdate", apply);
    meeting.participants.joined.addListener("participantJoined", apply);
    meeting.participants.joined.addListener("participantLeft", apply);
    return () => {
      meeting.self.removeListener("roomJoined", apply);
      meeting.self.permissions.removeListener("permissionsUpdate", apply);
      meeting.recording.removeListener("recordingUpdate", apply);
      meeting.participants.joined.removeListener("participantJoined", apply);
      meeting.participants.joined.removeListener("participantLeft", apply);
    };
  }, [meeting, optimisticRecordingStop]);

  useEffect(() => {
    if (!meeting) return;
    let t: number | undefined;
    const schedule = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => hideStreamerPluginRows(), 50);
    };
    hideStreamerPluginRows();
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, { childList: true, subtree: true });
    meeting.self.addListener("roomJoined", schedule);
    return () => {
      mo.disconnect();
      window.clearTimeout(t);
      meeting.self.removeListener("roomJoined", schedule);
    };
  }, [meeting]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !meeting) return;
    const onClick = (e: MouseEvent) => {
      const path = e.composedPath();
      const host = path.find(
        (n): n is HTMLElement =>
          n instanceof HTMLElement && n.tagName === "RTK-CONTROLBAR-BUTTON",
      );
      if (!host) return;
      const label = host.shadowRoot
        ?.querySelector(".label")
        ?.textContent?.trim();
      if (label === "Invite") {
        e.preventDefault();
        void (async () => {
          try {
            await navigator.clipboard.writeText(inviteUrl);
          } catch {
            return;
          }
          window.clearTimeout(copyToastTimerRef.current);
          setCopyToast({ x: e.clientX, y: e.clientY });
          copyToastTimerRef.current = window.setTimeout(() => {
            setCopyToast(null);
          }, 1000);
        })();
        return;
      }
      if (label === "Record" || label === "Stop recording") {
        e.preventDefault();
        if (!meeting.self.permissions.canRecord) return;
        const rs = meeting.recording.recordingState;
        const recordingActive =
          optimisticRecordingStop ||
          rs === "RECORDING" ||
          rs === "STARTING" ||
          rs === "STOPPING" ||
          rs === "PAUSED";
        if (
          label === "Record" &&
          isAloneInRoom(meeting) &&
          !recordingActive
        ) {
          return;
        }
        if (rs === "PAUSED") {
          void meeting.recording.resume();
          return;
        }
        if (rs === "RECORDING" || label === "Stop recording") {
          setOptimisticRecordingStop(false);
          void meeting.recording.stop();
          return;
        }
        if (rs === "STARTING" || rs === "STOPPING") return;
        void (async () => {
          try {
            const cached = sessionStorage.getItem(
              recordingEmailSessionKey(meetingId),
            );
            if (cached && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cached)) {
              setOptimisticRecordingStop(true);
              void meeting.recording
                .start()
                .catch(() => setOptimisticRecordingStop(false));
              void postRecordingNotify(meetingId, { email: cached }).catch(
                (err) =>
                  console.error("[call] recording-notify failed", err),
              );
              return;
            }
          } catch {
            /* open modal */
          }
          setRecEmail("");
          setRecEmailErr(null);
          setRecModalOpen(true);
        })();
      }
    };
    wrap.addEventListener("click", onClick, true);
    return () => {
      wrap.removeEventListener("click", onClick, true);
      window.clearTimeout(copyToastTimerRef.current);
    };
  }, [inviteUrl, meeting, meetingId, optimisticRecordingStop]);

  function onRecModalOk() {
    if (!meeting) return;
    const em = recEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) {
      setRecEmailErr("Enter a valid email");
      return;
    }
    setRecEmailErr(null);
    sessionStorage.setItem(recordingEmailSessionKey(meetingId), em);
    setRecModalOpen(false);
    setOptimisticRecordingStop(true);
    void meeting.recording
      .start()
      .catch(() => setOptimisticRecordingStop(false));
    void postRecordingNotify(meetingId, { email: em }).catch((err) => {
      console.error("[call] recording-notify failed", err);
      window.alert(
        "Recording started, but saving your email failed. The default recipient may get the link.",
      );
    });
  }

  function onRecModalCancel() {
    if (!meeting) return;
    setRecEmailErr(null);
    sessionStorage.removeItem(recordingEmailSessionKey(meetingId));
    setRecModalOpen(false);
    setOptimisticRecordingStop(true);
    void meeting.recording
      .start()
      .catch(() => setOptimisticRecordingStop(false));
    void postRecordingNotify(meetingId, { useDefault: true }).catch((err) =>
      console.error("[call] recording-notify useDefault failed", err),
    );
  }

  const copyToastNode =
    copyToast &&
    createPortal(
      <div
        className="call-copy-toast"
        style={{ left: copyToast.x, top: copyToast.y }}
        role="status"
      >
        Link copied
      </div>,
      document.body,
    );

  const recModalNode =
    recModalOpen &&
    createPortal(
      <div
        className="call-modal-backdrop"
        role="presentation"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            setRecModalOpen(false);
            setRecEmailErr(null);
          }
        }}
      >
        <div
          className="call-modal"
          role="dialog"
          aria-labelledby="call-rec-email-title"
          onClick={(e) => e.stopPropagation()}
        >
          <h2 id="call-rec-email-title" className="call-modal-title">
            Please enter your email to get the recording link
          </h2>
          <label className="call-modal-label" htmlFor="call-rec-email">
            Email
          </label>
          <input
            id="call-rec-email"
            type="email"
            className="call-modal-input"
            value={recEmail}
            onChange={(e) => setRecEmail(e.target.value)}
            placeholder="you@example.com"
            autoComplete="email"
            autoFocus
          />
          {recEmailErr ? (
            <div className="call-modal-error">{recEmailErr}</div>
          ) : null}
          <div className="call-modal-actions">
            <button
              type="button"
              className="primary"
              onClick={() => onRecModalOk()}
            >
              OK
            </button>
            <button
              type="button"
              className="call-modal-cancel"
              onClick={() => onRecModalCancel()}
            >
              Cancel
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );

  const idleModalNode =
    idleModalOpen &&
    createPortal(
      <div
        className="call-modal-backdrop call-idle-modal-backdrop"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="call-idle-title"
      >
        <div className="call-modal" role="document">
          <h2 id="call-idle-title" className="call-modal-title">
            Is this session active? If so, click «Ok». The session will be
            terminated in{" "}
            <span className="call-idle-countdown">
              {formatMmSs(idleSecondsLeft)}
            </span>{" "}
            seconds.
          </h2>
          <div className="call-modal-actions">
            <button
              type="button"
              className="primary"
              onClick={() => {
                setIdleModalOpen(false);
                aloneSinceRef.current = Date.now();
              }}
            >
              Ok
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );

  return (
    <div className="call-wrap" ref={wrapRef}>
      {copyToastNode}
      {recModalNode}
      {idleModalNode}
      <RtkMeeting
        mode="fill"
        meeting={meeting}
        showSetupScreen={true}
        loadConfigFromPreset={false}
        config={meetingConfig}
      />
    </div>
  );
}

function CallSession({
  authToken,
  inviteUrl,
  displayName,
  meetingId,
  onLeave,
}: {
  authToken: string;
  inviteUrl: string;
  displayName: string;
  meetingId: string;
  onLeave: () => void;
}) {
  const [meeting, initMeeting] = useRealtimeKitClient();

  useEffect(() => {
    void initMeeting({
      authToken,
      modules: {
        livestream: false,
      },
      defaults: {
        audio: true,
        video: false,
        mediaConfiguration: {
          audio: {
            echoCancellation: true,
            /** опечатка в типах SDK: noiseSupression */
            noiseSupression: true,
            autoGainControl: true,
          },
        },
      },
    });
  }, [authToken, initMeeting]);

  useEffect(() => {
    if (!meeting) return;
    const onRoomLeft = () => {
      onLeave();
    };
    meeting.self.addListener("roomLeft", onRoomLeft);
    return () => {
      meeting.self.removeListener("roomLeft", onRoomLeft);
    };
  }, [meeting, onLeave]);

  return (
    <RealtimeKitProvider
      value={meeting}
      fallback={<div className="lobby">Connecting…</div>}
    >
      {meeting ? (
        <MeetingUI
          inviteUrl={inviteUrl}
          displayName={displayName}
          meetingId={meetingId}
        />
      ) : null}
    </RealtimeKitProvider>
  );
}

export default function App() {
  const [name, setName] = useState(() => {
    try {
      return localStorage.getItem("voice_display_name") ?? "";
    } catch {
      return "";
    }
  });
  const [roomId, setRoomId] = useState(() => {
    try {
      const p = new URLSearchParams(window.location.search);
      return p.get("room")?.trim() ?? "";
    } catch {
      return "";
    }
  });
  const [activeMeetingId, setActiveMeetingId] = useState<string | null>(null);
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem("voice_display_name", name);
    } catch {
      /* ignore */
    }
  }, [name]);

  async function createRoom() {
    setErr(null);
    setBusy(true);
    try {
      const { meetingId } = await api("/meetings", {
        title: "Your call room",
      });
      if (!meetingId) throw new Error("Нет meetingId");
      setActiveMeetingId(meetingId);
      const { authToken: t } = await api(`/meetings/${meetingId}/join`, {
        name: name.trim() || "Гость",
      });
      if (!t) throw new Error("Нет токена");
      setAuthToken(t);
      window.history.replaceState({}, "", roomUrl(meetingId));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function joinRoom() {
    setErr(null);
    setBusy(true);
    try {
      const id = parseRoomFromInput(roomId);
      if (!id) throw new Error("Укажите ID комнаты или ссылку");
      setActiveMeetingId(id);
      const { authToken: t } = await api(`/meetings/${id}/join`, {
        name: name.trim() || "Гость",
      });
      if (!t) throw new Error("Нет токена");
      setAuthToken(t);
      window.history.replaceState({}, "", roomUrl(id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const leaveMeeting = useCallback(() => {
    setAuthToken(null);
    setActiveMeetingId(null);
    clearRoomQuery();
  }, []);

  if (authToken && activeMeetingId) {
    return (
      <CallSession
        authToken={authToken}
        inviteUrl={roomUrl(activeMeetingId)}
        displayName={name.trim() || "Гость"}
        meetingId={activeMeetingId}
        onLeave={leaveMeeting}
      />
    );
  }

  const roomLinkFilled = roomId.trim().length > 0;

  return (
    <div className="lobby">
      <h1>Toonbox web-calls</h1>

      {err ? <div className="error">{err}</div> : null}

      <div className="field">
        <label htmlFor="name">Your name</label>
        <input
          id="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Alex"
          autoComplete="nickname"
        />
      </div>

      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || roomLinkFilled}
          onClick={() => void createRoom()}
        >
          Create room
        </button>
      </div>

      <hr className="sep" />

      <div className="field">
        <label htmlFor="room">Room link</label>
        <input
          id="room"
          value={roomId}
          onChange={(e) => setRoomId(e.target.value)}
          placeholder="Paste link or room id"
          autoComplete="off"
        />
      </div>

      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={busy || !roomLinkFilled}
          onClick={() => void joinRoom()}
        >
          Enter
        </button>
      </div>
    </div>
  );
}
