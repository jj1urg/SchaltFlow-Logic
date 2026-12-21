import React, { useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  FilePlus2,
  GripVertical,
  HelpCircle,
  RotateCcw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  buildAutoSymbolPins,
  computeAutoSymbolSize,
  resolveCircuitSymbolPins,
} from '../core/catalog';
import {
  exportDotGraph,
  exportJsonNetlist,
  exportVerilog,
  HdlSourceFile,
  ImportOptions,
  inferTopModuleName,
  inspectHdlSourceFile,
  listModuleNamesInFiles,
} from '../core/hdl';
import {
  clampMemAddrBits,
  encodeMemoryProps,
  getDataBitMask,
  getMemoryPageRange,
  HEX_EDITOR_PAGE_SIZE,
  materializeMemoryArray,
} from '../core/memoryData';
import { SAMPLE_VERILOG_SNIPPET } from '../core/samples';
import {
  CircuitDocument,
  GateInstance,
  ModuleSymbolConfig,
  ModuleSymbolPin,
  PinSide,
  ProjectDocument,
} from '../core/types';
import { OverbarText, SvgOverbarSpans } from './OverbarText';

// --- 1. Verilog / SystemVerilog Multi-File Import Modal ---

export const VerilogImportModal: React.FC<{
  onClose: () => void;
  onImportFiles: (
    files: HdlSourceFile[],
    options?: Pick<ImportOptions, 'topModuleName' | 'projectName'>,
  ) => string[];
}> = ({ onClose, onImportFiles }) => {
  const [files, setFiles] = useState<HdlSourceFile[]>([
    { name: 'sample.sv', content: SAMPLE_VERILOG_SNIPPET },
  ]);
  const [activeIdx, setActiveIdx] = useState(0);
  const [projectName, setProjectName] = useState('');
  const [selectedTopModule, setSelectedTopModule] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const safeIdx = Math.min(activeIdx, Math.max(0, files.length - 1));
  const activeFile = files[safeIdx] ?? { name: 'untitled.sv', content: '' };
  const detectedModules = useMemo(() => listModuleNamesInFiles(files), [files]);
  const inferredTop = useMemo(() => inferTopModuleName(files), [files]);

  const loadFileList = (fileList: FileList | File[], append: boolean) => {
    const arr = Array.from(fileList);
    if (arr.length === 0) return;
    void Promise.all(
      arr.map(async (f) => ({
        name: f.name,
        content: await f.text(),
      })),
    ).then((loaded) => {
      const accepted: HdlSourceFile[] = [];
      const skippedMsgs: string[] = [];
      for (const item of loaded) {
        const check = inspectHdlSourceFile(item);
        if (check.valid) {
          accepted.push(item);
        } else {
          skippedMsgs.push(`"${item.name}" を除外しました（${check.reason ?? '未対応形式'}）`);
        }
      }

      if (accepted.length === 0) {
        setError(
          skippedMsgs.length === 1
            ? skippedMsgs[0]
            : `選択された ${loaded.length} ファイルはいずれも有効な Verilog/SystemVerilog ではありませんでした（${skippedMsgs.slice(0, 3).join(' / ')}）。`,
        );
        return;
      }

      setFiles((prev) => {
        if (!append) {
          setActiveIdx(0);
          return accepted;
        }
        // Replace existing files with the same name, append new ones
        const next = [...prev];
        for (const item of accepted) {
          const dupIdx = next.findIndex((x) => x.name === item.name);
          if (dupIdx !== -1) next[dupIdx] = item;
          else next.push(item);
        }
        setActiveIdx(next.length - 1);
        return next;
      });
      setError(null);
      setWarnings(skippedMsgs);
    });
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>, append: boolean) => {
    if (e.target.files && e.target.files.length > 0) {
      loadFileList(e.target.files, append);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      // If only untouched sample is present, replace it; otherwise append!
      const isDefaultSample =
        files.length === 1 &&
        files[0].name === 'sample.sv' &&
        files[0].content === SAMPLE_VERILOG_SNIPPET;
      loadFileList(e.dataTransfer.files, !isDefaultSample);
    }
  };

  const handleUpdateActiveContent = (content: string) => {
    setFiles((prev) => prev.map((f, idx) => (idx === safeIdx ? { ...f, content } : f)));
  };

  const handleRemoveFile = (idx: number) => {
    setFiles((prev) => {
      if (prev.length <= 1) return [{ name: 'untitled.sv', content: '' }];
      const next = prev.filter((_, i) => i !== idx);
      setActiveIdx((cur) => Math.min(cur, next.length - 1));
      return next;
    });
  };

  const handleAddEmptyTab = () => {
    setFiles((prev) => {
      const next = [...prev, { name: `module_${prev.length + 1}.sv`, content: '' }];
      setActiveIdx(next.length - 1);
      return next;
    });
  };

  const handleImport = () => {
    try {
      setError(null);
      const warns = onImportFiles(files, {
        topModuleName: selectedTopModule || undefined,
        projectName: projectName.trim() || undefined,
      });
      setWarnings(warns);
      if (warns.length === 0) onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`modal-card wide ${isDragOver ? 'modal-drop-active' : ''}`}
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragOver(true);
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
      >
        <div className="modal-header">
          <div className="modal-title">
            <FileCode2 size={16} /> Verilog / SystemVerilog インポート（複数ファイル対応）
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted-text">
            1 つまたは複数の <code>.v</code> / <code>.sv</code> / <code>.svh</code>{' '}
            ファイルをまとめて読み込みます（ドラッグ＆ドロップ対応）。<code>package</code>{' '}
            専用ファイルやヘッダ定義ファイル・別ファイルに定義されたモジュール同士も自動で相互解決し、未定義の外部モジュールのみ仮モジュール
            (Stub) を生成します。
          </p>
          <div className="modal-actions-inline">
            <label className="pill-btn active-blue">
              <Upload size={13} /> <span>.v / .sv / .svh を選択（複数可）</span>
              <input
                type="file"
                accept=".v,.sv,.vh,.svh,.txt"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => handleFileInput(e, false)}
              />
            </label>
            <label className="pill-btn">
              <FilePlus2 size={13} /> <span>ファイルを追加</span>
              <input
                type="file"
                accept=".v,.sv,.vh,.svh,.txt"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => handleFileInput(e, true)}
              />
            </label>
            <button className="pill-btn" onClick={handleAddEmptyTab}>
              新規タブ追加
            </button>
            <button
              className="pill-btn"
              onClick={() => {
                setFiles([{ name: 'sample.sv', content: SAMPLE_VERILOG_SNIPPET }]);
                setActiveIdx(0);
              }}
            >
              サンプル貼付
            </button>
          </div>

          <div className="hdl-import-meta-row">
            <label className="hdl-meta-field">
              <span>HDL プロジェクト名</span>
              <input
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder={selectedTopModule || detectedModules[0]?.name || '自動（トップ名）'}
              />
            </label>
            <label className="hdl-meta-field">
              <span>トップモジュール指定</span>
              <select
                value={selectedTopModule}
                onChange={(e) => setSelectedTopModule(e.target.value)}
              >
                <option value="">
                  自動判定{inferredTop ? `（推定: ${inferredTop}）` : '（ルートモジュール）'}
                </option>
                {detectedModules.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name} ({m.fileName})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="hdl-file-tabs" role="tablist">
            {files.map((f, idx) => (
              <div
                key={`${f.name}-${idx}`}
                className={`hdl-import-tab ${idx === safeIdx ? 'active' : ''}`}
                onClick={() => setActiveIdx(idx)}
              >
                <span className="hdl-import-tab-name">{f.name}</span>
                <span className="hdl-import-tab-lines">
                  {f.content ? f.content.split(/\r?\n/).length : 0}行
                </span>
                {files.length > 1 && (
                  <button
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRemoveFile(idx);
                    }}
                    title="このファイルをリストから除外"
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            ))}
          </div>

          <textarea
            className="code-textarea"
            value={activeFile.content}
            onChange={(e) => handleUpdateActiveContent(e.target.value)}
            spellCheck={false}
            placeholder="ここに Verilog / SystemVerilog コードを記述するか、複数の .v / .sv ファイルをドロップしてください..."
          />
          {error && <div className="error-banner">{error}</div>}
          {warnings.length > 0 && (
            <div className="warn-banner">
              <strong>インポート完了（通知）:</strong>
              <ul>
                {warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <div className="modal-footer">
          <span className="muted-text" style={{ marginRight: 'auto' }}>
            読込対象: {files.length} ファイル
          </span>
          <button className="pill-btn" onClick={onClose}>
            閉じる
          </button>
          <button className="pill-btn active-green" onClick={handleImport}>
            {files.length > 1
              ? `${files.length} ファイルをまとめてインポート`
              : '回路としてインポート'}
          </button>
        </div>
      </div>
    </div>
  );
};

// --- 2. Netlist Export Modal ---

export const NetlistExportModal: React.FC<{
  project: ProjectDocument;
  circuitId: string;
  onClose: () => void;
  onCopied: () => void;
}> = ({ project, circuitId, onClose, onCopied }) => {
  const [format, setFormat] = useState<'verilog' | 'json' | 'dot'>('verilog');

  const content = useMemo(() => {
    if (format === 'verilog') return exportVerilog(project, circuitId);
    if (format === 'json') return exportJsonNetlist(project, circuitId);
    return exportDotGraph(project, circuitId);
  }, [format, project, circuitId]);

  const ext = format === 'verilog' ? 'v' : format === 'json' ? 'netlist.json' : 'dot';
  const circuitName = project.circuits[circuitId]?.name || 'circuit';

  const handleDownload = () => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${circuitName}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopy = () => {
    void navigator.clipboard.writeText(content).then(onCopied);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">ネットリスト エクスポート ({circuitName})</div>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <div className="tab-pills">
            <button
              className={`pill-btn ${format === 'verilog' ? 'active-blue' : ''}`}
              onClick={() => setFormat('verilog')}
            >
              Verilog HDL (.v)
            </button>
            <button
              className={`pill-btn ${format === 'json' ? 'active-blue' : ''}`}
              onClick={() => setFormat('json')}
            >
              構造化 JSON Netlist
            </button>
            <button
              className={`pill-btn ${format === 'dot' ? 'active-blue' : ''}`}
              onClick={() => setFormat('dot')}
            >
              Graphviz DOT (.dot)
            </button>
          </div>
          <textarea className="code-textarea" value={content} readOnly spellCheck={false} />
        </div>
        <div className="modal-footer">
          <button className="pill-btn" onClick={handleCopy}>
            <Copy size={13} /> コピー
          </button>
          <button className="pill-btn active-blue" onClick={handleDownload}>
            <Download size={13} /> ダウンロード
          </button>
        </div>
      </div>
    </div>
  );
};

// --- 3. Module Symbol Editor Modal ---

const SYMBOL_SIDES: { side: PinSide; label: string; orderHint: string }[] = [
  { side: 'left', label: '左 (Left)', orderHint: '上から順' },
  { side: 'right', label: '右 (Right)', orderHint: '上から順' },
  { side: 'top', label: '上 (Top)', orderHint: '左から順' },
  { side: 'bottom', label: '下 (Bottom)', orderHint: '左から順' },
];

function groupPinsBySide(list: ModuleSymbolPin[]): Record<PinSide, ModuleSymbolPin[]> {
  const groups: Record<PinSide, ModuleSymbolPin[]> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };
  const sorted = [...list].sort((a, b) => a.order - b.order);
  for (const p of sorted) {
    groups[p.side].push({ ...p });
  }
  return groups;
}

