import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Cpu, FileCode2, FolderOpen, Layers, PanelLeft, PanelRight, Plus } from 'lucide-react';
import { hitTestGate, screenToWorld, Viewport } from './canvas/hitTest';
import { renderGateSymbolPreview } from './canvas/renderer';
import { CircuitCanvas } from './components/CircuitCanvas';
import { CloudConflictModal } from './components/CloudSyncUi';
import { ComponentPalette, DragGatePayload } from './components/ComponentPalette';
import { ContextMenu, ContextMenuState } from './components/ContextMenu';
import { HdlDockPanel, HdlDockPosition } from './components/HdlDockPanel';
import { InspectorPanel } from './components/InspectorPanel';
import { LiveSubcircuitPopup } from './components/LiveSubcircuitPopup';
import {
  MemoryEditorModal,
  NetlistExportModal,
  ShortcutsModal,
  SymbolEditorModal,
  VerilogImportModal,
} from './components/Modals';
import { NewProjectModal } from './components/NewProjectModal';
import { TopBar } from './components/TopBar';
import { WatchWaveformPanel } from './components/WatchWaveformPanel';
import { GATE_CATALOG, GRID_SIZE, snapToGrid } from './core/catalog';
import {
  appendWaveformStep,
  buildPinWatchLabel,
  buildWireWatchLabel,
  getDefaultWatchPin,
  hasWatchedSignalsChanged,
  makePinWatchId,
  makeWireWatchId,
  parseStoredWatchTargets,
  pruneWatchTargets,
  sampleWatchedSignals,
  WatchTarget,
  WaveformStep,
} from './core/debug';
import { buildFeedbackIssueUrl } from './core/feedback';
import {
  createBlankLogicProject,
  NewProjectChoice,
  shouldConfirmBeforeLoadSample,
  shouldConfirmBeforeNewProject,
  shouldConfirmBeforeOpenCloudProject,
} from './core/projectLifecycle';
import { resolveOpenTabIds } from './core/tabs';
import { GateInstance, GateType, Point, ProjectDocument, Wire } from './core/types';
import { APP_VERSION } from './core/version';
import { useCloudSync } from './store/useCloudSync';
import { useProjectStore } from './store/useProjectStore';

const LEFT_SIDEBAR_MIN_W = 248;
const RIGHT_SIDEBAR_MIN_W = 272;
const SIDEBAR_MAX_W = 560;
const LEFT_SIDEBAR_STORAGE_KEY = 'schaltflow-logic:leftSidebarW';
const RIGHT_SIDEBAR_STORAGE_KEY = 'schaltflow-logic:rightSidebarW';

function getSidebarMaxWidth(minWidth: number): number {
  if (typeof window === 'undefined') return SIDEBAR_MAX_W;
  return Math.max(minWidth, Math.min(SIDEBAR_MAX_W, Math.round(window.innerWidth * 0.42)));
}

function loadSidebarWidth(key: string, minWidth: number): number {
  if (typeof window === 'undefined') return minWidth;
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= minWidth) {
      return Math.min(getSidebarMaxWidth(minWidth), Math.round(raw));
    }
  } catch {
    // ignore storage access errors
  }
  return minWidth;
}

const DragSymbolOverlay: React.FC<{
  payload: DragGatePayload;
  clientX: number;
  clientY: number;
  project: ProjectDocument;
  zoom: number;
}> = ({ payload, clientX, clientY, project, zoom }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ cssWidth: 120, cssHeight: 80 });

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const entry = GATE_CATALOG[payload.type];
    const extra = payload.subcircuitId
      ? { subcircuitId: payload.subcircuitId, displayMode: 'live' as const }
      : {};
    const label = payload.subcircuitId
      ? (project.circuits[payload.subcircuitId]?.name ?? '')
      : payload.type === 'MODULE_IN'
        ? 'IN'
        : payload.type === 'MODULE_OUT'
          ? 'OUT'
          : payload.type === 'MODULE_INOUT'
            ? 'IO'
            : '';
    const previewGate: GateInstance = {
      id: '__drag_overlay__',
      type: payload.type,
      x: 0,
      y: 0,
      rotation: 0,
      label,
      props: { ...entry.defaultProps, ...extra },
    };
    const dims = renderGateSymbolPreview(canvas, previewGate, project, zoom);
    setSize(dims);
  }, [payload, project, zoom]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'fixed',
        left: clientX - size.cssWidth / 2,
        top: clientY - size.cssHeight / 2,
        width: size.cssWidth,
        height: size.cssHeight,
        pointerEvents: 'none',
        zIndex: 999,
        filter: 'drop-shadow(0 8px 20px rgba(0,0,0,0.6))',
      }}
    />
  );
};

