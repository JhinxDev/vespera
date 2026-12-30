import type { ToastTone } from "../ToastStack";

export interface RunAnswer {
  ran?: number;
  results?: Array<{ result: { status: string; message: string } }>;
  scheduler?: { running?: boolean; dueCount?: number; lastError?: string };
}

/** What "Run due posts" did, in words. An upload that failed must not look like a success. */
export function describeRun({ ran = 0, results = [], scheduler = {} }: RunAnswer): { tone: ToastTone; text: string } {
  const due = scheduler.dueCount ?? 0;
  if (ran === 0) {
    if (scheduler.running) return { tone: "info", text: "Vespera is publishing already. Look again in a few minutes." };
    if (scheduler.lastError) return { tone: "error", text: `Nothing went out: ${scheduler.lastError}` };
    if (due > 0) {
      const text = `${due === 1 ? "1 due post waits" : `${due} due posts wait`}, because a browser of ${due === 1 ? "its" : "their"} channel is open. Close it, or try again in a few minutes.`;
      return { tone: "warning", text };
    }
    return { tone: "info", text: "No post was due." };
  }
  const failed = results.filter(({ result }) => result.status !== "published" && result.status !== "scheduled");
  const rest = due > 0 ? ` ${due} more ${due === 1 ? "is" : "are"} due.` : "";
  if (failed.length === 0) {
    return { tone: "success", text: `Ran ${ran === 1 ? "1 due post" : `${ran} due posts`}.${rest}` };
  }
  const count = ran === 1 ? "The due post did not go out" : `${failed.length} of ${ran} due posts did not go out`;
  return { tone: "warning", text: `${count}: ${failed[0].result.message}${rest}` };
}