function flattenSideGroups(groups: Record<PinSide, ModuleSymbolPin[]>): ModuleSymbolPin[] {
  const result: ModuleSymbolPin[] = [];
  let order = 0;
  for (const { side } of SYMBOL_SIDES) {
    for (const p of groups[side]) {
      result.push({ ...p, side, order: order++ });
    }
  }
  return result;
}

export const SymbolEditorModal: React.FC<{
  circuit: CircuitDocument;
  onClose: () => void;
  onSave: (config: ModuleSymbolConfig) => void;
  onResetToAuto: () => void;
}> = ({ circuit, onClose, onSave, onResetToAuto }) => {
  const initialPins = useMemo(() => resolveCircuitSymbolPins(circuit), [circuit]);
  const initialAutoSize = useMemo(() => computeAutoSymbolSize(initialPins, 'live'), [initialPins]);

  const [width, setWidth] = useState(circuit.symbolConfig?.width ?? initialAutoSize.width);
  const [height, setHeight] = useState(circuit.symbolConfig?.height ?? initialAutoSize.height);
  const [groups, setGroups] = useState<Record<PinSide, ModuleSymbolPin[]>>(() =>
    groupPinsBySide(initialPins),
  );
  const [mode, setMode] = useState<'auto' | 'custom'>(circuit.symbolConfig ? 'custom' : 'auto');
  const [focusedInputId, setFocusedInputId] = useState<string | null>(null);
  const [dragPinId, setDragPinId] = useState<string | null>(null);
  const [dropSide, setDropSide] = useState<PinSide | null>(null);
  const [dropRowHint, setDropRowHint] = useState<{
    portGateId: string;
    position: 'before' | 'after';
  } | null>(null);

  const flatPins = useMemo(() => flattenSideGroups(groups), [groups]);
  const hasSavedCustomConfig = Boolean(circuit.symbolConfig);
  const canResetToAuto = mode === 'custom';

  const updatePinName = (side: PinSide, portGateId: string, name: string) => {
    setGroups((prev) => ({
      ...prev,
      [side]: prev[side].map((p) => (p.portGateId === portGateId ? { ...p, name } : p)),
    }));
    setMode('custom');
  };

  const movePinToSide = (
    portGateId: string,
    targetSide: PinSide,
    targetPinId?: string,
    position: 'before' | 'after' = 'after',
  ) => {
    let moving: ModuleSymbolPin | null = null;
    const next: Record<PinSide, ModuleSymbolPin[]> = {
      left: [],
      right: [],
      top: [],
      bottom: [],
    };
    for (const { side } of SYMBOL_SIDES) {
      for (const p of groups[side]) {
        if (p.portGateId === portGateId) {
          moving = { ...p, side: targetSide };
        } else {
          next[side].push(p);
        }
      }
    }
    if (!moving) return;

    const list = next[targetSide];
    if (targetPinId) {
      const idx = list.findIndex((p) => p.portGateId === targetPinId);
      if (idx >= 0) {
        const insertIdx = position === 'before' ? idx : idx + 1;
        list.splice(insertIdx, 0, moving);
      } else {
        list.push(moving);
      }
    } else {
      list.push(moving);
    }

    const prevOrder = SYMBOL_SIDES.flatMap(({ side }) =>
      groups[side].map((p) => `${side}:${p.portGateId}`),
    ).join(',');
    const nextOrder = SYMBOL_SIDES.flatMap(({ side }) =>
      next[side].map((p) => `${side}:${p.portGateId}`),
    ).join(',');
    if (prevOrder === nextOrder) return;

    setGroups(next);
    setMode('custom');
  };

  const stepPinOrder = (side: PinSide, portGateId: string, delta: -1 | 1) => {
    const list = [...groups[side]];
    const idx = list.findIndex((p) => p.portGateId === portGateId);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return;
    const [item] = list.splice(idx, 1);
    list.splice(nextIdx, 0, item);
    setGroups({ ...groups, [side]: list });
    setMode('custom');
  };

  const handleResetToAuto = () => {
    const autoPins = buildAutoSymbolPins(circuit);
    const autoSize = computeAutoSymbolSize(autoPins, 'live');
    setGroups(groupPinsBySide(autoPins));
    setWidth(autoSize.width);
    setHeight(autoSize.height);
    setMode('auto');
  };

  const handleSave = () => {
    if (mode === 'auto') {
      if (hasSavedCustomConfig) {
        onResetToAuto();
      }
      onClose();
      return;
    }
    onSave({ width, height, pins: flatPins });
    onClose();
  };

  const clearDragState = () => {
    setDragPinId(null);
    setDropSide(null);
    setDropRowHint(null);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-row">
            <span className="modal-title">
              モジュールシンボル定義 — <OverbarText text={circuit.name} />
            </span>
            <span className={`symbol-mode-pill ${mode}`}>
              {mode === 'custom' ? 'カスタム定義' : '自動定義（XY座標・向きに連動）'}
            </span>
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <p className="muted-text">
            端子をつかんで同じグループ内で並び替えたり、別の配置辺グループ（左／右／上／下）へドロップして配置を変更できます。未変更時はキャンバス上の
            IN/OUT 座標（Y→X昇順）と端子向きから自動定義されます。
          </p>
          <div className="symbol-editor-grid">
            <div className="symbol-editor-controls">
              <div className="symbol-size-row">
                <div className="field-row">
                  <label>シンボル幅 (px)</label>
                  <input
                    type="number"
                    step={20}
                    min={100}
                    max={480}
                    value={width}
                    onChange={(e) => {
                      const nextW = Math.max(100, Number(e.target.value) || 160);
                      if (nextW !== width) {
                        setWidth(nextW);
                        setMode('custom');
                      }
                    }}
                  />
                </div>
                <div className="field-row">
                  <label>シンボル高さ (px)</label>
                  <input
                    type="number"
                    step={20}
                    min={80}
                    max={400}
                    value={height}
                    onChange={(e) => {
                      const nextH = Math.max(80, Number(e.target.value) || 120);
                      if (nextH !== height) {
                        setHeight(nextH);
                        setMode('custom');
                      }
                    }}
                  />
                </div>
              </div>

              {flatPins.length === 0 ? (
                <div className="warn-banner">
                  この回路にはまだ「モジュール入力 (IN)」または「モジュール出力
                  (OUT)」が配置されていません。
                </div>
              ) : (
                <div className="symbol-side-groups">
                  {SYMBOL_SIDES.map(({ side, label, orderHint }) => {
                    const list = groups[side];
                    const isGroupDrop = dropSide === side;
                    return (
                      <div
                        key={side}
                        className={`symbol-side-group ${isGroupDrop ? 'drop-target' : ''}`}
                        onDragOver={(e) => {
                          if (!dragPinId) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dropSide !== side) setDropSide(side);
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            if (dropSide === side) setDropSide(null);
                            setDropRowHint((prev) =>
                              prev && list.some((p) => p.portGateId === prev.portGateId)
                                ? null
                                : prev,
                            );
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const fromId =
                            e.dataTransfer.getData('application/schaltflow-logic-symbol-pin') ||
                            dragPinId;
                          if (fromId) {
                            movePinToSide(fromId, side);
                          }
                          clearDragState();
                        }}
                      >
                        <div className="symbol-side-group-hdr">
                          <span className="symbol-side-title">{label}</span>
                          <span className="symbol-side-meta">
                            {list.length}本 · {orderHint}
                          </span>
                        </div>

                        {list.length === 0 ? (
                          <div className="symbol-side-empty">ここに端子をドラッグ＆ドロップ</div>
                        ) : (
                          <div className="symbol-pin-list">
                            {list.map((p, idx) => {
                              const isDragging = dragPinId === p.portGateId;
                              const isBefore =
                                dropRowHint?.portGateId === p.portGateId &&
                                dropRowHint.position === 'before';
                              const isAfter =
                                dropRowHint?.portGateId === p.portGateId &&
                                dropRowHint.position === 'after';
                              return (
                                <div
                                  key={p.portGateId}
                                  className={`symbol-pin-row ${isDragging ? 'dragging-pin' : ''} ${isBefore ? 'drop-before' : ''} ${isAfter ? 'drop-after' : ''}`}
                                  draggable={focusedInputId !== p.portGateId}
                                  onDragStart={(e) => {
                                    const tag = (e.target as HTMLElement).tagName;
                                    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON') {
                                      e.preventDefault();
                                      return;
                                    }
                                    e.dataTransfer.setData(
                                      'application/schaltflow-logic-symbol-pin',
                                      p.portGateId,
                                    );
                                    e.dataTransfer.effectAllowed = 'move';
                                    setDragPinId(p.portGateId);
                                  }}
                                  onDragOver={(e) => {
                                    if (!dragPinId || dragPinId === p.portGateId) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    e.dataTransfer.dropEffect = 'move';
                                    const rect = e.currentTarget.getBoundingClientRect();
                                    const position: 'before' | 'after' =
                                      e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                                    if (dropSide !== side) setDropSide(side);
                                    setDropRowHint((prev) =>
                                      prev &&
                                      prev.portGateId === p.portGateId &&
                                      prev.position === position
                                        ? prev
                                        : { portGateId: p.portGateId, position },
                                    );
                                  }}
                                  onDrop={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const fromId =
                                      e.dataTransfer.getData(
                                        'application/schaltflow-logic-symbol-pin',
                                      ) || dragPinId;
                                    if (fromId && fromId !== p.portGateId) {
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      const position: 'before' | 'after' =
                                        e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                                      movePinToSide(fromId, side, p.portGateId, position);
                                    }
                                    clearDragState();
                                  }}
                                  onDragEnd={clearDragState}
                                >
                                  <span
                                    className="symbol-pin-grip"
                                    title="ドラッグして並び替え・別グループへ移動"
                                  >
                                    <GripVertical size={13} />
                                  </span>
                                  <span className={`dir-tag ${p.dir}`}>{p.dir.toUpperCase()}</span>
                                  <input
                                    className="symbol-pin-name-input"
                                    value={p.name}
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onFocus={() => setFocusedInputId(p.portGateId)}
                                    onBlur={() => setFocusedInputId(null)}
                                    onChange={(e) =>
                                      updatePinName(side, p.portGateId, e.target.value)
                                    }
                                    placeholder="例: ~{RST}"
                                  />
                                  <span className="symbol-pin-bw">{p.bitWidth}b</span>
                                  <select
                                    className="symbol-pin-side-select"
                                    value={side}
                                    onMouseDown={(e) => e.stopPropagation()}
                                    onChange={(e) =>
                                      movePinToSide(p.portGateId, e.target.value as PinSide)
                                    }
                                    title="配置辺を変更"
                                    aria-label={`${p.name} の配置辺`}
                                  >
                                    <option value="left">左</option>
                                    <option value="right">右</option>
                                    <option value="top">上</option>
                                    <option value="bottom">下</option>
                                  </select>
                                  <div className="symbol-pin-step-btns">
                                    <button
                                      type="button"
                                      className="palette-act-btn"
                                      disabled={idx === 0}
                                      onClick={() => stepPinOrder(side, p.portGateId, -1)}
                                      title="1つ前へ移動"
                                    >
                                      <ChevronUp size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="palette-act-btn"
                                      disabled={idx === list.length - 1}
                                      onClick={() => stepPinOrder(side, p.portGateId, 1)}
                                      title="1つ後ろへ移動"
                                    >
                                      <ChevronDown size={12} />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Live Symbol Preview */}
            <div className="symbol-preview-box">
              <svg width="260" height="220" viewBox="-130 -110 260 220">
                <rect
                  x={-Math.min(100, width / 2)}
                  y={-Math.min(80, height / 2)}
                  width={Math.min(200, width)}
                  height={Math.min(160, height)}
                  rx={10}
                  fill="#162033"
                  stroke="#38bdf8"
                  strokeWidth={2}
                />
                <text
                  x="0"
                  y="4"
                  textAnchor="middle"
                  fill="#e2e8f0"
                  fontSize="12"
                  fontWeight="700"
                  fontFamily="monospace"
                >
                  <SvgOverbarSpans text={circuit.name} />
                </text>
                {(['left', 'right', 'top', 'bottom'] as PinSide[]).map((side) => {
                  const list = groups[side];
                  const bw = Math.min(100, width / 2);
                  const bh = Math.min(80, height / 2);
                  return list.map((p, i) => {
                    const offset = (i - (list.length - 1) / 2) * 24;
                    const cx = side === 'left' ? -bw : side === 'right' ? bw : offset;
                    const cy = side === 'top' ? -bh : side === 'bottom' ? bh : offset;
                    return (
                      <g key={p.portGateId}>
                        <circle
                          cx={cx}
                          cy={cy}
                          r={4.5}
                          fill={p.dir === 'in' ? '#22c55e' : '#38bdf8'}
                        />
                        <text
                          x={side === 'left' ? cx + 8 : side === 'right' ? cx - 8 : cx}
                          y={side === 'top' ? cy + 14 : side === 'bottom' ? cy - 10 : cy + 3}
                          textAnchor={
                            side === 'left' ? 'start' : side === 'right' ? 'end' : 'middle'
                          }
                          fill="#cbd5e1"
                          fontSize="9.5"
                          fontFamily="monospace"
                        >
                          <SvgOverbarSpans text={p.name} />
                        </text>
                      </g>
                    );
                  });
                })}
              </svg>
            </div>
          </div>
        </div>
        <div className="modal-footer symbol-modal-footer">
          <div className="symbol-footer-left">
            {canResetToAuto && (
              <button
                type="button"
                className="pill-btn"
                onClick={handleResetToAuto}
                title="カスタム設定を解除し、キャンバス座標（Y→X昇順）と端子向きによる自動定義へ戻します"
              >
                <RotateCcw size={13} />
                <span>自動定義に戻す</span>
              </button>
            )}
          </div>
          <div className="symbol-footer-right">
            <button className="pill-btn" onClick={onClose}>
              キャンセル
            </button>
            <button className="pill-btn active-green" onClick={handleSave}>
              {mode === 'auto' && hasSavedCustomConfig ? '自動定義で保存' : 'シンボル設定を保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

// --- 4. RAM / ROM Hex Memory Editor Modal ---

export const MemoryEditorModal: React.FC<{
  gate: GateInstance;
  liveRam?: number[];
  onClose: () => void;
  onSave: (patch: { memoryData?: number[]; memorySparse?: Record<string, number> }) => void;
}> = ({ gate, liveRam, onClose, onSave }) => {
  const addrBits = clampMemAddrBits(gate.props.addrBits, 4);
  const dataBits = Math.max(1, Math.min(32, gate.props.dataBits ?? 4));
  const size = 1 << addrBits;
  const maxVal = getDataBitMask(dataBits);
  const hexDigits = Math.ceil(dataBits / 4);
  const addrHexDigits = Math.max(2, Math.ceil(addrBits / 4));

  const [cells, setCells] = useState<number[]>(() => {
    if (liveRam) {
      return Array.from({ length: size }, (_, i) => ((liveRam[i] ?? 0) & maxVal) >>> 0);
    }
    return materializeMemoryArray(gate.props, size, maxVal);
  });
  const [pageIndex, setPageIndex] = useState(0);
  const [jumpInput, setJumpInput] = useState('');

  const page = getMemoryPageRange(size, pageIndex, HEX_EDITOR_PAGE_SIZE);
  const nonZeroCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i < cells.length; i++) if (cells[i] !== 0) n += 1;
    return n;
  }, [cells]);

  const updateCell = (idx: number, raw: string) => {
    const parsed = parseInt(raw, 16);
    setCells((prev) => {
      const next = prev.slice();
      next[idx] = Number.isNaN(parsed) ? 0 : (parsed & maxVal) >>> 0;
      return next;
    });
  };

  const handleJumpAddress = () => {
    const cleaned = jumpInput.trim().replace(/^0x/i, '');
    const addr = parseInt(cleaned, 16);
    if (Number.isNaN(addr) || addr < 0) return;
    const clamped = Math.min(size - 1, addr);
    setPageIndex(Math.floor(clamped / HEX_EDITOR_PAGE_SIZE));
  };

  const visibleIndices: number[] = [];
  for (let i = page.startAddr; i <= page.endAddr; i++) visibleIndices.push(i);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            {gate.type} HEX エディタ — <OverbarText text={gate.label || gate.id} /> (
            {size.toLocaleString()} × {dataBits} bit)
          </div>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <div className="modal-body">
          <div className="modal-actions-inline">
            <button className="pill-btn" onClick={() => setCells(new Array(size).fill(0))}>
              全て 0 クリア
            </button>
            <button
              className="pill-btn"
              onClick={() => setCells(Array.from({ length: size }, (_, i) => (i & maxVal) >>> 0))}
            >
              0, 1, 2... 連番
            </button>
            <span className="hex-meta-pill">
              非ゼロ: {nonZeroCount.toLocaleString()} / {size.toLocaleString()}
            </span>
          </div>
          {page.pageCount > 1 && (
            <div className="hex-pager">
              <button
                type="button"
                className="pill-btn"
                disabled={page.pageIndex <= 0}
                onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
              >
                ◀ 前ページ
              </button>
              <span className="hex-pager-info">
                Page {page.pageIndex + 1} / {page.pageCount} (0x
                {page.startAddr.toString(16).toUpperCase().padStart(addrHexDigits, '0')}–0x
                {page.endAddr.toString(16).toUpperCase().padStart(addrHexDigits, '0')})
              </span>
              <button
                type="button"
                className="pill-btn"
                disabled={page.pageIndex >= page.pageCount - 1}
                onClick={() => setPageIndex((p) => Math.min(page.pageCount - 1, p + 1))}
              >
                次ページ ▶
              </button>
              <div className="hex-jump-group">
                <input
                  className="hex-jump-input"
                  placeholder="0x100"
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleJumpAddress();
                  }}
                />
                <button type="button" className="pill-btn" onClick={handleJumpAddress}>
                  移動
                </button>
              </div>
            </div>
          )}
          <div className="hex-grid">
            {visibleIndices.map((idx) => {
              const val = cells[idx] ?? 0;
              return (
                <div key={idx} className="hex-cell">
                  <span className="hex-addr">
                    0x{idx.toString(16).toUpperCase().padStart(addrHexDigits, '0')}
                  </span>
                  <input
                    value={val.toString(16).toUpperCase().padStart(hexDigits, '0')}
                    onChange={(e) => updateCell(idx, e.target.value)}
                  />
                </div>
              );
            })}
          </div>
        </div>
        <div className="modal-footer">
          <button className="pill-btn" onClick={onClose}>
            キャンセル
          </button>
          <button
            className="pill-btn active-green"
            onClick={() => {
              onSave(encodeMemoryProps(cells, maxVal));
              onClose();
            }}
          >
            メモリ内容を適用
          </button>
        </div>
      </div>
    </div>
  );
};

// --- 5. Help Guide & Keyboard Shortcuts Modal ---

export const ShortcutsModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});

  const tocItems = [
    { id: 'basic', label: '1. 基本操作' },
    { id: 'sim', label: '2. 実行・4値信号' },
    { id: 'shortcuts', label: '3. ショートカット' },
    { id: 'modules', label: '4. モジュール・階層' },
    { id: 'tools', label: '5. ウォッチ・メモリ・保存' },
    { id: 'touch', label: '6. タッチ操作' },
    { id: 'hdl', label: '7. HDL連携 (任意)' },
  ];

  const scrollToSection = (id: string) => {
    sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const mouseRows: [string, string][] = [
    [
      'パーツ配置 / 差し替え',
      '左パレットからドラッグ＆ドロップ（またはクリック）で配置。既存パーツの上へ別パーツをドロップすると、接続配線を保ったままパーツを差し替えられます（右クリック／インスペクタからも実行可）。',
    ],
    [
      '左クリック (端子 → 端子)',
      'ワイヤーを接続（既存ワイヤー上のクリックで T 字分岐接続、自由配線モード中は途中クリックで経由点追加）。同一出力からの分岐は共通幹線を共有し、分岐点にハンダドットが付きます。',
    ],
    [
      'ワイヤー編集 / 再延長',
      '選択中のワイヤーの線分や角ハンドルをドラッグして経路を手動調整できます。パーツ削除等で未接続になった終端（中抜きリング）からは、そのまま配線を延長・他端子へ再統合できます。',
    ],
    [
      'ダブルクリック (ワイヤー)',
      'ネットラベルを素早く設定（同じ名前の TUNNEL やラベル付きワイヤー同士は論理的に接続）。',
    ],
    [
      '右クリック',
      'パーツ差し替え・配線を残して削除・ネットラベル・90°回転・複製・ウォッチ登録・モジュール表示切替・全配線再レイアウト等のメニューを表示。',
    ],
    [
      'ドラッグ (パーツ / 空き領域)',
      'パーツの移動（接続ワイヤーは自動追従）/ 空き領域ドラッグで複数パーツを範囲選択。',
    ],
    [
      'トラックパッド / マウス移動',
      'トラックパッド: 二本指で移動・ピンチでズーム。マウス: ホイールでカーソル位置ズーム、中ドラッグ / Space+ドラッグ / Shift+ホイールで移動（下部バーで自動・トラックパッド・マウス切替可）。',
    ],
  ];

  const shortcutRows: [string, string][] = [
    ['R', '選択中のパーツを 90° 回転'],
    ['L', '選択中ワイヤーにネットラベルを設定'],
    ['G', 'グリッド自動配線 / 自由配線モード切替'],
    ['F', '回路全体が画面に収まるようにフィット表示'],
    ['Space (単押し) / S', 'クロック自動発振 ON/OFF / クロックを 1 ステップ進める'],
    ['Ctrl+C / Ctrl+V / Ctrl+D', 'コピー / ペースト / 複製'],
    ['Ctrl+Z / Ctrl+Y (Ctrl+Shift+Z)', '元に戻す / やり直す'],
    ['Ctrl+A / Delete (Backspace)', '全選択 / 選択項目を削除'],
    ['Escape', '配線キャンセル / 選択解除'],
    ['?', 'この操作ガイド・ショートカット画面を開閉'],
  ];

  const signalLegend: { code: string; label: string; color: string; dashed?: boolean }[] = [
    { code: '0', label: 'LOW (0)', color: '#64748b' },
    { code: '1', label: 'HIGH (1)', color: '#22c55e' },
    { code: 'Z', label: '未接続 / Hi-Z', color: '#3b82f6', dashed: true },
    { code: 'X', label: '0/1 バス衝突', color: '#ef4444' },
    { code: 'X', label: '発振ループ', color: '#ec4899' },
    { code: 'X', label: '不定 / 伝播', color: '#f97316' },
    { code: 'X', label: '未実装 Stub', color: '#f59e0b' },
  ];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide help-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title">
            <HelpCircle size={16} />
            操作ガイド・機能一覧・キーボードショートカット
          </div>
          <button className="icon-btn" onClick={onClose} title="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="help-toc" role="navigation" aria-label="目次">
          {tocItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className="help-toc-pill"
              onClick={() => scrollToSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="modal-body help-modal-body">
          {/* 1. 基本操作（最優先） */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['basic'] = el;
            }}
          >
            <h3 className="help-section-title">1. 基本操作（パーツ配置・配線・移動）</h3>
            <table className="shortcut-table">
              <tbody>
                {mouseRows.map(([k, desc]) => (
                  <tr key={k}>
                    <td>
                      <kbd>{k}</kbd>
                    </td>
                    <td>{desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="help-tip">
              <strong>否定信号の上線表記:</strong> ラベル・端子名・ネット名に{' '}
              <code>~&#123;RST&#125;</code> や <code>WR_~&#123;EN&#125;</code> のように書くと、
              <span className="help-overbar-sample">
                <OverbarText text="~{RST}" />
              </span>{' '}
              ・{' '}
              <span className="help-overbar-sample">
                <OverbarText text="WR_~{EN}" />
              </span>{' '}
              のように否定バー付きで表示されます。
            </div>
          </section>

          {/* 2. シミュレーション実行 & 4値信号 */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['sim'] = el;
            }}
          >
            <h3 className="help-section-title">2. シミュレーション実行 ＆ 4 値信号の見方</h3>
            <ul className="help-list">
              <li>
                <strong>入力パーツの直接操作:</strong> トグルスイッチ・モジュール入力 (
                <code>IN</code>)・クロック (<code>CLK</code>) はクリックで即座に 0/1
                切替、プッシュボタン (<code>BTN</code>) は押下中のみ 1
                になります（多ビット入力は右インスペクタから <code>0xA</code> 等で変更可）。
              </li>
              <li>
                <strong>リアルタイム / 編集・実行分離モード:</strong>{' '}
                通常は編集と同時に動く「リアルタイム」が便利です。規模が大きい回路では上部バーで「分離モード」に切り替えると、編集中は計算を止め、実行開始時にネットリストを事前コンパイルして高速に動作します（数値表示器の基数・小数点位置は実行中も変更可能）。
              </li>
              <li>
                <strong>クロック制御:</strong> 上部バーの再生ボタン（または <kbd>Space</kbd>
                ）で自動発振（0.5〜20 Hz 調整可）、ステップボタン（または <kbd>S</kbd>
                ）で 1 回だけ反転、リセットボタンで全 FF・レジスタ・カウンタを初期値へ戻します。
              </li>
              <li>
                <strong>異なるビット幅の接続:</strong> 不足する上位ビットは <code>0</code>{' '}
                で自動補完（全 <code>Z</code> や全 <code>X</code>{' '}
                はそのまま維持）、超過する上位ビットは切り捨てられます。
              </li>
            </ul>
            <div className="help-signal-grid">
              {signalLegend.map((s) => (
                <div key={`${s.code}-${s.label}`} className="help-signal-chip">
                  <span
                    className={`help-signal-line${s.dashed ? ' dashed' : ''}`}
                    style={{ borderColor: s.color }}
                  />
                  <span className="help-signal-code" style={{ color: s.color }}>
                    {s.code}
                  </span>
                  <span className="help-signal-label">{s.label}</span>
                </div>
              ))}
            </div>
          </section>

          {/* 3. キーボードショートカット */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['shortcuts'] = el;
            }}
          >
            <h3 className="help-section-title">3. キーボードショートカット一覧</h3>
            <table className="shortcut-table">
              <tbody>
                {shortcutRows.map(([k, desc]) => (
                  <tr key={k}>
                    <td>
                      <kbd>{k}</kbd>
                    </td>
                    <td>{desc}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          {/* 4. モジュール・階層設計・ライブ中身表示 */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['modules'] = el;
            }}
          >
            <h3 className="help-section-title">
              4. モジュール（サブ回路）・階層設計 ＆ ライブ中身表示
            </h3>
            <ul className="help-list">
              <li>
                <strong>モジュールの作り方とタブ管理:</strong> 上部タブバーの <code>+</code>{' '}
                で新しい回路タブを作り、入出力ポート (<code>IN</code> / <code>OUT</code>)
                を配置すると、左パレットの「カスタムモジュール」から別回路へ部品として配置できます。タブはドラッグで並び替え、
                <strong>ダブルクリックで名前変更</strong>
                （パレットの鉛筆ボタンからも可）ができます。
              </li>
              <li>
                <strong>タブを閉じる ＆ モジュール削除の違い:</strong> 上部タブの <code>×</code>{' '}
                でタブを閉じても、
                <strong>
                  左パレットの「カスタムモジュール」欄からは消えず、モジュール自体は残ります
                </strong>
                （全タブを閉じてスタート画面になっても保持され、パレットからいつでもタブを開き直せます）。モジュール自体を削除したい場合は、
                <strong>左パレットの「カスタムモジュール」欄の削除（ゴミ箱）ボタン</strong>
                から削除してください。
              </li>
              <li>
                <strong>ライブ中身拡大ポップアップ（親の信号反映）:</strong>{' '}
                配置したサブモジュールを <strong>ダブルクリック</strong>
                （または分離実行中の長押し／右クリックメニュー）すると、親回路を動かしたまま内部信号のリアルタイム変化を拡大・パン閲覧できるポップアップが開きます。さらに中の子モジュールをダブルクリックして深く潜入し、上部のパンくずリストで戻れます。
              </li>
              <li>
                <strong>別タブで独立編集・単体テスト:</strong> モジュール定義を独立編集したい場合は{' '}
                <kbd>Shift + ダブルクリック</kbd>
                、右クリックメニュー、またはポップアップ上部の「別タブで編集」を使います。
              </li>
              <li>
                <strong>3 段階の表示モード:</strong> 上部バー（全体）またはインスペクタ（個別）で{' '}
                <code>ライブ中身</code>（4 値着色あり）/ <code>内部プレビュー</code>（軽量）/
                <code>IC ボックス</code> を切り替えられます。
              </li>
              <li>
                <strong>シンボル定義エディタ:</strong>{' '}
                モジュール枠サイズや各端子の配置辺（左・右・上・下）・並び順を 4
                辺ドラッグ＆ドロップでカスタマイズできます。未設定時はキャンバス上の座標と向きから自動配置され、「自動定義に戻す」でいつでも復帰可能です。
              </li>
            </ul>
          </section>

          {/* 5. ウォッチ・波形・メモリ・便利パーツ・保存 */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['tools'] = el;
            }}
          >
            <h3 className="help-section-title">
              5. ウォッチ・波形チャート・メモリ ＆ プロジェクト保存
            </h3>
            <ul className="help-list">
              <li>
                <strong>信号ウォッチ ＆ 波形チャート:</strong> 上部バーの「ウォッチ /
                波形」ボタン、またはワイヤー／パーツの右クリック「ウォッチに追加」で複数信号を登録できます。4
                値カラー付きの現在値（<code>自動 / HEX / BIN / DEC / SIGNED</code>）と最大 128
                ステップのタイムチャートを閲覧でき、波形ホバーで過去ステップの値を参照できます（登録信号は右インスペクタ下部にも常時表示）。
              </li>
              <li>
                <strong>RAM / ROM メモリ編集:</strong> RAM や ROM
                を選択してインスペクタ（または右クリック）の「メモリ HEX
                編集」を開くと、アドレス幅・データ幅や各番地の値を直接編集できます。
              </li>
              <li>
                <strong>バス整理・演算・順序回路の便利機能:</strong> <code>TUNNEL</code>
                （同名ネットの無線接続）、<code>SPLITTER</code>（バス分割・結合）、
                <code>BIT_EXT</code>（符号／ゼロ拡張）、<code>IFACE_BUNDLE</code>
                （名前付き信号束）、<code>NUM_DISPLAY</code>（固定小数点 <code>Q</code>{' '}
                表記対応）。また、比較器・乗算器は「符号あり (2 の補数)」に切替でき、FF / レジスタ /
                カウンタ / シフトレジスタは
                <strong>リセット極性（アクティブロー）・同期／非同期・非ゼロ初期値</strong>
                をインスペクタで設定できます。
              </li>
              <li>
                <strong>プロジェクト保存・読込・PWA:</strong>{' '}
                編集内容はブラウザへ自動保存されるほか、上部バーから <code>.sflogic.json</code>
                （旧 <code>.lcirc.json</code> も読込対応）{' '}
                形式で保存・読込、別プロジェクトのモジュール取り込みができます。ブラウザの「ホーム画面に追加
                / アプリをインストール」でオフライン利用にも対応しています。
              </li>
            </ul>
          </section>

          {/* 6. タッチ操作（スマホ・タブレット） */}
          <section
            className="help-section"
            ref={(el) => {
              sectionRefs.current['touch'] = el;
            }}
          >
            <h3 className="help-section-title">6. タッチ操作（スマートフォン・タブレット）</h3>
            <ul className="help-list">
              <li>
                <strong>移動・ズーム:</strong> 1 本指ドラッグで慣性付きキャンバス移動、2
                本指ピンチで拡大縮小。左右サイドバーはヘッダの開閉ボタンで収納できます。
              </li>
              <li>
                <strong>パーツ配置:</strong> 左パレットからキャンバスへ{' '}
                <strong>ドラッグ＆ドロップ</strong>
                （右方向スワイプ／長押しドラッグ）するとサイドバーが自動で閉じて配置、
                <strong>タップ</strong> するとパレットを開いたまま連続配置できます。
              </li>
              <li>
                <strong>移動・メニュー・配線編集:</strong> パーツは{' '}
                <strong>長押し（約 0.3 秒）→ そのままドラッグで移動</strong>
                、動かさず離すと右クリック相当のメニューが表示されます。配線は端子タップで接続でき、既存配線のタップまたは長押しドラッグで経路編集できます。
              </li>
              <li>
                <strong>ライブ中身ポップアップ:</strong> サブモジュールの{' '}
                <strong>ダブルタップ</strong>
                （分離実行中は長押し）で展開。上部の移動グリップでドラッグ移動、右下ハンドルでサイズ変更、パンくずリストは横スクロールに対応しています。
              </li>
            </ul>
          </section>

          {/* 7. HDL 連携（低優先度・オプション） */}
          <section
            className="help-section help-section-optional"
            ref={(el) => {
              sectionRefs.current['hdl'] = el;
            }}
          >
            <h3 className="help-section-title">
              7. HDL 連携・ネットリスト出力 <span className="help-badge">オプション</span>
            </h3>
            <ul className="help-list">
              <li>
                <strong>Verilog / SystemVerilog インポート ＆ 新規 HDL:</strong>{' '}
                上部バーの「HDL読込」から 1 つまたは複数の <code>.v</code> / <code>.sv</code>{' '}
                ファイルをまとめて読み込み、論理合成・自動配置配線して回路図化できます。「新規HDL」から直接コードを記述してモジュールを作成することも可能です（HDL
                付きモジュールのタブはシアン色で区別され、ドッキング HDL
                エディタで構文診断・再論理合成ができます）。
              </li>
              <li>
                <strong>ネットリスト エクスポート:</strong> 上部バーの「ネットリスト出力」から{' '}
                <strong>
                  Verilog-2001 (<code>.v</code>)
                </strong>
                （Xilinx ISE 14.7 互換・階層出力・順序回路やメモリ対応）、
                <strong>
                  構造化 JSON (<code>.netlist.json</code>)
                </strong>
                、
                <strong>
                  Graphviz DOT (<code>.dot</code>)
                </strong>{' '}
                を書き出せます。
              </li>
            </ul>
          </section>
        </div>

        <div className="modal-footer">
          <button className="pill-btn" onClick={onClose}>
            閉じる
          </button>
        </div>
      </div>
    </div>
  );
};
