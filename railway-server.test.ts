import assert from "node:assert/strict";
import test from "node:test";
import { createApp, createFetcher } from "./railway-server.ts";

test("parses profile, rejects missing metadata, and blocks a login wall", async () => {
  let calls = 0;
  const profile = createFetcher(async () => {
    calls++;
    if (calls === 1) return new Response('<meta property="og:title" content="Profile | Facebook"><meta property="og:description" content="1,234 followers">');
    if (calls === 2) return new Response("<title>Unavailable</title>");
    return new Response(null, { status: 302, headers: { Location: "/login.php" } });
  });
  const first = await profile("4");
  assert.equal(first.name, "Profile");
  assert.equal(first.follower_count, 1234);
  assert.equal((await profile("5")).status, "error");
  await assert.rejects(profile("6"), { status: 403 });
  await assert.rejects(profile("7"), { status: 403 });
  assert.equal(calls, 3);
});

test("obeys Retry-After and resumes after the deadline", async () => {
  let now = 0;
  let calls = 0;
  const profile = createFetcher(async () => {
    if (++calls === 1) return new Response(null, { status: 429, headers: { "Retry-After": "20" } });
    return new Response('<meta property="og:image" content="https://example.com/image">');
  }, () => now);
  await assert.rejects(profile("4"), { status: 429, retryAfter: 20 });
  now = 10000;
  await assert.rejects(profile("5"), { status: 429, retryAfter: 10 });
  assert.equal(calls, 1);
  now = 20000;
  assert.equal((await profile("5")).status, "success");
});

test("health, one-UID API, omitted cookie/password, and static UI", async () => {
  const seen = [];
  const server = createApp(async uid => {
    seen.push(uid);
    return { status: "success", name: "Test Profile" };
  }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    assert.equal((await fetch(base + "/api/healthz")).status, 200);
    assert.equal((await fetch(base + "/import")).status, 200);
    const post = uids => fetch(base + "/api/fb/uid/fetch", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uids, cookie: "do-not-process" }),
    });
    assert.equal((await post([{ uid: "4" }, { uid: "5" }])).status, 400);
    const response = await post([{ uid: "4", password: "do-not-process" }]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true, results: [{ uid: "4", result: { status: "success", name: "Test Profile" } }], total: 1 });
    assert.deepEqual(seen, ["4"]);
    assert.equal((await fetch(base + "/apps")).status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
