/** The things on the overview that only a person can settle, the most urgent first. */
import { diagnoseJobError, mayBePublic } from "../../api";
import { isPausedJob, type ActiveAccounts, type VideoGroup } from "../../jobGroups";
import type { AccountCheck, BootstrapPayload, ChannelConfig, ChannelConnection, PublishJob } from "../../types";
import { shortDate } from "../calendar/days";
import { channelRunway, runsOutSoon } from "./planning";

export type AttentionAction =
  | { type: "fix-login"; job: PublishJob }
  | { type: "retry"; jobIds: string[] }
  | { type: "open"; job: PublishJob }
  | { type: "connect"; channelId: string; platform: string }
  | { type: "queue"; filter: "attention" | "missing" | "paused" }
  | { type: "new-post"; channelId: string }
  | { type: "channels" }
  | { type: "automations" };

export interface AttentionItem {
  id: string;
  tone: "danger" | "warning" | "quiet";
  text: string;
  detail?: string;
  action?: { label: string } & AttentionAction;
}

/** More lines of one kind than this are summed up in one. */
const SHOWN = 3;

const AUTOMATIC_WORK = [
  ["sessionWatchdogLastError", "account check"],
  ["analyticsAutoSyncLastError", "analytics sync"],
  ["rssAutoSyncLastError", "feed import"],
  ["commentsAutoSyncLastError", "comment sync"],
] as const;

const plural = (count: number, one: string, many: string) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

const joinNames = (names: string[]) =>
  names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const firstLine = (text: string) => {
  const line = text.split(/\r?\n/)[0];
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
};

interface Input {
  data: BootstrapPayload;
  /** The videos of the channel that is shown, grouped with `active`. */
  groups: VideoGroup[];
  /** A channel id, or "all". */
  channelId: string;
  active: ActiveAccounts;
  today: string;
}

export function attentionItems({ data, groups, channelId, active, today }: Input): AttentionItem[] {
  const channels = data.channels.filter(channel => channelId === "all" || channel.id === channelId);
  const channelName = (id: string) => data.channels.find(channel => channel.id === id)?.name ?? id;
  const platformName = (id: string) => data.platforms.find(platform => platform.id === id)?.name ?? id;
  const inView = (id: string) => channelId === "all" || id === channelId;

  return [
    ...stoppedPosts(groups, channelName, platformName),
    ...accountsToSignIn(channels, groups, platformName),
    ...missingPosts(data.analytics.accountChecks ?? [], inView, channelName, platformName),
    ...shortPlans(data, channels, active, today),
    ...failedWork(data),
    ...pausedPosts(data.jobs.filter(job => inView(job.channelId)), active, channelName, platformName),
    ...missingAlert(data),
  ];
}

function stoppedPosts(
  groups: VideoGroup[],
  channelName: (id: string) => string,
  platformName: (id: string) => string,
): AttentionItem[] {
  const stopped = groups
    .filter(group => group.hasAttention)
    // A sign-in blocks more than one failed upload, so it comes first.
    .sort((a, b) => Number(a.primaryJob.status === "failed") - Number(b.primaryJob.status === "failed"));
  const items = stopped.slice(0, SHOWN).map((group): AttentionItem => {
    const [job] = [...group.issueJobs].sort((a, b) => Number(a.status === "failed") - Number(b.status === "failed"));
    const where = joinNames([...new Set(group.issueJobs.map(issue => platformName(issue.platform)))]);
    const verb =
      job.status === "needs_login"
        ? "needs a sign-in on"
        : job.status === "needs_human_action"
          ? "waits for you on"
          : "did not go out on";
    const retry = group.issueJobs.filter(issue => !mayBePublic(issue)).map(issue => issue.id);
    return {
      id: `stopped:${group.key}`,
      tone: "danger",
      text: `“${group.title}” ${verb} ${where}.`,
      detail: [channelName(group.channelId), diagnoseJobError(job)?.headline].filter(Boolean).join(" · "),
      action:
        mayBePublic(job) || retry.length === 0
          ? { type: "open", job, label: "Check post" }
          : job.status === "failed"
            ? { type: "retry", jobIds: retry, label: "Retry" }
            : { type: "fix-login", job, label: "Fix sign-in" },
    };
  });
  const more = stopped.length - items.length;
  if (more > 0) {
    items.push({
      id: "stopped:more",
      tone: "danger",
      text: `${plural(more, "more video has", "more videos have")} posts that did not go out.`,
      action: { type: "queue", filter: "attention", label: "Show all" },
    });
  }
  return items;
}

