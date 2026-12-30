import type { KeyboardEvent } from "react";
import type { ChannelConfig } from "../../types";

interface TabsProps<T extends string> {
  label: string;
  active: T;
  options: ReadonlyArray<readonly [T, string]>;
  onSelect: (id: T) => void;
}

/** Arrow keys, Home and End move between the tabs. */
function Tabs<T extends string>({ label, active, options, onSelect }: TabsProps<T>) {
  function move(event: KeyboardEvent<HTMLDivElement>) {
    const at = options.findIndex(([id]) => id === active);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: options.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const index = (next + options.length) % options.length;
    onSelect(options[index][0]);
    const tab = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index];
    tab?.focus();
    tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  return (
    <div role="tablist" aria-label={label} className="vsp-tablist max-w-full min-w-0" onKeyDown={move}>
      {options.map(([id, text]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={active === id}
          tabIndex={active === id ? 0 : -1}
          onClick={event => {
            onSelect(id);
            event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
          }}
          className="vsp-tab vsp-tap"
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export function ChannelTabs({ channels, active, onSelect }: { channels: ChannelConfig[]; active: string; onSelect: (id: string) => void }) {
  return (
    <div className="border-b border-[var(--border-subtle)]">
      <Tabs
        label="Channel"
        active={active}
        onSelect={onSelect}
        options={[["all", "All channels"], ...channels.map(c => [c.id, c.name] as const)]}
      />
    </div>
  );
}

export function SectionTabs<T extends string>(props: Omit<TabsProps<T>, "label">) {
  return <Tabs label="Analytics sections" {...props} />;
}
