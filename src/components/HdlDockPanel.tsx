import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FileCode2,
  FilePlus2,
  FolderGit2,
  GitFork,
  Package,
  PanelBottom,
  PanelRight,
  Pencil,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildHdlModuleTree,
  HdlModuleTreeNode,
  HdlSourceFile,
  listModuleNamesInFiles,
  listNonModuleProjectFiles,
} from '../core/hdl';
import {
  findSynthesisIgnoredLines,
  formatRustHdlDiagnostic,
  HdlDiagnostic,
  HdlIgnoredLine,
  validateHdlSource,
} from '../core/hdlDiagnostics';
import {
  copyCurrentLine,
  cutCurrentLine,
  deleteSelectedLines,
  duplicateSelectedLines,
  EditorEditResult,
  indentSelection,
  insertAutoIndentedNewline,
  moveSelectedLines,
  toggleLineComment,
} from '../core/hdlEditor';
import { CircuitDocument, HdlProjectBundle } from '../core/types';

export type HdlDockPosition = 'bottom' | 'right';

const HDL_KEYWORDS = new Set([
  'module',
  'endmodule',
  'input',
  'output',
  'inout',
  'wire',
  'reg',
  'logic',
  'bit',
  'assign',
  'always',
  'always_comb',
  'always_ff',
  'always_latch',
  'initial',
  'final',
  'parameter',
  'localparam',
  'begin',
  'end',
  'if',
  'else',
  'for',
  'while',
  'case',
  'casex',
  'casez',
  'endcase',
  'default',
  'posedge',
  'negedge',
  'edge',
  'generate',
  'endgenerate',
  'genvar',
  'function',
  'endfunction',
  'task',
  'endtask',
  'typedef',
  'struct',
  'enum',
  'import',
  'export',
  'package',
  'endpackage',
  'interface',
  'endinterface',
  'assert',
  'assume',
  'cover',
  'property',
  'endproperty',
  'sequence',
  'endsequence',
  'signed',
  'unsigned',
  'automatic',
  'static',
  'unique',
  'priority',
  'return',
]);

function highlightHdlLine(line: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|`[a-zA-Z_]\w*|\$[a-zA-Z_]\w*|\b\d[\d_]*'[sS]?[bhdoBHDO][0-9a-fA-FxXzZ_?]+\b|'[01xXzZ?]\b|\b\d[\d_]*\.\d[\d_]*(?:[eE][+-]?\d+)?\b|\b\d[\d_]*\b|\b[a-zA-Z_]\w*\b)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(line)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(line.slice(lastIdx, match.index));
    }
    const tok = match[0];
    if (tok.startsWith('//') || tok.startsWith('/*')) {
      nodes.push(
        <span key={key++} className="hdl-tok-comment">
          {tok}
        </span>,
      );
    } else if (tok.startsWith('"')) {
      nodes.push(
        <span key={key++} className="hdl-tok-str">
          {tok}
        </span>,
      );
    } else if (tok.startsWith('`')) {
      nodes.push(
        <span key={key++} className="hdl-tok-dir">
          {tok}
        </span>,
      );
    } else if (tok.startsWith('$')) {
      nodes.push(
        <span key={key++} className="hdl-tok-sys">
          {tok}
        </span>,
      );
    } else if (/^\d|^'/.test(tok)) {
      nodes.push(
        <span key={key++} className="hdl-tok-num">
          {tok}
        </span>,
      );
    } else if (HDL_KEYWORDS.has(tok)) {
      nodes.push(
        <span key={key++} className="hdl-tok-kw">
          {tok}
        </span>,
      );
    } else {
      nodes.push(tok);
    }
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < line.length) {
    nodes.push(line.slice(lastIdx));
  }
  return nodes.length > 0 ? nodes : [' '];
}

interface HdlDockPanelProps {
  circuit: CircuitDocument;
  activeCircuitId?: string;
  circuits: Record<string, CircuitDocument>;
  hdlProject?: HdlProjectBundle;
  dock: HdlDockPosition;
  editLocked: boolean;
  /** Incrementing trigger that opens the panel directly into edit mode (e.g. when creating a new HDL module) */
  autoEditTrigger?: number;
  onChangeDock: (dock: HdlDockPosition) => void;
  onSelectModuleHdl: (circuitId: string) => void;
  onOpenCircuitTab: (circuitId: string) => void;
  onSynthesize: (circuitId: string, newSource: string) => string[];
  onSynthesizeProject?: (
    hdlProjectId: string,
    files: HdlSourceFile[],
    topModuleName?: string,
  ) => string[];
  onCopied: () => void;
  onClose: () => void;
}

const getDefaultDockSize = (pos: HdlDockPosition): number => {
  if (pos !== 'bottom') return 450;
  if (typeof window === 'undefined') return 360;
  return Math.max(240, Math.min(Math.round(window.innerHeight * 0.4), window.innerHeight - 160));
};

