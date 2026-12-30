import type { IncomingHttpHeaders } from "node:http";

/**
 * Vespera has no sign-in, so any web page that someone opens could send it a request from their
 * browser. Browsers say where a request comes from, and that is checked here. Scripts, the CLI and
 * agents send neither header and stay allowed.
 */
export const OTHER_SITE_MESSAGE =
  "Refused: this request comes from another website. Open Vespera itself and try again. Scripts can send an API key.";

export interface SiteCheck {
  method: string;
  headers: IncomingHttpHeaders;
  /** True once the server has checked the Bearer token. A web page cannot know it. */
  hasValidToken?: boolean;
  publicBaseUrl?: string;
  /** A WebSocket starts as a GET, but the connection can send anything afterwards. */
  isUpgrade?: boolean;
}

const READ_ONLY = new Set(["GET", "HEAD", "OPTIONS"]);

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();

function parseHost(value: string | undefined): { name: string; port: string } | undefined {
  if (!value || value === "null") return undefined;
  try {
    const url = new URL(value.includes("://") ? value : `http://${value}`);
    return url.hostname ? { name: url.hostname.toLowerCase(), port: url.port } : undefined;
  } catch {
    return undefined;
  }
}

export function isFromOtherSite({ method, headers, hasValidToken, publicBaseUrl, isUpgrade }: SiteCheck): boolean {
  if (!isUpgrade && READ_ONLY.has(method.toUpperCase())) return false;
  if (hasValidToken) return false;

  const site = first(headers["sec-fetch-site"]);
  // "none" means the person did it themselves, for example from the address bar.
  if (site === "same-origin" || site === "none") return false;
  if (site === "cross-site") return true;

  const origin = headers.origin;
  if (origin === undefined) return false;
  const from = parseHost(origin);
  // "null" is what a sandboxed frame or a local file sends.
  if (!from) return true;
  return ![headers.host, first(headers["x-forwarded-host"]), publicBaseUrl].some(value => {
    const own = parseHost(value);
    // Another port on the same machine is another app. A reverse proxy often leaves the port out, or names the
    // usual one, which the browser leaves out.
    const port = own && !["80", "443"].includes(own.port) ? own.port : "";
    return own?.name === from.name && (!port || port === from.port);
  });
}