const SIGN_IN_TEXT: Partial<Record<ChannelConnection["sessionStatus"], string>> = {
  wrong_account: "is signed in to another account",
  unconnected: "is not connected yet",
  unknown: "is not connected yet",
};

function accountsToSignIn(
  channels: ChannelConfig[],
  groups: VideoGroup[],
  platformName: (id: string) => string,
): AttentionItem[] {
  // A post that already asks for this sign-in has its own line.
  const asked = new Set(
    groups.flatMap(group => group.issueJobs.filter(job => job.status === "needs_login").map(job => `${job.channelId}:${job.platform}`)),
  );
  const broken = channels.flatMap(channel =>
    channel.connections
      // A webhook has no sign-in.
      .filter(c => c.enabled && c.adapter !== "webhook" && c.sessionStatus !== "signed_in" && !asked.has(`${channel.id}:${c.platform}`))
      .map(connection => ({ channel, connection })),
  );
  if (broken.length > SHOWN) {
    return [
      {
        id: "accounts",
        tone: "danger",
        text: `${broken.length} accounts need a sign-in.`,
        action: { type: "channels", label: "Open channels" },
      },
    ];
  }
  return broken.map(({ channel, connection }) => ({
    id: `account:${connection.id}`,
    tone: "danger",
    text: `${channel.name}: ${platformName(connection.platform)} ${SIGN_IN_TEXT[connection.sessionStatus] ?? "needs a sign-in"}.`,
    action: { type: "connect", channelId: channel.id, platform: connection.platform, label: "Sign in" },
  }));
}

function missingPosts(
  checks: AccountCheck[],
  inView: (channelId: string) => boolean,
  channelName: (id: string) => string,
  platformName: (id: string) => string,
): AttentionItem[] {
  return checks
    // A check also stays on file after everything that it listed is settled.
    .filter(check => inView(check.channelId) && (check.missing.length > 0 || Boolean(check.note)))
    .map((check): AttentionItem => {
      const count = check.missing.length;
      const channel = channelName(check.channelId);
      const platform = platformName(check.platform);
      return count > 0
        ? {
            id: `missing:${check.channelId}:${check.platform}`,
            tone: "warning",
            text: `${plural(count, `${channel} post`, `${channel} posts`)} never appeared on ${platform}.`,
            detail: check.note,
            action: { type: "queue", filter: "missing", label: "Show them" },
          }
        : {
            id: `note:${check.channelId}:${check.platform}`,
            tone: "warning",
            text: `${channel} on ${platform}: ${check.note}`,
            action: { type: "channels", label: "Open channels" },
          };
    });
}

function shortPlans(data: BootstrapPayload, channels: ChannelConfig[], active: ActiveAccounts, today: string): AttentionItem[] {
  return channels.flatMap((channel): AttentionItem[] => {
    const runway = channelRunway(data.jobs, channel, active, today);
    if (!runsOutSoon(channel, runway)) return [];
    return [
      {
        id: `runway:${channel.id}`,
        tone: "warning",
        text: runway.lastDate
          ? `${channel.name} has nothing planned after ${shortDate(runway.lastDate)}.`
          : `${channel.name} has nothing planned.`,
        action: { type: "new-post", channelId: channel.id, label: "New post" },
      },
    ];
  });
}

function failedWork(data: BootstrapPayload): AttentionItem[] {
  return AUTOMATIC_WORK.flatMap(([key, name]): AttentionItem[] => {
    const error = data.automationSettings?.[key];
    if (!error) return [];
    return [
      {
        id: `work:${key}`,
        tone: "warning",
        text: `The last ${name} did not work.`,
        detail: firstLine(error),
        action: { type: "automations", label: "Open Automations" },
      },
    ];
  });
}

function pausedPosts(
  jobs: PublishJob[],
  active: ActiveAccounts,
  channelName: (id: string) => string,
  platformName: (id: string) => string,
): AttentionItem[] {
  const paused = jobs.filter(job => isPausedJob(job, active));
  if (paused.length === 0) return [];
  const accounts = new Set(paused.map(job => `${platformName(job.platform)} for ${channelName(job.channelId)}`));
  return [
    {
      id: "paused",
      tone: "quiet",
      text: `${plural(paused.length, "post waits", "posts wait")} on accounts that are switched off.`,
      detail: joinNames([...accounts]),
      action: { type: "queue", filter: "paused", label: "Show them" },
    },
  ];
}

function missingAlert(data: BootstrapPayload): AttentionItem[] {
  if (data.webhooks.some(webhook => webhook.enabled)) return [];
  return [
    {
      id: "alerts",
      tone: "quiet",
      text: "No alert is set up, so nothing tells you when a post fails.",
      action: { type: "automations", label: "Set up alerts" },
    },
  ];
}
