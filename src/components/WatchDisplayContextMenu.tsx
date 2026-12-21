import React, { useEffect, useRef } from 'react';
import { Check } from 'lucide-react';
import { resolveWatchFracBits, WatchRadix, WatchTarget } from '../core/debug';

const RADIX_OPTIONS: readonly { value: WatchRadix; label: string }[] = [
  { value: 'hex', label: 'HEX（16進）' },
  { value: 'bin', label: 'BIN（2進）' },
  { value: 'dec', label: 'DEC（符号なし10進）' },
  { value: 'signed', label: 'SIGNED（符号付き10進）' },
];

export interface WatchContextMenuState {
  targetId: string;
  label: string;
  width: number;
  x: number;
  y: number;
}

export function clampWatchMenuPosition(
  clientX: number,
  clientY: number,
  bitWidth: number,
): { x: number; y: number } {
  const estW = 240;
  const estH = bitWidth > 1 ? 330 : 210;
  return {
    x: Math.max(8, Math.min(clientX, window.innerWidth - estW - 8)),
    y: Math.max(8, Math.min(clientY, window.innerHeight - estH - 8)),
  };
}

interface WatchDisplayContextMenuProps {
  menu: WatchContextMenuState;
  target: WatchTarget;
  globalRadix?: WatchRadix;
  globalFracBits?: number;
  onUpdateTarget: (targetId: string, patch: Partial<WatchTarget>) => void;
  onClose: () => void;
}

export const WatchDisplayContextMenu: React.FC<WatchDisplayContextMenuProps> = ({
  menu,
  target,
  globalRadix = 'auto',
  globalFracBits = 0,
  onUpdateTarget,
  onClose,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onOutside = (e: MouseEvent | TouchEvent) => {
      const node = e.target as Node | null;
      if (menuRef.current && node && menuRef.current.contains(node)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('touchstart', onOutside, { passive: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('touchstart', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const effectiveFrac = resolveWatchFracBits(target, globalFracBits);
  const autoLabel =
    globalRadix === 'auto'
      ? '自動 / 一括設定に従う'
      : `一括設定に従う (${globalRadix.toUpperCase()})`;

  return (
    <div
      ref={menuRef}
      className="watch-context-menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      aria-label={`${menu.label} の表示設定`}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="watch-ctx-header">
        <span className="watch-ctx-sig">{menu.label}</span>
        <span className="watch-ctx-width">[{menu.width}bit]</span>
      </div>

      <div className="watch-ctx-section">基数表示</div>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={target.radix === 'auto'}
        className={`watch-ctx-item ${target.radix === 'auto' ? 'active' : ''}`}
        onClick={() => {
          onUpdateTarget(target.id, { radix: 'auto' });
          onClose();
        }}
      >
        <span className="watch-ctx-check">{target.radix === 'auto' && <Check size={12} />}</span>
        <span>{autoLabel}</span>
      </button>

      {RADIX_OPTIONS.map((opt) => {
        const active = target.radix === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="menuitemradio"
            aria-checked={active}
            className={`watch-ctx-item ${active ? 'active' : ''}`}
            onClick={() => {
              onUpdateTarget(target.id, { radix: opt.value });
              onClose();
            }}
          >
            <span className="watch-ctx-check">{active && <Check size={12} />}</span>
            <span>{opt.label}</span>
          </button>
        );
      })}

      {menu.width > 1 && (
        <>
          <div className="watch-ctx-divider" />
          <div className="watch-ctx-section">固定小数点（小数部ビット数）</div>
          <div className="watch-ctx-fixed-row">
            <label className="watch-ctx-fixed-label">
              <span>小数bit</span>
              <input
                type="number"
                className="watch-ctx-fixed-input"
                min={0}
                max={Math.min(32, menu.width)}
                value={effectiveFrac}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (!Number.isFinite(v)) return;
                  const clamped = Math.max(0, Math.min(menu.width, Math.round(v)));
                  onUpdateTarget(target.id, { fracBits: clamped });
                }}
              />
            </label>
            <button
              type="button"
              className="watch-ctx-mini-btn"
              onClick={() => onUpdateTarget(target.id, { fracBits: 0 })}
            >
              整数(0)
            </button>
            <button
              type="button"
              className="watch-ctx-mini-btn"
              disabled={target.fracBits === undefined}
              onClick={() => onUpdateTarget(target.id, { fracBits: undefined })}
            >
              一括({globalFracBits})
            </button>
          </div>
        </>
      )}
    </div>
  );
};
