// Cloudflare Pages Function — /api/content
//   GET  → returns the live site content (JSON) from Supabase
//   POST → { password, data, updated_at }  publishes new content
//          (password checked inside the database; updated_at is the version
//          the editor loaded, so a stale editor cannot overwrite newer edits)
//
// GET /api/admin/content is the Site Manager read path: always the database,
// never the Cache API, Cache-Control: no-store.
// GET /api/live-content is the public read used by the site pages. It is the
// same cached blob as /api/content, on a URL the zone has never stored, so a
// deploy is not stuck behind an already-cached /api/content copy.
//
// No environment variables required to publish (publishable key is public; password lives in the DB).
//
// ── WHY THE CACHE HEADER MATTERS ─────────────────────────────────────────────
// This endpoint returns the ENTIRE site content blob on every page load. The
// previous header was `s-maxage=20`, which let Cloudflare's edge cache hold the
// response for only 20 seconds. Real visitors arrive minutes apart, so almost
// every request missed the cache and pulled the full payload from Supabase —
// which is what blew through the Supabase egress quota.
//
// Content only changes when someone publishes from /admin, so it is safe to
// cache the blob. The public response tells Cloudflare's zone cache not to
// store it (`Cloudflare-CDN-Cache-Control: no-store`) because that cache sits
// in front of the Worker, ignores query strings on this zone, and kept serving
// hour-old copies after a publish. The Worker Cache API still holds the blob,
// keyed by `updated_at`, so a visit costs a tiny version lookup rather than
// the full payload. After a publish the version changes and the next request
// misses the old key.
//
// Tuning: set CONTENT_CACHE_SECONDS in the Worker environment to change how
// long a versioned Cache API entry is considered fresh.
// ─────────────────────────────────────────────────────────────────────────────

const SUPABASE_URL_DEFAULT = "https://mugbbbfqzxsnaxcmfsnb.supabase.co";
const ANON_DEFAULT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im11Z2JiYmZxenhzbmF4Y21mc25iIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAyNzI4OTMsImV4cCI6MjA5NTg0ODg5M30.OqHOvDcoQH9PSn5-c4w7jxO9Z4JfExkEZOCn8m75xUs";

// How long Cloudflare's edge may serve the cached content (seconds).
const CACHE_SECONDS_DEFAULT = 3600;        // 1 hour
const STALE_SECONDS = 604800;              // serve stale up to 7 days while revalidating

const PUBLIC_ORIGINS = [
  "https://fivepointfivebrewing.com",
  "https://www.fivepointfivebrewing.com",
];

const sb = (env) => {
  const url = env.SUPABASE_URL || SUPABASE_URL_DEFAULT;
  const anon = env.SUPABASE_ANON_KEY || ANON_DEFAULT;
  return { url, headers: { apikey: anon, Authorization: `Bearer ${anon}`, "Content-Type": "application/json" } };
};
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...extra } });

const noStoreHeaders = {
  "Cache-Control": "no-store",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
};

const isAdminRead = (request) => {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  return path === "/api/admin/content";
};

const publicCachePath = (request) => {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  return path === "/api/live-content" ? "/api/live-content" : "/api/content";
};

// Versioned key: a publish changes updated_at, so the next GET cannot hit the old blob.
const cacheKey = (request, version) => {
  const origin = new URL(request.url).origin;
  const v = version ? `?v=${encodeURIComponent(version)}` : "";
  return new Request(`${origin}${publicCachePath(request)}${v}`);
};

const publicCacheHeaders = (cacheSeconds) => ({
  // max-age=0 → the browser always revalidates
  // CDN headers → zone cache must not keep a copy in front of the Worker
  "Cache-Control": `public, max-age=0, s-maxage=${cacheSeconds}, stale-while-revalidate=${STALE_SECONDS}`,
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
});

async function readContentRow(env, select) {
  const { url, headers } = sb(env);
  const r = await fetch(`${url}/rest/v1/site_content?id=eq.1&select=${select}`, {
    headers,
    cache: "no-store",
  });
  const rows = r.ok ? await r.json() : null;
  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  return { r, row };
}

function sameVersion(a, b) {
  if (a == null || b == null) return false;
  const norm = (v) => String(v).trim().replace(" ", "T").replace(/\+00:00$/, "Z").replace(/\+00$/, "Z");
  return norm(a) === norm(b);
}

async function purgeContentCache(request, versions) {
  const cache = caches.default;
  const origins = new Set([new URL(request.url).origin, ...PUBLIC_ORIGINS]);
  const keys = [];
  for (const origin of origins) {
    for (const path of ["/api/content", "/api/content/", "/api/live-content", "/api/live-content/"]) {
      keys.push(`${origin}${path}`);
    }
    for (const version of versions) {
      if (!version) continue;
      keys.push(`${origin}/api/content?v=${encodeURIComponent(version)}`);
      keys.push(`${origin}/api/live-content?v=${encodeURIComponent(version)}`);
    }
  }
  await Promise.all(keys.map((key) => cache.delete(key).catch(() => false)));
}

