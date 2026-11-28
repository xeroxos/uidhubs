import express from "express";
import { load } from "cheerio";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";

const uidPattern = /^[0-9]{1,30}$/;
const hostAllowed = (url: URL) => url.protocol === "https:" && !url.username &&
  !url.password && !url.port &&
  (url.hostname === "facebook.com" || url.hostname.endsWith(".facebook.com"));

class UpstreamRestriction extends Error {
  status: 403 | 429;
  retryAfter?: number;
  constructor(status: 403 | 429, retryAfter?: number) {
    super(status === 429 ? "Facebook requested a pause" : "Facebook restricted profile access");
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const windows1252 = new TextDecoder("windows-1252");
const windows1252Bytes = new Map(
  Array.from({ length: 256 }, (_, byte) => [windows1252.decode(Uint8Array.of(byte)), byte] as const),
);

function normalizeProfileName(name: string | null) {
  if (!name) return null;
  // Bengali UTF-8 bytes occasionally arrive decoded as Latin-1 or Windows-1252.
  if (/à[¦§]/.test(name)) {
    const bytes = Array.from(name, char => windows1252Bytes.get(char) ??
      (char.charCodeAt(0) <= 255 ? char.charCodeAt(0) : undefined));
    if (bytes.every((byte): byte is number => byte !== undefined)) {
      try {
        const repaired = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
        if (/[\u0980-\u09FF]/u.test(repaired)) return repaired.normalize("NFC");
      } catch {
        // Keep the supplied text when it is not a valid round trip.
      }
    }
  }
  return name.normalize("NFC");
}

export function createFetcher(request: typeof fetch = fetch, now = Date.now, apiKey?: string) {
  let resumeAt = 0;
  let blocked = false;

  return async function profile(uid: string) {
    let url = new URL(apiKey ? "https://uidapi-one.vercel.app/profile" : "https://www.facebook.com/profile.php");
    url.searchParams.set(apiKey ? "uid" : "id", uid);
    try {
      for (let hop = 0; hop <= 5; hop++) {
        if (blocked) throw new UpstreamRestriction(403);
        if (resumeAt > now()) throw new UpstreamRestriction(429, Math.ceil((resumeAt - now()) / 1000));
        if (!apiKey && !hostAllowed(url)) return { status: "error", message: "Unexpected upstream redirect" };
        const response = await request(url, {
          redirect: "manual",
          headers: apiKey
            ? { "X-API-Key": apiKey, Accept: "application/json" }
            : { "User-Agent": "UIDHubs/1.0", Accept: "text/html" },
          signal: AbortSignal.timeout(10000),
        });
        if (response.status === 429 || (response.status === 503 && response.headers.has("Retry-After"))) {
          await response.body?.cancel();
          const header = response.headers.get("Retry-After") ?? "";
          const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - now()) / 1000;
          const delay = Math.max(1, Number.isFinite(seconds) ? Math.ceil(seconds) : 60);
          resumeAt = Math.max(resumeAt, now() + delay * 1000);
          throw new UpstreamRestriction(429, delay);
        }
        if (response.status === 401 || response.status === 403) {
          blocked = true;
          await response.body?.cancel();
          throw new UpstreamRestriction(403);
        }
        if (apiKey) {
          if (!response.ok) {
            await response.body?.cancel();
            return { status: "error", message: "Profile API request failed" };
          }
          const body = await response.json();
          const data = body?.data;
          const field = (value: unknown) => typeof value === "string" && value.trim() &&
            !/^not found$/i.test(value.trim()) ? value.trim() : null;
          const name = normalizeProfileName(field(data?.name));
          const username = field(data?.username);
          const picture = field(data?.profile_pic);
          let profile_pic: string | null = null;
          if (picture) {
            const parsed = new URL(picture);
            if (parsed.protocol === "https:" && !parsed.username && !parsed.password &&
              [".fbcdn.net", ".fbsbx.com"].some(suffix => parsed.hostname.endsWith(suffix))) profile_pic = parsed.href;
          }
          const rawCount = String(data?.follower_count ?? "").replaceAll(",", "").trim();
          const count = /^\d+$/.test(rawCount) ? Number(rawCount) : NaN;
          if (body?.success !== true || data?.status !== "success" || (!name && !profile_pic)) {
            return { status: "error", username, message: "Profile API returned incomplete data" };
          }
          return { status: "success", name, username, profile_pic,
            follower_count: Number.isSafeInteger(count) ? count : null, has_instagram: Boolean(username) };
        }

        const location = response.headers.get("Location");
        if ([301, 302, 303, 307, 308].includes(response.status) && location) {
          await response.body?.cancel();
          url = new URL(location, url);
          if (/^\/(?:login(?:\.php)?|checkpoint|challenge)(?:\/|$)/i.test(url.pathname)) {
            blocked = true;
            throw new UpstreamRestriction(403);
          }
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          return { status: "error", message: "Could not fetch profile page" };
        }
        const html = await response.text();
        const $ = load(html);
        if (/^(?:log in|log into facebook)\b/i.test($("title").first().text().trim())) {
          blocked = true;
          throw new UpstreamRestriction(403);
        }
        const meta = (key: string) => $('meta[property="' + key + '"]').attr("content")?.trim() || null;
        const name = meta("og:title")?.replace(/\s*\|\s*Facebook.*$/i, "").trim() || null;
        const profile_pic = meta("og:image");
        const description = meta("og:description") ?? "";
        const count = description.match(/([\d,]+)\s+(?:followers|likes)/i)?.[1] ??
          html.match(/"follower_count"\s*:\s*(\d+)/i)?.[1];
        if (!name && !profile_pic) return { status: "error", message: "Profile name and picture were not found" };
        const username = /^\/([a-z0-9.]+)\/?$/i.exec(url.pathname)?.[1];
        return {
          status: "success", name, profile_pic, username: username === "profile.php" ? uid : username ?? uid,
          follower_count: count ? Number(count.replaceAll(",", "")) : null,
          has_instagram: Boolean(username && username !== "profile.php"),
        };
      }
    } catch (error) {
      if (error instanceof UpstreamRestriction) throw error;
    }
    return { status: "error", message: "Could not fetch profile page" };
  };
}

export function createApp(profile = createFetcher()) {
  const app = express();
  const health = (_req, res) => res.json({ status: "ok" });
  const events: { action: string; entries: string[]; timestamp: string }[] = [];
  const jsonError = (res, error: unknown) => {
    if (!(error instanceof UpstreamRestriction)) return res.status(500).json({ success: false, error: "Fetch failed" });
    if (error.retryAfter !== undefined) res.set("Retry-After", String(error.retryAfter));
    return res.status(error.status).json({ success: false, code: "upstream_restricted", error: error.message });
  };

  app.use(express.json({ limit: "256kb" }));
  app.get(["/api/fb/health", "/api/healthz"], health);
  app.get("/api/fb", (_req, res) => res.json({ name: "UIDHubs profile API", runtime: "typescript" }));
  app.post("/api/fb/uid/fetch", async (req, res) => {
    const uids = req.body?.uids;
    const uid = Array.isArray(uids) && uids.length === 1 ? uids[0]?.uid : null;
    if (typeof uid !== "string" || !uidPattern.test(uid)) {
      return res.status(400).json({ success: false, error: "Exactly one valid UID is required" });
    }
    try {
      const result = await profile(uid);
      return res.json({ success: true, results: [{ uid, result }], total: 1 });
    } catch (error) {
      return jsonError(res, error);
    }
  });
  app.post("/api/fb/uid/check", (req, res) =>
    res.json({ success: true, uid: req.body?.uid ?? "", status: "unknown",
      message: "Account check not yet implemented" }));
  app.get("/api/fb/proxy/pic/:uid", async (req, res) => {
    if (!uidPattern.test(req.params.uid)) return res.sendStatus(404);
    try {
      const result = await profile(req.params.uid);
      if (!result.profile_pic) return res.sendStatus(404);
      const picture = new URL(result.profile_pic);
      if (picture.protocol !== "https:" || picture.username || picture.password ||
          ![".fbcdn.net", ".fbsbx.com"].some(suffix => picture.hostname.endsWith(suffix))) return res.sendStatus(404);
      return res.redirect(picture.href);
    } catch (error) {
      return jsonError(res, error);
    }
  });
  app.post("/api/admin/track", (req, res) => {
    const { action, entries } = req.body ?? {};
    if (!["import", "fetch"].includes(action) || !Array.isArray(entries)) return res.status(400).json({ error: "Missing fields" });
    events.unshift({ action, entries: entries.slice(0, 1000).filter(uid => typeof uid === "string" && uidPattern.test(uid)), timestamp: new Date().toISOString() });
    if (events.length > 250) events.pop();
    return res.json({ ok: true });
  });
  app.get("/api/admin/events", (req, res) => {
    const key = process.env.ADMIN_KEY;
    const expected = Buffer.from("Bearer " + (key ?? ""));
    const supplied = Buffer.from(req.get("Authorization") ?? "");
    if (!key || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return res.status(401).json({ error: "Unauthorized" });
    return res.json({ events, total: events.length });
  });
  app.use(["/api", "/apps"], (_req, res) => res.status(404).json({ error: "Endpoint not found" }));
  const webRoot = path.resolve("artifacts/uid-web/dist/public");
  app.use(express.static(webRoot));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(webRoot, "index.html")));
  return app;
}

if (import.meta.main) createApp(createFetcher(fetch, Date.now, process.env.UID_API_KEY?.trim())).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
