import express, { Request, Response } from 'express';
import axios from 'axios';
import { load } from 'cheerio';
import * as https from 'https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ─────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────
const CONCURRENCY = 20;
const PROXY_VALIDATE_TIMEOUT = 4000;
const PROXY_VALIDATE_TARGET = 'https://www.facebook.com/robots.txt';
const MIN_LIVE_POOL = 30;
const POOL_TTL_MS = 3 * 60 * 1000;
const REQ_TIMEOUT_MS = 15000;
const MAX_RETRIES_PER_JOB = 4;
const TARGET_RPS = 8;
const MAX_HOPS = 5;

const uidPattern = /^[0-9]{1,30}$/;

const hostAllowed = (url: URL): boolean =>
  url.protocol === 'https:' &&
  !url.username &&
  !url.password &&
  !url.port &&
  (url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com'));

// ─────────────────────────────────────────────
// UPSTREAM RESTRICTION ERROR
// ─────────────────────────────────────────────
class UpstreamRestriction extends Error {
  status: 403 | 429;
  retryAfter?: number;
  constructor(status: 403 | 429, retryAfter?: number) {
    super(status === 429 ? 'Facebook requested a pause' : 'Facebook restricted profile access');
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// ─────────────────────────────────────────────
// PROXY SOURCES
// ─────────────────────────────────────────────
const PROXY_SOURCES = [
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks4&timeout=100000&country=all&ssl=all&anonymity=all',
  'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=100000&country=all&ssl=all&anonymity=all',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
  'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt',
];

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36 Edg/146.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:126.0) Gecko/20100101 Firefox/126.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Mobile Safari/537.36',
];

const ACCEPT_LANGS = ['en-US,en;q=0.9', 'en-GB,en;q=0.9', 'id-ID,id;q=0.9,en;q=0.8', 'en-CA,en;q=0.9,fr;q=0.8'];

const pick = <T,>(a: T[]): T => a[Math.floor(Math.random() * a.length)];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = (base: number, spread = 0.4) =>
  Math.floor(base * (1 + (Math.random() * 2 - 1) * spread));

// ─────────────────────────────────────────────
// PROXY POOL
// ─────────────────────────────────────────────
type ProxyProtocol = 'socks4' | 'socks5' | 'http' | 'https';
interface ProxyEntry {
  raw: string;
  protocol: ProxyProtocol;
  url: string;
  agent: SocksProxyAgent | HttpsProxyAgent<string> | https.Agent;
  fails: number;
  lastUsed: number;
  inFlight: number;
}

function buildAgentFor(protocol: ProxyProtocol, url: string) {
  if (protocol === 'socks4' || protocol === 'socks5')
    return new SocksProxyAgent(url, { timeout: REQ_TIMEOUT_MS });
  return new HttpsProxyAgent(url, { rejectUnauthorized: false, timeout: REQ_TIMEOUT_MS });
}

class LiveProxyPool {
  private proxies: ProxyEntry[] = [];
  private lastLoadAt = 0;
  private loading = false;

  get size(): number {
    return this.proxies.length;
  }
  get isStale(): boolean {
    return Date.now() - this.lastLoadAt > POOL_TTL_MS;
  }

  private async fetchSource(url: string): Promise<string[]> {
    try {
      const res = await axios.get<string>(url, {
        timeout: 12000,
        responseType: 'text',
        transformResponse: [(d) => d],
        validateStatus: () => true,
      });
      if (res.status !== 200) return [];
      return String(res.data)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(l));
    } catch {
      return [];
    }
  }

  private detectProtocol(sourceIdx: number): ProxyProtocol {
    return [1, 3, 5, 6].includes(sourceIdx) ? 'socks5' : 'socks4';
  }

  private async validate(raw: string, protocol: ProxyProtocol): Promise<ProxyEntry | null> {
    const url = `${protocol}://${raw}`;
    const agent = buildAgentFor(protocol, url);
    try {
      const t0 = Date.now();
      const res = await axios.get(PROXY_VALIDATE_TARGET, {
        httpsAgent: agent,
        httpAgent: agent,
        proxy: false,
        timeout: PROXY_VALIDATE_TIMEOUT,
        validateStatus: () => true,
        maxRedirects: 2,
      });
      const latency = Date.now() - t0;
      if (res.status >= 200 && res.status < 400 && latency < PROXY_VALIDATE_TIMEOUT) {
        return { raw, protocol, url, agent, fails: 0, lastUsed: 0, inFlight: 0 };
      }
      return null;
    } catch {
      return null;
    }
  }

  async reload(): Promise<number> {
    if (this.loading) return this.size;
    this.loading = true;
    console.log('[pool] reloading + validating...');

    try {
      const sourceResults = await Promise.all(PROXY_SOURCES.map((u) => this.fetchSource(u)));

      const candidates: Array<{ raw: string; protocol: ProxyProtocol }> = [];
      const seen = new Set<string>();
      sourceResults.forEach((list, idx) => {
        const proto = this.detectProtocol(idx);
        for (const raw of list) {
          const key = `${proto}://${raw}`;
          if (!seen.has(key)) {
            seen.add(key);
            candidates.push({ raw, protocol: proto });
          }
        }
      });

      console.log(`[pool] ${candidates.length} candidates, validating (concurrency=100)...`);

      const live: ProxyEntry[] = [];
      const WAVE = 100;
      for (let i = 0; i < candidates.length; i += WAVE) {
        const wave = candidates.slice(i, i + WAVE);
        const results = await Promise.all(wave.map((c) => this.validate(c.raw, c.protocol)));
        for (const r of results) if (r) live.push(r);
        if ((i / WAVE) % 5 === 0) {
          console.log(
            `[pool] validated ${Math.min(i + WAVE, candidates.length)}/${candidates.length} → live=${live.length}`
          );
        }
        if (live.length >= 400) break;
      }

      this.proxies = live;
      this.lastLoadAt = Date.now();
      console.log(`[pool] READY — ${this.proxies.length} live proxies`);
      return this.proxies.length;
    } finally {
      this.loading = false;
    }
  }

  async ensureFresh(): Promise<void> {
    if ((this.size < MIN_LIVE_POOL || this.isStale) && !this.loading) {
      await this.reload();
    }
  }

  acquire(): ProxyEntry | null {
    if (this.proxies.length === 0) return null;
    let best = this.proxies[0];
    let bestScore = Infinity;
    for (const p of this.proxies) {
      const score = p.inFlight * 1000 + p.fails * 100 + (Date.now() - p.lastUsed) / 1000;
      if (score < bestScore) {
        bestScore = score;
        best = p;
      }
    }
    best.inFlight++;
    best.lastUsed = Date.now();
    return best;
  }

  release(p: ProxyEntry, success: boolean): void {
    p.inFlight = Math.max(0, p.inFlight - 1);
    if (!success) {
      p.fails++;
      if (p.fails >= 3) {
        const idx = this.proxies.indexOf(p);
        if (idx !== -1) this.proxies.splice(idx, 1);
      }
    } else {
      p.fails = 0;
    }
  }
}

