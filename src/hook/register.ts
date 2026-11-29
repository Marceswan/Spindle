// Idempotent registration/removal of Spindle's SessionStart and PreToolUse hooks in
// Claude Code's settings.json.
//
// Settings shape:
//   { "hooks": { "SessionStart": [ { "hooks": [ ... ] } ],
//                "PreToolUse":   [ { "matcher": "mcp__sfdx-graph__.*", "hooks": [ ... ] } ] } }
//
// We identify our own entries by the subcommand ("session-start-hook",
// "pre-tool-use-hook") so reinstalls at a different binary path replace the old entry
// rather than duplicating.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { execPath } from "node:process";

const START_HOOK_SUFFIX = "session-start-hook";
const PRE_TOOL_HOOK_SUFFIX = "pre-tool-use-hook";
// Tools of a server with the key "sfdx-graph" in .mcp.json or in the user settings. The
// plugin has its own hooks file for its tool names (mcp__plugin_spindle_sfdx-graph__*).
export const PRE_TOOL_USE_MATCHER = "mcp__sfdx-graph__.*";
const STOP_HOOK_SUFFIX = "stop-watch";
const SPINDLE_BINARY_NAME = "sfdx-graph-mcp";

type HookEntry = {
  type: string;
  command: string;
};

type MatcherEntry = {
  matcher?: string;
  hooks?: HookEntry[];
};

type Settings = {
  hooks?: {
    SessionStart?: MatcherEntry[];
    SessionEnd?: MatcherEntry[];
    PreToolUse?: MatcherEntry[];
    [event: string]: MatcherEntry[] | undefined;
  };
  [key: string]: unknown;
};

export type RegisterOptions = {
  settingsPath?: string;
  /** Override the binary path used when constructing hook commands. */
  binary?: string;
};

export type RegisterResult = { changed: boolean; path: string };

export function getDefaultSettingsPath(): string {
  const home =
    process.env["CLAUDE_CONFIG_DIR"] ??
    join(process.env["HOME"] ?? process.env["USERPROFILE"] ?? "/tmp", ".claude");
  return join(home, "settings.json");
}

function resolveSelfBinary(): string {
  // Under a Bun-compiled single-file binary, process.argv[0] is the runtime name "bun"
  // (NOT the binary path); process.execPath is the absolute path to the compiled binary.
  // The installer always invokes the compiled binary so execPath is correct in production.
  return execPath || SPINDLE_BINARY_NAME;
}

function buildSessionStartCommand(binary: string): string {
  return `${quoteIfNeeded(binary)} ${START_HOOK_SUFFIX}`;
}

function buildPreToolUseCommand(binary: string): string {
  return `${quoteIfNeeded(binary)} ${PRE_TOOL_HOOK_SUFFIX}`;
}

