import { PenLine } from "lucide-react";
import { api } from "../../api";
import type { BootstrapPayload } from "../../types";
import { DeleteButton } from "../DeleteButton";
import { Field } from "../Field";
import type { NotifyFn } from "../ToastStack";
import { ListPage } from "./ListPage";
import { useAdd } from "./useAdd";
import { useKept } from "./useKept";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const EMPTY = { name: "", body: "" };

export function SignaturesPanel({ data, onNotify, onRefresh }: Props) {
  const [form, setForm] = useKept("automations.signature", EMPTY);
  const { saving, submit } = useAdd(onNotify, onRefresh);

  return (
    <ListPage
      title="New signature"
      about="Text that goes under your captions, such as where to find you."
      submitLabel="Add signature"
      saving={saving}
      onSubmit={submit("Signature added.", async () => {
        await api.post("/api/signatures", { name: form.name.trim(), body: form.body.trim(), autoAppend: true });
        setForm(() => EMPTY);
      })}
      fields={
        <>
          <Field label="Name">
            {control => (
              <input
                {...control}
                required
                className="vsp-input vsp-field"
                placeholder="YouTube footer"
                value={form.name}
                onChange={e => setForm(current => ({ ...current, name: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Text" hint="It is added to every new post.">
            {control => (
              <textarea
                {...control}
                required
                rows={4}
                className="vsp-input vsp-field"
                value={form.body}
                onChange={e => setForm(current => ({ ...current, body: e.target.value }))}
              />
            )}
          </Field>
        </>
      }
      icon={PenLine}
      emptyTitle="No signatures yet"
      count={data.signatures.length}
    >
      {data.signatures.map(signature => {
        const channel = data.channels.find(c => c.id === signature.channelId)?.name ?? "All channels";
        const platform = data.platforms.find(p => p.id === signature.platform)?.name;
        return (
          <li key={signature.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{signature.name}</p>
              <p className="text-xs text-[var(--text-muted)]">
                {channel}
                {platform ? `, ${platform}` : ""}. {signature.autoAppend ? "Added to every post." : "Added only when you pick it."}
              </p>
              <p className="mt-1 text-[13px] break-words whitespace-pre-wrap text-[var(--text-secondary)]">{signature.body}</p>
            </div>
            <DeleteButton
              label={`Delete ${signature.name}`}
              title="Delete this signature?"
              description="New posts no longer get this text."
              confirmLabel="Delete signature"
              doneMessage="Signature deleted."
              onNotify={onNotify}
              onDelete={async () => {
                await api.del(`/api/signatures/${signature.id}`);
                await onRefresh();
              }}
            />
          </li>
        );
      })}
    </ListPage>
  );
}
