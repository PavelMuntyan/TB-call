/**
 * Один процесс на 127.0.0.1:8787: статика из ../dist + API /call/api/*
 * Apache: только ProxyPass /call → http://127.0.0.1:8787/call (см. apache-toonbox.studio.conf)
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
/** { [meetingId]: { email: string, updatedAt: ISO string } } — кто получает ссылку на запись; чистка по updatedAt. */
const RECORDING_NOTIFY_FILE = path.join(ROOT, "recording-notify.json");
const RECORDING_NOTIFY_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Ключи из .dev.vars всегда перезаписывают process.env (PM2/система могли задать пустые). */
const DEV_VARS_KEYS = new Set([
  "CF_ACCOUNT_ID",
  "RTK_APP_ID",
  "CF_API_TOKEN",
  "RTK_PRESET_NAME",
  "REALTIME_API_PORT",
  "RECORDING_NOTIFY_EMAIL",
  "RECORDING_WEBHOOK_SECRET",
  "RESEND_API_KEY",
  "RESEND_FROM",
]);

function loadDevVars() {
  const p = path.join(ROOT, ".dev.vars");
  if (!fs.existsSync(p)) {
    console.error("[toonbox-call] нет файла:", p);
    return;
  }
  let buf = fs.readFileSync(p);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    buf = buf.subarray(3);
  }
  const txt = buf.toString("utf8");
  for (const line of txt.split(/\r?\n/)) {
    const t = line.replace(/^\uFEFF/, "").trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    let v = t.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    if (DEV_VARS_KEYS.has(k) || !process.env[k]) process.env[k] = v;
  }
}
loadDevVars();
console.error(
  "[toonbox-call] ROOT=%s CF_ACCOUNT_ID=%s RTK_APP_ID=%s CF_API_TOKEN=%s",
  ROOT,
  process.env.CF_ACCOUNT_ID ? "ok" : "нет",
  process.env.RTK_APP_ID ? "ok" : "нет",
  process.env.CF_API_TOKEN ? "ok" : "нет",
);

const PORT = Number(process.env.REALTIME_API_PORT || 8787);
const URL_PREFIX = "/call";

/** В ответах Node — в DevTools → Network видно, что страница пошла через Node, а не через старый Alias Apache. */
const HDR_NODE = { "X-Served-By": "toonbox-call-node" };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

function mimeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME[ext] || "application/octet-stream";
}

function safeFileUnderDist(relPath) {
  const rel = relPath.replace(/^\/+/, "");
  const abs = path.normalize(path.join(DIST, rel));
  if (!abs.startsWith(DIST)) return null;
  return abs;
}

