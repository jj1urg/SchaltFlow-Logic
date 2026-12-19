import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  FileCode2,
  FolderGit2,
  GitFork,
  GripVertical,
  Layers,
  List,
  PanelLeft,
  Pencil,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import { CATEGORY_LABELS, GATE_CATALOG } from '../core/catalog';
import { buildHdlModuleTree, HdlModuleTreeNode, listNonModuleProjectFiles } from '../core/hdl';
import { normalizeReorderSlot, reorderSlotToTarget, sortIdsByOrder } from '../core/tabs';
import { CircuitDocument, GateCategory, GateType, ProjectDocument } from '../core/types';

export interface DragGatePayload {
  type: GateType;
  subcircuitId?: string;
}

interface ComponentPaletteProps {
  project: ProjectDocument;
  editLocked: boolean;
  isMobile?: boolean;
  onCloseSidebar?: () => void;
  onQuickAddGate: (type: GateType, subcircuitId?: string) => void;
  onDragStartGate: (payload: DragGatePayload, clientX: number, clientY: number) => void;
  onDragMoveGate?: (clientX: number, clientY: number) => void;
  onTouchDropGate?: (payload: DragGatePayload, clientX: number, clientY: number) => void;
  onDragEndGate: () => void;
  onOpenCircuit: (circuitId: string) => void;
  onRenameModule: (circuitId: string, name: string) => void;
  onOpenHdlSource: (circuitId: string) => void;
  onDeleteModule: (circuitId: string) => void;
  onDeleteHdlProject: (hdlProjectId: string) => void;
  onSetHdlTopModule: (hdlProjectId: string, circuitId: string) => void;
  onReorderCustomModules: (
    fromCircuitId: string,
    toCircuitId: string,
    position: 'before' | 'after',
  ) => void;
  onReorderHdlProjects: (
    fromProjectId: string,
    toProjectId: string,
    position: 'before' | 'after',
  ) => void;
}

let transparentDragCanvas: HTMLCanvasElement | null = null;
function getTransparentDragImage(): HTMLCanvasElement {
  if (!transparentDragCanvas) {
    transparentDragCanvas = document.createElement('canvas');
    transparentDragCanvas.width = 1;
    transparentDragCanvas.height = 1;
  }
  return transparentDragCanvas;
}

const ORDERED_CATEGORIES: GateCategory[] = [
  'io',
  'gates',
  'combinational',
  'sequential',
  'memory',
  'wiring',
];