function quoteIfNeeded(p: string): string {
  if (p.includes(" ") || p.includes("\t")) return `"${p}"`;
  return p;
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${path}: ${(err as Error).message}`);
  }
  if (raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as Settings;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("expected JSON object at top level");
    }
    return parsed;
  } catch (err) {
    throw new Error(
      `cannot parse ${path}: ${(err as Error).message}. Refusing to overwrite — fix the file or pass --settings to a different path.`,
    );
  }
}

function serialize(settings: Settings): string {
  return JSON.stringify(settings, null, 2) + "\n";
}

function writeAtomically(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // settings.json can be a symlink into a dotfiles repository. A rename onto the link
  // replaces the link with a regular file, so write to the file that the link points to.
  const target = existsSync(path) ? realpathSync(path) : path;
  let mode = 0o644;
  if (existsSync(target)) {
    try { mode = statSync(target).mode & 0o777; } catch { /* ignore */ }
  }
  const tmp = `${target}.tmp.${process.pid}`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, target);
}

export function registerHook(opts: RegisterOptions = {}): RegisterResult {
  const path = opts.settingsPath ?? getDefaultSettingsPath();
  const binary = opts.binary ?? resolveSelfBinary();
  const startCommand = buildSessionStartCommand(binary);

  const original = readSettings(path);
  const before = serialize(original);
  const settings = JSON.parse(before.trim() === "" ? "{}" : before) as Settings;

  if (!settings.hooks) settings.hooks = {};

  // SessionStart — indexes through the shared service. Use no matcher so the hook
  // fires on every SessionStart subtype: startup, resume, clear, compact. Skipping any of
  // these can leave the graph stale across resumed sessions; the hook is idempotent so
  // re-firing is cheap.
  upsertHook(settings, "SessionStart", null, startCommand, isSessionStartHook);

  // PreToolUse: before each Spindle tool call, make the project current. The matcher
  // limits the hook to Spindle tools, so no other tool call pays for it.
  upsertHook(settings, "PreToolUse", PRE_TOOL_USE_MATCHER, buildPreToolUseCommand(binary), isPreToolUseHook);

  // Existing SessionEnd hooks must not stop work belonging to another client.
  // The shared service observes connection lifetimes directly.
  stripEvent(settings, "SessionEnd", isSessionEndHook);

  const after = serialize(settings);
  if (after === before) return { changed: false, path };

  writeAtomically(path, after);
  return { changed: true, path };
}

function upsertHook(
  settings: Settings,
  event: "SessionStart" | "SessionEnd" | "PreToolUse",
  matcher: string | null,
  command: string,
  ownership: (h: HookEntry) => boolean,
): void {
  if (!settings.hooks) settings.hooks = {};
  if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];

  const list = settings.hooks[event] as MatcherEntry[];

  // First, strip our prior hook from ALL matcher entries in this event so reinstalls
  // that move the hook between matcher scopes don't leave a stale copy behind.
  for (const entry of list) {
    if (!Array.isArray(entry.hooks)) continue;
    entry.hooks = entry.hooks.filter((h) => !ownership(h));
  }

  // Then find (or create) the target entry and add the new command there.
  let target = matcher !== null
    ? list.find((e) => e.matcher === matcher)
    : list.find((e) => e.matcher === undefined || e.matcher === null);

  if (!target) {
    target = matcher !== null ? { matcher, hooks: [] } : { hooks: [] };
    list.push(target);
  }
  if (!Array.isArray(target.hooks)) target.hooks = [];

  target.hooks.push({ type: "command", command });

  // Drop now-empty matcher entries so we don't leave dangling `{ matcher: "startup", hooks: [] }`.
  settings.hooks[event] = list.filter((e) => Array.isArray(e.hooks) && e.hooks.length > 0);
}

export function unregisterHook(opts: { settingsPath?: string } = {}): RegisterResult {
  const path = opts.settingsPath ?? getDefaultSettingsPath();
  if (!existsSync(path)) return { changed: false, path };

  const original = readSettings(path);
  const before = serialize(original);
  const settings = JSON.parse(before.trim() === "" ? "{}" : before) as Settings;

  stripEvent(settings, "SessionStart", isSessionStartHook);
  stripEvent(settings, "SessionEnd", isSessionEndHook);
  stripEvent(settings, "PreToolUse", isPreToolUseHook);

  if (settings.hooks && Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  const after = serialize(settings);
  if (after === before) return { changed: false, path };

  writeAtomically(path, after);
  return { changed: true, path };
}

function stripEvent(
  settings: Settings,
  event: "SessionStart" | "SessionEnd" | "PreToolUse",
  ownership: (h: HookEntry) => boolean,
): void {
  const list = settings.hooks?.[event];
  if (!Array.isArray(list) || list.length === 0) return;

  for (const entry of list) {
    if (!Array.isArray(entry.hooks)) continue;
    entry.hooks = entry.hooks.filter((h) => !ownership(h));
  }

  if (settings.hooks) {
    settings.hooks[event] = list.filter(
      (e) => Array.isArray(e.hooks) && e.hooks.length > 0,
    );
    if (settings.hooks[event]?.length === 0) {
      delete settings.hooks[event];
    }
  }
}

function isSessionStartHook(h: HookEntry): boolean {
  return hasSubcommand(h, START_HOOK_SUFFIX);
}

function isPreToolUseHook(h: HookEntry): boolean {
  return hasSubcommand(h, PRE_TOOL_HOOK_SUFFIX);
}

function isSessionEndHook(h: HookEntry): boolean {
  return hasSubcommand(h, STOP_HOOK_SUFFIX);
}

// The subcommand must be a complete argument of the command. This matches every Spindle
// install, including stale `bun <path>/cli.ts <subcommand>` entries, and leaves alone
// another tool's hook whose script name only contains the text (for example
// `~/hooks/log-session-start-hook.sh`).
function hasSubcommand(h: HookEntry, subcommand: string): boolean {
  if (h === null || typeof h !== "object") return false;
  if (typeof h.command !== "string") return false;
  return h.command.split(/\s+/).includes(subcommand);
}