// ─────────────────────────────────────────────
// HEADERS
// ─────────────────────────────────────────────
function buildHeaders(ua: string, lang: string): Record<string, string> {
  const isMobile = /iPhone|Android/.test(ua);
  const chromeVer = ua.match(/Chrome\/(\d+)/)?.[1] ?? '146';
  const edgeVer = ua.match(/Edg\/(\d+)/)?.[1];
  const brand = edgeVer
    ? `"Chromium";v="${chromeVer}", "Not-A.Brand";v="24", "Microsoft Edge";v="${edgeVer}"`
    : `"Chromium";v="${chromeVer}", "Not-A.Brand";v="24", "Google Chrome";v="${chromeVer}"`;

  return {
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': lang,
    'sec-ch-ua': brand,
    'sec-ch-ua-mobile': isMobile ? '?1' : '?0',
    'sec-ch-ua-platform': isMobile ? '"Android"' : '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'upgrade-insecure-requests': '1',
    'user-agent': ua,
  };
}

// ─────────────────────────────────────────────
// FAST FETCHER (axios + proxy rotation + safe follow)
// ─────────────────────────────────────────────
class FastFetcher {
  private pool = new LiveProxyPool();
  private lastAcquireAt = 0;
  private minGapMs = 1000 / TARGET_RPS;
  private resumeAt = 0;
  private blocked = false;

  async warmup(): Promise<number> {
    return this.pool.reload();
  }
  get proxyCount(): number {
    return this.pool.size;
  }
  get isReady(): boolean {
    return this.pool.size >= MIN_LIVE_POOL;
  }

