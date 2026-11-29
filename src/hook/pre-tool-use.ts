// PreToolUse hook implementation. Runs before each Spindle MCP tool call and asks the
// shared service to make the related projects indexed, watched and current:
//   - the SFDX project at or above the working directory, and
//   - each project that the tool input names with a `*project_id` argument.
//
// The watcher of the service reindexes a changed file after a short delay. A tool call
// that comes immediately after an edit can arrive before that. The service queue is
// serial, so a sync request that goes in before the tool call closes that gap.
//
// Contract per https://code.claude.com/docs/en/hooks:
//   - Stdin: JSON `{ session_id, cwd, hook_event_name, tool_name, tool_input, ... }`.
//   - Stdout: empty in the usual case, so the tool call continues through the normal
//     permission flow. After the first index of a project, one JSON object with
//     `hookSpecificOutput.additionalContext` tells the model the new project_id.
//   - Always exits 0. A failure here must never stop a tool call.

import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { connectService } from "../service/client.ts";
import type { SyncedProject } from "../service/paths.ts";
import { getDefaultDbDir, getDefaultDbPath } from "../util/db-path.ts";
import { logger } from "../util/logger.ts";
import { findManifestRoot, readStdinJson, type HookStdinPayload } from "./session-start.ts";

// The hook does not wait longer than this. The index pass continues in the service, and
// the tool call waits behind it in the service queue.
const DEFAULT_WAIT_MS = 10_000;

export type PreToolUseOptions = {
  /** Override cwd resolution (used by tests and the --cwd CLI flag). */
  cwd?: string | undefined;
  /** The hook input. When absent, the hook reads it from stdin. */
  payload?: HookStdinPayload | undefined;
  /** Skip the stdin read (used by tests). */
  skipStdin?: boolean;
  /** Maximum time to wait for the service, in milliseconds. */
  waitMs?: number;
};

export type PreToolUseResult =
  | { status: "skipped"; reason: string }
  | { status: "synced"; projects: SyncedProject[] };

export async function runPreToolUseHook(opts: PreToolUseOptions = {}): Promise<PreToolUseResult> {
  const payload = opts.payload ?? (opts.skipStdin ? null : await readStdinJson());
  const cwd = resolve(opts.cwd ?? payload?.cwd ?? process.env["CLAUDE_PROJECT_DIR"] ?? process.cwd());
  const result = await runInner(cwd, payload ?? null, opts.waitMs ?? DEFAULT_WAIT_MS);
  writeDiagnosticLog(cwd, payload?.tool_name, result);
  emitHookOutput(result);
  return result;
}

async function runInner(cwd: string, payload: HookStdinPayload | null, waitMs: number): Promise<PreToolUseResult> {
  // `mcp__sfdx-graph__index_project` -> `index_project`. That tool indexes by itself.
  const tool = (payload?.tool_name ?? "").split("__").pop() ?? "";
  if (tool === "index_project") return { status: "skipped", reason: "tool-indexes-itself" };

  const root = findManifestRoot(cwd);
  const projectIds = projectIdsOf(payload?.tool_input);
  if (root === null && projectIds.length === 0) return { status: "skipped", reason: "no-project" };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((done) => { timer = setTimeout(() => done("timeout"), waitMs); });
  let client: Awaited<ReturnType<typeof connectService>> | undefined;
  try {
    const connecting = connectService(getDefaultDbPath());
    // If the wait ends first, the connection that arrives later must still be closed.
    let abandoned = false;
    connecting.then((late) => { if (abandoned) void late.close(); }, () => undefined);
    const connected = await Promise.race([connecting, timedOut]);
    if (connected === "timeout") { abandoned = true; return { status: "skipped", reason: "service-not-ready" }; }
    client = connected;
    const request = client.request("sync", { project_roots: root === null ? [] : [root], project_ids: projectIds });
    request.catch(() => undefined);
    const reply = await Promise.race([request, timedOut]);
    if (reply === "timeout") return { status: "skipped", reason: "still-indexing" };
    return { status: "synced", projects: (reply as { projects: SyncedProject[] }).projects };
  } catch (err) {
    logger.warn({ err, cwd }, "pre-tool-use-hook: sync failed, skipping");
    return { status: "skipped", reason: `sync-failed: ${(err as Error).message}` };
  } finally {
    clearTimeout(timer);
    await client?.close();
  }
}

/** `project_id`, `base_project_id`, `target_project_id`: each argument that names a project. */
function projectIdsOf(input: Record<string, unknown> | undefined): number[] {
  if (input === undefined || input === null || typeof input !== "object") return [];
  const ids = new Set<number>();
  for (const [key, value] of Object.entries(input)) {
    if (/(^|_)project_id$/.test(key) && typeof value === "number" && Number.isSafeInteger(value)) ids.add(value);
  }
  return [...ids];
}

function emitHookOutput(result: PreToolUseResult): void {
  if (result.status !== "synced") return;
  const first = result.projects.filter((p) => p.status === "indexed" && p.first_index);
  if (first.length === 0) return;
  const list = first.map((p) => `${p.root} (project_id ${p.project_id ?? "unknown"}, ${p.files_parsed} files)`).join("; ");
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: `Spindle: indexed for the first time before this call: ${list}. Use this project_id in Spindle tool calls for this project.`,
      },
    }) + "\n",
  );
}

/**
 * Append a JSON line to <db-dir>/hook.log when the hook did work or failed. A run that
 * found the graph current writes nothing: this hook runs before each Spindle tool call.
 */
function writeDiagnosticLog(cwd: string, tool: string | undefined, result: PreToolUseResult): void {
  const quiet = result.status === "synced"
    ? result.projects.every((p) => p.status === "current" || (p.status === "indexed" && p.files_parsed === 0 && !p.first_index))
    : result.reason === "no-project" || result.reason === "tool-indexes-itself";
  if (quiet) return;
  try {
    const dir = getDefaultDbDir();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "hook.log"), JSON.stringify({ ts: new Date().toISOString(), hook: "PreToolUse", cwd, tool: tool ?? null, result }) + "\n");
  } catch (err) {
    logger.warn({ err }, "pre-tool-use-hook: failed to write diagnostic log");
  }
}
