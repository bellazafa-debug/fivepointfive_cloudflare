// The site's Worker (27 Nov 2026).
//
// The site is a Cloudflare Worker that serves static files. A Worker set up
// that way never runs the functions/ folder — that folder is a Cloudflare
// Pages feature — so /api/content and the rest have answered "not found" on
// the live site since it launched. Pages fell back to calling Supabase
// directly, uncached, which is how a 4.4 MB content blob reached every visitor
// and used up the month's Supabase allowance.
//
// This script answers /api/* by calling the same files in functions/api/
// (unchanged, so they still read like the Pages functions they were written
// as) and leaves everything else to the static files. wrangler.jsonc sends
// only /api/* here (run_worker_first), so ordinary page and image requests
// never run this code at all.

import * as content from "../functions/api/content.js";
import * as img from "../functions/api/img/[id].js";
import * as track from "../functions/api/track.js";
import * as stats from "../functions/api/stats.js";
import * as photos from "../functions/api/photos.js";
import * as reserve from "../functions/api/reserve.js";

// Exact paths, then the one with a parameter.
const ROUTES = {
  "/api/content": content,
  "/api/live-content": content,
  "/api/admin/content": content,
  "/api/track": track,
  "/api/stats": stats,
  "/api/photos": photos,
  "/api/reserve": reserve,
};

const json = (obj, status) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    let mod = ROUTES[path];
    const params = {};
    const m = path.match(/^\/api\/img\/([^/]+)$/);
    if (!mod && m) { mod = img; params.id = decodeURIComponent(m[1]); }

    if (!mod) {
      if (path.startsWith("/api/")) return json({ error: "Not found" }, 404);
      return env.ASSETS.fetch(request);
    }

    // The same shape a Pages Function is handed.
    const context = {
      request, env, params, data: {},
      waitUntil: (p) => ctx.waitUntil(p),
      next: () => env.ASSETS.fetch(request),
    };
    const name = "onRequest" + request.method.charAt(0) + request.method.slice(1).toLowerCase();
    const handler = mod[name] || mod.onRequest;
    if (!handler) return json({ error: "Method not allowed" }, 405);
    return handler(context);
  },
};