/** index.html — без кэша, чтобы после деплоя сразу подтягивался новый index с новыми хэшами; hashed assets — долго. */
function cacheControlForDistTail(tail) {
  if (tail === "index.html" || /\.html$/i.test(tail)) {
    return "no-cache, no-store, must-revalidate";
  }
  if (tail.startsWith("assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}

function sendJson(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    ...HDR_NODE,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function cfApi(env, apiPath, init) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/realtime/kit/${env.RTK_APP_ID}${apiPath}`;
  const headers = {
    Authorization: `Bearer ${env.CF_API_TOKEN}`,
    ...(init?.method === "GET" || init?.method === "HEAD"
      ? {}
      : { "Content-Type": "application/json" }),
    ...(init?.headers ?? {}),
  };
  const res = await fetch(url, {
    ...init,
    headers,
  });
  const body = await res.json();
  if (!body.success) {
    return { ok: false, errors: body.errors ?? body };
  }
  const payload = body.data ?? body.result;
  return { ok: true, result: payload };
}

/**
 * Письмо через https://resend.com (API key в .dev.vars).
 * Альтернативы — любой SMTP через отдельный скрипт; здесь без лишних зависимостей.
 */
function readRecordingNotifyStore() {
  try {
    if (!fs.existsSync(RECORDING_NOTIFY_FILE)) return {};
    const raw = fs.readFileSync(RECORDING_NOTIFY_FILE, "utf8");
    const j = JSON.parse(raw);
    return typeof j === "object" && j !== null && !Array.isArray(j) ? j : {};
  } catch (e) {
    console.error("[toonbox-call] recording-notify.json read:", e);
    return {};
  }
}

function writeRecordingNotifyStore(store) {
  const tmp = `${RECORDING_NOTIFY_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, RECORDING_NOTIFY_FILE);
}

function pruneRecordingNotifyStore(store) {
  const now = Date.now();
  for (const id of Object.keys(store)) {
    const v = store[id];
    const t = v?.updatedAt ? Date.parse(v.updatedAt) : 0;
    if (!v?.email || Number.isNaN(t) || now - t > RECORDING_NOTIFY_MAX_AGE_MS) {
      delete store[id];
    }
  }
}

function getRecordingNotifyEmail(meetingId) {
  if (!meetingId || typeof meetingId !== "string") return null;
  const store = readRecordingNotifyStore();
  const n = Object.keys(store).length;
  pruneRecordingNotifyStore(store);
  if (Object.keys(store).length !== n) {
    writeRecordingNotifyStore(store);
  }
  const v = store[meetingId];
  if (v && typeof v.email === "string" && v.email.includes("@")) {
    return v.email.trim();
  }
  return null;
}

function setRecordingNotifyEntry(meetingId, { email, useDefault }) {
  if (!meetingId || typeof meetingId !== "string") {
    throw new Error("meetingId");
  }
  const store = readRecordingNotifyStore();
  pruneRecordingNotifyStore(store);
  if (useDefault === true) {
    delete store[meetingId];
  } else if (typeof email === "string" && email.trim()) {
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      throw new Error("Invalid email");
    }
    store[meetingId] = {
      email: trimmed,
      updatedAt: new Date().toISOString(),
    };
  } else {
    throw new Error("email or useDefault");
  }
  writeRecordingNotifyStore(store);
}

async function sendEmailResend({ to, subject, text, html }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.error(
      "[toonbox-call] RESEND_API_KEY не задан — письмо не отправлено. Ссылка только в логе.",
    );
    return { ok: false, skipped: true };
  }
  const from =
    process.env.RESEND_FROM || "RealtimeKit <onboarding@resend.dev>";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      text,
      html,
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("[toonbox-call] Resend error:", res.status, j);
    return { ok: false, details: j };
  }
  return { ok: true, id: j.id };
}

