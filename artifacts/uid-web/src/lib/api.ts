const AUTO_WAIT_LIMIT_MS = 15000;
let resumeAt = 0;

export type FetchPauseReason = "rate-limit" | "access";

class FetchPaused extends Error {
  reason: FetchPauseReason;
  constructor(reason: FetchPauseReason) {
    super(reason);
    this.reason = reason;
  }
}

async function fetchOne(uid: string) {
  let res: Response;
  let recoveryAttempted = false;
  let rateLimitRetried = false;
  for (;;) {
    while (Date.now() < resumeAt) {
      const remaining = resumeAt - Date.now();
      if (remaining > AUTO_WAIT_LIMIT_MS) throw new FetchPaused("rate-limit");
      await new Promise(resolve => setTimeout(resolve, remaining));
    }
    try {
      res = await fetch("/api/fb/uid/fetch", {
        method: "POST",
        signal: AbortSignal.timeout(20000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uids: [{ uid }] }),
      });
    } catch (error) {
      if (recoveryAttempted) throw error;
      recoveryAttempted = true;
      resumeAt = Math.max(resumeAt, Date.now() + 3000);
      continue;
    }

    if (res.status !== 429 && !(res.status === 503 && res.headers.has("Retry-After"))) {
      if (recoveryAttempted || ![502, 503, 504].includes(res.status)) break;
      recoveryAttempted = true;
      resumeAt = Math.max(resumeAt, Date.now() + 3000);
      continue;
    }
    const header = res.headers.get("Retry-After") ?? "";
    const now = Date.now();
    const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    resumeAt = Math.max(resumeAt, now + (Number.isFinite(delay) ? Math.max(1000, delay) : 60000));
    if (rateLimitRetried || resumeAt - now > AUTO_WAIT_LIMIT_MS) throw new FetchPaused("rate-limit");
    rateLimitRetried = true;
  }

  if (res.status === 401 || res.status === 403) throw new FetchPaused("access");
  if (!res.ok) throw new Error(`API returned ${res.status}`);

  return res.json() as Promise<{
    results: {
      uid: string;
      result: {
        status: string;
        name?: string;
        username?: string;
        profile_pic?: string;
        follower_count?: number;
        has_instagram?: boolean;
      };
    }[];
  }>;
}

export async function fetchFBProfiles(uids: { uid: string }[]) {
  const replies = await Promise.allSettled(uids.map(({ uid }) => fetchOne(uid)));
  const pausedUids = new Set<string>();
  let pauseReason: FetchPauseReason | undefined;
  replies.forEach((reply, index) => {
    if (reply.status === "rejected" && reply.reason instanceof FetchPaused) {
      pausedUids.add(uids[index].uid);
      if (!pauseReason || reply.reason.reason === "access") pauseReason = reply.reason.reason;
    }
  });
  return {
    results: replies.flatMap(reply => reply.status === "fulfilled" ? reply.value.results : []),
    pausedUids,
    pauseReason,
  };
}

function getSessionId(): string {
  const key = "uid-session-id";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem(key, id);
  }
  return id;
}

export async function trackEvent(
  action: "import" | "fetch",
  entries: string[]
): Promise<void> {
  const uids = entries.map(entry => entry.split("|", 1)[0]);
  if (uids.length === 0) return;
  try {
    fetch("/api/admin/track", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, entries: uids, sessionId: getSessionId() }),
    }).catch(() => {});
  } catch {
    // silent — tracking never blocks main flow
  }
}
