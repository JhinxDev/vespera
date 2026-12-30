import type { ChannelComment, CommentInboxSummary, CommentReplySuggestion } from "../../types";

export type StatusFilter = "needs_reply" | "unread" | "replied" | "handled" | "all" | "dismissed";

export interface InboxScope {
  state: StatusFilter;
  channelId: string;
  platform: string;
}

/** The same rules as the server's `state`, `channelId` and `platform` parameters. */
export function matchesScope(comment: ChannelComment, scope: InboxScope): boolean {
  if (scope.channelId !== "all" && comment.channelId !== scope.channelId) return false;
  if (scope.platform !== "all" && comment.platform !== scope.platform) return false;
  if (scope.state === "dismissed") return comment.isDismissed;
  if (comment.isDismissed) return false;
  if (scope.state === "needs_reply") return !comment.repliedByOwner && !comment.isHandled;
  if (scope.state === "unread") return !comment.isRead;
  if (scope.state === "replied") return comment.repliedByOwner;
  if (scope.state === "handled") return comment.isHandled;
  return true;
}

export function commentsUrl(scope: InboxScope, limit: number, offset: number): string {
  const query = new URLSearchParams({ state: scope.state, limit: String(limit), offset: String(offset) });
  if (scope.channelId !== "all") query.set("channelId", scope.channelId);
  if (scope.platform !== "all") query.set("platform", scope.platform);
  return `/api/comments?${query}`;
}

/** The server's counts for one channel, or for all of them. */
export function countsFor(summary: CommentInboxSummary | undefined, channelId: string): Record<StatusFilter, number> {
  const byChannel = summary?.byChannel ?? {};
  const rows = channelId === "all" ? Object.values(byChannel) : [byChannel[channelId]];
  const sum = (key: "needsReplyCount" | "unreadCount" | "repliedCount" | "handledCount" | "totalCount" | "dismissedCount") =>
    rows.reduce((total, row) => total + (row?.[key] ?? 0), 0);
  return {
    needs_reply: sum("needsReplyCount"),
    unread: sum("unreadCount"),
    replied: sum("repliedCount"),
    handled: sum("handledCount"),
    all: sum("totalCount"),
    dismissed: sum("dismissedCount"),
  };
}

export interface SendProblem {
  /** "refused": nothing was sent. "unconfirmed": it may be out already. */
  kind: "refused" | "unconfirmed";
  message: string;
}

/** Only these say for certain that nothing went out. Anything else may have. */
const NOTHING_WAS_SENT =
  /nothing was sent|could not find this comment|is not enabled|is required|currently supported|unknown (comment|channel)|live browser is currently open|remained disabled|preview only/i;

export function sendProblem(error: unknown): SendProblem {
  const message = error instanceof Error ? error.message : String(error);
  return { kind: NOTHING_WAS_SENT.test(message) ? "refused" : "unconfirmed", message };
}

export interface Draft {
  text: string;
  /** What the owner asks the AI to say. */
  hint: string;
  sending: boolean;
  problem: SendProblem | null;
  suggesting: boolean;
  suggestions: CommentReplySuggestion[];
  suggestError: string | null;
}

const EMPTY_DRAFT: Draft = {
  text: "",
  hint: "",
  sending: false,
  problem: null,
  suggesting: false,
  suggestions: [],
  suggestError: null,
};

export interface InboxState {
  /** The open thread. It stays this comment until the owner picks another one. */
  openId: string | null;
  /** The newest copy of every comment seen, so the open thread stays when no list holds it any more. */
  known: Readonly<Record<string, ChannelComment>>;
  drafts: Readonly<Record<string, Draft>>;
  /** The notification that was followed last, so it opens its comment only once. */
  focusApplied: string | null;
}

export const EMPTY_INBOX: InboxState = { openId: null, known: {}, drafts: {}, focusApplied: null };

export type InboxAction =
  | { type: "seen"; comments: ChannelComment[] }
  | { type: "change"; id: string; patch: Partial<ChannelComment> }
  | { type: "open"; id: string }
  /** For a wide screen with nothing open yet. */
  | { type: "openFirst"; id: string }
  | { type: "close" }
  | { type: "focus"; id: string | null }
  | { type: "draft"; id: string; draft: Partial<Draft> }
  /** A reply went out. What was typed since then stays. */
  | { type: "sent"; id: string; text: string };

export const draftOf = (state: InboxState, id: string): Draft => state.drafts[id] ?? EMPTY_DRAFT;

export const openComment = (state: InboxState): ChannelComment | null =>
  state.openId ? (state.known[state.openId] ?? null) : null;

export function inboxReducer(state: InboxState, action: InboxAction): InboxState {
  switch (action.type) {
    case "seen": {
      if (action.comments.every(c => state.known[c.id] === c)) return state;
      const known = { ...state.known };
      for (const comment of action.comments) known[comment.id] = comment;
      return { ...state, known };
    }
    case "change": {
      const current = state.known[action.id];
      if (!current) return state;
      return { ...state, known: { ...state.known, [action.id]: { ...current, ...action.patch } } };
    }
    case "open":
      return { ...state, openId: action.id };
    case "openFirst":
      return state.openId ? state : { ...state, openId: action.id };
    case "close":
      return state.openId ? { ...state, openId: null } : state;
    case "focus":
      if (action.id === state.focusApplied) return state;
      return { ...state, focusApplied: action.id, openId: action.id ?? state.openId };
    case "draft":
      return {
        ...state,
        drafts: { ...state.drafts, [action.id]: { ...draftOf(state, action.id), ...action.draft } },
      };
    case "sent": {
      const draft = draftOf(state, action.id);
      const rest = draft.text.trim() === action.text.trim() ? "" : draft.text;
      return {
        ...state,
        drafts: { ...state.drafts, [action.id]: { ...EMPTY_DRAFT, text: rest } },
      };
    }
  }
}

/** Adds the next page. A comment that moved between the pages is not listed twice. */
export function appendIds(ids: readonly string[], next: readonly ChannelComment[]): string[] {
  const have = new Set(ids);
  return [...ids, ...next.filter(c => !have.has(c.id)).map(c => c.id)];
}
