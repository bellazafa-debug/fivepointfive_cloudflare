// Cloudflare Pages Function — GET /api/img/<id>
//
// Serves one website image out of Supabase's site_images table, and keeps a
// copy at Cloudflare so Supabase is asked once per image, not once per visit.
//
// Images used to live INSIDE the site content as base64 text: 30 photos made
// it 4.4 MB, every visit downloaded all of it, and in November 2026 that used
// up the whole monthly Supabase allowance. Each image is now its own row, and
// a row never changes — a new upload is a new id — so it can be cached for a
// year without ever going stale.

const SUPABASE_URL_DEFAULT = "https://mugbbbfqzxsnaxcmfsnb.supabase.co";
const ANON_DEFAULT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im11Z2JiYmZxenhzbmF4Y21mc25iIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODAyNzI4OTMsImV4cCI6MjA5NTg0ODg5M30.OqHOvDcoQH9PSn5-c4w7jxO9Z4JfExkEZOCn8m75xUs";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (msg, status, cache) =>
  new Response(msg, { status, headers: { "Content-Type": "text/plain", "Cache-Control": cache } });

export async function onRequestGet({ request, params, env, waitUntil }) {
  const id = String(params.id || "").replace(/\.[a-z0-9]+$/i, "").toLowerCase();
  if (!UUID.test(id)) return text("Not found", 404, "public, max-age=300");

  const cache = caches.default;
  const key = new Request(new URL(request.url).origin + "/api/img/" + id);
  const hit = await cache.match(key);
  if (hit) return hit;

  const url = env.SUPABASE_URL || SUPABASE_URL_DEFAULT;
  const anon = env.SUPABASE_ANON_KEY || ANON_DEFAULT;
  try {
    const r = await fetch(`${url}/rest/v1/site_images?id=eq.${id}&select=mime,b64`, {
      headers: { apikey: anon, Authorization: `Bearer ${anon}` },
    });
    // Never cache a failure: Supabase being down for an hour must not mean the
    // picture is missing for a year.
    if (!r.ok) return text("Image unavailable", 502, "no-store");
    const rows = await r.json();
    const row = Array.isArray(rows) && rows[0];
    if (!row) return text("Not found", 404, "public, max-age=300");

    const bin = Uint8Array.from(atob(row.b64), (c) => c.charCodeAt(0));
    const res = new Response(bin, {
      headers: {
        "Content-Type": row.mime,
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
    waitUntil(cache.put(key, res.clone()));
    return res;
  } catch (e) {
    return text("Image unavailable", 502, "no-store");
  }
}