export async function onRequestGet({ request, env, waitUntil }) {
  if (isAdminRead(request)) return readAdminContent(env);

  const cacheSeconds = Number(env.CONTENT_CACHE_SECONDS) || CACHE_SECONDS_DEFAULT;
  const cache = caches.default;
  try {
    /* A cheap version lookup on every public read. The zone cache used to
       swallow /api/content entirely; with CDN no-store the Worker runs, reads
       updated_at, and serves the blob from the Cache API when the version matches. */
    const { r: versionRes, row: versionRow } = await readContentRow(env, "updated_at");
    const version = versionRow && versionRow.updated_at;
    if (version) {
      const hit = await cache.match(cacheKey(request, version));
      if (hit) return hit;
    }

    const { r, row } = await readContentRow(env, "data,updated_at");
    const data = row && row.data;
    const updatedAt = (row && row.updated_at) || version || null;
    /* A failure is never cached. This used to turn any error from Supabase —
       including the quota restriction — into {data:{}} with an hour-long cache
       header, which would have served an empty site after Supabase recovered. */
    if (!data || !Object.keys(data).length)
      return json({ error: "Content unavailable", status: r.status || versionRes.status }, 502, noStoreHeaders);

    const res = json({ data, updated_at: updatedAt }, 200, publicCacheHeaders(cacheSeconds));
    if (updatedAt) waitUntil(cache.put(cacheKey(request, updatedAt), res.clone()));
    return res;
  } catch (e) {
    return json({ error: String(e) }, 500, noStoreHeaders);
  }
}

async function readAdminContent(env) {
  try {
    const { r, row } = await readContentRow(env, "data,updated_at");
    const data = row && row.data;
    if (!data || !Object.keys(data).length)
      return json({ error: "Content unavailable", status: r.status }, 502, noStoreHeaders);
    return json(
      { data, updated_at: row.updated_at, fresh: true },
      200,
      { ...noStoreHeaders, "X-Content-Fresh": "1" },
    );
  } catch (e) {
    return json({ error: String(e) }, 500, noStoreHeaders);
  }
}

export async function onRequestPost({ request, env }) {
  const { url, headers } = sb(env);
  let body;
  try { body = await request.json(); } catch { body = {}; }
  if (!body || !body.password) return json({ error: "Wrong passcode" }, 401, noStoreHeaders);
  if (!body.data || typeof body.data !== "object") return json({ error: "No data" }, 400, noStoreHeaders);

  const expected = body.updated_at || body.expected_updated_at || null;
  if (!expected)
    return json({ error: "Missing content version — reload the editor and try again" }, 400, noStoreHeaders);

  try {
    const { row: current } = await readContentRow(env, "updated_at");
    const currentVersion = current && current.updated_at;
    if (currentVersion && !sameVersion(currentVersion, expected)) {
      return json({
        error: "Someone else published newer content. Reload the editor before publishing so you do not overwrite their changes.",
        updated_at: currentVersion,
      }, 409, noStoreHeaders);
    }

    const checked = await fetch(`${url}/rest/v1/rpc/publish_content_if_match`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        p_password: body.password,
        p_data: body.data,
        p_expected_updated_at: expected,
      }),
    });

    let result = null;
    if (checked.ok) {
      result = await checked.json();
    } else if (checked.status === 404) {
      /* Migration not applied yet: keep the old RPC working, with the version
         check above as a best-effort guard. Apply the SQL in migrations/ before
         relying on the atomic check. */
      const r = await fetch(`${url}/rest/v1/rpc/publish_content`, {
        method: "POST",
        headers,
        body: JSON.stringify({ p_password: body.password, p_data: body.data }),
      });
      if (!r.ok) return json({ error: "Publish failed", detail: await r.text() }, 502, noStoreHeaders);
      const ok = await r.json();
      if (ok !== true) return json({ error: "Wrong passcode" }, 401, noStoreHeaders);
      const { row: published } = await readContentRow(env, "updated_at");
      result = { ok: true, updated_at: published && published.updated_at };
    } else {
      return json({ error: "Publish failed", detail: await checked.text() }, 502, noStoreHeaders);
    }

    if (!result || result.ok !== true) {
      const err = result && result.error;
      if (err === "conflict") {
        return json({
          error: "Someone else published newer content. Reload the editor before publishing so you do not overwrite their changes.",
          updated_at: result.updated_at || currentVersion || null,
        }, 409, noStoreHeaders);
      }
      if (err === "missing_version")
        return json({ error: "Missing content version — reload the editor and try again" }, 400, noStoreHeaders);
      return json({ error: "Wrong passcode" }, 401, noStoreHeaders);
    }

    const newVersion = result.updated_at || null;
    try { await purgeContentCache(request, [currentVersion, expected, newVersion]); } catch { /* best-effort */ }

    // Best-effort zone purge so a leftover cached /api/content copy disappears
    // immediately. Requires CF_ZONE_ID + CF_API_TOKEN (token needs "Cache Purge").
    // Optional — without it, CDN-Cache-Control: no-store on the new responses
    // plus versioned Cache API keys still keep the homepage current after deploy.
    if (env.CF_ZONE_ID && env.CF_API_TOKEN) {
      const origin = new URL(request.url).origin;
      try {
        await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/purge_cache`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            files: [
              `${origin}/api/content`,
              `${origin}/api/live-content`,
              "https://fivepointfivebrewing.com/api/content",
              "https://www.fivepointfivebrewing.com/api/content",
              "https://fivepointfivebrewing.com/api/live-content",
              "https://www.fivepointfivebrewing.com/api/live-content",
            ],
          }),
        });
      } catch { /* purge is best-effort; publishing already succeeded */ }
    }

    return json({ ok: true, updated_at: newVersion }, 200, noStoreHeaders);
  } catch (e) {
    return json({ error: String(e) }, 500, noStoreHeaders);
  }
}
