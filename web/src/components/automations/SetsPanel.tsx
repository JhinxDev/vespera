import { Clock } from "lucide-react";
import { api } from "../../api";
import { formatTime12h } from "../../format";
import type { BootstrapPayload, PostingSet } from "../../types";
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

const EMPTY = { name: "", time: "10:00" };
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function when(set: PostingSet): string {
  const times = new Set(set.slots.map(slot => slot.time));
  const days = new Set(set.slots.map(slot => slot.dayOfWeek));
  if (times.size === 1 && days.size === 7) return `Every day at ${formatTime12h([...times][0])}`;
  return set.slots.map(slot => `${DAYS[slot.dayOfWeek]} ${formatTime12h(slot.time)}`).join(", ");
}

export function SetsPanel({ data, onNotify, onRefresh }: Props) {
  const [form, setForm] = useKept("automations.set", EMPTY);
  const { saving, submit } = useAdd(onNotify, onRefresh);
  const platformName = (id: string) => data.platforms.find(p => p.id === id)?.name ?? id;

  return (
    <ListPage
      title="New posting time"
      about="A time of day that you post at. It is offered when you schedule a video."
      submitLabel="Add posting time"
      saving={saving}
      onSubmit={submit("Posting time added.", async () => {
        await api.post("/api/posting-sets", {
          name: form.name.trim(),
          timezone: "America/Toronto",
          slots: DAYS.map((_, dayOfWeek) => ({ dayOfWeek, time: form.time })),
          platforms: ["youtube", "tiktok", "instagram", "x"],
        });
        setForm(current => ({ ...current, name: "" }));
      })}
      fields={
        <>
          <Field label="Name">
            {control => (
              <input
                {...control}
                required
                className="vsp-input vsp-field"
                placeholder="Morning window"
                value={form.name}
                onChange={e => setForm(current => ({ ...current, name: e.target.value }))}
              />
            )}
          </Field>
          <Field label="Time" hint="Every day, Toronto time.">
            {control => (
              <input
                {...control}
                type="time"
                required
                className="vsp-input vsp-field"
                value={form.time}
                onChange={e => setForm(current => ({ ...current, time: e.target.value }))}
              />
            )}
          </Field>
        </>
      }
      icon={Clock}
      emptyTitle="No posting times yet"
      count={data.postingSets.length}
    >
      {data.postingSets.map(set => (
        <li key={set.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{set.name}</p>
            <p className="text-[13px] tabular-nums text-[var(--text-secondary)]">
              {when(set)}, {set.timezone.split("/").pop()?.replaceAll("_", " ")} time
            </p>
            <p className="text-xs text-[var(--text-muted)]">{set.platforms.map(platformName).join(", ")}</p>
          </div>
          <DeleteButton
            label={`Delete ${set.name}`}
            title="Delete this posting time?"
            description="Posts that are scheduled already keep their time."
            confirmLabel="Delete posting time"
            doneMessage="Posting time deleted."
            onNotify={onNotify}
            onDelete={async () => {
              await api.del(`/api/posting-sets/${set.id}`);
              await onRefresh();
            }}
          />
        </li>
      ))}
    </ListPage>
  );
}
