import { useRef, useState, type Dispatch } from "react";
import { api } from "../../api";
import type { ChannelComment, CommentReplyItem, CommentReplySuggestion } from "../../types";
import type { NotifyFn } from "../ToastStack";
import type { CommentAction } from "./CommentThread";
import { sendProblem, type Draft, type InboxAction } from "./inbox";

interface Options {
  dispatch: Dispatch<InboxAction>;
  onNotify: NotifyFn;
  /** Reads the comments and the counts again. */
  refresh: () => void;
}

const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));

const DONE: Record<CommentAction, string> = {
  done: "Marked as done.",
  undone: "Waiting for a reply again.",
  remove: "Removed from the inbox.",
  putBack: "Put back in the inbox.",
  read: "Marked as read.",
  unread: "Marked as unread.",
};

function send(comment: ChannelComment, action: CommentAction) {
  const url = `/api/comments/${encodeURIComponent(comment.id)}`;
  if (action === "done" || action === "undone") return api.post(`${url}/handle`, { isHandled: action === "done" });
  if (action === "read" || action === "unread") return api.post(`${url}/read`, { isRead: action === "read" });
  return api.post(`${url}/${action === "remove" ? "dismiss" : "restore"}`);
}

/** What the server's answer does not say about the comment. */
const CHANGE: Record<CommentAction, Partial<ChannelComment>> = {
  done: { isHandled: true, isRead: true },
  undone: { isHandled: false },
  remove: { isDismissed: true, isRead: true },
  putBack: { isDismissed: false },
  read: { isRead: true },
  unread: { isRead: false },
};

export function useCommentActions({ dispatch, onNotify, refresh }: Options) {
  const [busy, setBusy] = useState<{ id: string; action: string } | null>(null);
  const sending = useRef(new Set<string>());
  const change = (id: string, draft: Partial<Draft>) => dispatch({ type: "draft", id, draft });

  async function run(comment: ChannelComment, action: CommentAction) {
    setBusy({ id: comment.id, action });
    try {
      await send(comment, action);
      dispatch({ type: "change", id: comment.id, patch: CHANGE[action] });
      onNotify("success", DONE[action]);
      refresh();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setBusy(null);
    }
  }

  async function react(comment: ChannelComment, action: "like" | "heart", reply?: CommentReplyItem) {
    setBusy({ id: comment.id, action: `react:${action}` });
    try {
      const answer = await api.post<{ comment: ChannelComment }>(`/api/comments/${encodeURIComponent(comment.id)}/react`, {
        action,
        replyId: reply?.id,
      });
      dispatch({ type: "seen", comments: [answer.comment] });
      refresh();
    } catch (error) {
      onNotify("error", failure(error));
    } finally {
      setBusy(null);
    }
  }

  /** The text goes to `comment`, the one it was typed for, whatever is open by the time the server answers. */
  async function reply(comment: ChannelComment, draftText: string, platformName: string) {
    const text = draftText.trim();
    if (!text || sending.current.has(comment.id)) return;
    sending.current.add(comment.id);
    change(comment.id, { sending: true, problem: null });
    try {
      const answer = await api.post<{ comment: ChannelComment }>(`/api/comments/${encodeURIComponent(comment.id)}/reply`, {
        text,
      });
      dispatch({ type: "seen", comments: [answer.comment] });
      dispatch({ type: "sent", id: comment.id, text });
      onNotify("success", `Your reply to ${comment.authorName} is on ${platformName}.`);
      refresh();
    } catch (error) {
      const problem = sendProblem(error);
      change(comment.id, { sending: false, problem });
      onNotify(
        "error",
        problem.kind === "refused"
          ? `Your reply to ${comment.authorName} was not sent.`
          : `Vespera could not confirm your reply to ${comment.authorName}.`,
      );
      refresh();
    } finally {
      sending.current.delete(comment.id);
    }
  }

  async function suggest(comment: ChannelComment, hint: string) {
    change(comment.id, { suggesting: true, suggestError: null });
    try {
      const answer = await api.post<{ suggestions: CommentReplySuggestion[] }>(
        `/api/comments/${encodeURIComponent(comment.id)}/suggest-replies`,
        { hint: hint.trim() || undefined },
      );
      change(comment.id, { suggesting: false, suggestions: answer.suggestions });
    } catch (error) {
      change(comment.id, { suggesting: false, suggestError: failure(error) });
    }
  }

  return { busy, run, react, reply, suggest };
}