export const ComponentPalette: React.FC<ComponentPaletteProps> = ({
  project,
  editLocked,
  isMobile,
  onCloseSidebar,
  onQuickAddGate,
  onDragStartGate,
  onDragMoveGate,
  onTouchDropGate,
  onDragEndGate,
  onOpenCircuit,
  onRenameModule,
  onOpenHdlSource,
  onDeleteModule,
  onDeleteHdlProject,
  onSetHdlTopModule,
  onReorderCustomModules,
  onReorderHdlProjects,
}) => {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [projViewMode, setProjViewMode] = useState<Record<string, 'tree' | 'list'>>({});
  const reorderDragRef = useRef<{
    kind: 'hdl-project' | 'standalone-hdl' | 'schematic';
    id: string;
  } | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    kind: 'hdl-project' | 'standalone-hdl' | 'schematic';
    slotIndex: number;
  } | null>(null);

  const makeReorderContainerHandlers = (
    kind: 'hdl-project' | 'standalone-hdl' | 'schematic',
    siblingIds: string[],
    onReorder: (fromId: string, toId: string, position: 'before' | 'after') => void,
  ) => ({
    onDragOver: (e: React.DragEvent) => {
      if (reorderDragRef.current?.kind !== kind || dropIndicator?.kind !== kind) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setDropIndicator((prev) => (prev?.kind === kind ? null : prev));
      }
    },
    onDrop: (e: React.DragEvent) => {
      if (reorderDragRef.current?.kind !== kind || dropIndicator?.kind !== kind) return;
      e.preventDefault();
      e.stopPropagation();
      const fromId = reorderDragRef.current.id;
      const slotIndex = dropIndicator.slotIndex;
      reorderDragRef.current = null;
      setDropIndicator(null);
      const target = reorderSlotToTarget(siblingIds, slotIndex);
      if (target) onReorder(fromId, target.targetId, target.position);
    },
  });

  const toggleCat = (cat: string) => {
    setCollapsed((prev) => ({ ...prev, [cat]: !prev[cat] }));
  };

  const q = query.trim().toLowerCase();

  const grouped = useMemo(() => {
    const entries = Object.values(GATE_CATALOG).filter((e) => e.type !== 'SUBCIRCUIT');
    return ORDERED_CATEGORIES.map((cat) => {
      const items = entries.filter(
        (e) =>
          e.category === cat &&
          (!q ||
            e.name.toLowerCase().includes(q) ||
            e.shortName.toLowerCase().includes(q) ||
            e.description.toLowerCase().includes(q)),
      );
      return { cat, label: CATEGORY_LABELS[cat], items };
    }).filter((g) => g.items.length > 0);
  }, [q]);

  // HDL Project bundles with hierarchy trees (excluding all external stubs!), respecting saved order
  const hdlProjectBundles = useMemo(() => {
    const hdlMap = project.hdlProjects ?? {};
    const orderedIds = sortIdsByOrder(Object.keys(hdlMap), project.hdlProjectOrder);
    return orderedIds
      .map((pid) => hdlMap[pid])
      .filter((b): b is NonNullable<typeof b> => Boolean(b))
      .map((b) => {
        const modules = b.moduleCircuitIds
          .map((id) => project.circuits[id])
          .filter(
            (c): c is CircuitDocument =>
              Boolean(c && !c.isStub) &&
              (!q ||
                c.name.toLowerCase().includes(q) ||
                b.name.toLowerCase().includes(q) ||
                (c.hdlFileName?.toLowerCase().includes(q) ?? false)),
          );
        const tree = buildHdlModuleTree(b, project.circuits);
        return { bundle: b, modules, tree };
      })
      .filter((entry) => entry.modules.length > 0);
  }, [project.hdlProjects, project.hdlProjectOrder, project.circuits, q]);

  const bundledCircuitIds = useMemo(() => {
    const set = new Set<string>();
    for (const b of Object.values(project.hdlProjects ?? {})) {
      for (const id of b.moduleCircuitIds) set.add(id);
    }
    return set;
  }, [project.hdlProjects]);

  // Standalone custom modules split by HDL vs schematic (NEVER include external stubs!), respecting saved order
  const standaloneHdlModules = useMemo(() => {
    const matching = Object.values(project.circuits).filter(
      (c) =>
        !c.isStub &&
        !bundledCircuitIds.has(c.id) &&
        Boolean(c.hdlSource || c.hdlFileSource) &&
        (!q ||
          c.name.toLowerCase().includes(q) ||
          (c.hdlFileName?.toLowerCase().includes(q) ?? false)),
    );
    const orderedIds = sortIdsByOrder(
      matching.map((c) => c.id),
      project.customModuleOrder,
    );
    return orderedIds.map((id) => project.circuits[id]).filter(Boolean);
  }, [project.circuits, project.customModuleOrder, bundledCircuitIds, q]);

  const standaloneSchematicModules = useMemo(() => {
    const matching = Object.values(project.circuits).filter(
      (c) =>
        !c.isStub &&
        !bundledCircuitIds.has(c.id) &&
        !(c.hdlSource || c.hdlFileSource) &&
        (!q || c.name.toLowerCase().includes(q)),
    );
    const orderedIds = sortIdsByOrder(
      matching.map((c) => c.id),
      project.customModuleOrder,
    );
    return orderedIds.map((id) => project.circuits[id]).filter(Boolean);
  }, [project.circuits, project.customModuleOrder, bundledCircuitIds, q]);

  const totalHdlModuleCount = useMemo(
    () =>
      hdlProjectBundles.reduce((sum, entry) => sum + entry.modules.length, 0) +
      standaloneHdlModules.length,
    [hdlProjectBundles, standaloneHdlModules],
  );

  const totalNonStubs = useMemo(
    () => Object.values(project.circuits).filter((c) => !c.isStub).length,
    [project.circuits],
  );
  const hasActiveCanvas = Boolean(
    project.activeCircuitId && project.circuits[project.activeCircuitId],
  );

  const suppressClickRef = useRef(false);

  const handleDragStart = (e: React.DragEvent, type: GateType, subcircuitId?: string) => {
    if (
      editLocked ||
      !hasActiveCanvas ||
      (subcircuitId && subcircuitId === project.activeCircuitId)
    ) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData(
      'application/schaltflow-logic-gate',
      JSON.stringify({ type, subcircuitId }),
    );
    e.dataTransfer.effectAllowed = 'copyMove';
    // Suppress the default browser list-row drag ghost so we render the real gate/module symbol instead!
    e.dataTransfer.setDragImage(getTransparentDragImage(), 0, 0);
    onDragStartGate({ type, subcircuitId }, e.clientX, e.clientY);
  };

  /**
   * Mobile / touch drag-and-drop support:
   * - Swiping rightward out of the catalog (or holding briefly + moving) initiates a live drag,
   *   which auto-closes the mobile sidebar so the user can drop directly onto the canvas.
   * - Normal vertical scroll or tap keeps the sidebar open so the user can tap multiple parts
   *   and close the sidebar manually.
   */
  const handleTouchStartItem = (e: React.TouchEvent, type: GateType, subcircuitId?: string) => {
    if (
      editLocked ||
      !hasActiveCanvas ||
      (subcircuitId && subcircuitId === project.activeCircuitId)
    ) {
      return;
    }
    if (e.touches.length !== 1) return;
    const t0 = e.touches[0];
    const startX = t0.clientX;
    const startY = t0.clientY;
    const payload: DragGatePayload = { type, subcircuitId };
    let dragging = false;
    let cancelled = false;
    let lastX = startX;
    let lastY = startY;

    const blockContextMenu = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
    };

    const holdTimer = window.setTimeout(() => {
      if (!cancelled && !dragging) {
        dragging = true;
        suppressClickRef.current = true;
        onDragStartGate(payload, lastX, lastY);
      }
    }, 260);

    const onMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return;
      const t = ev.touches[0];
      lastX = t.clientX;
      lastY = t.clientY;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (!dragging) {
        // Horizontal drag toward the canvas triggers immediate drag-and-drop
        if (dx > 14 && dx > Math.abs(dy) * 1.15) {
          window.clearTimeout(holdTimer);
          dragging = true;
          suppressClickRef.current = true;
          onDragStartGate(payload, t.clientX, t.clientY);
          ev.preventDefault();
        } else if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
          // Vertical scroll of the catalog list -> abort drag detection
          cancelled = true;
          window.clearTimeout(holdTimer);
        }
        return;
      }

      ev.preventDefault();
      onDragMoveGate?.(t.clientX, t.clientY);
    };

    const cleanup = (keepContextBlockBriefly = false) => {
      window.clearTimeout(holdTimer);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onCancel);
      if (keepContextBlockBriefly) {
        window.setTimeout(() => {
          window.removeEventListener('contextmenu', blockContextMenu, true);
        }, 450);
      } else {
        window.removeEventListener('contextmenu', blockContextMenu, true);
      }
    };

    const onEnd = (ev: TouchEvent) => {
      cleanup(dragging);
      if (dragging) {
        const endTouch = ev.changedTouches[0];
        const fx = endTouch ? endTouch.clientX : lastX;
        const fy = endTouch ? endTouch.clientY : lastY;
        onTouchDropGate?.(payload, fx, fy);
        onDragEndGate();
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 80);
      }
    };

    const onCancel = () => {
      cleanup(dragging);
      if (dragging) {
        onDragEndGate();
        suppressClickRef.current = false;
      }
    };

    window.addEventListener('contextmenu', blockContextMenu, true);
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onEnd);
    window.addEventListener('touchcancel', onCancel);
  };

  const handleTapItem = (fn: () => void) => {
    if (suppressClickRef.current) return;
    fn();
  };

  const renderModuleRow = (
    c: CircuitDocument,
    opts?: {
      hdlProjectId?: string;
      isTop?: boolean;
      reorder?: {
        kind: 'standalone-hdl' | 'schematic';
        index: number;
        siblings: CircuitDocument[];
      };
    },
  ) => {
    const isActive = c.id === project.activeCircuitId;
    const canPlace = !editLocked && hasActiveCanvas && !isActive;
    const hasHdl = Boolean(c.hdlSource || c.hdlFileSource);
    const subDesc = isActive ? '現在表示中' : c.hdlFileName || null;
    const reorder = !q && opts?.reorder && opts.reorder.siblings.length > 1 ? opts.reorder : null;
    const isDropBefore =
      reorder && dropIndicator?.kind === reorder.kind && dropIndicator.slotIndex === reorder.index;
    const isDropAfter =
      reorder &&
      dropIndicator?.kind === reorder.kind &&
      reorder.index === reorder.siblings.length - 1 &&
      dropIndicator.slotIndex === reorder.siblings.length;

    return (
      <div
        key={c.id}
        className={`palette-item module-item ${isActive ? 'module-active' : ''} ${
          isDropBefore ? 'palette-drop-before' : ''
        } ${isDropAfter ? 'palette-drop-after' : ''}`}
        draggable={canPlace}
        onDragStart={(e) => handleDragStart(e, 'SUBCIRCUIT', c.id)}
        onDragEnd={onDragEndGate}
        onDragOver={(e) => {
          if (!reorder || reorderDragRef.current?.kind !== reorder.kind) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const rawSlot =
            e.clientY < rect.top + rect.height / 2 ? reorder.index : reorder.index + 1;
          const siblingIds = reorder.siblings.map((s) => s.id);
          const effectiveSlot = normalizeReorderSlot(
            siblingIds,
            reorderDragRef.current.id,
            rawSlot,
          );
          if (effectiveSlot === null) {
            setDropIndicator((prev) => (prev?.kind === reorder.kind ? null : prev));
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'move';
          setDropIndicator((prev) =>
            prev?.kind === reorder.kind && prev.slotIndex === effectiveSlot
              ? prev
              : { kind: reorder.kind, slotIndex: effectiveSlot },
          );
        }}
        onDrop={(e) => {
          if (!reorder || reorderDragRef.current?.kind !== reorder.kind) return;
          e.preventDefault();
          e.stopPropagation();
          const fromId = reorderDragRef.current.id;
          const rect = e.currentTarget.getBoundingClientRect();
          const rawSlot =
            e.clientY < rect.top + rect.height / 2 ? reorder.index : reorder.index + 1;
          const siblingIds = reorder.siblings.map((s) => s.id);
          const effectiveSlot = normalizeReorderSlot(siblingIds, fromId, rawSlot);
          reorderDragRef.current = null;
          setDropIndicator(null);
          if (effectiveSlot !== null) {
            const target = reorderSlotToTarget(siblingIds, effectiveSlot);
            if (target) onReorderCustomModules(fromId, target.targetId, target.position);
          }
        }}
        onTouchStart={(e) => {
          if (canPlace) handleTouchStartItem(e, 'SUBCIRCUIT', c.id);
        }}
        onClick={() =>
          handleTapItem(() => {
            if (canPlace) onQuickAddGate('SUBCIRCUIT', c.id);
            else onOpenCircuit(c.id);
          })
        }
        title={
          isActive
            ? `${c.name}（現在表示中）`
            : !hasActiveCanvas
              ? `${c.name} をクリックして回路タブを開く`
              : `${c.name} をクリック/ドラッグで配置（右ボタンから中身を開く・削除できます）`
        }
      >
        {reorder && (
          <span
            className="palette-reorder-grip"
            draggable
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
            onDragStart={(e) => {
              e.stopPropagation();
              reorderDragRef.current = { kind: reorder.kind, id: c.id };
              e.dataTransfer.setData('application/schaltflow-logic-palette-reorder', c.id);
              e.dataTransfer.effectAllowed = 'move';
            }}
            onDragEnd={(e) => {
              e.stopPropagation();
              reorderDragRef.current = null;
              setDropIndicator(null);
            }}
            title="ドラッグで並び替え"
            aria-label="ドラッグで並び替え"
          >
            <GripVertical size={11} />
          </span>
        )}
        <span className={`item-badge ${opts?.isTop ? 'badge-top-mod' : 'badge-mod'}`}>
          {opts?.isTop ? 'TOP' : 'MOD'}
        </span>
        <div className="item-meta">
          <div className="item-name">
            {c.name}
            {c.hdlDiverged && <span className="palette-div-dot" title="回路側で編集済み" />}
          </div>
          {subDesc && (
            <div className="item-desc" title={subDesc}>
              {subDesc}
            </div>
          )}
        </div>
        <div className="palette-item-actions" onClick={(e) => e.stopPropagation()}>
          {reorder && (
            <>
              <button
                className="palette-act-btn"
                disabled={reorder.index === 0}
                onClick={() =>
                  onReorderCustomModules(c.id, reorder.siblings[reorder.index - 1].id, 'before')
                }
                title="上へ移動"
              >
                <ChevronUp size={11} />
              </button>
              <button
                className="palette-act-btn"
                disabled={reorder.index === reorder.siblings.length - 1}
                onClick={() =>
                  onReorderCustomModules(c.id, reorder.siblings[reorder.index + 1].id, 'after')
                }
                title="下へ移動"
              >
                <ChevronDown size={11} />
              </button>
            </>
          )}
          {opts?.hdlProjectId && !opts.isTop && (
            <button
              className="palette-act-btn"
              onClick={() => onSetHdlTopModule(opts.hdlProjectId!, c.id)}
              title="トップモジュールに指定して開く"
            >
              <Star size={11} />
            </button>
          )}
          <button
            className="palette-act-btn"
            onClick={() => onOpenCircuit(c.id)}
            title="このモジュールの回路タブを開く"
          >
            <ExternalLink size={11} />
          </button>
          {!editLocked && (
            <button
              className="palette-act-btn"
              onClick={() => {
                const next = window.prompt('新しいモジュール名を入力してください:', c.name);
                if (next !== null && next.trim()) onRenameModule(c.id, next.trim());
              }}
              title="モジュール名を変更"
            >
              <Pencil size={11} />
            </button>
          )}
          {hasHdl && (
            <button
              className="palette-act-btn"
              onClick={() => onOpenHdlSource(c.id)}
              title="HDLソースを表示"
            >
              <FileCode2 size={11} />
            </button>
          )}
          {!editLocked && totalNonStubs > 1 && (
            <button
              className="palette-act-btn danger"
              onClick={() => onDeleteModule(c.id)}
              title="このカスタムモジュールを削除"
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderTreeNode = (node: HdlModuleTreeNode, hdlProjectId: string, depth: number) => {
    const isActive = node.circuitId === project.activeCircuitId;
    const canPlace = !editLocked && hasActiveCanvas && !isActive;
    const hasChildren = node.children.length > 0;
    const nodeKey = `tree:${node.key}`;
    const isCollapsed = Boolean(collapsed[nodeKey]);

    return (
      <div key={node.key} className="mod-tree-branch">
        <div
          className={`mod-tree-row ${isActive ? 'module-active' : ''}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          draggable={canPlace}
          onDragStart={(e) => handleDragStart(e, 'SUBCIRCUIT', node.circuitId)}
          onDragEnd={onDragEndGate}
          onClick={() => onOpenCircuit(node.circuitId)}
          title={`${node.instanceName ? `${node.instanceName} : ` : ''}${node.moduleName}${node.fileName ? ` (${node.fileName})` : ''} — クリックで回路タブを開く / ドラッグで配置`}
        >
          {hasChildren ? (
            <button
              className="mod-tree-toggle"
              onClick={(e) => {
                e.stopPropagation();
                toggleCat(nodeKey);
              }}
              aria-label="展開切替"
            >
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : (
            <span className="mod-tree-spacer" />
          )}

          {node.isTop && <span className="tree-top-tag">TOP</span>}

          <span className="mod-tree-label">
            {node.instanceName ? (
              <>
                <span className="tree-inst-name">{node.instanceName}</span>
                <span className="tree-colon">:</span>
                <span className="tree-mod-name">{node.moduleName}</span>
              </>
            ) : (
              <span className="tree-mod-name">{node.moduleName}</span>
            )}
            {node.hdlDiverged && <span className="palette-div-dot" title="回路側で編集済み" />}
          </span>

          <div className="palette-item-actions" onClick={(e) => e.stopPropagation()}>
            {!node.isTop && (
              <button
                className="palette-act-btn"
                onClick={() => onSetHdlTopModule(hdlProjectId, node.circuitId)}
                title="トップモジュールに指定"
              >
                <Star size={10} />
              </button>
            )}
            {!editLocked && (
              <button
                className="palette-act-btn"
                onClick={() => {
                  const curName = project.circuits[node.circuitId]?.name ?? node.moduleName;
                  const next = window.prompt('新しいモジュール名を入力してください:', curName);
                  if (next !== null && next.trim()) onRenameModule(node.circuitId, next.trim());
                }}
                title="モジュール名を変更"
              >
                <Pencil size={10} />
              </button>
            )}
            {node.hasHdl && (
              <button
                className="palette-act-btn"
                onClick={() => onOpenHdlSource(node.circuitId)}
                title="HDLソースを表示"
              >
                <FileCode2 size={10} />
              </button>
            )}
            {!editLocked && totalNonStubs > 1 && (
              <button
                className="palette-act-btn danger"
                onClick={() => onDeleteModule(node.circuitId)}
                title="モジュールを削除"
              >
                <Trash2 size={10} />
              </button>
            )}
          </div>
        </div>
        {hasChildren && !isCollapsed && (
          <div className="mod-tree-children">
            {node.children.map((ch) => renderTreeNode(ch, hdlProjectId, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className={`palette-panel ${editLocked ? 'panel-locked' : ''}`}>
      <div className="panel-header">
        <div className="panel-title-stack">
          <span className="panel-title">コンポーネント</span>
          <span className="panel-hint">
            {editLocked
              ? '実行中ロック'
              : isMobile
                ? '右ドラッグ or タップ配置'
                : 'ドラッグ or クリック配置'}
          </span>
        </div>
        {onCloseSidebar && (
          <button
            className="icon-btn panel-close-btn"
            onClick={onCloseSidebar}
            title="左パーツパレットを隠す"
            aria-label="左パーツパレットを隠す"
          >
            <PanelLeft size={15} />
          </button>
        )}
      </div>

      <div className="palette-search">
        <Search size={14} className="search-icon" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="ゲート・回路を検索..."
        />
      </div>

      <div className="palette-scroll">
        {/* Custom HDL Modules Category (HDL project bundles + standalone HDL circuits) */}
        {totalHdlModuleCount > 0 && (
          <div className="palette-group palette-hdl-section">
            <button className="palette-cat-btn" onClick={() => toggleCat('hdl_modules')}>
              {collapsed['hdl_modules'] ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              <FileCode2 size={13} className="accent-blue" />
              <span>カスタムHDLモジュール ({totalHdlModuleCount})</span>
            </button>
            {!collapsed['hdl_modules'] && (
              <div
                className="palette-hdl-bundles"
                {...makeReorderContainerHandlers(
                  'hdl-project',
                  hdlProjectBundles.map((b) => b.bundle.id),
                  onReorderHdlProjects,
                )}
              >
                {hdlProjectBundles.map(({ bundle, modules, tree }, bIdx) => {
                  const catKey = `hdlproj:${bundle.id}`;
                  const mode = q ? 'list' : (projViewMode[bundle.id] ?? 'tree');
                  const canReorderProj = !q && hdlProjectBundles.length > 1;
                  const projIds = hdlProjectBundles.map((b) => b.bundle.id);
                  const isProjDropBefore =
                    canReorderProj &&
                    dropIndicator?.kind === 'hdl-project' &&
                    dropIndicator.slotIndex === bIdx;
                  const isProjDropAfter =
                    canReorderProj &&
                    dropIndicator?.kind === 'hdl-project' &&
                    bIdx === hdlProjectBundles.length - 1 &&
                    dropIndicator.slotIndex === hdlProjectBundles.length;
                  return (
                    <div
                      key={bundle.id}
                      className={`palette-hdl-sub-group hdl-proj-group ${
                        isProjDropBefore ? 'palette-drop-before' : ''
                      } ${isProjDropAfter ? 'palette-drop-after' : ''}`}
                      onDragOver={(e) => {
                        if (!canReorderProj || reorderDragRef.current?.kind !== 'hdl-project') {
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        const rawSlot = e.clientY < rect.top + rect.height / 2 ? bIdx : bIdx + 1;
                        const effectiveSlot = normalizeReorderSlot(
                          projIds,
                          reorderDragRef.current.id,
                          rawSlot,
                        );
                        if (effectiveSlot === null) {
                          setDropIndicator((prev) => (prev?.kind === 'hdl-project' ? null : prev));
                          return;
                        }
                        e.preventDefault();
                        e.stopPropagation();
                        e.dataTransfer.dropEffect = 'move';
                        setDropIndicator((prev) =>
                          prev?.kind === 'hdl-project' && prev.slotIndex === effectiveSlot
                            ? prev
                            : { kind: 'hdl-project', slotIndex: effectiveSlot },
                        );
                      }}
                      onDrop={(e) => {
                        if (!canReorderProj || reorderDragRef.current?.kind !== 'hdl-project') {
                          return;
                        }
                        e.preventDefault();
                        e.stopPropagation();
                        const fromId = reorderDragRef.current.id;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const rawSlot = e.clientY < rect.top + rect.height / 2 ? bIdx : bIdx + 1;
                        const effectiveSlot = normalizeReorderSlot(projIds, fromId, rawSlot);
                        reorderDragRef.current = null;
                        setDropIndicator(null);
                        if (effectiveSlot !== null) {
                          const target = reorderSlotToTarget(projIds, effectiveSlot);
                          if (target)
                            onReorderHdlProjects(fromId, target.targetId, target.position);
                        }
                      }}
                    >
                      <div className="palette-cat-row">
                        {canReorderProj && (
                          <span
                            className="palette-reorder-grip proj-grip"
                            draggable
                            onClick={(e) => e.stopPropagation()}
                            onDragStart={(e) => {
                              e.stopPropagation();
                              reorderDragRef.current = { kind: 'hdl-project', id: bundle.id };
                              e.dataTransfer.setData(
                                'application/schaltflow-logic-palette-reorder',
                                bundle.id,
                              );
                              e.dataTransfer.effectAllowed = 'move';
                            }}
                            onDragEnd={(e) => {
                              e.stopPropagation();
                              reorderDragRef.current = null;
                              setDropIndicator(null);
                            }}
                            title="ドラッグでHDLプロジェクトを並び替え"
                            aria-label="ドラッグでHDLプロジェクトを並び替え"
                          >
                            <GripVertical size={11} />
                          </span>
                        )}
                        <button className="palette-cat-btn" onClick={() => toggleCat(catKey)}>
                          {collapsed[catKey] ? (
                            <ChevronRight size={13} />
                          ) : (
                            <ChevronDown size={13} />
                          )}
                          <FolderGit2 size={12} className="accent-blue" />
                          <span
                            className="palette-proj-title"
                            title={`HDLプロジェクト: ${bundle.name}`}
                          >
                            {bundle.name}
                          </span>
                          <span className="palette-proj-meta">
                            {bundle.files.length}F · {modules.length}M
                          </span>
                        </button>
                        <div className="palette-proj-actions">
                          {canReorderProj && (
                            <>
                              <button
                                className="palette-act-btn"
                                disabled={bIdx === 0}
                                onClick={() =>
                                  onReorderHdlProjects(
                                    bundle.id,
                                    hdlProjectBundles[bIdx - 1].bundle.id,
                                    'before',
                                  )
                                }
                                title="このHDLプロジェクトを上へ移動"
                              >
                                <ChevronUp size={11} />
                              </button>
                              <button
                                className="palette-act-btn"
                                disabled={bIdx === hdlProjectBundles.length - 1}
                                onClick={() =>
                                  onReorderHdlProjects(
                                    bundle.id,
                                    hdlProjectBundles[bIdx + 1].bundle.id,
                                    'after',
                                  )
                                }
                                title="このHDLプロジェクトを下へ移動"
                              >
                                <ChevronDown size={11} />
                              </button>
                            </>
                          )}
                          <button
                            className={`palette-act-btn ${mode === 'tree' ? 'active-tree-btn' : ''}`}
                            onClick={() =>
                              setProjViewMode((prev) => ({
                                ...prev,
                                [bundle.id]: mode === 'tree' ? 'list' : 'tree',
                              }))
                            }
                            title={
                              mode === 'tree' ? 'フラット一覧に切替' : 'モジュール階層ツリーに切替'
                            }
                          >
                            {mode === 'tree' ? <GitFork size={11} /> : <List size={11} />}
                          </button>
                          <button
                            className="palette-act-btn"
                            onClick={() => onOpenHdlSource(bundle.topCircuitId)}
                            title="このHDLプロジェクトのソース一覧を開く"
                          >
                            <FileCode2 size={11} />
                          </button>
                          {!editLocked && (
                            <button
                              className="palette-act-btn danger"
                              onClick={() => onDeleteHdlProject(bundle.id)}
                              title={`HDLプロジェクト "${bundle.name}" をまとめて削除`}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                      {!collapsed[catKey] &&
                        (mode === 'tree' && tree.root ? (
                          <div className="mod-tree-container">
                            {renderTreeNode(tree.root, bundle.id, 0)}
                            {tree.orphans.length > 0 && (
                              <div className="mod-tree-orphans">
                                <div className="mod-tree-orphan-hdr">
                                  トップ外のモジュール ({tree.orphans.length})
                                </div>
                                {tree.orphans.map((o) => renderTreeNode(o, bundle.id, 0))}
                              </div>
                            )}
                            {(() => {
                              const nonMods = listNonModuleProjectFiles(bundle.files);
                              if (nonMods.length === 0) return null;
                              return (
                                <div className="mod-tree-orphans">
                                  <div className="mod-tree-orphan-hdr">
                                    パッケージ / ヘッダ ({nonMods.length})
                                  </div>
                                  {nonMods.map((nf) => {
                                    const badgeText =
                                      nf.kind === 'pkg'
                                        ? 'PKG'
                                        : nf.kind === 'if'
                                          ? 'IF'
                                          : nf.kind === 'mem'
                                            ? 'MEM'
                                            : 'HDR';
                                    return (
                                      <div
                                        key={`${nf.fileName}-${nf.fileIndex}`}
                                        className="mod-tree-row"
                                        style={{ paddingLeft: 6 }}
                                        onClick={() => onOpenHdlSource(bundle.topCircuitId)}
                                        title={`${nf.fileName}（HDLソースパネルで開く）`}
                                      >
                                        <span className={`tree-nonmod-tag kind-${nf.kind}`}>
                                          {badgeText}
                                        </span>
                                        <span className="mod-tree-label">
                                          <span className="tree-mod-name">{nf.fileName}</span>
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                          </div>
                        ) : (
                          <div className="palette-items">
                            {modules.map((c) =>
                              renderModuleRow(c, {
                                hdlProjectId: bundle.id,
                                isTop: c.id === bundle.topCircuitId,
                              }),
                            )}
                          </div>
                        ))}
                    </div>
                  );
                })}
                {standaloneHdlModules.length > 0 && (
                  <div
                    className="palette-items"
                    {...makeReorderContainerHandlers(
                      'standalone-hdl',
                      standaloneHdlModules.map((c) => c.id),
                      onReorderCustomModules,
                    )}
                  >
                    {standaloneHdlModules.map((c, idx) =>
                      renderModuleRow(c, {
                        reorder: {
                          kind: 'standalone-hdl',
                          index: idx,
                          siblings: standaloneHdlModules,
                        },
                      }),
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Standalone Custom Schematic Modules (stubs strictly excluded!) */}
        {standaloneSchematicModules.length > 0 && (
          <div className="palette-group">
            <button className="palette-cat-btn" onClick={() => toggleCat('modules')}>
              {collapsed['modules'] ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              <Layers size={13} className="accent-green" />
              <span>カスタムモジュール ({standaloneSchematicModules.length})</span>
            </button>
            {!collapsed['modules'] && (
              <div
                className="palette-items"
                {...makeReorderContainerHandlers(
                  'schematic',
                  standaloneSchematicModules.map((c) => c.id),
                  onReorderCustomModules,
                )}
              >
                {standaloneSchematicModules.map((c, idx) =>
                  renderModuleRow(c, {
                    reorder: {
                      kind: 'schematic',
                      index: idx,
                      siblings: standaloneSchematicModules,
                    },
                  }),
                )}
              </div>
            )}
          </div>
        )}

        {(totalHdlModuleCount > 0 || standaloneSchematicModules.length > 0) &&
          grouped.length > 0 && <hr className="palette-divider" />}

        {grouped.map(({ cat, label, items }) => (
          <div key={cat} className="palette-group">
            <button className="palette-cat-btn" onClick={() => toggleCat(cat)}>
              {collapsed[cat] ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              <span>{label}</span>
            </button>
            {!collapsed[cat] && (
              <div className="palette-items">
                {items.map((item) => (
                  <div
                    key={item.type}
                    className="palette-item"
                    draggable={!editLocked && hasActiveCanvas}
                    onDragStart={(e) => handleDragStart(e, item.type)}
                    onDragEnd={onDragEndGate}
                    onTouchStart={(e) => handleTouchStartItem(e, item.type)}
                    onClick={() => handleTapItem(() => onQuickAddGate(item.type))}
                    title={item.description}
                  >
                    <span className={`item-badge badge-${cat}`}>{item.shortName}</span>
                    <div className="item-meta">
                      <div className="item-name">{item.name}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
  );
};
