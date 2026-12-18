import React, { useRef, useState } from 'react';
import {
  Activity,
  Cpu,
  Download,
  Eye,
  FileCode2,
  FilePlus2,
  FolderOpen,
  GitBranch,
  Grid,
  HelpCircle,
  MessageSquarePlus,
  Pause,
  Play,
  Plus,
  Redo2,
  RotateCcw,
  Save,
  Share2,
  SkipForward,
  Sparkles,
  Spline,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import { resolveOpenTabIds } from '../core/tabs';
import { ProjectDocument, SubcircuitDisplayMode } from '../core/types';
import { APP_VERSION } from '../core/version';
import { CloudSyncToolbarControls, CloudSyncToolbarProps, HubBackButton } from './CloudSyncUi';
import { OverbarText } from './OverbarText';

interface TopBarProps {
  project: ProjectDocument;
  simActive: boolean;
  manualSimRunning: boolean;
  editLocked: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onRenameProject: (name: string) => void;
  onRenameCircuit: (circuitId: string, name: string) => void;
  onSelectCircuit: (id: string) => void;
  onNewCircuit: () => void;
  onNewHdlCircuit: () => void;
  onCloseTab: (id: string) => void;
  onReorderTabs: (fromId: string, toId: string, position: 'before' | 'after') => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleSimMode: () => void;
  onToggleManualRun: () => void;
  onToggleClock: () => void;
  onStepClock: () => void;
  onChangeClockHz: (hz: number) => void;
  onResetSeq: () => void;
  onToggleRouteMode: () => void;
  onChangeGlobalDisplay: (mode: 'instance' | SubcircuitDisplayMode) => void;
  onNewProject: () => void;
  onSaveProject: () => void;
  onLoadProjectFile: (file: File) => void;
  onImportModuleFile: (file: File) => void;
  onNotifyEditLocked: (actionLabel: string) => void;
  onOpenVerilogImport: () => void;
  onOpenNetlistExport: () => void;
  onOpenSymbolEditor: () => void;
  onOpenHdlSource: (circuitId: string) => void;
  watchPanelOpen: boolean;
  watchCount: number;
  onToggleWatchPanel: () => void;
  onOpenShortcuts: () => void;
  onOpenFeedback: () => void;
  onLoadSample: () => void;
  cloudSync: CloudSyncToolbarProps;
}

export const TopBar: React.FC<TopBarProps> = ({
  project,
  simActive,
  manualSimRunning,
  editLocked,
  canUndo,
  canRedo,
  onRenameProject,
  onRenameCircuit,
  onSelectCircuit,
  onNewCircuit,
  onNewHdlCircuit,
  onCloseTab,
  onReorderTabs,
  onUndo,
  onRedo,
  onToggleSimMode,
  onToggleManualRun,
  onToggleClock,
  onStepClock,
  onChangeClockHz,
  onResetSeq,
  onToggleRouteMode,
  onChangeGlobalDisplay,
  onNewProject,
  onSaveProject,
  onLoadProjectFile,
  onImportModuleFile,
  onNotifyEditLocked,
  onOpenVerilogImport,
  onOpenNetlistExport,
  onOpenSymbolEditor,
  onOpenHdlSource,
  watchPanelOpen,
  watchCount,
  onToggleWatchPanel,
  onOpenShortcuts,
  onOpenFeedback,
  onLoadSample,
  cloudSync,
}) => {
  const openFileRef = useRef<HTMLInputElement>(null);
  const importModRef = useRef<HTMLInputElement>(null);
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTabName, setEditingTabName] = useState('');
  const [dropHint, setDropHint] = useState<{
    targetId: string;
    position: 'before' | 'after';
  } | null>(null);

  const commitTabRename = (circuitId: string) => {
    const trimmed = editingTabName.trim();
    setEditingTabId(null);
    if (trimmed) {
      onRenameCircuit(circuitId, trimmed);
    }
  };
  const { settings } = project;
  const openIds = resolveOpenTabIds(project);
  const circuits = openIds.map((id) => project.circuits[id]);
  const activeCircuit = project.activeCircuitId
    ? (project.circuits[project.activeCircuitId] ?? null)
    : null;
  const activeHasHdl = Boolean(activeCircuit?.hdlSource || activeCircuit?.hdlFileSource);

  return (
    <header className="topbar">
      <div className="topbar-row main-toolbar">
        {/* Brand + Project Name */}
        <div className="toolbar-group brand-group">
          <HubBackButton />
          <div className="brand-logo" title={`SchaltFlow Logic ${APP_VERSION.full}`}>
            <Cpu size={18} className="accent-green" />
            <span className="brand-logo-text">
              SchaltFlow <span className="accent-green">Logic</span>
            </span>
            <span className="brand-version">{APP_VERSION.short}</span>
          </div>
          <input
            className="project-name-input"
            value={project.name}
            onChange={(e) => onRenameProject(e.target.value)}
            title="プロジェクト名"
          />
        </div>

        {/* Simulation Mode & Clock Controls */}
        <div className="toolbar-group sim-group">
          <button
            className={`pill-btn sim-mode-btn ${settings.simMode === 'realtime' ? 'active-green' : 'active-amber'}`}
            onClick={onToggleSimMode}
            data-tooltip={
              settings.simMode === 'realtime'
                ? '実行モード: リアルタイム（クリックで編集/実行分離へ切替）'
                : '実行モード: 編集/実行分離（クリックでリアルタイムへ切替）'
            }
            aria-label={
              settings.simMode === 'realtime' ? 'リアルタイム実行モード' : '編集/実行分離モード'
            }
          >
            <Zap size={14} />
            <span className="sim-mode-label">
              {settings.simMode === 'realtime' ? 'リアルタイム' : '編集/実行'}
            </span>
          </button>

          {settings.simMode === 'manual' && (
            <button
              className={`pill-btn sim-mode-btn ${manualSimRunning ? 'active-green' : ''}`}
              onClick={onToggleManualRun}
              data-tooltip={
                manualSimRunning
                  ? '実行中（クリックで停止して編集に戻る）'
                  : '実行開始（回路をロック・コンパイルして高速実行）'
              }
              aria-label={manualSimRunning ? '実行を停止して編集に戻る' : '実行開始'}
            >
              {manualSimRunning ? <Pause size={14} /> : <Play size={14} />}
              <span className="sim-mode-label">{manualSimRunning ? '実行中' : '実行'}</span>
            </button>
          )}

          <div className="divider" />

          <button
            className={`icon-btn ${settings.clockRunning && simActive ? 'active-green' : ''}`}
            onClick={onToggleClock}
            data-tooltip="クロック自動発振 ON/OFF (Space)"
            aria-label="クロック自動発振 ON/OFF"
          >
            {settings.clockRunning ? <Pause size={15} /> : <Play size={15} />}
          </button>
          <button
            className="icon-btn"
            onClick={onStepClock}
            data-tooltip="クロック1ステップ反転 (S)"
            aria-label="クロック1ステップ反転"
          >
            <SkipForward size={15} />
          </button>
          <label className="hz-control" data-tooltip="クロック周波数 (0.1〜1000 Hz)">
            <input
              type="number"
              min={0.1}
              max={1000}
              step="any"
              value={settings.clockHz}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (!Number.isNaN(v) && v >= 0) onChangeClockHz(v);
              }}
            />
            <span>Hz</span>
          </label>
          <button
            className="icon-btn"
            onClick={onResetSeq}
            data-tooltip="順序回路 (FF/RAM) リセット"
            aria-label="順序回路リセット"
          >
            <RotateCcw size={15} />
          </button>
        </div>

        {/* Routing & Module Peek Controls */}
        <div className="toolbar-group">
          <button
            className={`icon-btn ${settings.routeMode === 'grid' ? 'active-blue' : 'active-purple'}`}
            onClick={onToggleRouteMode}
            data-tooltip={
              settings.routeMode === 'grid'
                ? '配線: グリッド自動配線（G で自由配線へ切替）'
                : '配線: 自由配線（G でグリッド自動配線へ切替）'
            }
            aria-label={settings.routeMode === 'grid' ? 'グリッド配線' : '自由配線'}
          >
            {settings.routeMode === 'grid' ? <Grid size={15} /> : <Spline size={15} />}
          </button>

          <div className="select-pill" data-tooltip="モジュール内部表示の一括切替">
            <Eye size={13} />
            <select
              value={settings.globalSubcircuitDisplay}
              onChange={(e) =>
                onChangeGlobalDisplay(e.target.value as 'instance' | SubcircuitDisplayMode)
              }
              aria-label="モジュール内部表示の一括切替"
            >
              <option value="instance">モジュール: 個別</option>
              <option value="live">全てライブ表示</option>
              <option value="preview">全てプレビュー</option>
              <option value="box">全て箱表示</option>
            </select>
          </div>
        </div>

        {/* History + File / HDL Actions */}
        <div className="toolbar-group right-group">
          <button
            className="icon-btn"
            disabled={!canUndo}
            onClick={onUndo}
            data-tooltip="元に戻す (Ctrl+Z)"
            aria-label="元に戻す"
          >
            <Undo2 size={15} />
          </button>
          <button
            className="icon-btn"
            disabled={!canRedo}
            onClick={onRedo}
            data-tooltip="やり直す (Ctrl+Y)"
            aria-label="やり直す"
          >
            <Redo2 size={15} />
          </button>

          <div className="divider" />

          <button
            className="icon-btn"
            onClick={onNewProject}
            data-tooltip="新規プロジェクトを作成"
            aria-label="新規プロジェクトを作成"
          >
            <FilePlus2 size={15} />
          </button>
          <button
            className="icon-btn"
            onClick={() => openFileRef.current?.click()}
            data-tooltip="プロジェクトを開く (.sflogic.json / .lcirc.json)"
            aria-label="プロジェクトを開く"
          >
            <FolderOpen size={15} />
          </button>
          <button
            className="icon-btn"
            onClick={onSaveProject}
            data-tooltip="プロジェクトをJSON保存 (.sflogic.json)"
            aria-label="プロジェクト保存"
          >
            <Save size={15} />
          </button>

          <div className="divider" />

          <button
            className={`icon-btn ${editLocked ? 'btn-edit-locked' : ''}`}
            onClick={() => {
              if (editLocked) {
                onNotifyEditLocked('外部モジュールを配置');
                return;
              }
              importModRef.current?.click();
            }}
            data-tooltip={
              editLocked
                ? '実行モード中は外部モジュールを配置できません'
                : '外部モジュール配置（別ファイルを配置）'
            }
            aria-label="外部モジュール配置"
          >
            <GitBranch size={15} />
          </button>
          <button
            className={`icon-btn ${editLocked ? 'btn-edit-locked' : ''}`}
            onClick={onOpenVerilogImport}
            data-tooltip={
              editLocked
                ? '実行モード中は HDL を読み込めません'
                : 'HDL 読込 (Verilog / SystemVerilog インポート)'
            }
            aria-label="HDL読込"
          >
            <FileCode2 size={15} />
          </button>
          <button
            className="icon-btn"
            disabled={!activeCircuit}
            onClick={onOpenNetlistExport}
            data-tooltip="ネットリスト出力 (Verilog / JSON / DOT)"
            aria-label="ネットリスト出力"
          >
            <Share2 size={15} />
          </button>
          <div className="divider" />

          <CloudSyncToolbarControls {...cloudSync} />

          <div className="divider" />

          <button
            className="icon-btn"
            onClick={onLoadSample}
            data-tooltip="サンプルプロジェクトを復元"
            data-tooltip-align="right"
            aria-label="サンプルプロジェクトを復元"
          >
            <Sparkles size={15} />
          </button>
          <button
            className="icon-btn"
            onClick={onOpenFeedback}
            data-tooltip="フィードバック・不具合報告 (GitHub Issue)"
            data-tooltip-align="right"
            aria-label="フィードバック・不具合報告 (GitHub Issue)"
          >
            <MessageSquarePlus size={15} />
          </button>
          <button
            className="icon-btn"
            onClick={onOpenShortcuts}
            data-tooltip="操作ガイド・ショートカット一覧 (?)"
            data-tooltip-align="right"
            aria-label="操作ガイド・ショートカット一覧"
          >
            <HelpCircle size={15} />
          </button>

          <input
            ref={openFileRef}
            type="file"
            accept=".json,.sflogic.json,.lcirc.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onLoadProjectFile(f);
              e.target.value = '';
            }}
          />
          <input
            ref={importModRef}
            type="file"
            accept=".json,.sflogic.json,.lcirc.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImportModuleFile(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Circuit Tabs Bar */}
      <div className="topbar-row tabs-bar">
        <div
          className="tabs-list"
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDropHint(null);
            }
          }}
        >
          {circuits.map((c) => {
            const active = c.id === project.activeCircuitId;
            const hasHdl = Boolean(c.hdlSource || c.hdlFileSource);
            const isDragging = dragTabId === c.id;
            const isEditing = editingTabId === c.id;
            const isDropBefore = dropHint?.targetId === c.id && dropHint.position === 'before';
            const isDropAfter = dropHint?.targetId === c.id && dropHint.position === 'after';
            return (
              <div
                key={c.id}
                className={`circuit-tab ${active ? 'active' : ''} ${hasHdl ? 'hdl-tab' : ''} ${c.isStub ? 'stub' : ''} ${isDragging ? 'dragging-tab' : ''} ${isDropBefore ? 'drop-before' : ''} ${isDropAfter ? 'drop-after' : ''}`}
                draggable={circuits.length > 1 && !isEditing}
                onDragStart={(e) => {
                  if (isEditing) {
                    e.preventDefault();
                    return;
                  }
                  e.dataTransfer.setData('application/schaltflow-logic-tab', c.id);
                  e.dataTransfer.effectAllowed = 'move';
                  setDragTabId(c.id);
                }}
                onDragOver={(e) => {
                  if (!dragTabId || dragTabId === c.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const rect = e.currentTarget.getBoundingClientRect();
                  const position: 'before' | 'after' =
                    e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                  setDropHint((prev) =>
                    prev && prev.targetId === c.id && prev.position === position
                      ? prev
                      : { targetId: c.id, position },
                  );
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const fromId =
                    e.dataTransfer.getData('application/schaltflow-logic-tab') || dragTabId;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const position: 'before' | 'after' =
                    e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                  if (fromId && fromId !== c.id) {
                    onReorderTabs(fromId, c.id, position);
                  }
                  setDragTabId(null);
                  setDropHint(null);
                }}
                onDragEnd={() => {
                  setDragTabId(null);
                  setDropHint(null);
                }}
                onClick={() => {
                  if (!isEditing) onSelectCircuit(c.id);
                }}
                onDoubleClick={(e) => {
                  if (editLocked || c.isStub) return;
                  e.stopPropagation();
                  setEditingTabId(c.id);
                  setEditingTabName(c.name);
                }}
                title={
                  editLocked || c.isStub
                    ? c.name
                    : circuits.length > 1
                      ? `${c.name}（ダブルクリックで名前変更 / ドラッグで順番入替）`
                      : `${c.name}（ダブルクリックで名前変更）`
                }
              >
                <span className="tab-dot" />
                {isEditing ? (
                  <input
                    className="tab-rename-input"
                    value={editingTabName}
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditingTabName(e.target.value)}
                    onBlur={() => commitTabRename(c.id)}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        commitTabRename(c.id);
                      } else if (e.key === 'Escape') {
                        setEditingTabId(null);
                      }
                    }}
                  />
                ) : (
                  <span className="tab-name">
                    <OverbarText text={c.name} />
                  </span>
                )}
                <button
                  className="tab-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(c.id);
                  }}
                  title="タブを閉じる（モジュール定義は左パレットに残ります）"
                  aria-label={`${c.name} のタブを閉じる`}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
          <button
            className={`tab-add ${editLocked ? 'btn-edit-locked' : ''}`}
            onClick={onNewCircuit}
            title={
              editLocked
                ? '実行モード中は新規モジュールを作成できません（「編集に戻る」で編集再開）'
                : '新しい回路 / モジュールを作成'
            }
          >
            <Plus size={14} />
            <span>新規モジュール</span>
          </button>
          <button
            className={`tab-add tab-add-hdl ${editLocked ? 'btn-edit-locked' : ''}`}
            onClick={onNewHdlCircuit}
            title={
              editLocked
                ? '実行モード中は新規モジュールを作成できません（「編集に戻る」で編集再開）'
                : '最初から Verilog / SystemVerilog コードで新規モジュールを作成'
            }
          >
            <FileCode2 size={13} />
            <span>新規HDL</span>
          </button>
        </div>

        <div className="tabs-actions">
          <button
            className={`mini-btn ${watchPanelOpen ? 'active-watch' : ''}`}
            disabled={!activeCircuit}
            onClick={onToggleWatchPanel}
            title="信号ウォッチ一覧 & 波形タイムチャートパネルを表示 / 非表示"
          >
            <Activity size={12} />
            <span>ウォッチ / 波形</span>
            {watchCount > 0 && <span className="watch-count-pill">{watchCount}</span>}
          </button>
          {activeHasHdl && activeCircuit && (
            <button
              className={`mini-btn active-hdl ${activeCircuit.hdlDiverged ? 'hdl-diverged' : ''}`}
              onClick={() => onOpenHdlSource(activeCircuit.id)}
              title={
                activeCircuit.hdlDiverged
                  ? 'このモジュールのHDLソースを表示・再合成（回路図側が手動編集され元ソースと分離しています）'
                  : 'このモジュールのHDLソースを表示・編集・再合成'
              }
            >
              <FileCode2 size={12} />
              <span>HDLソース</span>
              {activeCircuit.hdlDiverged && <span className="diverged-dot" title="回路側編集済" />}
            </button>
          )}
          <button
            className="mini-btn"
            disabled={!activeCircuit}
            onClick={onOpenSymbolEditor}
            title="この回路のモジュール端子方向・配置を編集"
          >
            <Download size={12} style={{ transform: 'rotate(-90deg)' }} />
            <span>シンボル定義</span>
          </button>
          <div className="signal-legend" title="4値信号カラー凡例">
            <span className="leg leg-0">0</span>
            <span className="leg leg-1">1</span>
            <span className="leg leg-x">X</span>
            <span className="leg leg-z">Z</span>
          </div>
        </div>
      </div>
    </header>
  );
};
