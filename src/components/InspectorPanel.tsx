import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  FileCode2,
  Minus,
  PanelRight,
  Plus,
  RefreshCw,
  RotateCw,
  Sliders,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  GATE_CATALOG,
  getCompatibleReplacementTypes,
  getSplitterSlices,
  MAX_SPLITTER_BRANCHES,
  MAX_SPLITTER_TOTAL_BITS,
  normalizeSplitWidths,
  resolveCircuitSymbolPins,
} from '../core/catalog';
import { formatWatchValue, sampleWatchedSignals, WatchRadix, WatchTarget } from '../core/debug';
import { clampMemAddrBits, MAX_MEM_ADDR_BITS } from '../core/memoryData';
import { OverbarText } from './OverbarText';
import {
  clampWatchMenuPosition,
  WatchContextMenuState,
  WatchDisplayContextMenu,
} from './WatchDisplayContextMenu';
import {
  BIT_X,
  dominantState,
  formatValue,
  SIGNAL_COLORS,
  SIGNAL_LABELS,
  X_CAUSE_COLORS,
  X_CAUSE_LABELS,
} from '../core/logic4';
import {
  CircuitDocument,
  GateInstance,
  GateProps,
  GateType,
  PinSide,
  ProjectDocument,
  RouteMode,
  SimulationSnapshot,
  SubcircuitDisplayMode,
  Wire,
} from '../core/types';

const SLICE_PALETTE = ['#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#60a5fa'];