  /**
   * Safe fetch with hop-by-hop redirect following, host allowlist,
   * rate-limit detection, and login-wall detection.
   * Throws UpstreamRestriction on 401/403/429.
   */
  async fetchHtml(uid: string): Promise<string | null> {
    await this.pool.ensureFresh();

    if (this.blocked) throw new UpstreamRestriction(403);
    if (this.resumeAt > Date.now())
      throw new UpstreamRestriction(429, Math.ceil((this.resumeAt - Date.now()) / 1000));

    let url = new URL('https://www.facebook.com/profile.php');
    url.searchParams.set('id', uid);

    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      if (!hostAllowed(url)) return null;

      // throttle
      const sinceLast = Date.now() - this.lastAcquireAt;
      if (sinceLast < this.minGapMs) await sleep(this.minGapMs - sinceLast);
      this.lastAcquireAt = Date.now();

      const proxy = this.pool.acquire();
      const headers = buildHeaders(pick(USER_AGENTS), pick(ACCEPT_LANGS));
      let ok = false;

      try {
        const res = await axios.get(url.href, {
          headers,
          httpsAgent: proxy?.agent ?? new https.Agent({ rejectUnauthorized: false }),
          httpAgent: proxy?.agent ?? new https.Agent({ rejectUnauthorized: false }),
          proxy: false,
          timeout: REQ_TIMEOUT_MS,
          maxRedirects: 0,
          validateStatus: () => true,
          responseType: 'text',
          transformResponse: [(d) => d],
        });

        // ── rate limit ──
        if (
          res.status === 429 ||
          (res.status === 503 && res.headers['retry-after'] !== undefined)
        ) {
          const header = String(res.headers['retry-after'] ?? '');
          const seconds = /^\d+$/.test(header)
            ? Number(header)
            : (Date.parse(header) - Date.now()) / 1000;
          const delay = Math.max(1, Number.isFinite(seconds) ? Math.ceil(seconds) : 60);
          this.resumeAt = Math.max(this.resumeAt, Date.now() + delay * 1000);
          throw new UpstreamRestriction(429, delay);
        }

        // ── auth restriction ──
        if (res.status === 401 || res.status === 403) {
          this.blocked = true;
          throw new UpstreamRestriction(403);
        }

        // ── redirect ──
        const location = res.headers['location'];
        if ([301, 302, 303, 307, 308].includes(res.status) && location) {
          url = new URL(String(location), url);
          if (/^\/(?:login(?:\.php)?|checkpoint|challenge)(?:\/|$)/i.test(url.pathname)) {
            this.blocked = true;
            throw new UpstreamRestriction(403);
          }
          ok = true; // redirect itself = proxy works
          continue;
        }

        if (res.status !== 200) return null;

        // ── login wall ──
        const body = res.data as string;
        if (/<title>\s*Log in|Log into Facebook|You must log in/i.test(body.slice(0, 4000))) {
          this.blocked = true;
          throw new UpstreamRestriction(403);
        }

        ok = true;
        return body;
      } catch (e) {
        if (e instanceof UpstreamRestriction) {
          if (proxy) this.pool.release(proxy, false);
          throw e;
        }
        // network/proxy error — fall through, retry next hop won't help on hard fail
      } finally {
        if (proxy) this.pool.release(proxy, ok);
      }

      // only retry loop for redirect continuation
      return null;
    }

    return null;
  }
}

// ─────────────────────────────────────────────
// PROFILE EXTRACTOR (parse layer)
// ─────────────────────────────────────────────
interface ProfileResult {
  uid: string;
  status: 'success' | 'error';
  name?: string;
  username?: string;
  profile_pic?: string;
  follower_count?: string;
  has_instagram?: boolean;
  message?: string;
  attempts?: number;
  ms?: number;
}

class ProfileExtractor {
  constructor(private fetcher: FastFetcher) {}

