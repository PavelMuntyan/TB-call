/**
 * Edge API: создаёт встречи и выдаёт authToken для RealtimeKit (Cloudflare Realtime).
 * Секреты не попадают в браузер.
 */

export interface Env {
  CF_ACCOUNT_ID: string;
  RTK_APP_ID: string;
  CF_API_TOKEN: string;
  /** Title пресета в Dashboard (например group_call_host). API v4 ждёт поле presetName. */
  RTK_PRESET_NAME: string;
}

const corsHeaders: HeadersInit = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function cfApi<T>(
  env: Env,
  path: string,
  init?: RequestInit
): Promise<{ ok: boolean; result?: T; errors?: unknown }> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/realtime/kit/${env.RTK_APP_ID}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const body = (await res.json()) as {
    success?: boolean;
    /** v4 Realtime Kit */
    data?: T;
    /** часть эндпоинтов CF */
    result?: T;
    errors?: unknown;
  };
  if (!body.success) {
    return { ok: false, errors: body.errors ?? body };
  }
  const payload = body.data ?? body.result;
  return { ok: true, result: payload };
}

type MeetingCreateResult = { id: string };
type ParticipantAddResult = {
  auth_token?: string;
  authToken?: string;
  token?: string;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "POST" && path === "/api/meetings") {
        const body = (await request.json().catch(() => ({}))) as {
          title?: string;
        };
        const title =
          typeof body.title === "string" && body.title.trim()
            ? body.title.trim()
            : "Your call room";
        const r = await cfApi<MeetingCreateResult>(env, "/meetings", {
          method: "POST",
          body: JSON.stringify({ title }),
        });
        if (!r.ok || !r.result?.id) {
          return json(
            { error: "Не удалось создать встречу", details: r },
            502
          );
        }
        return json({ meetingId: r.result.id });
      }

      const joinMatch = path.match(/^\/api\/meetings\/([^/]+)\/join$/);
      if (request.method === "POST" && joinMatch) {
        const meetingId = joinMatch[1];
        const body = (await request.json()) as { name?: string };
        const name =
          typeof body.name === "string" && body.name.trim()
            ? body.name.trim()
            : "Гость";
        const participantPayload = {
          name,
          custom_participant_id: crypto.randomUUID(),
          presetName: env.RTK_PRESET_NAME,
        };
        const r = await cfApi<ParticipantAddResult>(
          env,
          `/meetings/${meetingId}/participants`,
          {
            method: "POST",
            body: JSON.stringify(participantPayload),
          }
        );
        if (!r.ok || !r.result) {
          return json(
            { error: "Не удалось добавить участника", details: r },
            502
          );
        }
        const token =
          r.result.auth_token ?? r.result.authToken ?? r.result.token;
        if (!token) {
          return json(
            { error: "Ответ API без токена", details: r.result },
            502
          );
        }
        const patchTitle = await cfApi(env, `/meetings/${encodeURIComponent(meetingId)}`, {
          method: "PATCH",
          body: JSON.stringify({ title: "Your call room" }),
        });
        if (!patchTitle.ok) {
          console.error("[toonbox-call worker] patch meeting title", patchTitle);
        }
        return json({ authToken: token });
      }

      return json({ error: "Not found" }, 404);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return json({ error: message }, 500);
    }
  },
};
