import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
setDefaultTimeout(30_000);

import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPreToolUseHook } from "../../src/hook/pre-tool-use.ts";
import { connectService } from "../../src/service/client.ts";

const FIXTURE_DIR = join(import.meta.dir, "..", "fixtures", "sample-sfdx-project");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = join(tmpdir(), `spindle-pretool-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return realpathSync(dir);
}

function copyFixture(): string {
  const dir = makeTempDir();
  cpSync(join(FIXTURE_DIR, "force-app"), join(dir, "force-app"), { recursive: true });
  cpSync(join(FIXTURE_DIR, "sfdx-project.json"), join(dir, "sfdx-project.json"));
  return dir;
}

function writeClass(root: string, name: string): void {
  const classes = join(root, "force-app", "main", "default", "classes");
  writeFileSync(join(classes, `${name}.cls`), `public class ${name} {\n  public void run() {}\n}\n`);
  writeFileSync(
    join(classes, `${name}.cls-meta.xml`),
    `<?xml version="1.0" encoding="UTF-8"?>\n<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata">\n  <apiVersion>64.0</apiVersion>\n  <status>Active</status>\n</ApexClass>\n`,
  );
}

let previousHome: string | undefined;
let home: string;
beforeEach(() => {
  previousHome = process.env["SFDX_GRAPH_HOME"];
  home = makeTempDir();
  process.env["SFDX_GRAPH_HOME"] = home;
});

afterEach(async () => {
  await Bun.sleep(1500); // shared service idle shutdown completes before removing its database
  if (previousHome === undefined) delete process.env["SFDX_GRAPH_HOME"];
  else process.env["SFDX_GRAPH_HOME"] = previousHome;
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("runPreToolUseHook", () => {
  test("does nothing outside an SFDX project when the tool names no project", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "README.md"), "hello");
    const result = await runPreToolUseHook({ cwd: dir, payload: { tool_name: "mcp__sfdx-graph__list_projects", tool_input: {} } });
    expect(result).toEqual({ status: "skipped", reason: "no-project" });
    // No service was started for a call that has nothing to sync.
    expect(existsSync(join(home, "graph.db.service.json"))).toBe(false);
  });

  test("leaves index_project alone: that tool indexes by itself", async () => {
    const root = copyFixture();
    const result = await runPreToolUseHook({
      cwd: root,
      payload: { tool_name: "mcp__plugin_spindle_sfdx-graph__index_project", tool_input: { project_root: root } },
    });
    expect(result).toEqual({ status: "skipped", reason: "tool-indexes-itself" });
  });

  test("indexes the project at the working directory on the first call, then finds it current", async () => {
    const root = copyFixture();
    const sub = join(root, "force-app", "main", "default", "classes");
    const payload = { tool_name: "mcp__sfdx-graph__list_projects", tool_input: {} };

    const first = await runPreToolUseHook({ cwd: sub, payload });
    expect(first.status).toBe("synced");
    if (first.status !== "synced") return;
    expect(first.projects).toHaveLength(1);
    expect(first.projects[0]).toMatchObject({ root, status: "indexed", first_index: true });
    expect(typeof first.projects[0]!.project_id).toBe("number");
    expect(first.projects[0]!.files_parsed).toBeGreaterThan(0);

    const second = await runPreToolUseHook({ cwd: sub, payload });
    expect(second.status).toBe("synced");
    if (second.status !== "synced") return;
    expect(second.projects[0]).toMatchObject({ root, status: "indexed", first_index: false, files_parsed: 0 });

    // Only the run that did work is in the diagnostic log.
    const lines = readFileSync(join(home, "hook.log"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ hook: "PreToolUse", tool: "mcp__sfdx-graph__list_projects" });
  });

  test("a file written immediately before the call is in the graph when the tool runs", async () => {
    const root = copyFixture();
    // The MCP adapter of the session holds this connection; it keeps the service and its watcher alive.
    const session = await connectService(join(home, "graph.db"));
    try {
      const first = await runPreToolUseHook({ cwd: root, payload: { tool_name: "mcp__sfdx-graph__list_projects", tool_input: {} } });
      if (first.status !== "synced") throw new Error("first sync did not run");
      const projectId = first.projects[0]!.project_id!;

      writeClass(root, "WrittenJustNow");
      const result = await runPreToolUseHook({
        cwd: root,
        payload: { tool_name: "mcp__sfdx-graph__search_graph", tool_input: { project_id: projectId, name_pattern: "WrittenJustNow" } },
      });
      expect(result.status).toBe("synced");

      const found = await session.request("call", {
        name: "search_graph",
        arguments: { project_id: projectId, name_pattern: "WrittenJustNow", label: "ApexClass" },
      });
      expect(JSON.stringify(found)).toContain("WrittenJustNow");
    } finally {
      await session.close();
    }
  });

  test("syncs the project that the tool input names, from a directory outside it", async () => {
    const root = copyFixture();
    const elsewhere = makeTempDir();
    const session = await connectService(join(home, "graph.db"));
    try {
      const first = await runPreToolUseHook({ cwd: root, payload: { tool_name: "mcp__sfdx-graph__list_projects", tool_input: {} } });
      if (first.status !== "synced") throw new Error("first sync did not run");
      const projectId = first.projects[0]!.project_id!;

      writeClass(root, "SeenByProjectId");
      const result = await runPreToolUseHook({
        cwd: elsewhere,
        payload: { tool_name: "mcp__sfdx-graph__get_schema", tool_input: { project_id: projectId } },
      });
      expect(result.status).toBe("synced");
      if (result.status !== "synced") return;
      expect(result.projects).toHaveLength(1);
      expect(result.projects[0]).toMatchObject({ root, project_id: projectId, first_index: false });
      expect(result.projects[0]!.files_parsed).toBeGreaterThan(0);
    } finally {
      await session.close();
    }
  });

  test("an unknown project_id and a non-SFDX directory give nothing to sync", async () => {
    const dir = makeTempDir();
    const result = await runPreToolUseHook({
      cwd: dir,
      payload: { tool_name: "mcp__sfdx-graph__get_schema", tool_input: { project_id: 4242 } },
    });
    expect(result).toEqual({ status: "synced", projects: [] });
  });
});
