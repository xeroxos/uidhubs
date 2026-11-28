let resumeAt = 0;

async function fetchOne(uid: string) {
  let res: Response;
  for (;;) {
    while (Date.now() < resumeAt) {
      await new Promise(resolve => setTimeout(resolve, Math.min(60_000, resumeAt - Date.now())));
    }
    res = await fetch("/api/fb/uid/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uids: [{ uid }] }),
    });
    if (res.status !== 429) break;
    const seconds = Number(res.headers.get("Retry-After"));
    resumeAt = Math.max(resumeAt, Date.now() + 1000 * (seconds > 0 && Number.isFinite(seconds) ? seconds : 60));
  }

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
  return { results: replies.flatMap(reply => reply.status === "fulfilled" ? reply.value.results : []) };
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
