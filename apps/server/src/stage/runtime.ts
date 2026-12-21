import { randomUUID } from "node:crypto";
import { runMultiPageAudit } from "./cdp-audit.ts";
import { StageProxyManager } from "./proxy.ts";
import { StageError, StageSessionStore } from "./session-store.ts";
import type { StageAuditRunner, StageCapabilities, StageHostAdapter, StageSession, StageTarget } from "./types.ts";

export interface StageRuntimeOptions {
  dataDir?: string;
  capabilities?: Partial<StageCapabilities>;
  hostAdapter?: StageHostAdapter;
  auditRunner?: StageAuditRunner | null;
}

export function createStageRuntime(options: StageRuntimeOptions = {}) {
  const store = new StageSessionStore(options.dataDir);
  const proxies = new StageProxyManager();
  const shutdown = new AbortController();
  const urls = new Map<string, string>();
  const capabilities: StageCapabilities = {
    host: "standalone", canReviseThread: false, canLockConstitution: false, canManageWorktree: false,
    ...options.capabilities,
  };

  function liveUrls(session: StageSession) {
    for (const target of session.targets) target.proxyUrl = urls.get(target.id);
    return session;
  }

  async function open(target: StageTarget) {
    if (shutdown.signal.aborted) throw new StageError(503, "Stage runtime closed");
    const proxyUrl = await proxies.start(target.id, target.upstreamUrl);
    if (shutdown.signal.aborted) throw new StageError(503, "Stage runtime closed");
    urls.set(target.id, proxyUrl);
    return proxyUrl;
  }

  async function stop(id: string) {
    urls.delete(id);
    await proxies.stop(id);
  }

  let closing: Promise<void> | undefined;
  return {
    store, proxies, capabilities, hostAdapter: options.hostAdapter,
    auditRunner: options.auditRunner === undefined ? runMultiPageAudit : options.auditRunner,
    signal: shutdown.signal,
    listSessions: () => store.list().map(liveUrls),
    async getSession(id: string) {
      // Persist only upstream addresses. A proxy port belongs to one process lifetime.
      const session = store.get(id);
      const opened: string[] = [];
      try {
        for (const target of session.targets) {
          if (!urls.has(target.id)) {
            await open(target);
            opened.push(target.id);
          }
        }
      } finally {
        if (opened.length) {
          const remaining = new Set(store.lookup(id)?.targets.map(target => target.id));
          await Promise.all(opened.filter(targetId => !remaining.has(targetId)).map(stop));
        }
      }
      return liveUrls(store.get(id));
    },
    async addTarget(sessionId: string, upstreamUrl: string, title: string) {
      store.get(sessionId);
      const target = { id: randomUUID(), upstreamUrl, title };
      const proxyUrl = await open(target);
      try {
        store.update(sessionId, "target.created", target.id, session => { session.targets.push(target); });
        return { ...target, proxyUrl };
      } catch (error) {
        await stop(target.id);
        throw error;
      }
    },
    async removeTarget(sessionId: string, id: string) {
      store.update(sessionId, "target.deleted", id, session => {
        if (!session.targets.some(target => target.id === id)) throw new StageError(404, "Target not found");
        session.targets = session.targets.filter(target => target.id !== id);
        session.panes = session.panes.filter(pane => pane.targetId !== id);
        const paneIds = new Set(session.panes.map(pane => pane.id));
        session.pins = session.pins.filter(pin => paneIds.has(pin.paneId));
      });
      await stop(id);
    },
    async deleteSession(id: string) {
      const session = store.get(id);
      store.delete(id);
      await Promise.all(session.targets.map(target => stop(target.id)));
    },
    dispose() {
      shutdown.abort();
      urls.clear();
      return closing ??= proxies.disposeAll();
    },
  };
}

export type StageRuntime = ReturnType<typeof createStageRuntime>;
