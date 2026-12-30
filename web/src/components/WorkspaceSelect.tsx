import type { ChannelConfig } from "../types";

/** Which channel the pages show. */
export function WorkspaceSelect({
  channels,
  value,
  onChange,
  id,
  className = "",
}: {
  /** Undefined while the page is still loading. */
  channels?: ChannelConfig[];
  value: string;
  onChange: (workspace: string) => void;
  id?: string;
  className?: string;
}) {
  return (
    <select
      id={id}
      aria-label="Active workspace scope"
      value={value}
      disabled={!channels}
      onChange={e => onChange(e.target.value)}
      className={`vsp-input vsp-tap h-9 rounded-xl px-2.5 text-[13px] font-medium ${className}`}
    >
      <option value="all">All Workspaces</option>
      {channels?.map(ch => (
        <option key={ch.id} value={ch.id}>
          {ch.name}
        </option>
      ))}
    </select>
  );
}
