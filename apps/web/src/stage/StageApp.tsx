import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { CircleAlert, Crosshair, Layers, Link2, Plus, Sparkles } from "lucide-react";
import { CanvasViewport } from "./CanvasViewport.tsx";
import type { CanvasViewportHandle } from "./CanvasViewport.tsx";
import { PANE_HEADER_HEIGHT, PaneFrame } from "./PaneFrame.tsx";
import { PinOverlay, StageInspector } from "./PinOverlay.tsx";
import type { NumberedPin } from "./PinOverlay.tsx";
import { OnionSkin, REFERENCE_CARD_HEIGHT, REFERENCE_CARD_WIDTH, ReferenceCard } from "./ReferenceCard.tsx";
import { StageToolbar } from "./StageToolbar.tsx";
import {
  CANVAS_GAP,
  StageApiError,
  boundsOf,
  emptyTelemetry,
  layoutItems,
  originOf,
  parseStageLaunch,
  readPaneProbe,
  recordProbeError,
  shouldRelaySync,
  stageApi,
  subscribeStageEvents,
} from "./stage-api.ts";
import type { CanvasItemBox } from "./stage-api.ts";
import type {
  AuditState,
  DevicePreset,
  PaneTelemetry,
  PinDraft,
  StageCapabilities,
  StageLayoutMode,
  StagePane,
  StageSession,
  StageSyncMode,
} from "./stage-types.ts";

const REF_PREFIX = "ref:";
const ACCEPTED_IMAGES = new Set(["image/png", "image/jpeg", "image/webp"]);

interface LocalPrefs {
  pinRoutes: Record<string, string>;
  overflow: Record<string, boolean>;
  blur: Record<string, boolean>;
  referenceAttach: Record<string, { paneId: string; opacity: number }>;
  referencePos: Record<string, { x: number; y: number }>;
}

const emptyPrefs = (): LocalPrefs => ({
  pinRoutes: {}, overflow: {}, blur: {}, referenceAttach: {}, referencePos: {},
});

const prefsKey = (sessionId: string) => "remio.stage.prefs." + sessionId;

function loadPrefs(sessionId: string): LocalPrefs {
  try {
    return { ...emptyPrefs(), ...(JSON.parse(localStorage.getItem(prefsKey(sessionId)) ?? "{}") as Partial<LocalPrefs>) };
  } catch {
    return emptyPrefs();
  }
}