export const App: React.FC = () => {
  const store = useProjectStore();
  const {
    project,
    activeCircuit,
    snapshot,
    simActive,
    editLocked,
    runtimeInputs,
    manualSimRunning,
    setManualSimRunning,
    selectedGateIds,
    setSelectedGateIds,
    selectedWireIds,
    setSelectedWireIds,
  } = store;

  const viewportRef = useRef<Viewport>({ x: 40, y: 30, zoom: 1 });
  const [fitTrigger, setFitTrigger] = useState(0);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const [showVerilogModal, setShowVerilogModal] = useState(false);
  const [showNetlistModal, setShowNetlistModal] = useState(false);
  const [showSymbolModal, setShowSymbolModal] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [showConflictModal, setShowConflictModal] = useState(false);
  const [pendingReplaceAction, setPendingReplaceAction] = useState<
    | null
    | { kind: 'new_project' }
    | { kind: 'load_sample' }
    | { kind: 'open_cloud'; projectId: string; projectName?: string }
  >(null);
  const pristineBlankFpRef = useRef<string | null>(null);
  const [hdlSourceCircuitId, setHdlSourceCircuitId] = useState<string | null>(null);

  const cloudSync = useCloudSync<ProjectDocument>({
    appType: 'logic',
    project,
    projectName: project.name,
    onApplyRemoteProject: (remoteDoc) => {
      try {
        store.replaceProjectDocument(remoteDoc);
      } catch (err) {
        store.showToast(
          err instanceof Error ? err.message : 'クラウドデータの読み込みに失敗しました',
        );
      }
    },
    onNotify: store.showToast,
  });

  // Auto-open conflict modal whenever a new revision conflict is detected
  const conflictRef = useRef<string | null>(null);
  useEffect(() => {
    const c = cloudSync.syncState.conflict;
    const key = c ? `${c.projectId}:${c.serverProject.revision}` : null;
    if (key && key !== conflictRef.current) {
      conflictRef.current = key;
      setShowConflictModal(true);
    } else if (!key) {
      conflictRef.current = null;
      setShowConflictModal(false);
    }
  }, [cloudSync.syncState.conflict]);
  const [hdlDockPos, setHdlDockPos] = useState<HdlDockPosition>('bottom');
  const [hdlAutoEditTrigger, setHdlAutoEditTrigger] = useState(0);
  // 3-axis responsive detection:
  // - TOUCH_UI_QUERY: phones (portrait/landscape), iPads/tablets (portrait/landscape via pointer: coarse), or narrow viewports
  // - NARROW_WIDTH_QUERY: strictly horizontal space (<= 900px) controlling whether right-side HDL docking is available
  const TOUCH_UI_QUERY = '(max-width: 900px), (pointer: coarse), (max-height: 520px)';
  const NARROW_WIDTH_QUERY = '(max-width: 900px)';

  const [isTouchUi, setIsTouchUi] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(TOUCH_UI_QUERY).matches : false,
  );
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? !window.matchMedia(TOUCH_UI_QUERY).matches : true,
  );
  const [rightSidebarOpen, setRightSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? !window.matchMedia(TOUCH_UI_QUERY).matches : true,
  );
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(() =>
    loadSidebarWidth(LEFT_SIDEBAR_STORAGE_KEY, LEFT_SIDEBAR_MIN_W),
  );
  const [rightSidebarWidth, setRightSidebarWidth] = useState<number>(() =>
    loadSidebarWidth(RIGHT_SIDEBAR_STORAGE_KEY, RIGHT_SIDEBAR_MIN_W),
  );
  const [resizingSidebar, setResizingSidebar] = useState<'left' | 'right' | null>(null);
  const sidebarResizeRef = useRef<{
    side: 'left' | 'right';
    startX: number;
    startWidth: number;
  } | null>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);

  // Persist desktop sidebar widths when not actively dragging
  useEffect(() => {
    if (resizingSidebar) return;
    try {
      localStorage.setItem(LEFT_SIDEBAR_STORAGE_KEY, String(leftSidebarWidth));
      localStorage.setItem(RIGHT_SIDEBAR_STORAGE_KEY, String(rightSidebarWidth));
    } catch {
      // ignore storage quota errors
    }
  }, [leftSidebarWidth, rightSidebarWidth, resizingSidebar]);

  // Keep desktop sidebar widths clamped if the browser window shrinks
  useEffect(() => {
    const onResize = () => {
      const leftMax = getSidebarMaxWidth(LEFT_SIDEBAR_MIN_W);
      const rightMax = getSidebarMaxWidth(RIGHT_SIDEBAR_MIN_W);
      setLeftSidebarWidth((w) => Math.max(LEFT_SIDEBAR_MIN_W, Math.min(leftMax, w)));
      setRightSidebarWidth((w) => Math.max(RIGHT_SIDEBAR_MIN_W, Math.min(rightMax, w)));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const startSidebarResize = useCallback(
    (side: 'left' | 'right', e: React.MouseEvent) => {
      if (isTouchUi) return;
      e.preventDefault();
      sidebarResizeRef.current = {
        side,
        startX: e.clientX,
        startWidth: side === 'left' ? leftSidebarWidth : rightSidebarWidth,
      };
      setResizingSidebar(side);
    },
    [isTouchUi, leftSidebarWidth, rightSidebarWidth],
  );

  const resetSidebarWidth = useCallback((side: 'left' | 'right') => {
    if (side === 'left') setLeftSidebarWidth(LEFT_SIDEBAR_MIN_W);
    else setRightSidebarWidth(RIGHT_SIDEBAR_MIN_W);
  }, []);

  useEffect(() => {
    if (!resizingSidebar) return;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (e: MouseEvent) => {
      const drag = sidebarResizeRef.current;
      if (!drag) return;
      const minW = drag.side === 'left' ? LEFT_SIDEBAR_MIN_W : RIGHT_SIDEBAR_MIN_W;
      const maxW = getSidebarMaxWidth(minW);
      const delta = drag.side === 'left' ? e.clientX - drag.startX : drag.startX - e.clientX;
      const next = Math.max(minW, Math.min(maxW, Math.round(drag.startWidth + delta)));
      if (drag.side === 'left') setLeftSidebarWidth(next);
      else setRightSidebarWidth(next);
    };

    const onUp = () => {
      sidebarResizeRef.current = null;
      setResizingSidebar(null);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [resizingSidebar]);

  // Track touch/tablet UI vs narrow width independently so iPad landscape keeps touch drawers AND right-side HDL docking
  useEffect(() => {
    const touchMq = window.matchMedia(TOUCH_UI_QUERY);
    const narrowMq = window.matchMedia(NARROW_WIDTH_QUERY);
    const onTouchChange = (e: MediaQueryListEvent) => {
      setIsTouchUi(e.matches);
      if (e.matches) {
        setLeftSidebarOpen(false);
        setRightSidebarOpen(false);
      } else {
        setLeftSidebarOpen(true);
        setRightSidebarOpen(true);
      }
    };
    const onNarrowChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setHdlDockPos('bottom');
      }
    };
    touchMq.addEventListener('change', onTouchChange);
    narrowMq.addEventListener('change', onNarrowChange);
    return () => {
      touchMq.removeEventListener('change', onTouchChange);
      narrowMq.removeEventListener('change', onNarrowChange);
    };
  }, []);

  const toggleLeftSidebar = useCallback(() => {
    setLeftSidebarOpen((open) => {
      const next = !open;
      if (next && isTouchUi) setRightSidebarOpen(false);
      return next;
    });
  }, [isTouchUi]);

  const toggleRightSidebar = useCallback(() => {
    setRightSidebarOpen((open) => {
      const next = !open;
      if (next && isTouchUi) setLeftSidebarOpen(false);
      return next;
    });
  }, [isTouchUi]);

  const handleNewHdlCircuit = useCallback(() => {
    if (editLocked) {
      store.showToast('実行モード中は新規モジュールを作成できません（「編集に戻る」で編集再開）');
      return;
    }
    const nonStubCount = Object.values(project.circuits).filter((c) => !c.isStub).length + 1;
    const raw = window.prompt(
      '新規 HDL モジュール名（英数字・アンダースコア）:',
      `hdl_mod_${nonStubCount}`,
    );
    if (raw === null) return;
    const cid = store.createNewHdlCircuit(raw);
    if (cid) {
      setHdlSourceCircuitId(cid);
      setHdlAutoEditTrigger((n) => n + 1);
    }
  }, [editLocked, project.circuits, store]);

  const handleOpenVerilogImport = useCallback(() => {
    if (editLocked) {
      store.showToast('実行モード中は HDL を読み込めません（「編集に戻る」で編集再開）');
      return;
    }
    setShowVerilogModal(true);
  }, [editLocked, store]);
  const WATCH_STORAGE_KEY = 'schaltflow-logic:watchTargets';
  const [livePopupPath, setLivePopupPath] = useState<string[] | null>(null);
  const [showWatchPanel, setShowWatchPanel] = useState(false);
  const [watchTargets, setWatchTargets] = useState<WatchTarget[]>(() => {
    try {
      return pruneWatchTargets(
        parseStoredWatchTargets(localStorage.getItem(WATCH_STORAGE_KEY)),
        project,
      );
    } catch {
      return [];
    }
  });
  const [waveHistoryByCircuit, setWaveHistoryByCircuit] = useState<Record<string, WaveformStep[]>>(
    {},
  );
  const [watchRecording, setWatchRecording] = useState(true);

  // Prune watch targets if referenced circuits/wires/gates are removed or another project is loaded
  useEffect(() => {
    setWatchTargets((prev) => {
      const pruned = pruneWatchTargets(prev, project);
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [project]);

  // Persist watch list to localStorage so watched signals and their order survive browser reloads
  useEffect(() => {
    try {
      localStorage.setItem(WATCH_STORAGE_KEY, JSON.stringify(watchTargets));
    } catch {
      // ignore storage quota errors
    }
  }, [watchTargets]);
  const [memoryGateId, setMemoryGateId] = useState<string | null>(null);
  const [draggingGate, setDraggingGate] = useState<DragGatePayload | null>(null);
  const [dragCursor, setDragCursor] = useState<{ x: number; y: number } | null>(null);
  const [dragOverCanvas, setDragOverCanvas] = useState(false);

  // Follow active tab changes in the docked HDL panel and close stale live popup on tab switch
  const activeCircuitId = activeCircuit?.id ?? '';
  const prevActiveCircuitIdRef = useRef<string>(activeCircuitId);
  useEffect(() => {
    if (prevActiveCircuitIdRef.current !== activeCircuitId) {
      prevActiveCircuitIdRef.current = activeCircuitId;
      setLivePopupPath(null);
      setContextMenu(null);
      if (
        hdlSourceCircuitId !== null &&
        activeCircuit &&
        (activeCircuit.hdlSource || activeCircuit.hdlFileSource)
      ) {
        setHdlSourceCircuitId(activeCircuit.id);
      }
    }
  }, [activeCircuitId, activeCircuit, hdlSourceCircuitId]);

  const activeWatchTargets = activeCircuit
    ? watchTargets.filter((t) => t.circuitId === activeCircuit.id)
    : [];
  const activeWaveHistory = activeCircuit ? (waveHistoryByCircuit[activeCircuit.id] ?? []) : [];

  // Auto-record waveform step whenever any watched signal on the active circuit changes
  useEffect(() => {
    if (!activeCircuit || !simActive || !watchRecording || !snapshot) return;
    if (activeWatchTargets.length === 0) return;
    const sampled = sampleWatchedSignals(watchTargets, activeCircuit, project, snapshot);
    setWaveHistoryByCircuit((prev) => {
      const curList = prev[activeCircuit.id] ?? [];
      const lastStep = curList[curList.length - 1];
      if (!hasWatchedSignalsChanged(lastStep, sampled, watchTargets, activeCircuit.id)) {
        return prev;
      }
      return {
        ...prev,
        [activeCircuit.id]: appendWaveformStep(curList, sampled),
      };
    });
  }, [
    snapshot,
    simActive,
    watchRecording,
    watchTargets,
    activeCircuit,
    project,
    activeWatchTargets.length,
  ]);

  const isWireWatched = useCallback(
    (wireId: string) => {
      if (!activeCircuit) return false;
      const id = makeWireWatchId(activeCircuit.id, wireId);
      return watchTargets.some((t) => t.id === id);
    },
    [activeCircuit, watchTargets],
  );

  const isGateWatched = useCallback(
    (gate: GateInstance) => {
      if (!activeCircuit) return false;
      const dp = getDefaultWatchPin(gate, project);
      if (!dp) return false;
      const id = makePinWatchId(activeCircuit.id, gate.id, dp.pinId);
      return watchTargets.some((t) => t.id === id);
    },
    [activeCircuit, project, watchTargets],
  );

  const handleToggleWatchWire = useCallback(
    (wire: Wire) => {
      if (!activeCircuit) return;
      const id = makeWireWatchId(activeCircuit.id, wire.id);
      setWatchTargets((prev) => {
        if (prev.some((t) => t.id === id)) {
          return prev.filter((t) => t.id !== id);
        }
        const label = buildWireWatchLabel(wire, activeCircuit);
        return [
          ...prev,
          { id, circuitId: activeCircuit.id, kind: 'wire', wireId: wire.id, label, radix: 'auto' },
        ];
      });
      setShowWatchPanel(true);
    },
    [activeCircuit],
  );

  const handleToggleWatchGate = useCallback(
    (gate: GateInstance) => {
      if (!activeCircuit) return;
      const dp = getDefaultWatchPin(gate, project);
      if (!dp) {
        store.showToast('このパーツには監視可能な端子がありません');
        return;
      }
      const id = makePinWatchId(activeCircuit.id, gate.id, dp.pinId);
      setWatchTargets((prev) => {
        if (prev.some((t) => t.id === id)) {
          return prev.filter((t) => t.id !== id);
        }
        const label = buildPinWatchLabel(gate, dp.pinId, dp.pinName);
        return [
          ...prev,
          {
            id,
            circuitId: activeCircuit.id,
            kind: 'pin',
            gateId: gate.id,
            pinId: dp.pinId,
            label,
            radix: 'auto',
          },
        ];
      });
      setShowWatchPanel(true);
    },
    [activeCircuit, project, store],
  );

  const handleAddAllCircuitPortsToWatch = useCallback(() => {
    if (!activeCircuit) return;
    const portTypes = new Set([
      'MODULE_IN',
      'MODULE_OUT',
      'MODULE_INOUT',
      'TOGGLE',
      'CLOCK',
      'LED',
      'NUM_DISPLAY',
    ]);
    setWatchTargets((prev) => {
      const existing = new Set(prev.map((t) => t.id));
      const added: WatchTarget[] = [];
      for (const g of activeCircuit.gates) {
        if (!portTypes.has(g.type)) continue;
        const dp = getDefaultWatchPin(g, project);
        if (!dp) continue;
        const id = makePinWatchId(activeCircuit.id, g.id, dp.pinId);
        if (existing.has(id)) continue;
        existing.add(id);
        added.push({
          id,
          circuitId: activeCircuit.id,
          kind: 'pin',
          gateId: g.id,
          pinId: dp.pinId,
          label: buildPinWatchLabel(g, dp.pinId, dp.pinName),
          radix: 'auto',
        });
      }
      return added.length > 0 ? [...prev, ...added] : prev;
    });
  }, [activeCircuit, project]);

  const handleManualWatchSample = useCallback(() => {
    if (!activeCircuit || !simActive || !snapshot) return;
    const sampled = sampleWatchedSignals(watchTargets, activeCircuit, project, snapshot);
    setWaveHistoryByCircuit((prev) => ({
      ...prev,
      [activeCircuit.id]: appendWaveformStep(prev[activeCircuit.id] ?? [], sampled),
    }));
  }, [simActive, snapshot, watchTargets, activeCircuit, project]);

  const handleReorderWatchTarget = useCallback(
    (targetId: string, dir: -1 | 1) => {
      if (!activeCircuit) return;
      setWatchTargets((prev) => {
        const curIds = prev.filter((t) => t.circuitId === activeCircuit.id).map((t) => t.id);
        const pos = curIds.indexOf(targetId);
        const swapPos = pos + dir;
        if (pos === -1 || swapPos < 0 || swapPos >= curIds.length) return prev;
        const idxA = prev.findIndex((t) => t.id === curIds[pos]);
        const idxB = prev.findIndex((t) => t.id === curIds[swapPos]);
        const next = prev.slice();
        const tmp = next[idxA];
        next[idxA] = next[idxB];
        next[idxB] = tmp;
        return next;
      });
    },
    [activeCircuit],
  );

  const handleEndDragGate = useCallback(() => {
    setDraggingGate(null);
    setDragCursor(null);
    setDragOverCanvas(false);
  }, []);

  const quickEditWireLabel = useCallback(
    (wire: Wire) => {
      const next = window.prompt(
        'ワイヤーのネットラベルを入力 (空欄で解除 / ~{信号名} で上線表示):',
        wire.netLabel ?? '',
      );
      if (next !== null) {
        store.updateWire(wire.id, { netLabel: next.trim() || undefined });
      }
    },
    [store],
  );

  const quickEditGateLabel = useCallback(
    (gate: GateInstance) => {
      const next = window.prompt('パーツのラベル名を入力:', gate.label);
      if (next !== null) {
        store.updateGate(gate.id, { label: next.trim() });
      }
    },
    [store],
  );

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (mod && key === 'z' && !e.shiftKey) {
        e.preventDefault();
        store.undo();
      } else if ((mod && key === 'y') || (mod && e.shiftKey && key === 'z')) {
        e.preventDefault();
        store.redo();
      } else if (mod && key === 'c') {
        e.preventDefault();
        store.copySelection();
      } else if (mod && key === 'v') {
        e.preventDefault();
        store.pasteClipboard();
      } else if (mod && key === 'd') {
        e.preventDefault();
        store.duplicateSelection();
      } else if (mod && key === 'a') {
        e.preventDefault();
        store.selectAll();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        store.deleteSelection();
      } else if (!mod && key === 'r') {
        e.preventDefault();
        store.rotateSelectedGates();
      } else if (!mod && key === 'g') {
        e.preventDefault();
        store.updateSettings({
          routeMode: project.settings.routeMode === 'grid' ? 'free' : 'grid',
        });
      } else if (!mod && key === 'f') {
        e.preventDefault();
        setFitTrigger((t) => t + 1);
      } else if (!mod && key === 'l' && activeCircuit && selectedWireIds.size === 1) {
        e.preventDefault();
        const wid = Array.from(selectedWireIds)[0];
        const w = activeCircuit.wires.find((x) => x.id === wid);
        if (w) quickEditWireLabel(w);
      } else if (!mod && key === 's') {
        e.preventDefault();
        store.stepSimulation();
      } else if (e.key === '?') {
        e.preventDefault();
        setShowShortcutsModal((v) => !v);
      } else if (e.key === 'Escape') {
        setContextMenu(null);
        setLivePopupPath(null);
        setSelectedGateIds(new Set());
        setSelectedWireIds(new Set());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    store,
    project.settings.routeMode,
    selectedWireIds,
    activeCircuit,
    quickEditWireLabel,
    setSelectedGateIds,
    setSelectedWireIds,
  ]);

  const quickAddCascadeRef = useRef<{
    circuitId: string;
    baseX: number;
    baseY: number;
    step: number;
  }>({ circuitId: '', baseX: NaN, baseY: NaN, step: 0 });

  const handleQuickAddGate = (type: GateType, subcircuitId?: string) => {
    if (!activeCircuit) {
      store.showToast('パーツを配置するには回路タブを開くか新規モジュールを作成してください');
      return;
    }
    const vp = viewportRef.current;
    const rect = canvasHostRef.current?.getBoundingClientRect();
    const screenCx = rect ? rect.width * 0.5 : window.innerWidth * 0.45;
    const screenCy = rect ? rect.height * 0.48 : window.innerHeight * 0.45;
    const gs = project.settings.gridSize || GRID_SIZE;
    const baseX = snapToGrid((screenCx - vp.x) / vp.zoom, gs);
    const baseY = snapToGrid((screenCy - vp.y) / vp.zoom, gs);

    const prev = quickAddCascadeRef.current;
    let step =
      prev.circuitId === activeCircuit.id && prev.baseX === baseX && prev.baseY === baseY
        ? prev.step
        : 0;

    // Step down-right by 1 grid dot per consecutive placement, skipping any already-occupied exact slot
    let spawnX = baseX + step * gs;
    let spawnY = baseY + step * gs;
    for (let attempt = 0; attempt < 64; attempt++) {
      const candX = baseX + step * gs;
      const candY = baseY + step * gs;
      const occupied = activeCircuit.gates.some(
        (g) => Math.abs(g.x - candX) < gs * 0.5 && Math.abs(g.y - candY) < gs * 0.5,
      );
      if (!occupied) {
        spawnX = candX;
        spawnY = candY;
        break;
      }
      step++;
      spawnX = baseX + step * gs;
      spawnY = baseY + step * gs;
    }
    quickAddCascadeRef.current = {
      circuitId: activeCircuit.id,
      baseX,
      baseY,
      step: step + 1,
    };

    const extra = subcircuitId ? { subcircuitId, displayMode: 'live' as const } : undefined;
    const label = subcircuitId ? project.circuits[subcircuitId]?.name : undefined;
    store.addGate(type, spawnX, spawnY, extra, label);
    // On touch/mobile tap-add, keep the left sidebar open per UX design and give clear feedback
    if (isTouchUi) {
      const displayName = subcircuitId
        ? (project.circuits[subcircuitId]?.name ?? 'モジュール')
        : GATE_CATALOG[type].name;
      store.showToast(`${displayName} をキャンバスへ配置しました`);
    }
  };

  const handleTouchDropGate = useCallback(
    (payload: DragGatePayload, clientX: number, clientY: number) => {
      if (!activeCircuit) return;
      const host = canvasHostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return;
      }
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const worldPt = screenToWorld({ x: sx, y: sy }, viewportRef.current);
      const hit = hitTestGate(worldPt, activeCircuit, project);
      if (hit && (hit.type !== payload.type || hit.props.subcircuitId !== payload.subcircuitId)) {
        store.replaceGate(hit.id, payload.type, payload.subcircuitId);
      } else {
        const extra = payload.subcircuitId
          ? { subcircuitId: payload.subcircuitId, displayMode: 'live' as const }
          : undefined;
        const label = payload.subcircuitId
          ? project.circuits[payload.subcircuitId]?.name
          : undefined;
        store.addGate(payload.type, worldPt.x, worldPt.y, extra, label);
      }
    },
    [activeCircuit, project, store],
  );

  const handleAddGateAt = (type: GateType, x: number, y: number, subcircuitId?: string) => {
    const extra = subcircuitId ? { subcircuitId, displayMode: 'live' as const } : undefined;
    const label = subcircuitId ? project.circuits[subcircuitId]?.name : undefined;
    store.addGate(type, x, y, extra, label);
  };

  const handleSaveProject = () => {
    const json = store.exportProjectJson();
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.name.replace(/\s+/g, '_') || 'project'}.sflogic.json`;
    a.click();
    URL.revokeObjectURL(url);
    store.showToast('プロジェクトを .sflogic.json として保存しました');
  };

  const resetToBlankProject = useCallback(
    (toastMsg = '新規プロジェクトを作成しました') => {
      const blank = createBlankLogicProject(project.settings);
      pristineBlankFpRef.current = JSON.stringify(blank);
      cloudSync.detachToLocal();
      setHdlSourceCircuitId(null);
      store.replaceProjectDocument(blank);
      setPendingReplaceAction(null);
      store.showToast(toastMsg);
    },
    [cloudSync, project.settings, store],
  );

  const applySampleProject = useCallback(
    (toastMsg?: string) => {
      pristineBlankFpRef.current = null;
      cloudSync.detachToLocal();
      setHdlSourceCircuitId(null);
      store.loadSampleProject();
      setPendingReplaceAction(null);
      if (toastMsg) store.showToast(toastMsg);
    },
    [cloudSync, store],
  );

  const handleRequestNewProject = () => {
    const isPristineBlank =
      pristineBlankFpRef.current !== null && JSON.stringify(project) === pristineBlankFpRef.current;
    const needConfirm = shouldConfirmBeforeNewProject({
      syncStatus: cloudSync.syncState.status,
      linkedProjectId: cloudSync.syncState.projectId,
      isPristineBlank,
    });
    if (!needConfirm) {
      resetToBlankProject();
      return;
    }
    setPendingReplaceAction({ kind: 'new_project' });
  };

  const handleRequestLoadSample = () => {
    const openTabCount = resolveOpenTabIds(project).length;
    if (!shouldConfirmBeforeLoadSample(openTabCount)) {
      applySampleProject();
      return;
    }
    setPendingReplaceAction({ kind: 'load_sample' });
  };

  const handleRequestOpenCloudProject = (projectId: string) => {
    const isPristineBlank =
      pristineBlankFpRef.current !== null && JSON.stringify(project) === pristineBlankFpRef.current;
    const needConfirm = shouldConfirmBeforeOpenCloudProject({
      targetProjectId: projectId,
      syncStatus: cloudSync.syncState.status,
      linkedProjectId: cloudSync.syncState.projectId,
      isPristineBlank,
    });
    if (!needConfirm) {
      void cloudSync.openCloudProject(projectId);
      return;
    }
    const targetName = cloudSync.cloudProjects.find((p) => p.id === projectId)?.name;
    setPendingReplaceAction({ kind: 'open_cloud', projectId, projectName: targetName });
  };

  const handleReplaceChoice = async (choice: NewProjectChoice) => {
    const action = pendingReplaceAction;
    if (choice === 'cancel' || !action) {
      setPendingReplaceAction(null);
      return;
    }
    const execute = async (msg: string) => {
      if (action.kind === 'load_sample') {
        applySampleProject(msg);
      } else if (action.kind === 'open_cloud') {
        pristineBlankFpRef.current = null;
        setPendingReplaceAction(null);
        await cloudSync.openCloudProject(action.projectId);
        if (msg) store.showToast(msg);
      } else {
        resetToBlankProject(msg);
      }
    };
    const doneLabel =
      action.kind === 'load_sample'
        ? 'サンプルを読み込みました'
        : action.kind === 'open_cloud'
          ? `クラウドプロジェクト「${action.projectName ?? ''}」を開きました`
          : '新規プロジェクトを作成しました';
    if (choice === 'save_cloud') {
      const saved = await cloudSync.saveToCloudNow();
      if (saved) {
        await execute(`クラウドへ保存し、${doneLabel}`);
      }
      return;
    }
    if (choice === 'save_local') {
      handleSaveProject();
      await execute(`ローカルへ保存し、${doneLabel}`);
      return;
    }
    await execute(
      action.kind === 'load_sample'
        ? '前のタブを閉じてサンプルを読み込みました'
        : action.kind === 'open_cloud'
          ? ''
          : '前のプロジェクトを破棄し、新規プロジェクトを作成しました',
    );
  };

  const handleLoadProjectFile = (file: File) => {
    void file.text().then((txt) => {
      try {
        cloudSync.detachToLocal();
        store.loadProjectJson(txt);
      } catch (err) {
        store.showToast(err instanceof Error ? err.message : 'ファイル読み込みに失敗しました');
      }
    });
  };

  const handleImportModuleFile = (file: File) => {
    void file.text().then((txt) => {
      try {
        store.importExternalModuleFile(txt, file.name);
      } catch (err) {
        store.showToast(err instanceof Error ? err.message : 'モジュール読み込みに失敗しました');
      }
    });
  };

  const memoryGate =
    activeCircuit && memoryGateId
      ? (activeCircuit.gates.find((g) => g.id === memoryGateId) ?? null)
      : null;

  const availableModules = Object.values(project.circuits).filter((c) => !c.isStub);

  return (
    <div
      className={`app-shell ${isTouchUi ? 'touch-ui' : ''}`}
      onDragOver={(e) => {
        if (draggingGate) {
          setDragCursor({ x: e.clientX, y: e.clientY });
        }
      }}
    >
      <TopBar
        project={project}
        simActive={simActive}
        manualSimRunning={manualSimRunning}
        editLocked={editLocked}
        canUndo={store.canUndo}
        canRedo={store.canRedo}
        onRenameProject={store.renameProject}
        onRenameCircuit={store.renameCircuit}
        onSelectCircuit={store.setActiveCircuit}
        onNewCircuit={() => store.createNewCircuit()}
        onNewHdlCircuit={handleNewHdlCircuit}
        onCloseTab={store.closeCircuitTab}
        onReorderTabs={store.reorderCircuitTabs}
        onUndo={store.undo}
        onRedo={store.redo}
        onToggleSimMode={() => {
          const next = project.settings.simMode === 'realtime' ? 'manual' : 'realtime';
          store.updateSettings({ simMode: next });
          if (next === 'manual') setManualSimRunning(false);
        }}
        onToggleManualRun={() => setManualSimRunning((v) => !v)}
        onToggleClock={() => store.updateSettings({ clockRunning: !project.settings.clockRunning })}
        onStepClock={store.stepSimulation}
        onChangeClockHz={(hz) => store.updateSettings({ clockHz: hz })}
        onResetSeq={store.resetSequentialState}
        onToggleRouteMode={() =>
          store.updateSettings({
            routeMode: project.settings.routeMode === 'grid' ? 'free' : 'grid',
          })
        }
        onChangeGlobalDisplay={(mode) => store.updateSettings({ globalSubcircuitDisplay: mode })}
        onNewProject={handleRequestNewProject}
        onSaveProject={handleSaveProject}
        onLoadProjectFile={handleLoadProjectFile}
        onImportModuleFile={handleImportModuleFile}
        onNotifyEditLocked={(actionLabel) =>
          store.showToast(`実行モード中は${actionLabel}できません（「編集に戻る」で編集再開）`)
        }
        onOpenVerilogImport={handleOpenVerilogImport}
        onOpenNetlistExport={() => setShowNetlistModal(true)}
        onOpenSymbolEditor={() => setShowSymbolModal(true)}
        onOpenHdlSource={(cid) => setHdlSourceCircuitId((cur) => (cur === cid ? null : cid))}
        watchPanelOpen={showWatchPanel}
        watchCount={activeWatchTargets.length}
        onToggleWatchPanel={() => setShowWatchPanel((v) => !v)}
        onOpenShortcuts={() => setShowShortcutsModal(true)}
        onOpenFeedback={() => {
          const isStandalone =
            window.matchMedia('(display-mode: standalone)').matches ||
            Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
          const url = buildFeedbackIssueUrl(APP_VERSION.full, {
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio,
            isTouchUi,
            coarsePointer: window.matchMedia('(pointer: coarse)').matches,
            maxTouchPoints: navigator.maxTouchPoints ?? 0,
            isStandalone,
            inputMode: project.settings.inputMode ?? 'auto',
            userAgent: navigator.userAgent,
            settingsSummary: `sim=${project.settings.simMode}, route=${project.settings.routeMode}`,
          });
          window.open(url, '_blank', 'noopener,noreferrer');
        }}
        onLoadSample={handleRequestLoadSample}
        cloudSync={{
          authChecked: cloudSync.authChecked,
          user: cloudSync.user,
          quota: cloudSync.quota,
          syncState: cloudSync.syncState,
          cloudProjects: cloudSync.cloudProjects,
          loadingCloudList: cloudSync.loadingCloudList,
          busyAction: cloudSync.busyAction,
          onRefreshCloudProjects: () => void cloudSync.refreshCloudProjects(),
          onSaveToCloudNow: () => void cloudSync.saveToCloudNow(),
          onSaveAsNewCloudProject: () => void cloudSync.saveAsNewCloudProject(),
          onOpenCloudProject: (id) => handleRequestOpenCloudProject(id),
          onOpenConflictModal: () => setShowConflictModal(true),
          onSignOut: () => void cloudSync.signOut(),
        }}
      />

      <main className="workspace-main">
        {isTouchUi && (leftSidebarOpen || rightSidebarOpen) && (
          <div
            className="mobile-drawer-backdrop"
            onClick={() => {
              setLeftSidebarOpen(false);
              setRightSidebarOpen(false);
            }}
          />
        )}

        <div
          className={`sidebar-slot sidebar-left ${leftSidebarOpen ? 'open' : 'closed'} ${
            resizingSidebar === 'left' ? 'is-resizing' : ''
          }`}
          style={{ '--left-sidebar-w': `${leftSidebarWidth}px` } as React.CSSProperties}
        >
          <ComponentPalette
            project={project}
            editLocked={editLocked}
            isMobile={isTouchUi}
            onCloseSidebar={() => setLeftSidebarOpen(false)}
            onQuickAddGate={handleQuickAddGate}
            onDragStartGate={(payload, cx, cy) => {
              setDraggingGate(payload);
              setDragCursor({ x: cx, y: cy });
              setDragOverCanvas(false);
              // On touch/mobile UI, dragging a component out of the left catalog auto-closes the drawer!
              if (isTouchUi) setLeftSidebarOpen(false);
            }}
            onDragMoveGate={(cx, cy) => setDragCursor({ x: cx, y: cy })}
            onTouchDropGate={handleTouchDropGate}
            onDragEndGate={handleEndDragGate}
            onOpenCircuit={store.setActiveCircuit}
            onRenameModule={store.renameCircuit}
            onOpenHdlSource={(cid) => setHdlSourceCircuitId(cid)}
            onDeleteModule={(cid) => {
              if (hdlSourceCircuitId === cid) setHdlSourceCircuitId(null);
              store.removeCustomModule(cid);
            }}
            onDeleteHdlProject={(pid) => {
              const b = project.hdlProjects?.[pid];
              if (b && hdlSourceCircuitId && b.moduleCircuitIds.includes(hdlSourceCircuitId)) {
                setHdlSourceCircuitId(null);
              }
              store.deleteHdlProject(pid);
            }}
            onSetHdlTopModule={store.setHdlProjectTopModule}
            onReorderCustomModules={store.reorderCustomModules}
            onReorderHdlProjects={store.reorderHdlProjects}
          />
        </div>

        {!isTouchUi && leftSidebarOpen && (
          <div
            className={`sidebar-resize-handle sidebar-resize-left ${
              resizingSidebar === 'left' ? 'active' : ''
            }`}
            onMouseDown={(e) => startSidebarResize('left', e)}
            onDoubleClick={() => resetSidebarWidth('left')}
            title="ドラッグでパーツパレット幅を変更（ダブルクリックで最小幅に戻す）"
            role="separator"
            aria-orientation="vertical"
            aria-label="パーツパレットの幅を変更"
          />
        )}

        <div className={`workspace-center ${hdlDockPos === 'right' ? 'dock-row' : 'dock-col'}`}>
          <div ref={canvasHostRef} className="workspace-canvas-col">
            <button
              className={`icon-btn canvas-floating-toggle canvas-floating-left ${leftSidebarOpen ? 'is-hidden' : 'is-visible'}`}
              onClick={toggleLeftSidebar}
              title="左パーツパレットを表示"
              aria-label="コンポーネントを開く"
              tabIndex={leftSidebarOpen ? -1 : 0}
            >
              <PanelLeft size={15} />
              <span>コンポーネントを開く</span>
            </button>
            <button
              className={`icon-btn canvas-floating-toggle canvas-floating-right ${rightSidebarOpen ? 'is-hidden' : 'is-visible'}`}
              onClick={toggleRightSidebar}
              title="右インスペクタを表示"
              aria-label="インスペクタを開く"
              tabIndex={rightSidebarOpen ? -1 : 0}
            >
              <span>インスペクタを開く</span>
              <PanelRight size={15} />
            </button>
            {activeCircuit ? (
              <>
                <CircuitCanvas
                  project={project}
                  circuit={activeCircuit}
                  snapshot={snapshot}
                  simActive={simActive}
                  editLocked={editLocked}
                  runtimeInputs={runtimeInputs}
                  selectedGateIds={selectedGateIds}
                  selectedWireIds={selectedWireIds}
                  onSelect={(g, w) => {
                    setSelectedGateIds(g);
                    setSelectedWireIds(w);
                  }}
                  onAddGateAt={handleAddGateAt}
                  onReplaceGate={store.replaceGate}
                  onMoveGates={store.moveGates}
                  onAddWire={store.addWire}
                  onExtendFloatingWire={store.extendFloatingWire}
                  onUpdateWirePoints={store.updateWirePoints}
                  onInteractGate={store.interactGateClick}
                  onButtonPress={store.setButtonPressed}
                  onOpenSubcircuit={store.setActiveCircuit}
                  onOpenLiveSubcircuitPopup={(gid) => setLivePopupPath([gid])}
                  onQuickEditWireLabel={quickEditWireLabel}
                  onOpenContextMenu={setContextMenu}
                  onChangeInputMode={(mode) => store.updateSettings({ inputMode: mode })}
                  draggingGate={draggingGate}
                  dragCursor={dragCursor}
                  onDragOverCanvasChange={setDragOverCanvas}
                  onDropComplete={handleEndDragGate}
                  viewportRef={viewportRef}
                  fitTrigger={fitTrigger}
                />

                {showWatchPanel && (
                  <WatchWaveformPanel
                    circuit={activeCircuit}
                    project={project}
                    snapshot={snapshot}
                    simActive={simActive}
                    targets={watchTargets}
                    history={activeWaveHistory}
                    recording={watchRecording}
                    onToggleRecording={() => setWatchRecording((v) => !v)}
                    onManualSample={handleManualWatchSample}
                    onClearHistory={() =>
                      setWaveHistoryByCircuit((prev) => ({ ...prev, [activeCircuit.id]: [] }))
                    }
                    onAddTarget={(target) =>
                      setWatchTargets((prev) =>
                        prev.some((t) => t.id === target.id) ? prev : [...prev, target],
                      )
                    }
                    onAddAllCircuitPorts={handleAddAllCircuitPortsToWatch}
                    onRemoveTarget={(tid) =>
                      setWatchTargets((prev) => prev.filter((t) => t.id !== tid))
                    }
                    onUpdateTarget={(tid, patch) =>
                      setWatchTargets((prev) =>
                        prev.map((t) => (t.id === tid ? { ...t, ...patch } : t)),
                      )
                    }
                    onReorderTarget={handleReorderWatchTarget}
                    onClose={() => setShowWatchPanel(false)}
                  />
                )}
              </>
            ) : (
              <div className="empty-workspace">
                <div className="empty-workspace-card">
                  <div className="empty-workspace-icon">
                    <Cpu size={28} className="accent-green" />
                  </div>
                  <h2 className="empty-workspace-title">開いている回路タブがありません</h2>
                  <p className="empty-workspace-desc">
                    モジュール定義は左パレットに保持されています。新しく作成するか、既存のモジュールを開いて作業を再開できます。
                  </p>
                  <div className="empty-workspace-actions">
                    <button
                      className="pill-btn active-green"
                      onClick={() => store.createNewCircuit()}
                    >
                      <Plus size={14} />
                      <span>新規モジュール</span>
                    </button>
                    <button className="pill-btn active-blue" onClick={handleNewHdlCircuit}>
                      <FileCode2 size={14} />
                      <span>新規HDL</span>
                    </button>
                    <button className="pill-btn" onClick={handleOpenVerilogImport}>
                      <FolderOpen size={14} />
                      <span>HDL読込</span>
                    </button>
                  </div>
                  {availableModules.length > 0 && (
                    <div className="empty-workspace-modules">
                      <div className="empty-workspace-sub">
                        <Layers size={12} />
                        <span>プロジェクト内のモジュールを開く ({availableModules.length})</span>
                      </div>
                      <div className="empty-module-chips">
                        {availableModules.slice(0, 10).map((c) => (
                          <button
                            key={c.id}
                            className="empty-module-chip"
                            onClick={() => store.setActiveCircuit(c.id)}
                          >
                            <span className="tab-dot" />
                            <span>{c.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {hdlSourceCircuitId && project.circuits[hdlSourceCircuitId] && (
            <HdlDockPanel
              circuit={project.circuits[hdlSourceCircuitId]}
              activeCircuitId={activeCircuitId}
              circuits={project.circuits}
              hdlProject={
                project.circuits[hdlSourceCircuitId].hdlProjectId
                  ? project.hdlProjects?.[project.circuits[hdlSourceCircuitId].hdlProjectId!]
                  : undefined
              }
              dock={hdlDockPos}
              editLocked={editLocked}
              autoEditTrigger={hdlAutoEditTrigger}
              onChangeDock={setHdlDockPos}
              onSelectModuleHdl={(cid) => setHdlSourceCircuitId(cid)}
              onOpenCircuitTab={store.setActiveCircuit}
              onSynthesize={store.resynthesizeFromHdl}
              onSynthesizeProject={store.resynthesizeHdlProjectBundle}
              onCopied={() => store.showToast('HDL ソースをクリップボードにコピーしました')}
              onClose={() => setHdlSourceCircuitId(null)}
            />
          )}
        </div>

        {!isTouchUi && rightSidebarOpen && (
          <div
            className={`sidebar-resize-handle sidebar-resize-right ${
              resizingSidebar === 'right' ? 'active' : ''
            }`}
            onMouseDown={(e) => startSidebarResize('right', e)}
            onDoubleClick={() => resetSidebarWidth('right')}
            title="ドラッグでインスペクタ幅を変更（ダブルクリックで最小幅に戻す）"
            role="separator"
            aria-orientation="vertical"
            aria-label="インスペクタの幅を変更"
          />
        )}

        <div
          className={`sidebar-slot sidebar-right ${rightSidebarOpen ? 'open' : 'closed'} ${
            resizingSidebar === 'right' ? 'is-resizing' : ''
          }`}
          style={{ '--right-sidebar-w': `${rightSidebarWidth}px` } as React.CSSProperties}
        >
          <InspectorPanel
            project={project}
            circuit={activeCircuit}
            snapshot={snapshot}
            simActive={simActive}
            editLocked={editLocked}
            selectedGateIds={selectedGateIds}
            selectedWireIds={selectedWireIds}
            onUpdateGate={store.updateGate}
            onReplaceGate={store.replaceGate}
            onUpdateWire={store.updateWire}
            onRerouteWire={store.rerouteSingleWire}
            onRenameCircuit={store.renameCircuit}
            onOpenCircuit={store.setActiveCircuit}
            onOpenLiveSubcircuitPopup={(gid) => setLivePopupPath([gid])}
            onOpenHdlSource={(cid) => setHdlSourceCircuitId(cid)}
            onOpenMemoryEditor={(gid) => setMemoryGateId(gid)}
            onOpenSymbolEditor={() => setShowSymbolModal(true)}
            onDeleteSelection={store.deleteSelection}
            watchTargets={watchTargets}
            isWireWatched={isWireWatched}
            onToggleWatchWire={handleToggleWatchWire}
            onRemoveWatchTarget={(tid) =>
              setWatchTargets((prev) => prev.filter((t) => t.id !== tid))
            }
            onUpdateWatchTarget={(tid, patch) =>
              setWatchTargets((prev) => prev.map((t) => (t.id === tid ? { ...t, ...patch } : t)))
            }
            onReorderWatchTarget={handleReorderWatchTarget}
            onToggleWatchPanel={() => setShowWatchPanel((v) => !v)}
            onCloseSidebar={() => setRightSidebarOpen(false)}
          />
        </div>
      </main>

      {livePopupPath && activeCircuit && (
        <LiveSubcircuitPopup
          rootCircuit={activeCircuit}
          project={project}
          rootSnapshot={snapshot}
          simActive={simActive}
          gatePath={livePopupPath}
          onChangeGatePath={setLivePopupPath}
          onOpenCircuitTab={(cid) => {
            setLivePopupPath(null);
            store.setActiveCircuit(cid);
          }}
          onClose={() => setLivePopupPath(null)}
        />
      )}

      {contextMenu && activeCircuit && (
        <ContextMenu
          menu={contextMenu}
          routeMode={project.settings.routeMode}
          hasClipboard={store.hasClipboard}
          editLocked={editLocked}
          activeCircuitId={activeCircuit.id}
          circuitHasHdlSource={Boolean(activeCircuit.hdlSource || activeCircuit.hdlFileSource)}
          targetSubHasHdlSource={Boolean(
            contextMenu.gate?.type === 'SUBCIRCUIT' &&
            contextMenu.gate.props.subcircuitId &&
            (project.circuits[contextMenu.gate.props.subcircuitId]?.hdlSource ||
              project.circuits[contextMenu.gate.props.subcircuitId]?.hdlFileSource),
          )}
          targetSubIsStub={Boolean(
            contextMenu.gate?.type === 'SUBCIRCUIT' &&
            contextMenu.gate.props.subcircuitId &&
            project.circuits[contextMenu.gate.props.subcircuitId]?.isStub,
          )}
          isWireWatched={Boolean(contextMenu.wire && isWireWatched(contextMenu.wire.id))}
          canWatchGate={Boolean(
            contextMenu.gate && getDefaultWatchPin(contextMenu.gate, project) !== null,
          )}
          watchGatePinLabel={
            contextMenu.gate ? getDefaultWatchPin(contextMenu.gate, project)?.pinName : undefined
          }
          isGateWatched={Boolean(contextMenu.gate && isGateWatched(contextMenu.gate))}
          onClose={() => setContextMenu(null)}
          onSetWireNetLabel={quickEditWireLabel}
          onToggleWatchWire={handleToggleWatchWire}
          onToggleWatchGate={handleToggleWatchGate}
          onToggleWireRouteMode={(w) =>
            store.updateWire(w.id, { routeMode: w.routeMode === 'grid' ? 'free' : 'grid' })
          }
          onRerouteWire={store.rerouteSingleWire}
          onSetGateLabel={quickEditGateLabel}
          onRotate={store.rotateSelectedGates}
          onCopy={store.copySelection}
          onPaste={store.pasteClipboard}
          onDuplicate={store.duplicateSelection}
          onReplaceGate={store.replaceGate}
          onDeleteKeepWires={() => store.deleteGatesKeepWires()}
          onDelete={store.deleteSelection}
          onSetSubcircuitMode={(gid, mode) => store.updateGate(gid, {}, { displayMode: mode })}
          onOpenSubcircuit={store.setActiveCircuit}
          onOpenLiveSubcircuitPopup={(gid) => setLivePopupPath([gid])}
          onOpenHdlSource={(cid) => setHdlSourceCircuitId(cid)}
          onOpenMemoryEditor={(gid) => setMemoryGateId(gid)}
          onAddTunnelAt={(pt: Point) => {
            const name = window.prompt(
              'ネットラベル (トンネル) 名 (~{信号名} で上線表示):',
              'NET_1',
            );
            if (name?.trim()) {
              store.addGate(
                'TUNNEL',
                pt.x,
                pt.y,
                { netName: name.trim(), bitWidth: 1 },
                name.trim(),
              );
            }
          }}
          onToggleGlobalRouteMode={() =>
            store.updateSettings({
              routeMode: project.settings.routeMode === 'grid' ? 'free' : 'grid',
            })
          }
          onAlignToGrid={store.alignSelectedToGrid}
          onRerouteAll={store.rerouteAllWires}
          onZoomToFit={() => setFitTrigger((t) => t + 1)}
        />
      )}

      {showVerilogModal && (
        <VerilogImportModal
          onClose={() => setShowVerilogModal(false)}
          onImportFiles={store.importVerilogFiles}
        />
      )}

      {showNetlistModal && activeCircuit && (
        <NetlistExportModal
          project={project}
          circuitId={activeCircuit.id}
          onClose={() => setShowNetlistModal(false)}
          onCopied={() => store.showToast('ネットリストをクリップボードにコピーしました')}
        />
      )}

      {showSymbolModal && activeCircuit && (
        <SymbolEditorModal
          circuit={activeCircuit}
          onClose={() => setShowSymbolModal(false)}
          onSave={(cfg) => store.updateSymbolConfig(activeCircuit.id, cfg)}
          onResetToAuto={() => store.resetSymbolConfig(activeCircuit.id)}
        />
      )}

      {memoryGate && (
        <MemoryEditorModal
          gate={memoryGate}
          liveRam={memoryGate.type === 'RAM' ? snapshot?.ramData[memoryGate.id] : undefined}
          onClose={() => setMemoryGateId(null)}
          onSave={(patch) => {
            store.updateGate(memoryGate.id, {}, patch);
            store.resetSequentialState();
          }}
        />
      )}

      {showShortcutsModal && <ShortcutsModal onClose={() => setShowShortcutsModal(false)} />}

      {pendingReplaceAction && (
        <NewProjectModal
          mode={pendingReplaceAction.kind}
          targetProjectName={
            pendingReplaceAction.kind === 'open_cloud'
              ? pendingReplaceAction.projectName
              : undefined
          }
          openTabCount={resolveOpenTabIds(project).length}
          projectName={project.name}
          userLoggedIn={Boolean(cloudSync.user)}
          linkedProjectId={cloudSync.syncState.projectId}
          syncStatus={cloudSync.syncState.status}
          busy={cloudSync.busyAction}
          onChoice={(choice) => void handleReplaceChoice(choice)}
        />
      )}

      {showConflictModal && cloudSync.syncState.conflict && (
        <CloudConflictModal
          conflict={cloudSync.syncState.conflict}
          currentProjectName={project.name}
          busy={cloudSync.busyAction}
          onResolve={(choice, newName) => void cloudSync.resolveConflict(choice, newName)}
          onClose={() => setShowConflictModal(false)}
        />
      )}

      {draggingGate && dragCursor && !dragOverCanvas && (
        <DragSymbolOverlay
          payload={draggingGate}
          clientX={dragCursor.x}
          clientY={dragCursor.y}
          project={project}
          zoom={viewportRef.current.zoom}
        />
      )}

      {store.toast && <div className="toast-banner">{store.toast}</div>}
    </div>
  );
};
