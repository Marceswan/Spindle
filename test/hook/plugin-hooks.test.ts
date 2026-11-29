// The plugin ships its hooks as a file. This test keeps that file in step with the CLI
// subcommands and with the tool names that Claude Code gives a plugin MCP server.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Handler = { type: string; command: string; timeout?: number };
type Entry = { matcher?: string; hooks: Handler[] };

const pluginRoot = join(import.meta.dir, "..", "..", "plugins", "spindle");
const file = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as { hooks: Record<string, Entry[]> };
const serverKey = Object.keys((JSON.parse(readFileSync(join(pluginRoot, ".mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers)[0]!;
const cli = readFileSync(join(import.meta.dir, "..", "..", "src", "cli.ts"), "utf8");

test("the plugin SessionStart hook fires for each source and calls a CLI subcommand", () => {
  const entries = file.hooks["SessionStart"]!;
  expect(entries).toHaveLength(1);
  expect(entries[0]!.matcher).toBeUndefined();
  expect(entries[0]!.hooks.map((h) => h.command)).toEqual(["sfdx-graph-mcp session-start-hook"]);
  expect(cli).toContain('.command("session-start-hook")');
});

test("the plugin PreToolUse hook matches the tools of the plugin MCP server and nothing else", () => {
  const entries = file.hooks["PreToolUse"]!;
  expect(entries).toHaveLength(1);
  expect(entries[0]!.hooks.map((h) => h.command)).toEqual(["sfdx-graph-mcp pre-tool-use-hook"]);
  expect(cli).toContain('.command("pre-tool-use-hook")');

  const matcher = new RegExp(`^(?:${entries[0]!.matcher})$`);
  expect(matcher.test(`mcp__plugin_spindle_${serverKey}__get_field_usage`)).toBe(true);
  expect(matcher.test(`mcp__${serverKey}__get_field_usage`)).toBe(false);
  expect(matcher.test("Grep")).toBe(false);
});