  async extract(uid: string, maxRetries = MAX_RETRIES_PER_JOB): Promise<ProfileResult> {
    const t0 = Date.now();
    let lastErr: UpstreamRestriction | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const html = await this.fetcher.fetchHtml(uid);
        if (!html) continue;

        const $ = load(html);

        const meta = (key: string) =>
          $(`meta[property="${key}"]`).attr('content')?.trim() || null;

        let name = meta('og:title');
        if (name) name = name.replace(/\s*\|\s*Facebook.*$/i, '').trim();

        let profilePic = meta('og:image');

        let username = uid;
        const urlMeta = meta('og:url');
        if (urlMeta) {
          const m = urlMeta.match(/facebook\.com\/([^/?#]+)/);
          if (m && !/^profile\.php$/i.test(m[1])) username = m[1];
        }

        let followerCount = 'Not found';
        const desc = meta('og:description') ?? '';
        const dm = desc.match(/([\d,.]+[KMB]?)\s+(?:followers|likes)/i);
        if (dm) followerCount = dm[1].replace(/,/g, '');
        if (followerCount === 'Not found') {
          const hm =
            html.match(/"follower_count"\s*:\s*(\d+)/i) ||
            html.match(/([\d,]+)\s+followers/i) ||
            html.match(/([\d,]+)\s+likes/i);
          if (hm) followerCount = hm[1].replace(/,/g, '');
        }

        if (!name && !profilePic) {
          // like railway.ts — no useful meta found
          return {
            uid,
            status: 'error',
            message: 'Profile name and picture were not found',
            attempts: attempt,
            ms: Date.now() - t0,
          };
        }

        return {
          uid,
          status: 'success',
          name: name ?? 'Not found',
          username,
          profile_pic: profilePic ?? 'Not found',
          follower_count: followerCount,
          has_instagram: Boolean(username && username !== uid && username !== 'profile.php'),
          attempts: attempt,
          ms: Date.now() - t0,
        };
      } catch (e) {
        if (e instanceof UpstreamRestriction) {
          lastErr = e;
          if (e.status === 403) throw e; // blocked — propagate
          // 429 — wait then retry
          if (e.retryAfter) await sleep(Math.min(e.retryAfter * 1000, 60_000));
          continue;
        }
        // network — retry
      }
    }

    if (lastErr) throw lastErr;
    return {
      uid,
      status: 'error',
      message: 'max retries exhausted',
      attempts: maxRetries,
      ms: Date.now() - t0,
    };
  }

  async extractMany(
    uids: string[],
    concurrency = CONCURRENCY,
    onProgress?: (done: number, total: number, result: ProfileResult) => void
  ): Promise<ProfileResult[]> {
    const results: ProfileResult[] = [];
    const queue = [...uids];
    let done = 0;
    let blockedError: UpstreamRestriction | null = null;

    const worker = async () => {
      while (queue.length > 0 && !blockedError) {
        const uid = queue.shift();
        if (!uid) break;
        try {
          const r = await this.extract(uid);
          done++;
          results.push(r);
          onProgress?.(done, uids.length, r);
        } catch (e) {
          if (e instanceof UpstreamRestriction && e.status === 403) {
            blockedError = e;
            // flush remaining as blocked
            while (queue.length > 0) {
              const u = queue.shift()!;
              const r: ProfileResult = {
                uid: u,
                status: 'error',
                message: 'upstream blocked — job aborted',
              };
              done++;
              results.push(r);
              onProgress?.(done, uids.length, r);
            }
            break;
          }
          // other errors — record and continue
          const r: ProfileResult = {
            uid,
            status: 'error',
            message: e instanceof Error ? e.message : 'unknown',
          };
          done++;
          results.push(r);
          onProgress?.(done, uids.length, r);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, uids.length) }, () => worker()));
    if (blockedError) throw blockedError;
    return results;
  }
}

// ─────────────────────────────────────────────
// APP FACTORY
// ─────────────────────────────────────────────
interface Job {
  id: string;
  total: number;
  done: number;
  startedAt: number;
  results: ProfileResult[];
  status: 'running' | 'done' | 'error';
  error?: string;
}
const jobs = new Map<string, Job>();

