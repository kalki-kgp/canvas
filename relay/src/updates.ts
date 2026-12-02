// ---------------------------------------------------------------------------
// /relay/latest.json: the Mac app's daily update check. Answers with the
// newest GitHub release and its DMG, and adds one to the day's count in D1
// (canvas-stats): app, macOS and CPU versions, install day, country. No IPs,
// no IDs, no cookies. Read the counts with `canvas-stats`.
// ---------------------------------------------------------------------------

const REPO = "kalki-kgp/canvas";
const KINDS = new Set(["check", "new", "manual"]);

type Release = { version: string; url: string; size: number | null };

const clip = (v: string | null, max: number) => String(v ?? "").slice(0, max);
const day = () => new Date().toISOString().slice(0, 10);

// The API names the DMG, but Cloudflare's shared IPs often hit its
// unauthenticated rate limit. The releases/latest redirect isn't limited and
// names the tag; the DMG name then follows macos/make-dmg.sh.
async function fromApi(): Promise<Release | null> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { "User-Agent": "canvas-relay", Accept: "application/vnd.github+json" },
  });
  if (!res.ok) {
    return null;
  }
  const release = (await res.json()) as {
    tag_name?: string;
    assets?: { name: string; browser_download_url: string; size: number }[];
  };
  const dmg = (release.assets ?? []).find((a) => a.name.endsWith(".dmg"));
  if (!dmg) {
    return null;
  }
  return {
    version: String(release.tag_name ?? "").replace(/^v/, ""),
    url: dmg.browser_download_url,
    size: dmg.size,
  };
}

async function fromRedirect(): Promise<Release | null> {
  const res = await fetch(`https://github.com/${REPO}/releases/latest`, {
    method: "HEAD",
    redirect: "manual",
    headers: { "User-Agent": "canvas-relay" },
  });
  const tag = (res.headers.get("Location") ?? "").match(/\/releases\/tag\/([^/?#]+)$/);
  if (!tag) {
    return null;
  }
  const version = decodeURIComponent(tag[1]).replace(/^v/, "");
  const url = `https://github.com/${REPO}/releases/download/${tag[1]}/Canvas-${version}.dmg`;
  const dmg = await fetch(url, { method: "HEAD", headers: { "User-Agent": "canvas-relay" } });
  return dmg.ok
    ? { version, url, size: Number(dmg.headers.get("Content-Length")) || null }
    : null;
}

async function latest(ctx: ExecutionContext): Promise<Release | null> {
  const cache = caches.default;
  const key = new Request("https://canvas.paperknife.app/__latest");
  const hit = await cache.match(key);
  if (hit) {
    return hit.json();
  }
  const info =
    (await fromApi().catch(() => null)) ?? (await fromRedirect().catch(() => null));
  if (!info) {
    return null;
  }
  ctx.waitUntil(
    cache.put(
      key,
      new Response(JSON.stringify(info), {
        headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" },
      }),
    ),
  );
  return info;
}

export async function latestJson(
  request: Request,
  url: URL,
  stats: D1Database | undefined,
  ctx: ExecutionContext,
): Promise<Response> {
  const q = url.searchParams;
  if (stats && q.get("v")) {
    const kind = KINDS.has(q.get("kind") ?? "") ? q.get("kind")! : "check";
    const country = String((request as { cf?: { country?: string } }).cf?.country ?? "");
    ctx.waitUntil(
      stats
        .prepare(
          `INSERT INTO hits (day, kind, version, os, arch, since, country, n)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT (day, kind, version, os, arch, since, country) DO UPDATE SET n = n + 1`,
        )
        .bind(day(), kind, clip(q.get("v"), 16), clip(q.get("os"), 16), clip(q.get("arch"), 8),
              clip(q.get("since"), 16), clip(country, 4))
        .run()
        .then(() => undefined)
        .catch(() => undefined),
    );
  }
  const info = await latest(ctx).catch(() => null);
  if (!info) {
    return new Response("GitHub didn't answer", { status: 502 });
  }
  return Response.json(info, { headers: { "Cache-Control": "public, max-age=600" } });
}

// /relay/download: the website's "Get the Mac app". Counts the click (kind
// "download", country only) and sends the browser straight to the newest DMG,
// like stash.paperknife.app/download. Falls back to the releases page.
export async function download(
  request: Request,
  stats: D1Database | undefined,
  ctx: ExecutionContext,
): Promise<Response> {
  if (stats) {
    const country = String((request as { cf?: { country?: string } }).cf?.country ?? "");
    ctx.waitUntil(
      stats
        .prepare(
          `INSERT INTO hits (day, kind, country, n) VALUES (?, 'download', ?, 1)
           ON CONFLICT (day, kind, version, os, arch, since, country) DO UPDATE SET n = n + 1`,
        )
        .bind(day(), clip(country, 4))
        .run()
        .then(() => undefined)
        .catch(() => undefined),
    );
  }
  const info = await latest(ctx).catch(() => null);
  return Response.redirect(info?.url ?? `https://github.com/${REPO}/releases/latest`, 302);
}
