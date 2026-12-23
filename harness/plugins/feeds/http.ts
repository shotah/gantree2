/**
 * Size-capped GET. Redirects are followed by hand so a hop to a non-http URL
 * stops the same way the Go client did.
 */
import { refusedHost } from "@/harness/core/egress";
import { version } from "@/package.json";

export const defaultTimeoutMs = 15_000;
export const defaultMaxBytes = 2 << 20;
export const maxRedirects = 5;

const ACCEPT =
  "application/atom+xml, application/rss+xml, application/feed+json, application/json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5";

export const defaultUserAgent = `gantree/${version} (+https://gantree.bldhosting.com)`;

export function userAgentFrom(env: Readonly<Record<string, string>>): string {
  const ua = (env.FEEDS_USER_AGENT ?? "").trim();
  return ua || defaultUserAgent;
}

export function validateURL(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch (err) {
    return `url: ${err instanceof Error ? err.message : "invalid"}`;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "url must be http or https";
  if (!u.host) return "url host is required";
  return refusedHost(u);
}

export type Got = {
  body: Uint8Array;
  contentType: string;
  finalURL: string;
  status?: number;
  etag?: string;
  lastModified?: string;
  notModified?: boolean;
};

export async function httpGet(opts: {
  fetch: typeof fetch;
  url: string;
  userAgent?: string;
  maxBytes?: number;
  signal?: AbortSignal;
  ifNoneMatch?: string;
  ifModifiedSince?: string;
}): Promise<Got> {
  const bad = validateURL(opts.url);
  if (bad) throw new Error(bad);
  const maxBytes = opts.maxBytes != null && opts.maxBytes > 0 ? opts.maxBytes : defaultMaxBytes;
  const ua = (opts.userAgent ?? "").trim() || defaultUserAgent;
  const signal = AbortSignal.any([
    AbortSignal.timeout(defaultTimeoutMs),
    ...(opts.signal ? [opts.signal] : []),
  ]);
  const headers: Record<string, string> = { "User-Agent": ua, Accept: ACCEPT };
  const ifNoneMatch = (opts.ifNoneMatch ?? "").trim();
  const ifModifiedSince = (opts.ifModifiedSince ?? "").trim();
  if (ifNoneMatch !== "") headers["If-None-Match"] = ifNoneMatch;
  if (ifModifiedSince !== "") headers["If-Modified-Since"] = ifModifiedSince;
  let current = opts.url;
  let redirects = 0;
  for (;;) {
    const res = await opts.fetch(current, {
      method: "GET",
      redirect: "manual",
      signal,
      headers,
    });
    if (res.status === 304) {
      await res.body?.cancel();
      return {
        body: new Uint8Array(),
        contentType: "",
        finalURL: current,
        status: 304,
        etag: res.headers.get("etag") ?? ifNoneMatch,
        lastModified: res.headers.get("last-modified") ?? ifModifiedSince,
        notModified: true,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      redirects += 1;
      if (redirects >= maxRedirects) throw new Error(`stopped after ${maxRedirects} redirects`);
      const loc = res.headers.get("location");
      await res.body?.cancel();
      if (!loc) throw new Error(`stopped after ${redirects} redirects`);
      const next = new URL(loc, current).toString();
      const nextBad = validateURL(next);
      if (nextBad) throw new Error(nextBad);
      current = next;
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new Error(`GET ${current}: HTTP ${res.status}`);
    }
    const body = await readLimited(res, maxBytes);
    let ct = res.headers.get("content-type") ?? "";
    const semi = ct.indexOf(";");
    if (semi >= 0) ct = ct.slice(0, semi).trim();
    return {
      body,
      contentType: ct.toLowerCase(),
      finalURL: current,
      status: res.status,
      etag: res.headers.get("etag") ?? "",
      lastModified: res.headers.get("last-modified") ?? "",
      notModified: false,
    };
  }
}

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>;
    try {
      step = await reader.read();
    } catch (err) {
      throw err instanceof Error ? err : new Error("read failed");
    }
    if (step.done) break;
    const value = step.value;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`response larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
