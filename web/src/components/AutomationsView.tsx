import { useRef, type KeyboardEvent } from "react";
import type { BootstrapPayload } from "../types";
import { AiPanel } from "./automations/AiPanel";
import { AlertsPanel } from "./automations/AlertsPanel";
import { ChecksPanel } from "./automations/ChecksPanel";
import { FeedsPanel } from "./automations/FeedsPanel";
import { PlugsPanel } from "./automations/PlugsPanel";
import { SetsPanel } from "./automations/SetsPanel";
import { SignaturesPanel } from "./automations/SignaturesPanel";
import { useKept } from "./automations/useKept";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

type Tab = "alerts" | "times" | "signatures" | "notes" | "feeds";

export function AutomationsView({ data, onNotify, onRefresh }: Props) {
  const [tab, setTab] = useKept<Tab>("automations.tab", "alerts");
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: "alerts", label: "Alerts and checks" },
    { id: "times", label: "Posting times", count: data.postingSets.length },
    { id: "signatures", label: "Signatures", count: data.signatures.length },
    { id: "notes", label: "Comment notes", count: data.plugs.length },
    { id: "feeds", label: "Feeds", count: data.rssFeeds.length },
  ];
  const panel = { data, onNotify, onRefresh };

  function move(event: KeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + last) % tabs.length
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : null;
    if (next === null) return;
    event.preventDefault();
    setTab(() => tabs[next].id);
    buttons.current[next]?.focus();
  }

  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Automations" className="vsp-tablist border-b border-[var(--border-subtle)]">
        {tabs.map((item, index) => (
          <button
            key={item.id}
            ref={element => {
              buttons.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`automations-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls="automations-panel"
            tabIndex={tab === item.id ? 0 : -1}
            className="vsp-tab vsp-tap"
            onClick={event => {
              setTab(() => item.id);
              event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
            }}
            onKeyDown={event => move(event, index)}
          >
            {item.label}
            {item.count !== undefined && <span className="ml-1.5 text-xs tabular-nums text-[var(--text-muted)]">{item.count}</span>}
          </button>
        ))}
      </div>

      <div id="automations-panel" role="tabpanel" aria-labelledby={`automations-${tab}`}>
        {tab === "alerts" && (
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              <AlertsPanel webhooks={data.webhooks} onNotify={onNotify} onRefresh={onRefresh} />
              <AiPanel settings={data.aiSettings} onNotify={onNotify} onRefresh={onRefresh} />
            </div>
            <ChecksPanel settings={data.automationSettings} onNotify={onNotify} onRefresh={onRefresh} />
          </div>
        )}
        {tab === "times" && <SetsPanel {...panel} />}
        {tab === "signatures" && <SignaturesPanel {...panel} />}
        {tab === "notes" && <PlugsPanel {...panel} />}
        {tab === "feeds" && <FeedsPanel {...panel} />}
      </div>
    </div>
  );
}
