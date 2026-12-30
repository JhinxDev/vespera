import type { ChannelConfig, ChannelLearning, PlatformDefinition, VideoIntelligenceReport } from "../../types";
import { plainDates } from "./report";

interface Props {
  report: VideoIntelligenceReport;
  channelId: string;
  learnings: ChannelLearning[];
  channels: ChannelConfig[];
  platforms: PlatformDefinition[];
  onOpenPlaybook: () => void;
}

const CONFIDENCE = { high: 0, medium: 1, low: 2 };

export function NextSteps({ report, channelId, learnings, channels, platforms, onOpenPlaybook }: Props) {
  const rules = learnings
    .filter(l => l.status === "active" && (channelId === "all" || l.channelId === channelId))
    .sort((a, b) => CONFIDENCE[a.confidence] - CONFIDENCE[b.confidence]);
  const gaps = report.crossPlatformGaps.filter(g => channelId === "all" || g.channelId === channelId);
  const platformName = (id: string) => platforms.find(p => p.id === id)?.name ?? id;

  return (
    <section aria-labelledby="next" className="vsp-card min-w-0 space-y-4 p-4 sm:p-5">
      <h2 id="next" className="text-base font-semibold text-[var(--text-primary)]">
        What to do next
      </h2>

      {rules.length === 0 ? (
        <p className="text-sm text-[var(--text-muted)]">No rules in use yet. Add what you learn in the playbook.</p>
      ) : (
        <ul className="space-y-2">
          {rules.slice(0, 4).map(rule => (
            <li key={rule.id} className="text-sm">
              <p className="break-words text-[var(--text-primary)]">{plainDates(rule.actionRule || rule.title)}</p>
              {channelId === "all" && (
                <p className="text-xs text-[var(--text-muted)]">{channels.find(c => c.id === rule.channelId)?.name ?? rule.channelId}</p>
              )}
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="vsp-button" onClick={onOpenPlaybook}>
        Open the playbook
      </button>

      {gaps.length > 0 && (
        <details className="vsp-details">
          <summary className="vsp-tap text-[13px] font-semibold text-[var(--text-secondary)]">
            {gaps.length === 1 ? "1 video is" : `${gaps.length} videos are`} missing on one of the channel's platforms
          </summary>
          <ul className="mt-1 space-y-2">
            {gaps.map(gap => (
              <li key={`${gap.channelId}:${gap.videoId}`} className="text-[13px]">
                <p className="break-words text-[var(--text-primary)]">{gap.title}</p>
                <p className="text-xs text-[var(--text-muted)]">Not on {gap.missingOn.map(platformName).join(", ")}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
