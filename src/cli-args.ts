/**
 * Everything the commands accept: words like an id, options with a value, and switches without one.
 *
 * Some commands publish or delete in public. A typo like `--dryrun` must not be ignored there, so
 * whatever is not listed here is refused before anything happens.
 */
const COMMANDS: Record<string, { words?: string; options?: Record<string, string>; switches?: string[] }> = {
  status: { switches: ["json"] },
  serve: {},
  mcp: {},
  connect: { words: "<channel-id> [platform]", options: { url: "address" }, switches: ["json"] },
  check: { words: "[channel-id] [platform]", switches: ["visible", "json"] },
  "sync-analytics": {
    words: "[channel-id] [platform]",
    options: { channel: "id", platform: "name" },
    switches: ["visible", "json"],
  },
  "import-channels": { words: "[file]", switches: ["json"] },
  "import-manifest": { words: "<manifest> [receipts]", switches: ["json"] },
  worker: {
    options: { channel: "id", platform: "name", "job-id": "id", limit: "number" },
    switches: ["dry-run", "visible", "json"],
  },
  held: { switches: ["json"] },
  "release-held": { words: "<id...>", switches: ["all", "json"] },
  "cancel-held": { words: "<id...>", switches: ["all", "json"] },
  "delete-video": {
    options: { "job-id": "id", channel: "id", "remote-id": "id-or-address" },
    switches: ["confirm", "dry-run", "visible", "json"],
  },
  "replace-video": {
    options: { "job-id": "id", video: "file", cover: "file", title: "text", visibility: "public|unlisted|private" },
    switches: ["keep-old", "dry-run", "visible", "json"],
  },
  help: {},
};

export interface CliRequest {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function describeCommand(command: string): string {
  const { words, options = {}, switches = [] } = COMMANDS[command];
  return [
    `vespera ${command}`,
    ...(words ? [words] : []),
    ...Object.entries(options).map(([name, value]) => `[--${name} <${value}>]`),
    ...switches.map(name => `[--${name}]`),
  ].join(" ");
}

export function describeCommands(): string {
  return Object.keys(COMMANDS).map(describeCommand).join("\n");
}

/** Reads the command line, or throws and says what is wrong. Never starts anything itself. */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliRequest {
  const [command = "status", ...rest] = argv;
  if (["--help", "-h"].some(flag => argv.includes(flag))) return { command: "help", positional: [], flags: {} };
  if (!Object.hasOwn(COMMANDS, command)) {
    throw new Error(`Unknown command '${command}'. Nothing was changed. Commands: ${Object.keys(COMMANDS).join(", ")}.`);
  }
  const { words = "", options = {}, switches = [] } = COMMANDS[command];
  const refuse = (problem: string) => new Error(`${problem} Nothing was changed. Usage: ${describeCommand(command)}`);

  const kept = findKeptByNpm([...Object.keys(options), ...switches], env);
  if (kept) {
    throw new Error(`npm kept --${kept} for itself. Nothing was changed. Put -- first: npm run ${command} -- --${kept}`);
  }

  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }
    const name = token.replace(/^--/, "");
    if (switches.includes(name)) {
      flags[name] = true;
    } else if (Object.hasOwn(options, name)) {
      const value = rest[i + 1];
      if (value === undefined || value === "" || value.startsWith("--")) throw refuse(`Option --${name} needs a value.`);
      const kind = options[name];
      if (kind === "number" && !/^[1-9]\d*$/.test(value)) {
        throw refuse(`Option --${name} needs a whole number from 1, not '${value}'.`);
      }
      if (kind.includes("|") && !kind.split("|").includes(value)) {
        throw refuse(`Option --${name} cannot be '${value}'.`);
      }
      flags[name] = value;
      i += 1;
    } else {
      throw refuse(`Unknown option ${token}.`);
    }
  }

  const mostWords = words.includes("...") ? Infinity : words.split(" ").filter(Boolean).length;
  if (positional.length > mostWords) throw refuse(`Unexpected '${positional[mostWords]}'.`);
  return { command, positional, flags };
}

/**
 * With `npm run worker --dry-run`, npm does not pass the option on, and the command would publish for
 * real. npm only leaves a variable behind, with other dashes. Whatever starts with "dry" was meant as a
 * dry run, whether it is spelled right or not.
 */
function findKeptByNpm(names: string[], env: NodeJS.ProcessEnv): string | undefined {
  const plain = (text: string) => text.toLowerCase().replaceAll(/[-_]/g, "").replace(/^dry.*/, "dryrun");
  const kept = Object.keys(env).flatMap(key => /^npm_config_(.+)/i.exec(key)?.[1] ?? []).map(plain);
  return names.find(name => kept.includes(plain(name)));
}