export function createApp(
  fetcher: FastFetcher = new FastFetcher(),
  extractor: ProfileExtractor = new ProfileExtractor(fetcher)
) {
  const app = express();
  const events: { action: string; entries: string[]; timestamp: string }[] = [];

  const jsonError = (res: Response, error: unknown) => {
    if (!(error instanceof UpstreamRestriction)) {
      return res.status(500).json({ success: false, error: 'Fetch failed' });
    }
    if (error.retryAfter !== undefined) res.set('Retry-After', String(error.retryAfter));
    return res
      .status(error.status)
      .json({ success: false, code: 'upstream_restricted', error: error.message });
  };

  app.use(express.json({ limit: '50mb' }));

  // ── health ──
  app.get(['/api/fb/health', '/api/healthz', '/health'], (_req, res) =>
    res.json({ status: 'ok', proxies_live: fetcher.proxyCount })
  );

  // ── info ──
  app.get('/', (_req, res) => {
    res.json({
      name: 'UIDHubs FB Profile Extractor',
      version: '3.0',
      target: `${TARGET_RPS} rps → 5000 jobs / 10 min`,
      concurrency: CONCURRENCY,
      proxies_live: fetcher.proxyCount,
      endpoints: {
        'GET /profile?uid=X': 'single extract',
        'POST /api/fb/uid/fetch {uids:[{uid}]}': 'railway-compat single',
        'POST /bulk {uids:[...], concurrency?}': 'sync bulk',
        'POST /jobs {uids:[...]}': 'async job, poll /jobs/:id',
        'GET /jobs/:id': 'job status',
        'GET /api/fb/proxy/pic/:uid': 'redirect to CDN pic',
        'GET /api/admin/events': 'admin (Bearer ADMIN_KEY)',
      },
    });
  });

  // ── railway-compatible single extract ──
  app.post('/api/fb/uid/fetch', async (req: Request, res: Response) => {
    const uids = req.body?.uids;
    const uid = Array.isArray(uids) && uids.length === 1 ? uids[0]?.uid : null;
    if (typeof uid !== 'string' || !uidPattern.test(uid)) {
      return res.status(400).json({ success: false, error: 'Exactly one valid UID is required' });
    }
    try {
      const result = await extractor.extract(uid);
      return res.json({ success: true, results: [{ uid, result }], total: 1 });
    } catch (e) {
      return jsonError(res, e);
    }
  });

  // ── generic single ──
  app.all('/profile', async (req: Request, res: Response) => {
    const uid = req.method === 'POST' ? req.body?.uid : req.query.uid;
    if (!uid || !uidPattern.test(String(uid))) {
      return res.status(400).json({ success: false, error: 'provide valid uid' });
    }
    try {
      const result = await extractor.extract(String(uid));
      if (result.status === 'error')
        return res.status(400).json({ success: false, ...result });
      return res.json({ success: true, data: result, timestamp: new Date().toISOString() });
    } catch (e) {
      return jsonError(res, e);
    }
  });

  // ── check (stub) ──
  app.post('/api/fb/uid/check', (req, res) =>
    res.json({
      success: true,
      uid: req.body?.uid ?? '',
      status: 'unknown',
      message: 'Account check not yet implemented',
    })
  );

  // ── proxy pic ──
  app.get('/api/fb/proxy/pic/:uid', async (req: Request, res: Response) => {
    if (!uidPattern.test(req.params.uid)) return res.sendStatus(404);
    try {
      const result = await extractor.extract(req.params.uid);
      if (result.status !== 'success' || !result.profile_pic || result.profile_pic === 'Not found')
        return res.sendStatus(404);
      const picture = new URL(result.profile_pic);
      if (
        picture.protocol !== 'https:' ||
        picture.username ||
        picture.password ||
        !['.fbcdn.net', '.fbsbx.com'].some((suffix) => picture.hostname.endsWith(suffix))
      ) {
        return res.sendStatus(404);
      }
      return res.redirect(picture.href);
    } catch (e) {
      return jsonError(res, e);
    }
  });

  // ── bulk sync ──
  app.post('/bulk', async (req: Request, res: Response) => {
    const uids: string[] = Array.isArray(req.body?.uids) ? req.body.uids : [];
    const validUids = uids.filter((u) => typeof u === 'string' && uidPattern.test(u));
    const concurrency = Math.min(Number(req.body?.concurrency) || CONCURRENCY, 50);
    if (validUids.length === 0)
      return res.status(400).json({ success: false, error: 'uids array required' });

    const t0 = Date.now();
    console.log(`[bulk] starting ${validUids.length} uids @ concurrency=${concurrency}`);
    try {
      const results = await extractor.extractMany(validUids, concurrency, (d, t, r) => {
        if (d % 100 === 0 || d === t) console.log(`[bulk] ${d}/${t} (${r.status})`);
      });
      const elapsed = (Date.now() - t0) / 1000;
      const ok = results.filter((r) => r.status === 'success').length;
      return res.json({
        success: true,
        total: results.length,
        ok,
        failed: results.length - ok,
        elapsed_sec: parseFloat(elapsed.toFixed(2)),
        rps: parseFloat((results.length / elapsed).toFixed(2)),
        results,
      });
    } catch (e) {
      return jsonError(res, e);
    }
  });

  // ── jobs async ──
  app.post('/jobs', async (req: Request, res: Response) => {
    const uids: string[] = Array.isArray(req.body?.uids) ? req.body.uids : [];
    const validUids = uids.filter((u) => typeof u === 'string' && uidPattern.test(u));
    const concurrency = Math.min(Number(req.body?.concurrency) || CONCURRENCY, 50);
    if (validUids.length === 0)
      return res.status(400).json({ success: false, error: 'uids array required' });

    const id = Math.random().toString(36).slice(2, 10);
    const job: Job = {
      id,
      total: validUids.length,
      done: 0,
      startedAt: Date.now(),
      results: [],
      status: 'running',
    };
    jobs.set(id, job);

    extractor
      .extractMany(validUids, concurrency, (d, _t, r) => {
        job.done = d;
        job.results.push(r);
        if (d % 100 === 0) console.log(`[job:${id}] ${d}/${job.total}`);
      })
      .then(() => {
        job.status = 'done';
        const elapsed = (Date.now() - job.startedAt) / 1000;
        console.log(
          `[job:${id}] DONE ${job.total} in ${elapsed.toFixed(1)}s (${(job.total / elapsed).toFixed(2)} rps)`
        );
      })
      .catch((e: unknown) => {
        job.status = 'error';
        job.error = e instanceof Error ? e.message : 'unknown';
        console.log(`[job:${id}] ERROR ${job.error}`);
      });

    return res.json({ success: true, job_id: id, total: validUids.length, poll: `/jobs/${id}` });
  });

  app.get('/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ success: false, error: 'job not found' });
    return res.json({
      success: true,
      job_id: job.id,
      status: job.status,
      error: job.error,
      progress: `${job.done}/${job.total}`,
      pct: Math.round((job.done / job.total) * 100),
      elapsed_sec: parseFloat(((Date.now() - job.startedAt) / 1000).toFixed(1)),
      results: job.status === 'done' ? job.results : job.results.slice(-20),
    });
  });

  // ── admin ──
  app.post('/api/admin/track', (req: Request, res: Response) => {
    const { action, entries } = req.body ?? {};
    if (!['import', 'fetch'].includes(action) || !Array.isArray(entries)) {
      return res.status(400).json({ error: 'Missing fields' });
    }
    events.unshift({
      action,
      entries: entries
        .slice(0, 1000)
        .filter((uid: unknown): uid is string => typeof uid === 'string' && uidPattern.test(uid)),
      timestamp: new Date().toISOString(),
    });
    if (events.length > 250) events.pop();
    return res.json({ ok: true });
  });

  app.get('/api/admin/events', (req: Request, res: Response) => {
    const key = process.env.ADMIN_KEY;
    const expected = Buffer.from('Bearer ' + (key ?? ''));
    const supplied = Buffer.from(req.get('Authorization') ?? '');
    if (!key || expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return res.json({ events, total: events.length });
  });

  // ── api 404 ──
  app.use(['/api', '/apps'], (_req, res) =>
    res.status(404).json({ error: 'Endpoint not found' })
  );

  // ── static UI ──
  const webRoot = path.resolve('artifacts/uid-web/dist/public');
  app.use(express.static(webRoot));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(webRoot, 'index.html')));

  return app;
}

// ─────────────────────────────────────────────
// BOOT
// ─────────────────────────────────────────────
const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT ?? 8080);
  const fetcher = new FastFetcher();
  const extractor = new ProfileExtractor(fetcher);
  const app = createApp(fetcher, extractor);

  (async () => {
    console.log('[boot] warming validated proxy pool (20-40s)...');
    try {
      const n = await fetcher.warmup();
      console.log(`[pool] ${n} live proxies ready`);
    } catch (e) {
      console.log('[pool] warmup failed:', e instanceof Error ? e.message : e);
    }

    setInterval(() => {
      console.log('[pool] background refresh...');
      fetcher.warmup().catch((e) => console.log('[pool] refresh err', e?.message));
    }, 150_000);

    app.listen(port, '0.0.0.0', () => console.log(`[ready] http://0.0.0.0:${port}`));
  })();
    }
