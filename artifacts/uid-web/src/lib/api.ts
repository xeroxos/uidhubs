export async function fetchFBProfiles(uids: { uid: string }[]) {
  if (uids.length === 0) return { results: [] };

  const res = await fetch("/api/fb/uid/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uids: uids.map(({ uid }) => ({ uid })) }),
  });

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
