import { Database } from "bun:sqlite";
import { createServer, type Socket } from "node:net";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, unlinkSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import { GraphStore } from "../graph/store.ts";
import { getDefaultDbPath } from "../util/db-path.ts";
import { indexProject, type IndexProjectResult } from "../pipeline/index-project.ts";
import { readProjectManifest } from "../pipeline/discover.ts";
import { isWatchIgnored } from "./watch-ignore.ts";
import { logger } from "../util/logger.ts";
import { toolsWithStore } from "./tools.ts";
import { listProjectRoots } from "../graph/queries.ts";
import { canonicalDbPath, serviceFiles, SERVICE_PROTOCOL, MAX_FRAME_BYTES, type SyncedProject } from "./paths.ts";

// OS-managed SQLite write lock survives startup races and is released on crash.
// Never unlink this file: contenders must lock the same inode throughout teardown.
export async function runService(rawDbPath = getDefaultDbPath()): Promise<void> {
  const dbPath = canonicalDbPath(rawDbPath);
  const files = serviceFiles(dbPath);
  const lock = new Database(files.lock, { create: true });
  try { lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE"); } catch (err) {
    lock.close();
    if ((err as { code?: string }).code === "SQLITE_BUSY") return;
    throw err;
  }
  let store: GraphStore;
  try { store = new GraphStore(dbPath); } catch (err) { lock.close(); throw err; }
  const token = randomBytes(32).toString("hex");
  const clients = new Set<Socket>();
  const sockets = new Set<Socket>();
  const watchers = new Map<string, { watcher: FSWatcher; timer: ReturnType<typeof setTimeout> | null }>();
  let queue: Promise<unknown> = Promise.resolve();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let finish: () => void = () => {};
  const finished = new Promise<void>(resolve => { finish = resolve; });

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(err => { logger.warn({ err }, "shared service operation failed"); });
    return result;
  };

  // The discovery record also lists the watched roots. A clean shutdown removes the file.
  // A file that is still there at startup is from a service that crashed or was killed;
  // its roots get their watchers back, so clients that connect again keep a fresh graph.
  let port = 0;
  const writeDiscovery = (): void => {
    if (port === 0) return;
    const temporary = `${files.discovery}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ pid: process.pid, port, token, protocol: SERVICE_PROTOCOL, watchRoots: [...watchers.keys()] }), { mode: 0o600 });
    renameSync(temporary, files.discovery);
  };
  const rootsOfStoppedService = (): string[] => {
    try {
      const record = JSON.parse(readFileSync(files.discovery, "utf8")) as { watchRoots?: unknown };
      return Array.isArray(record.watchRoots) ? record.watchRoots.filter((root): root is string => typeof root === "string") : [];
    } catch { return []; }
  };

  // An index pass that started after a sync request arrived has read every change made
  // before that request. So requests that arrive together share one pass.
  let tick = 0;
  const passTick = new Map<string, number>();
  const indexRoot = (root: string): Promise<IndexProjectResult> => {
    passTick.set(root, ++tick);
    return indexProject(root, store, { mode: "incremental" });
  };

  const ensureWatch = (rawRoot: string): string => {
    const root = realpathSync(rawRoot);
    if (watchers.has(root)) return root;
    const watcher = watch(root, {
      ignored: (path: string) => isWatchIgnored(root, path),
      ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 50 },
    });
    const state = { watcher, timer: null as ReturnType<typeof setTimeout> | null };
    watchers.set(root, state);
    watcher.on("error", err => { logger.warn({ err, root }, "shared watcher error"); });
    watcher.on("all", () => {
      if (stopping) return;
      if (state.timer) clearTimeout(state.timer);
      state.timer = setTimeout(() => {
        state.timer = null;
        if (!stopping) void enqueue(async () => { await indexRoot(root); }).catch(() => {});
      }, 300);
    });
    writeDiscovery();
    return root;
  };

  // Makes each requested project watched and current. A hook calls this before a tool call;
  // the queue is serial, so the tool call that follows reads the graph after this pass.
  const syncProjects = async (params: unknown, arrival: number): Promise<{ projects: SyncedProject[] }> => {
    const input = (params ?? {}) as { project_roots?: unknown; project_ids?: unknown };
    const known = listProjectRoots(store);
    const requested: string[] = [];
    if (Array.isArray(input.project_roots)) {
      for (const root of input.project_roots) if (typeof root === "string" && isAbsolute(root)) requested.push(root);
    }
    if (Array.isArray(input.project_ids)) {
      for (const id of input.project_ids) {
        const row = known.find(p => p.id === id);
        if (row) requested.push(row.rootPath);
      }
    }
    const projects: SyncedProject[] = [];
    const seen = new Set<string>();
    const skipped = (root: string, err: unknown): SyncedProject =>
      ({ root, project_id: null, status: "skipped", first_index: false, files_parsed: 0, duration_ms: 0, reason: String((err as Error).message) });
    for (const raw of requested) {
      let root: string;
      // A directory that is gone, or that is not an SFDX project, gets no watcher.
      try { root = realpathSync(raw); readProjectManifest(root); } catch (err) { projects.push(skipped(raw, err)); continue; }
      if (seen.has(root)) continue;
      seen.add(root);
      const before = known.find(p => p.rootPath === root);
      const firstIndex = before === undefined || before.indexedAt === null;
      ensureWatch(root);
      const projectId = (): number | null => before?.id ?? listProjectRoots(store).find(p => p.rootPath === root)?.id ?? null;
      if ((passTick.get(root) ?? 0) > arrival) {
        projects.push({ root, project_id: projectId(), status: "current", first_index: false, files_parsed: 0, duration_ms: 0 });
        continue;
      }
      try {
        const result = await indexRoot(root);
        projects.push({ root, project_id: projectId(), status: "indexed", first_index: firstIndex, files_parsed: result.filesParsed, duration_ms: result.durationMs });
      } catch (err) { projects.push(skipped(root, err)); }
    }
    return { projects };
  };

  const server = createServer(socket => {
    if (stopping) { socket.destroy(); return; }
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    const handshakeTimer = setTimeout(() => socket.destroy(), 2000);
    socket.on("error", err => { logger.debug({ err }, "shared client socket error"); });
    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      sockets.delete(socket);
      clients.delete(socket);
      if (!stopping && clients.size === 0) armIdle(1000);
    });
    const reply = (id: number, value: { result?: unknown; error?: string }): void => {
      if (socket.destroyed) return;
      let frame = JSON.stringify({ id, ...value }) + "\n";
      // The client closes the connection when a frame is too large. Send an error
      // that the caller can act on, not a frame that ends the session.
      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) {
        frame = JSON.stringify({ id, error: "Result is larger than the 32 MB transport limit. Narrow the query, add LIMIT, or page with offset." }) + "\n";
      }
      socket.write(frame);
    };
    socket.on("data", (chunk: string) => {
      if (stopping) return;
      buffer += chunk;
      // Character count is a lower bound of the byte count and needs no scan of the buffer.
      if (buffer.length > MAX_FRAME_BYTES) { socket.destroy(); return; }
      if (!chunk.includes("\n")) return;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        let request: { id: number; method: string; params?: unknown };
        try { request = JSON.parse(line) as typeof request; } catch { socket.destroy(); return; }
        if (!request || !Number.isSafeInteger(request.id) || typeof request.method !== "string") { socket.destroy(); return; }
        const { id, method, params } = request;
        if (!clients.has(socket)) {
          const hello = params as { token?: string; protocol?: number } | undefined;
          if (method !== "hello" || hello?.token !== token || hello.protocol !== SERVICE_PROTOCOL) { socket.destroy(); return; }
          clients.add(socket);
          clearTimeout(handshakeTimer);
          clearTimeout(idleTimer);
          reply(id, { result: { pid: process.pid, protocol: SERVICE_PROTOCOL } });
          continue;
        }
        const arrival = ++tick;
        void enqueue(async () => {
          if (method === "sync") return await syncProjects(params, arrival);
          if (method === "status") return { pid: process.pid, clients: clients.size, watchers: watchers.size, dbPath };
          if (method === "list") return toolsWithStore.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
          if (method === "stop-watch") {
            const root = realpathSync((params as { project_root: string }).project_root);
            const state = watchers.get(root);
            if (!state) return { stopped: false };
            watchers.delete(root);
            if (state.timer) clearTimeout(state.timer);
            await state.watcher.close();
            writeDiscovery();
            return { stopped: true };
          }
          if (method !== "call") throw new Error(`Unknown service method: ${method}`);
          const call = params as { name: string; arguments?: Record<string, unknown> };
          const tool = toolsWithStore.find(t => t.name === call.name);
          if (!tool) throw new Error(`Unknown tool: ${call.name}`);
          let args = call.arguments ?? {};
          if (call.name === "index_project") {
            // A relative path would resolve against the working directory of this service,
            // which is that of the first client, not of the caller.
            if (typeof args["project_root"] !== "string" || !isAbsolute(args["project_root"])) throw new Error("project_root must be an absolute path");
            // The real path is the project identity: the watcher and the index must agree on it.
            const root = realpathSync(args["project_root"]);
            // A directory that is not an SFDX project gets no watcher.
            readProjectManifest(root);
            // Subscribe before indexing so file changes during indexing are queued.
            ensureWatch(root);
            passTick.set(root, ++tick);
            args = { ...args, project_root: root };
          }
          return await tool.handler(args, store);
        }).then(result => reply(id, { result }), err => reply(id, { error: String((err as Error).message) }));
      }
    });
  });

  const shutdown = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    clearTimeout(idleTimer);
    stopPromise = (async () => {
      // Stop intake and timers, drain accepted work, then close graph and ownership.
      const serverClosed = new Promise<void>(resolve => { server.close(() => resolve()); });
      for (const state of watchers.values()) if (state.timer) clearTimeout(state.timer);
      await queue;
      await Promise.allSettled([...watchers.values()].map(state => state.watcher.close()));
      watchers.clear();
      for (const socket of sockets) socket.destroy();
      await serverClosed;
      store.close();
      try { unlinkSync(files.discovery); } catch { /* crash or startup failure */ }
      lock.close();
      process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); process.off("SIGHUP", onSignal);
      finish();
    })();
    return stopPromise;
  };
  const armIdle = (delay: number): void => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (clients.size === 0) void shutdown(); }, delay);
  };
  const onSignal = (): void => { void shutdown().catch(err => { logger.error({ err }, "service shutdown failed"); process.exitCode = 1; }); };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    process.on("SIGINT", onSignal); process.on("SIGTERM", onSignal); process.on("SIGHUP", onSignal);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Shared service failed to bind");
    const previousRoots = rootsOfStoppedService();
    port = address.port;
    writeDiscovery();
    for (const previous of previousRoots) {
      try {
        const root = realpathSync(previous);
        readProjectManifest(root);
        ensureWatch(root);
        // Changes that happened while no service ran.
        void enqueue(async () => { await indexRoot(root); }).catch(() => {});
      } catch (err) { logger.debug({ err, root: previous }, "watched root of the stopped service is gone"); }
    }
    armIdle(10000); // Give the spawning client time to connect.
    logger.info({ pid: process.pid, dbPath }, "shared service ready");
    await finished;
  } catch (err) { await shutdown(); throw err; }
}
