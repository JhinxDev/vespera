import { Send, Sparkles } from "lucide-react";
import type { Ref } from "react";
import type { ChannelComment } from "../../types";
import { Field } from "../Field";
import type { Draft } from "./inbox";
import { canCommentReply } from "./platforms";

interface Props {
  comment: ChannelComment;
  draft: Draft;
  channelName: string;
  platformName: string;
  hasAiKey: boolean;
  textRef: Ref<HTMLTextAreaElement>;
  onChange: (draft: Partial<Draft>) => void;
  onSend: () => void;
  onSuggest: () => void;
  onOpenAiSettings?: () => void;
}

/** Sends on the button or Ctrl+Enter only, so nothing goes to a viewer by accident. */
export function ReplyComposer(props: Props) {
  const { comment, draft, channelName, platformName } = props;

  if (comment.isDismissed) return <p className="text-[13px] text-[var(--text-muted)]">Put this comment back to answer it.</p>;
  if (!canCommentReply(comment.platform)) {
    return (
      <p className="text-[13px] text-[var(--text-secondary)]">
        Vespera cannot reply on {platformName}. Open the comment there to answer it.
      </p>
    );
  }

  const canSend = draft.text.trim() !== "" && !draft.sending;

  return (
    <div className="max-w-3xl space-y-3">
      <Field label={`Reply to ${comment.authorName} as ${channelName}`} hint="Ctrl+Enter also sends.">
        {control => (
          <textarea
            {...control}
            ref={props.textRef}
            rows={4}
            className="vsp-input vsp-field resize-y !text-sm"
            value={draft.text}
            onChange={event => props.onChange({ text: event.target.value })}
            onKeyDown={event => {
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.repeat) return;
              event.preventDefault();
              if (canSend) props.onSend();
            }}
          />
        )}
      </Field>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="vsp-button-primary" disabled={!canSend} onClick={props.onSend}>
          <Send className="h-4 w-4" aria-hidden="true" />
          {draft.sending ? "Sending" : "Send reply"}
        </button>
        {draft.text && !draft.sending && (
          <button type="button" className="vsp-button" onClick={() => props.onChange({ text: "", problem: null })}>
            Clear
          </button>
        )}
      </div>

      {draft.sending && (
        <p role="status" className="text-[13px] text-[var(--text-secondary)]">
          Sending on {platformName}. This can take a minute.
        </p>
      )}
      {draft.problem && (
        <div
          role="alert"
          className={`rounded-lg border p-3 text-[13px] ${
            draft.problem.kind === "refused" ? "border-[var(--status-rose)]" : "border-[var(--status-amber)]"
          }`}
        >
          <p className={`font-semibold ${draft.problem.kind === "refused" ? "text-[var(--text-danger)]" : "text-[var(--text-warning)]"}`}>
            {draft.problem.kind === "refused" ? "Your reply was not sent." : "Vespera could not confirm your reply."}
          </p>
          <p className="mt-1 break-words text-[var(--text-secondary)]">{draft.problem.message}</p>
          {draft.problem.kind === "unconfirmed" && (
            <p className="mt-1 text-[var(--text-secondary)]">
              It may be on {platformName} already. Check the comment there before you send it again.
            </p>
          )}
        </div>
      )}

      <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="What should the draft say? (optional)" className="min-w-48 flex-1">
            {control => (
              <input
                {...control}
                type="text"
                className="vsp-input vsp-field"
                value={draft.hint}
                onChange={event => props.onChange({ hint: event.target.value })}
                onKeyDown={event => {
                  if (event.key === "Enter" && !draft.suggesting) props.onSuggest();
                }}
              />
            )}
          </Field>
          <button type="button" className="vsp-button" disabled={draft.suggesting} onClick={props.onSuggest}>
            <Sparkles className="h-4 w-4" aria-hidden="true" />
            {draft.suggesting ? "Writing" : draft.suggestions.length > 0 ? "New drafts" : "Suggest replies"}
          </button>
        </div>

        {!props.hasAiKey && (
          <p className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-muted)]">
            Suggestions need an AI key.
            {props.onOpenAiSettings && (
              <button type="button" className="vsp-tap font-semibold text-[var(--accent-text)] hover:underline" onClick={props.onOpenAiSettings}>
                Add one in Automations
              </button>
            )}
          </p>
        )}
        {draft.suggestError && (
          <p role="alert" className="text-[13px] break-words text-[var(--text-danger)]">
            {draft.suggestError}
          </p>
        )}
        {draft.suggestions.length > 0 && (
          <ul aria-label="Suggested replies" className="space-y-2">
            {draft.suggestions.map((suggestion, index) => (
              <li key={`${index} ${suggestion.label}`}>
                <button
                  type="button"
                  className="vsp-transition vsp-subcard block w-full px-3 py-2 text-left hover:!border-[var(--accent-primary)]"
                  onClick={() => props.onChange({ text: suggestion.text })}
                >
                  <span className="block text-xs font-semibold text-[var(--accent-text)]">{suggestion.label}</span>
                  <span className="mt-0.5 block text-[13px] break-words text-[var(--text-secondary)]">{suggestion.text}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
