import type { ChannelConnection, PublishJob } from "../../types";

/** "on" can post. "off" was connected before or has posts waiting. "new" was never connected. */
export type AccountGroup = "on" | "off" | "new";

export function accountGroup(account: ChannelConnection, waiting: number): AccountGroup {
  if (account.enabled) return "on";
  return waiting > 0 || account.sessionStatus !== "unconnected" ? "off" : "new";
}

/** Posts that are due to go out through this account. While it is off, none of them does. */
export function waitingPosts(jobs: PublishJob[], account: Pick<ChannelConnection, "channelId" | "platform">): number {
  return jobs.filter(
    job => job.channelId === account.channelId && job.platform === account.platform && (job.status === "queued" || job.status === "held"),
  ).length;
}

export const usesOfficialApi = (account: ChannelConnection): boolean =>
  account.authMethod === "oauth" || ["instagram_graph_api", "threads_api", "youtube_api"].includes(account.adapter);

export interface AccountState {
  tone: "ok" | "action" | "quiet";
  text: string;
  /** What the owner can do about it. */
  advice?: string;
}

export function accountState(account: ChannelConnection, platformName: string): AccountState {
  if (account.adapter === "webhook") return { tone: "ok", text: "Posts go to your own web address" };
  // The last check landed on the platform's "account suspended" page. Signing in alone does not undo that.
  if (account.sessionStatus !== "signed_in" && account.sessionNote?.includes("/accounts/suspended")) {
    return {
      tone: "action",
      text: `${platformName} shows this account as suspended`,
      advice: `Press Sign in and follow what ${platformName} asks. You may have to appeal there.`,
    };
  }
  switch (account.sessionStatus) {
    case "signed_in":
      return { tone: "ok", text: `Signed in as ${account.observedHandle || account.handle}` };
    case "logged_out":
      return {
        tone: "action",
        text: "Needs a sign-in",
        advice: `Press Sign in, then sign in to ${platformName} in the window that opens.`,
      };
    case "challenge":
      return {
        tone: "action",
        text: `${platformName} asks you to prove it is you`,
        advice: `Press Sign in and finish the check there.${usesOfficialApi(account) ? "" : " Vespera leaves this account alone until then."}`,
      };
    case "wrong_account":
      return {
        tone: "action",
        text: `Signed in to another account${account.observedHandle ? ` (${account.observedHandle})` : ""}`,
        advice: `Press Sign in and choose ${account.handle}.`,
      };
    case "unconnected":
      return { tone: "quiet", text: "Not connected", advice: "Press Sign in to connect it." };
    default:
      return { tone: "quiet", text: "Not checked yet", advice: "Press Check now to see whether it is signed in." };
  }
}

export const TONE_CLASS: Record<AccountState["tone"], string> = {
  ok: "text-[var(--text-success)]",
  action: "text-[var(--text-warning)]",
  quiet: "text-[var(--text-muted)]",
};

/** What the server did with posts that were due while the account was off. Nothing publishes them unasked. */
export const heldBackText = (count: number) =>
  count === 0
    ? ""
    : ` ${count === 1 ? "1 post was" : `${count} posts were`} due while it was off. ${count === 1 ? "It is" : "They are"} on hold until you release or cancel ${count === 1 ? "it" : "them"}.`;

export const waitingText = (count: number) => (count === 1 ? "1 post is waiting" : `${count} posts are waiting`);
