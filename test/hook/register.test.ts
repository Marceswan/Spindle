import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PRE_TOOL_USE_MATCHER, registerHook, unregisterHook } from "../../src/hook/register.ts";

function newSettingsPath(): string {
  const dir = join(tmpdir(), `spindle-settings-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, "settings.json");
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("registerHook", () => {
  let settingsPath: string;

  beforeEach(() => {
    settingsPath = newSettingsPath();
  });

  afterEach(() => {
    try { rmSync(settingsPath, { force: true }); } catch { /* ignore */ }
  });

  test("creates settings.json with SessionStart; shared clients own shutdown", () => {
    const result = registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    expect(result.changed).toBe(true);
    expect(existsSync(settingsPath)).toBe(true);

    const json = readJson(settingsPath) as { hooks: { SessionStart: unknown[]; SessionEnd: unknown[] } };
    expect(Array.isArray(json.hooks.SessionStart)).toBe(true);
    expect(json.hooks.SessionEnd).toBeUndefined();

    // SessionStart entry has no matcher so it fires on all subtypes (startup/resume/clear/compact).
    const start = json.hooks.SessionStart[0] as { matcher?: string; hooks: { command: string }[] };
    expect(start.matcher).toBeUndefined();
    expect(start.hooks[0]?.command).toContain("session-start-hook");

  });

  test("adds a PreToolUse hook that matches Spindle tools only", () => {
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    const json = readJson(settingsPath) as { hooks: { PreToolUse: { matcher?: string; hooks: { type: string; command: string }[] }[] } };
    expect(json.hooks.PreToolUse).toHaveLength(1);
    const entry = json.hooks.PreToolUse[0]!;
    expect(entry.matcher).toBe(PRE_TOOL_USE_MATCHER);
    expect(entry.hooks).toEqual([{ type: "command", command: "/opt/spindle/sfdx-graph-mcp pre-tool-use-hook" }]);

    const matcher = new RegExp(`^(?:${PRE_TOOL_USE_MATCHER})$`);
    expect(matcher.test("mcp__sfdx-graph__get_field_usage")).toBe(true);
    expect(matcher.test("mcp__other-server__get_field_usage")).toBe(false);
    expect(matcher.test("Read")).toBe(false);
  });

  test("keeps the PreToolUse hooks of other tools and replaces a stale Spindle entry", () => {
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: "echo bash-guard" }] },
          { matcher: "mcp__sfdx-graph__.*", hooks: [{ type: "command", command: "/old/path/sfdx-graph-mcp pre-tool-use-hook" }] },
        ],
      },
    }, null, 2));
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    const json = readJson(settingsPath) as { hooks: { PreToolUse: { matcher?: string; hooks: { command: string }[] }[] } };
    expect(json.hooks.PreToolUse.map((e) => [e.matcher, e.hooks.map((h) => h.command)])).toEqual([
      ["Bash", ["echo bash-guard"]],
      [PRE_TOOL_USE_MATCHER, ["/opt/spindle/sfdx-graph-mcp pre-tool-use-hook"]],
    ]);

    unregisterHook({ settingsPath });
    const after = readJson(settingsPath) as { hooks: { PreToolUse: { matcher?: string }[]; SessionStart?: unknown } };
    expect(after.hooks.PreToolUse.map((e) => e.matcher)).toEqual(["Bash"]);
    expect(after.hooks.SessionStart).toBeUndefined();
  });

  test("removes legacy SessionEnd stop-watch without touching other hooks", () => {
    writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [
      { type: "command", command: "/old/sfdx-graph-mcp stop-watch" },
      { type: "command", command: "echo unrelated" },
    ] }] } }));
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    const json = readJson(settingsPath) as { hooks: { SessionEnd: { hooks: { command: string }[] }[] } };
    expect(json.hooks.SessionEnd[0]!.hooks.map(h => h.command)).toEqual(["echo unrelated"]);
  });

  test("preserves unrelated settings", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ theme: "dark", model: "claude-opus-4-7", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] }] } }, null, 2),
    );

    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });

    const json = readJson(settingsPath) as { theme: string; model: string; hooks: { PreToolUse: unknown[]; SessionStart: unknown[] } };
    expect(json.theme).toBe("dark");
    expect(json.model).toBe("claude-opus-4-7");
    // The Bash hook of the user is untouched. The Spindle PreToolUse entry is added after it.
    expect(json.hooks.PreToolUse).toHaveLength(2);
    expect(json.hooks.PreToolUse[0]).toEqual({ matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] });
    expect(json.hooks.SessionStart).toHaveLength(1);
  });

  test("is idempotent: second run is a no-op", () => {
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    const second = registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    expect(second.changed).toBe(false);
  });

  test("replaces stale Spindle entries when binary path changes", () => {
    registerHook({ settingsPath, binary: "/old/path/sfdx-graph-mcp" });
    registerHook({ settingsPath, binary: "/new/path/sfdx-graph-mcp" });

    const json = readJson(settingsPath) as { hooks: { SessionStart: { hooks: { command: string }[] }[] } };
    const commands = json.hooks.SessionStart[0]?.hooks.map((h) => h.command) ?? [];
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("/new/path/sfdx-graph-mcp");
  });

  test("coexists with other SessionStart hooks across matchers", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ hooks: { SessionStart: [
        { hooks: [{ type: "command", command: "echo no-matcher" }] },
        { matcher: "startup", hooks: [{ type: "command", command: "echo other-startup" }] },
      ] } }, null, 2),
    );

    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });

    const json = readJson(settingsPath) as { hooks: { SessionStart: { matcher?: string; hooks: { command: string }[] }[] } };
    const all = json.hooks.SessionStart.flatMap((e) => e.hooks.map((h) => h.command));
    expect(all).toContain("echo no-matcher");
    expect(all).toContain("echo other-startup");
    expect(all.some((c) => c.includes("session-start-hook"))).toBe(true);
  });

  test("relocates a previously-startup-matchered Spindle entry to no-matcher", () => {
    // Simulate v1.1.0 initial install where the hook was placed under matcher: "startup".
    writeFileSync(
      settingsPath,
      JSON.stringify({ hooks: { SessionStart: [
        { matcher: "startup", hooks: [
          { type: "command", command: "echo other-startup" },
          { type: "command", command: "/old/spindle session-start-hook" },
        ] },
      ] } }, null, 2),
    );

    registerHook({ settingsPath, binary: "/new/spindle/sfdx-graph-mcp" });

    const json = readJson(settingsPath) as { hooks: { SessionStart: { matcher?: string; hooks: { command: string }[] }[] } };
    const spindleEntries = json.hooks.SessionStart.flatMap((e) => e.hooks.filter((h) => h.command.includes("session-start-hook")));
    expect(spindleEntries).toHaveLength(1);
    expect(spindleEntries[0]?.command).toContain("/new/spindle/sfdx-graph-mcp");

    // The startup-matcher entry should still exist (it has another hook); Spindle's copy
    // moved to a no-matcher entry.
    const startupEntry = json.hooks.SessionStart.find((e) => e.matcher === "startup");
    expect(startupEntry?.hooks.map((h) => h.command)).toEqual(["echo other-startup"]);
    const noMatcherEntry = json.hooks.SessionStart.find((e) => e.matcher === undefined);
    expect(noMatcherEntry?.hooks.some((h) => h.command.includes("session-start-hook"))).toBe(true);
  });

  test("refuses to overwrite malformed settings", () => {
    writeFileSync(settingsPath, "{ not valid json");
    expect(() => registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" })).toThrow();
  });
});

describe("unregisterHook", () => {
  let settingsPath: string;

  beforeEach(() => {
    settingsPath = newSettingsPath();
  });

  afterEach(() => {
    try { rmSync(settingsPath, { force: true }); } catch { /* ignore */ }
  });

  test("removes both hook entries and leaves the rest", () => {
    writeFileSync(
      settingsPath,
      JSON.stringify({ theme: "dark", hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo other" }] }] } }, null, 2),
    );

    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    const result = unregisterHook({ settingsPath });
    expect(result.changed).toBe(true);

    const json = readJson(settingsPath) as { theme: string; hooks?: { SessionStart?: unknown[]; SessionEnd?: unknown[] } };
    expect(json.theme).toBe("dark");
    expect(json.hooks?.SessionEnd).toBeUndefined();
    const startupCommands = (json.hooks?.SessionStart as { hooks: { command: string }[] }[] | undefined)?.[0]?.hooks.map((h) => h.command) ?? [];
    expect(startupCommands).toEqual(["echo other"]);
  });

  test("no-op when settings.json missing", () => {
    const result = unregisterHook({ settingsPath });
    expect(result.changed).toBe(false);
    expect(existsSync(settingsPath)).toBe(false);
  });

  test("drops empty hooks object completely", () => {
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    unregisterHook({ settingsPath });
    const json = readJson(settingsPath) as { hooks?: unknown };
    expect(json.hooks).toBeUndefined();
  });
});

describe("hook ownership and symlinked settings", () => {
  test("leaves hooks of other tools whose command only contains the subcommand text", () => {
    const settingsPath = newSettingsPath();
    const foreign = [
      "~/hooks/log-session-start-hook.sh",
      "/usr/local/bin/timer-stop-watch --quiet",
    ];
    writeFileSync(settingsPath, JSON.stringify({ hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: foreign[0] }, { type: "command", command: "bun /old/src/cli.ts session-start-hook" }] }],
      SessionEnd: [{ hooks: [{ type: "command", command: foreign[1] }, { type: "command", command: "/old/sfdx-graph-mcp stop-watch --cwd /x" }] }],
    } }));
    registerHook({ settingsPath, binary: "/opt/spindle/sfdx-graph-mcp" });
    type Hooks = { hooks: Record<string, { hooks: { command: string }[] }[]> };
    let json = readJson(settingsPath) as Hooks;
    expect(json.hooks["SessionStart"]!.flatMap(e => e.hooks.map(h => h.command))).toEqual([foreign[0]!, "/opt/spindle/sfdx-graph-mcp session-start-hook"]);
    expect(json.hooks["SessionEnd"]!.flatMap(e => e.hooks.map(h => h.command))).toEqual([foreign[1]!]);
    unregisterHook({ settingsPath });
    json = readJson(settingsPath) as Hooks;
    expect(json.hooks["SessionStart"]!.flatMap(e => e.hooks.map(h => h.command))).toEqual([foreign[0]!]);
    expect(json.hooks["SessionEnd"]!.flatMap(e => e.hooks.map(h => h.command))).toEqual([foreign[1]!]);
  });

  test("writes through a symlinked settings.json and keeps the link", () => {
    const real = newSettingsPath();
    writeFileSync(real, JSON.stringify({ theme: "dark" }));
    const link = join(tmpdir(), `spindle-settings-link-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    symlinkSync(real, link);
    try {
      expect(registerHook({ settingsPath: link, binary: "/opt/spindle/sfdx-graph-mcp" }).changed).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      const json = readJson(real) as { theme: string; hooks: { SessionStart: unknown[] } };
      expect(json.theme).toBe("dark");
      expect(json.hooks.SessionStart).toHaveLength(1);
    } finally {
      rmSync(link, { force: true });
    }
  });
});