async function processRecordingUploadedWebhook(env, payload) {
  const rec = payload.recording;
  const recordingId = rec?.id ?? rec?.recordingId;
  if (!recordingId) {
    console.error("[toonbox-call] webhook: нет recording id", payload);
    return;
  }
  const r = await cfApi(env, `/recordings/${encodeURIComponent(recordingId)}`, {
    method: "GET",
  });
  if (!r.ok || !r.result) {
    console.error("[toonbox-call] fetch recording failed", r);
    return;
  }
  const data = r.result;
  const videoUrl = data.download_url || data.downloadUrl;
  const audioUrl = data.audio_download_url || data.audioDownloadUrl;
  const meetingId = data.meeting_id ?? rec.meetingId ?? payload.meeting?.id;
  const lines = [
    `Your Toonbox Call recording is ready.`,
    meetingId ? `Meeting ID: ${meetingId}` : null,
    videoUrl ? `Video: ${videoUrl}` : null,
    audioUrl ? `Audio: ${audioUrl}` : null,
    data.download_url_expiry || data.downloadUrlExpiry
      ? `Link valid until: ${data.download_url_expiry || data.downloadUrlExpiry}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const customTo = meetingId ? getRecordingNotifyEmail(meetingId) : null;
  const to =
    customTo ||
    process.env.RECORDING_NOTIFY_EMAIL;
  const subject = `Toonbox Call recording${meetingId ? ` ${meetingId}` : ""}`;
  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/"/g, "&quot;");
  const html = [
    "<p>Your Toonbox Call recording is ready.</p>",
    meetingId ? `<p>Meeting ID: ${esc(meetingId)}</p>` : "",
    videoUrl
      ? `<p>Video: <a href="${esc(videoUrl)}">${esc(videoUrl)}</a></p>`
      : "",
    audioUrl
      ? `<p>Audio: <a href="${esc(audioUrl)}">${esc(audioUrl)}</a></p>`
      : "",
  ].join("");

  console.error(
    "[toonbox-call] запись готова →",
    lines,
    to ? `(email → ${to})` : "(email не задан — письмо не отправлено)",
  );

  if (!to) return;
  await sendEmailResend({
    to,
    subject,
    text: lines,
    html: html || `<pre>${esc(lines)}</pre>`,
  });
}

async function handleApi(req, res, pathname) {
  const env = {
    CF_ACCOUNT_ID: process.env.CF_ACCOUNT_ID,
    RTK_APP_ID: process.env.RTK_APP_ID,
    CF_API_TOKEN: process.env.CF_API_TOKEN,
    RTK_PRESET_NAME: process.env.RTK_PRESET_NAME || "group_call_host",
  };

  if (!env.CF_ACCOUNT_ID || !env.RTK_APP_ID || !env.CF_API_TOKEN) {
    sendJson(
      res,
      { error: "Не заданы переменные в .dev.vars на сервере" },
      500
    );
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      ...HDR_NODE,
    });
    res.end();
    return;
  }

  try {
    /**
     * Webhook RealtimeKit: событие recording.statusUpdate (status UPLOADED).
     * Зарегистрировать в Cloudflare: Realtime Kit → Webhooks → URL, например:
     *   https://toonbox.studio/call/api/webhooks/realtime?token=СЕКРЕТ
     * События: recording.statusUpdate
     * В .dev.vars: RECORDING_WEBHOOK_SECRET=СЕКРЕТ (опционально, но лучше задать)
     * Письмо: RESEND_API_KEY + RESEND_FROM; получатель RECORDING_NOTIFY_EMAIL
     */
    if (req.method === "POST" && pathname === "/api/webhooks/realtime") {
      const whSecret = process.env.RECORDING_WEBHOOK_SECRET;
      if (whSecret) {
        const host = req.headers.host || "localhost";
        const u = new URL(req.url || "/", `http://${host}`);
        const tok =
          u.searchParams.get("token") || req.headers["x-webhook-token"];
        if (tok !== whSecret) {
          console.warn(
            "[toonbox-call] webhook: отклонён запрос (token в URL не совпадает с RECORDING_WEBHOOK_SECRET на сервере)",
          );
          sendJson(res, { error: "Unauthorized" }, 401);
          return;
        }
      }
      const raw = await readBody(req);
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        console.warn("[toonbox-call] webhook: пришёл не JSON");
        sendJson(res, { error: "Invalid JSON" }, 400);
        return;
      }
      const ev = body.event ?? "(без поля event)";
      const recId = body.recording?.id ?? "";
      console.error(
        `[toonbox-call] webhook: принято событие "${ev}"${recId ? ` recording=${recId}` : ""}`,
      );
      sendJson(res, { ok: true });
      if (body.event === "recording.statusUpdate") {
        const st = body.recording?.status;
        if (st === "UPLOADED") {
          void processRecordingUploadedWebhook(env, body).catch((e) =>
            console.error("[toonbox-call] recording webhook", e),
          );
        }
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/meetings") {
      const raw = await readBody(req);
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }
      const title =
        typeof body.title === "string" && body.title.trim()
          ? body.title.trim()
          : "Your call room";
      const r = await cfApi(env, "/meetings", {
        method: "POST",
        body: JSON.stringify({ title }),
      });
      if (!r.ok || !r.result?.id) {
        sendJson(res, { error: "Не удалось создать встречу", details: r }, 502);
        return;
      }
      sendJson(res, { meetingId: r.result.id });
      return;
    }

    const joinMatch = pathname.match(/^\/api\/meetings\/([^/]+)\/join$/);
    if (req.method === "POST" && joinMatch) {
      const meetingId = joinMatch[1];
      const raw = await readBody(req);
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }
      const name =
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : "Гость";
      const participantPayload = {
        name,
        custom_participant_id: randomUUID(),
        presetName: env.RTK_PRESET_NAME,
      };
      const r = await cfApi(env, `/meetings/${meetingId}/participants`, {
        method: "POST",
        body: JSON.stringify(participantPayload),
      });
      if (!r.ok || !r.result) {
        sendJson(
          res,
          { error: "Не удалось добавить участника", details: r },
          502
        );
        return;
      }
      const token =
        r.result.auth_token ?? r.result.authToken ?? r.result.token;
      if (!token) {
        sendJson(
          res,
          { error: "Ответ API без токена", details: r.result },
          502
        );
        return;
      }
      const patchTitle = await cfApi(
        env,
        `/meetings/${encodeURIComponent(meetingId)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ title: "Your call room" }),
        },
      );
      if (!patchTitle.ok) {
        console.error("[toonbox-call] patch meeting title", patchTitle);
      }
      sendJson(res, { authToken: token });
      return;
    }

    if (req.method === "POST" && pathname === "/api/meetings/recording-notify") {
      const raw = await readBody(req);
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, { error: "Invalid JSON" }, 400);
          return;
        }
      }
      const meetingId =
        typeof body.meetingId === "string" ? body.meetingId.trim() : "";
      if (!meetingId) {
        sendJson(res, { error: "meetingId required" }, 400);
        return;
      }
      try {
        if (body.useDefault === true) {
          setRecordingNotifyEntry(meetingId, { useDefault: true });
        } else if (typeof body.email === "string") {
          setRecordingNotifyEntry(meetingId, { email: body.email });
        } else {
          sendJson(res, { error: "email or useDefault required" }, 400);
          return;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        sendJson(res, { error: msg }, 400);
        return;
      }
      sendJson(res, { ok: true });
      return;
    }

    sendJson(res, { error: "Not found" }, 404);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    sendJson(res, { error: message }, 500);
  }
}

function serveStatic(req, res, pathname) {
  let tail = pathname.slice(URL_PREFIX.length);
  if (tail === "" || tail === "/") {
    tail = "index.html";
  } else if (tail.startsWith("/")) {
    tail = tail.slice(1);
  }
  const filePath = safeFileUnderDist(tail);
  if (!filePath) {
    res.writeHead(403, HDR_NODE);
    res.end();
    return;
  }

  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const buf = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": mimeFor(filePath),
      "Cache-Control": cacheControlForDistTail(tail),
      ...HDR_NODE,
    });
    res.end(buf);
    return;
  }

  const indexHtml = path.join(DIST, "index.html");
  if (fs.existsSync(indexHtml)) {
    const buf = fs.readFileSync(indexHtml);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": cacheControlForDistTail("index.html"),
      ...HDR_NODE,
    });
    res.end(buf);
    return;
  }

  res.writeHead(404, { "Content-Type": "text/plain", ...HDR_NODE });
  res.end("Not found");
}

const server = http.createServer(async (req, res) => {
  const host = req.headers.host || "localhost";
  const url = new URL(req.url || "/", `http://${host}`);
  const pathname = url.pathname;

  if (!pathname.startsWith(URL_PREFIX)) {
    res.writeHead(404, { "Content-Type": "text/plain", ...HDR_NODE });
    res.end("Use " + URL_PREFIX);
    return;
  }

  const afterPrefix = pathname.slice(URL_PREFIX.length) || "/";
  if (afterPrefix.startsWith("/api")) {
    await handleApi(req, res, afterPrefix);
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, HDR_NODE);
    res.end();
    return;
  }

  if (!fs.existsSync(DIST)) {
    res.writeHead(500, {
      "Content-Type": "text/plain; charset=utf-8",
      ...HDR_NODE,
    });
    res.end("Нет папки dist. На сервере выполните сборку из архива.");
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, "127.0.0.1", () => {
  console.error(
    `toonbox-call: http://127.0.0.1:${PORT}${URL_PREFIX}/ (статика + API)`
  );
});