const SplitterBitEditor: React.FC<{
  gateId: string;
  widths: number[];
  splitMode: 'split' | 'merge';
  onChange: (nextWidths: number[]) => void;
}> = ({ gateId, widths, splitMode, onChange }) => {
  const slices = getSplitterSlices(widths);
  const totalBits = slices.reduce((sum, s) => sum + s.width, 0);
  const remainingBits = MAX_SPLITTER_TOTAL_BITS - totalBits;
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  useEffect(() => {
    setDrafts({});
    setHoveredIdx(null);
  }, [gateId]);

  const commit = (next: number[]) => {
    setDrafts({});
    onChange(normalizeSplitWidths(next));
  };

  const setBranchWidth = (idx: number, rawVal: number) => {
    const otherTotal = totalBits - slices[idx].width;
    const maxW = Math.max(1, MAX_SPLITTER_TOTAL_BITS - otherTotal);
    const clamped = Math.max(1, Math.min(maxW, Math.round(rawVal) || 1));
    const next = slices.map((s, i) => (i === idx ? clamped : s.width));
    onChange(normalizeSplitWidths(next));
  };

  const moveBranch = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= slices.length) return;
    const next = slices.map((s) => s.width);
    const tmp = next[idx];
    next[idx] = next[target];
    next[target] = tmp;
    commit(next);
  };

  const removeBranch = (idx: number) => {
    if (slices.length <= 1) return;
    commit(slices.filter((_, i) => i !== idx).map((s) => s.width));
  };

  const addBranch = () => {
    if (slices.length >= MAX_SPLITTER_BRANCHES || remainingBits <= 0) return;
    const suggested = Math.min(slices[slices.length - 1]?.width ?? 1, remainingBits);
    commit([...slices.map((s) => s.width), Math.max(1, suggested)]);
  };

  const applyEqualTwo = () => {
    if (totalBits < 2) return;
    const hi = Math.floor(totalBits / 2);
    const lo = totalBits - hi;
    commit([lo, hi]);
  };

  const applyAllOneBit = () => {
    if (totalBits < 2 || totalBits > MAX_SPLITTER_BRANCHES) return;
    commit(Array.from({ length: totalBits }, () => 1));
  };

  return (
    <div className="field-stack splitter-editor">
      <div className="splitter-header-row">
        <label>ビット割当 ({splitMode === 'split' ? '分割先' : '結合元'})</label>
        <span className="splitter-total-badge" title={`合計バス幅: BUS[${totalBits - 1}:0]`}>
          合計 {totalBits} bit
        </span>
      </div>

      {/* Visual Bit Composition Bar (MSB left -> LSB right) */}
      <div className="splitter-preview-wrap">
        <div className="splitter-preview-axis">
          <span>MSB [{totalBits - 1}]</span>
          <span>LSB [0]</span>
        </div>
        <div className="splitter-preview-bar">
          {[...slices].reverse().map((s) => {
            const color = SLICE_PALETTE[s.index % SLICE_PALETTE.length];
            const isHovered = hoveredIdx === s.index;
            return (
              <div
                key={s.index}
                className={`splitter-preview-seg ${isHovered ? 'hovered' : ''}`}
                style={{
                  flexGrow: s.width,
                  borderColor: color,
                  background: isHovered ? `${color}44` : `${color}22`,
                }}
                onMouseEnter={() => setHoveredIdx(s.index)}
                onMouseLeave={() => setHoveredIdx(null)}
                title={`#${s.index}: ${s.label} (${s.width}bit)`}
              >
                <span className="splitter-preview-label" style={{ color }}>
                  {s.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Quick Presets */}
      <div className="splitter-presets">
        <button className="splitter-preset-btn" onClick={() => commit([1, 1, 1, 1])}>
          1×4
        </button>
        <button className="splitter-preset-btn" onClick={() => commit([4, 4])}>
          4+4
        </button>
        <button className="splitter-preset-btn" onClick={() => commit([8, 8])}>
          8+8
        </button>
        <button
          className="splitter-preset-btn"
          disabled={totalBits < 2}
          onClick={applyEqualTwo}
          title="現在の合計幅を均等に2分割"
        >
          2分割
        </button>
        <button
          className="splitter-preset-btn"
          disabled={totalBits < 2 || totalBits > MAX_SPLITTER_BRANCHES}
          onClick={applyAllOneBit}
          title="現在の合計幅をすべて1bitずつに分解（最大16本）"
        >
          全1bit
        </button>
      </div>

      {/* Per-Branch Width Editor Rows (LSB -> MSB) */}
      <div className="splitter-rows">
        {slices.map((s, idx) => {
          const color = SLICE_PALETTE[idx % SLICE_PALETTE.length];
          const maxForRow = Math.max(1, MAX_SPLITTER_TOTAL_BITS - (totalBits - s.width));
          const draft = drafts[idx];
          const displayVal = draft !== undefined ? draft : String(s.width);
          return (
            <div
              key={idx}
              className={`splitter-row ${hoveredIdx === idx ? 'hovered' : ''}`}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
            >
              <span className="splitter-dot" style={{ background: color }} />
              <span className="splitter-range" title={`端子 #${idx} (${s.width} bit)`}>
                {s.label}
              </span>
              <div className="splitter-stepper">
                <button
                  className="splitter-step-btn"
                  disabled={s.width <= 1}
                  onClick={() => {
                    setDrafts((prev) => {
                      const next = { ...prev };
                      delete next[idx];
                      return next;
                    });
                    setBranchWidth(idx, s.width - 1);
                  }}
                  title="ビット幅を 1 減らす"
                  aria-label="ビット幅を1減らす"
                >
                  <Minus size={11} />
                </button>
                <input
                  type="text"
                  inputMode="numeric"
                  className="splitter-width-input"
                  value={displayVal}
                  aria-label={`端子 ${s.label} のビット幅`}
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/[^\d]/g, '');
                    setDrafts((prev) => ({ ...prev, [idx]: cleaned }));
                    if (cleaned !== '') {
                      const parsed = parseInt(cleaned, 10);
                      if (Number.isFinite(parsed) && parsed >= 1) {
                        setBranchWidth(idx, parsed);
                      }
                    }
                  }}
                  onBlur={() => {
                    setDrafts((prev) => {
                      const next = { ...prev };
                      delete next[idx];
                      return next;
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      (e.target as HTMLInputElement).blur();
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setBranchWidth(idx, s.width + 1);
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setBranchWidth(idx, s.width - 1);
                    }
                  }}
                />
                <button
                  className="splitter-step-btn"
                  disabled={s.width >= maxForRow}
                  onClick={() => {
                    setDrafts((prev) => {
                      const next = { ...prev };
                      delete next[idx];
                      return next;
                    });
                    setBranchWidth(idx, s.width + 1);
                  }}
                  title="ビット幅を 1 増やす"
                  aria-label="ビット幅を1増やす"
                >
                  <Plus size={11} />
                </button>
                <span className="splitter-unit">b</span>
              </div>
              <div className="splitter-row-actions">
                <button
                  className="icon-btn splitter-mini-btn"
                  disabled={idx === 0}
                  onClick={() => moveBranch(idx, -1)}
                  title="LSB側（上）へ移動"
                >
                  <ChevronUp size={12} />
                </button>
                <button
                  className="icon-btn splitter-mini-btn"
                  disabled={idx === slices.length - 1}
                  onClick={() => moveBranch(idx, 1)}
                  title="MSB側（下）へ移動"
                >
                  <ChevronDown size={12} />
                </button>
                <button
                  className="icon-btn splitter-mini-btn danger"
                  disabled={slices.length <= 1}
                  onClick={() => removeBranch(idx)}
                  title="この端子を削除"
                >
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <button
        className="prop-btn"
        disabled={slices.length >= MAX_SPLITTER_BRANCHES || remainingBits <= 0}
        onClick={addBranch}
      >
        <Plus size={12} /> 端子を追加 ({slices.length}/{MAX_SPLITTER_BRANCHES})
      </button>
    </div>
  );
};

interface InspectorPanelProps {
  project: ProjectDocument;
  circuit: CircuitDocument | null;
  snapshot: SimulationSnapshot | null;
  simActive: boolean;
  editLocked: boolean;
  selectedGateIds: Set<string>;
  selectedWireIds: Set<string>;
  onUpdateGate: (
    gateId: string,
    patch: Partial<GateInstance>,
    propsPatch?: Partial<GateProps>,
  ) => void;
  onReplaceGate: (gateId: string, newType: GateType) => void;
  onUpdateWire: (wireId: string, patch: Partial<Wire>) => void;
  onRerouteWire: (wireId: string) => void;
  onRenameCircuit: (circuitId: string, name: string) => void;
  onOpenCircuit: (circuitId: string) => void;
  onOpenLiveSubcircuitPopup: (gateId: string) => void;
  onOpenHdlSource: (circuitId: string) => void;
  onOpenMemoryEditor: (gateId: string) => void;
  onOpenSymbolEditor: () => void;
  onDeleteSelection: () => void;
  watchTargets: WatchTarget[];
  isWireWatched: (wireId: string) => boolean;
  onToggleWatchWire: (wire: Wire) => void;
  onRemoveWatchTarget: (targetId: string) => void;
  onUpdateWatchTarget: (targetId: string, patch: Partial<WatchTarget>) => void;
  onReorderWatchTarget: (targetId: string, dir: -1 | 1) => void;
  onToggleWatchPanel: () => void;
  onCloseSidebar?: () => void;
}

export const InspectorPanel: React.FC<InspectorPanelProps> = ({
  project,
  circuit,
  snapshot,
  simActive,
  editLocked,
  selectedGateIds,
  selectedWireIds,
  onUpdateGate,
  onReplaceGate,
  onUpdateWire,
  onRerouteWire,
  onRenameCircuit,
  onOpenCircuit,
  onOpenLiveSubcircuitPopup,
  onOpenHdlSource,
  onOpenMemoryEditor,
  onOpenSymbolEditor,
  onDeleteSelection,
  watchTargets,
  isWireWatched,
  onToggleWatchWire,
  onRemoveWatchTarget,
  onUpdateWatchTarget,
  onReorderWatchTarget,
  onToggleWatchPanel,
  onCloseSidebar,
}) => {
  const activeWatchTargets = circuit ? watchTargets.filter((t) => t.circuitId === circuit.id) : [];
  const [watchMenu, setWatchMenu] = useState<WatchContextMenuState | null>(null);
  const watchLongPressRef = useRef<number | null>(null);
  const watchLongOriginRef = useRef<{ x: number; y: number } | null>(null);

  const cancelWatchLongPress = () => {
    if (watchLongPressRef.current !== null) {
      window.clearTimeout(watchLongPressRef.current);
      watchLongPressRef.current = null;
    }
    watchLongOriginRef.current = null;
  };

  const openWatchMenuAt = (t: WatchTarget, width: number, clientX: number, clientY: number) => {
    const pos = clampWatchMenuPosition(clientX, clientY, width);
    setWatchMenu({ targetId: t.id, label: t.label, width, x: pos.x, y: pos.y });
  };
  const sampledWatch =
    circuit && simActive && snapshot && activeWatchTargets.length > 0
      ? sampleWatchedSignals(activeWatchTargets, circuit, project, snapshot)
      : {};
  const selectedGate =
    circuit && selectedGateIds.size === 1
      ? (circuit.gates.find((g) => selectedGateIds.has(g.id)) ?? null)
      : null;

  const selectedWire =
    circuit && selectedGateIds.size === 0 && selectedWireIds.size === 1
      ? (circuit.wires.find((w) => selectedWireIds.has(w.id)) ?? null)
      : null;

  const totalSelected = circuit ? selectedGateIds.size + selectedWireIds.size : 0;
  const nonStubCount = Object.values(project.circuits).filter((c) => !c.isStub).length;

  return (
    <aside className="inspector-panel">
      <div className="panel-header">
        <span className="panel-title">
          <Sliders size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
          インスペクタ
        </span>
        <div className="panel-header-right">
          {totalSelected > 0 && !editLocked && (
            <button
              className="danger-mini-btn"
              onClick={onDeleteSelection}
              title="選択項目を削除 (Del)"
            >
              <Trash2 size={12} />
              削除
            </button>
          )}
          {onCloseSidebar && (
            <button
              className="icon-btn panel-close-btn"
              onClick={onCloseSidebar}
              title="右インスペクタを隠す"
              aria-label="右インスペクタを隠す"
            >
              <PanelRight size={15} />
            </button>
          )}
        </div>
      </div>

      <div className={`inspector-scroll ${editLocked ? 'inspector-locked' : ''}`}>
        {editLocked && (
          <div className="locked-notice">
            実行モード中（読み取り専用）— 編集するには上部の「実行中（編集に戻る）」を押してください
          </div>
        )}
        {!circuit ? (
          <div className="inspector-section">
            <div className="section-title">開いているタブがありません</div>
            <p className="muted-text">
              現在プロジェクト内には <strong>{nonStubCount}</strong> 個のモジュール定義があります。
            </p>
            <p className="muted-text">
              左のコンポーネントパレットまたは中央のスタート画面からモジュールを開くか、新しく作成してください。
            </p>
          </div>
        ) : selectedGate ? (
          <GateInspector
            gate={selectedGate}
            circuit={circuit}
            project={project}
            editLocked={editLocked}
            onUpdate={(patch, propsPatch) => onUpdateGate(selectedGate.id, patch, propsPatch)}
            onReplace={(newType) => onReplaceGate(selectedGate.id, newType)}
            onOpenCircuit={onOpenCircuit}
            onOpenLivePopup={() => onOpenLiveSubcircuitPopup(selectedGate.id)}
            onOpenHdlSource={onOpenHdlSource}
            onOpenMemoryEditor={() => onOpenMemoryEditor(selectedGate.id)}
            onOpenSymbolEditor={onOpenSymbolEditor}
          />
        ) : selectedWire ? (
          <WireInspector
            wire={selectedWire}
            snapshot={snapshot}
            simActive={simActive}
            watched={isWireWatched(selectedWire.id)}
            onToggleWatch={() => onToggleWatchWire(selectedWire)}
            onUpdate={(patch) => onUpdateWire(selectedWire.id, patch)}
            onReroute={() => onRerouteWire(selectedWire.id)}
          />
        ) : totalSelected > 1 ? (
          <div className="inspector-section">
            <div className="section-title">複数選択中</div>
            <p className="muted-text">
              ゲート {selectedGateIds.size} 個、ワイヤー {selectedWireIds.size} 本を選択しています。
            </p>
            <p className="muted-text">
              ドラッグで一括移動、<code>R</code> で回転、<code>Ctrl+C/V</code> でコピー、
              <code>Ctrl+D</code> で複製できます。
            </p>
          </div>
        ) : (
          <CircuitInspector
            circuit={circuit}
            snapshot={snapshot}
            simActive={simActive}
            onRename={(name) => onRenameCircuit(circuit.id, name)}
            onOpenSymbolEditor={onOpenSymbolEditor}
            onOpenHdlSource={() => onOpenHdlSource(circuit.id)}
          />
        )}

        {activeWatchTargets.length > 0 && (
          <div className="inspector-section inspector-watch-section">
            <div className="inspector-watch-head">
              <div className="section-title" style={{ marginBottom: 0 }}>
                <Activity size={12} style={{ marginRight: 5, verticalAlign: -1 }} />
                ウォッチ中の信号 ({activeWatchTargets.length})
              </div>
              <button
                className="inspector-watch-wave-btn"
                onClick={onToggleWatchPanel}
                title="下部の波形タイムチャートを表示 / 非表示"
              >
                波形
              </button>
            </div>
            <div className="inspector-watch-cards">
              {activeWatchTargets.map((t, idx) => {
                const entry = sampledWatch[t.id];
                const val = entry?.value;
                const bit = dominantState(val);
                const xCause = bit === BIT_X ? entry?.xCause : undefined;
                const dotColor = xCause ? X_CAUSE_COLORS[xCause] : SIGNAL_COLORS[bit];
                const stateLabel = xCause ? X_CAUSE_LABELS[xCause] : SIGNAL_LABELS[bit];

                return (
                  <div
                    key={t.id}
                    className="live-signal-card inspector-watch-card"
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openWatchMenuAt(t, val?.width ?? 1, e.clientX, e.clientY);
                    }}
                    onTouchStart={(e) => {
                      if (e.touches.length !== 1) {
                        cancelWatchLongPress();
                        return;
                      }
                      const touch = e.touches[0];
                      watchLongOriginRef.current = { x: touch.clientX, y: touch.clientY };
                      watchLongPressRef.current = window.setTimeout(() => {
                        openWatchMenuAt(t, val?.width ?? 1, touch.clientX, touch.clientY);
                        watchLongPressRef.current = null;
                      }, 450);
                    }}
                    onTouchMove={(e) => {
                      const origin = watchLongOriginRef.current;
                      if (!origin || e.touches.length !== 1) return;
                      const touch = e.touches[0];
                      if (Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) > 8) {
                        cancelWatchLongPress();
                      }
                    }}
                    onTouchEnd={cancelWatchLongPress}
                    onTouchCancel={cancelWatchLongPress}
                  >
                    <div className="signal-card-header inspector-watch-card-head">
                      <span className="inspector-watch-label" title={t.label}>
                        <OverbarText text={t.label} />
                      </span>
                      <div className="watch-row-acts">
                        <button
                          className="palette-act-btn"
                          disabled={idx === 0}
                          onClick={() => onReorderWatchTarget(t.id, -1)}
                          title="上へ移動"
                        >
                          <ChevronUp size={11} />
                        </button>
                        <button
                          className="palette-act-btn"
                          disabled={idx === activeWatchTargets.length - 1}
                          onClick={() => onReorderWatchTarget(t.id, 1)}
                          title="下へ移動"
                        >
                          <ChevronDown size={11} />
                        </button>
                        <button
                          className="palette-act-btn danger"
                          onClick={() => onRemoveWatchTarget(t.id)}
                          title="ウォッチから解除"
                        >
                          <X size={11} />
                        </button>
                      </div>
                    </div>
                    {simActive && val ? (
                      <>
                        <div className="signal-readout">
                          <span className="signal-dot" style={{ backgroundColor: dotColor }} />
                          <span
                            className="signal-val inspector-watch-val"
                            title="クリックで表示基数を切替 (自動/HEX/BIN/DEC/SIGNED)"
                            onClick={() => {
                              const order: WatchRadix[] = ['auto', 'hex', 'bin', 'dec', 'signed'];
                              const next = order[(order.indexOf(t.radix) + 1) % order.length];
                              onUpdateWatchTarget(t.id, { radix: next });
                            }}
                          >
                            {formatWatchValue(val, t.radix, t.fracBits ?? 0)}
                          </span>
                        </div>
                        <div className="inspector-watch-meta-row">
                          <span className="signal-meta">
                            ({val.width} bit · 状態: {stateLabel})
                          </span>
                          {val.width > 1 && (
                            <div className="inspector-watch-fmt-controls">
                              <select
                                className="inspector-watch-radix-select"
                                value={t.radix}
                                onChange={(e) =>
                                  onUpdateWatchTarget(t.id, {
                                    radix: e.target.value as WatchRadix,
                                  })
                                }
                                title="表示基数"
                              >
                                <option value="auto">自動</option>
                                <option value="hex">HEX</option>
                                <option value="bin">BIN</option>
                                <option value="dec">DEC</option>
                                <option value="signed">SIGNED</option>
                              </select>
                              <label
                                className="inspector-watch-q-label"
                                title="固定小数点の小数部ビット数 (0=整数、例: Q0.13 なら 13)"
                              >
                                <span>Q</span>
                                <input
                                  type="number"
                                  className="inspector-watch-q-input"
                                  min={0}
                                  max={val.width}
                                  value={t.fracBits ?? 0}
                                  onChange={(e) => {
                                    const v = Number(e.target.value);
                                    const nextF = Number.isFinite(v)
                                      ? Math.max(0, Math.min(val.width, Math.round(v)))
                                      : 0;
                                    onUpdateWatchTarget(t.id, {
                                      fracBits: nextF > 0 ? nextF : undefined,
                                    });
                                  }}
                                />
                              </label>
                            </div>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="muted-text">シミュレーション停止中</div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      {watchMenu &&
        (() => {
          const targetObj = activeWatchTargets.find((wt) => wt.id === watchMenu.targetId);
          if (!targetObj) return null;
          return (
            <WatchDisplayContextMenu
              menu={watchMenu}
              target={targetObj}
              onUpdateTarget={onUpdateWatchTarget}
              onClose={() => setWatchMenu(null)}
            />
          );
        })()}
    </aside>
  );
};

const GateInspector: React.FC<{
  gate: GateInstance;
  circuit: CircuitDocument;
  project: ProjectDocument;
  editLocked: boolean;
  onUpdate: (patch: Partial<GateInstance>, propsPatch?: Partial<GateProps>) => void;
  onReplace: (newType: GateType) => void;
  onOpenCircuit: (circuitId: string) => void;
  onOpenLivePopup: () => void;
  onOpenHdlSource: (circuitId: string) => void;
  onOpenMemoryEditor: () => void;
  onOpenSymbolEditor: () => void;
}> = ({
  gate,
  circuit,
  project,
  editLocked,
  onUpdate,
  onReplace,
  onOpenCircuit,
  onOpenLivePopup,
  onOpenHdlSource,
  onOpenMemoryEditor,
  onOpenSymbolEditor,
}) => {
  const entry = GATE_CATALOG[gate.type];
  const p = gate.props;

  const supportsBitWidth = [
    'MODULE_IN',
    'MODULE_OUT',
    'MODULE_INOUT',
    'TOGGLE',
    'CONST',
    'NUM_DISPLAY',
    'TUNNEL',
    'AND',
    'OR',
    'NOT',
    'NAND',
    'NOR',
    'XOR',
    'XNOR',
    'BUF',
    'TRIBUF',
    'TRIINV',
    'REDUCE',
    'MUX',
    'DEMUX',
    'ADDER',
    'SUBTRACTOR',
    'MULTIPLIER',
    'SHIFTER',
    'COMPARATOR',
    'D_LATCH',
    'D_FF',
    'REGISTER',
    'COUNTER',
    'SHIFT_REG',
  ].includes(gate.type);

  const supportsInputCount = ['AND', 'OR', 'NAND', 'NOR', 'XOR', 'XNOR'].includes(gate.type);
  const supportsMuxChannels = gate.type === 'MUX' || gate.type === 'DEMUX';
  const supportsSelectBits = gate.type === 'DECODER' || gate.type === 'PRIORITY_ENCODER';
  const supportsResetConfig = [
    'D_FF',
    'JK_FF',
    'T_FF',
    'REGISTER',
    'COUNTER',
    'SHIFT_REG',
  ].includes(gate.type);
  const supportsResetValue = ['D_FF', 'REGISTER', 'COUNTER', 'SHIFT_REG'].includes(gate.type);

  return (
    <>
      <div className="inspector-section">
        <div className="section-title">{entry.name}</div>
        {gate.type !== 'SUBCIRCUIT' && (
          <div className="field-row">
            <label>パーツ差し替え (配線維持)</label>
            <select
              value={gate.type}
              onChange={(e) => {
                const nextType = e.target.value as GateType;
                if (nextType !== gate.type) onReplace(nextType);
              }}
            >
              <option value={gate.type}>{entry.name}（現在）</option>
              {(() => {
                const compat = getCompatibleReplacementTypes(gate.type);
                const compatSet = new Set<GateType>([gate.type, ...compat]);
                const others = (Object.keys(GATE_CATALOG) as GateType[]).filter(
                  (t) => t !== 'SUBCIRCUIT' && !compatSet.has(t),
                );
                return (
                  <>
                    {compat.length > 0 && (
                      <optgroup label="互換パーツ（おすすめ）">
                        {compat.map((t) => (
                          <option key={t} value={t}>
                            {GATE_CATALOG[t].name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <optgroup label="その他の基本パーツ">
                      {others.map((t) => (
                        <option key={t} value={t}>
                          {GATE_CATALOG[t].name}
                        </option>
                      ))}
                    </optgroup>
                  </>
                );
              })()}
            </select>
          </div>
        )}
        <div className="field-row">
          <label>ラベル名</label>
          <input
            value={gate.label}
            onChange={(e) => onUpdate({ label: e.target.value })}
            placeholder="例: U1, ~{RST}, CLK"
          />
        </div>
        <div className="field-row">
          <label>向き (回転)</label>
          <button
            className="prop-btn"
            onClick={() =>
              onUpdate({ rotation: ((gate.rotation + 90) % 360) as GateInstance['rotation'] })
            }
          >
            <RotateCw size={13} /> {gate.rotation}° → {(gate.rotation + 90) % 360}°
          </button>
        </div>

        {supportsBitWidth && (
          <div className="field-row">
            <label>ビット幅</label>
            <input
              type="number"
              min={1}
              max={32}
              value={p.bitWidth ?? 1}
              onChange={(e) => {
                const nextBw = Math.max(1, Math.min(32, Number(e.target.value) || 1));
                if (gate.type === 'NUM_DISPLAY' && (p.fracBits ?? 0) > nextBw) {
                  onUpdate({}, { bitWidth: nextBw, fracBits: nextBw });
                } else {
                  onUpdate({}, { bitWidth: nextBw });
                }
              }}
            />
          </div>
        )}

        {gate.type === 'NUM_DISPLAY' && (
          <div className="inspector-run-editable">
            <div className="field-row">
              <label>小数点位置 (小数部 bit)</label>
              <input
                type="number"
                min={0}
                max={p.bitWidth ?? 4}
                value={Math.max(0, Math.min(p.bitWidth ?? 4, p.fracBits ?? 0))}
                onChange={(e) => {
                  const bw = p.bitWidth ?? 4;
                  const raw = parseInt(e.target.value, 10);
                  const nextFrac = Number.isNaN(raw) ? 0 : Math.max(0, Math.min(bw, raw));
                  onUpdate({}, { fracBits: nextFrac });
                }}
              />
            </div>
            <div className="field-row">
              <label>表示基数</label>
              <select
                value={p.radix ?? 'hex'}
                onChange={(e) => onUpdate({}, { radix: e.target.value as GateProps['radix'] })}
              >
                <option value="hex">16進数 (HEX)</option>
                <option value="dec">10進数 (DEC)</option>
                <option value="signed">符号付き10進 (SIGNED)</option>
                <option value="bin">2進数 (BIN)</option>
              </select>
            </div>
            {editLocked && (
              <div className="run-editable-hint">
                ※ 数値表示器の表示基数・小数点位置は実行モード中も変更できます
              </div>
            )}
          </div>
        )}

        {supportsInputCount && (
          <div className="field-row">
            <label>入力数</label>
            <input
              type="number"
              min={2}
              max={8}
              value={p.inputCount ?? 2}
              onChange={(e) =>
                onUpdate({}, { inputCount: Math.max(2, Math.min(8, Number(e.target.value) || 2)) })
              }
            />
          </div>
        )}

        {supportsMuxChannels && (
          <div className="field-row">
            <label>
              {gate.type === 'MUX' ? '入力チャネル数 (2〜16)' : '出力チャネル数 (2〜16)'}
            </label>
            <input
              type="number"
              min={2}
              max={16}
              value={p.inputCount ?? 1 << (p.selectBits ?? 1)}
              onChange={(e) => {
                const count = Math.max(2, Math.min(16, Number(e.target.value) || 2));
                const selBits = Math.max(1, Math.ceil(Math.log2(count)));
                onUpdate({}, { inputCount: count, selectBits: selBits });
              }}
            />
          </div>
        )}

        {supportsSelectBits && (
          <div className="field-row">
            <label>{gate.type === 'PRIORITY_ENCODER' ? '出力ビット数' : '選択ビット数'}</label>
            <select
              value={p.selectBits ?? 2}
              onChange={(e) => onUpdate({}, { selectBits: Number(e.target.value) })}
            >
              {gate.type === 'DECODER' && <option value={1}>1 bit (2 ch)</option>}
              <option value={2}>2 bit (4 ch)</option>
              <option value={3}>3 bit (8 ch)</option>
            </select>
          </div>
        )}

        {(gate.type === 'TOGGLE' ||
          gate.type === 'CONST' ||
          gate.type === 'MODULE_IN' ||
          gate.type === 'MODULE_INOUT') && (
          <div className="field-row">
            <label>
              {gate.type === 'MODULE_INOUT'
                ? '外部ドライブ値 (Z/0/1/0x..)'
                : '出力値 (0/1/X/Z/0x..)'}
            </label>
            <input
              value={p.value ?? (gate.type === 'MODULE_INOUT' ? 'Z' : '0')}
              onChange={(e) => onUpdate({}, { value: e.target.value })}
              placeholder={gate.type === 'MODULE_INOUT' ? 'Z, 0, 1, 0xF' : '0, 1, X, Z, 0xF'}
            />
          </div>
        )}

        {(gate.type === 'MODULE_IN' ||
          gate.type === 'MODULE_OUT' ||
          gate.type === 'MODULE_INOUT') &&
          (() => {
            const sideLabels: Record<PinSide, string> = {
              left: '左 (Left)',
              right: '右 (Right)',
              top: '上 (Top)',
              bottom: '下 (Bottom)',
            };
            const resolved = resolveCircuitSymbolPins(circuit).find(
              (sp) => sp.portGateId === gate.id,
            );
            const sideText = resolved ? sideLabels[resolved.side] : '自動';
            const modeText = circuit.symbolConfig ? 'カスタム設定' : '自動（回転に連動）';
            return (
              <>
                <div className="field-row">
                  <label>シンボル配置辺</label>
                  <span className="muted-text" style={{ margin: 0 }}>
                    <strong>{sideText}</strong>（{modeText}）
                  </span>
                </div>
                <button className="prop-btn" onClick={onOpenSymbolEditor}>
                  <Sliders size={13} /> シンボル定義で端子配置を編集
                </button>
              </>
            );
          })()}

        {gate.type === 'ADDER' && (
          <div className="field-row">
            <label>キャリー入力 (Cin)</label>
            <select
              value={p.hasCarryIn === false ? 'off' : 'on'}
              onChange={(e) => onUpdate({}, { hasCarryIn: e.target.value === 'on' })}
            >
              <option value="on">あり (A + B + Cin)</option>
              <option value="off">なし (A + B)</option>
            </select>
          </div>
        )}

        {gate.type === 'SUBTRACTOR' && (
          <div className="field-row">
            <label>ボロー入力 (Bin)</label>
            <select
              value={p.hasBorrowIn === true ? 'on' : 'off'}
              onChange={(e) => onUpdate({}, { hasBorrowIn: e.target.value === 'on' })}
            >
              <option value="off">なし (A - B)</option>
              <option value="on">あり (A - B - Bin)</option>
            </select>
          </div>
        )}

        {(gate.type === 'COMPARATOR' || gate.type === 'MULTIPLIER') && (
          <div className="field-row">
            <label>符号解釈</label>
            <select
              value={p.signed ? 'signed' : 'unsigned'}
              onChange={(e) => onUpdate({}, { signed: e.target.value === 'signed' })}
            >
              <option value="unsigned">符号なし (Unsigned)</option>
              <option value="signed">符号あり 2の補数 (Signed)</option>
            </select>
          </div>
        )}

        {gate.type === 'MULTIPLIER' && (
          <div className="field-row">
            <label>出力ビット幅 (P)</label>
            <input
              type="number"
              min={1}
              max={64}
              value={p.outBitWidth ?? Math.min(64, (p.bitWidth ?? 4) * 2)}
              onChange={(e) =>
                onUpdate(
                  {},
                  { outBitWidth: Math.max(1, Math.min(64, Number(e.target.value) || 8)) },
                )
              }
            />
          </div>
        )}

        {gate.type === 'SHIFTER' && (
          <div className="field-row">
            <label>シフト種別</label>
            <select
              value={p.shiftMode ?? 'shl'}
              onChange={(e) =>
                onUpdate({}, { shiftMode: e.target.value as GateProps['shiftMode'] })
              }
            >
              <option value="shl">論理左シフト (&lt;&lt;)</option>
              <option value="shr">論理右シフト (&gt;&gt;)</option>
              <option value="ashr">算術右シフト (&gt;&gt;&gt;)</option>
            </select>
          </div>
        )}

        {gate.type === 'REDUCE' && (
          <div className="field-row">
            <label>リダクション演算</label>
            <select
              value={p.reduceOp ?? 'or'}
              onChange={(e) => onUpdate({}, { reduceOp: e.target.value as GateProps['reduceOp'] })}
            >
              <option value="or">OR リダクション (|A: 非ゼロ判定)</option>
              <option value="and">AND リダクション (&amp;A: 全1判定)</option>
              <option value="xor">XOR リダクション (^A: パリティ)</option>
              <option value="nor">NOR リダクション (~|A: ゼロ判定)</option>
              <option value="nand">NAND リダクション (~&amp;A)</option>
              <option value="xnor">XNOR リダクション (~^A)</option>
            </select>
          </div>
        )}

        {gate.type === 'BIT_EXT' && (
          <>
            <div className="field-row">
              <label>拡張モード</label>
              <select
                value={p.extMode ?? 'sign'}
                onChange={(e) => onUpdate({}, { extMode: e.target.value as GateProps['extMode'] })}
              >
                <option value="sign">符号拡張 (SEXT)</option>
                <option value="zero">ゼロ拡張 (ZEXT)</option>
              </select>
            </div>
            <div className="field-row">
              <label>入力ビット幅</label>
              <input
                type="number"
                min={1}
                max={64}
                value={p.inBitWidth ?? 4}
                onChange={(e) =>
                  onUpdate(
                    {},
                    { inBitWidth: Math.max(1, Math.min(64, Number(e.target.value) || 4)) },
                  )
                }
              />
            </div>
            <div className="field-row">
              <label>出力ビット幅</label>
              <input
                type="number"
                min={1}
                max={64}
                value={p.outBitWidth ?? 8}
                onChange={(e) =>
                  onUpdate(
                    {},
                    { outBitWidth: Math.max(1, Math.min(64, Number(e.target.value) || 8)) },
                  )
                }
              />
            </div>
          </>
        )}

        {gate.type === 'SHIFT_REG' && (
          <div className="field-row">
            <label>シフト方向</label>
            <select
              value={p.shiftDir ?? 'right'}
              onChange={(e) => onUpdate({}, { shiftDir: e.target.value as GateProps['shiftDir'] })}
            >
              <option value="right">右シフト (MSB→LSB)</option>
              <option value="left">左シフト (LSB→MSB)</option>
            </select>
          </div>
        )}

        {(gate.type === 'TRIBUF' || gate.type === 'TRIINV') && (
          <div className="field-row">
            <label>イネーブル極性 (EN)</label>
            <select
              value={p.enActiveLow ? 'low' : 'high'}
              onChange={(e) => onUpdate({}, { enActiveLow: e.target.value === 'low' })}
            >
              <option value="high">アクティブハイ (EN = 1 で出力)</option>
              <option value="low">アクティブロー (EN_n = 0 で出力)</option>
            </select>
          </div>
        )}

        {(gate.type === 'D_FF' || gate.type === 'REGISTER') && (
          <div className="field-row">
            <label>イネーブル入力 (EN)</label>
            <select
              value={p.hasEnable === false ? 'off' : 'on'}
              onChange={(e) => onUpdate({}, { hasEnable: e.target.value === 'on' })}
            >
              <option value="on">あり (EN 有効時のみ更新)</option>
              <option value="off">なし (常にクロックで更新)</option>
            </select>
          </div>
        )}

        {supportsResetConfig && (
          <>
            <div className="field-row">
              <label>リセット極性</label>
              <select
                value={p.resetActiveLow ? 'low' : 'high'}
                onChange={(e) => onUpdate({}, { resetActiveLow: e.target.value === 'low' })}
              >
                <option value="high">アクティブハイ (RST/CLR = 1)</option>
                <option value="low">アクティブロー (RST_n / CLR_n = 0)</option>
              </select>
            </div>
            <div className="field-row">
              <label>リセット方式</label>
              <select
                value={p.syncReset ? 'sync' : 'async'}
                onChange={(e) => onUpdate({}, { syncReset: e.target.value === 'sync' })}
              >
                <option value="async">非同期リセット (即時)</option>
                <option value="sync">同期リセット (CLK 立ち上がり)</option>
              </select>
            </div>
          </>
        )}

        {supportsResetValue && (
          <div className="field-row">
            <label>リセット初期値</label>
            <input
              value={p.resetValue ?? '0'}
              onChange={(e) => onUpdate({}, { resetValue: e.target.value })}
              placeholder="0, 1, 0xF"
            />
          </div>
        )}

        {gate.type === 'SEVEN_SEG' && (
          <>
            <div className="field-row">
              <label>入力モード</label>
              <select
                value={p.segMode ?? 'hex'}
                onChange={(e) => {
                  const nextMode = e.target.value as 'hex' | 'direct';
                  const digits = Math.max(1, Math.min(2, Math.round(p.segDigits ?? 1)));
                  onUpdate(
                    {},
                    {
                      segMode: nextMode,
                      bitWidth: nextMode === 'direct' ? 7 : digits * 4,
                    },
                  );
                }}
              >
                <option value="hex">HEX デコーダ (1〜2桁)</option>
                <option value="direct">7bit セグメント直接</option>
              </select>
            </div>
            {(p.segMode ?? 'hex') === 'hex' && (
              <>
                <div className="field-row">
                  <label>表示桁数 (最大2桁)</label>
                  <select
                    value={Math.max(1, Math.min(2, Math.round(p.segDigits ?? 1)))}
                    onChange={(e) => {
                      const digits = Math.max(1, Math.min(2, parseInt(e.target.value, 10) || 1));
                      onUpdate({}, { segDigits: digits, bitWidth: digits * 4 });
                    }}
                  >
                    <option value={1}>1桁 (4bit)</option>
                    <option value={2}>2桁 (8bit)</option>
                  </select>
                </div>
                <div className="muted-text">※ 8bit 超の表示は「数値表示器」をご利用ください</div>
              </>
            )}
          </>
        )}

        {gate.type === 'TUNNEL' && (
          <div className="field-row">
            <label>ネット名 (トンネル)</label>
            <input
              value={p.netName ?? ''}
              onChange={(e) => onUpdate({}, { netName: e.target.value })}
              placeholder="同名接続 (例: ~{CS} で上線)"
            />
          </div>
        )}

        {gate.type === 'SPLITTER' && (
          <>
            <div className="field-row">
              <label>動作モード</label>
              <select
                value={p.splitMode ?? 'split'}
                onChange={(e) => onUpdate({}, { splitMode: e.target.value as 'split' | 'merge' })}
              >
                <option value="split">分割 (1本 → 複数)</option>
                <option value="merge">結合 (複数 → 1本)</option>
              </select>
            </div>
            <SplitterBitEditor
              gateId={gate.id}
              widths={p.splitWidths ?? [1, 1, 1, 1]}
              splitMode={p.splitMode ?? 'split'}
              onChange={(nextWidths) =>
                onUpdate(
                  {},
                  {
                    splitWidths: nextWidths,
                    bitWidth: nextWidths.reduce((a, b) => a + b, 0),
                  },
                )
              }
            />
          </>
        )}

        {gate.type === 'IFACE_BUNDLE' && (
          <>
            <div className="field-row">
              <label>Interface名</label>
              <input
                value={p.interfaceName ?? 'bus_if'}
                onChange={(e) => onUpdate({}, { interfaceName: e.target.value })}
              />
            </div>
            <div className="field-row">
              <label>モード</label>
              <select
                value={p.bundleMode ?? 'pack'}
                onChange={(e) => onUpdate({}, { bundleMode: e.target.value as 'pack' | 'unpack' })}
              >
                <option value="pack">Pack (束ねる)</option>
                <option value="unpack">Unpack (展開する)</option>
              </select>
            </div>
            <div className="field-stack">
              <label>信号メンバー定義 (SV interface風)</label>
              {(p.interfaceFields ?? []).map((f, idx) => (
                <div key={idx} className="iface-field-row">
                  <input
                    value={f.name}
                    onChange={(e) => {
                      const next = (p.interfaceFields ?? []).map((item, i) =>
                        i === idx ? { ...item, name: e.target.value } : item,
                      );
                      onUpdate({}, { interfaceFields: next });
                    }}
                    placeholder="信号名"
                  />
                  <input
                    type="number"
                    min={1}
                    max={16}
                    value={f.bitWidth}
                    style={{ width: 52 }}
                    onChange={(e) => {
                      const next = (p.interfaceFields ?? []).map((item, i) =>
                        i === idx
                          ? { ...item, bitWidth: Math.max(1, Number(e.target.value) || 1) }
                          : item,
                      );
                      onUpdate({}, { interfaceFields: next });
                    }}
                  />
                  <button
                    className="icon-btn"
                    onClick={() => {
                      const next = (p.interfaceFields ?? []).filter((_, i) => i !== idx);
                      if (next.length > 0) onUpdate({}, { interfaceFields: next });
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              <button
                className="prop-btn"
                onClick={() => {
                  const list = p.interfaceFields ?? [];
                  onUpdate(
                    {},
                    { interfaceFields: [...list, { name: `sig_${list.length}`, bitWidth: 1 }] },
                  );
                }}
              >
                <Plus size={12} /> 信号メンバー追加
              </button>
            </div>
          </>
        )}

        {(gate.type === 'RAM' || gate.type === 'ROM') && (
          <>
            <div className="field-row">
              <label>アドレス幅 (bit)</label>
              <input
                type="number"
                min={1}
                max={MAX_MEM_ADDR_BITS}
                value={p.addrBits ?? 4}
                onChange={(e) =>
                  onUpdate({}, { addrBits: clampMemAddrBits(Number(e.target.value), 4) })
                }
              />
            </div>
            <div className="field-row">
              <label>データ幅 (bit)</label>
              <input
                type="number"
                min={1}
                max={32}
                value={p.dataBits ?? 4}
                onChange={(e) =>
                  onUpdate({}, { dataBits: Math.max(1, Math.min(32, Number(e.target.value) || 4)) })
                }
              />
            </div>
            <button className="prop-btn accent" onClick={onOpenMemoryEditor}>
              <Database size={13} /> メモリ内容 (HEXエディタ) を編集
            </button>
          </>
        )}

        {gate.type === 'SUBCIRCUIT' && (
          <>
            <div className="field-row">
              <label>内部表示モード (Digital風)</label>
              <select
                value={p.displayMode ?? 'live'}
                onChange={(e) =>
                  onUpdate({}, { displayMode: e.target.value as SubcircuitDisplayMode })
                }
              >
                <option value="live">中身表示 + リアルタイム信号色</option>
                <option value="preview">中身表示のみ (信号色なし)</option>
                <option value="box">シンプル箱表示 (最軽量)</option>
              </select>
            </div>
            {p.subcircuitId && project.circuits[p.subcircuitId] && (
              <>
                {!project.circuits[p.subcircuitId].isStub && (
                  <button className="prop-btn accent" onClick={onOpenLivePopup}>
                    <ZoomIn size={13} /> ライブ内部を拡大表示（親の信号反映）
                  </button>
                )}
                <button className="prop-btn" onClick={() => onOpenCircuit(p.subcircuitId!)}>
                  <ExternalLink size={13} /> 内部回路 "{project.circuits[p.subcircuitId].name}"
                  を別タブで開く
                </button>
                {(project.circuits[p.subcircuitId].hdlSource ||
                  project.circuits[p.subcircuitId].hdlFileSource) && (
                  <>
                    <button className="prop-btn" onClick={() => onOpenHdlSource(p.subcircuitId!)}>
                      <FileCode2 size={13} /> 元の HDL ソースを表示
                    </button>
                    {project.circuits[p.subcircuitId].hdlDiverged && (
                      <div className="hdl-diverged-note">※ 回路図側が編集済み（元HDLと分離）</div>
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
    </>
  );
};

const WireInspector: React.FC<{
  wire: Wire;
  snapshot: SimulationSnapshot | null;
  simActive: boolean;
  watched: boolean;
  onToggleWatch: () => void;
  onUpdate: (patch: Partial<Wire>) => void;
  onReroute: () => void;
}> = ({ wire, snapshot, simActive, watched, onToggleWatch, onUpdate, onReroute }) => {
  const val = snapshot?.wireValues[wire.id];
  const bit = dominantState(val);
  const xCause = bit === BIT_X ? snapshot?.wireXCauses?.[wire.id] : undefined;
  const dotColor = xCause ? X_CAUSE_COLORS[xCause] : SIGNAL_COLORS[bit];
  const stateLabel = xCause ? X_CAUSE_LABELS[xCause] : SIGNAL_LABELS[bit];

  return (
    <div className="inspector-section">
      <div className="section-title">ワイヤー / ネット</div>
      <div className="field-row">
        <label>ネットラベル</label>
        <input
          value={wire.netLabel ?? ''}
          onChange={(e) => onUpdate({ netLabel: e.target.value || undefined })}
          placeholder="同名接続 (例: ~{RST} で上線)"
        />
      </div>
      <div className="field-row">
        <label>配線スタイル</label>
        <select
          value={wire.routeMode}
          onChange={(e) => onUpdate({ routeMode: e.target.value as RouteMode })}
        >
          <option value="grid">グリッドフィット (重なり回避)</option>
          <option value="free">自由配線</option>
        </select>
      </div>
      <button className="prop-btn" onClick={onReroute}>
        <RefreshCw size={13} /> この配線を自動再レイアウト
      </button>
      <button className={`prop-btn ${watched ? 'accent' : ''}`} onClick={onToggleWatch}>
        <Activity size={13} /> {watched ? '信号ウォッチから解除' : '信号ウォッチ・波形に追加'}
      </button>
      <p className="muted-text" style={{ marginTop: 8 }}>
        線分や角ハンドルをドラッグして配線経路を手動調整できます。接続先パーツを動かすと自動で再レイアウトされます。
      </p>

      <div className="live-signal-card">
        <div className="signal-card-header">リアルタイム信号状態</div>
        {simActive && val ? (
          <div className="signal-readout">
            <span className="signal-dot" style={{ backgroundColor: dotColor }} />
            <span className="signal-val">{formatValue(val, val.width > 1 ? 'hex' : 'bin')}</span>
            <span className="signal-meta">
              ({val.width} bit · 状態: {stateLabel})
            </span>
          </div>
        ) : (
          <div className="muted-text">シミュレーション停止中</div>
        )}
      </div>
    </div>
  );
};

const CircuitInspector: React.FC<{
  circuit: CircuitDocument;
  snapshot: SimulationSnapshot | null;
  simActive: boolean;
  onRename: (name: string) => void;
  onOpenSymbolEditor: () => void;
  onOpenHdlSource: () => void;
}> = ({ circuit, snapshot, simActive, onRename, onOpenSymbolEditor, onOpenHdlSource }) => {
  const hasHdl = Boolean(circuit.hdlSource || circuit.hdlFileSource);
  const [draftName, setDraftName] = useState(circuit.name);

  useEffect(() => {
    setDraftName(circuit.name);
  }, [circuit.id, circuit.name]);

  const commitName = () => {
    const trimmed = draftName.trim();
    if (!trimmed) {
      setDraftName(circuit.name);
      return;
    }
    if (trimmed !== circuit.name) {
      onRename(trimmed);
    }
  };

  return (
    <>
      <div className="inspector-section">
        <div className="section-title">現在の回路 / モジュール</div>
        <div className="field-row">
          <label>モジュール名</label>
          <input
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                setDraftName(circuit.name);
                e.currentTarget.blur();
              }
            }}
            placeholder="モジュール名を入力"
          />
        </div>
        <div className="stats-grid">
          <div className="stat-box">
            <span className="stat-num">{circuit.gates.length}</span>
            <span className="stat-lbl">パーツ</span>
          </div>
          <div className="stat-box">
            <span className="stat-num">{circuit.wires.length}</span>
            <span className="stat-lbl">ワイヤー</span>
          </div>
        </div>
        <button className="prop-btn accent" onClick={onOpenSymbolEditor}>
          モジュールシンボル（端子方向・名前）を編集
        </button>
        {hasHdl && (
          <>
            <button className="prop-btn" onClick={onOpenHdlSource}>
              <FileCode2 size={13} /> 元の HDL ソースを表示
            </button>
            {circuit.hdlDiverged && (
              <div className="hdl-diverged-note">
                ※ 回路図側が手動編集され、元のHDLソースとは分離しています
              </div>
            )}
          </>
        )}
      </div>

      <div className="inspector-section">
        <div className="section-title">4値信号カラーガイド</div>
        <ul className="legend-list">
          <li>
            <span className="dot" style={{ background: '#64748b' }} /> <strong>0 (LOW)</strong> —
            灰色
          </li>
          <li>
            <span className="dot" style={{ background: '#22c55e' }} /> <strong>1 (HIGH)</strong> —
            緑色
          </li>
          <li>
            <span className="dot" style={{ background: '#3b82f6' }} />{' '}
            <strong>Z (ハイインピーダンス)</strong> — 青色
          </li>
          <li>
            <span className="dot" style={{ background: X_CAUSE_COLORS.conflict }} />{' '}
            <strong>X (0/1 衝突)</strong> — 赤色
          </li>
          <li>
            <span className="dot" style={{ background: X_CAUSE_COLORS.oscillation }} />{' '}
            <strong>X (発振ループ)</strong> — マゼンタ
          </li>
          <li>
            <span className="dot" style={{ background: X_CAUSE_COLORS.stub }} />{' '}
            <strong>X (未実装Stub)</strong> — 琥珀色
          </li>
          <li>
            <span className="dot" style={{ background: X_CAUSE_COLORS.unknown }} />{' '}
            <strong>X (不定 / 伝播)</strong> — オレンジ
          </li>
        </ul>
        {simActive && snapshot?.oscillating && (
          <div className="warn-banner">
            発振ループを検出したため一部信号を X (マゼンタ) に安定化しました
          </div>
        )}
      </div>

      <div className="inspector-section">
        <div className="section-title">クイック操作ヒント</div>
        <ul className="tips-list">
          <li>
            <strong>端子を左クリック</strong> → 別の端子をクリックで簡単配線
          </li>
          <li>
            <strong>スイッチ/ボタン/クロック</strong>をクリックでリアルタイム操作
          </li>
          <li>
            <strong>右クリック</strong> → ネットラベル・回転・複製などのメニュー
          </li>
          <li>
            <strong>トラックパッド</strong>: 二本指で上下左右移動 / ピンチでキャンバス拡大縮小
          </li>
          <li>
            <strong>マウス</strong>: ホイールでズーム / 中ドラッグ or
            Space+ドラッグで移動（下部バーで「自動 / トラックパッド / マウス」切替可）
          </li>
        </ul>
      </div>
    </>
  );
};
