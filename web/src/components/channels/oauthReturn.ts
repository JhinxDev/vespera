/** How an official sign-in ended. The server sends the person back with this in the address. */
export interface OauthReturn {
  ok: boolean;
  /** The platform's words. Shown as plain text only. */
  reason: string;
  channelId: string;
}

const REASONS: Record<string, string> = {
  access_denied: "Access was not granted.",
  missing_code: "The platform sent no sign-in code back.",
};

export function readOauthReturn(search: string): OauthReturn | null {
  const params = new URLSearchParams(search);
  const result = params.get("oauth");
  if (result !== "ok" && result !== "error") return null;
  const reason = (params.get("reason") ?? "").trim().slice(0, 300);
  return { ok: result === "ok", reason: REASONS[reason] ?? reason, channelId: params.get("workspace") ?? "" };
}

/** The same address without the answer, so that a reload does not show it again. */
export function withoutOauthReturn(pathname: string, search: string): string {
  const params = new URLSearchParams(search);
  params.delete("oauth");
  params.delete("reason");
  const rest = params.toString();
  return rest ? `${pathname}?${rest}` : pathname;
}