type Notice = { tone: "info" | "danger"; text: string };

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function StageApp() {
  const [capabilities, setCapabilities] = useState<StageCapabilities>();
  const [sessions, setSessions] = useState<StageSession[]>([]);
  const [session, setSession] = useState<StageSession>();
  const [booting, setBooting] = useState(true);
  const [connected, setConnected] = useState(false);
  const [prefs, setPrefs] = useState<LocalPrefs>(emptyPrefs);
  const [liveRoutes, setLiveRoutes] = useState<Record<string, string>>({});
  const [telemetry, setTelemetry] = useState<Record<string, PaneTelemetry>>({});
  const [pinMode, setPinMode] = useState(false);
  const [pinDraft, setPinDraft] = useState<PinDraft & { route: string }>();
  const [activePinId, setActivePinId] = useState<string>();
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [audit, setAudit] = useState<AuditState>({ status: "idle" });
  const [notice, setNotice] = useState<Notice>();

  const canvasRef = useRef<CanvasViewportHandle>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const selectedId = useRef<string | undefined>(undefined);
  const selection = useRef(0);
  const detailRead = useRef(0);
  const listRead = useRef(0);
  const pinModeRef = useRef(pinMode);
  pinModeRef.current = pinMode;

  const toast = useCallback((text: string, tone: Notice["tone"] = "danger") => setNotice({ text, tone }), []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 4200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const sessionId = session?.id;
  const updatePrefs = useCallback((change: (draft: LocalPrefs) => void) => {
    if (!sessionId) return;
    const next = loadPrefs(sessionId);
    change(next);
    localStorage.setItem(prefsKey(sessionId), JSON.stringify(next));
    if (selectedId.current === sessionId) setPrefs(next);
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== prefsKey(sessionId)) return;
      setPrefs(loadPrefs(sessionId));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [sessionId]);

  const clearSession = useCallback(() => {
    selection.current++;
    selectedId.current = undefined;
    sessionRef.current = undefined;
    setSession(undefined);
    setPinMode(false);
    setPinDraft(undefined);
    window.history.replaceState(null, "", "/stage");
    toast("当前会话已被删除", "info");
  }, [toast]);

  const refreshList = useCallback(async () => {
    const read = ++listRead.current;
    const list = await stageApi.listSessions();
    if (listRead.current === read) setSessions(list);
  }, []);

  const refreshSession = useCallback(async (id: string) => {
    if (selectedId.current !== id) return;
    const read = ++detailRead.current;
    try {
      const next = await stageApi.getSession(id);
      if (selectedId.current === id && detailRead.current === read) {
        const prev = sessionRef.current;
        setSession(next);
        if (prev && prev.id === next.id) {
          const prevRoutes = new Map(prev.panes.map(pane => [pane.id, pane.route]));
          setLiveRoutes(current => {
            const entries = Object.entries(current).filter(([paneId]) => {
              const updated = next.panes.find(pane => pane.id === paneId);
              return updated !== undefined && updated.route === prevRoutes.get(paneId);
            });
            return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
          });
        }
      }
    } catch (error) {
      if (selectedId.current !== id || detailRead.current !== read) return;
      if (error instanceof StageApiError && error.status === 404) clearSession();
      else throw error;
    }
  }, [clearSession]);

  const selectSession = useCallback(async (id: string) => {
    const ticket = ++selection.current;
    detailRead.current++;
    selectedId.current = id;
    try {
      const next = await stageApi.getSession(id);
      if (ticket !== selection.current) return;
      setSession(next);
      sessionRef.current = next;
      setPrefs(loadPrefs(id));
      setLiveRoutes({});
      setTelemetry({});
      setPinMode(false);
      setPinDraft(undefined);
      setActivePinId(undefined);
      setAudit({ status: "idle" });
      window.history.replaceState(null, "", "/stage/" + encodeURIComponent(id));
      requestAnimationFrame(() => canvasRef.current?.fitAll(false));
    } catch (error) {
      if (ticket !== selection.current) return;
      selectedId.current = sessionRef.current?.id;
      toast("无法打开会话：" + messageOf(error));
    }
  }, [toast]);

  // Boot: capabilities, sessions, then resolve ?session / ?thread&project / /stage/<id>.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const launch = parseStageLaunch(window.location.pathname, window.location.search);
        const [caps, list] = await Promise.all([stageApi.capabilities(), stageApi.listSessions()]);
        if (cancelled) return;
        setCapabilities(caps);
        setSessions(list);
        let id = launch.sessionId;
        if (!id && launch.threadId) {
          id = list.find(entry => entry.threadId === launch.threadId)?.id;
          if (!id) {
            const created = await stageApi.createSession({ title: "任务 " + launch.threadId.slice(0, 8), threadId: launch.threadId });
            if (cancelled) return;
            id = created.id;
            setSessions(current => [...current, created]);
          }
        }
        if (!id && list.length) id = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0].id;
        if (id && !cancelled) await selectSession(id);
      } catch (error) {
        toast("Stage 服务不可用：" + messageOf(error));
      } finally {
        if (!cancelled) setBooting(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectSession, toast]);

  // Live sync: every named SSE event refreshes the list; events for the open session refresh it (debounced).
  useEffect(() => {
    let timer = 0;
    let listTimer = 0;
    const scheduleList = () => {
      if (!listTimer) listTimer = window.setTimeout(() => {
        listTimer = 0;
        void refreshList().catch(error => toast(messageOf(error)));
      }, 200);
    };
    const scheduleDetail = () => {
      if (!timer) timer = window.setTimeout(() => {
        timer = 0;
        const id = selectedId.current;
        if (id && sessionRef.current?.id === id) void refreshSession(id).catch(error => toast(messageOf(error)));
      }, 120);
    };
    const unsubscribe = subscribeStageEvents(event => {
      scheduleList();
      if (event.sessionId !== selectedId.current) return;
      if (event.type === "session.deleted") {
        clearSession();
        return;
      }
      scheduleDetail();
    }, online => {
      setConnected(online);
      if (online) {
        scheduleList();
        scheduleDetail();
      }
    });
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(listTimer);
      unsubscribe();
    };
  }, [clearSession, refreshList, refreshSession, toast]);

  // Probe bridge: verify loopback origin and iframe source, then relay sync, collect errors and capture pins.
  useEffect(() => {
    if (!session) return;
    const targets = new Map(session.targets.map(target => [target.id, originOf(target.proxyUrl)]));
    const origins = new Map(session.panes.map(pane => [pane.id, targets.get(pane.targetId)]));
    const onMessage = (event: MessageEvent) => {
      if (selectedId.current !== session.id) return;
      const received = readPaneProbe(event, frames.current, session);
      if (!received) return;
      const { pane, message } = received;
      if (message.type === "error") {
        setTelemetry(all => ({ ...all, [pane.id]: recordProbeError(all[pane.id] ?? emptyTelemetry(), message.kind, message.status) }));
      } else if (message.type === "pin") {
        if (!pinModeRef.current) return;
        const { bbox, cssSelector, elementText, computedStyles, sourceHint } = message;
        const route = liveRoutes[pane.id] ?? pane.route ??
          routeOf(session.targets.find(t => t.id === pane.targetId)?.upstreamUrl);
        setPinDraft({ bbox, cssSelector, elementText, computedStyles, sourceHint, paneId: pane.id, route });
      } else if (shouldRelaySync(message.kind, session.syncMode)) {
        if (message.path && (message.kind === "pushState" || message.kind === "replaceState")) {
          const path = message.path;
          setLiveRoutes(Object.fromEntries(session.panes.map(p => [p.id, path])));
        }
        for (const [id, frame] of frames.current) {
          if (id === pane.id) continue;
          const origin = origins.get(id);
          if (origin) frame.contentWindow?.postMessage(message, origin);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [session, liveRoutes]);

  // Shortcut C toggles annotation mode; Escape leaves it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = event.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (event.key.toLowerCase() === "c" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && sessionRef.current) {
        setPinMode(value => !value);
        setPinDraft(undefined);
      } else if (event.key === "Escape") {
        setPinDraft(undefined);
        setPinMode(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const registerFrame = useCallback((paneId: string, frame: HTMLIFrameElement | null) => {
    if (frame) frames.current.set(paneId, frame);
    else frames.current.delete(paneId);
  }, []);

  const run = useCallback(async (task: () => Promise<unknown>, failure: string) => {
    try {
      await task();
    } catch (error) {
      toast(failure + "：" + messageOf(error));
      const id = sessionRef.current?.id;
      if (id) void refreshSession(id).catch(() => undefined);
    }
  }, [refreshSession, toast]);

  const createSession = () =>
    run(async () => {
      const created = await stageApi.createSession({ title: "Stage " + new Date().toLocaleString("zh-CN", { hour12: false }) });
      setSessions(current => [...current, created]);
      await selectSession(created.id);
    }, "新建会话失败");

  const patchSession = (patch: { layoutMode?: StageLayoutMode; syncMode?: Partial<StageSyncMode> }) => {
    const current = session;
    if (!current) return;
    setSession({ ...current, ...patch, syncMode: { ...current.syncMode, ...patch.syncMode } });
    void run(() => stageApi.updateSession(current.id, patch), "更新会话失败");
    if (patch.syncMode?.syncNavigation && current.panes.length) {
      const first = current.panes[0];
      const path = liveRoutes[first.id] ?? first.route ?? routeOf(current.targets.find(t => t.id === first.targetId)?.upstreamUrl);
      navigatePanes(current.panes, path);
    }
    if (patch.layoutMode) requestAnimationFrame(() => canvasRef.current?.fitAll());
  };

  const navigatePanes = (panes: readonly StagePane[], route: string) => {
    const current = sessionRef.current;
    if (!current || !panes.length) return;
    const next = URL.parse(route.startsWith("/") ? route : "/" + route, window.location.origin);
    if (!next || next.origin !== window.location.origin) {
      toast("请输入以 / 开头的本地页面路径");
      return;
    }
    const path = routeOf(next.href);
    for (const pane of panes) {
      const frame = frames.current.get(pane.id);
      if (frame && liveRoutes[pane.id] && liveRoutes[pane.id] !== path && routeOf(frame.src) === path) {
        // A probe may have navigated in place without changing the iframe's src attribute.
        frame.src = frame.src;
      }
    }
    const ids = new Set(panes.map(pane => pane.id));
    setLiveRoutes(prev => {
      const routes = { ...prev };
      for (const pane of panes) delete routes[pane.id];
      return routes;
    });
    setSession(prev => prev && prev.id === current.id
      ? { ...prev, panes: prev.panes.map(pane => (ids.has(pane.id) ? { ...pane, route: path } : pane)) }
      : prev);
    void run(
      () => Promise.all(panes.map(pane => stageApi.updatePane(current.id, pane.id, { route: path }))),
      "更新路由失败",
    );
  };

  const patchPane = (paneId: string, patch: Partial<Omit<StagePane, "id">>) => {
    const current = session;
    if (!current) return;
    setSession({
      ...current,
      panes: current.panes.map(pane => {
        if (pane.id === paneId) return { ...pane, ...patch };
        if (patch.isGoldenBaseline === true && pane.isGoldenBaseline) return { ...pane, isGoldenBaseline: false };
        return pane;
      }),
    });
    void run(() => stageApi.updatePane(current.id, paneId, patch), "更新画板失败");
  };

  const mountTarget = async (upstreamUrl: string) => {
    const current = session;
    if (!current) return;
    try {
      const target = await stageApi.addTarget(current.id, upstreamUrl);
      const bounds = boundsOf(paneBoxes(current.panes));
      await stageApi.createPane(current.id, {
        targetId: target.id, title: target.title || new URL(upstreamUrl).host, route: routeOf(upstreamUrl),
        viewport: { width: 1440, height: 900 },
        x: bounds ? bounds.x + bounds.width + CANVAS_GAP : 0, y: 0,
      });
      await refreshSession(current.id);
      requestAnimationFrame(() => canvasRef.current?.fitAll());
      return true;
    } catch (error) {
      toast("挂载失败：" + messageOf(error));
      return false;
    }
  };

  const addPane = (targetId: string, route: string, preset: DevicePreset) =>
    run(async () => {
      const current = session;
      if (!current) return;
      const bounds = boundsOf(paneBoxes(current.panes));
      const first = current.panes[0];
      const selectedRoute = first && current.syncMode.syncNavigation
        ? liveRoutes[first.id] ?? first.route ?? routeOf(current.targets.find(t => t.id === first.targetId)?.upstreamUrl)
        : route;
      const local = URL.parse(selectedRoute.startsWith("/") ? selectedRoute : "/" + selectedRoute, window.location.origin);
      if (!local || local.origin !== window.location.origin) throw new Error("请输入本地页面路径");
      const paneRoute = routeOf(local.href);
      await stageApi.createPane(current.id, {
        targetId, title: `${preset.label} ${paneRoute}`, route: paneRoute,
        viewport: { width: preset.width, height: preset.height },
        x: bounds ? bounds.x + bounds.width + CANVAS_GAP : 0, y: bounds?.y ?? 0,
      });
      await refreshSession(current.id);
      requestAnimationFrame(() => canvasRef.current?.fitAll());
    }, "新增画板失败");

  const uploadReferences = (files: File[]) =>
    run(async () => {
      const current = session;
      if (!current) return;
      const images = files.filter(file => ACCEPTED_IMAGES.has(file.type));
      if (images.length < files.length) toast("仅支持 PNG、JPG 与 WebP 参考图", "info");
      for (const file of images) await stageApi.uploadReference(current.id, file);
      if (images.length) {
        await refreshSession(current.id);
        requestAnimationFrame(() => canvasRef.current?.fitAll());
      }
    }, "上传参考图失败");

  const runAudit = async () => {
    const current = session;
    if (!current) return;
    setInspectorOpen(true);
    setAudit({ status: "running" });
    try {
      const baselinePaneId = current.panes.find(p => p.isGoldenBaseline === true)?.id;
      const report = await stageApi.runAudit(current.id, {
        ...(baselinePaneId ? { baselinePaneId } : {}),
        routes: Object.fromEntries(current.panes.map(p => [p.id, paneRoute(p)])),
      });
      if (selectedId.current === current.id) setAudit({ status: "ready", report, at: Date.now() });
    } catch (error) {
      if (selectedId.current !== current.id) return;
      setAudit(error instanceof StageApiError && error.status === 501
        ? { status: "unavailable", message: error.message }
        : { status: "error", message: "审计失败：" + messageOf(error) });
    }
  };

  const submitPin = async (comment: string) => {
    const current = session;
    const draft = pinDraft;
    if (!current || !draft) return;
    try {
      const { route, ...picked } = draft;
      const pin = await stageApi.createPin(current.id, { ...picked, comment });
      updatePrefs(p => void (p.pinRoutes[pin.id] = route));
      if (selectedId.current !== current.id) return;
      setPinDraft(undefined);
      setActivePinId(pin.id);
      setInspectorOpen(true);
      await refreshSession(current.id);
    } catch (error) {
      toast("保存批注失败：" + messageOf(error));
    }
  };

  const layout = session?.layoutMode ?? "canvas";
  const items = useMemo(() => {
    if (!session) return [];
    const panes = paneBoxes(session.panes);
    const bounds = boundsOf(panes);
    let nextX = bounds ? bounds.x + bounds.width + CANVAS_GAP : 0;
    const refs = session.references.map(ref => {
      const stored = prefs.referencePos[ref.id];
      const box = { id: REF_PREFIX + ref.id, x: stored?.x ?? nextX, y: stored?.y ?? bounds?.y ?? 0, width: REFERENCE_CARD_WIDTH, height: REFERENCE_CARD_HEIGHT };
      if (!stored) nextX += REFERENCE_CARD_WIDTH + CANVAS_GAP;
      return box;
    });
    return layoutItems([...panes, ...refs], layout);
  }, [session, prefs.referencePos, layout]);

  const numberedPins = useMemo<NumberedPin[]>(
    () => (session?.pins ?? []).map((pin, index) => ({ pin, index: index + 1, resolved: pin.status === "resolved" })),
    [session?.pins],
  );

  const onMoveEnd = (id: string, x: number, y: number) => {
    if (id.startsWith(REF_PREFIX)) updatePrefs(draft => void (draft.referencePos[id.slice(REF_PREFIX.length)] = { x, y }));
    else patchPane(id, { x, y });
  };

  const paneRoute = (pane: StagePane) => liveRoutes[pane.id] ?? pane.route ??
    routeOf(session?.targets.find(t => t.id === pane.targetId)?.upstreamUrl);

  const renderItem = (id: string) => {
    if (!session) return null;
    if (id.startsWith(REF_PREFIX)) {
      const ref = session.references.find(entry => REF_PREFIX + entry.id === id);
      if (!ref) return null;
      return (
        <ReferenceCard
          reference={ref}
          url={stageApi.referenceUrl(session.id, ref.id)}
          panes={session.panes}
          attachment={prefs.referenceAttach[ref.id]}
          onAttach={attachment => updatePrefs(draft => {
            if (attachment) {
              for (const [id, other] of Object.entries(draft.referenceAttach)) {
                if (id !== ref.id && other.paneId === attachment.paneId) delete draft.referenceAttach[id];
              }
              draft.referenceAttach[ref.id] = attachment;
            }
            else delete draft.referenceAttach[ref.id];
          })}
          onDelete={() => void run(async () => {
            await stageApi.deleteReference(session.id, ref.id);
            await refreshSession(session.id);
          }, "删除参考图失败")}
        />
      );
    }
    const pane = session.panes.find(entry => entry.id === id);
    if (!pane) return null;
    const target = session.targets.find(entry => entry.id === pane.targetId);
    const route = pane.route ?? routeOf(target?.upstreamUrl);
    const onion = session.references.find(ref => prefs.referenceAttach[ref.id]?.paneId === pane.id);
    const displayedRoute = paneRoute(pane);
    const panePins = numberedPins.filter(({ pin }) => pin.paneId === pane.id &&
      (!prefs.pinRoutes[pin.id] || prefs.pinRoutes[pin.id] === displayedRoute));
    return (
      <PaneFrame
        pane={pane}
        target={target}
        route={route}
        displayedRoute={displayedRoute}
        golden={pane.isGoldenBaseline === true}
        overflow={Boolean(prefs.overflow[pane.id])}
        blur={Boolean(prefs.blur[pane.id])}
        pinMode={pinMode}
        sync={session.syncMode}
        telemetry={telemetry[pane.id] ?? emptyTelemetry()}
        registerFrame={registerFrame}
        onUpdate={patch => patchPane(pane.id, patch)}
        onRoute={next => navigatePanes(session.syncMode.syncNavigation ? session.panes : [pane], next)}
        onToggleGolden={() => patchPane(pane.id, { isGoldenBaseline: !(pane.isGoldenBaseline === true) })}
        onToggleOverflow={() => updatePrefs(draft => void (draft.overflow[pane.id] = !draft.overflow[pane.id]))}
        onToggleBlur={() => updatePrefs(draft => void (draft.blur[pane.id] = !draft.blur[pane.id]))}
        onReload={() => {
          if (displayedRoute !== route) navigatePanes([pane], displayedRoute);
          setTelemetry(all => ({ ...all, [pane.id]: emptyTelemetry() }));
        }}
        onDelete={() => void run(async () => {
          await stageApi.deletePane(session.id, pane.id);
          await refreshSession(session.id);
        }, "移除画板失败")}
        overlay={
          <>
            {onion && <OnionSkin url={stageApi.referenceUrl(session.id, onion.id)} opacity={prefs.referenceAttach[onion.id]?.opacity ?? 50} />}
            <PinOverlay
              pins={panePins}
              draft={pinDraft?.paneId === pane.id && pinDraft.route === displayedRoute ? pinDraft : undefined}
              activePinId={activePinId}
              onSelect={pinId => {
                setActivePinId(pinId);
                setInspectorOpen(true);
              }}
              onSubmit={submitPin}
              onCancel={() => setPinDraft(undefined)}
            />
          </>
        }
      />
    );
  };

  const empty = booting ? null : !session ? (
    <EmptyCard icon={<Sparkles size={22} />} title="开始一个 Stage 会话" text="把本地开发中的页面挂进无限画布，多断点并排比对、批注与审计。">
      <button type="button" className="stage-btn primary" onClick={() => void createSession()}>
        <Plus size={13} />
        新建会话
      </button>
    </EmptyCard>
  ) : !session.targets.length ? (
    <EmptyCard icon={<Link2 size={22} />} title="挂载一个回环上游地址" text="在顶部输入框填写 http://127.0.0.1 或 localhost 上运行的页面地址，Stage 会通过独立代理注入探针。" />
  ) : (
    <EmptyCard icon={<Layers size={22} />} title="添加第一个画板" text="点击顶部「画板」选择路由与设备预设，同一路由可以并排多个断点。" />
  );

  return (
    <div className="stage-app" data-pin-mode={pinMode || undefined}>
      <VisionFilters />
      <StageToolbar
        capabilities={capabilities}
        sessions={sessions}
        session={session}
        connected={connected}
        pinMode={pinMode}
        inspectorOpen={inspectorOpen}
        auditRunning={audit.status === "running"}
        onSelectSession={id => void selectSession(id)}
        onCreateSession={() => void createSession()}
        onMountTarget={mountTarget}
        onAddPane={(targetId, route, preset) => void addPane(targetId, route, preset)}
        onSync={patch => patchSession({ syncMode: patch })}
        onLayout={mode => patchSession({ layoutMode: mode })}
        onTogglePin={() => {
          setPinMode(value => !value);
          setPinDraft(undefined);
        }}
        onUpload={files => void uploadReferences(files)}
        onAudit={() => void runAudit()}
        onToggleInspector={() => setInspectorOpen(value => !value)}
      />
      <div className="stage-body">
        <main className="stage-main">
          <CanvasViewport
            handleRef={canvasRef}
            items={items}
            layout={layout}
            renderItem={renderItem}
            onMoveEnd={onMoveEnd}
            onDropFiles={session ? files => void uploadReferences(files) : undefined}
            empty={empty}
          />
          {pinMode && (
            <div className="stage-mode-banner">
              <Crosshair size={13} />
              批注模式：悬停高亮元素，点击或拖拽框选落点，Esc 退出
            </div>
          )}
          {notice && (
            <div className="stage-toast" data-tone={notice.tone} role="status">
              <CircleAlert size={14} />
              {notice.text}
            </div>
          )}
        </main>
        {session && (
          <StageInspector
            open={inspectorOpen}
            pins={numberedPins}
            panes={session.panes}
            routes={Object.fromEntries(session.panes.map(pane => [pane.id, paneRoute(pane)]))}
            pinRoutes={prefs.pinRoutes}
            activePinId={activePinId}
            audit={audit}
            artifactUrl={name => stageApi.artifactUrl(session.id, name)}
            onToggle={() => setInspectorOpen(value => !value)}
            onSelectPin={setActivePinId}
            onResolvePin={(pinId, resolved) => {
              const status = resolved ? "resolved" : "open";
              setSession(prev => prev && prev.id === session.id
                ? { ...prev, pins: prev.pins.map(pin => (pin.id === pinId ? { ...pin, status } : pin)) }
                : prev);
              void run(() => stageApi.updatePin(session.id, pinId, { status }), "更新批注状态失败");
            }}
            onDeletePin={pinId => void run(async () => {
              await stageApi.deletePin(session.id, pinId);
              await refreshSession(session.id);
            }, "删除批注失败")}
            onRunAudit={() => void runAudit()}
          />
        )}
      </div>
    </div>
  );
}

function routeOf(url: string | undefined) {
  if (!url) return "/";
  const { pathname, search, hash } = new URL(url);
  return pathname + search + hash;
}

function paneBoxes(panes: readonly StagePane[]): CanvasItemBox[] {
  return panes.map(pane => ({
    id: pane.id, x: pane.x, y: pane.y, width: pane.viewport.width, height: pane.viewport.height + PANE_HEADER_HEIGHT,
  }));
}

function EmptyCard({ icon, title, text, children }: { icon: ReactNode; title: string; text: string; children?: ReactNode }) {
  return (
    <div className="stage-empty-card">
      <span className="stage-empty-icon">{icon}</span>
      <h2>{title}</h2>
      <p>{text}</p>
      {children}
    </div>
  );
}

/** SVG color-vision matrices referenced by pane filters. */
function VisionFilters() {
  const matrices: Record<string, string> = {
    protanopia: "0.567 0.433 0 0 0 0.558 0.442 0 0 0 0 0.242 0.758 0 0 0 0 0 1 0",
    deuteranopia: "0.625 0.375 0 0 0 0.7 0.3 0 0 0 0 0.3 0.7 0 0 0 0 0 1 0",
    tritanopia: "0.95 0.05 0 0 0 0 0.433 0.567 0 0 0 0.475 0.525 0 0 0 0 0 1 0",
  };
  return (
    <svg className="stage-svg-defs" aria-hidden="true" focusable="false">
      <defs>
        {Object.entries(matrices).map(([id, values]) => (
          <filter key={id} id={"stage-filter-" + id} colorInterpolationFilters="linearRGB">
            <feColorMatrix type="matrix" values={values} />
          </filter>
        ))}
      </defs>
    </svg>
  );
}
