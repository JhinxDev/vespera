import { Copy, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "../api";
import { formatDate, formatRelativeTime } from "../format";
import type { BootstrapPayload } from "../types";
import { copyText } from "./automations/copyText";
import { DeleteButton } from "./DeleteButton";
import { Field } from "./Field";
import type { NotifyFn } from "./ToastStack";

interface Props {
  data: BootstrapPayload;
  onNotify: NotifyFn;
  onRefresh: () => Promise<void>;
}

const MCP_SETTINGS = JSON.stringify(
  { mcpServers: { vespera: { command: "npm", args: ["--prefix", "/path/to/vespera", "run", "mcp", "--silent"] } } },
  null,
  2,
);

const ENDPOINTS: ReadonlyArray<readonly [string, string, string]> = [
  ["POST", "/mcp", "MCP over HTTP (JSON-RPC 2.0)"],
  ["GET", "/api/bootstrap", "Everything the app shows"],
  ["GET", "/api/analytics/intelligence", "Numbers and the brief"],
  ["POST", "/api/analytics/sync", "Sync the numbers now"],
  ["POST", "/api/jobs", "Plan a post on one or more platforms"],
  ["POST", "/api/jobs/:id/run", "Publish now. Send expectedStatus, and publishAgain if it is out already"],
  ["POST", "/api/jobs/bulk", "Retry, cancel, delete or move posts by jobIds"],
  ["GET", "/api/held-posts", "Posts on hold after Vespera was off"],
  ["POST", "/api/held-posts/release", "Let held posts go, by jobIds or all: true"],
  ["POST", "/api/held-posts/cancel", "Drop held posts, by jobIds or all: true"],
  ["POST", "/api/jobs/:id/delete-remote", "Delete the YouTube video for good"],
  ["POST", "/api/jobs/:id/replace-video", "Upload a new YouTube video, then remove the old one"],
  ["POST", "/api/channels/:id/youtube/delete-video", "Delete a YouTube video by ID or address"],
  ["POST", "/api/channels/:id/connect", "Start a sign-in for an account"],
  ["GET", "/api/oauth/instagram/start", "Instagram sign-in, answered at /callback"],
  ["GET", "/api/oauth/threads/start", "Threads sign-in, answered at /callback"],
  ["GET", "/api/public-media/:token", "Signed video address that Meta can fetch"],
  ["POST", "/api/live-browser/stage-file", "Put a file in the browser for an upload"],
  ["GET", "/api/live-browser/staged-files", "List those files"],
  ["DELETE", "/api/live-browser/staged-files/:name", "Remove one of them"],
  ["POST", "/api/platforms", "Add your own platform"],
];

const METHOD_CLASS: Record<string, string> = {
  GET: "text-[var(--text-success)]",
  POST: "text-[var(--text-info)]",
  DELETE: "text-[var(--text-danger)]",
};

const block = "overflow-x-auto rounded-lg bg-[var(--bg-elevated)] p-3 text-xs text-[var(--text-secondary)]";

export function ApiMcpView({ data, onNotify, onRefresh }: Props) {
  const [name, setName] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const [making, setMaking] = useState(false);

  async function makeKey(e: FormEvent) {
    e.preventDefault();
    setMaking(true);
    try {
      const answer = await api.post<{ rawKey: string }>("/api/api-keys", { name: name.trim() || "Automation Key" });
      setNewKey(answer.rawKey);
      setName("");
      await onRefresh();
      onNotify("success", "Key made. Copy it now.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : String(err));
    } finally {
      setMaking(false);
    }
  }

  return (
    <div className="grid items-start gap-4 xl:grid-cols-12">
      <div className="min-w-0 space-y-4 xl:col-span-5">
        <section aria-labelledby="keys" className="vsp-card space-y-3 p-4 sm:p-5">
          <div>
            <h2 id="keys" className="text-base font-semibold text-[var(--text-primary)]">
              Keys for scripts and agents
            </h2>
            <p className="text-[13px] text-[var(--text-secondary)]">A script sends its key with each request, in this header.</p>
          </div>
          <pre className={block}>
            <code>Authorization: Bearer &lt;key&gt;</code>
          </pre>

          <form onSubmit={makeKey} className="flex flex-wrap items-end gap-2">
            <Field label="Name of the new key" className="min-w-48 flex-1">
              {control => (
                <input
                  {...control}
                  className="vsp-input vsp-field"
                  placeholder="Such as render agent"
                  value={name}
                  onChange={e => setName(e.target.value)}
                />
              )}
            </Field>
            <button type="submit" className="vsp-button-primary" disabled={making}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              Make a key
            </button>
          </form>

          {newKey && (
            <div role="status" className="space-y-2">
              <p className="text-sm font-semibold text-[var(--text-success)]">Copy your key now. It is shown only once.</p>
              <pre className={`${block} break-all whitespace-pre-wrap`}>
                <code>{newKey}</code>
              </pre>
              <button type="button" className="vsp-button" onClick={() => void copyText(newKey, onNotify, "Key copied.")}>
                <Copy className="h-4 w-4" aria-hidden="true" />
                Copy key
              </button>
            </div>
          )}

          {data.apiKeys.length === 0 ? (
            <p className="text-[13px] text-[var(--text-muted)]">No keys yet.</p>
          ) : (
            <ul className="divide-y divide-[var(--border-subtle)] border-t border-[var(--border-subtle)]">
              {data.apiKeys.map(key => (
                <li key={key.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold break-words text-[var(--text-primary)]">{key.name}</p>
                    <p className="text-xs tabular-nums text-[var(--text-muted)]">
                      Starts with {key.keyPrefix}. Made {formatDate(key.createdAt)}.{" "}
                      {key.lastUsedAt ? `Used ${formatRelativeTime(key.lastUsedAt).toLowerCase()}.` : "Never used."}
                    </p>
                  </div>
                  <DeleteButton
                    label={`Delete key ${key.name}`}
                    title={`Delete ${key.name}?`}
                    description="Scripts that use this key stop working at once."
                    confirmLabel="Delete key"
                    doneMessage="Key deleted."
                    onNotify={onNotify}
                    onDelete={async () => {
                      await api.del(`/api/api-keys/${encodeURIComponent(key.id)}`);
                      await onRefresh();
                    }}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-labelledby="mcp" className="vsp-card space-y-3 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="mcp" className="text-base font-semibold text-[var(--text-primary)]">
              Connect an agent (MCP)
            </h2>
            <button type="button" className="vsp-button" onClick={() => void copyText(MCP_SETTINGS, onNotify, "Settings copied.")}>
              <Copy className="h-4 w-4" aria-hidden="true" />
              Copy
            </button>
          </div>
          <p className="text-[13px] text-[var(--text-secondary)]">
            Add this to the agent's MCP settings and put the folder of Vespera in place of /path/to/vespera.
          </p>
          <pre className={block}>
            <code>{MCP_SETTINGS}</code>
          </pre>
        </section>
      </div>

      <section aria-labelledby="endpoints" className="vsp-card @container min-w-0 space-y-3 p-4 sm:p-5 xl:col-span-7">
        <h2 id="endpoints" className="text-base font-semibold text-[var(--text-primary)]">
          Web addresses of the API
        </h2>
        <ul className="grid gap-x-6 @xl:grid-cols-2">
          {ENDPOINTS.map(([method, path, does]) => (
            <li key={`${method} ${path}`} className="min-w-0 border-t border-[var(--border-subtle)] py-2">
              <p className="text-[13px] break-all text-[var(--text-primary)]">
                <span className={`font-semibold ${METHOD_CLASS[method]}`}>{method}</span> {path}
              </p>
              <p className="text-xs text-[var(--text-muted)]">{does}</p>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
