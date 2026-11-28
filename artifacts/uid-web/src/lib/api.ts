let resumeAt = 0;

class FetchAccessRestricted extends Error {}

async function fetchOne(uid: string) {
  let res: Response;
  let recoveryAttempted = false;
  for (;;) {
    while (Date.now() < resumeAt) {
      await new Promise(resolve => setTimeout(resolve, Math.min(60_000, resumeAt - Date.now())));
    }
    try {
      res = await fetch("/api/fb/uid/fetch", {
        method: "POST",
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
    const seconds = Number(res.headers.get("Retry-After"));
    resumeAt = Math.max(resumeAt, Date.now() + 1000 * (seconds > 0 && Number.isFinite(seconds) ? seconds : 60));
  }

  if (res.status === 401 || res.status === 403) throw new FetchAccessRestricted();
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
  const restrictedUids = new Set(uids.filter((_, index) => {
    const reply = replies[index];
    return reply.status === "rejected" && reply.reason instanceof FetchAccessRestricted;
  }).map(({ uid }) => uid));
  return {
    results: replies.flatMap(reply => reply.status === "fulfilled" ? reply.value.results : []),
    restrictedUids,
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
