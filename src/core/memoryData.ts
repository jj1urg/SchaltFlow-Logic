import type { GateProps } from './types';

export const MAX_MEM_ADDR_BITS = 16;
export const MAX_MEM_DEPTH = 1 << MAX_MEM_ADDR_BITS; // 65,536 words
export const HEX_EDITOR_PAGE_SIZE = 64;

export type MemoryPropsSubset = Pick<GateProps, 'memoryData' | 'memorySparse'>;

export interface MemoryPageRange {
  pageIndex: number;
  pageCount: number;
  startAddr: number;
  endAddr: number;
}

export function clampMemAddrBits(addrBits: number | undefined, fallback = 4): number {
  const n =
    typeof addrBits === 'number' && Number.isFinite(addrBits) ? Math.floor(addrBits) : fallback;
  return Math.max(1, Math.min(MAX_MEM_ADDR_BITS, n));
}

export function getDataBitMask(dataBits: number | undefined): number {
  const db = Math.max(1, Math.min(32, Math.floor(dataBits ?? 4)));
  return db >= 32 ? 0xffffffff : ((1 << db) - 1) >>> 0;
}

/**
 * Read a single word from either dense `memoryData` or sparse `memorySparse`
 * without allocating a full 2^addrBits backing array (O(1)).
 */
export function readMemoryWord(props: MemoryPropsSubset, addr: number): number {
  if (addr < 0) return 0;
  if (props.memorySparse) {
    return props.memorySparse[String(addr)] ?? 0;
  }
  return props.memoryData?.[addr] ?? 0;
}

/**
 * Compactly encode a memory word array for JSON / localStorage persistence:
 * - All-zero memories store as `memoryData: []` (2 bytes in JSON).
 * - Large memories (`lastNonZero >= 256`) with sparse content (<25% density)
 *   store as `memorySparse` (`{ "addr": value }`) to avoid megabyte JSON bloat.
 * - Dense memories store as a trailing-zero-trimmed `memoryData` array.
 */
export function encodeMemoryProps(
  words: readonly number[],
  maxVal: number,
): { memoryData?: number[]; memorySparse?: Record<string, number> } {
  // Small memories (<= 256 words, <= 8-bit address) keep their full dense array
  // for 100% backward compatibility with existing snapshots and tiny JSON footprint.
  if (words.length <= 256) {
    return {
      memoryData: words.map((v) => ((v ?? 0) & maxVal) >>> 0),
      memorySparse: undefined,
    };
  }

  let lastNonZero = -1;
  let nonZeroCount = 0;
  for (let i = 0; i < words.length; i++) {
    const v = ((words[i] ?? 0) & maxVal) >>> 0;
    if (v !== 0) {
      lastNonZero = i;
      nonZeroCount += 1;
    }
  }

  if (lastNonZero === -1) {
    return { memoryData: [], memorySparse: undefined };
  }

  if (lastNonZero >= 256 && nonZeroCount * 4 <= lastNonZero) {
    const sparse: Record<string, number> = {};
    for (let i = 0; i <= lastNonZero; i++) {
      const v = ((words[i] ?? 0) & maxVal) >>> 0;
      if (v !== 0) sparse[String(i)] = v;
    }
    return { memoryData: undefined, memorySparse: sparse };
  }

  const trimmed = Array.from(
    { length: lastNonZero + 1 },
    (_, i) => ((words[i] ?? 0) & maxVal) >>> 0,
  );
  return { memoryData: trimmed, memorySparse: undefined };
}

/**
 * Expand `memoryData` / `memorySparse` into a fixed-length dense array of `size` words.
 */
export function materializeMemoryArray(
  props: MemoryPropsSubset,
  size: number,
  maxVal: number,
): number[] {
  const out = Array.from({ length: size }, () => 0);
  if (props.memorySparse) {
    for (const [k, raw] of Object.entries(props.memorySparse)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < size) {
        out[idx] = ((raw ?? 0) & maxVal) >>> 0;
      }
    }
    return out;
  }
  const src = props.memoryData ?? [];
  const limit = Math.min(size, src.length);
  for (let i = 0; i < limit; i++) {
    out[i] = ((src[i] ?? 0) & maxVal) >>> 0;
  }
  return out;
}

/**
 * Compute clamped pagination bounds for the HEX memory editor UI.
 */
export function getMemoryPageRange(
  size: number,
  requestedPage: number,
  pageSize = HEX_EDITOR_PAGE_SIZE,
): MemoryPageRange {
  const safeSize = Math.max(1, Math.floor(size));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const pageCount = Math.max(1, Math.ceil(safeSize / safePageSize));
  const pageIndex = Math.max(0, Math.min(pageCount - 1, Math.floor(requestedPage)));
  const startAddr = pageIndex * safePageSize;
  const endAddr = Math.min(safeSize - 1, startAddr + safePageSize - 1);
  return { pageIndex, pageCount, startAddr, endAddr };
}
