import { useMemo } from "react";
import type { FieldControlProps } from "./Field";

interface Props {
  control: FieldControlProps;
  value: string;
  onChange: (zone: string) => void;
}

export const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A list, because a mistyped time zone would give every post of the channel the wrong time. */
export function ZoneSelect({ control, value, onChange }: Props) {
  const zones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  // Some valid names, such as UTC, are not on the browser's list.
  const all = zones.includes(value) ? zones : [value, ...zones];
  return (
    <select {...control} className="vsp-input vsp-field" value={value} onChange={e => onChange(e.target.value)}>
      {all.map(zone => (
        <option key={zone} value={zone}>
          {zone.replace(/_/g, " ")}
        </option>
      ))}
    </select>
  );
}