export const HdlDockPanel: React.FC<HdlDockPanelProps> = ({
  circuit,
  activeCircuitId,
  circuits,
  hdlProject,
  dock,
  editLocked,
  autoEditTrigger,
  onChangeDock,
  onSelectModuleHdl,
  onOpenCircuitTab,
  onSynthesize,
  onSynthesizeProject,
  onCopied,
  onClose,
}) => {
  const savedModuleSource = circuit.hdlSource ?? circuit.hdlFileSource ?? '';
  const hasProjectBundle = Boolean(hdlProject && hdlProject.files.length > 0);
  const hasFullFile =
    !hasProjectBundle &&
    Boolean(
      circuit.hdlFileSource && circuit.hdlFileSource.trim() !== (circuit.hdlSource ?? '').trim(),
    );

  const [scope, setScope] = useState<'module' | 'project' | 'file'>(
    hasProjectBundle ? 'project' : 'module',
  );
  const [editing, setEditing] = useState(Boolean(autoEditTrigger && autoEditTrigger > 0));
  const [showTree, setShowTree] = useState(Boolean(hdlProject));
  const [renamingFileIdx, setRenamingFileIdx] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const lastAutoEditRef = useRef<number>(autoEditTrigger ?? 0);
  useEffect(() => {
    if (autoEditTrigger && autoEditTrigger !== lastAutoEditRef.current) {
      lastAutoEditRef.current = autoEditTrigger;
      setScope(hasProjectBundle ? 'project' : 'module');
      setEditing(true);
    }
  }, [autoEditTrigger, hasProjectBundle]);
  const [collapsedTree, setCollapsedTree] = useState<Record<string, boolean>>({});
  const [draft, setDraft] = useState(savedModuleSource);
  const [projFiles, setProjFiles] = useState<HdlSourceFile[]>(hdlProject?.files ?? []);
  const [projFileIdx, setProjFileIdx] = useState(0);
  const [projTopName, setProjTopName] = useState(hdlProject?.topModuleName ?? '');
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [dockSize, setDockSize] = useState(() => getDefaultDockSize(dock));
  const editorScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const undoStackRef = useRef<{ value: string; s: number; e: number }[]>([]);
  const redoStackRef = useRef<{ value: string; s: number; e: number }[]>([]);

  // Sync module draft when switching inspected circuit or after re-synthesis
  useEffect(() => {
    setDraft(savedModuleSource);
    setScope(hasProjectBundle ? 'project' : 'module');
    setRenamingFileIdx(null);
    setError(null);
    setWarnings([]);
    undoStackRef.current = [];
    redoStackRef.current = [];
  }, [circuit.id, savedModuleSource, hasProjectBundle]);

  // Sync HDL project bundle files & top module when bundle changes
  useEffect(() => {
    if (hdlProject) {
      setProjFiles(hdlProject.files.map((f) => ({ ...f })));
      setProjTopName(hdlProject.topModuleName);
      setShowTree(true);
      const matchIdx = circuit.hdlFileName
        ? hdlProject.files.findIndex((f) => f.name === circuit.hdlFileName)
        : 0;
      setProjFileIdx(matchIdx >= 0 ? matchIdx : 0);
    } else {
      setProjFiles([]);
      setProjTopName('');
      setShowTree(false);
    }
  }, [hdlProject, circuit.hdlFileName]);

  // Reset comfortable default size when switching dock orientation
  useEffect(() => {
    setDockSize(getDefaultDockSize(dock));
  }, [dock]);

  const safeProjIdx = Math.min(projFileIdx, Math.max(0, projFiles.length - 1));
  const activeProjFile = projFiles[safeProjIdx] ?? { name: 'module.sv', content: '' };
  const projModules = useMemo(
    () => (scope === 'project' ? listModuleNamesInFiles(projFiles) : []),
    [scope, projFiles],
  );
  const moduleTree = useMemo(
    () => (hdlProject ? buildHdlModuleTree(hdlProject, circuits) : null),
    [hdlProject, circuits],
  );
  const nonModuleFiles = useMemo(
    () => listNonModuleProjectFiles(projFiles.length > 0 ? projFiles : (hdlProject?.files ?? [])),
    [projFiles, hdlProject],
  );

  const activeSource =
    scope === 'project'
      ? activeProjFile.content
      : scope === 'file' && circuit.hdlFileSource
        ? circuit.hdlFileSource
        : draft;

  const isModuleModified = draft !== savedModuleSource;
  const isProjectModified = useMemo(() => {
    if (!hdlProject) return false;
    if (projTopName !== hdlProject.topModuleName) return true;
    if (projFiles.length !== hdlProject.files.length) return true;
    return projFiles.some(
      (f, i) => f.name !== hdlProject.files[i]?.name || f.content !== hdlProject.files[i]?.content,
    );
  }, [hdlProject, projFiles, projTopName]);

  const isModified = scope === 'project' ? isProjectModified : isModuleModified;
  const canEdit = scope === 'module' || scope === 'project';
  const isMemDataFile =
    scope === 'project' && /\.(?:hex|mem|mif)$/i.test(activeProjFile.name.trim());
  const lines = useMemo(() => activeSource.split(/\r?\n/), [activeSource]);
  const companionSources = useMemo(() => {
    if (scope === 'project') {
      return projFiles
        .filter((f, idx) => idx !== safeProjIdx && !/\.(?:hex|mem|mif)$/i.test(f.name.trim()))
        .map((f) => f.content);
    }
    if (hdlProject) {
      return hdlProject.files
        .filter((f) => f.name !== circuit.hdlFileName && !/\.(?:hex|mem|mif)$/i.test(f.name.trim()))
        .map((f) => f.content);
    }
    return [];
  }, [scope, projFiles, safeProjIdx, hdlProject, circuit.hdlFileName]);
  const diagnostics: HdlDiagnostic[] = useMemo(
    () => (canEdit && !isMemDataFile ? validateHdlSource(activeSource, companionSources) : []),
    [canEdit, isMemDataFile, activeSource, companionSources],
  );
  const diagByLine = useMemo(() => {
    const map = new Map<number, 'error' | 'warning'>();
    for (const d of diagnostics) {
      const cur = map.get(d.line);
      if (!cur || d.severity === 'error') map.set(d.line, d.severity);
    }
    return map;
  }, [diagnostics]);
  const ignoredLines: HdlIgnoredLine[] = useMemo(
    () => findSynthesisIgnoredLines(activeSource),
    [activeSource],
  );
  const ignoredByLine = useMemo(() => {
    const map = new Map<number, string>();
    for (const item of ignoredLines) map.set(item.line, item.reason);
    return map;
  }, [ignoredLines]);
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.length - errorCount;

  const handleSynthesize = () => {
    try {
      setError(null);
      if (scope === 'project' && hdlProject && onSynthesizeProject) {
        const projErrors: string[] = [];
        const projDiagWarns: string[] = [];
        for (let fi = 0; fi < projFiles.length; fi++) {
          const f = projFiles[fi];
          if (/\.(?:hex|mem|mif)$/i.test(f.name.trim())) continue;
          const companions = projFiles
            .filter((o, oi) => oi !== fi && !/\.(?:hex|mem|mif)$/i.test(o.name.trim()))
            .map((o) => o.content);
          const diags = validateHdlSource(f.content, companions);
          for (const d of diags) {
            const label = `[${f.name} L${d.line}] ${d.message}`;
            if (d.severity === 'error') projErrors.push(label);
            else projDiagWarns.push(label);
          }
        }
        if (projErrors.length > 0) {
          setError(`構文エラーのため論理合成を中止しました:\n${projErrors.slice(0, 6).join('\n')}`);
          return;
        }
        const warns = onSynthesizeProject(hdlProject.id, projFiles, projTopName || undefined);
        setWarnings([...projDiagWarns, ...warns]);
      } else {
        const diags = validateHdlSource(draft, companionSources);
        const errs = diags.filter((d) => d.severity === 'error');
        const diagWarns = diags
          .filter((d) => d.severity === 'warning')
          .map((d) => `L${d.line}: ${d.message}`);
        if (errs.length > 0) {
          setError(
            `構文エラーのため論理合成を中止しました:\n${errs
              .slice(0, 6)
              .map((e) => `L${e.line}: ${e.message}`)
              .join('\n')}`,
          );
          return;
        }
        const warns = onSynthesize(circuit.id, draft);
        setWarnings([...diagWarns, ...warns]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetDraft = () => {
    if (scope === 'project' && hdlProject) {
      setProjFiles(hdlProject.files.map((f) => ({ ...f })));
      setProjTopName(hdlProject.topModuleName);
    } else {
      setDraft(savedModuleSource);
    }
    undoStackRef.current = [];
    redoStackRef.current = [];
    setError(null);
  };

  const handleEditChange = (val: string) => {
    if (scope === 'project') {
      setProjFiles((prev) => prev.map((f, i) => (i === safeProjIdx ? { ...f, content: val } : f)));
    } else {
      setDraft(val);
    }
  };

  const applyEditorResult = (el: HTMLTextAreaElement, res: EditorEditResult) => {
    if (res.value !== activeSource) {
      undoStackRef.current.push({
        value: activeSource,
        s: el.selectionStart,
        e: el.selectionEnd,
      });
      if (undoStackRef.current.length > 100) undoStackRef.current.shift();
      redoStackRef.current = [];
      handleEditChange(res.value);
    }
    if (res.clipboardText !== undefined) {
      void navigator.clipboard?.writeText(res.clipboardText).catch(() => undefined);
    }
    requestAnimationFrame(() => {
      el.selectionStart = res.selectionStart;
      el.selectionEnd = res.selectionEnd;
    });
  };

  const jumpToLine = (lineNum: number, colNum?: number) => {
    if (!editing && canEdit) setEditing(true);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      const targetIdx = Math.max(0, Math.min(lines.length - 1, lineNum - 1));
      let offset = 0;
      for (let i = 0; i < targetIdx; i++) offset += lines[i].length + 1;
      el.focus();
      if (colNum && colNum >= 1) {
        const colOffset = Math.min(colNum - 1, lines[targetIdx].length);
        el.selectionStart = offset + colOffset;
        el.selectionEnd = offset + colOffset;
      } else {
        el.selectionStart = offset;
        el.selectionEnd = offset + lines[targetIdx].length;
      }
      const scrollHost = editorScrollRef.current;
      const viewH = scrollHost?.clientHeight ?? el.clientHeight;
      const targetScroll = Math.max(0, targetIdx * 20 - viewH * 0.35);
      if (scrollHost) scrollHost.scrollTop = targetScroll;
    });
  };

  const handleCopy = () => {
    void navigator.clipboard.writeText(activeSource).then(onCopied);
  };

  const handleDownload = () => {
    const blob = new Blob([activeSource], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download =
      scope === 'project'
        ? activeProjFile.name || 'module.sv'
        : circuit.hdlFileName || `${circuit.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'module'}.sv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = dockSize;

    const onMove = (ev: MouseEvent) => {
      if (dock === 'bottom') {
        const delta = startY - ev.clientY;
        const maxH = Math.max(260, Math.min(680, Math.round(window.innerHeight * 0.72)));
        setDockSize(Math.max(150, Math.min(maxH, startSize + delta)));
      } else {
        const delta = startX - ev.clientX;
        setDockSize(Math.max(300, Math.min(780, startSize + delta)));
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const startTouchResize = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t0 = e.touches[0];
    const startX = t0.clientX;
    const startY = t0.clientY;
    const startSize = dockSize;

    const onMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return;
      ev.preventDefault();
      const t = ev.touches[0];
      if (dock === 'bottom') {
        const delta = startY - t.clientY;
        const maxH = Math.max(260, Math.min(680, Math.round(window.innerHeight * 0.74)));
        setDockSize(Math.max(150, Math.min(maxH, startSize + delta)));
      } else {
        const delta = startX - t.clientX;
        setDockSize(Math.max(280, Math.min(780, startSize + delta)));
      }
    };
    const onEnd = () => {
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onEnd);
    };
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onEnd);
    window.addEventListener('touchcancel', onEnd);
  };

  const style: React.CSSProperties = dock === 'bottom' ? { height: dockSize } : { width: dockSize };
  const isDetachedFromActiveTab = Boolean(
    activeCircuitId &&
    (scope === 'project' && hdlProject
      ? !hdlProject.moduleCircuitIds.includes(activeCircuitId)
      : activeCircuitId !== circuit.id),
  );

  return (
    <section
      className={`hdl-dock-panel dock-${dock} ${isDetachedFromActiveTab ? 'hdl-detached' : ''}`}
      style={style}
      aria-label="HDLソースパネル"
    >
      <div
        className={`hdl-resize-handle handle-${dock}`}
        onMouseDown={startResize}
        onTouchStart={startTouchResize}
        title="ドラッグでパネルサイズを調整"
        aria-label="パネルサイズ調整ハンドル"
      >
        {dock === 'bottom' && <span className="hdl-resize-grip" aria-hidden="true" />}
      </div>

      <div className="hdl-dock-header">
        <div className="hdl-dock-title-group">
          {scope === 'project' ? (
            <FolderGit2
              size={14}
              className={isDetachedFromActiveTab ? 'accent-amber' : 'accent-blue'}
            />
          ) : (
            <FileCode2
              size={14}
              className={isDetachedFromActiveTab ? 'accent-amber' : 'accent-blue'}
            />
          )}
          <span className="hdl-dock-name">
            {scope === 'project' && hdlProject ? hdlProject.name : circuit.name}
          </span>
          {scope !== 'project' && circuit.hdlFileName && (
            <span className="hdl-file-chip">{circuit.hdlFileName}</span>
          )}
          <span className="hdl-line-badge">{lines.length} 行</span>

          {isDetachedFromActiveTab && (
            <button
              className="hdl-detached-badge"
              onClick={() => onOpenCircuitTab(circuit.id)}
              title={`現在開いている回路タブはこのHDLソースと別のモジュールです。クリックすると "${circuit.name}" の回路タブへ移動します`}
            >
              <ExternalLink size={11} />
              別タブ参照中 · {circuit.name} へ移動
            </button>
          )}

          {circuit.hdlDiverged && (
            <span
              className="hdl-diverged-badge"
              title="回路図側が手動編集されたため、元のHDLソースとは独立した状態です。「論理合成して反映」を押すとHDLソースから回路を再生成します。"
            >
              <AlertTriangle size={11} />
              回路側で編集済み（元HDLと分離）
            </span>
          )}
          {isModified && <span className="hdl-dirty-badge">ソース未反映</span>}
          {canEdit && errorCount > 0 && (
            <span
              className="hdl-diag-pill err"
              title="構文エラーがあります（下の診断をクリックすると該当行へジャンプします）"
            >
              エラー {errorCount}
            </span>
          )}
          {canEdit && errorCount === 0 && warningCount > 0 && (
            <span className="hdl-diag-pill warn" title="未宣言信号などの警告があります">
              警告 {warningCount}
            </span>
          )}
        </div>

        <div className="hdl-dock-controls">
          {hasProjectBundle && hdlProject && (
            <>
              <button
                className={`mini-btn ${showTree ? 'active-hdl' : ''}`}
                onClick={() => setShowTree((v) => !v)}
                title="プロジェクト内のモジュール階層ツリーを表示/非表示"
              >
                <GitFork size={12} />
                <span>ツリー</span>
              </button>
              <div className="hdl-seg-group">
                <button
                  className={`hdl-seg-btn ${scope === 'module' ? 'active' : ''}`}
                  onClick={() => setScope('module')}
                  title="このモジュールの定義のみ表示・編集"
                >
                  モジュール
                </button>
                <button
                  className={`hdl-seg-btn ${scope === 'project' ? 'active' : ''}`}
                  onClick={() => setScope('project')}
                  title="HDLプロジェクト内の全ソースファイル・トップ指定を管理"
                >
                  プロジェクト ({hdlProject.files.length}F)
                </button>
              </div>
            </>
          )}

          {hasFullFile && (
            <div className="hdl-seg-group">
              <button
                className={`hdl-seg-btn ${scope === 'module' ? 'active' : ''}`}
                onClick={() => setScope('module')}
              >
                モジュール
              </button>
              <button
                className={`hdl-seg-btn ${scope === 'file' ? 'active' : ''}`}
                onClick={() => {
                  setScope('file');
                  setEditing(false);
                }}
              >
                元ファイル全体
              </button>
            </div>
          )}

          {canEdit && (
            <div className="hdl-seg-group">
              <button
                className={`hdl-seg-btn ${!editing ? 'active' : ''}`}
                onClick={() => setEditing(false)}
                title="シンタックスハイライト閲覧モード"
              >
                <Eye size={12} /> 閲覧
              </button>
              <button
                className={`hdl-seg-btn ${editing ? 'active' : ''}`}
                onClick={() => setEditing(true)}
                title="HDLソースを編集して再論理合成"
              >
                <Edit3 size={12} /> 編集
              </button>
            </div>
          )}

          {canEdit && (
            <>
              {isModified && (
                <button
                  className="mini-btn"
                  onClick={handleResetDraft}
                  title="未反映のソース変更を破棄して元に戻す"
                >
                  <RotateCcw size={12} />
                </button>
              )}
              <button
                className={`mini-btn ${isModified || circuit.hdlDiverged ? 'active-synth' : ''}`}
                disabled={editLocked}
                onClick={handleSynthesize}
                title={
                  editLocked
                    ? '実行モード中は論理合成できません（「編集に戻る」で切替）'
                    : scope === 'project'
                      ? 'プロジェクト全ファイルをまとめて再論理合成して回路に反映'
                      : 'このHDLソースを論理合成して回路に反映'
                }
              >
                <Cpu size={12} />
                <span>{scope === 'project' ? 'プロジェクト再合成' : '論理合成して反映'}</span>
              </button>
            </>
          )}

          <button className="icon-btn" onClick={handleCopy} title="ソースをコピー">
            <Copy size={13} />
          </button>
          <button className="icon-btn" onClick={handleDownload} title=".sv ファイルとして保存">
            <Download size={13} />
          </button>
        </div>

        <div className="hdl-corner-actions">
          <button
            className="icon-btn hdl-corner-btn hdl-dock-toggle-btn"
            onClick={() => onChangeDock(dock === 'bottom' ? 'right' : 'bottom')}
            title={dock === 'bottom' ? '右側にドッキング' : '下部にドッキング'}
            aria-label={dock === 'bottom' ? '右側にドッキング' : '下部にドッキング'}
          >
            {dock === 'bottom' ? <PanelRight size={14} /> : <PanelBottom size={14} />}
          </button>
          <button
            className="icon-btn hdl-corner-btn"
            onClick={onClose}
            title="HDLソースパネルを閉じる"
            aria-label="HDLソースパネルを閉じる"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Unified HDL Project multi-file bar + Top Module selector */}
      {scope === 'project' && hdlProject && (
        <div className="hdl-proj-subbar">
          <div className="hdl-file-tabs">
            {projFiles.map((f, idx) => {
              const isRenaming = renamingFileIdx === idx;
              const commitRename = () => {
                const nextName = renameDraft.trim().replace(/[\\/]+/g, '_');
                setRenamingFileIdx(null);
                if (!nextName || nextName === f.name) return;
                if (projFiles.some((other, oi) => oi !== idx && other.name === nextName)) {
                  setError(`同名のファイル "${nextName}" がすでに存在します。`);
                  return;
                }
                setError(null);
                setProjFiles((prev) =>
                  prev.map((item, oi) => (oi === idx ? { ...item, name: nextName } : item)),
                );
              };
              const beginRename = (e: React.MouseEvent) => {
                e.stopPropagation();
                if (editLocked) return;
                setProjFileIdx(idx);
                setRenameDraft(f.name);
                setRenamingFileIdx(idx);
              };
              return (
                <div
                  key={`${f.name}-${idx}`}
                  className={`hdl-import-tab ${idx === safeProjIdx ? 'active' : ''}`}
                  onClick={() => {
                    if (!isRenaming) setProjFileIdx(idx);
                  }}
                  onDoubleClick={beginRename}
                  title="クリックで切替 / ダブルクリックでファイル名変更"
                >
                  {isRenaming ? (
                    <input
                      className="hdl-import-tab-rename-input"
                      type="text"
                      value={renameDraft}
                      autoFocus
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitRename();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setRenamingFileIdx(null);
                        }
                      }}
                      aria-label="ファイル名を変更"
                    />
                  ) : (
                    <>
                      <span className="hdl-import-tab-name">{f.name}</span>
                      {!editLocked && idx === safeProjIdx && (
                        <button
                          className="tab-rename-btn"
                          onClick={beginRename}
                          title="ファイル名を変更（例: enum.svh）"
                          aria-label="ファイル名を変更"
                        >
                          <Pencil size={10} />
                        </button>
                      )}
                    </>
                  )}
                  {!editLocked && projFiles.length > 1 && !isRenaming && (
                    <button
                      className="tab-close"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingFileIdx(null);
                        setProjFiles((prev) => prev.filter((_, i) => i !== idx));
                        setProjFileIdx((cur) => Math.max(0, Math.min(cur, projFiles.length - 2)));
                      }}
                      title="ファイルを除外"
                    >
                      <Trash2 size={10} />
                    </button>
                  )}
                </div>
              );
            })}
            {!editLocked && (
              <button
                className="hdl-add-file-btn"
                onClick={() => {
                  let n = projFiles.length + 1;
                  let nextName = `sub_${n}.sv`;
                  while (projFiles.some((pf) => pf.name === nextName)) {
                    n++;
                    nextName = `sub_${n}.sv`;
                  }
                  const nextIdx = projFiles.length;
                  setProjFiles((prev) => [
                    ...prev,
                    {
                      name: nextName,
                      content: `module sub_${n} (\n  input  logic a,\n  output logic y\n);\n  assign y = a;\nendmodule\n`,
                    },
                  ]);
                  setProjFileIdx(nextIdx);
                  setEditing(true);
                }}
                title="プロジェクトに新しいHDLファイル（.sv / .svh 等）を追加"
              >
                <FilePlus2 size={11} /> 追加
              </button>
            )}
          </div>

          <label className="hdl-top-select">
            <span>TOP:</span>
            <select
              value={projTopName}
              onChange={(e) => setProjTopName(e.target.value)}
              disabled={editLocked}
            >
              {projModules.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name} ({m.fileName})
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {error && <div className="hdl-dock-alert error">{error}</div>}
      {warnings.length > 0 && (
        <div className="hdl-dock-alert warn">
          {warnings.map((w, i) => (
            <div key={i}>• {w}</div>
          ))}
        </div>
      )}
      {canEdit && (diagnostics.length > 0 || ignoredLines.length > 0) && (
        <div className="hdl-diag-bar" role="status" aria-label="HDL 構文診断">
          {diagnostics.slice(0, 6).map((d, i) => {
            const activeFileName =
              scope === 'project' && projFiles[safeProjIdx]?.name
                ? projFiles[safeProjIdx].name
                : `${circuit.name}.sv`;
            const rust = formatRustHdlDiagnostic(d, activeSource, activeFileName);
            const gutterW = String(rust.lineNumber).length;
            const padGutter = ' '.repeat(gutterW);
            const lineNumStr = String(rust.lineNumber).padStart(gutterW, ' ');
            return (
              <div
                key={`${d.line}-${i}`}
                className={`hdl-diag-card ${d.severity}`}
                onClick={() => jumpToLine(d.line, d.column)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    jumpToLine(d.line, d.column);
                  }
                }}
                title="クリックして該当箇所へ移動"
              >
                <div className="hdl-diag-card-head">
                  <span className={`hdl-diag-code ${d.severity}`}>
                    {d.severity === 'error' ? 'error' : 'warning'}
                    {d.code ? `[${d.code}]` : ''}
                  </span>
                  <span className="hdl-diag-card-msg">{d.message}</span>
                </div>
                <div className="hdl-diag-loc">
                  <span className="hdl-diag-arrow">--&gt;</span> {rust.location}
                </div>
                {rust.lineText !== null && (
                  <pre className="hdl-diag-snippet">
                    <span className="hdl-diag-gutter">{`${lineNumStr} | `}</span>
                    <span className="hdl-diag-code-text">{rust.lineText}</span>
                    {'\n'}
                    <span className="hdl-diag-gutter">{`${padGutter} | `}</span>
                    <span>{' '.repeat(rust.caretPadding)}</span>
                    <span className={`hdl-diag-caret ${d.severity}`}>
                      {'^'.repeat(rust.caretLength)}
                      {rust.caretLabel ? ` ${rust.caretLabel}` : ''}
                    </span>
                  </pre>
                )}
                {rust.help && (
                  <div className="hdl-diag-help">
                    <span className="hdl-diag-help-tag">= help:</span> {rust.help}
                  </div>
                )}
              </div>
            );
          })}
          {diagnostics.length > 6 && (
            <span className="hdl-diag-more">他 {diagnostics.length - 6} 件の診断メッセージ</span>
          )}
          {ignoredLines.length > 0 && (
            <button
              className="hdl-diag-item ignored"
              onClick={() => jumpToLine(ignoredLines[0].line)}
              title={`論理合成で無視される行（削除せず保持）: ${ignoredLines
                .slice(0, 5)
                .map((x) => `L${x.line} ${x.reason}`)
                .join(' / ')}`}
            >
              <span className="hdl-diag-ln">無視 {ignoredLines.length}行</span>
              <span className="hdl-diag-msg">
                L{ignoredLines[0].line}: {ignoredLines[0].reason}
              </span>
            </button>
          )}
        </div>
      )}

      <div className="hdl-dock-main-split">
        {showTree &&
          ((moduleTree && (moduleTree.root || moduleTree.orphans.length > 0)) ||
            nonModuleFiles.length > 0) && (
            <aside className="hdl-dock-tree" aria-label="HDLモジュールツリー">
              <div className="hdl-dock-tree-hdr">モジュール階層</div>
              <div className="hdl-dock-tree-scroll">
                {(() => {
                  const renderDockNode = (
                    node: HdlModuleTreeNode,
                    depth: number,
                  ): React.ReactNode => {
                    const hasCh = node.children.length > 0;
                    const isCol = Boolean(collapsedTree[node.key]);
                    const isSel =
                      node.circuitId === circuit.id &&
                      !(
                        scope === 'project' &&
                        nonModuleFiles.some((nf) => nf.fileIndex === safeProjIdx)
                      );
                    return (
                      <div key={node.key}>
                        <div
                          className={`mod-tree-row ${isSel ? 'module-active' : ''}`}
                          style={{ paddingLeft: 4 + depth * 12 }}
                          onClick={() => {
                            onSelectModuleHdl(node.circuitId);
                            if (hasProjectBundle) {
                              setScope('project');
                              const modCircuit = circuits[node.circuitId];
                              const fileList =
                                projFiles.length > 0 ? projFiles : (hdlProject?.files ?? []);
                              let idx = modCircuit?.hdlFileName
                                ? fileList.findIndex((f) => f.name === modCircuit.hdlFileName)
                                : -1;
                              if (idx === -1) {
                                const modRe = new RegExp(`\\bmodule\\s+${node.moduleName}\\b`);
                                idx = fileList.findIndex((f) => modRe.test(f.content));
                              }
                              if (idx >= 0) setProjFileIdx(idx);
                            }
                          }}
                          title={`${node.instanceName ? `${node.instanceName} : ` : ''}${node.moduleName}`}
                        >
                          {hasCh ? (
                            <button
                              className="mod-tree-toggle"
                              onClick={(e) => {
                                e.stopPropagation();
                                setCollapsedTree((p) => ({ ...p, [node.key]: !p[node.key] }));
                              }}
                            >
                              {isCol ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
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
                          </span>
                          <button
                            className="palette-act-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenCircuitTab(node.circuitId);
                            }}
                            title="回路タブを開く"
                          >
                            <ExternalLink size={10} />
                          </button>
                        </div>
                        {hasCh &&
                          !isCol &&
                          node.children.map((ch) => renderDockNode(ch, depth + 1))}
                      </div>
                    );
                  };
                  return (
                    <>
                      {moduleTree?.root && renderDockNode(moduleTree.root, 0)}
                      {moduleTree && moduleTree.orphans.length > 0 && (
                        <div className="mod-tree-orphans">
                          <div className="mod-tree-orphan-hdr">
                            トップ外 ({moduleTree.orphans.length})
                          </div>
                          {moduleTree.orphans.map((o) => renderDockNode(o, 0))}
                        </div>
                      )}
                      {nonModuleFiles.length > 0 && (
                        <div className="mod-tree-orphans">
                          <div className="mod-tree-orphan-hdr">
                            パッケージ / ヘッダ ({nonModuleFiles.length})
                          </div>
                          {nonModuleFiles.map((nf) => {
                            const isActiveNonMod =
                              scope === 'project' && safeProjIdx === nf.fileIndex;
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
                                className={`mod-tree-row ${isActiveNonMod ? 'module-active' : ''}`}
                                style={{ paddingLeft: 6 }}
                                onClick={() => {
                                  if (hasProjectBundle) {
                                    setScope('project');
                                    setProjFileIdx(nf.fileIndex);
                                  }
                                }}
                                title={`${nf.fileName} を開く`}
                              >
                                <Package size={11} className="tree-nonmod-icon" />
                                <span className={`tree-nonmod-tag kind-${nf.kind}`}>
                                  {badgeText}
                                </span>
                                <span className="mod-tree-label">
                                  <span className="tree-mod-name">
                                    {nf.label !== nf.fileName ? nf.label : nf.fileName}
                                  </span>
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </aside>
          )}

        <div className="hdl-dock-body">
          {editing && canEdit ? (
            <div ref={editorScrollRef} className="hdl-editor-wrap">
              <div className="hdl-editor-inner">
                <div className="hdl-editor-gutter" aria-hidden="true">
                  {lines.map((_, idx) => {
                    const sev = diagByLine.get(idx + 1);
                    const ignoredReason = ignoredByLine.get(idx + 1);
                    const cls =
                      sev === 'error'
                        ? 'ln-err'
                        : sev === 'warning'
                          ? 'ln-warn'
                          : ignoredReason
                            ? 'ln-ignored'
                            : '';
                    return (
                      <div
                        key={idx}
                        className={`hdl-editor-ln ${cls}`}
                        title={ignoredReason ? `論理合成で無視: ${ignoredReason}` : undefined}
                      >
                        {sev ? (
                          <span className={`hdl-ln-dot ${sev}`} />
                        ) : ignoredReason ? (
                          <span className="hdl-ln-dot ignored" />
                        ) : null}
                        <span>{idx + 1}</span>
                      </div>
                    );
                  })}
                </div>
                <div className="hdl-editor-stage">
                  <pre className="hdl-editor-highlight" aria-hidden="true">
                    {lines.map((ln, idx) => {
                      const sev = diagByLine.get(idx + 1);
                      const ignoredReason = ignoredByLine.get(idx + 1);
                      const cls =
                        sev === 'error'
                          ? 'hl-err'
                          : sev === 'warning'
                            ? 'hl-warn'
                            : ignoredReason
                              ? 'hl-ignored'
                              : '';
                      return (
                        <div key={idx} className={`hdl-ed-hl-line ${cls}`}>
                          {highlightHdlLine(ln)}
                        </div>
                      );
                    })}
                  </pre>
                  <textarea
                    ref={textareaRef}
                    className="hdl-editor-textarea"
                    value={activeSource}
                    wrap="off"
                    onChange={(e) => {
                      const el = e.currentTarget;
                      undoStackRef.current.push({
                        value: activeSource,
                        s: el.selectionStart,
                        e: el.selectionEnd,
                      });
                      if (undoStackRef.current.length > 100) undoStackRef.current.shift();
                      redoStackRef.current = [];
                      handleEditChange(e.target.value);
                    }}
                    onScroll={(e) => {
                      // Outer .hdl-editor-wrap owns all scrolling so trackpad overscroll
                      // cannot detach the caret from highlighted text.
                      if (e.currentTarget.scrollTop !== 0) e.currentTarget.scrollTop = 0;
                      if (e.currentTarget.scrollLeft !== 0) e.currentTarget.scrollLeft = 0;
                    }}
                    onKeyDown={(e) => {
                      const el = e.currentTarget;
                      const mod = e.ctrlKey || e.metaKey;
                      const k = e.key.toLowerCase();

                      // Undo / Redo inside HDL editor
                      if (mod && k === 'z' && !e.shiftKey) {
                        const prevSnap = undoStackRef.current.pop();
                        if (prevSnap) {
                          e.preventDefault();
                          redoStackRef.current.push({
                            value: activeSource,
                            s: el.selectionStart,
                            e: el.selectionEnd,
                          });
                          handleEditChange(prevSnap.value);
                          requestAnimationFrame(() => {
                            el.selectionStart = prevSnap.s;
                            el.selectionEnd = prevSnap.e;
                          });
                        }
                        return;
                      }
                      if ((mod && k === 'y') || (mod && e.shiftKey && k === 'z')) {
                        const nextSnap = redoStackRef.current.pop();
                        if (nextSnap) {
                          e.preventDefault();
                          undoStackRef.current.push({
                            value: activeSource,
                            s: el.selectionStart,
                            e: el.selectionEnd,
                          });
                          handleEditChange(nextSnap.value);
                          requestAnimationFrame(() => {
                            el.selectionStart = nextSnap.s;
                            el.selectionEnd = nextSnap.e;
                          });
                        }
                        return;
                      }

                      // Ctrl/Cmd+Enter: Synthesize
                      if (mod && e.key === 'Enter' && !editLocked) {
                        e.preventDefault();
                        handleSynthesize();
                        return;
                      }

                      // Tab / Shift+Tab: Indent / Outdent
                      if (e.key === 'Tab') {
                        e.preventDefault();
                        applyEditorResult(
                          el,
                          indentSelection(
                            activeSource,
                            el.selectionStart,
                            el.selectionEnd,
                            e.shiftKey,
                          ),
                        );
                        return;
                      }

                      // Enter: Smart auto-indent
                      if (e.key === 'Enter' && !mod && !e.altKey) {
                        e.preventDefault();
                        applyEditorResult(
                          el,
                          insertAutoIndentedNewline(
                            activeSource,
                            el.selectionStart,
                            el.selectionEnd,
                          ),
                        );
                        return;
                      }

                      // Ctrl/Cmd+X with empty selection: Cut entire current line (VS Code)
                      if (mod && !e.shiftKey && !e.altKey && k === 'x') {
                        const res = cutCurrentLine(
                          activeSource,
                          el.selectionStart,
                          el.selectionEnd,
                        );
                        if (res) {
                          e.preventDefault();
                          applyEditorResult(el, res);
                        }
                        return;
                      }

                      // Ctrl/Cmd+C with empty selection: Copy entire current line (VS Code)
                      if (mod && !e.shiftKey && !e.altKey && k === 'c') {
                        const copied = copyCurrentLine(
                          activeSource,
                          el.selectionStart,
                          el.selectionEnd,
                        );
                        if (copied !== null) {
                          e.preventDefault();
                          void navigator.clipboard?.writeText(copied).catch(() => undefined);
                        }
                        return;
                      }

                      // Ctrl/Cmd+Shift+K: Delete current/selected lines (VS Code)
                      if (mod && e.shiftKey && k === 'k') {
                        e.preventDefault();
                        applyEditorResult(
                          el,
                          deleteSelectedLines(activeSource, el.selectionStart, el.selectionEnd),
                        );
                        return;
                      }

                      // Ctrl/Cmd+/: Toggle line comment `// ` (VS Code)
                      if (mod && !e.altKey && e.key === '/') {
                        e.preventDefault();
                        applyEditorResult(
                          el,
                          toggleLineComment(activeSource, el.selectionStart, el.selectionEnd),
                        );
                        return;
                      }

                      // Alt+Up / Alt+Down: Move lines up/down; Shift+Alt+Up/Down: Duplicate lines (VS Code)
                      if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                        e.preventDefault();
                        const dir: -1 | 1 = e.key === 'ArrowUp' ? -1 : 1;
                        const res = e.shiftKey
                          ? duplicateSelectedLines(
                              activeSource,
                              el.selectionStart,
                              el.selectionEnd,
                              dir,
                            )
                          : moveSelectedLines(
                              activeSource,
                              el.selectionStart,
                              el.selectionEnd,
                              dir,
                            );
                        applyEditorResult(el, res);
                        return;
                      }
                    }}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="module ... endmodule"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div
              className="hdl-code-viewer docked"
              role="region"
              aria-label="Original HDL source"
              onMouseDown={(e) => {
                // Support middle-click (or Alt+left-click) drag panning inside the code viewer
                if (e.button !== 1 && !(e.button === 0 && e.altKey)) return;
                e.preventDefault();
                const el = e.currentTarget;
                const startX = e.clientX;
                const startY = e.clientY;
                const origL = el.scrollLeft;
                const origT = el.scrollTop;
                const onMove = (ev: MouseEvent) => {
                  el.scrollLeft = origL - (ev.clientX - startX);
                  el.scrollTop = origT - (ev.clientY - startY);
                };
                const onUp = () => {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                };
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
              onDoubleClick={() => {
                if (canEdit) setEditing(true);
              }}
              title={
                canEdit
                  ? 'ダブルクリックで編集モードへ切替（二本指スクロール / Shift+ホイール / 中ドラッグで横スクロール）'
                  : undefined
              }
            >
              {lines.map((ln, idx) => {
                const ignoredReason = ignoredByLine.get(idx + 1);
                return (
                  <div
                    key={idx}
                    className={`hdl-line ${ignoredReason ? 'hl-ignored' : ''}`}
                    title={ignoredReason ? `論理合成で無視（保持）: ${ignoredReason}` : undefined}
                  >
                    <span className="hdl-ln">{idx + 1}</span>
                    <span className="hdl-code">{highlightHdlLine(ln)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
