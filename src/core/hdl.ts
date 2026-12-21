import {
  getGateBounds,
  getGatePins,
  getGateSize,
  getInterfaceTotalWidth,
  getMuxConfig,
  getPinWorldPos,
  getPinWorldSide,
  GRID_SIZE,
  snapToGrid,
} from './catalog';
import {
  expandGenerateBlocks,
  expandInsideExpressions,
  extractPureFunctions,
  extractSvInterfaces,
  inlinePureFunctionCalls,
  parseReadmemData,
  preprocessHdlFiles,
  type PureSvFunction,
  type SvInterfaceDef,
} from './hdlPreprocess';
import { overbarToIdentString } from './labelFormat';
import { fromLiteral, toBinString } from './logic4';
import {
  clampMemAddrBits,
  encodeMemoryProps,
  getDataBitMask,
  MAX_MEM_ADDR_BITS,
  MAX_MEM_DEPTH,
  readMemoryWord,
} from './memoryData';
import { createBatchWireRouter } from './routing';
import {
  CircuitDocument,
  GateInstance,
  GateType,
  HdlProjectBundle,
  PinRef,
  ProjectDocument,
  StubPort,
  Wire,
} from './types';

function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

// ============================================================================
// Verilog / SystemVerilog Structural & RTL Importer (with Stub & Auto-Layout)
// ============================================================================

export interface HdlSourceFile {
  name: string;
  content: string;
}

export interface ImportOptions {
  /** Existing project circuits so re-synthesis or incremental imports link to already-defined modules */
  existingCircuits?: Record<string, CircuitDocument>;
  /** Preserve this exact circuitId for the primary synthesized module (used during in-place HDL re-synthesis) */
  preserveCircuitId?: string;
  /** Preserve circuitIds by module name (used when re-synthesizing an entire HDL project bundle in-place) */
  preserveIdByModuleName?: Map<string, string>;
  /** Explicit top module name designated by the user */
  topModuleName?: string;
  /** Optional custom name for the created HdlProjectBundle */
  projectName?: string;
  /** Preserve an existing HdlProjectBundle ID when re-synthesizing a project bundle */
  hdlProjectId?: string;
}

export interface ImportResult {
  circuits: CircuitDocument[];
  topCircuitId: string;
  hdlProject: HdlProjectBundle;
  warnings: string[];
}

export interface HdlModuleTreeNode {
  key: string;
  circuitId: string;
  moduleName: string;
  instanceName?: string;
  fileName?: string;
  isTop: boolean;
  isStub: boolean;
  hasHdl: boolean;
  hdlDiverged: boolean;
  children: HdlModuleTreeNode[];
}

/**
 * Build the hierarchical module instantiation tree for an HdlProjectBundle,
 * starting at `bundle.topCircuitId`, plus any modules defined in the bundle that are
 * not reachable under the current top module (e.g. separate testbenches or unused helpers).
 */
export function buildHdlModuleTree(
  bundle: HdlProjectBundle,
  circuits: Record<string, CircuitDocument>,
): { root: HdlModuleTreeNode | null; orphans: HdlModuleTreeNode[] } {
  const reachable = new Set<string>();

  const buildNode = (
    circuitId: string,
    pathKey: string,
    ancestors: Set<string>,
    instanceName?: string,
  ): HdlModuleTreeNode | null => {
    const doc = circuits[circuitId];
    if (!doc || doc.isStub) return null;
    reachable.add(circuitId);

    const children: HdlModuleTreeNode[] = [];
    if (!ancestors.has(circuitId)) {
      const nextAnc = new Set(ancestors);
      nextAnc.add(circuitId);
      for (const g of doc.gates) {
        if (g.type !== 'SUBCIRCUIT' || !g.props.subcircuitId) continue;
        const subDoc = circuits[g.props.subcircuitId];
        if (!subDoc || subDoc.isStub) continue;
        const instLabel = g.label.includes(':') ? g.label.split(':')[0].trim() : g.label.trim();
        const child = buildNode(subDoc.id, `${pathKey}/${g.id}`, nextAnc, instLabel || subDoc.name);
        if (child) children.push(child);
      }
    }

    return {
      key: pathKey,
      circuitId: doc.id,
      moduleName: doc.name,
      instanceName,
      fileName: doc.hdlFileName,
      isTop: doc.id === bundle.topCircuitId,
      isStub: false,
      hasHdl: Boolean(doc.hdlSource || doc.hdlFileSource),
      hdlDiverged: Boolean(doc.hdlDiverged),
      children,
    };
  };

  const root = buildNode(bundle.topCircuitId, `root:${bundle.topCircuitId}`, new Set());

  const orphans: HdlModuleTreeNode[] = [];
  for (const cid of bundle.moduleCircuitIds) {
    if (reachable.has(cid)) continue;
    const doc = circuits[cid];
    if (!doc || doc.isStub) continue;
    const node = buildNode(cid, `orphan:${cid}`, new Set());
    if (node) orphans.push(node);
  }

  return { root, orphans };
}

/**
 * Select the most likely top module among parsed modules:
 * 1. Find all uninstantiated root modules (not instantiated by any other parsed module).
 * 2. Score each root by its recursive hierarchy size + direct instance count so a real
 *    top-level system (e.g. `td4_cpu` with 8 instances) always beats an unused/mismatched
 *    leaf module (e.g. `rom_16x8` with 0 instances) regardless of filename/alphabetical order!
 */
function pickBestTopModule<T extends { name: string; instances: { moduleName: string }[] }>(
  parsed: T[],
): T {
  const byName = new Map(parsed.map((p) => [p.name, p]));
  const instantiatedNames = new Set<string>();
  for (const pm of parsed) {
    for (const inst of pm.instances) instantiatedNames.add(inst.moduleName);
  }

  const roots = parsed.filter((pm) => !instantiatedNames.has(pm.name));
  const candidates = roots.length > 0 ? roots : parsed;
  if (candidates.length === 1) return candidates[0];

  const countSubtree = (name: string, seen: Set<string>): number => {
    const mod = byName.get(name);
    if (!mod || seen.has(name)) return 0;
    seen.add(name);
    let total = 0;
    for (const inst of mod.instances) {
      total += 1;
      if (byName.has(inst.moduleName)) {
        total += 2 + countSubtree(inst.moduleName, seen);
      }
    }
    return total;
  };

  let best = candidates[0];
  let bestScore = -Infinity;
  for (const cand of candidates) {
    let score = countSubtree(cand.name, new Set()) * 10 + cand.instances.length * 5;
    if (/(?:^|_)(?:top|cpu|soc|sys|system|main)(?:$|_)/i.test(cand.name)) score += 4;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

export interface HdlFileInspection {
  file: HdlSourceFile;
  valid: boolean;
  reason?: string;
}

const MAX_HDL_FILE_BYTES = 2 * 1024 * 1024; // 2MB per file safety cap
const NON_HDL_EXT_RE =
  /\.(?:xci|xml|xdc|bd|xpr|dcp|bit|ltx|json|yaml|yml|toml|csv|tsv|md|html|htm|css|js|ts|py|c|cpp|h|hpp|pdf|png|jpe?g|gif|svg|zip|tar|gz)(?:\.txt)?$/i;

/**
 * Validate whether a source file contains supported Verilog/SystemVerilog module definitions
 * and reject non-HDL formats (Vivado .xci XML, JSON, binary, oversized files, etc.) cleanly
 * before running heavy parsing/synthesis.
 */
export function inspectHdlSourceFile(file: HdlSourceFile): HdlFileInspection {
  const content = file.content ?? '';
  const trimmed = content.trim();
  if (!trimmed) {
    return { file, valid: false, reason: 'ファイルが空です' };
  }
  if (content.length > MAX_HDL_FILE_BYTES) {
    return {
      file,
      valid: false,
      reason: `ファイルサイズが大きすぎます（${Math.round(content.length / 1024)}KB > 2048KB）`,
    };
  }

  // Binary / NUL byte detection on prefix
  const sampleLen = Math.min(content.length, 2048);
  let ctrlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const code = content.charCodeAt(i);
    if (code === 0) {
      return { file, valid: false, reason: 'バイナリファイルのため解釈できません' };
    }
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      ctrlCount++;
    }
  }
  if (sampleLen > 0 && ctrlCount / sampleLen > 0.05) {
    return {
      file,
      valid: false,
      reason: 'バイナリまたは未対応エンコーディングのため解釈できません',
    };
  }

  // Fast XML / Vivado IP-XACT / HTML / JSON rejection
  const head = trimmed.slice(0, 256);
  if (/^<\?xml\b|^<spirit:|^<ipxact:|^<!doctype\b|^<html\b|^<project\b/i.test(head)) {
    return {
      file,
      valid: false,
      reason: 'XML / Vivado IP設定ファイル（.xci 等）であり Verilog/SystemVerilog ではありません',
    };
  }
  if ((head.startsWith('{') || head.startsWith('[')) && !/\bmodule\s+\w+/.test(content)) {
    return { file, valid: false, reason: 'JSON / 非HDLデータのため解釈できません' };
  }

  const clean = stripCommentsAndDirectives(content);
  const hasModuleEnd =
    /\bmodule\s+\w+/.test(clean) && clean.includes('endmodule') && /\bendmodule\b/.test(clean);
  const hasPackageEnd =
    /\bpackage\s+\w+/.test(clean) && clean.includes('endpackage') && /\bendpackage\b/.test(clean);
  const hasInterfaceEnd =
    /\binterface\s+\w+/.test(clean) &&
    clean.includes('endinterface') &&
    /\bendinterface\b/.test(clean);
  const isHeaderExt = /\.(?:svh|vh)$/i.test(file.name.trim());
  const isMemDataExt = /\.(?:hex|mem|mif)$/i.test(file.name.trim());
  const hasHeaderDecls =
    !NON_HDL_EXT_RE.test(file.name.trim()) &&
    (isHeaderExt ||
      isMemDataExt ||
      /(?:^|\n)[ \t]*`(?:define|include|ifdef|ifndef)\b/.test(content) ||
      /\b(?:typedef|localparam|parameter)\b/.test(clean));

  if (!hasModuleEnd && !hasPackageEnd && !hasInterfaceEnd && !hasHeaderDecls) {
    if (NON_HDL_EXT_RE.test(file.name.trim())) {
      return {
        file,
        valid: false,
        reason: '未対応のファイル形式（Verilog/SystemVerilog 以外）です',
      };
    }
    return {
      file,
      valid: false,
      reason: 'Verilog/SystemVerilog の module / package / ヘッダ定義が見つかりません',
    };
  }

  return { file, valid: true };
}

/** Quickly list all module names defined across one or more HDL source files (for top-module selection UI) */
export function listModuleNamesInFiles(
  files: HdlSourceFile[],
): { name: string; fileName: string }[] {
  const seen = new Set<string>();
  const list: { name: string; fileName: string }[] = [];
  for (const f of files) {
    if (!inspectHdlSourceFile(f).valid) continue;
    const clean = stripCommentsAndDirectives(f.content);
    const re = /\bmodule\s+(\w+)\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
      const name = m[1];
      if (!seen.has(name)) {
        seen.add(name);
        list.push({ name, fileName: f.name });
      }
    }
  }
  return list;
}

export interface HdlNonModuleFileItem {
  fileIndex: number;
  fileName: string;
  label: string;
  kind: 'pkg' | 'if' | 'hdr' | 'mem';
}

/**
 * List project files that do not define any `module ... endmodule` (e.g. `package`,
 * `interface`, `.svh` header files, or `.hex`/`.mem` memory initialization files)
 * so the hierarchy tree can display them in a dedicated section alongside modules.
 */
export function listNonModuleProjectFiles(files: HdlSourceFile[]): HdlNonModuleFileItem[] {
  const result: HdlNonModuleFileItem[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const fileName = f.name.trim() || `file_${i + 1}.sv`;
    if (/\.(?:hex|mem|mif)$/i.test(fileName)) {
      result.push({ fileIndex: i, fileName, label: fileName, kind: 'mem' });
      continue;
    }
    const clean = stripCommentsAndDirectives(f.content ?? '');
    if (/\bmodule\s+\w+/.test(clean) && /\bendmodule\b/.test(clean)) {
      continue;
    }
    const pkgM = clean.match(/\bpackage\s+(\w+)\b/);
    if (pkgM && /\bendpackage\b/.test(clean)) {
      result.push({ fileIndex: i, fileName, label: pkgM[1], kind: 'pkg' });
      continue;
    }
    const ifM = clean.match(/\binterface\s+(?:automatic\s+|static\s+)?(\w+)\b/);
    if (ifM && /\bendinterface\b/.test(clean)) {
      result.push({ fileIndex: i, fileName, label: ifM[1], kind: 'if' });
      continue;
    }
    result.push({ fileIndex: i, fileName, label: fileName, kind: 'hdr' });
  }
  return result;
}

/** Infer the most likely top module name across one or more HDL source files (for preview in import UI) */
export function inferTopModuleName(files: HdlSourceFile[]): string | null {
  const warnings: string[] = [];
  const all: ParsedModule[] = [];
  for (const f of files) {
    if (!inspectHdlSourceFile(f).valid) continue;
    all.push(...parseModules(f.content, warnings));
  }
  if (all.length === 0) return null;
  return pickBestTopModule(all).name;
}

interface ParsedPort {
  name: string;
  /** Visual port label on canvas/symbol (e.g. `a[0]`, `pkt.data`); defaults to `name` */
  displayLabel?: string;
  dir: 'in' | 'out' | 'inout';
  bitWidth: number;
}

interface ParsedPortGroup {
  groupName: string;
  kind: 'array' | 'struct' | 'interface';
  isPacked?: boolean;
  members: {
    portName: string;
    displayLabel: string;
    dir: 'in' | 'out' | 'inout';
    bitWidth: number;
    fieldName?: string;
  }[];
}

interface ParsedInst {
  moduleName: string;
  instName: string;
  conns: { portName?: string; signal: string }[];
  hasWildcard?: boolean;
}

interface ParsedAssign {
  lhs: string;
  rhs: string;
}

interface ParsedFF {
  target: string;
  clkNet: string;
  dExpr: string;
  enExpr?: string;
  rstNet?: string;
  rstActiveLow?: boolean;
  syncReset?: boolean;
  resetVal?: string;
}

interface ParsedLatch {
  target: string;
  enExpr: string;
  dExpr: string;
}

interface ParsedMemory {
  kind: 'RAM' | 'ROM';
  name: string;
  addrBits: number;
  dataBits: number;
  memoryData: number[];
  addrExpr: string;
  outNet?: string;
  oeExpr?: string;
  clkNet?: string;
  clkNegEdge?: boolean;
  weExpr?: string;
  dinExpr?: string;
}

interface SvEnumType {
  name: string;
  bitWidth: number;
  signed: boolean;
  members: Map<string, number>;
}

interface SvStructField {
  /** Internal flattened suffix (e.g. 'data' or 'hdr__id') */
  name: string;
  /** Human-readable dotted path (e.g. 'data' or 'hdr.id') */
  displayName: string;
  bitWidth: number;
  signed: boolean;
}

interface SvStructType {
  name: string;
  fields: SvStructField[];
  totalWidth: number;
}

interface ParsedStructBundle {
  mode: 'pack' | 'unpack';
  varName: string;
  busNet: string;
  structType: SvStructType;
}

interface ParsedModule {
  name: string;
  params: Map<string, number>;
  ports: ParsedPort[];
  portGroups?: Map<string, ParsedPortGroup>;
  arrayDecls?: Map<string, ArrayDeclInfo>;
  structVars?: Map<string, SvStructType>;
  structBundles?: ParsedStructBundle[];
  interfaceInsts?: Set<string>;
  wires: Map<string, number>;
  signedNets: Set<string>;
  assigns: ParsedAssign[];
  ffs: ParsedFF[];
  latches: ParsedLatch[];
  memories: ParsedMemory[];
  primitives: { kind: GateType; instName: string; outNet: string; inNets: string[] }[];
  instances: ParsedInst[];
}

function stripCommentsAndDirectives(src: string): string {
  return (
    src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/[^\n]*/g, ' ')
      // Strip Verilog/SV compiler directives like `timescale, `default_nettype, `include, `define, `ifdef...
      .replace(/^[ \t]*`[^\n]*/gm, ' ')
  );
}

/**
 * Extract the exact untouched `module <name> ... endmodule` source text for each module
 * in the raw HDL input, preserving original comments, formatting, and non-synthesizable blocks.
 */
function extractOriginalModuleSources(rawSource: string): Map<string, string> {
  const result = new Map<string, string>();
  const len = rawSource.length;
  let i = 0;
  let inModule = false;
  let modStart = 0;
  let modName = '';

  const isIdentChar = (c: string) => /\w/.test(c);

  const skipWsAndComments = (pos: number): number => {
    let p = pos;
    while (p < len) {
      if (/\s/.test(rawSource[p])) {
        p++;
      } else if (rawSource[p] === '/' && rawSource[p + 1] === '/') {
        p += 2;
        while (p < len && rawSource[p] !== '\n') p++;
      } else if (rawSource[p] === '/' && rawSource[p + 1] === '*') {
        p += 2;
        while (p < len && !(rawSource[p] === '*' && rawSource[p + 1] === '/')) p++;
        p += 2;
      } else {
        break;
      }
    }
    return p;
  };

  while (i < len) {
    const ch = rawSource[i];
    // Skip line comments
    if (ch === '/' && rawSource[i + 1] === '/') {
      i += 2;
      while (i < len && rawSource[i] !== '\n') i++;
      continue;
    }
    // Skip block comments
    if (ch === '/' && rawSource[i + 1] === '*') {
      i += 2;
      while (i < len && !(rawSource[i] === '*' && rawSource[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Skip string literals
    if (ch === '"') {
      i++;
      while (i < len && rawSource[i] !== '"') {
        if (rawSource[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }

    if (isIdentChar(ch) && (i === 0 || !isIdentChar(rawSource[i - 1]))) {
      let end = i;
      while (end < len && isIdentChar(rawSource[end])) end++;
      const word = rawSource.slice(i, end);

      if (!inModule && word === 'module') {
        // Rewind to beginning of line so indentation stays intact
        let lineStart = i;
        while (lineStart > 0 && rawSource[lineStart - 1] !== '\n') lineStart--;
        const nameStart = skipWsAndComments(end);
        let nameEnd = nameStart;
        while (nameEnd < len && isIdentChar(rawSource[nameEnd])) nameEnd++;
        const name = rawSource.slice(nameStart, nameEnd);
        if (name) {
          inModule = true;
          modStart = lineStart;
          modName = name;
        }
        i = nameEnd;
        continue;
      }

      if (inModule && word === 'endmodule') {
        const snippet = rawSource.slice(modStart, end).replace(/^\n+|\s+$/g, '');
        if (modName && !result.has(modName)) {
          result.set(modName, snippet);
        }
        inModule = false;
        modName = '';
        i = end;
        continue;
      }

      i = end;
      continue;
    }
    i++;
  }

  return result;
}

/** Resolve `$bits(type_or_signal_or_expr)` calls to their static bit-width integer literals */
function resolveBitsCalls(expr: string, bitWidths: Map<string, number>): string {
  if (!/\$bits\s*\(/.test(expr)) return expr;
  const builtinWidths: Record<string, number> = {
    bit: 1,
    logic: 1,
    reg: 1,
    wire: 1,
    byte: 8,
    shortint: 16,
    int: 32,
    integer: 32,
    longint: 64,
  };
  let cur = expr;
  for (let pass = 0; pass < 6 && /\$bits\s*\(/.test(cur); pass++) {
    const next = cur.replace(/\$bits\s*\(([^()]+)\)/g, (full, innerRaw: string) => {
      const inner = innerRaw.trim();
      if (bitWidths.has(inner)) return String(bitWidths.get(inner)!);
      if (builtinWidths[inner] !== undefined) return String(builtinWidths[inner]);
      // Bit-select or slice like `$bits(a[3:0])`
      const sliceM = inner.match(/^\w+\s*\[\s*(\d+)\s*:\s*(\d+)\s*\]$/);
      if (sliceM) {
        return String(Math.abs(parseInt(sliceM[1], 10) - parseInt(sliceM[2], 10)) + 1);
      }
      // Single bit select `$bits(a[0])`
      if (/^\w+\s*\[\s*\d+\s*\]$/.test(inner)) return '1';
      // Sized Verilog literal like `$bits(8'hFF)`
      const litM = inner.match(/^(\d+)'s?[bhdoBHDO]/);
      if (litM) return litM[1];
      return full;
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** Safely evaluate constant integer expressions like "4", "WIDTH-1", "100_000_000", "64'(LOCAL_FREQ) << 32", "$clog2(RATIO)", "-17'sd32768" without eval (uses BigInt for 64-bit precision) */
function evalParamExprBigInt(expr: string, params: Map<string, number>): bigint | null {
  let s = expr.trim();
  if (!s) return null;
  // Normalize Verilog sized numeric literals (e.g. 17'sd32768, 8'hFF, 4'b1010) to plain integers
  s = s.replace(
    /\b(?:\d[\d_]*)?'s?([bhdo])([0-9a-f_]+)\b/gi,
    (full, baseRaw: string, digitsRaw: string) => {
      const digits = digitsRaw.replace(/_/g, '');
      if (!digits) return full;
      try {
        const b = baseRaw.toLowerCase();
        const v =
          b === 'h'
            ? BigInt(`0x${digits}`)
            : b === 'b'
              ? BigInt(`0b${digits}`)
              : b === 'o'
                ? BigInt(`0o${digits}`)
                : BigInt(digits);
        return v.toString();
      } catch {
        return full;
      }
    },
  );
  // Resolve SystemVerilog $clog2(...) calls from innermost outward
  for (let pass = 0; pass < 8 && /\$clog2\s*\(/.test(s); pass++) {
    const next = s.replace(/\$clog2\s*\(([^()]+)\)/g, (_, inner: string) => {
      const v = evalParamExprBigInt(inner, params);
      if (v === null) return '__ERR__';
      if (v <= 1n) return '0';
      let rem = v - 1n;
      let bits = 0;
      while (rem > 0n) {
        rem >>= 1n;
        bits++;
      }
      return String(bits);
    });
    if (next === s || next.includes('__ERR__')) return null;
    s = next;
  }
  // Substitute parameter identifiers BEFORE size-cast resolution so `NCO_ACC_WIDTH'(...)` becomes `32'(...)`
  for (const [k, v] of params.entries()) {
    s = s.replace(new RegExp(`\\b${k}\\b`, 'g'), String(v));
  }
  // Strip underscores inside decimal literals like `100_000_000`
  s = s.replace(/\b\d[\d_]*\b/g, (tok) => tok.replace(/_/g, ''));
  // Resolve SystemVerilog size casts `<width>'(<expr>)` from innermost outward
  for (let pass = 0; pass < 16 && /\b\d+'\s*\(/.test(s); pass++) {
    let changed = false;
    let out = '';
    let i = 0;
    while (i < s.length) {
      const m = s.slice(i).match(/^(\d+)'\s*\(/);
      if (m) {
        const width = parseInt(m[1], 10);
        const openIdx = i + m[0].length - 1;
        let depth = 1;
        let j = openIdx + 1;
        while (j < s.length && depth > 0) {
          if (s[j] === '(') depth++;
          else if (s[j] === ')') depth--;
          j++;
        }
        if (depth === 0) {
          const inner = s.slice(openIdx + 1, j - 1);
          const innerVal = evalParamExprBigInt(inner, params);
          if (innerVal !== null && width >= 1 && width <= 128) {
            const mask = (1n << BigInt(width)) - 1n;
            const masked = innerVal & mask;
            out += `(${masked.toString()})`;
            i = j;
            changed = true;
            continue;
          }
        }
      }
      out += s[i++];
    }
    if (!changed) break;
    s = out;
  }

  const tokens = s.match(/\d+|&&|\|\||==|!=|<=|>=|<<<|>>>|<<|>>|[+\-*/%()?:<>!&|^~]/g);
  if (!tokens || tokens.join('') !== s.replace(/\s+/g, '')) return null;

  let pos = 0;
  const parseTernary = (): bigint | null => {
    const cond = parseLogOr();
    if (cond === null) return null;
    if (tokens[pos] === '?') {
      pos++;
      const tVal = parseTernary();
      if (tVal === null || tokens[pos] !== ':') return null;
      pos++;
      const fVal = parseTernary();
      if (fVal === null) return null;
      return cond !== 0n ? tVal : fVal;
    }
    return cond;
  };
  const parseLogOr = (): bigint | null => {
    let left = parseLogAnd();
    if (left === null) return null;
    while (tokens[pos] === '||') {
      pos++;
      const right = parseLogAnd();
      if (right === null) return null;
      left = left !== 0n || right !== 0n ? 1n : 0n;
    }
    return left;
  };
  const parseLogAnd = (): bigint | null => {
    let left = parseBitOr();
    if (left === null) return null;
    while (tokens[pos] === '&&') {
      pos++;
      const right = parseBitOr();
      if (right === null) return null;
      left = left !== 0n && right !== 0n ? 1n : 0n;
    }
    return left;
  };
  const parseBitOr = (): bigint | null => {
    let left = parseBitXor();
    if (left === null) return null;
    while (tokens[pos] === '|') {
      pos++;
      const right = parseBitXor();
      if (right === null) return null;
      left = left | right;
    }
    return left;
  };
  const parseBitXor = (): bigint | null => {
    let left = parseBitAnd();
    if (left === null) return null;
    while (tokens[pos] === '^') {
      pos++;
      const right = parseBitAnd();
      if (right === null) return null;
      left = left ^ right;
    }
    return left;
  };
  const parseBitAnd = (): bigint | null => {
    let left = parseEquality();
    if (left === null) return null;
    while (tokens[pos] === '&') {
      pos++;
      const right = parseEquality();
      if (right === null) return null;
      left = left & right;
    }
    return left;
  };
  const parseEquality = (): bigint | null => {
    let left = parseRelational();
    if (left === null) return null;
    while (tokens[pos] === '==' || tokens[pos] === '!=') {
      const op = tokens[pos++];
      const right = parseRelational();
      if (right === null) return null;
      left = op === '==' ? (left === right ? 1n : 0n) : left !== right ? 1n : 0n;
    }
    return left;
  };
  const parseRelational = (): bigint | null => {
    let left = parseShift();
    if (left === null) return null;
    while (
      tokens[pos] === '<' ||
      tokens[pos] === '<=' ||
      tokens[pos] === '>' ||
      tokens[pos] === '>='
    ) {
      const op = tokens[pos++];
      const right = parseShift();
      if (right === null) return null;
      left =
        op === '<'
          ? left < right
            ? 1n
            : 0n
          : op === '<='
            ? left <= right
              ? 1n
              : 0n
            : op === '>'
              ? left > right
                ? 1n
                : 0n
              : left >= right
                ? 1n
                : 0n;
    }
    return left;
  };
  const parseShift = (): bigint | null => {
    let left = parseAdd();
    if (left === null) return null;
    while (
      tokens[pos] === '<<' ||
      tokens[pos] === '>>' ||
      tokens[pos] === '<<<' ||
      tokens[pos] === '>>>'
    ) {
      const op = tokens[pos++];
      const right = parseAdd();
      if (right === null || right < 0n || right > 128n) return null;
      left = op === '<<' || op === '<<<' ? left << right : left >> right;
    }
    return left;
  };
  const parseAdd = (): bigint | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (pos < tokens.length && (tokens[pos] === '+' || tokens[pos] === '-')) {
      const op = tokens[pos++];
      const right = parseTerm();
      if (right === null) return null;
      left = op === '+' ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): bigint | null => {
    let left = parseFactor();
    if (left === null) return null;
    while (
      pos < tokens.length &&
      (tokens[pos] === '*' || tokens[pos] === '/' || tokens[pos] === '%')
    ) {
      const op = tokens[pos++];
      const right = parseFactor();
      if (right === null || ((op === '/' || op === '%') && right === 0n)) return null;
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  };
  const parseFactor = (): bigint | null => {
    if (tokens[pos] === '(') {
      pos++;
      const inner = parseTernary();
      if (tokens[pos] !== ')') return null;
      pos++;
      return inner;
    }
    if (tokens[pos] === '+') {
      pos++;
      return parseFactor();
    }
    if (tokens[pos] === '-') {
      pos++;
      const inner = parseFactor();
      return inner === null ? null : -inner;
    }
    if (tokens[pos] === '!') {
      pos++;
      const inner = parseFactor();
      return inner === null ? null : inner === 0n ? 1n : 0n;
    }
    if (tokens[pos] === '~') {
      pos++;
      const inner = parseFactor();
      return inner === null ? null : ~inner;
    }
    const tok = tokens[pos++];
    if (!tok || !/^\d+$/.test(tok)) return null;
    return BigInt(tok);
  };

  const val = parseTernary();
  return val !== null && pos === tokens.length ? val : null;
}

function evalParamExpr(expr: string, params: Map<string, number>): number | null {
  const big = evalParamExprBigInt(expr, params);
  if (big === null) return null;
  const num = Number(big);
  return Number.isSafeInteger(num) ? num : null;
}

function parseWidthSpec(spec: string | undefined, params: Map<string, number>): number {
  if (!spec) return 1;
  const m = spec.match(/\[\s*([^:\]]+)\s*:\s*([^\]]+)\s*\]/);
  if (!m) return 1;
  const msb = evalParamExpr(m[1], params);
  const lsb = evalParamExpr(m[2], params);
  if (msb === null || lsb === null) return 1;
  return Math.max(1, Math.min(64, Math.abs(msb - lsb) + 1));
}

/** Split a string by a single-char separator only at top-level bracket depth (outside (), {}, []) */
function splitTopLevel(str: string, sep = ','): string[] {
  const parts: string[] = [];
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let buf = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') pDepth++;
    else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
    else if (ch === '[') bDepth++;
    else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
    else if (ch === '{') cDepth++;
    else if (ch === '}') cDepth = Math.max(0, cDepth - 1);
    if (ch === sep && pDepth === 0 && bDepth === 0 && cDepth === 0) {
      parts.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0 || parts.length > 0) parts.push(buf);
  return parts;
}

/** Find first top-level single `=` assignment operator (skipping ==, !=, <=, >=, ===, !==) */
function findTopLevelAssignEq(str: string): number {
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '(') pDepth++;
    else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
    else if (ch === '[') bDepth++;
    else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
    else if (ch === '{') cDepth++;
    else if (ch === '}') cDepth = Math.max(0, cDepth - 1);
    else if (ch === '=' && pDepth === 0 && bDepth === 0 && cDepth === 0) {
      const prev = i > 0 ? str[i - 1] : '';
      const next = i + 1 < str.length ? str[i + 1] : '';
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || next === '=') continue;
      return i;
    }
  }
  return -1;
}

function parseParamBlock(raw: string | undefined, params: Map<string, number>): void {
  if (!raw) return;
  for (const item of splitTopLevel(raw, ',')) {
    const m = item.match(
      /(?:parameter\s+)?(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?(\w+)\s*=\s*([\s\S]+)/,
    );
    if (m) {
      const val = evalParamExpr(m[2], params);
      if (val !== null) params.set(m[1], val);
    }
  }
}

const PRIMITIVE_MAP: Record<string, GateType> = {
  and: 'AND',
  or: 'OR',
  xor: 'XOR',
  nand: 'NAND',
  nor: 'NOR',
  xnor: 'XNOR',
  not: 'NOT',
  buf: 'BUF',
};

const KEYWORDS = new Set([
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
  'repeat',
  'forever',
  'case',
  'casex',
  'casez',
  'endcase',
  'default',
  'interface',
  'endinterface',
  'task',
  'endtask',
  'function',
  'endfunction',
  'assert',
  'assume',
  'cover',
  'restrict',
  'expect',
  'property',
  'endproperty',
  'sequence',
  'endsequence',
  'covergroup',
  'endgroup',
  'clocking',
  'endclocking',
  'class',
  'endclass',
  'package',
  'endpackage',
  'specify',
  'endspecify',
  'generate',
  'endgenerate',
  'genvar',
  'typedef',
  'struct',
  'enum',
  'union',
  'import',
  'export',
  'return',
  'fork',
  'join',
  'wait',
  'disable',
  'force',
  'release',
  'deassign',
  'timeunit',
  'timeprecision',
  'real',
  'realtime',
  'integer',
  'int',
  'shortint',
  'longint',
  'byte',
  'time',
  'string',
  'void',
  'const',
  'static',
  'automatic',
  'signed',
  'unsigned',
  'unique',
  'priority',
  'posedge',
  'negedge',
  'edge',
  'and',
  'or',
  'xor',
  'nand',
  'nor',
  'xnor',
  'not',
  'buf',
]);

// --- Balanced begin/end & procedural block parser helpers ---

interface BlockRange {
  start: number;
  end: number;
  inner: string;
}

/** Find the index of the matching `endcase` for a `case`/`casez`/`casex` starting at `startIdx`, supporting arbitrary nesting */
function findMatchingEndcase(src: string, startIdx: number): number {
  let depth = 0;
  const re = /\b(case[xz]?|endcase)\b/g;
  re.lastIndex = startIdx;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (m[1] === 'endcase') {
      depth--;
      if (depth <= 0) return m.index;
    } else {
      depth++;
    }
  }
  return -1;
}

/** Given `src` and an index pointing at or right before a statement/begin-block, extract its balanced span */
function extractProceduralBody(src: string, fromIdx: number): BlockRange | null {
  let i = fromIdx;
  while (i < src.length && /\s/.test(src[i])) i++;
  if (i >= src.length) return null;

  // Optional label: begin : lbl
  if (src.slice(i).startsWith('begin') && (i + 5 >= src.length || !/\w/.test(src[i + 5]))) {
    let cursor = i + 5;
    const lblMatch = src.slice(cursor).match(/^\s*:\s*\w+/);
    if (lblMatch) cursor += lblMatch[0].length;
    const innerStart = cursor;
    let depth = 1;
    const tokenRe = /\b(begin|end)\b/g;
    tokenRe.lastIndex = cursor;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(src)) !== null) {
      if (tm[1] === 'begin') depth++;
      else {
        depth--;
        if (depth === 0) {
          return { start: i, end: tm.index + 3, inner: src.slice(innerStart, tm.index) };
        }
      }
    }
    return { start: i, end: src.length, inner: src.slice(innerStart) };
  }

  // Case block: case (...) ... endcase
  if (/^(?:unique\s+|priority\s+)?case[xz]?\b/.test(src.slice(i))) {
    const endIdx = findMatchingEndcase(src, i);
    if (endIdx !== -1) {
      return { start: i, end: endIdx + 7, inner: src.slice(i, endIdx + 7) };
    }
  }

  // If (...) stmt [else stmt]
  if (/^(?:unique\s+|priority\s+)?if\b/.test(src.slice(i))) {
    const parenOpen = src.indexOf('(', i);
    if (parenOpen !== -1) {
      let d = 0;
      let pClose = -1;
      for (let k = parenOpen; k < src.length; k++) {
        if (src[k] === '(') d++;
        else if (src[k] === ')') {
          d--;
          if (d === 0) {
            pClose = k;
            break;
          }
        }
      }
      if (pClose !== -1) {
        const thenPart = extractProceduralBody(src, pClose + 1);
        if (thenPart) {
          let endPos = thenPart.end;
          const afterThen = src.slice(endPos).match(/^\s*else\b/);
          if (afterThen) {
            const elsePart = extractProceduralBody(src, endPos + afterThen[0].length);
            if (elsePart) endPos = elsePart.end;
          }
          return { start: i, end: endPos, inner: src.slice(i, endPos) };
        }
      }
    }
  }

  // For (...) body
  if (/^for\s*\(/.test(src.slice(i))) {
    const parenOpen = src.indexOf('(', i);
    if (parenOpen !== -1) {
      let d = 0;
      let pClose = -1;
      for (let k = parenOpen; k < src.length; k++) {
        if (src[k] === '(') d++;
        else if (src[k] === ')') {
          d--;
          if (d === 0) {
            pClose = k;
            break;
          }
        }
      }
      if (pClose !== -1) {
        const loopBody = extractProceduralBody(src, pClose + 1);
        if (loopBody) {
          return { start: i, end: loopBody.end, inner: src.slice(i, loopBody.end) };
        }
      }
    }
  }

  // Single statement ending with ';'
  const semi = src.indexOf(';', i);
  if (semi === -1) return null;
  return { start: i, end: semi + 1, inner: src.slice(i, semi + 1) };
}

interface ArrayDeclInfo {
  elemWidth: number;
  dims: [number, number][];
  signed: boolean;
  isPacked?: boolean;
}

/** Parse one or more `[hi:lo]` or SV size-only `[N]` bracket specs into `[lo, hi]` pairs */
function parseDimBrackets(
  str: string | undefined,
  params: Map<string, number>,
): [number, number][] {
  if (!str) return [];
  const dims: [number, number][] = [];
  for (const dt of str.matchAll(/\[\s*([^\]]+)\s*\]/g)) {
    const inner = dt[1].trim();
    const colonIdx = inner.indexOf(':');
    if (colonIdx !== -1) {
      const a = evalParamExpr(inner.slice(0, colonIdx), params);
      const b = evalParamExpr(inner.slice(colonIdx + 1), params);
      if (a !== null && b !== null) dims.push([Math.min(a, b), Math.max(a, b)]);
    } else {
      const n = evalParamExpr(inner, params);
      if (n !== null && n >= 1) dims.push([0, n - 1]);
    }
  }
  return dims;
}

/** Expand a 1D/2D array's index tuples in ascending order (capped at `maxElems` for safety) */
function enumerateArrayIndices(
  dims: [number, number][],
  maxElems = 16,
): { indices: number[]; truncated: boolean }[] {
  const result: { indices: number[]; truncated: boolean }[] = [];
  if (dims.length === 1) {
    const [lo, hi] = dims[0];
    for (let i = lo; i <= hi; i++) {
      if (result.length >= maxElems) {
        if (result.length > 0) result[result.length - 1].truncated = true;
        break;
      }
      result.push({ indices: [i], truncated: false });
    }
  } else if (dims.length >= 2) {
    const [lo0, hi0] = dims[0];
    const [lo1, hi1] = dims[1];
    outer: for (let i = lo0; i <= hi0; i++) {
      for (let j = lo1; j <= hi1; j++) {
        if (result.length >= maxElems) {
          if (result.length > 0) result[result.length - 1].truncated = true;
          break outer;
        }
        result.push({ indices: [i, j], truncated: false });
      }
    }
  }
  return result;
}

/** Statically unroll simple compile-time `for` loops inside always_ff / always_comb / initial blocks */
function unrollForLoops(
  code: string,
  params: Map<string, number>,
  depth = 0,
  maxIters = 64,
): string {
  if (depth > 8 || !/\bfor\s*\(/.test(code)) return code;
  const re = /\bfor\s*\(/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    if (m.index < last) continue;
    const parenOpen = m.index + m[0].length - 1;
    let d = 0;
    let pClose = -1;
    for (let k = parenOpen; k < code.length; k++) {
      if (code[k] === '(') d++;
      else if (code[k] === ')') {
        d--;
        if (d === 0) {
          pClose = k;
          break;
        }
      }
    }
    if (pClose === -1) continue;
    const bodyBlk = extractProceduralBody(code, pClose + 1);
    if (!bodyBlk) continue;

    const header = code.slice(parenOpen + 1, pClose);
    const parts = header.split(';').map((s) => s.trim());
    if (parts.length !== 3) continue;

    const initM = parts[0].match(/^(?:(?:int|integer|genvar)\s+)?(\w+)\s*=\s*(.+)$/);
    if (!initM) continue;
    const varName = initM[1];
    const initVal = evalParamExpr(initM[2], params);
    if (initVal === null) continue;

    // Parse loop step: i++, ++i, i--, --i, i += k, i -= k, i = i + k, i = i - k
    const stepStr = parts[2];
    let stepDelta: number | null = null;
    if (new RegExp(`^${varName}\\s*\\+\\+$|^\\+\\+\\s*${varName}$`).test(stepStr)) {
      stepDelta = 1;
    } else if (new RegExp(`^${varName}\\s*--$|^--\\s*${varName}$`).test(stepStr)) {
      stepDelta = -1;
    } else {
      const addEq = stepStr.match(new RegExp(`^${varName}\\s*(\\+|-)=\\s*(.+)$`));
      if (addEq) {
        const delta = evalParamExpr(addEq[2], params);
        if (delta !== null) stepDelta = addEq[1] === '+' ? delta : -delta;
      } else {
        const assignStep = stepStr.match(
          new RegExp(`^${varName}\\s*=\\s*${varName}\\s*(\\+|-)\\s*(.+)$`),
        );
        if (assignStep) {
          const delta = evalParamExpr(assignStep[2], params);
          if (delta !== null) stepDelta = assignStep[1] === '+' ? delta : -delta;
        }
      }
    }
    if (stepDelta === null || stepDelta === 0) continue;

    // Parse condition: lhs (<= | >= | < | > | !=) rhs
    const condM = parts[1].match(/^(.+?)\s*(<=|>=|<|>|!=)\s*(.+)$/);
    if (!condM) continue;
    const condLhs = condM[1].trim();
    const condOp = condM[2];
    const condRhs = condM[3].trim();

    const evalCond = (curVal: number): boolean => {
      const localParams = new Map(params);
      localParams.set(varName, curVal);
      const lv = evalParamExpr(condLhs, localParams);
      const rv = evalParamExpr(condRhs, localParams);
      if (lv === null || rv === null) return false;
      if (condOp === '<') return lv < rv;
      if (condOp === '<=') return lv <= rv;
      if (condOp === '>') return lv > rv;
      if (condOp === '>=') return lv >= rv;
      if (condOp === '!=') return lv !== rv;
      return false;
    };

    out += code.slice(last, m.index);
    const varRe = new RegExp(`\\b${varName}\\b`, 'g');
    let unrolled = '';
    let cur = initVal;
    let iters = 0;
    while (evalCond(cur) && iters < maxIters) {
      const localParams = new Map(params);
      localParams.set(varName, cur);
      const substituted = bodyBlk.inner.replace(varRe, String(cur));
      unrolled += `${unrollForLoops(substituted, localParams, depth + 1, maxIters)}\n`;
      cur += stepDelta;
      iters++;
    }
    out += unrolled;
    last = bodyBlk.end;
    re.lastIndex = last;
  }

  out += code.slice(last);
  return out;
}

/**
 * Flatten constant-indexed array accesses (`a[0]`, `m[0][1]`), optional dynamic 1D reads (`a[sel]` -> MUX ternary),
 * and optional whole packed-array references (`assign flat = a;` -> `{a__3, a__2, a__1, a__0}`).
 */
function flattenArrayAccesses(
  text: string,
  arrayDecls: Map<string, ArrayDeclInfo>,
  params: Map<string, number>,
  options?: { allowDynamicMux?: boolean; allowWholePacked?: boolean },
): string {
  if (arrayDecls.size === 0) return text;
  const allowDynamicMux = options?.allowDynamicMux ?? false;
  const allowWholePacked = options?.allowWholePacked ?? false;
  let out = text;
  for (const [name, info] of arrayDecls.entries()) {
    const dimCount = info.dims.length;
    if (dimCount === 1) {
      const [lo, hi] = info.dims[0];
      const count = hi - lo + 1;
      const re1 = new RegExp(`\\b${name}\\s*\\[([^\\[\\]:]+)\\]`, 'g');
      out = out.replace(re1, (full, e0: string) => {
        const v0 = evalParamExpr(e0, params);
        if (v0 !== null) return `${name}__${v0}`;
        if (allowDynamicMux && count >= 2 && count <= 16) {
          const idxExpr = e0.trim();
          let chain = `${name}__${hi}`;
          for (let k = hi - 1; k >= lo; k--) {
            chain = `(((${idxExpr}) == ${k}) ? ${name}__${k} : ${chain})`;
          }
          return chain;
        }
        return full;
      });
      if (allowWholePacked && info.isPacked && count >= 2 && count <= 16) {
        // Standalone packed array identifier (not preceded by `.`, not followed by `[` or `(`) -> MSB-first concat
        const wholeRe = new RegExp(`(?<!\\.)\\b${name}\\b(?!\\s*[\\[(])`, 'g');
        const elems: string[] = [];
        for (let k = hi; k >= lo; k--) elems.push(`${name}__${k}`);
        out = out.replace(wholeRe, `{${elems.join(', ')}}`);
      }
    } else if (dimCount === 2) {
      const re2 = new RegExp(`\\b${name}\\s*\\[([^\\[\\]:]+)\\]\\s*\\[([^\\[\\]:]+)\\]`, 'g');
      out = out.replace(re2, (full, e0: string, e1: string) => {
        const v0 = evalParamExpr(e0, params);
        const v1 = evalParamExpr(e1, params);
        return v0 !== null && v1 !== null ? `${name}__${v0}__${v1}` : full;
      });
    }
  }
  return out;
}

/** Collect all scalar target net names assigned (`<=` or `=`) inside a procedural block */
function collectAssignedTargets(code: string): Set<string> {
  const targets = new Set<string>();
  const re = /\b([a-zA-Z_]\w*)\s*(?:<=|=(?!=))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const id = m[1];
    if (!KEYWORDS.has(id)) targets.add(id);
  }
  return targets;
}

/**
 * Extract an explicit enable condition when a register's next-state expression preserves itself on one branch:
 *   `(cond) ? (nextVal) : (target)` -> `{ enExpr: cond, dExpr: nextVal }`
 * Also collapses nested guards `(c1) ? ((c2) ? v : target) : target` -> `en = (c1) && (c2)`.
 */
function extractRegisterEnable(
  target: string,
  rawExpr: string,
): { enExpr?: string; dExpr: string } {
  const guards: string[] = [];
  let cur = stripOuterParens(rawExpr);

  for (let depth = 0; depth < 6; depth++) {
    const tern = findTopLevelTernary(cur);
    if (!tern) break;
    const cond = stripOuterParens(cur.slice(0, tern.qIdx));
    const tv = stripOuterParens(cur.slice(tern.qIdx + 1, tern.cIdx));
    const fv = stripOuterParens(cur.slice(tern.cIdx + 1));

    if (fv === target && tv !== target) {
      guards.push(cond);
      cur = tv;
    } else if (tv === target && fv !== target) {
      guards.push(`!(${cond})`);
      cur = fv;
    } else {
      break;
    }
  }

  if (guards.length === 0) return { dExpr: cur };
  const enExpr = guards.length === 1 ? guards[0] : guards.map((g) => `(${g})`).join(' && ');
  return { enExpr, dExpr: cur };
}

/**
 * Parse `typedef enum ... { ... } name;` and `typedef struct [packed] { ... } name;`
 * definitions from clean SV source (file/package/module scope) and return source with those
 * typedef blocks removed so body statement parsing never sees leftover `{ ... }` fragments.
 */
function extractSvTypeDefs(
  code: string,
  params: Map<string, number>,
  enumTypes: Map<string, SvEnumType>,
  structTypes: Map<string, SvStructType>,
): string {
  let out = '';
  let last = 0;
  const re = /\btypedef\s+(enum|struct)\b/g;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    if (m.index < last) continue;
    const kind = m[1];
    const openBrace = code.indexOf('{', m.index + m[0].length);
    if (openBrace === -1) continue;

    // Find matching closing brace
    let depth = 0;
    let closeBrace = -1;
    for (let k = openBrace; k < code.length; k++) {
      if (code[k] === '{') depth++;
      else if (code[k] === '}') {
        depth--;
        if (depth === 0) {
          closeBrace = k;
          break;
        }
      }
    }
    if (closeBrace === -1) continue;

    const semi = code.indexOf(';', closeBrace + 1);
    if (semi === -1) continue;

    const headerBetween = code.slice(m.index + m[0].length, openBrace).trim();
    const braceBody = code.slice(openBrace + 1, closeBrace).trim();
    const tail = code.slice(closeBrace + 1, semi).trim();
    const typeNameM = tail.match(/^(\w+)/);

    if (typeNameM) {
      const typeName = typeNameM[1];
      if (kind === 'enum') {
        const isSigned = /\bsigned\b/.test(headerBetween);
        const wMatch = headerBetween.match(/(\[[^\]]+\])/);
        const explicitW = wMatch ? parseWidthSpec(wMatch[1], params) : null;
        const members = new Map<string, number>();
        let nextVal = 0;
        let maxVal = 0;
        for (const rawItem of splitTopLevel(braceBody, ',')) {
          const item = rawItem.trim();
          if (!item) continue;
          const eqIdx = item.indexOf('=');
          if (eqIdx !== -1) {
            const mName = item.slice(0, eqIdx).trim();
            const vExpr = item.slice(eqIdx + 1).trim();
            const parsedVal = evalParamExpr(vExpr, params) ?? parseConstInt(vExpr);
            const val = parsedVal !== null ? parsedVal : nextVal;
            if (/^\w+$/.test(mName)) {
              members.set(mName, val);
              params.set(mName, val);
              if (val > maxVal) maxVal = val;
              nextVal = val + 1;
            }
          } else if (/^\w+$/.test(item)) {
            members.set(item, nextVal);
            params.set(item, nextVal);
            if (nextVal > maxVal) maxVal = nextVal;
            nextVal++;
          }
        }
        const autoW = Math.max(1, Math.ceil(Math.log2(Math.max(1, maxVal) + 1)));
        enumTypes.set(typeName, {
          name: typeName,
          bitWidth: explicitW ?? autoW,
          signed: isSigned,
          members,
        });
      } else {
        // struct [packed]
        const fields: SvStructField[] = [];
        for (const rawField of braceBody.split(';')) {
          const f = rawField.trim();
          if (!f) continue;
          const isSigned = /\bsigned\b/.test(f);
          // Check custom enum/struct field type first: `op_t op` or `hdr_t hdr`
          const customM = f.match(/^(\w+)\s+([\s\S]+)$/);
          if (customM && (enumTypes.has(customM[1]) || structTypes.has(customM[1]))) {
            const tName = customM[1];
            const names = customM[2]
              .split(',')
              .map((s) => s.trim())
              .filter((s) => /^\w+$/.test(s));
            if (enumTypes.has(tName)) {
              const et = enumTypes.get(tName)!;
              for (const fn of names) {
                fields.push({
                  name: fn,
                  displayName: fn,
                  bitWidth: et.bitWidth,
                  signed: et.signed,
                });
              }
            } else {
              const st = structTypes.get(tName)!;
              for (const fn of names) {
                for (const sub of st.fields) {
                  fields.push({
                    name: `${fn}__${sub.name}`,
                    displayName: `${fn}.${sub.displayName}`,
                    bitWidth: sub.bitWidth,
                    signed: sub.signed,
                  });
                }
              }
            }
            continue;
          }
          // Standard logic/bit/reg/wire field: `logic [3:0] data` or `logic valid, ready`
          const stdM = f.match(
            /^(?:logic|bit|reg|wire|int|integer|byte|shortint)?\s*(?:(?:signed|unsigned)\s+)*(\[[^\]]+\])?\s*([\s\S]+)$/,
          );
          if (stdM) {
            const w = stdM[1] ? parseWidthSpec(stdM[1], params) : 1;
            for (const n of stdM[2].split(',')) {
              const fn = n.trim();
              if (/^\w+$/.test(fn)) {
                fields.push({ name: fn, displayName: fn, bitWidth: w, signed: isSigned });
              }
            }
          }
        }
        if (fields.length > 0) {
          const totalWidth = fields.reduce((acc, fl) => acc + fl.bitWidth, 0);
          structTypes.set(typeName, { name: typeName, fields, totalWidth });
        }
      }
    }

    out += code.slice(last, m.index) + ' ';
    last = semi + 1;
    re.lastIndex = last;
  }

  out += code.slice(last);
  return out;
}

/** Rewrite struct member accesses (`pkt.data`, `pkt.hdr.id`) to flattened scalar net names (`pkt__data`, `pkt__hdr__id`) */
function flattenStructAccesses(text: string, structVars: Map<string, SvStructType>): string {
  if (structVars.size === 0) return text;
  let out = text;
  for (const [varName, st] of structVars.entries()) {
    // Longest dotted field path first so `a.hdr.id` matches before `a.hdr`
    const sortedFields = [...st.fields].sort((a, b) => b.displayName.length - a.displayName.length);
    for (const f of sortedFields) {
      const escapedPath = f.displayName.replace(/\./g, '\\s*\\.\\s*');
      const re = new RegExp(`(?<!\\.)\\b${varName}\\s*\\.\\s*${escapedPath}\\b`, 'g');
      out = out.replace(re, `${varName}__${f.name}`);
    }
  }
  return out;
}

/** Expand a SystemVerilog struct assignment literal `'{valid: 1'b1, data: x}` or `'{1'b1, x}` */
function expandStructLiteralAssign(
  lhsVar: string,
  rhsStr: string,
  st: SvStructType,
): { lhs: string; rhs: string }[] | null {
  const tr = rhsStr.trim();
  if (!tr.startsWith("'{") || !tr.endsWith('}')) return null;
  const inner = tr.slice(2, -1).trim();
  if (!inner) return null;
  const items = splitTopLevel(inner, ',');
  const results: { lhs: string; rhs: string }[] = [];
  let isNamed = false;
  for (const it of items) {
    const colon = it.indexOf(':');
    if (colon !== -1 && /^\w+(?:\.\w+)*$/.test(it.slice(0, colon).trim())) {
      isNamed = true;
      break;
    }
  }
  if (isNamed) {
    let defaultExpr: string | null = null;
    const assigned = new Set<string>();
    for (const rawIt of items) {
      const it = rawIt.trim();
      const colon = it.indexOf(':');
      if (colon === -1) continue;
      const key = it.slice(0, colon).trim();
      const val = it.slice(colon + 1).trim();
      if (key === 'default') {
        defaultExpr = val;
        continue;
      }
      const field = st.fields.find((f) => f.displayName === key || f.name === key);
      if (field) {
        results.push({ lhs: `${lhsVar}__${field.name}`, rhs: val });
        assigned.add(field.name);
      }
    }
    if (defaultExpr !== null) {
      for (const f of st.fields) {
        if (!assigned.has(f.name)) {
          results.push({ lhs: `${lhsVar}__${f.name}`, rhs: defaultExpr });
        }
      }
    }
  } else {
    items.forEach((rawIt, idx) => {
      const f = st.fields[idx];
      if (f && rawIt.trim()) {
        results.push({ lhs: `${lhsVar}__${f.name}`, rhs: rawIt.trim() });
      }
    });
  }
  return results.length > 0 ? results : null;
}

/** Strip non-synthesizable blocks (initial, final, task, function, property, sequence, assertions, system tasks) */
function stripNonSynthesizable(body: string): string {
  let out = body;

  // 1. Named end-delimited non-synthesizable constructs
  const pairBlocks = [
    ['task', 'endtask'],
    ['function', 'endfunction'],
    ['property', 'endproperty'],
    ['sequence', 'endsequence'],
    ['covergroup', 'endgroup'],
    ['clocking', 'endclocking'],
    ['class', 'endclass'],
    ['specify', 'endspecify'],
  ];
  for (const [kwStart, kwEnd] of pairBlocks) {
    out = out.replace(new RegExp(`\\b${kwStart}\\b[\\s\\S]*?\\b${kwEnd}\\b`, 'g'), ' ');
  }

  // 2. `initial` and `final` procedural blocks (begin...end or single statement)
  const stripKeywordProc = (text: string, kw: string): string => {
    const re = new RegExp(`\\b${kw}\\b`, 'g');
    let res = '';
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index < last) continue;
      res += text.slice(last, m.index);
      const blk = extractProceduralBody(text, m.index + m[0].length);
      if (blk) {
        last = blk.end;
        re.lastIndex = last;
      } else {
        last = m.index + m[0].length;
      }
    }
    res += text.slice(last);
    return res;
  };
  out = stripKeywordProc(out, 'initial');
  out = stripKeywordProc(out, 'final');

  // 3. SystemVerilog assertions / assumptions / covers / expects (optional label, optional property/final/#0, optional else action)
  out = out.replace(
    /(?:\b\w+\s*:\s*)?\b(?:assert|assume|cover|restrict|expect)\b(?:\s+(?:property|sequence|final|#0))?\s*\([^;]*?(?:\belse\b[^;]*?)?;/g,
    ' ',
  );
  // Also strip multi-line assertions with nested parens using a scanner
  {
    const re = /(?:\b\w+\s*:\s*)?\b(?:assert|assume|cover|restrict|expect)\b/g;
    let res = '';
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(out)) !== null) {
      if (m.index < last) continue;
      res += out.slice(last, m.index);
      let k = m.index + m[0].length;
      let pDepth = 0;
      while (k < out.length) {
        const ch = out[k];
        if (ch === '(') pDepth++;
        else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
        else if (ch === ';' && pDepth === 0) {
          k++;
          break;
        }
        k++;
      }
      last = k;
      re.lastIndex = last;
    }
    res += out.slice(last);
    out = res;
  }

  // 4. Standalone system task calls ($display, $finish, $monitor, $dumpvars, $error, etc.)
  // Never strip expression system functions like $clog2 / $bits / $signed / $unsigned!
  out = out.replace(
    /(^|[;\n]\s*)(?:#\s*(?:\([^)]*\)|\d+)\s*)?\$(?!clog2\b|bits\b|signed\b|unsigned\b|size\b|left\b|right\b|high\b|low\b)\w+\s*(?:\([\s\S]*?\))?\s*;/g,
    '$1 ',
  );

  // 5. Non-structural declarations: import, export, typedef, timeunit, timeprecision, genvar, real, string
  out = out.replace(
    /^\s*(?:import|export|typedef|timeunit|timeprecision|genvar|real|realtime|string|event)\b[^;]*;/gm,
    ' ',
  );

  return out;
}

/**
 * Expand whole-struct procedural assignments (`ctrl = '0;`, `ctrl <= '1;`, `ctrl = '{...};`, `dst = src;`)
 * into per-field assignments (`ctrl__f = W'b0; ...`) so `always_comb` / `always_ff` handle them natively.
 */
function expandProceduralStructAssigns(
  code: string,
  structVars?: Map<string, SvStructType>,
): string {
  if (!structVars || structVars.size === 0) return code;
  const varNames = Array.from(structVars.keys());
  const alt = varNames.join('|');
  const assignRe = new RegExp(`(?<!\\.)\\b(${alt})\\s*(<=|=(?!=))\\s*([^;]+);`, 'g');
  return code.replace(assignRe, (full, lhs: string, op: string, rhsRaw: string) => {
    const lhsSt = structVars.get(lhs);
    if (!lhsSt) return full;
    const rhs = rhsRaw.trim();

    // 1. Fill literal `'0` / `'1` / `'x` / `'z`
    const fillM = rhs.match(/^'([01xXzZ])$/);
    if (fillM) {
      const bit = fillM[1].toLowerCase();
      return lhsSt.fields
        .map((f) => `${lhs}__${f.name} ${op} ${f.bitWidth}'b${bit.repeat(f.bitWidth)};`)
        .join(' ');
    }

    // 2. Struct literal `'{...}`
    const litExp = expandStructLiteralAssign(lhs, rhs, lhsSt);
    if (litExp) {
      return litExp.map((item) => `${item.lhs} ${op} ${item.rhs};`).join(' ');
    }

    // 3. Direct struct-to-struct copy `dst = src;`
    const rhsSt = structVars.get(rhs);
    if (rhsSt && rhsSt.name === lhsSt.name) {
      return lhsSt.fields.map((f) => `${lhs}__${f.name} ${op} ${rhs}__${f.name};`).join(' ');
    }

    return full;
  });
}

/** Parse combinational statements (assigns, if/else, case) into target -> expression map */
function parseProceduralAssignments(
  blockText: string,
  prevMap: Map<string, string> = new Map(),
): Map<string, string> {
  const result = new Map(prevMap);
  let idx = 0;
  const src = blockText.trim();

  const skipWs = () => {
    while (idx < src.length && /\s/.test(src[idx])) idx++;
  };

  while (idx < src.length) {
    skipWs();
    if (idx >= src.length) break;

    // Strip any leading delay like `#5`
    const delayM = src.slice(idx).match(/^#\s*(?:\([^)]*\)|\d+)\s*/);
    if (delayM) {
      idx += delayM[0].length;
      continue;
    }

    // `if (cond) thenBlock [else elseBlock]`
    const ifM = src.slice(idx).match(/^(?:unique\s+|priority\s+)?if\s*\(/);
    if (ifM) {
      const condStart = idx + ifM[0].length;
      let d = 1;
      let k = condStart;
      while (k < src.length && d > 0) {
        if (src[k] === '(') d++;
        else if (src[k] === ')') d--;
        k++;
      }
      const condExpr = src.slice(condStart, k - 1).trim();
      const thenBlk = extractProceduralBody(src, k);
      if (!thenBlk) break;
      idx = thenBlk.end;

      const thenMap = parseProceduralAssignments(thenBlk.inner, result);
      let elseMap = new Map(result);
      const elseM = src.slice(idx).match(/^\s*else\b/);
      if (elseM) {
        const elseBlk = extractProceduralBody(src, idx + elseM[0].length);
        if (elseBlk) {
          idx = elseBlk.end;
          elseMap = parseProceduralAssignments(elseBlk.inner, result);
        }
      }

      // Merge targets via ternary MUX: (cond) ? thenVal : elseVal
      const allTargets = new Set([...thenMap.keys(), ...elseMap.keys()]);
      for (const t of allTargets) {
        const tv = thenMap.get(t);
        const ev = elseMap.get(t);
        if (tv !== undefined && ev !== undefined && tv !== ev) {
          result.set(t, `(${condExpr}) ? (${tv}) : (${ev})`);
        } else if (tv !== undefined) {
          result.set(t, tv);
        } else if (ev !== undefined) {
          result.set(t, ev);
        }
      }
      continue;
    }

    // `case (sel) ... endcase` / `casez` / `casex`
    const caseM = src.slice(idx).match(/^(?:unique\s+|priority\s+)?(case[xz]?)\s*\(([^)]+)\)/);
    if (caseM) {
      const caseKind = caseM[1];
      const selExpr = caseM[2].trim();
      const endCaseIdx = findMatchingEndcase(src, idx);
      if (endCaseIdx === -1) break;
      const caseInner = src.slice(idx + caseM[0].length, endCaseIdx).trim();
      idx = endCaseIdx + 7;

      const buildCaseItemCond = (itemRaw: string): string => {
        const v = itemRaw.trim();
        if (caseKind === 'casez' || caseKind === 'casex') {
          const binM = v.match(/^(\d+)'s?b([01xXzZ?_]+)$/i);
          if (binM) {
            const w = Number(binM[1]);
            const rawBits = binM[2].replace(/_/g, '');
            const wcRe = caseKind === 'casex' ? /[?zZxX]/ : /[?zZ]/;
            if (wcRe.test(rawBits)) {
              const padded = rawBits.padStart(w, '0').slice(-w);
              let maskBits = '';
              let valBits = '';
              let hasCareBit = false;
              for (const ch of padded) {
                if (wcRe.test(ch)) {
                  maskBits += '0';
                  valBits += '0';
                } else {
                  hasCareBit = true;
                  maskBits += '1';
                  valBits += ch === '1' ? '1' : '0';
                }
              }
              if (!hasCareBit) return "1'b1";
              return `(((${selExpr}) & ${w}'b${maskBits}) == ${w}'b${valBits})`;
            }
          }
        }
        return `(${selExpr} == ${v})`;
      };

      // Parse case items: `val: stmt;` or `default: stmt;`
      const branches: { cond: string | null; map: Map<string, string> }[] = [];
      let ci = 0;
      while (ci < caseInner.length) {
        while (ci < caseInner.length && /\s/.test(caseInner[ci])) ci++;
        if (ci >= caseInner.length) break;
        const colon = caseInner.indexOf(':', ci);
        if (colon === -1) break;
        const labelRaw = caseInner.slice(ci, colon).trim();
        const itemBlk = extractProceduralBody(caseInner, colon + 1);
        if (!itemBlk) break;
        ci = itemBlk.end;
        // Pass current `result` so guarded assignments inside a case item (e.g. `2'b01: if (carry_f) PC_we = 1'b1;`)
        // preserve the outer default instead of dropping the `if` condition!
        const itemMap = parseProceduralAssignments(itemBlk.inner, result);
        const isDefault = labelRaw === 'default';
        const cond = isDefault
          ? null
          : splitTopLevel(labelRaw, ',').map(buildCaseItemCond).join(' || ');
        branches.push({ cond, map: itemMap });
      }

      const targets = new Set<string>();
      for (const b of branches) {
        for (const [k, v] of b.map.entries()) {
          if (v !== result.get(k)) targets.add(k);
        }
      }
      const defaultBranch = branches.find((b) => b.cond === null);

      for (const t of targets) {
        const baseFallback = result.get(t);
        let expr = defaultBranch?.map.get(t) ?? baseFallback ?? '__case_undef__';
        for (let bi = branches.length - 1; bi >= 0; bi--) {
          const br = branches[bi];
          if (br.cond === null) continue;
          const val = br.map.get(t);
          if (val !== undefined && val !== expr) {
            expr = `(${br.cond}) ? (${val}) : (${expr})`;
          }
        }
        result.set(t, expr);
      }
      continue;
    }

    // Regular assignment statement: `lhs <= rhs;` or `lhs = rhs;`
    const semi = src.indexOf(';', idx);
    if (semi === -1) break;
    const stmt = src.slice(idx, semi).trim();
    idx = semi + 1;
    if (!stmt) continue;

    // Ignore non-synthesizable statements inside always blocks (like $display or assert)
    if (stmt.startsWith('$') || /^(?:assert|assume|cover)\b/.test(stmt)) continue;

    const assignM = stmt.match(/^([\w[\]:{}, \t]+?)\s*(?:<=|=)\s*([\s\S]+)$/);
    if (assignM) {
      result.set(assignM[1].trim(), assignM[2].trim());
    }
  }

  return result;
}

/**
 * Extract & synthesize `always_comb`, `always @(*)`, `always_ff @(posedge ...)`, and `always @(posedge ...)` blocks!
 */
function extractAndSynthesizeAlwaysBlocks(
  body: string,
  modName: string,
  params: Map<string, number>,
  arrayDecls: Map<string, ArrayDeclInfo>,
  assigns: ParsedAssign[],
  ffs: ParsedFF[],
  latches: ParsedLatch[],
  warnings: string[],
  structVars?: Map<string, SvStructType>,
  modFunctions?: Map<string, PureSvFunction>,
  evalConstFn?: (expr: string, p: Map<string, number>) => number | null,
): string {
  const re = /\b(always_comb|always_ff|always_latch|always)\b/g;
  let rest = '';
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(body)) !== null) {
    if (m.index < last) continue;
    rest += body.slice(last, m.index);
    const kind = m[1];
    let cursor = m.index + m[0].length;
    while (cursor < body.length && /\s/.test(body[cursor])) cursor++;

    // Parse optional sensitivity list `@(...)` or `@*`
    let sens = '';
    if (body[cursor] === '@') {
      cursor++;
      while (cursor < body.length && /\s/.test(body[cursor])) cursor++;
      if (body[cursor] === '*') {
        sens = '*';
        cursor++;
      } else if (body[cursor] === '(') {
        let d = 1;
        const sStart = cursor + 1;
        cursor++;
        while (cursor < body.length && d > 0) {
          if (body[cursor] === '(') d++;
          else if (body[cursor] === ')') d--;
          cursor++;
        }
        sens = body.slice(sStart, cursor - 1).trim();
      }
    }

    const blk = extractProceduralBody(body, cursor);
    if (!blk) {
      last = cursor;
      continue;
    }
    last = blk.end;
    re.lastIndex = last;

    // Statically unroll compile-time `for` loops, inline pure combinational functions (so `atan_lut(k)` folds to constants!),
    // expand whole-struct procedural assignments, & flatten unpacked array accesses!
    let unrolledInner = unrollForLoops(blk.inner, params);
    if (modFunctions && modFunctions.size > 0) {
      unrolledInner = inlinePureFunctionCalls(
        unrolledInner,
        modFunctions,
        params,
        evalConstFn ?? evalParamExpr,
      );
    }
    const expandedInner = flattenArrayAccesses(
      expandProceduralStructAssigns(unrolledInner, structVars),
      arrayDecls,
      params,
    );

    const isClocked = kind === 'always_ff' || /\b(?:posedge|negedge)\b/.test(sens);

    if (kind === 'always_latch') {
      // Transparent level-sensitive latch: seed self-hold so `if (en) q = d;` synthesizes into D_LATCH!
      const allTargets = collectAssignedTargets(expandedInner);
      const initHoldMap = new Map<string, string>();
      for (const t of allTargets) {
        initHoldMap.set(t, t);
      }
      const latchAssigns = parseProceduralAssignments(expandedInner, initHoldMap);
      for (const [target, rawExpr] of latchAssigns.entries()) {
        if (stripOuterParens(rawExpr) === target) continue;
        const { enExpr, dExpr } = extractRegisterEnable(target, rawExpr);
        if (enExpr) {
          latches.push({ target, enExpr, dExpr });
        } else {
          assigns.push({ lhs: target, rhs: dExpr });
        }
      }
      continue;
    }

    if (!isClocked) {
      // Combinational always_comb / always @(*) -> synthesize assigns, if/else, case!
      const map = parseProceduralAssignments(expandedInner);
      for (const [lhs, rawRhs] of map.entries()) {
        const rhs = flattenArrayAccesses(rawRhs, arrayDecls, params, {
          allowDynamicMux: true,
          allowWholePacked: true,
        });
        assigns.push({ lhs, rhs });
      }
      continue;
    }

    // Sequential always_ff / always @(posedge clk [or posedge/negedge rst])
    const edgeMatches = [...sens.matchAll(/\b(posedge|negedge)\s+(\w+)/g)];
    if (edgeMatches.length === 0) {
      warnings.push(`[${modName}] ${kind} のクロック信号を特定できなかったためスキップしました。`);
      continue;
    }

    const clkNet = edgeMatches[0][2];
    let asyncRstNet: string | undefined;
    let asyncRstLow = false;
    if (edgeMatches.length >= 2) {
      asyncRstNet = edgeMatches[1][2];
      asyncRstLow = edgeMatches[1][1] === 'negedge';
    }

    // Check top-level reset `if (rst) ... else ...` pattern inside clocked block
    const innerTrim = expandedInner.trim();
    const topIfM = innerTrim.match(/^(?:unique\s+|priority\s+)?if\s*\(/);
    let bodyToSynth = innerTrim;
    let resetInner = '';
    let detectedRstNet = asyncRstNet;
    let detectedRstLow = asyncRstLow;

    if (topIfM) {
      const cStart = topIfM[0].length;
      let d = 1;
      let k = cStart;
      while (k < innerTrim.length && d > 0) {
        if (innerTrim[k] === '(') d++;
        else if (innerTrim[k] === ')') d--;
        k++;
      }
      const cond = innerTrim.slice(cStart, k - 1).trim();
      const thenBlk = extractProceduralBody(innerTrim, k);
      const elseM = thenBlk ? innerTrim.slice(thenBlk.end).match(/^\s*else\b/) : null;
      const elseBlk =
        thenBlk && elseM ? extractProceduralBody(innerTrim, thenBlk.end + elseM[0].length) : null;

      // Recognize async or sync reset condition: `rst`, `!rst_n`, `~rst_n`, `rst == 1`, `rst_n == 0`
      const negRstM = cond.match(/^[!~]\s*(\w+)$/) ?? cond.match(/^(\w+)\s*==\s*(?:\d+'[bdh])?0$/);
      const posRstM = cond.match(/^(\w+)$/) ?? cond.match(/^(\w+)\s*==\s*(?:\d+'[bdh])?1$/);

      const isResetCond =
        (negRstM && (negRstM[1] === asyncRstNet || /rst|reset|clr/i.test(negRstM[1]))) ||
        (posRstM && (posRstM[1] === asyncRstNet || /rst|reset|clr/i.test(posRstM[1])));

      if (isResetCond && elseBlk) {
        if (negRstM) {
          detectedRstNet = negRstM[1];
          detectedRstLow = true;
        } else if (posRstM) {
          detectedRstNet = posRstM[1];
          detectedRstLow = false;
        }
        resetInner = thenBlk!.inner;
        bodyToSynth = elseBlk.inner.trim();
      }
    }

    // Seed every register assigned in this always_ff with self-hold (`target -> target`) so
    // partial conditional assignments (`if (en) reg <= next;`) preserve state on unmet branches!
    const allTargets = new Set<string>([
      ...collectAssignedTargets(resetInner),
      ...collectAssignedTargets(bodyToSynth),
    ]);
    const initHoldMap = new Map<string, string>();
    for (const t of allTargets) {
      initHoldMap.set(t, t);
    }

    const isSyncReset = Boolean(detectedRstNet && detectedRstNet !== asyncRstNet);
    const resetAssigns = resetInner
      ? parseProceduralAssignments(resetInner)
      : new Map<string, string>();

    const regAssigns = parseProceduralAssignments(bodyToSynth, initHoldMap);
    for (const [target, rawExpr] of regAssigns.entries()) {
      if (stripOuterParens(rawExpr) === target) continue;
      const { enExpr, dExpr } = extractRegisterEnable(target, rawExpr);
      let resetVal: string | undefined;
      const rawRstExpr = resetAssigns.get(target);
      if (rawRstExpr) {
        const lit = parseVerilogLiteral(stripOuterParens(rawRstExpr));
        if (lit) {
          if (lit.fillChar === '1') {
            resetVal = '0b' + '1'.repeat(lit.width ?? 32);
          } else if (
            !lit.fillChar &&
            lit.value !== '0' &&
            lit.value !== '0b0' &&
            lit.value !== '0x0'
          ) {
            resetVal = lit.value;
          }
        } else {
          const ev = evalParamExpr(rawRstExpr, params);
          if (ev !== null && ev !== 0) {
            resetVal = ev > 0 ? `0x${ev.toString(16).toUpperCase()}` : String(ev);
          }
        }
      }
      ffs.push({
        target,
        clkNet,
        dExpr,
        enExpr,
        rstNet: detectedRstNet,
        rstActiveLow: detectedRstLow,
        syncReset: isSyncReset || undefined,
        resetVal,
      });
    }
  }

  rest += body.slice(last);
  return rest;
}

interface ConstMemArray {
  name: string;
  elemWidth: number;
  size: number;
  addrBits: number;
  signed: boolean;
  memoryData: number[];
}

/** Parse a SystemVerilog array literal `'{ v0, v1, ... }`, `'{default: '0}`, or `'{idx: val, default: '1}` into `dataArr` */
function fillArrayInitLiteral(
  litInner: string,
  dataArr: number[],
  size: number,
  elemWidth: number,
  params: Map<string, number>,
): void {
  const elems = splitTopLevel(litInner, ',');
  const keyedEntries: { idx: number; val: number }[] = [];
  let hasKeyed = false;
  for (const rawEl of elems) {
    const el = rawEl.trim();
    if (!el) continue;
    const colonIdx = el.indexOf(':');
    if (colonIdx !== -1) {
      const key = el.slice(0, colonIdx).trim();
      const valExpr = el.slice(colonIdx + 1).trim();
      const parsedVal = parseConstMemValue(valExpr, elemWidth, params);
      if (key === 'default') {
        hasKeyed = true;
        if (parsedVal !== null) {
          for (let k = 0; k < size; k++) dataArr[k] = parsedVal;
        }
        continue;
      }
      const keyIdx = evalParamExpr(key, params);
      if (keyIdx !== null && parsedVal !== null) {
        hasKeyed = true;
        keyedEntries.push({ idx: keyIdx, val: parsedVal });
        continue;
      }
    }
  }
  if (hasKeyed) {
    for (const ke of keyedEntries) {
      if (ke.idx >= 0 && ke.idx < size) dataArr[ke.idx] = ke.val;
    }
  } else {
    elems.forEach((el, idx) => {
      if (idx >= size) return;
      const val = parseConstMemValue(el.trim(), elemWidth, params);
      if (val !== null) dataArr[idx] = val;
    });
  }
}

/** Extract `localparam / parameter` constant ROM arrays (e.g. `localparam logic signed [COEFF_W-1:0] COEFF [0:NUM_TAPS-1] = '{ ... };`) */
function extractConstMemArrays(
  code: string,
  params: Map<string, number>,
  outMap: Map<string, ConstMemArray>,
  warnings?: string[],
): void {
  const re =
    /\b(?:localparam|parameter)\s+(?:(?:logic|bit|reg|wire|int|integer)\s+)?(?:(signed|unsigned)\s+)?(\[[^\]]+\]\s*)?(\w+)\s*\[([^\]]+)\]\s*=\s*'\{([\s\S]*?)\}\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const isSigned = m[1] === 'signed';
    const elemWidth = m[2] ? parseWidthSpec(m[2].trim(), params) : 32;
    const name = m[3];
    const dims = parseDimBrackets(`[${m[4]}]`, params);
    if (dims.length !== 1 || dims[0][0] !== 0) continue;
    const size = dims[0][1] + 1;
    if (size < 2 || elemWidth < 1) continue;
    if (size > MAX_MEM_DEPTH || elemWidth > 32) {
      warnings?.push(
        `定数配列 "${name}" (深さ ${size}, ${elemWidth}bit) は現在の上限 (${MAX_MEM_DEPTH}ワード / 32bit) を超えているため ROM 推論をスキップしました。`,
      );
      continue;
    }
    const addrBits = Math.max(1, Math.ceil(Math.log2(size)));
    const dataArr = Array.from({ length: 1 << addrBits }, () => 0);
    fillArrayInitLiteral(m[5], dataArr, size, elemWidth, params);
    outMap.set(name, {
      name,
      elemWidth,
      size,
      addrBits,
      signed: isSigned,
      memoryData: dataArr,
    });
  }
}

/** Parse a compile-time constant integer for ROM/RAM memory initialization (also handles '0 and '1) */
function parseConstMemValue(
  exprRaw: string,
  bitWidth: number,
  params: Map<string, number>,
): number | null {
  const expr = stripOuterParens(exprRaw);
  const mask = bitWidth >= 32 ? 0xffffffff : ((1 << bitWidth) - 1) >>> 0;
  const lit = parseVerilogLiteral(expr);
  if (lit?.fillChar === '0') return 0;
  if (lit?.fillChar === '1') return mask;
  const v = parseConstInt(expr, params);
  if (v === null) return null;
  return (v & mask) >>> 0;
}

interface ExtractedMemWrite {
  memName: string;
  waddrExpr: string;
  dinExpr: string;
  weExpr: string;
}

/**
 * Recursively scan a clocked procedural block for variable-indexed writes to inferred
 * memory arrays (e.g. `if (we) mem[addr] <= din;`), extracting them into RAM write descriptors
 * while leaving all non-memory statements (such as synchronous reads `dout <= mem[addr];`) intact.
 */
function extractMemWritesFromCode(
  src: string,
  memNames: Set<string>,
  params: Map<string, number>,
  guards: string[],
  outWrites: ExtractedMemWrite[],
): string {
  let idx = 0;
  const len = src.length;
  let kept = '';

  const skipWs = () => {
    while (idx < len && /\s/.test(src[idx])) idx++;
  };

  while (idx < len) {
    skipWs();
    if (idx >= len) break;

    // Nested `begin ... end`
    if (/^begin\b/.test(src.slice(idx))) {
      const blk = extractProceduralBody(src, idx);
      if (!blk) break;
      const innerKept = extractMemWritesFromCode(blk.inner, memNames, params, guards, outWrites);
      if (innerKept.trim()) kept += `begin\n${innerKept}\nend\n`;
      idx = blk.end;
      continue;
    }

    // `if (cond) thenStmt [else elseStmt]`
    const ifM = src.slice(idx).match(/^(?:unique\s+|priority\s+)?if\s*\(/);
    if (ifM) {
      const condStart = idx + ifM[0].length;
      let d = 1;
      let k = condStart;
      while (k < len && d > 0) {
        if (src[k] === '(') d++;
        else if (src[k] === ')') d--;
        k++;
      }
      const condExpr = src.slice(condStart, k - 1).trim();
      const thenBlk = extractProceduralBody(src, k);
      if (!thenBlk) {
        kept += src.slice(idx);
        break;
      }
      let nextIdx = thenBlk.end;
      const thenKept = extractMemWritesFromCode(
        thenBlk.inner,
        memNames,
        params,
        [...guards, condExpr],
        outWrites,
      );

      let elseKept = '';
      const elseM = src.slice(nextIdx).match(/^\s*else\b/);
      if (elseM) {
        const elseBlk = extractProceduralBody(src, nextIdx + elseM[0].length);
        if (elseBlk) {
          elseKept = extractMemWritesFromCode(
            elseBlk.inner,
            memNames,
            params,
            [...guards, `!(${condExpr})`],
            outWrites,
          );
          nextIdx = elseBlk.end;
        }
      }

      if (thenKept.trim() && elseKept.trim()) {
        kept += `if (${condExpr}) begin\n${thenKept}\nend else begin\n${elseKept}\nend\n`;
      } else if (thenKept.trim()) {
        kept += `if (${condExpr}) begin\n${thenKept}\nend\n`;
      } else if (elseKept.trim()) {
        kept += `if (!(${condExpr})) begin\n${elseKept}\nend\n`;
      }
      idx = nextIdx;
      continue;
    }

    // `for (...)` reset-clear loop writing constant indices to an inferred RAM: safely skip so RAM inference stays intact
    if (/^for\s*\(/.test(src.slice(idx))) {
      const openP = src.indexOf('(', idx);
      let d = 1;
      let k = openP + 1;
      while (k < len && d > 0) {
        if (src[k] === '(') d++;
        else if (src[k] === ')') d--;
        k++;
      }
      const forBlk = extractProceduralBody(src, k);
      if (forBlk) {
        const unrolledFor = unrollForLoops(src.slice(idx, forBlk.end), params, 0, 256);
        const onlyMemConstWrites = unrolledFor
          .split(';')
          .map((s) => s.trim())
          .filter(Boolean)
          .every((s) => {
            const m = s.match(/^(\w+)\s*\[([^\]]+)\]\s*(?:<=|=(?!=))/);
            return Boolean(m && memNames.has(m[1]));
          });
        if (onlyMemConstWrites) {
          idx = forBlk.end;
          continue;
        }
        kept += `${src.slice(idx, forBlk.end)}\n`;
        idx = forBlk.end;
        continue;
      }
    }

    // `case ... endcase` — preserve verbatim
    if (/^(?:unique\s+|priority\s+)?case[xz]?\b/.test(src.slice(idx))) {
      const endCaseIdx = src.indexOf('endcase', idx);
      if (endCaseIdx === -1) {
        kept += src.slice(idx);
        break;
      }
      kept += `${src.slice(idx, endCaseIdx + 7)}\n`;
      idx = endCaseIdx + 7;
      continue;
    }

    // Single statement ending at `;`
    const semi = src.indexOf(';', idx);
    if (semi === -1) {
      kept += src.slice(idx);
      break;
    }
    const stmt = src.slice(idx, semi).trim();
    idx = semi + 1;
    if (!stmt) continue;

    const assignM = stmt.match(/^(\w+)\s*\[([^\]]+)\]\s*(?:<=|=(?!=))\s*([\s\S]+)$/);
    if (assignM && memNames.has(assignM[1])) {
      const memName = assignM[1];
      const waddrExpr = assignM[2].trim();
      const dinExpr = assignM[3].trim();
      if (evalParamExpr(waddrExpr, params) === null) {
        outWrites.push({
          memName,
          waddrExpr,
          dinExpr,
          weExpr: guards.length > 0 ? guards.map((g) => `(${g})`).join(' && ') : "1'b1",
        });
        continue;
      }
    }
    kept += `${stmt};\n`;
  }

  return kept;
}

/**
 * Extract initial memory array contents from `initial` blocks before `stripNonSynthesizable` removes them.
 */
function extractInitialMemoryContents(
  rawBody: string,
  candidates: Map<string, { elemWidth: number; size: number }>,
  params: Map<string, number>,
  memInitMap: Map<string, number[]>,
  rawFileByName?: Map<string, string>,
): void {
  if (candidates.size === 0) return;
  const re = /\binitial\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawBody)) !== null) {
    const blk = extractProceduralBody(rawBody, m.index + m[0].length);
    if (!blk) continue;
    re.lastIndex = blk.end;
    const expanded = unrollForLoops(blk.inner, params, 0, 256);

    // Support `$readmemh("file.hex", mem [, start [, end]]);` and `$readmemb(...)`
    if (rawFileByName && rawFileByName.size > 0) {
      const rmemRe =
        /\$(readmemh|readmemb)\s*\(\s*"([^"]+)"\s*,\s*(\w+)(?:\s*,\s*([^,)]+))?(?:\s*,\s*([^)]+))?\s*\)\s*;/g;
      let rm: RegExpExecArray | null;
      while ((rm = rmemRe.exec(expanded)) !== null) {
        const radix: 2 | 16 = rm[1] === 'readmemb' ? 2 : 16;
        const filePath = rm[2].trim().replace(/\\/g, '/');
        const baseName = filePath.split('/').pop() ?? filePath;
        const memName = rm[3];
        const info = candidates.get(memName);
        const fileContent = rawFileByName.get(filePath) ?? rawFileByName.get(baseName);
        if (!info || !fileContent) continue;
        const startAddr = rm[4] ? (evalParamExpr(rm[4].trim(), params) ?? undefined) : undefined;
        const endAddr = rm[5] ? (evalParamExpr(rm[5].trim(), params) ?? undefined) : undefined;
        const entries = parseReadmemData(
          fileContent,
          radix,
          info.size,
          info.elemWidth,
          startAddr,
          endAddr,
        );
        const arr = memInitMap.get(memName);
        if (arr) {
          for (const e of entries) {
            if (e.addr >= 0 && e.addr < arr.length) arr[e.addr] = e.value;
          }
        }
      }
    }

    const assignRe = /\b(\w+)\s*\[([^\]]+)\]\s*(?:<=|=(?!=))\s*([^;]+);/g;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(expanded)) !== null) {
      const memName = am[1];
      const info = candidates.get(memName);
      if (!info) continue;
      const addr = evalParamExpr(am[2], params);
      const val = parseConstMemValue(am[3], info.elemWidth, params);
      if (addr !== null && addr >= 0 && addr < info.size && val !== null) {
        const arr = memInitMap.get(memName);
        if (arr) arr[addr] = val;
      }
    }
  }
}

function parseModules(
  source: string,
  warnings: string[],
  sharedEnums?: Map<string, SvEnumType>,
  sharedStructs?: Map<string, SvStructType>,
  sharedParams?: Map<string, number>,
  knownPackages?: Set<string>,
  sharedConstArrays?: Map<string, ConstMemArray>,
  sharedFunctions?: Map<string, PureSvFunction>,
  sharedInterfaces?: Map<string, SvInterfaceDef>,
  rawFileByName?: Map<string, string>,
): ParsedModule[] {
  let cleanRaw = stripCommentsAndDirectives(source);
  const pkgSet = new Set<string>(knownPackages);
  for (const pm of cleanRaw.matchAll(/\bpackage\s+(\w+)\b/g)) pkgSet.add(pm[1]);
  for (const im of cleanRaw.matchAll(/\bimport\s+(\w+)\s*::/g)) pkgSet.add(im[1]);
  for (const pkg of pkgSet) {
    cleanRaw = cleanRaw.replace(new RegExp(`(?<!\\bimport\\s+)\\b${pkg}\\s*::\\s*`, 'g'), '');
  }
  const fileParams = new Map<string, number>(sharedParams);
  const fileEnums = new Map<string, SvEnumType>(sharedEnums);
  const fileStructs = new Map<string, SvStructType>(sharedStructs);
  const fileConstArrays = new Map<string, ConstMemArray>(sharedConstArrays);
  const fileFunctions = new Map<string, PureSvFunction>(sharedFunctions);
  const fileInterfaces = new Map<string, SvInterfaceDef>(sharedInterfaces);
  // Pre-scan top-level / package-level parameter/localparam definitions, functions, interfaces, & constant ROM arrays in this file
  {
    const topParamRe =
      /\b(?:parameter|localparam)\s+(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?([^;]+);/g;
    const withoutModules = cleanRaw.replace(/\bmodule\b[\s\S]*?\bendmodule\b/g, ' ');
    for (const [fnName, fnDef] of extractPureFunctions(withoutModules).entries()) {
      fileFunctions.set(fnName, fnDef);
    }
    for (const [ifName, ifDef] of extractSvInterfaces(withoutModules).entries()) {
      fileInterfaces.set(ifName, ifDef);
    }
    let tpm: RegExpExecArray | null;
    while ((tpm = topParamRe.exec(withoutModules)) !== null) {
      for (const entry of splitTopLevel(tpm[1], ',')) {
        const eqIdx = findTopLevelAssignEq(entry);
        if (eqIdx === -1) continue;
        const pName = entry.slice(0, eqIdx).trim();
        const pExprRaw = entry.slice(eqIdx + 1).trim();
        if (!/^\w+$/.test(pName)) continue;
        const pExpr = inlinePureFunctionCalls(pExprRaw, fileFunctions, fileParams, evalParamExpr);
        const val = evalParamExpr(pExpr, fileParams);
        if (val !== null) fileParams.set(pName, val);
      }
    }
    extractConstMemArrays(withoutModules, fileParams, fileConstArrays, warnings);
  }
  const clean = extractSvTypeDefs(cleanRaw, fileParams, fileEnums, fileStructs);
  const modules: ParsedModule[] = [];
  // Port list `(...)` and header `import pkg::*;` are OPTIONAL so both SV package-importing modules and portless TBs work!
  const modRegex =
    /\bmodule\s+(\w+)\s*(?:import\s+[\s\S]*?;\s*)*(?:#\s*\(([\s\S]*?)\)\s*)?(?:\(([\s\S]*?)\)\s*)?;([\s\S]*?)\bendmodule\b/g;

  let m: RegExpExecArray | null;
  while ((m = modRegex.exec(clean)) !== null) {
    const modName = m[1];
    const paramHeaderRaw = m[2];
    const headerPortsRaw = (m[3] ?? '').trim();
    const rawBodyOriginal = m[4];

    const params = new Map<string, number>(fileParams);
    for (const et of fileEnums.values()) {
      for (const [k, v] of et.members.entries()) params.set(k, v);
    }
    parseParamBlock(paramHeaderRaw, params);

    const enumTypes = new Map<string, SvEnumType>(fileEnums);
    const structTypes = new Map<string, SvStructType>(fileStructs);
    let rawBody = extractSvTypeDefs(rawBodyOriginal, params, enumTypes, structTypes);

    // Collect pure combinational functions (package/file + module-local) BEFORE stripping non-synth blocks
    const modFunctions = new Map<string, PureSvFunction>(fileFunctions);
    for (const [fnName, fnDef] of extractPureFunctions(rawBody).entries()) {
      modFunctions.set(fnName, fnDef);
    }

    const portMap = new Map<string, ParsedPort>();
    const portGroups = new Map<string, ParsedPortGroup>();
    const wires = new Map<string, number>();
    const signedNets = new Set<string>();
    const arrayDecls = new Map<string, ArrayDeclInfo>();
    const structVars = new Map<string, SvStructType>();
    const structBundles: ParsedStructBundle[] = [];
    const interfaceVars = new Map<string, { def: SvInterfaceDef; signalNames: string[] }>();
    const interfaceInsts = new Set<string>();
    const packedBundleByVar = new Map<string, string>();
    const unpackedBundleByVar = new Map<string, string>();
    const assigns: ParsedAssign[] = [];
    const ffs: ParsedFF[] = [];
    const latches: ParsedLatch[] = [];

    const buildBitWidthLookup = (): Map<string, number> => {
      const bw = new Map<string, number>();
      for (const [k, et] of enumTypes.entries()) bw.set(k, et.bitWidth);
      for (const [k, st] of structTypes.entries()) bw.set(k, st.totalWidth);
      for (const [k, p] of portMap.entries()) bw.set(k, p.bitWidth);
      for (const [k, w] of wires.entries()) bw.set(k, w);
      for (const [k, st] of structVars.entries()) bw.set(k, st.totalWidth);
      for (const [k, g] of portGroups.entries()) {
        bw.set(
          k,
          g.members.reduce((acc, mem) => acc + mem.bitWidth, 0),
        );
      }
      return bw;
    };

    const evalWithBits = (expr: string, p: Map<string, number>): number | null => {
      const withFn = inlinePureFunctionCalls(expr, modFunctions, p, evalParamExpr);
      const withBits = resolveBitsCalls(withFn, buildBitWidthLookup());
      return evalParamExpr(withBits, p);
    };

    const resolveInterfaceParams = (
      ifaceDef: SvInterfaceDef,
      overrideRaw?: string,
    ): Map<string, number> => {
      const iParams = new Map<string, number>(params);
      for (const p of ifaceDef.params) {
        const v = evalWithBits(p.defaultExpr, iParams);
        if (v !== null) iParams.set(p.name, v);
      }
      if (overrideRaw && overrideRaw.trim()) {
        const entries = splitTopLevel(overrideRaw, ',');
        entries.forEach((entry, idx) => {
          const named = entry.trim().match(/^\.(\w+)\s*\(([\s\S]*)\)$/);
          if (named) {
            const v = evalWithBits(named[2].trim(), params);
            if (v !== null) iParams.set(named[1], v);
          } else if (ifaceDef.params[idx]) {
            const v = evalWithBits(entry.trim(), params);
            if (v !== null) iParams.set(ifaceDef.params[idx].name, v);
          }
        });
      }
      return iParams;
    };

    const registerInterfacePort = (
      ifaceDef: SvInterfaceDef,
      modportName: string | undefined,
      portName: string,
    ) => {
      const iParams = resolveInterfaceParams(ifaceDef);
      const mp = modportName ? ifaceDef.modports.get(modportName) : undefined;
      const members: ParsedPortGroup['members'] = [];
      const sigNames: string[] = [];
      const sigsToExport = mp
        ? ifaceDef.signals.filter((s) => mp.dirs.has(s.name))
        : ifaceDef.signals;
      for (const sig of sigsToExport) {
        const dir: 'in' | 'out' | 'inout' = mp?.dirs.get(sig.name) ?? 'inout';
        const bw = parseWidthSpec(sig.widthExpr, iParams);
        const elemNet = `${portName}__${sig.name}`;
        const displayLabel = `${portName}.${sig.name}`;
        portMap.set(elemNet, {
          name: elemNet,
          displayLabel,
          dir,
          bitWidth: bw,
        });
        if (sig.signed) signedNets.add(elemNet);
        members.push({
          portName: elemNet,
          displayLabel,
          dir,
          bitWidth: bw,
          fieldName: sig.name,
        });
        sigNames.push(sig.name);
      }
      portGroups.set(portName, {
        groupName: portName,
        kind: 'interface',
        members,
      });
      interfaceVars.set(portName, { def: ifaceDef, signalNames: sigNames });
    };

    // Pre-scan body parameter / localparam declarations (including comma-separated lists, pure functions, & $bits)
    const scanBodyParams = (text: string) => {
      const paramBodyRegex =
        /\b(?:parameter|localparam)\s+(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?([^;]+);/g;
      let pm: RegExpExecArray | null;
      while ((pm = paramBodyRegex.exec(text)) !== null) {
        for (const entry of splitTopLevel(pm[1], ',')) {
          const eqIdx = findTopLevelAssignEq(entry);
          if (eqIdx === -1) continue;
          const pName = entry.slice(0, eqIdx).trim();
          const pExpr = entry.slice(eqIdx + 1).trim();
          if (!/^\w+$/.test(pName)) continue;
          const val = evalWithBits(pExpr, params);
          if (val !== null) params.set(pName, val);
        }
      }
    };
    scanBodyParams(rawBody);

    // Structural `generate ... endgenerate` / `genvar` elaboration (before stripping & statement extraction!)
    rawBody = expandGenerateBlocks(rawBody, params, evalWithBits);
    scanBodyParams(rawBody);

    const ensureStructPackNet = (varName: string): string => {
      // If `varName` was itself driven by an unpack bundle, reuse its bundled bus net directly!
      const unpackedBus = unpackedBundleByVar.get(varName);
      if (unpackedBus) return unpackedBus;
      const existing = packedBundleByVar.get(varName);
      if (existing) return existing;
      const st = structVars.get(varName)!;
      const busNet = `__bundle_${varName}`;
      packedBundleByVar.set(varName, busNet);
      wires.set(busNet, st.totalWidth);
      structBundles.push({ mode: 'pack', varName, busNet, structType: st });
      return busNet;
    };

    const rewriteWholeStructRefs = (expr: string): string => {
      if (structVars.size === 0) return expr;
      let res = flattenStructAccesses(expr, structVars);
      for (const varName of structVars.keys()) {
        const wholeRe = new RegExp(`(?<!\\.)\\b${varName}\\b(?!\\s*[.\\[(])`, 'g');
        if (wholeRe.test(res)) {
          const busNet = ensureStructPackNet(varName);
          res = res.replace(new RegExp(`(?<!\\.)\\b${varName}\\b(?!\\s*[.\\[(])`, 'g'), busNet);
        }
      }
      return res;
    };

    const emitStructAssign = (rawLhs: string, rawRhs: string): boolean => {
      const lhsSt = structVars.get(rawLhs);
      if (!lhsSt) return false;

      // 1. Struct literal `'{...}` -> direct per-field assignments
      const litExp = expandStructLiteralAssign(rawLhs, rawRhs, lhsSt);
      if (litExp) {
        for (const item of litExp) {
          const rhsFlat = flattenArrayAccesses(
            rewriteWholeStructRefs(item.rhs),
            arrayDecls,
            params,
            { allowDynamicMux: true, allowWholePacked: true },
          );
          assigns.push({ lhs: item.lhs, rhs: rhsFlat });
        }
        return true;
      }

      // 2. Direct struct-to-struct copy `assign dst = src;` -> clean per-field copy
      const rhsSt = structVars.get(rawRhs);
      if (rhsSt && rhsSt.name === lhsSt.name) {
        for (const f of lhsSt.fields) {
          assigns.push({ lhs: `${rawLhs}__${f.name}`, rhs: `${rawRhs}__${f.name}` });
        }
        return true;
      }

      // 3. Bundled struct expression (e.g. `sel ? b : a` or flat vector `raw_bus`) -> IFACE_BUNDLE unpack!
      const rhsBundled = flattenArrayAccesses(rewriteWholeStructRefs(rawRhs), arrayDecls, params, {
        allowDynamicMux: true,
        allowWholePacked: true,
      });
      const busNet = `__unbundle_${rawLhs}`;
      wires.set(busNet, lhsSt.totalWidth);
      unpackedBundleByVar.set(rawLhs, busNet);
      assigns.push({ lhs: busNet, rhs: rhsBundled });
      structBundles.push({ mode: 'unpack', varName: rawLhs, busNet, structType: lhsSt });
      return true;
    };

    const registerStructPort = (
      dir: 'in' | 'out' | 'inout',
      st: SvStructType,
      portName: string,
    ) => {
      structVars.set(portName, st);
      const members: ParsedPortGroup['members'] = [];
      for (const f of st.fields) {
        const elemNet = `${portName}__${f.name}`;
        const displayLabel = `${portName}.${f.displayName}`;
        portMap.set(elemNet, {
          name: elemNet,
          displayLabel,
          dir,
          bitWidth: f.bitWidth,
        });
        if (f.signed) signedNets.add(elemNet);
        members.push({
          portName: elemNet,
          displayLabel,
          dir,
          bitWidth: f.bitWidth,
          fieldName: f.name,
        });
      }
      portGroups.set(portName, {
        groupName: portName,
        kind: 'struct',
        isPacked: true,
        members,
      });
    };

    const registerPortDecl = (
      dir: 'in' | 'out' | 'inout',
      packedBracketsStr: string | undefined,
      portName: string,
      unpackedBracketsStr: string | undefined,
      isSigned: boolean,
    ) => {
      const packedTokens = [...(packedBracketsStr ?? '').matchAll(/\[[^\]]+\]/g)].map((x) => x[0]);
      const unpackedDims = parseDimBrackets(unpackedBracketsStr, params);
      const hasPackedArray = packedTokens.length >= 2;

      if (unpackedDims.length > 0 || hasPackedArray) {
        const elemWidth =
          packedTokens.length >= 1
            ? parseWidthSpec(packedTokens[packedTokens.length - 1], params)
            : 1;
        const packedArrayDims = hasPackedArray
          ? parseDimBrackets(packedTokens.slice(0, -1).join(''), params)
          : [];
        const dims: [number, number][] = [...unpackedDims, ...packedArrayDims].slice(0, 2);
        const isPacked = unpackedDims.length === 0 && hasPackedArray;
        arrayDecls.set(portName, { elemWidth, dims, signed: isSigned, isPacked });

        const enumerated = enumerateArrayIndices(dims, 16);
        if (enumerated.some((e) => e.truncated)) {
          warnings.push(
            `[${modName}] 配列ポート "${portName}" の要素数が上限 (16) を超えたため先頭 16 要素のみ展開しました。`,
          );
        }
        const members: ParsedPortGroup['members'] = [];
        for (const item of enumerated) {
          const suffix = item.indices.join('__');
          const labelSuffix = item.indices.map((idx) => `[${idx}]`).join('');
          const elemNet = `${portName}__${suffix}`;
          const displayLabel = `${portName}${labelSuffix}`;
          portMap.set(elemNet, {
            name: elemNet,
            displayLabel,
            dir,
            bitWidth: elemWidth,
          });
          if (isSigned) signedNets.add(elemNet);
          members.push({
            portName: elemNet,
            displayLabel,
            dir,
            bitWidth: elemWidth,
          });
        }
        portGroups.set(portName, {
          groupName: portName,
          kind: 'array',
          isPacked,
          members,
        });
      } else {
        const width = packedTokens.length === 1 ? parseWidthSpec(packedTokens[0], params) : 1;
        portMap.set(portName, { name: portName, dir, bitWidth: width });
        if (isSigned) signedNets.add(portName);
      }
    };

    // Parse ANSI port declarations inside header (supports scalar, vector, enum, struct, packed arrays `[3:0][7:0] a`, unpacked arrays `a [0:3]` / `a [4]`)
    if (headerPortsRaw) {
      const parts = splitTopLevel(headerPortsRaw, ',');
      let curDir: 'in' | 'out' | 'inout' | null = null;
      let curPackedStr = '';
      let curSigned = false;
      let curCustomType: string | null = null;
      for (const rawPart of parts) {
        const partNoInit = rawPart.replace(/\s*=[\s\S]*$/, '').trim();
        if (!partNoInit) continue;
        const dirMatch = partNoInit.match(/^(input|output|inout)\b/);
        let rest = partNoInit;
        if (dirMatch) {
          curDir = dirMatch[1] === 'output' ? 'out' : dirMatch[1] === 'inout' ? 'inout' : 'in';
          curSigned = /\bsigned\b/.test(partNoInit);
          curPackedStr = '';
          curCustomType = null;
          rest = partNoInit.slice(dirMatch[0].length).trim();
        } else if (/\bsigned\b/.test(partNoInit)) {
          curSigned = true;
        }
        // Strip type qualifiers (`wire`, `reg`, `logic`, `bit`, `signed`, `unsigned`), allowing `logic[11:0]` without space
        rest = rest
          .replace(/^(?:(?:wire|reg|logic|bit|signed|unsigned)(?:\s+|(?=\[)))+/, '')
          .trim();

        // Check interface / modport port: `stream_if.master m_bus` or `stream_if bus`
        const ifacePortM = rest.match(/^(\w+)(?:\.(\w+))?\s+(\w+)$/);
        if (ifacePortM && fileInterfaces.has(ifacePortM[1])) {
          const ifaceDef = fileInterfaces.get(ifacePortM[1])!;
          registerInterfacePort(ifaceDef, ifacePortM[2], ifacePortM[3]);
          curCustomType = null;
          continue;
        }

        // Check custom typedef enum / struct port type: `state_t st` or `pkt_t a`
        const customPortM = rest.match(/^(\w+)\s+(\w+)\s*((?:\[[^\]]+\]\s*)*)$/);
        if (customPortM && (enumTypes.has(customPortM[1]) || structTypes.has(customPortM[1]))) {
          curCustomType = customPortM[1];
          const pName = customPortM[2];
          const unpacked = customPortM[3].trim();
          const et = enumTypes.get(curCustomType);
          const st = structTypes.get(curCustomType);
          if (et) {
            registerPortDecl(
              curDir ?? 'in',
              et.bitWidth > 1 ? `[${et.bitWidth - 1}:0]` : '',
              pName,
              unpacked,
              et.signed || curSigned,
            );
          } else if (st) {
            registerStructPort(curDir ?? 'in', st, pName);
          }
          continue;
        }

        // Continuation of comma-separated custom type ports (e.g. `input pkt_t a, b`)
        if (curCustomType && /^\w+$/.test(rest)) {
          const et = enumTypes.get(curCustomType);
          const st = structTypes.get(curCustomType);
          if (et) {
            registerPortDecl(
              curDir ?? 'in',
              et.bitWidth > 1 ? `[${et.bitWidth - 1}:0]` : '',
              rest,
              '',
              et.signed || curSigned,
            );
            continue;
          }
          if (st) {
            registerStructPort(curDir ?? 'in', st, rest);
            continue;
          }
        }

        // Match optional packed dims before name, name, and optional unpacked dims after name
        const declM = rest.match(/^((?:\[[^\]]+\]\s*)*)(\w+)\s*((?:\[[^\]]+\]\s*)*)$/);
        if (declM) {
          const bwLookup = buildBitWidthLookup();
          const packedPart = resolveBitsCalls(declM[1].trim(), bwLookup);
          const portName = declM[2];
          const unpackedPart = resolveBitsCalls(declM[3].trim(), bwLookup);
          if (packedPart) curPackedStr = packedPart;
          registerPortDecl(
            curDir ?? 'in',
            packedPart || curPackedStr,
            portName,
            unpackedPart,
            curSigned,
          );
        }
      }
    }

    // Re-scan body params now that header ports are registered (enables `$bits(port_name)` in localparams!)
    scanBodyParams(rawBody);

    // 1. Strip non-synthesizable statements (assert, initial, final, task, function, $display, etc.)
    let synthBody = stripNonSynthesizable(rawBody);

    // 1a. Expand `inside` operator & resolve `$bits(...)` (pure combinational functions inside `always` are
    // inlined AFTER `for`-loop unrolling so `atan_lut(k)` folds to direct constants; non-always calls are inlined below!)
    synthBody = expandInsideExpressions(synthBody);
    synthBody = resolveBitsCalls(synthBody, buildBitWidthLookup());

    // 1a-ii. Extract interface instantiations (`stream_if #(.W(4)) link_if ();`) & rewrite `iface.sig` -> `iface__sig`
    if (fileInterfaces.size > 0) {
      const ifaceNamesPattern = Array.from(fileInterfaces.keys()).join('|');
      const ifaceInstRe = new RegExp(
        `(^|[;\\n]\\s*)(${ifaceNamesPattern})(?:\\s*#\\s*\\(([\\s\\S]*?)\\)\\s*|\\s+)(\\w+)\\s*\\(([\\s\\S]*?)\\)\\s*;`,
        'g',
      );
      synthBody = synthBody.replace(
        ifaceInstRe,
        (
          _full,
          lead: string,
          ifName: string,
          paramOverrides: string | undefined,
          instName: string,
          portConnsRaw: string,
        ) => {
          const ifaceDef = fileInterfaces.get(ifName);
          if (!ifaceDef) return _full;
          const iParams = resolveInterfaceParams(ifaceDef, paramOverrides);
          const sigNames: string[] = [];
          for (const sig of ifaceDef.signals) {
            const bw = parseWidthSpec(sig.widthExpr, iParams);
            const flatNet = `${instName}__${sig.name}`;
            wires.set(flatNet, bw);
            if (sig.signed) signedNets.add(flatNet);
            sigNames.push(sig.name);
          }
          interfaceVars.set(instName, { def: ifaceDef, signalNames: sigNames });
          interfaceInsts.add(instName);
          // Bind any interface header ports like `stream_if u_if (.clk(clk));`
          const trimmedConns = portConnsRaw.trim();
          if (trimmedConns) {
            const connEntries = splitTopLevel(trimmedConns, ',');
            connEntries.forEach((ce, idx) => {
              const named = ce.trim().match(/^\.(\w+)\s*\(([\s\S]*)\)$/);
              if (named) {
                const rhsSig = named[2].trim();
                if (rhsSig) {
                  assigns.push({ lhs: `${instName}__${named[1]}`, rhs: rhsSig });
                }
              } else if (ifaceDef.headerPorts[idx]) {
                assigns.push({
                  lhs: `${instName}__${ifaceDef.headerPorts[idx].name}`,
                  rhs: ce.trim(),
                });
              }
            });
          }
          return `${lead} `;
        },
      );
    }
    if (interfaceVars.size > 0) {
      for (const [varName, info] of interfaceVars.entries()) {
        if (info.signalNames.length === 0) continue;
        const sigAlt = info.signalNames.join('|');
        synthBody = synthBody.replace(
          new RegExp(`(?<!\\.)\\b${varName}\\s*\\.\\s*(${sigAlt})\\b`, 'g'),
          `${varName}__$1`,
        );
      }
    }

    // 1b. Pre-scan wire/logic/reg declarations (including whitespace-free `logic[7:0]`, 1D/2D unpacked arrays, SV `[N]` dims, inline `'{...}` init, & `signed` flags)
    const preDeclRe =
      /\b(?:wire|logic|reg|bit)(?:\s+|(?=\[))(?:(signed|unsigned)(?:\s+|(?=\[)))?(\[[^\]]+\]\s*)?([^;]+);/g;
    const candidateMems = new Map<
      string,
      { elemWidth: number; size: number; addrBits: number; signed: boolean }
    >();
    const oversizedCandidateMems = new Map<string, { elemWidth: number; size: number }>();
    const memInitMap = new Map<string, number[]>();
    const allScannedArrays = new Map<string, ArrayDeclInfo>();
    const inlineInitDeclRanges: { start: number; end: number; memName: string }[] = [];

    let pd: RegExpExecArray | null;
    while ((pd = preDeclRe.exec(synthBody)) !== null) {
      const isSigned = pd[1] === 'signed';
      const elemWidth = parseWidthSpec(pd[2]?.trim(), params);
      for (const item of splitTopLevel(pd[3], ',')) {
        const tr = item.trim();
        if (!tr) continue;

        // Check unpacked array with optional SV `'{ ... }` initializer: `lut [0:3] = '{8'hA1, ...}`
        const eqIdx = findTopLevelAssignEq(tr);
        const declPart = eqIdx !== -1 ? tr.slice(0, eqIdx).trim() : tr;
        const initPart = eqIdx !== -1 ? tr.slice(eqIdx + 1).trim() : '';

        const arrM = declPart.match(/^(\w+)\s*((?:\[[^\]]+\]\s*)+)$/);
        if (arrM) {
          const arrName = arrM[1];
          const dimTokens = [...arrM[2].matchAll(/\[\s*([^\]]+)\s*\]/g)];
          const dims: [number, number][] = [];
          for (const dt of dimTokens) {
            const inner = dt[1].trim();
            const colonIdx = inner.indexOf(':');
            if (colonIdx !== -1) {
              const a = evalParamExpr(inner.slice(0, colonIdx), params);
              const b = evalParamExpr(inner.slice(colonIdx + 1), params);
              if (a !== null && b !== null) dims.push([Math.min(a, b), Math.max(a, b)]);
            } else {
              // SystemVerilog size-only unpacked dimension `[N]` -> `[0:N-1]`
              const n = evalParamExpr(inner, params);
              if (n !== null && n >= 1) dims.push([0, n - 1]);
            }
          }
          if (dims.length >= 1 && dims.length <= 2) {
            allScannedArrays.set(arrName, { elemWidth, dims, signed: isSigned });
            if (dims.length === 1 && dims[0][0] === 0) {
              const size = dims[0][1] + 1;
              if (size >= 2 && size <= MAX_MEM_DEPTH && elemWidth >= 1 && elemWidth <= 32) {
                const addrBits = Math.max(1, Math.ceil(Math.log2(size)));
                candidateMems.set(arrName, { elemWidth, size, addrBits, signed: isSigned });
                const dataArr = Array.from({ length: 1 << addrBits }, () => 0);
                // Parse inline SystemVerilog array literal `'{ v0, v1, ... }`, `'{default: '0}`, or `'{idx: val, default: '1}`
                if (initPart) {
                  const litM = initPart.match(/^'\{([\s\S]*)\}$/);
                  if (litM) {
                    fillArrayInitLiteral(litM[1], dataArr, size, elemWidth, params);
                    inlineInitDeclRanges.push({
                      start: pd.index,
                      end: pd.index + pd[0].length,
                      memName: arrName,
                    });
                  }
                }
                memInitMap.set(arrName, dataArr);
              } else if (size > MAX_MEM_DEPTH || elemWidth > 32) {
                oversizedCandidateMems.set(arrName, { elemWidth, size });
              }
            }
          }
        } else if (eqIdx === -1 && /^\w+$/.test(tr)) {
          wires.set(tr, elemWidth);
          if (isSigned) signedNets.add(tr);
        }
      }
    }

    // Also register package-level & module-local `localparam` constant ROM arrays (e.g. `COEFF[tap_cnt]`)
    const modConstArrays = new Map<string, ConstMemArray>(fileConstArrays);
    extractConstMemArrays(rawBody, params, modConstArrays, warnings);
    for (const [arrName, ca] of modConstArrays.entries()) {
      if (!candidateMems.has(arrName) && new RegExp(`\\b${arrName}\\s*\\[`).test(synthBody)) {
        candidateMems.set(arrName, {
          elemWidth: ca.elemWidth,
          size: ca.size,
          addrBits: ca.addrBits,
          signed: ca.signed,
        });
        memInitMap.set(arrName, [...ca.memoryData]);
      }
    }

    // 1c. Determine which 1D candidate arrays use runtime (non-constant) indexing -> infer native RAM / ROM gates!
    const inferredMemNames = new Set<string>();
    if (candidateMems.size > 0 || oversizedCandidateMems.size > 0) {
      // Unroll compile-time `for` loops temporarily so constant-indexed shift registers / FIR / CIC pipes
      // (like `pipe[i] <= pipe[i-1]` or `integ_reg[i] <= integ_reg[i] + integ_reg[i-1]`) are NOT misclassified as dynamic RAMs.
      const unrolledPreview = unrollForLoops(synthBody, params);
      for (const memName of candidateMems.keys()) {
        // Strip the declaration itself before scanning for runtime accesses
        const accessRe = new RegExp(`\\b${memName}\\s*\\[([^\\[\\]:]+)\\]`, 'g');
        let am: RegExpExecArray | null;
        while ((am = accessRe.exec(unrolledPreview)) !== null) {
          const idxExpr = am[1].trim();
          if (evalParamExpr(idxExpr, params) === null) {
            inferredMemNames.add(memName);
            break;
          }
        }
      }
      // Only warn about skipped RAM/ROM inference for oversized arrays that actually use runtime indexing
      for (const [arrName, meta] of oversizedCandidateMems.entries()) {
        const accessRe = new RegExp(`\\b${arrName}\\s*\\[([^\\[\\]:]+)\\]`, 'g');
        let am: RegExpExecArray | null;
        let hasRuntimeIndex = false;
        while ((am = accessRe.exec(unrolledPreview)) !== null) {
          const idxExpr = am[1].trim();
          if (evalParamExpr(idxExpr, params) === null) {
            hasRuntimeIndex = true;
            break;
          }
        }
        if (hasRuntimeIndex) {
          warnings.push(
            `[${modName}] 配列 "${arrName}" (深さ ${meta.size}, ${meta.elemWidth}bit) は現在の上限 (${MAX_MEM_DEPTH}ワード / 32bit) を超えているため RAM/ROM 推論をスキップしました。`,
          );
        }
      }
    }

    // Populate scalar flattening ONLY for non-memory arrays (preserving shift-reg / CIC / 2D array synthesis)
    for (const [arrName, info] of allScannedArrays.entries()) {
      if (inferredMemNames.has(arrName)) continue;
      arrayDecls.set(arrName, info);
      if (info.dims.length === 1) {
        for (let i = info.dims[0][0]; i <= info.dims[0][1] && i - info.dims[0][0] < 64; i++) {
          const flat = `${arrName}__${i}`;
          wires.set(flat, info.elemWidth);
          if (info.signed) signedNets.add(flat);
        }
      } else {
        for (let i = info.dims[0][0]; i <= info.dims[0][1] && i - info.dims[0][0] < 32; i++) {
          for (let j = info.dims[1][0]; j <= info.dims[1][1] && j - info.dims[1][0] < 32; j++) {
            const flat = `${arrName}__${i}__${j}`;
            wires.set(flat, info.elemWidth);
            if (info.signed) signedNets.add(flat);
          }
        }
      }
    }

    const memories: ParsedMemory[] = [];
    if (inferredMemNames.size > 0) {
      // Remove inline `'{...}` array initializer declarations from synthBody so they aren't re-parsed as `assign`
      for (let ri = inlineInitDeclRanges.length - 1; ri >= 0; ri--) {
        const rng = inlineInitDeclRanges[ri];
        if (inferredMemNames.has(rng.memName)) {
          synthBody = synthBody.slice(0, rng.start) + ' ' + synthBody.slice(rng.end);
        }
      }

      // Extract initial contents from `initial` blocks in rawBody
      const inferredCandidates = new Map<string, { elemWidth: number; size: number }>();
      for (const nm of inferredMemNames) {
        const c = candidateMems.get(nm)!;
        inferredCandidates.set(nm, { elemWidth: c.elemWidth, size: c.size });
      }
      extractInitialMemoryContents(rawBody, inferredCandidates, params, memInitMap, rawFileByName);

      // Extract synchronous RAM writes from clocked always_ff / always @(posedge/negedge ...) blocks
      const writesByMem = new Map<
        string,
        { clkNet: string; clkNegEdge: boolean; write: ExtractedMemWrite }[]
      >();
      {
        const alwaysRe = /\b(always_ff|always)\b/g;
        let rebuilt = '';
        let last = 0;
        let am: RegExpExecArray | null;
        while ((am = alwaysRe.exec(synthBody)) !== null) {
          if (am.index < last) continue;
          let cursor = am.index + am[0].length;
          while (cursor < synthBody.length && /\s/.test(synthBody[cursor])) cursor++;
          let sens = '';
          if (synthBody[cursor] === '@') {
            cursor++;
            while (cursor < synthBody.length && /\s/.test(synthBody[cursor])) cursor++;
            if (synthBody[cursor] === '*') {
              sens = '*';
              cursor++;
            } else if (synthBody[cursor] === '(') {
              let d = 1;
              const sStart = cursor + 1;
              cursor++;
              while (cursor < synthBody.length && d > 0) {
                if (synthBody[cursor] === '(') d++;
                else if (synthBody[cursor] === ')') d--;
                cursor++;
              }
              sens = synthBody.slice(sStart, cursor - 1).trim();
            }
          }
          const isClocked = am[1] === 'always_ff' || /\b(?:posedge|negedge)\b/.test(sens);
          if (!isClocked) continue;
          const blk = extractProceduralBody(synthBody, cursor);
          if (!blk) continue;

          const edgeM = sens.match(/\b(posedge|negedge)\s+(\w+)/);
          if (!edgeM) continue;
          const clkNegEdge = edgeM[1] === 'negedge';
          const clkNet = edgeM[2];

          const blockWrites: ExtractedMemWrite[] = [];
          const remaining = extractMemWritesFromCode(
            blk.inner,
            inferredMemNames,
            params,
            [],
            blockWrites,
          );
          if (blockWrites.length > 0) {
            rebuilt += synthBody.slice(last, am.index);
            for (const w of blockWrites) {
              const list = writesByMem.get(w.memName) ?? [];
              list.push({ clkNet, clkNegEdge, write: w });
              writesByMem.set(w.memName, list);
            }
            if (remaining.trim()) {
              rebuilt += `${synthBody.slice(am.index, cursor)} begin\n${remaining}\nend\n`;
            }
            last = blk.end;
            alwaysRe.lastIndex = last;
          }
        }
        rebuilt += synthBody.slice(last);
        synthBody = rebuilt;
      }

      // Rewrite runtime reads `mem[raddr]` and register ParsedMemory descriptors (RAM or ROM)
      for (const memName of inferredMemNames) {
        const info = candidateMems.get(memName)!;
        const initData =
          memInitMap.get(memName) ?? Array.from({ length: 1 << info.addrBits }, () => 0);
        const writes = writesByMem.get(memName) ?? [];

        // Strip array declaration itself so only real accesses remain when matching reads
        synthBody = synthBody.replace(
          new RegExp(
            `\\b(?:wire|logic|reg|bit)\\s+(?:(?:signed|unsigned)\\s+)?(?:\\[[^\\]]+\\]\\s*)?${memName}\\s*\\[[^\\]]+\\]\\s*;`,
            'g',
          ),
          ' ',
        );

        const readRe = new RegExp(`\\b${memName}\\s*\\[([^\\[\\]:]+)\\]`, 'g');
        const readAddrs: string[] = [];
        let rm: RegExpExecArray | null;
        while ((rm = readRe.exec(synthBody)) !== null) {
          const raddr = rm[1].trim();
          if (evalParamExpr(raddr, params) === null) readAddrs.push(raddr);
        }

        // Check direct tri-state OE idiom: `assign dout = oe ? mem[raddr] : N'bz;`
        let directOutNet: string | undefined;
        let directOeExpr: string | undefined;
        let directRaddr: string | undefined;
        if (readAddrs.length === 1) {
          const triRe = new RegExp(
            `\\bassign\\s+(\\w+)\\s*=\\s*([^?;]+?)\\?\\s*${memName}\\s*\\[([^\\[\\]:]+)\\]\\s*:\\s*(?:(?:\\d+)?'s?bz+|'z)\\s*;`,
            'i',
          );
          const tm = synthBody.match(triRe);
          if (tm) {
            directOutNet = tm[1].trim();
            directOeExpr = tm[2].trim();
            directRaddr = tm[3].trim();
            synthBody = synthBody.replace(triRe, ' ');
          }
        }

        if (writes.length === 0) {
          // Read-only memory -> infer ROM gate(s)
          if (directOutNet && directRaddr) {
            memories.push({
              kind: 'ROM',
              name: memName,
              addrBits: info.addrBits,
              dataBits: info.elemWidth,
              memoryData: initData,
              addrExpr: directRaddr,
              outNet: directOutNet,
              oeExpr: directOeExpr,
            });
          } else {
            const uniqueAddrs = Array.from(new Set(readAddrs));
            uniqueAddrs.forEach((raddr, idx) => {
              const outNet =
                uniqueAddrs.length === 1 ? `__rom_${memName}_dout` : `__rom_${memName}_dout_${idx}`;
              wires.set(outNet, info.elemWidth);
              if (info.signed) signedNets.add(outNet);
              const escAddr = raddr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              synthBody = synthBody.replace(
                new RegExp(`\\b${memName}\\s*\\[\\s*${escAddr}\\s*\\]`, 'g'),
                outNet,
              );
              memories.push({
                kind: 'ROM',
                name: uniqueAddrs.length === 1 ? memName : `${memName}_${idx}`,
                addrBits: info.addrBits,
                dataBits: info.elemWidth,
                memoryData: [...initData],
                addrExpr: raddr,
                outNet,
              });
            });
          }
        } else {
          // Writable memory -> infer RAM gate
          const primaryWrite = writes[0];
          const waddr = primaryWrite.write.waddrExpr;
          const weExpr = primaryWrite.write.weExpr;
          const dinExpr = primaryWrite.write.dinExpr;

          let finalAddrExpr = waddr;
          let outNet: string | undefined = directOutNet;
          const uniqueReadAddrs = directRaddr ? [directRaddr] : Array.from(new Set(readAddrs));

          if (uniqueReadAddrs.length > 0) {
            const raddr = uniqueReadAddrs[0];
            if (raddr !== waddr) {
              finalAddrExpr = `(${weExpr}) ? (${waddr}) : (${raddr})`;
              warnings.push(
                `[${modName}] メモリ "${memName}" の書込アドレス (${waddr}) と読出アドレス (${raddr}) が異なるため、単一ポート RAM として書込イネーブル (${weExpr}) でアドレスを切替合成しました。`,
              );
            }
            if (uniqueReadAddrs.length > 1) {
              warnings.push(
                `[${modName}] メモリ "${memName}" に複数の読出アドレスが検出されました。単一ポート RAM として先頭の読出アドレス (${raddr}) を使用しています。`,
              );
            }
            if (!directOutNet) {
              outNet = `__ram_${memName}_dout`;
              wires.set(outNet, info.elemWidth);
              if (info.signed) signedNets.add(outNet);
              synthBody = synthBody.replace(
                new RegExp(`\\b${memName}\\s*\\[[^\\[\\]:]+\\]`, 'g'),
                outNet,
              );
            }
          }

          memories.push({
            kind: 'RAM',
            name: memName,
            addrBits: info.addrBits,
            dataBits: info.elemWidth,
            memoryData: initData,
            addrExpr: finalAddrExpr,
            outNet,
            oeExpr: directOeExpr,
            clkNet: primaryWrite.clkNet,
            clkNegEdge: primaryWrite.clkNegEdge,
            weExpr,
            dinExpr,
          });
        }
      }
    }

    // Pre-scan body enum variable declarations so bit widths are known before `always` / `$bits(...)`
    if (enumTypes.size > 0) {
      for (const [tName, et] of enumTypes.entries()) {
        const enVarRe = new RegExp(`\\b${tName}\\s+([^;]+);`, 'g');
        let vm: RegExpExecArray | null;
        while ((vm = enVarRe.exec(synthBody)) !== null) {
          for (const item of splitTopLevel(vm[1], ',')) {
            const vName = item.split('=')[0].trim();
            if (/^\w+$/.test(vName) && !wires.has(vName) && !portMap.has(vName)) {
              wires.set(vName, et.bitWidth);
              if (et.signed) signedNets.add(vName);
            }
          }
        }
      }
    }

    // Pre-scan body struct variable declarations so `always_comb` / `always_ff` blocks can reference `var.field`!
    if (structTypes.size > 0) {
      for (const [tName, st] of structTypes.entries()) {
        const svVarRe = new RegExp(`\\b${tName}\\s+([^;]+);`, 'g');
        let vm: RegExpExecArray | null;
        while ((vm = svVarRe.exec(synthBody)) !== null) {
          for (const item of splitTopLevel(vm[1], ',')) {
            const vName = item.split('=')[0].trim();
            if (/^\w+$/.test(vName) && !structVars.has(vName)) {
              structVars.set(vName, st);
              for (const f of st.fields) {
                wires.set(`${vName}__${f.name}`, f.bitWidth);
                if (f.signed) signedNets.add(`${vName}__${f.name}`);
              }
            }
          }
        }
      }
      if (structVars.size > 0) {
        synthBody = flattenStructAccesses(synthBody, structVars);
      }
    }

    // 2. Extract & synthesize always_comb / always / always_ff / always_latch blocks
    let body = extractAndSynthesizeAlwaysBlocks(
      synthBody,
      modName,
      params,
      arrayDecls,
      assigns,
      ffs,
      latches,
      warnings,
      structVars,
      modFunctions,
      evalWithBits,
    );
    if (modFunctions.size > 0) {
      body = inlinePureFunctionCalls(body, modFunctions, params, evalWithBits);
    }

    const statements = body
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    const primitives: ParsedModule['primitives'] = [];
    const instances: ParsedInst[] = [];

    for (const stmt of statements) {
      if (/^(?:parameter|localparam|generate|endgenerate)\b/.test(stmt)) continue;

      // Non-ANSI port declarations in body (supports packed & unpacked array ports and whitespace-free `logic[7:0]`)
      const ioDecl = stmt.match(
        /^(input|output|inout)(?:\s+|(?=\[))(?:(?:wire|reg|logic|bit|signed|unsigned)(?:\s+|(?=\[)))*((?:\[[^\]]+\]\s*)*)([\s\S]+)$/,
      );
      if (ioDecl) {
        const dir: 'in' | 'out' | 'inout' =
          ioDecl[1] === 'output' ? 'out' : ioDecl[1] === 'inout' ? 'inout' : 'in';
        const isSigned = /\bsigned\b/.test(stmt);
        const packedStr = ioDecl[2].trim();
        for (const n of splitTopLevel(ioDecl[3], ',')) {
          const nm = n.trim().match(/^(\w+)\s*((?:\[[^\]]+\]\s*)*)$/);
          if (nm) {
            registerPortDecl(dir, packedStr, nm[1], nm[2].trim(), isSigned);
          }
        }
        continue;
      }

      // Custom typedef enum / struct variable declarations in body: `state_t next_st;` / `pkt_t tmp;`
      const customVarM = stmt.match(/^(\w+)\s+([\s\S]+)$/);
      if (customVarM && (enumTypes.has(customVarM[1]) || structTypes.has(customVarM[1]))) {
        const tName = customVarM[1];
        const et = enumTypes.get(tName);
        const st = structTypes.get(tName);
        for (const n of splitTopLevel(customVarM[2], ',')) {
          const trimmed = n.trim();
          const eqIdx = findTopLevelAssignEq(trimmed);
          const varName = (eqIdx !== -1 ? trimmed.slice(0, eqIdx) : trimmed).trim();
          const initRhs = eqIdx !== -1 ? trimmed.slice(eqIdx + 1).trim() : null;
          if (!/^\w+$/.test(varName)) continue;
          if (et) {
            wires.set(varName, et.bitWidth);
            if (et.signed) signedNets.add(varName);
            if (initRhs) {
              assigns.push({
                lhs: varName,
                rhs: flattenArrayAccesses(rewriteWholeStructRefs(initRhs), arrayDecls, params, {
                  allowDynamicMux: true,
                  allowWholePacked: true,
                }),
              });
            }
          } else if (st) {
            structVars.set(varName, st);
            for (const f of st.fields) {
              const fNet = `${varName}__${f.name}`;
              wires.set(fNet, f.bitWidth);
              if (f.signed) signedNets.add(fNet);
            }
            if (initRhs) emitStructAssign(varName, initRhs);
          }
        }
        continue;
      }

      // Wire / logic / reg declarations (supports whitespace-free `logic[7:0]` & inline init: logic [3:0] w = {a, b}, x = c;)
      const wireDecl = stmt.match(
        /^(?:wire|logic|reg|bit)(?:\s+|(?=\[))(?:(signed|unsigned)(?:\s+|(?=\[)))?(\[[^\]]+\])?\s*([\s\S]+)$/,
      );
      if (wireDecl) {
        const isSigned = wireDecl[1] === 'signed';
        const width = parseWidthSpec(wireDecl[2], params);
        for (const n of splitTopLevel(wireDecl[3], ',')) {
          const trimmed = n.trim();
          const eqIdx = findTopLevelAssignEq(trimmed);
          if (eqIdx !== -1) {
            const lhs = flattenArrayAccesses(trimmed.slice(0, eqIdx).trim(), arrayDecls, params);
            const rhs = flattenArrayAccesses(trimmed.slice(eqIdx + 1).trim(), arrayDecls, params);
            if (/^\w+$/.test(lhs)) {
              wires.set(lhs, width);
              if (isSigned) signedNets.add(lhs);
            }
            if (lhs && rhs) assigns.push({ lhs, rhs });
          } else if (/^\w+$/.test(trimmed)) {
            wires.set(trimmed, width);
            if (isSigned) signedNets.add(trimmed);
          }
        }
        continue;
      }

      // Continuous assignment: assign [#delay] a = b & c, d = e | f; or assign {cout, s} = a + b + cin;
      const assignHead = stmt.match(
        /^assign\s+(?:\([^)]*\)\s*)?(?:#\s*(?:\([^)]*\)|\d+(?:\.\d+)?)\s*)?([\s\S]+)$/,
      );
      if (assignHead) {
        for (const item of splitTopLevel(assignHead[1], ',')) {
          const eqIdx = findTopLevelAssignEq(item);
          if (eqIdx !== -1) {
            const rawLhs = item.slice(0, eqIdx).trim();
            const rawRhs = item.slice(eqIdx + 1).trim();
            if (emitStructAssign(rawLhs, rawRhs)) continue;
            const lhsArr = arrayDecls.get(rawLhs);
            if (lhsArr && lhsArr.dims.length === 1) {
              const [lo, hi] = lhsArr.dims[0];
              const rhsArr = arrayDecls.get(rawRhs);
              if (rhsArr && rhsArr.dims.length === 1) {
                const [rlo] = rhsArr.dims[0];
                for (let k = lo; k <= hi; k++) {
                  assigns.push({ lhs: `${rawLhs}__${k}`, rhs: `${rawRhs}__${rlo + (k - lo)}` });
                }
              } else if (lhsArr.isPacked) {
                const rhsFlat = flattenArrayAccesses(
                  rewriteWholeStructRefs(rawRhs),
                  arrayDecls,
                  params,
                  {
                    allowDynamicMux: true,
                    allowWholePacked: true,
                  },
                );
                const w = lhsArr.elemWidth;
                for (let k = lo; k <= hi; k++) {
                  const base = (k - lo) * w;
                  assigns.push({
                    lhs: `${rawLhs}__${k}`,
                    rhs: `(${rhsFlat})[${base + w - 1}:${base}]`,
                  });
                }
              }
              continue;
            }
            const lhs = flattenArrayAccesses(
              flattenStructAccesses(rawLhs, structVars),
              arrayDecls,
              params,
              {
                allowDynamicMux: false,
                allowWholePacked: false,
              },
            );
            const rhs = flattenArrayAccesses(rewriteWholeStructRefs(rawRhs), arrayDecls, params, {
              allowDynamicMux: true,
              allowWholePacked: true,
            });
            if (lhs && rhs) assigns.push({ lhs, rhs });
          }
        }
        continue;
      }

      // Built-in gate primitive: and u1 (y, a, b); or and (y, a, b);
      const primMatch = stmt.match(
        /^(and|or|xor|nand|nor|xnor|not|buf)\s*(?:(\w+)\s*)?\(([\s\S]+)\)$/,
      );
      if (primMatch) {
        const kind = PRIMITIVE_MAP[primMatch[1]];
        const instName = primMatch[2] || primMatch[1];
        const args = primMatch[3]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (args.length >= 2) {
          primitives.push({ kind, instName, outNet: args[0], inNets: args.slice(1) });
        }
        continue;
      }

      // Module instantiation MUST have whitespace (or `#(...)`) between moduleName and instName!
      // Prevents function-like statements (e.g. `assert(...)`) from ever being split into `asser` + `t`!
      const instMatch = stmt.match(/^(\w+)(?:\s*#\s*\([\s\S]*?\)\s*|\s+)(\w+)\s*\(([\s\S]*)\)$/);
      if (instMatch && !KEYWORDS.has(instMatch[1]) && !KEYWORDS.has(instMatch[2])) {
        const targetMod = instMatch[1];
        const instName = instMatch[2];
        const portList = instMatch[3].trim();
        const conns: { portName?: string; signal: string }[] = [];
        let hasWildcard = false;
        if (portList) {
          let depth = 0;
          let buf = '';
          const rawConns: string[] = [];
          for (const ch of portList) {
            if (ch === '(' || ch === '{') depth++;
            else if (ch === ')' || ch === '}') depth--;
            if (ch === ',' && depth === 0) {
              rawConns.push(buf.trim());
              buf = '';
            } else {
              buf += ch;
            }
          }
          if (buf.trim()) rawConns.push(buf.trim());

          for (const rc of rawConns) {
            const named = rc.match(/^\.(\w+)\s*\(\s*([\s\S]*?)\s*\)$/);
            if (named) {
              // Empty `.port()` means explicitly unconnected — NEVER fall back to same-named signal!
              conns.push({ portName: named[1], signal: named[2] });
            } else if (rc === '.*') {
              hasWildcard = true;
            } else if (/^\.\w+$/.test(rc)) {
              const nm = rc.slice(1);
              conns.push({ portName: nm, signal: nm });
            } else if (rc) {
              conns.push({ signal: rc });
            }
          }
        }
        instances.push({ moduleName: targetMod, instName, conns, hasWildcard });
        continue;
      }
    }

    modules.push({
      name: modName,
      params,
      ports: Array.from(portMap.values()),
      portGroups,
      arrayDecls,
      structVars,
      structBundles,
      interfaceInsts,
      wires,
      signedNets,
      assigns,
      ffs,
      latches,
      memories,
      primitives,
      instances,
    });
  }

  return modules;
}

interface NetEntry {
  drivers: PinRef[];
  sinks: PinRef[];
}

interface SynthContext {
  modName: string;
  gates: GateInstance[];
  netPinMap: Map<string, NetEntry>;
  netWidths: Map<string, number>;
  signedNets: Set<string>;
  params: Map<string, number>;
  bitSplitCache: Map<string, string>;
  rangeSplitCache: Map<string, string>;
  constCache: Map<string, string>;
  exprCache: Map<string, string>;
  warnings: string[];
  warnedIssues: Set<string>;
}

const MAX_GATES_PER_MODULE = 2500;
const MAX_EXPR_DEPTH = 48;
const MAX_EXPR_LENGTH = 8192;

function warnOnce(ctx: SynthContext, key: string, message: string): void {
  if (ctx.warnedIssues.has(key)) return;
  ctx.warnedIssues.add(key);
  ctx.warnings.push(message);
}

function ensureNetEntry(map: Map<string, NetEntry>, name: string): NetEntry {
  let e = map.get(name);
  if (!e) {
    e = { drivers: [], sinks: [] };
    map.set(name, e);
  }
  return e;
}

function addNetDriver(map: Map<string, NetEntry>, name: string, ref: PinRef): void {
  const e = ensureNetEntry(map, name);
  if (!e.drivers.some((d) => d.gateId === ref.gateId && d.pinId === ref.pinId)) {
    e.drivers.push(ref);
  }
}

function addNetSink(map: Map<string, NetEntry>, name: string, ref: PinRef): void {
  const e = ensureNetEntry(map, name);
  if (!e.sinks.some((s) => s.gateId === ref.gateId && s.pinId === ref.pinId)) {
    e.sinks.push(ref);
  }
}

function stripOuterParens(raw: string): string {
  let expr = raw.trim();
  while (expr.startsWith('(') && expr.endsWith(')')) {
    let d = 0;
    let wrapsAll = true;
    for (let i = 0; i < expr.length - 1; i++) {
      if (expr[i] === '(') d++;
      else if (expr[i] === ')') d--;
      if (d === 0) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    expr = expr.slice(1, -1).trim();
  }
  return expr;
}

function hasOuterWrappingBraces(expr: string): boolean {
  if (!expr.startsWith('{') || !expr.endsWith('}')) return false;
  let d = 0;
  for (let i = 0; i < expr.length - 1; i++) {
    if (expr[i] === '{') d++;
    else if (expr[i] === '}') d--;
    if (d === 0) return false;
  }
  return true;
}

function parseVerilogLiteral(
  expr: string,
): { value: string; width?: number; fillChar?: string } | null {
  const fill = expr.match(/^'([01xz])$/i);
  if (fill) {
    return { value: fill[1].toLowerCase(), fillChar: fill[1].toLowerCase() };
  }
  const lit = expr.match(/^(\d+)?'s?([bhdo])([0-9a-fxz_?]+)$/i);
  if (lit) {
    const w = lit[1] ? parseInt(lit[1], 10) : undefined;
    const base = lit[2].toLowerCase();
    const digits = lit[3].replace(/_/g, '').replace(/\?/g, 'z').toLowerCase();
    if (base === 'h') return { value: `0x${digits}`, width: w };
    if (base === 'b') return { value: `0b${digits}`, width: w };
    if (base === 'o') {
      const bin = digits
        .split('')
        .map((c) => {
          if (c === 'x' || c === 'z') return c.repeat(3);
          const n = parseInt(c, 8);
          return Number.isNaN(n) ? 'xxx' : n.toString(2).padStart(3, '0');
        })
        .join('');
      return { value: `0b${bin}`, width: w };
    }
    return { value: digits, width: w };
  }
  if (/^\d[\d_]*$/.test(expr)) {
    return { value: expr.replace(/_/g, '') };
  }
  return null;
}

/** Parse a non-negative constant integer literal or parameter expression (returns null if X/Z or non-constant) */
function parseConstInt(exprRaw: string, params: Map<string, number>): number | null {
  const expr = stripOuterParens(exprRaw);
  const lit = parseVerilogLiteral(expr);
  if (lit && !lit.fillChar) {
    if (lit.value.startsWith('0b')) {
      const digits = lit.value.slice(2);
      if (/[xz]/i.test(digits)) return null;
      const n = parseInt(digits, 2);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    if (lit.value.startsWith('0x')) {
      const digits = lit.value.slice(2);
      if (/[xz]/i.test(digits)) return null;
      const n = parseInt(digits, 16);
      return Number.isFinite(n) && n >= 0 ? n : null;
    }
    if (/[xz]/i.test(lit.value)) return null;
    const n = parseInt(lit.value, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const evald = evalParamExpr(expr, params);
  return evald !== null && evald >= 0 ? evald : null;
}

function findTopLevelOp(expr: string, ops: string[]): { idx: number; op: string } | null {
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  for (let i = expr.length - 1; i >= 0; i--) {
    const ch = expr[i];
    if (ch === ')') pDepth++;
    else if (ch === '(') pDepth--;
    else if (ch === ']') bDepth++;
    else if (ch === '[') bDepth--;
    else if (ch === '}') cDepth++;
    else if (ch === '{') cDepth--;
    if (pDepth !== 0 || bDepth !== 0 || cDepth !== 0) continue;
    for (const op of ops) {
      if (i + op.length > expr.length) continue;
      if (expr.slice(i, i + op.length) !== op) continue;
      const prev = i > 0 ? expr[i - 1] : '';
      const next = i + op.length < expr.length ? expr[i + op.length] : '';
      if (op === '&' && (prev === '&' || next === '&' || prev === '~')) continue;
      if (op === '|' && (prev === '|' || next === '|' || prev === '~')) continue;
      if (op === '^' && (prev === '~' || next === '~')) continue;
      if (op === '<' && (prev === '<' || next === '=' || next === '<')) continue;
      if (op === '>' && (prev === '>' || next === '=' || next === '>')) continue;
      if (op === '<<' && (prev === '<' || next === '<')) continue;
      if (op === '>>' && (prev === '>' || next === '>')) continue;
      if (op === '==' && (prev === '=' || next === '=' || prev === '!')) continue;
      if (op === '!=' && next === '=') continue;
      if (op === '-') {
        // Skip unary minus (at start or immediately after another operator)
        let j = i - 1;
        while (j >= 0 && /\s/.test(expr[j])) j--;
        if (j < 0 || /[+\-*/%&|^~!?:=<>(,[{]/.test(expr[j])) continue;
      }
      return { idx: i, op };
    }
  }
  return null;
}

/** Find top-level ternary `?` and matching `:` respecting (), {}, [] */
function findTopLevelTernary(expr: string): { qIdx: number; cIdx: number } | null {
  let pDepth = 0;
  let bDepth = 0;
  let cDepth = 0;
  let qIdx = -1;
  let qNest = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') pDepth++;
    else if (ch === ')') pDepth--;
    else if (ch === '[') bDepth++;
    else if (ch === ']') bDepth--;
    else if (ch === '{') cDepth++;
    else if (ch === '}') cDepth--;
    else if (pDepth === 0 && bDepth === 0 && cDepth === 0) {
      if (ch === '?') {
        if (qIdx === -1) qIdx = i;
        qNest++;
      } else if (ch === ':' && qIdx !== -1) {
        qNest--;
        if (qNest === 0) {
          return { qIdx, cIdx: i };
        }
      }
    }
  }
  return null;
}

/** Parse a bit-select `sig[idx]`, part-select `sig[hi:lo]`, or constant indexed part-select `sig[base -: width]` / `sig[base +: width]` */
function parseSliceExpr(
  exprRaw: string,
  params: Map<string, number>,
): { base: string; hi: number; lo: number } | null {
  const s = exprRaw.trim();
  const indexed = s.match(/^(\w+)\s*\[\s*([^\]]+?)\s*([+-]):\s*([^\]]+?)\s*\]$/);
  if (indexed) {
    const baseIdx = evalParamExpr(indexed[2], params);
    const width = evalParamExpr(indexed[4], params);
    if (baseIdx === null || width === null || width <= 0) return null;
    const hi = indexed[3] === '-' ? baseIdx : baseIdx + width - 1;
    const lo = indexed[3] === '-' ? baseIdx - width + 1 : baseIdx;
    if (hi < 0 || lo < 0) return null;
    return hi >= lo ? { base: indexed[1], hi, lo } : { base: indexed[1], hi: lo, lo: hi };
  }
  const m = s.match(/^(\w+)\s*\[\s*([^:\]]+?)(?:\s*:\s*([^\]]+?))?\s*\]$/);
  if (!m) return null;
  const hi = evalParamExpr(m[2], params);
  const lo = m[3] !== undefined ? evalParamExpr(m[3], params) : hi;
  if (hi === null || lo === null || hi < 0 || lo < 0) return null;
  return hi >= lo ? { base: m[1], hi, lo } : { base: m[1], hi: lo, lo: hi };
}

/** Parse a runtime dynamic-base indexed part-select `sig[dynBase +: constWidth]` or `sig[dynBase -: constWidth]` */
function parseDynamicIndexedPartSelect(
  exprRaw: string,
  params: Map<string, number>,
): { base: string; baseIdxExpr: string; dir: '+' | '-'; width: number } | null {
  const s = exprRaw.trim();
  const m = s.match(/^(\w+)\s*\[\s*([^\]]+?)\s*([+-]):\s*([^\]]+?)\s*\]$/);
  if (!m) return null;
  const width = evalParamExpr(m[4], params);
  if (width === null || width <= 0) return null;
  return {
    base: m[1],
    baseIdxExpr: m[2].trim(),
    dir: m[3] === '-' ? '-' : '+',
    width,
  };
}

/** Expand replication `{N{a, b}}` and split concatenation `{a, b, ...}` into MSB-first element expressions */
function expandConcatItems(expr: string, params: Map<string, number>): string[] {
  const trimmed = expr.trim();
  // Top-level standalone replication: `{N{body}}` (e.g. `{4{bit_in}}`)
  const topRepM = trimmed.match(/^\{\s*([^{},]+?)\s*\{([\s\S]+)\}\s*\}$/);
  if (topRepM) {
    // Verify the inner `{...}` balances to the end so `{a, {2{b}}}` isn't misread as top-level replication
    const innerOpenIdx = trimmed.indexOf('{', 1);
    let d = 0;
    let closesAtEnd = false;
    for (let k = innerOpenIdx; k < trimmed.length - 1; k++) {
      if (trimmed[k] === '{') d++;
      else if (trimmed[k] === '}') {
        d--;
        if (d === 0) {
          closesAtEnd = trimmed.slice(k + 1, -1).trim() === '';
          break;
        }
      }
    }
    if (closesAtEnd) {
      const count = evalParamExpr(topRepM[1], params);
      if (count !== null && count >= 1 && count <= 64) {
        const subItems = expandConcatItems(`{${topRepM[2]}}`, params);
        const repOut: string[] = [];
        for (let k = 0; k < count; k++) repOut.push(...subItems);
        return repOut;
      }
    }
  }

  const inner = trimmed.slice(1, -1).trim();
  const rawItems = splitTopLevel(inner, ',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const item of rawItems) {
    // Nested replication inside concatenation: `{a, {N{body}}}`
    if (item.startsWith('{') && item.endsWith('}')) {
      out.push(...expandConcatItems(item, params));
      continue;
    }
    out.push(item);
  }
  return out;
}

function inferExprWidth(
  exprRaw: string,
  netWidths: Map<string, number>,
  fallback: number,
  params?: Map<string, number>,
): number {
  const expr = stripOuterParens(exprRaw);
  const lit = parseVerilogLiteral(expr);
  if (lit?.width) return lit.width;
  if (netWidths.has(expr)) return netWidths.get(expr)!;
  if (params) {
    const sl = parseSliceExpr(expr, params);
    if (sl) return sl.hi - sl.lo + 1;
    const dynSl = parseDynamicIndexedPartSelect(expr, params);
    if (dynSl) return dynSl.width;
    if (hasOuterWrappingBraces(expr)) {
      const items = expandConcatItems(expr, params);
      if (items.length > 0) {
        return items.reduce((acc, it) => acc + inferExprWidth(it, netWidths, 1, params), 0);
      }
    }
  }
  return fallback;
}

/** Synthesize a bit-select or part-select from `baseNet[hi:lo]` using a SPLITTER gate */
function synthesizeSlice(baseNet: string, hi: number, lo: number, ctx: SynthContext): string {
  const sliceW = hi - lo + 1;
  const baseW = Math.max(ctx.netWidths.get(baseNet) ?? 1, hi + 1);
  ctx.netWidths.set(baseNet, baseW);

  if (lo === 0 && hi === baseW - 1) {
    return baseNet;
  }

  // Share a single 1-bit SPLITTER per base signal when extracting individual bits (W <= 16)
  if (hi === lo && baseW <= 16) {
    let splId = ctx.bitSplitCache.get(baseNet);
    if (!splId) {
      splId = uid('spl');
      ctx.gates.push({
        id: splId,
        type: 'SPLITTER',
        x: 0,
        y: 0,
        rotation: 0,
        label: baseNet,
        props: { splitMode: 'split', splitWidths: Array(baseW).fill(1), bitWidth: baseW },
      });
      addNetSink(ctx.netPinMap, baseNet, { gateId: splId, pinId: 'bus' });
      ctx.bitSplitCache.set(baseNet, splId);
    }
    const outNet = `__slice_${splId}_b${lo}`;
    addNetDriver(ctx.netPinMap, outNet, { gateId: splId, pinId: `b${lo}` });
    ctx.netWidths.set(outNet, 1);
    return outNet;
  }

  const cacheKey = `${baseNet}:${hi}:${lo}`;
  const cached = ctx.rangeSplitCache.get(cacheKey);
  if (cached) return cached;

  const widths: number[] = [];
  let slicePinIdx = 0;
  if (lo > 0) {
    widths.push(lo);
    slicePinIdx = 1;
  }
  widths.push(sliceW);
  if (hi + 1 < baseW) {
    widths.push(baseW - 1 - hi);
  }

  const splId = uid('spl');
  ctx.gates.push({
    id: splId,
    type: 'SPLITTER',
    x: 0,
    y: 0,
    rotation: 0,
    label: `${baseNet}[${hi}:${lo}]`,
    props: { splitMode: 'split', splitWidths: widths, bitWidth: baseW },
  });
  addNetSink(ctx.netPinMap, baseNet, { gateId: splId, pinId: 'bus' });
  const outNet = `__slice_${splId}_b${slicePinIdx}`;
  addNetDriver(ctx.netPinMap, outNet, { gateId: splId, pinId: `b${slicePinIdx}` });
  ctx.netWidths.set(outNet, sliceW);
  ctx.rangeSplitCache.set(cacheKey, outNet);
  return outNet;
}

/** Parse `(sel == k0) || (sel == k1)` into `{ selExpr, keys }` for multi-input MUX detection */
function parseSelectorEqCondition(
  condRaw: string,
  params: Map<string, number>,
  maxKey = 15,
): { selExpr: string; keys: number[] } | null {
  const cond = stripOuterParens(condRaw);
  // Split top-level `||`
  const terms: string[] = [];
  let remaining = cond;
  while (true) {
    const found = findTopLevelOp(remaining, ['||']);
    if (!found) {
      terms.unshift(remaining.trim());
      break;
    }
    terms.unshift(remaining.slice(found.idx + 2).trim());
    remaining = remaining.slice(0, found.idx).trim();
  }

  let commonSel: string | null = null;
  const keys: number[] = [];
  for (const rawTerm of terms) {
    const term = stripOuterParens(rawTerm);
    const eq = findTopLevelOp(term, ['===', '==']);
    if (!eq) return null;
    const lhs = stripOuterParens(term.slice(0, eq.idx));
    const rhs = stripOuterParens(term.slice(eq.idx + eq.op.length));
    const rhsInt = parseConstInt(rhs, params);
    const lhsInt = parseConstInt(lhs, params);
    let selPart: string;
    let keyVal: number;
    if (rhsInt !== null && lhsInt === null) {
      selPart = lhs;
      keyVal = rhsInt;
    } else if (lhsInt !== null && rhsInt === null) {
      selPart = rhs;
      keyVal = lhsInt;
    } else {
      return null;
    }
    if (keyVal < 0 || keyVal > maxKey) return null;
    if (commonSel === null) commonSel = selPart;
    else if (commonSel !== selPart) return null;
    keys.push(keyVal);
  }
  return commonSel && keys.length > 0 ? { selExpr: commonSel, keys } : null;
}

/**
 * Detect chained equality ternary / `case (addr)` constant lookup tables (2..8-bit addr, 2..16-bit data)
 * and synthesize a SINGLE native `ROM` component with editable HEX memoryData!
 * Leaves 1-bit decoders, signal-valued MUXes, and incomplete X-fallback cases for `tryBuildMultiMux`.
 */
function tryBuildConstantRom(expr: string, ctx: SynthContext, bitWidth: number): string | null {
  if (bitWidth < 2 || bitWidth > 16) return null;

  let cur = expr;
  let selExpr: string | null = null;
  const branchMap = new Map<number, number>();
  let levels = 0;

  while (true) {
    const trimmed = stripOuterParens(cur);
    const tern = findTopLevelTernary(trimmed);
    if (!tern) break;
    const condStr = trimmed.slice(0, tern.qIdx).trim();
    const trueStr = stripOuterParens(trimmed.slice(tern.qIdx + 1, tern.cIdx));
    const falseStr = trimmed.slice(tern.cIdx + 1).trim();

    const parsed = parseSelectorEqCondition(condStr, ctx.params, 255);
    if (!parsed) return null;
    if (selExpr === null) selExpr = parsed.selExpr;
    else if (selExpr !== parsed.selExpr) return null;

    const constVal = parseConstMemValue(trueStr, bitWidth, ctx.params);
    if (constVal === null) return null;

    for (const k of parsed.keys) {
      if (!branchMap.has(k)) branchMap.set(k, constVal);
    }
    levels++;
    cur = falseStr;
  }

  if (!selExpr || levels < 2 || branchMap.size < 2) return null;

  const maxKey = Math.max(...branchMap.keys());
  const fallbackExpr = stripOuterParens(cur);
  const isUndefFallback =
    fallbackExpr === '__case_undef__' ||
    /^'x$/i.test(fallbackExpr) ||
    /^(?:\d+)?'s?b[x_]+$/i.test(fallbackExpr);

  const inferredSelW = inferExprWidth(
    selExpr,
    ctx.netWidths,
    Math.max(2, Math.ceil(Math.log2(maxKey + 1))),
    ctx.params,
  );
  if (inferredSelW < 2 || inferredSelW > MAX_MEM_ADDR_BITS) return null;

  const addrBits = inferredSelW;
  const maxSlots = 1 << addrBits;
  if (maxKey >= maxSlots) return null;

  let allCovered = true;
  for (let i = 0; i < maxSlots; i++) {
    if (!branchMap.has(i)) {
      allCovered = false;
      break;
    }
  }

  let defaultVal = 0;
  if (!allCovered) {
    if (isUndefFallback) return null; // Preserve X output on uncovered slots via MUX
    const parsedDef = parseConstMemValue(fallbackExpr, bitWidth, ctx.params);
    if (parsedDef === null) return null;
    defaultVal = parsedDef;
  }

  const memoryData: number[] = Array.from({ length: maxSlots }, () => 0);
  const distinct = new Set<number>();
  for (let i = 0; i < maxSlots; i++) {
    const v = branchMap.get(i) ?? defaultVal;
    memoryData[i] = v;
    distinct.add(v);
  }
  // Avoid emitting a ROM when every address maps to the exact same constant
  if (distinct.size < 2) return null;

  const selRaw = buildExprGate(selExpr, ctx, addrBits);
  const selCurW = ctx.netWidths.get(selRaw) ?? addrBits;
  const selNet = selCurW < addrBits ? zeroExtendNet(selRaw, selCurW, addrBits, ctx) : selRaw;

  const gid = uid('rom');
  ctx.gates.push({
    id: gid,
    type: 'ROM',
    x: 0,
    y: 0,
    rotation: 0,
    label: `ROM ${maxSlots}x${bitWidth}`,
    props: {
      addrBits,
      dataBits: bitWidth,
      ...encodeMemoryProps(memoryData, getDataBitMask(bitWidth)),
    },
  });
  addNetSink(ctx.netPinMap, selNet, { gateId: gid, pinId: 'addr' });
  const outNet = `__rom_${gid}`;
  addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'dout' });
  ctx.netWidths.set(outNet, bitWidth);
  return outNet;
}

/**
 * Detect chained equality ternary / `case (sel)` / `if-else if` patterns and synthesize
 * a SINGLE multi-input MUX gate (2..16 channels) instead of chained comparators + 2:1 MUXes!
 */
function tryBuildMultiMux(expr: string, ctx: SynthContext, bitWidth: number): string | null {
  let cur = expr;
  let selExpr: string | null = null;
  const branchMap = new Map<number, string>();
  let levels = 0;

  while (true) {
    const trimmed = stripOuterParens(cur);
    const tern = findTopLevelTernary(trimmed);
    if (!tern) break;
    const condStr = trimmed.slice(0, tern.qIdx).trim();
    const trueStr = stripOuterParens(trimmed.slice(tern.qIdx + 1, tern.cIdx));
    const falseStr = trimmed.slice(tern.cIdx + 1).trim();

    const parsed = parseSelectorEqCondition(condStr, ctx.params);
    if (!parsed) return null;
    if (selExpr === null) selExpr = parsed.selExpr;
    else if (selExpr !== parsed.selExpr) return null;

    for (const k of parsed.keys) {
      if (!branchMap.has(k)) branchMap.set(k, trueStr);
    }
    levels++;
    cur = falseStr;
  }

  if (!selExpr || levels < 2 || branchMap.size < 2) return null;

  const fallbackExpr = stripOuterParens(cur);
  const maxKey = Math.max(...branchMap.keys());
  const isUndefFallback =
    fallbackExpr === '__case_undef__' ||
    /^'x$/i.test(fallbackExpr) ||
    /^(?:\d+)?'s?b[x_]+$/i.test(fallbackExpr);

  const inferredSelW = inferExprWidth(
    selExpr,
    ctx.netWidths,
    Math.max(1, Math.ceil(Math.log2(maxKey + (isUndefFallback ? 1 : 2)))),
    ctx.params,
  );
  const selW = Math.max(1, Math.min(4, inferredSelW));
  const maxSlots = Math.min(16, 1 << selW);
  if (maxKey >= maxSlots) return null;

  let channels: number;
  const channelExprs: string[] = [];

  if (isUndefFallback) {
    channels = Math.min(16, Math.max(2, maxKey + 1));
    for (let i = 0; i < channels; i++) {
      channelExprs.push(branchMap.get(i) ?? `${bitWidth}'b${'x'.repeat(bitWidth)}`);
    }
  } else {
    // Check if all 0..maxSlots-1 are already covered -> ignore unreachable fallback
    let allCovered = true;
    for (let i = 0; i < maxSlots; i++) {
      if (!branchMap.has(i)) {
        allCovered = false;
        break;
      }
    }
    channels = maxSlots;
    for (let i = 0; i < channels; i++) {
      channelExprs.push(allCovered ? branchMap.get(i)! : (branchMap.get(i) ?? fallbackExpr));
    }
  }

  const selectBits = Math.max(1, Math.ceil(Math.log2(channels)));
  const selNet = buildExprGate(selExpr, ctx, selectBits);

  // Deduplicate identical channel expressions (e.g. shared default branches) so we don't spawn redundant CONST gates
  const exprToNet = new Map<string, string>();
  const dataNets = channelExprs.map((ce) => {
    const existing = exprToNet.get(ce);
    if (existing) return existing;
    const net = buildExprGate(ce, ctx, bitWidth);
    exprToNet.set(ce, net);
    return net;
  });

  const gid = uid('g');
  ctx.gates.push({
    id: gid,
    type: 'MUX',
    x: 0,
    y: 0,
    rotation: 0,
    label: `${channels}:1 MUX`,
    props: { bitWidth, inputCount: channels, selectBits },
  });
  dataNets.forEach((dn, idx) => {
    addNetSink(ctx.netPinMap, dn, { gateId: gid, pinId: `d${idx}` });
  });
  addNetSink(ctx.netPinMap, selNet, { gateId: gid, pinId: 'sel' });

  const outNet = `__mux_${gid}`;
  addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
  ctx.netWidths.set(outNet, bitWidth);
  return outNet;
}

/** Shared constant CONST gate creator so identical literals (e.g. 1'b0, 1'b1) are deduplicated per module */
function getOrCreateConstNet(
  bitWidth: number,
  val: string,
  label: string,
  ctx: SynthContext,
): string {
  const canonicalBits = toBinString(fromLiteral(val, bitWidth));
  const key = `${bitWidth}:${canonicalBits}`;
  const cached = ctx.constCache.get(key);
  if (cached) return cached;

  const constGateId = uid('g');
  ctx.gates.push({
    id: constGateId,
    type: 'CONST',
    x: 0,
    y: 0,
    rotation: 0,
    label,
    props: { bitWidth, value: val },
  });
  const tempNet = `__const_${constGateId}`;
  addNetDriver(ctx.netPinMap, tempNet, { gateId: constGateId, pinId: 'out' });
  ctx.netWidths.set(tempNet, bitWidth);
  ctx.constCache.set(key, tempNet);
  return tempNet;
}

/** Synthesize boolean/arithmetic/comparison/ternary/concat/slice/shift expression in `assign` or `always` into gates */
function buildExprGate(exprRaw: string, ctx: SynthContext, bitWidth: number, depth = 0): string {
  const expr = stripOuterParens(exprRaw);
  if (!expr) return expr;

  // Safety guards against pathological expression depth, huge expanded strings, or gate explosion
  if (depth > MAX_EXPR_DEPTH || expr.length > MAX_EXPR_LENGTH) {
    warnOnce(
      ctx,
      'expr_limit',
      `[${ctx.modName}] 非常に複雑または長大な式を検出したため、一部を定数 X として安全に省略しました。`,
    );
    return getOrCreateConstNet(bitWidth, `0b${'x'.repeat(bitWidth)}`, `${bitWidth}'bx`, ctx);
  }
  if (ctx.gates.length >= MAX_GATES_PER_MODULE) {
    warnOnce(
      ctx,
      'gate_limit',
      `[${ctx.modName}] 合成ゲート数が上限（${MAX_GATES_PER_MODULE}）に達したため、残りの式を安全に省略しました。`,
    );
    return getOrCreateConstNet(bitWidth, `0b${'x'.repeat(bitWidth)}`, `${bitWidth}'bx`, ctx);
  }

  // Unspecified case fallback -> X constant
  if (expr === '__case_undef__') {
    return getOrCreateConstNet(bitWidth, `0b${'x'.repeat(bitWidth)}`, `${bitWidth}'bx`, ctx);
  }

  // Constant literal like 1'b0, 4'hA, 1'bx, 1'bz, '0, '1, 0, 1, 42
  const parsedLit = parseVerilogLiteral(expr);
  if (parsedLit) {
    const w = parsedLit.width ?? bitWidth;
    const val = parsedLit.fillChar ? `0b${parsedLit.fillChar.repeat(w)}` : parsedLit.value;
    return getOrCreateConstNet(w, val, expr, ctx);
  }

  // Parameter constant identifier or compile-time constant expression (e.g. `RATIO - 1`, `STAGES - 1`, `-17'sd32768`)
  if (/^\w+$/.test(expr) && ctx.params.has(expr) && !ctx.netWidths.has(expr)) {
    const pVal = ctx.params.get(expr)!;
    return getOrCreateConstNet(bitWidth, String(pVal), expr, ctx);
  }
  const evalConst = evalParamExpr(expr, ctx.params);
  if (evalConst !== null && !ctx.netWidths.has(expr)) {
    return getOrCreateConstNet(bitWidth, String(evalConst), String(evalConst), ctx);
  }

  // Reuse already-synthesized identical pure subexpressions (e.g. shared `opcode[3:2] == 2'b11` comparators!)
  const exprCacheKey = `${bitWidth}:${expr.replace(/\s+/g, ' ')}`;
  const cachedExprNet = ctx.exprCache.get(exprCacheKey);
  if (cachedExprNet) return cachedExprNet;
  const memo = (net: string): string => {
    ctx.exprCache.set(exprCacheKey, net);
    return net;
  };

  // Concatenation / Replication `{a, b, ...}` or `{4{a}}`
  if (hasOuterWrappingBraces(expr)) {
    const msbFirst = expandConcatItems(expr, ctx.params);
    if (msbFirst.length > 0) {
      // Detect explicit sign-extension idiom `{{K{sig[W-1]}}, sig}` or `{K{sig}}` -> single BIT_EXT(sign)
      const tailItem = stripOuterParens(msbFirst[msbFirst.length - 1]);
      if (msbFirst.length >= 2 && /^\w+$/.test(tailItem)) {
        const tailW = ctx.netWidths.get(tailItem);
        if (tailW && tailW >= 1) {
          const padCount = msbFirst.length - 1;
          const allSignBits = msbFirst.slice(0, padCount).every((it) => {
            const tr = stripOuterParens(it);
            if (tailW === 1 && tr === tailItem) return true;
            const sl = parseSliceExpr(tr, ctx.params);
            return Boolean(
              sl && sl.base === tailItem && sl.hi === tailW - 1 && sl.lo === tailW - 1,
            );
          });
          if (allSignBits) {
            const outW = tailW + padCount;
            const extId = uid('sext');
            ctx.gates.push({
              id: extId,
              type: 'BIT_EXT',
              x: 0,
              y: 0,
              rotation: 0,
              label: 'SEXT',
              props: { inBitWidth: tailW, outBitWidth: outW, extMode: 'sign' },
            });
            addNetSink(ctx.netPinMap, tailItem, { gateId: extId, pinId: 'in' });
            const outNet = `__sext_${extId}`;
            addNetDriver(ctx.netPinMap, outNet, { gateId: extId, pinId: 'out' });
            ctx.netWidths.set(outNet, outW);
            ctx.signedNets.add(outNet);
            return memo(outNet);
          }
          // Detect explicit zero-extension idiom `{K'd0, sig}` -> single BIT_EXT(zero)
          if (msbFirst.length === 2) {
            const headLit = parseVerilogLiteral(stripOuterParens(msbFirst[0]));
            if (
              headLit &&
              headLit.width &&
              (headLit.fillChar === '0' || headLit.value === '0' || headLit.value === '0b0')
            ) {
              const outW = tailW + headLit.width;
              const extId = uid('zext');
              ctx.gates.push({
                id: extId,
                type: 'BIT_EXT',
                x: 0,
                y: 0,
                rotation: 0,
                label: 'ZEXT',
                props: { inBitWidth: tailW, outBitWidth: outW, extMode: 'zero' },
              });
              addNetSink(ctx.netPinMap, tailItem, { gateId: extId, pinId: 'in' });
              const outNet = `__zext_${extId}`;
              addNetDriver(ctx.netPinMap, outNet, { gateId: extId, pinId: 'out' });
              ctx.netWidths.set(outNet, outW);
              return memo(outNet);
            }
          }
        }
      }

      const lsbFirst = [...msbFirst].reverse();
      const widths = lsbFirst.map((item) => inferExprWidth(item, ctx.netWidths, 1, ctx.params));
      const totalW = widths.reduce((a, b) => a + b, 0);
      const srcNets = lsbFirst.map((item, idx) => buildExprGate(item, ctx, widths[idx], depth + 1));
      if (srcNets.length === 1) return memo(srcNets[0]);

      const splId = uid('cat');
      ctx.gates.push({
        id: splId,
        type: 'SPLITTER',
        x: 0,
        y: 0,
        rotation: 0,
        label: 'CONCAT',
        props: { splitMode: 'merge', splitWidths: widths, bitWidth: totalW },
      });
      srcNets.forEach((sn, idx) => {
        addNetSink(ctx.netPinMap, sn, { gateId: splId, pinId: `b${idx}` });
      });
      const outNet = `__concat_${splId}`;
      addNetDriver(ctx.netPinMap, outNet, { gateId: splId, pinId: 'bus' });
      ctx.netWidths.set(outNet, totalW);
      return memo(outNet);
    }
  }

  // Bit-select or part-select `sig[idx]` / `sig[hi:lo]` / `sig[base +: w]` / `sig[base -: w]` -> synthesize SPLITTER!
  const slice = parseSliceExpr(expr, ctx.params);
  if (slice) {
    if (ctx.params.has(slice.base) && !ctx.netWidths.has(slice.base)) {
      const pVal = ctx.params.get(slice.base)!;
      const w = slice.hi - slice.lo + 1;
      const mask = w >= 32 ? 0xffffffff : (1 << w) - 1;
      const sliced = ((pVal >>> slice.lo) & mask) >>> 0;
      return memo(getOrCreateConstNet(w, String(sliced), String(sliced), ctx));
    }
    return memo(synthesizeSlice(slice.base, slice.hi, slice.lo, ctx));
  }

  // Runtime dynamic-base indexed part-select `sig[shift +: W]` / `sig[shift -: W]` -> SHIFTER (shr) + SPLITTER!
  const dynSlice = parseDynamicIndexedPartSelect(expr, ctx.params);
  if (dynSlice) {
    const baseW = Math.max(ctx.netWidths.get(dynSlice.base) ?? dynSlice.width, dynSlice.width);
    const shiftExpr =
      dynSlice.dir === '+' || dynSlice.width === 1
        ? dynSlice.baseIdxExpr
        : `(${dynSlice.baseIdxExpr}) - ${dynSlice.width - 1}`;
    const shiftedNet = buildExprGate(`(${dynSlice.base}) >> (${shiftExpr})`, ctx, baseW, depth + 1);
    return memo(synthesizeSlice(shiftedNet, dynSlice.width - 1, 0, ctx));
  }

  // Simple net identifier
  if (/^\w+$/.test(expr)) {
    return expr;
  }

  // Function call (only when the call's parentheses wrap the ENTIRE expression, not `$signed(a) < $signed(b)`)
  const fnHeadM = expr.match(/^(\$?[a-zA-Z_]\w*)\s*\(/);
  if (fnHeadM && expr.endsWith(')')) {
    let pDepth = 0;
    let wrapsAll = true;
    for (let k = fnHeadM[0].length - 1; k < expr.length; k++) {
      if (expr[k] === '(') pDepth++;
      else if (expr[k] === ')') {
        pDepth--;
        if (pDepth === 0 && k < expr.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (wrapsAll && pDepth === 0) {
      const fnName = fnHeadM[1];
      const innerArg = expr.slice(fnHeadM[0].length, -1);
      if (fnName === '$signed' || fnName === '$unsigned') {
        const innerW = inferExprWidth(innerArg, ctx.netWidths, bitWidth, ctx.params);
        const innerNet = buildExprGate(innerArg, ctx, innerW, depth + 1);
        const curW = ctx.netWidths.get(innerNet) ?? innerW;
        if (fnName === '$signed' && curW < bitWidth) {
          const extId = uid('sext');
          ctx.gates.push({
            id: extId,
            type: 'BIT_EXT',
            x: 0,
            y: 0,
            rotation: 0,
            label: 'SEXT',
            props: { inBitWidth: curW, outBitWidth: bitWidth, extMode: 'sign' },
          });
          addNetSink(ctx.netPinMap, innerNet, { gateId: extId, pinId: 'in' });
          const outNet = `__sext_${extId}`;
          addNetDriver(ctx.netPinMap, outNet, { gateId: extId, pinId: 'out' });
          ctx.netWidths.set(outNet, bitWidth);
          ctx.signedNets.add(outNet);
          return memo(outNet);
        }
        if (fnName === '$unsigned' && curW < bitWidth) {
          return memo(zeroExtendNet(innerNet, curW, bitWidth, ctx));
        }
        return memo(innerNet);
      }
      warnOnce(
        ctx,
        `fn:${fnName}`,
        `[${ctx.modName}] 関数呼び出し "${fnName}(...)" は論理合成未対応のため定数 X として扱いました。`,
      );
      return memo(getOrCreateConstNet(bitWidth, `0b${'x'.repeat(bitWidth)}`, `${fnName}()`, ctx));
    }
  }

  // 1a. Constant LUT ROM inference (`case (addr)` with compile-time constant entries -> native ROM gate)
  const constRomNet = tryBuildConstantRom(expr, ctx, bitWidth);
  if (constRomNet) return memo(constRomNet);

  // 1b. Multi-input MUX detection (chained `(sel == k) ? ...` or synthesized `case`)
  const multiMuxNet = tryBuildMultiMux(expr, ctx, bitWidth);
  if (multiMuxNet) return memo(multiMuxNet);

  // 1b. Standard 2:1 Ternary MUX / Tri-state Buffer (with clean 1-bit constant boolean simplification)
  const tern = findTopLevelTernary(expr);
  if (tern) {
    const condPart = stripOuterParens(expr.slice(0, tern.qIdx));
    const truePart = stripOuterParens(expr.slice(tern.qIdx + 1, tern.cIdx));
    const falsePart = stripOuterParens(expr.slice(tern.cIdx + 1));

    if (truePart === falsePart) {
      return memo(buildExprGate(truePart, ctx, bitWidth, depth + 1));
    }

    const isZLit = (s: string) => /^(?:\d+)?'s?bz+$|^'z$/i.test(stripOuterParens(s));
    const isBit0Lit = (s: string) => {
      const l = parseVerilogLiteral(stripOuterParens(s));
      return Boolean(
        l && (l.fillChar === '0' || l.value === '0' || l.value === '0b0' || l.value === '0x0'),
      );
    };
    const isBit1Lit = (s: string) => {
      const l = parseVerilogLiteral(stripOuterParens(s));
      return Boolean(
        l && (l.fillChar === '1' || l.value === '1' || l.value === '0b1' || l.value === '0x1'),
      );
    };

    // Simple 1-bit boolean simplifications (dramatically cuts redundant 1'b0/1'b1 MUX chains!)
    if (bitWidth === 1 && !isZLit(truePart) && !isZLit(falsePart)) {
      if (isBit1Lit(truePart) && isBit0Lit(falsePart)) {
        return memo(buildExprGate(condPart, ctx, 1, depth + 1));
      }
      if (isBit0Lit(truePart) && isBit1Lit(falsePart)) {
        return memo(buildExprGate(`~(${condPart})`, ctx, 1, depth + 1));
      }
      if (isBit0Lit(falsePart)) {
        return memo(buildExprGate(`(${condPart}) & (${truePart})`, ctx, 1, depth + 1));
      }
      if (isBit0Lit(truePart)) {
        return memo(buildExprGate(`(~(${condPart})) & (${falsePart})`, ctx, 1, depth + 1));
      }
      if (isBit1Lit(truePart)) {
        return memo(buildExprGate(`(${condPart}) | (${falsePart})`, ctx, 1, depth + 1));
      }
      if (isBit1Lit(falsePart)) {
        return memo(buildExprGate(`(~(${condPart})) | (${truePart})`, ctx, 1, depth + 1));
      }
    }

    // Special case: tri-state buffer idiom `en ? data : 1'bz`
    if (isZLit(falsePart)) {
      const selNet = buildExprGate(condPart, ctx, 1, depth + 1);
      const dataNet = buildExprGate(truePart, ctx, bitWidth, depth + 1);
      const gid = uid('g');
      ctx.gates.push({
        id: gid,
        type: 'TRIBUF',
        x: 0,
        y: 0,
        rotation: 0,
        label: 'TRI',
        props: { bitWidth },
      });
      addNetSink(ctx.netPinMap, dataNet, { gateId: gid, pinId: 'in0' });
      addNetSink(ctx.netPinMap, selNet, { gateId: gid, pinId: 'en' });
      const outNet = `__tri_${gid}`;
      addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
      ctx.netWidths.set(outNet, bitWidth);
      return memo(outNet);
    }
    // Active-low tri-state idiom `en_n ? 1'bz : data`
    if (isZLit(truePart)) {
      const selNet = buildExprGate(condPart, ctx, 1, depth + 1);
      const dataNet = buildExprGate(falsePart, ctx, bitWidth, depth + 1);
      const gid = uid('g');
      ctx.gates.push({
        id: gid,
        type: 'TRIBUF',
        x: 0,
        y: 0,
        rotation: 0,
        label: 'TRI',
        props: { bitWidth, enActiveLow: true },
      });
      addNetSink(ctx.netPinMap, dataNet, { gateId: gid, pinId: 'in0' });
      addNetSink(ctx.netPinMap, selNet, { gateId: gid, pinId: 'en' });
      const outNet = `__tri_${gid}`;
      addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
      ctx.netWidths.set(outNet, bitWidth);
      return memo(outNet);
    }

    const selNet = buildExprGate(condPart, ctx, 1, depth + 1);
    const trueRaw = buildExprGate(truePart, ctx, bitWidth, depth + 1);
    const falseRaw = buildExprGate(falsePart, ctx, bitWidth, depth + 1);
    const trueNet = extendNet(trueRaw, ctx.netWidths.get(trueRaw) ?? bitWidth, bitWidth, ctx);
    const falseNet = extendNet(falseRaw, ctx.netWidths.get(falseRaw) ?? bitWidth, bitWidth, ctx);
    const gid = uid('g');
    ctx.gates.push({
      id: gid,
      type: 'MUX',
      x: 0,
      y: 0,
      rotation: 0,
      label: 'MUX',
      props: { bitWidth, inputCount: 2, selectBits: 1 },
    });
    addNetSink(ctx.netPinMap, falseNet, { gateId: gid, pinId: 'd0' });
    addNetSink(ctx.netPinMap, trueNet, { gateId: gid, pinId: 'd1' });
    addNetSink(ctx.netPinMap, selNet, { gateId: gid, pinId: 'sel' });
    const outNet = `__mux_${gid}`;
    addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
    ctx.netWidths.set(outNet, bitWidth);
    return memo(outNet);
  }

  // 2. Binary operators ordered from lowest to highest Verilog precedence
  const levels: {
    ops: string[];
    kind:
      | GateType
      | 'LAND'
      | 'LOR'
      | 'EQ'
      | 'NEQ'
      | 'LT'
      | 'GT'
      | 'LE'
      | 'GE'
      | 'SUB'
      | 'MUL'
      | 'SHL'
      | 'SHR'
      | 'ASHR'
      | 'UNSUP_ARITH';
  }[] = [
    { ops: ['||'], kind: 'LOR' },
    { ops: ['&&'], kind: 'LAND' },
    { ops: ['~|'], kind: 'NOR' },
    { ops: ['|'], kind: 'OR' },
    { ops: ['~^', '^~'], kind: 'XNOR' },
    { ops: ['^'], kind: 'XOR' },
    { ops: ['~&'], kind: 'NAND' },
    { ops: ['&'], kind: 'AND' },
    { ops: ['===', '=='], kind: 'EQ' },
    { ops: ['!==', '!='], kind: 'NEQ' },
    { ops: ['<='], kind: 'LE' },
    { ops: ['>='], kind: 'GE' },
    { ops: ['<'], kind: 'LT' },
    { ops: ['>'], kind: 'GT' },
    { ops: ['<<<', '<<'], kind: 'SHL' },
    { ops: ['>>>'], kind: 'ASHR' },
    { ops: ['>>'], kind: 'SHR' },
    { ops: ['+'], kind: 'ADDER' },
    { ops: ['-'], kind: 'SUB' },
    { ops: ['*'], kind: 'MUL' },
    { ops: ['/', '%'], kind: 'UNSUP_ARITH' },
  ];

  for (const lvl of levels) {
    const found = findTopLevelOp(expr, lvl.ops);
    if (found && found.idx > 0) {
      const lhsStr = expr.slice(0, found.idx).trim();
      const rhsStr = expr.slice(found.idx + found.op.length).trim();

      if (lvl.kind === 'UNSUP_ARITH') {
        warnOnce(
          ctx,
          `op:${found.op}`,
          `[${ctx.modName}] 演算子 "${found.op}" は論理合成未対応のため、該当出力を定数 X として扱いました。`,
        );
        return memo(
          getOrCreateConstNet(bitWidth, `0b${'x'.repeat(bitWidth)}`, `${bitWidth}'bx`, ctx),
        );
      }

      const isExprSigned = (rawS: string, resolvedNet: string): boolean => {
        const tr = stripOuterParens(rawS);
        if (/^\$unsigned\s*\(/.test(tr)) return false;
        if (/^\$signed\s*\(/.test(tr)) return true;
        return ctx.signedNets.has(resolvedNet);
      };

      if (lvl.kind === 'LAND' || lvl.kind === 'LOR') {
        const leftW = inferExprWidth(lhsStr, ctx.netWidths, 1, ctx.params);
        const rightW = inferExprWidth(rhsStr, ctx.netWidths, 1, ctx.params);
        const leftBool =
          leftW > 1
            ? buildExprGate(`|(${lhsStr})`, ctx, 1, depth + 1)
            : buildExprGate(lhsStr, ctx, 1, depth + 1);
        const rightBool =
          rightW > 1
            ? buildExprGate(`|(${rhsStr})`, ctx, 1, depth + 1)
            : buildExprGate(rhsStr, ctx, 1, depth + 1);
        const gid = uid('g');
        ctx.gates.push({
          id: gid,
          type: lvl.kind === 'LAND' ? 'AND' : 'OR',
          x: 0,
          y: 0,
          rotation: 0,
          label: '',
          props: { bitWidth: 1, inputCount: 2 },
        });
        addNetSink(ctx.netPinMap, leftBool, { gateId: gid, pinId: 'in0' });
        addNetSink(ctx.netPinMap, rightBool, { gateId: gid, pinId: 'in1' });
        const outNet = `__op_${gid}`;
        addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
        ctx.netWidths.set(outNet, 1);
        return memo(outNet);
      }

      if (lvl.kind === 'MUL') {
        const leftW = inferExprWidth(lhsStr, ctx.netWidths, bitWidth, ctx.params);
        const rightW = inferExprWidth(rhsStr, ctx.netWidths, bitWidth, ctx.params);
        const inW = Math.max(1, Math.min(64, Math.max(leftW, rightW)));
        const leftRaw = buildExprGate(lhsStr, ctx, leftW, depth + 1);
        const rightRaw = buildExprGate(rhsStr, ctx, rightW, depth + 1);
        const isSignedLit = (s: string) => {
          const t = stripOuterParens(s);
          return /^-?\d[\d_]*$/.test(t) || /^-?\d[\d_]*'s[bhdo]/i.test(t);
        };
        const leftSigned = isExprSigned(lhsStr, leftRaw);
        const rightSigned = isExprSigned(rhsStr, rightRaw);
        const isSigned =
          (leftSigned && rightSigned) ||
          (leftSigned && isSignedLit(rhsStr)) ||
          (rightSigned && isSignedLit(lhsStr));
        const leftNet = isSigned
          ? extendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? leftW, inW, ctx)
          : zeroExtendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? leftW, inW, ctx);
        const rightNet = isSigned
          ? extendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? rightW, inW, ctx)
          : zeroExtendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? rightW, inW, ctx);
        const gid = uid('mul');
        ctx.gates.push({
          id: gid,
          type: 'MULTIPLIER',
          x: 0,
          y: 0,
          rotation: 0,
          label: '',
          props: { bitWidth: inW, outBitWidth: bitWidth, signed: isSigned || undefined },
        });
        addNetSink(ctx.netPinMap, leftNet, { gateId: gid, pinId: 'a' });
        addNetSink(ctx.netPinMap, rightNet, { gateId: gid, pinId: 'b' });
        const outNet = `__mul_${gid}`;
        addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'p' });
        ctx.netWidths.set(outNet, bitWidth);
        if (isSigned) ctx.signedNets.add(outNet);
        return memo(outNet);
      }

      if (lvl.kind === 'SHL' || lvl.kind === 'SHR' || lvl.kind === 'ASHR') {
        const shiftAmt = parseConstInt(rhsStr, ctx.params);
        if (shiftAmt === null) {
          // Variable shift -> synthesize SHIFTER barrel shifter!
          const lhsW = inferExprWidth(lhsStr, ctx.netWidths, bitWidth, ctx.params);
          const lhsRaw = buildExprGate(lhsStr, ctx, lhsW, depth + 1);
          const curW = ctx.netWidths.get(lhsRaw) ?? lhsW;
          const isArith = lvl.kind === 'ASHR' && isExprSigned(lhsStr, lhsRaw);
          const lhsNet =
            curW < bitWidth
              ? isArith
                ? extendNet(lhsRaw, curW, bitWidth, ctx)
                : zeroExtendNet(lhsRaw, curW, bitWidth, ctx)
              : curW > bitWidth
                ? synthesizeSlice(lhsRaw, bitWidth - 1, 0, ctx)
                : lhsRaw;
          const shamtW = Math.max(1, Math.ceil(Math.log2(Math.max(2, bitWidth))));
          const rhsW = inferExprWidth(rhsStr, ctx.netWidths, shamtW, ctx.params);
          const rhsRaw = buildExprGate(rhsStr, ctx, rhsW, depth + 1);
          const rhsCurW = ctx.netWidths.get(rhsRaw) ?? rhsW;
          const shamtNet =
            rhsCurW < shamtW
              ? zeroExtendNet(rhsRaw, rhsCurW, shamtW, ctx)
              : rhsCurW > shamtW
                ? synthesizeSlice(rhsRaw, shamtW - 1, 0, ctx)
                : rhsRaw;
          const shiftMode: 'shl' | 'shr' | 'ashr' =
            lvl.kind === 'SHL' ? 'shl' : isArith ? 'ashr' : 'shr';
          const gid = uid('shf');
          ctx.gates.push({
            id: gid,
            type: 'SHIFTER',
            x: 0,
            y: 0,
            rotation: 0,
            label: '',
            props: { bitWidth, shiftMode },
          });
          addNetSink(ctx.netPinMap, lhsNet, { gateId: gid, pinId: 'in' });
          addNetSink(ctx.netPinMap, shamtNet, { gateId: gid, pinId: 'shamt' });
          const outNet = `__shf_${gid}`;
          addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
          ctx.netWidths.set(outNet, bitWidth);
          if (isArith) ctx.signedNets.add(outNet);
          return memo(outNet);
        }
        const lhsW = inferExprWidth(lhsStr, ctx.netWidths, bitWidth, ctx.params);
        const lhsNet = buildExprGate(lhsStr, ctx, lhsW, depth + 1);
        const curW = ctx.netWidths.get(lhsNet) ?? lhsW;
        if (shiftAmt === 0) {
          return memo(curW < bitWidth ? extendNet(lhsNet, curW, bitWidth, ctx) : lhsNet);
        }
        if (lvl.kind === 'SHL') {
          if (shiftAmt >= bitWidth) {
            return memo(getOrCreateConstNet(bitWidth, '0', `${bitWidth}'b0`, ctx));
          }
          const keepW = Math.min(curW, bitWidth - shiftAmt);
          const lowPart = keepW === curW ? lhsNet : synthesizeSlice(lhsNet, keepW - 1, 0, ctx);
          const zeroPad = getOrCreateConstNet(shiftAmt, '0', `${shiftAmt}'b0`, ctx);
          const widths = [shiftAmt, keepW];
          const srcs = [zeroPad, lowPart];
          const remW = bitWidth - shiftAmt - keepW;
          if (remW > 0) {
            widths.push(remW);
            srcs.push(getOrCreateConstNet(remW, '0', `${remW}'b0`, ctx));
          }
          const splId = uid('shl');
          ctx.gates.push({
            id: splId,
            type: 'SPLITTER',
            x: 0,
            y: 0,
            rotation: 0,
            label: `<<${shiftAmt}`,
            props: { splitMode: 'merge', splitWidths: widths, bitWidth },
          });
          srcs.forEach((s, idx) =>
            addNetSink(ctx.netPinMap, s, { gateId: splId, pinId: `b${idx}` }),
          );
          const outNet = `__shl_${splId}`;
          addNetDriver(ctx.netPinMap, outNet, { gateId: splId, pinId: 'bus' });
          ctx.netWidths.set(outNet, bitWidth);
          return memo(outNet);
        }
        // SHR / ASHR
        const isArith = lvl.kind === 'ASHR' && isExprSigned(lhsStr, lhsNet);
        if (shiftAmt >= curW) {
          if (isArith) {
            const signBit = synthesizeSlice(lhsNet, curW - 1, curW - 1, ctx);
            ctx.signedNets.add(signBit);
            return memo(extendNet(signBit, 1, bitWidth, ctx));
          }
          return memo(getOrCreateConstNet(bitWidth, '0', `${bitWidth}'b0`, ctx));
        }
        const shiftedSlice = synthesizeSlice(lhsNet, curW - 1, shiftAmt, ctx);
        const sliceW = curW - shiftAmt;
        if (isArith) ctx.signedNets.add(shiftedSlice);
        const outNet =
          sliceW < bitWidth
            ? isArith
              ? extendNet(shiftedSlice, sliceW, bitWidth, ctx)
              : zeroExtendNet(shiftedSlice, sliceW, bitWidth, ctx)
            : sliceW > bitWidth
              ? synthesizeSlice(shiftedSlice, bitWidth - 1, 0, ctx)
              : shiftedSlice;
        return memo(outNet);
      }

      if (
        lvl.kind === 'EQ' ||
        lvl.kind === 'NEQ' ||
        lvl.kind === 'LT' ||
        lvl.kind === 'GT' ||
        lvl.kind === 'LE' ||
        lvl.kind === 'GE'
      ) {
        const leftW = inferExprWidth(lhsStr, ctx.netWidths, 1, ctx.params);
        const rightW = inferExprWidth(rhsStr, ctx.netWidths, 1, ctx.params);
        const cmpW = Math.max(leftW, rightW);
        // Simplify trivial 1-bit equality checks: `sig == 1'b1` -> `sig`, `sig == 1'b0` -> `~sig`
        if (cmpW === 1 && (lvl.kind === 'EQ' || lvl.kind === 'NEQ')) {
          const rLit = parseVerilogLiteral(stripOuterParens(rhsStr));
          const lLit = parseVerilogLiteral(stripOuterParens(lhsStr));
          const isZero = (l: ReturnType<typeof parseVerilogLiteral>) =>
            Boolean(l && (l.fillChar === '0' || l.value === '0' || l.value === '0b0'));
          const isOne = (l: ReturnType<typeof parseVerilogLiteral>) =>
            Boolean(l && (l.fillChar === '1' || l.value === '1' || l.value === '0b1'));
          if (rLit && (isZero(rLit) || isOne(rLit))) {
            const wantInv = (lvl.kind === 'EQ') === isZero(rLit);
            return memo(buildExprGate(wantInv ? `~(${lhsStr})` : lhsStr, ctx, 1));
          }
          if (lLit && (isZero(lLit) || isOne(lLit))) {
            const wantInv = (lvl.kind === 'EQ') === isZero(lLit);
            return memo(buildExprGate(wantInv ? `~(${rhsStr})` : rhsStr, ctx, 1));
          }
        }
        const leftRaw = buildExprGate(lhsStr, ctx, cmpW);
        const rightRaw = buildExprGate(rhsStr, ctx, cmpW);
        const isSignedLit = (s: string) => {
          const t = stripOuterParens(s);
          return /^-?\d[\d_]*$/.test(t) || /^-?\d[\d_]*'s[bhdo]/i.test(t);
        };
        const leftSigned = isExprSigned(lhsStr, leftRaw);
        const rightSigned = isExprSigned(rhsStr, rightRaw);
        const isSigned =
          lvl.kind !== 'EQ' &&
          lvl.kind !== 'NEQ' &&
          ((leftSigned && rightSigned) ||
            (leftSigned && isSignedLit(rhsStr)) ||
            (rightSigned && isSignedLit(lhsStr)));
        const leftNet = isSigned
          ? extendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? cmpW, cmpW, ctx)
          : zeroExtendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? cmpW, cmpW, ctx);
        const rightNet = isSigned
          ? extendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? cmpW, cmpW, ctx)
          : zeroExtendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? cmpW, cmpW, ctx);
        const cmpId = uid('g');
        ctx.gates.push({
          id: cmpId,
          type: 'COMPARATOR',
          x: 0,
          y: 0,
          rotation: 0,
          label: 'CMP',
          props: { bitWidth: cmpW, signed: isSigned || undefined },
        });
        addNetSink(ctx.netPinMap, leftNet, { gateId: cmpId, pinId: 'a' });
        addNetSink(ctx.netPinMap, rightNet, { gateId: cmpId, pinId: 'b' });

        if (lvl.kind === 'NEQ' || lvl.kind === 'LE' || lvl.kind === 'GE') {
          const basePin = lvl.kind === 'NEQ' ? 'eq' : lvl.kind === 'LE' ? 'gt' : 'lt';
          const rawNet = `__cmp_${basePin}_${cmpId}`;
          const notId = uid('g');
          ctx.gates.push({
            id: notId,
            type: 'NOT',
            x: 0,
            y: 0,
            rotation: 0,
            label: '',
            props: { bitWidth: 1 },
          });
          addNetDriver(ctx.netPinMap, rawNet, { gateId: cmpId, pinId: basePin });
          addNetSink(ctx.netPinMap, rawNet, { gateId: notId, pinId: 'in0' });
          const outNet = `__cmp_inv_${notId}`;
          addNetDriver(ctx.netPinMap, outNet, { gateId: notId, pinId: 'out' });
          ctx.netWidths.set(outNet, 1);
          return memo(outNet);
        }

        const pinId = lvl.kind === 'EQ' ? 'eq' : lvl.kind === 'LT' ? 'lt' : 'gt';
        const outNet = `__cmp_${cmpId}_${pinId}`;
        addNetDriver(ctx.netPinMap, outNet, { gateId: cmpId, pinId });
        ctx.netWidths.set(outNet, 1);
        return memo(outNet);
      }

      if (lvl.kind === 'SUB') {
        // Direct SUBTRACTOR gate (A - B)
        const leftRaw = buildExprGate(lhsStr, ctx, bitWidth);
        const leftNet = extendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? bitWidth, bitWidth, ctx);
        const rightRaw = buildExprGate(rhsStr, ctx, bitWidth);
        const rightNet = extendNet(
          rightRaw,
          ctx.netWidths.get(rightRaw) ?? bitWidth,
          bitWidth,
          ctx,
        );
        const gid = uid('sub');
        ctx.gates.push({
          id: gid,
          type: 'SUBTRACTOR',
          x: 0,
          y: 0,
          rotation: 0,
          label: '',
          props: { bitWidth, hasBorrowIn: false },
        });
        addNetSink(ctx.netPinMap, leftNet, { gateId: gid, pinId: 'a' });
        addNetSink(ctx.netPinMap, rightNet, { gateId: gid, pinId: 'b' });
        const outNet = `__sub_${gid}`;
        addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'd' });
        ctx.netWidths.set(outNet, bitWidth);
        if (ctx.signedNets.has(leftRaw) && ctx.signedNets.has(rightRaw)) {
          ctx.signedNets.add(outNet);
        }
        return memo(outNet);
      }

      if (lvl.kind === 'ADDER') {
        const leftW = inferExprWidth(lhsStr, ctx.netWidths, bitWidth, ctx.params);
        const rightW = inferExprWidth(rhsStr, ctx.netWidths, bitWidth, ctx.params);
        const opW = Math.max(leftW, rightW);
        const isSignedLit = (s: string) => {
          const t = stripOuterParens(s);
          return /^-?\d[\d_]*$/.test(t) || /^-?\d[\d_]*'s[bhdo]/i.test(t);
        };
        const rawLeftProbe = stripOuterParens(lhsStr);
        const rawRightProbe = stripOuterParens(rhsStr);
        const likelySigned =
          (isExprSigned(rawLeftProbe, rawLeftProbe) &&
            (isExprSigned(rawRightProbe, rawRightProbe) || isSignedLit(rawRightProbe))) ||
          (isExprSigned(rawRightProbe, rawRightProbe) && isSignedLit(rawLeftProbe));

        // Carry-capturing addition idiom (unsigned): e.g. `logic [4:0] sum = a[3:0] + b[3:0];`
        // Synthesize an `opW`-bit carryless ADDER (or 1-bit HALF_ADDER) and merge `{cout, s}` into `bitWidth` bits!
        if (bitWidth === opW + 1 && opW >= 1 && !likelySigned) {
          const leftRaw = buildExprGate(lhsStr, ctx, opW);
          const rightRaw = buildExprGate(rhsStr, ctx, opW);
          const leftNet = zeroExtendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? opW, opW, ctx);
          const rightNet = zeroExtendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? opW, opW, ctx);
          const gid = uid('g');
          const gateType: GateType = opW === 1 ? 'HALF_ADDER' : 'ADDER';
          ctx.gates.push({
            id: gid,
            type: gateType,
            x: 0,
            y: 0,
            rotation: 0,
            label: '',
            props: gateType === 'ADDER' ? { bitWidth: opW, hasCarryIn: false } : { bitWidth: 1 },
          });
          addNetSink(ctx.netPinMap, leftNet, { gateId: gid, pinId: 'a' });
          addNetSink(ctx.netPinMap, rightNet, { gateId: gid, pinId: 'b' });
          const sumNet = `__add_s_${gid}`;
          const coutNet = `__add_c_${gid}`;
          addNetDriver(ctx.netPinMap, sumNet, { gateId: gid, pinId: 's' });
          addNetDriver(ctx.netPinMap, coutNet, {
            gateId: gid,
            pinId: gateType === 'HALF_ADDER' ? 'c' : 'cout',
          });
          ctx.netWidths.set(sumNet, opW);
          ctx.netWidths.set(coutNet, 1);

          const splId = uid('cat');
          ctx.gates.push({
            id: splId,
            type: 'SPLITTER',
            x: 0,
            y: 0,
            rotation: 0,
            label: 'CONCAT',
            props: { splitMode: 'merge', splitWidths: [opW, 1], bitWidth },
          });
          addNetSink(ctx.netPinMap, sumNet, { gateId: splId, pinId: 'b0' });
          addNetSink(ctx.netPinMap, coutNet, { gateId: splId, pinId: 'b1' });
          const outNet = `__op_${gid}`;
          addNetDriver(ctx.netPinMap, outNet, { gateId: splId, pinId: 'bus' });
          ctx.netWidths.set(outNet, bitWidth);
          return outNet;
        }

        const leftRaw = buildExprGate(lhsStr, ctx, leftW < bitWidth ? leftW : bitWidth);
        const rightRaw = buildExprGate(rhsStr, ctx, rightW < bitWidth ? rightW : bitWidth);
        const leftSigned = isExprSigned(lhsStr, leftRaw);
        const rightSigned = isExprSigned(rhsStr, rightRaw);
        const isSignedAdd =
          (leftSigned && rightSigned) ||
          (leftSigned && isSignedLit(rhsStr)) ||
          (rightSigned && isSignedLit(lhsStr));
        const leftNet = isSignedAdd
          ? extendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? leftW, bitWidth, ctx)
          : zeroExtendNet(leftRaw, ctx.netWidths.get(leftRaw) ?? leftW, bitWidth, ctx);
        const rightNet = isSignedAdd
          ? extendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? rightW, bitWidth, ctx)
          : zeroExtendNet(rightRaw, ctx.netWidths.get(rightRaw) ?? rightW, bitWidth, ctx);
        const gid = uid('g');
        const gateType: GateType = bitWidth === 1 ? 'HALF_ADDER' : 'ADDER';
        ctx.gates.push({
          id: gid,
          type: gateType,
          x: 0,
          y: 0,
          rotation: 0,
          label: '',
          props: gateType === 'ADDER' ? { bitWidth, hasCarryIn: false } : { bitWidth: 1 },
        });
        addNetSink(ctx.netPinMap, leftNet, { gateId: gid, pinId: 'a' });
        addNetSink(ctx.netPinMap, rightNet, { gateId: gid, pinId: 'b' });
        const outNet = `__op_${gid}`;
        addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 's' });
        ctx.netWidths.set(outNet, bitWidth);
        if (isSignedAdd) ctx.signedNets.add(outNet);
        return outNet;
      }

      const leftNet = buildExprGate(lhsStr, ctx, bitWidth);
      const rightNet = buildExprGate(rhsStr, ctx, bitWidth);
      const gid = uid('g');
      ctx.gates.push({
        id: gid,
        type: lvl.kind,
        x: 0,
        y: 0,
        rotation: 0,
        label: '',
        props: { bitWidth, inputCount: 2 },
      });
      addNetSink(ctx.netPinMap, leftNet, { gateId: gid, pinId: 'in0' });
      addNetSink(ctx.netPinMap, rightNet, { gateId: gid, pinId: 'in1' });
      const outNet = `__op_${gid}`;
      addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
      ctx.netWidths.set(outNet, bitWidth);
      return memo(outNet);
    }
  }

  // 3a. Unary reduction operators: ~&, ~|, ~^, ^~, &, |, ^
  const redMatch = expr.match(/^(~&|~\||~\^|\^~|&|\||\^)\s*([\s\S]+)$/);
  if (redMatch) {
    const op = redMatch[1];
    const operandStr = redMatch[2].trim();
    const opW = inferExprWidth(operandStr, ctx.netWidths, 1, ctx.params);
    const opNet = buildExprGate(operandStr, ctx, opW);
    const reduceOpMap: Record<string, 'and' | 'or' | 'xor' | 'nand' | 'nor' | 'xnor'> = {
      '&': 'and',
      '|': 'or',
      '^': 'xor',
      '~&': 'nand',
      '~|': 'nor',
      '~^': 'xnor',
      '^~': 'xnor',
    };
    const isNeg = op.startsWith('~') || op === '^~';
    if (opW <= 1) {
      if (!isNeg) return memo(opNet);
      const notId = uid('g');
      ctx.gates.push({
        id: notId,
        type: 'NOT',
        x: 0,
        y: 0,
        rotation: 0,
        label: '',
        props: { bitWidth: 1 },
      });
      addNetSink(ctx.netPinMap, opNet, { gateId: notId, pinId: 'in0' });
      const outNet = `__red_${notId}`;
      addNetDriver(ctx.netPinMap, outNet, { gateId: notId, pinId: 'out' });
      ctx.netWidths.set(outNet, 1);
      return memo(outNet);
    }
    const gid = uid('red');
    ctx.gates.push({
      id: gid,
      type: 'REDUCE',
      x: 0,
      y: 0,
      rotation: 0,
      label: '',
      props: { bitWidth: opW, reduceOp: reduceOpMap[op] },
    });
    addNetSink(ctx.netPinMap, opNet, { gateId: gid, pinId: 'in0' });
    const outNet = `__red_${gid}`;
    addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
    ctx.netWidths.set(outNet, 1);
    return memo(outNet);
  }

  // 3b. Unary NOT (~ or !) or Unary minus (-expr)
  if (expr.startsWith('-')) {
    const innerStr = expr.slice(1).trim();
    if (innerStr) {
      return memo(buildExprGate(`0 - (${innerStr})`, ctx, bitWidth, depth + 1));
    }
  }
  if (expr.startsWith('~') || expr.startsWith('!')) {
    const innerStr = expr.slice(1).trim();
    const isLogicalNot = expr.startsWith('!');
    const innerW = isLogicalNot ? inferExprWidth(innerStr, ctx.netWidths, 1, ctx.params) : bitWidth;
    if (isLogicalNot && innerW > 1) {
      // Logical !bus is equivalent to reduction NOR `~|bus`
      return memo(buildExprGate(`~|(${innerStr})`, ctx, 1, depth + 1));
    }
    const innerNet = buildExprGate(innerStr, ctx, bitWidth, depth + 1);
    const gid = uid('g');
    ctx.gates.push({
      id: gid,
      type: 'NOT',
      x: 0,
      y: 0,
      rotation: 0,
      label: '',
      props: { bitWidth },
    });
    addNetSink(ctx.netPinMap, innerNet, { gateId: gid, pinId: 'in0' });
    const outNet = `__not_${gid}`;
    addNetDriver(ctx.netPinMap, outNet, { gateId: gid, pinId: 'out' });
    ctx.netWidths.set(outNet, bitWidth);
    return memo(outNet);
  }

  return expr;
}

/** Zero-extend a narrower net to `targetW` bits using a single BIT_EXT (zero) block */
function zeroExtendNet(net: string, curW: number, targetW: number, ctx: SynthContext): string {
  if (curW >= targetW || curW <= 0) return net;
  const cacheKey = `__zext__:${net}:${curW}:${targetW}`;
  const cached = ctx.exprCache.get(cacheKey);
  if (cached) return cached;

  const extId = uid('zext');
  ctx.gates.push({
    id: extId,
    type: 'BIT_EXT',
    x: 0,
    y: 0,
    rotation: 0,
    label: 'ZEXT',
    props: { inBitWidth: curW, outBitWidth: targetW, extMode: 'zero' },
  });
  addNetSink(ctx.netPinMap, net, { gateId: extId, pinId: 'in' });
  const outNet = `__zext_${extId}`;
  addNetDriver(ctx.netPinMap, outNet, { gateId: extId, pinId: 'out' });
  ctx.netWidths.set(outNet, targetW);
  ctx.exprCache.set(cacheKey, outNet);
  return outNet;
}

/** Sign-extend (for `signed` nets) or zero-extend a narrower net to `targetW` bits via a single BIT_EXT block */
function extendNet(net: string, curW: number, targetW: number, ctx: SynthContext): string {
  if (curW >= targetW || curW <= 0) return net;
  if (!ctx.signedNets.has(net)) {
    return zeroExtendNet(net, curW, targetW, ctx);
  }
  const cacheKey = `__sext__:${net}:${curW}:${targetW}`;
  const cached = ctx.exprCache.get(cacheKey);
  if (cached) return cached;

  const extId = uid('sext');
  ctx.gates.push({
    id: extId,
    type: 'BIT_EXT',
    x: 0,
    y: 0,
    rotation: 0,
    label: 'SEXT',
    props: { inBitWidth: curW, outBitWidth: targetW, extMode: 'sign' },
  });
  addNetSink(ctx.netPinMap, net, { gateId: extId, pinId: 'in' });
  const outNet = `__sext_${extId}`;
  addNetDriver(ctx.netPinMap, outNet, { gateId: extId, pinId: 'out' });
  ctx.netWidths.set(outNet, targetW);
  ctx.signedNets.add(outNet);
  ctx.exprCache.set(cacheKey, outNet);
  return outNet;
}

/** Synthesize `{cout, sum} = a + b` or `{cout, sum} = a + b + cin` directly into an ADDER gate */
function tryBuildConcatAdderAssign(
  lhs: string,
  rhs: string,
  ctx: SynthContext,
  sumWidth: number,
): boolean {
  const lhsMatch = lhs.match(/^\{\s*(\w+)\s*,\s*(\w+)\s*\}$/);
  if (!lhsMatch) return false;
  const coutNet = lhsMatch[1];
  const sumNet = lhsMatch[2];

  const terms = splitTopLevel(rhs, '+')
    .map((s) => s.trim())
    .filter(Boolean);
  if (terms.length < 2 || terms.length > 3) return false;

  const rawAW = inferExprWidth(terms[0], ctx.netWidths, sumWidth, ctx.params);
  const rawBW = inferExprWidth(terms[1], ctx.netWidths, sumWidth, ctx.params);
  const aBuildW = Math.min(rawAW, sumWidth);
  const bBuildW = Math.min(rawBW, sumWidth);
  const aRawNet = buildExprGate(terms[0], ctx, aBuildW);
  const bRawNet = buildExprGate(terms[1], ctx, bBuildW);
  const aNet = zeroExtendNet(aRawNet, ctx.netWidths.get(aRawNet) ?? aBuildW, sumWidth, ctx);
  const bNet = zeroExtendNet(bRawNet, ctx.netWidths.get(bRawNet) ?? bBuildW, sumWidth, ctx);
  const cinNet = terms[2] ? buildExprGate(terms[2], ctx, 1) : null;

  const gid = uid('g');
  const gateType: GateType = sumWidth === 1 ? (cinNet ? 'FULL_ADDER' : 'HALF_ADDER') : 'ADDER';
  ctx.gates.push({
    id: gid,
    type: gateType,
    x: 0,
    y: 0,
    rotation: 0,
    label: gateType,
    props:
      gateType === 'ADDER'
        ? { bitWidth: sumWidth, hasCarryIn: Boolean(cinNet) }
        : { bitWidth: sumWidth },
  });

  addNetSink(ctx.netPinMap, aNet, { gateId: gid, pinId: 'a' });
  addNetSink(ctx.netPinMap, bNet, { gateId: gid, pinId: 'b' });
  if (cinNet && gateType !== 'HALF_ADDER') {
    addNetSink(ctx.netPinMap, cinNet, { gateId: gid, pinId: 'cin' });
  }
  addNetDriver(ctx.netPinMap, sumNet, { gateId: gid, pinId: 's' });
  addNetDriver(ctx.netPinMap, coutNet, {
    gateId: gid,
    pinId: gateType === 'HALF_ADDER' ? 'c' : 'cout',
  });
  return true;
}

const GLOBAL_RAIL_NET_RE =
  /^(?:clk|clock|pclk|hclk|aclk|sclk|rst|rst_n|reset|reset_n|aresetn|nreset|clr|clear|en|ce)(?:_\w+)?$/i;

function isGlobalDistributionNet(
  netName: string,
  entry: NetEntry,
  gateById: Map<string, GateInstance>,
): boolean {
  if (entry.sinks.length < 2) return false;
  if (GLOBAL_RAIL_NET_RE.test(netName)) return true;
  // A MODULE_IN fanning out to 3+ SUBCIRCUIT blocks acts as a global top-rail bus (e.g. clk/rst/global en)
  if (
    entry.sinks.length >= 3 &&
    entry.drivers.some((d) => gateById.get(d.gateId)?.type === 'MODULE_IN') &&
    entry.sinks.filter((s) => gateById.get(s.gateId)?.type === 'SUBCIRCUIT').length >= 3
  ) {
    return true;
  }
  return false;
}

/**
 * Compact contiguous unused outputs of `split`-mode SPLITTER gates into single combined chunks.
 * Example: extracting only MSB bit[15] of a 16-bit signal turns [1,1,...,1] (16 pins) into [15, 1] (2 pins),
 * and extracting bits [2] and [6] of an 8-bit signal turns [1,...,1] into [2, 1, 3, 1, 1].
 */
function compactUnusedSplitterOutputs(
  gates: GateInstance[],
  netPinMap: Map<string, NetEntry>,
): void {
  const usedPinsByGate = new Map<string, Set<string>>();
  const markUsed = (gateId: string, pinId: string) => {
    let set = usedPinsByGate.get(gateId);
    if (!set) {
      set = new Set();
      usedPinsByGate.set(gateId, set);
    }
    set.add(pinId);
  };

  for (const entry of netPinMap.values()) {
    const active = entry.sinks.length > 0 || entry.drivers.length >= 2;
    if (active) {
      for (const drv of entry.drivers) markUsed(drv.gateId, drv.pinId);
    }
    for (const sink of entry.sinks) markUsed(sink.gateId, sink.pinId);
  }

  for (const g of gates) {
    if (g.type !== 'SPLITTER' || (g.props.splitMode ?? 'split') !== 'split') continue;
    const widths = g.props.splitWidths;
    if (!widths || widths.length <= 1) continue;

    const usedPins = usedPinsByGate.get(g.id) ?? new Set<string>();
    const nextWidths: number[] = [];
    const oldIdxToNewIdx = new Map<number, number>();
    let unusedAcc = 0;

    for (let i = 0; i < widths.length; i++) {
      const w = widths[i];
      if (usedPins.has(`b${i}`)) {
        if (unusedAcc > 0) {
          nextWidths.push(unusedAcc);
          unusedAcc = 0;
        }
        oldIdxToNewIdx.set(i, nextWidths.length);
        nextWidths.push(w);
      } else {
        unusedAcc += w;
      }
    }
    if (unusedAcc > 0) {
      nextWidths.push(unusedAcc);
    }

    if (nextWidths.length === widths.length) continue;

    g.props.splitWidths = nextWidths;

    // Remap all netPinMap driver/sink pinIds for this compacted splitter (output pins `b0`, `b1`, ... ONLY, never `bus`!)
    const isBitOutPin = (pinId: string) => /^b\d+$/.test(pinId);
    for (const entry of netPinMap.values()) {
      entry.drivers = entry.drivers
        .map((ref) => {
          if (ref.gateId !== g.id || !isBitOutPin(ref.pinId)) return ref;
          const oldIdx = Number(ref.pinId.slice(1));
          const newIdx = oldIdxToNewIdx.get(oldIdx);
          if (newIdx === undefined) return null;
          return newIdx === oldIdx ? ref : { gateId: ref.gateId, pinId: `b${newIdx}` };
        })
        .filter((ref): ref is PinRef => ref !== null);
      entry.sinks = entry.sinks
        .map((ref) => {
          if (ref.gateId !== g.id || !isBitOutPin(ref.pinId)) return ref;
          const oldIdx = Number(ref.pinId.slice(1));
          const newIdx = oldIdxToNewIdx.get(oldIdx);
          if (newIdx === undefined) return null;
          return newIdx === oldIdx ? ref : { gateId: ref.gateId, pinId: `b${newIdx}` };
        })
        .filter((ref): ref is PinRef => ref !== null);
    }
  }
}

/**
 * Sugiyama-style topological layered auto-layout with DFS cycle breaking (handles CPU-like
 * SUBCIRCUIT feedback loops cleanly!), global clock/reset separation, and 2-pass IO alignment.
 * Guarantees ZERO overlapping components and clean corridors for feedback & global rails!
 */
function autoLayoutGates(
  gates: GateInstance[],
  netPinMap: Map<string, NetEntry>,
  project: ProjectDocument,
): void {
  if (gates.length === 0) return;

  const gateById = new Map(gates.map((g) => [g.id, g]));
  const rawSuccs = new Map<string, Set<string>>();
  const dataPreds = new Map<string, Set<string>>();
  const dataSuccs = new Map<string, Set<string>>();
  const globalSourceGateIds = new Set<string>();

  for (const g of gates) {
    rawSuccs.set(g.id, new Set());
    dataPreds.set(g.id, new Set());
    dataSuccs.set(g.id, new Set());
  }

  // 1. Build directed dataflow graph (excluding high-fanout global clk/rst nets from distorting layering)
  for (const [netName, entry] of netPinMap.entries()) {
    const isGlobal = isGlobalDistributionNet(netName, entry, gateById);
    if (isGlobal) {
      for (const d of entry.drivers) globalSourceGateIds.add(d.gateId);
      continue;
    }

    if (entry.drivers.length > 0 && entry.sinks.length > 0) {
      for (const drv of entry.drivers) {
        const srcId = drv.gateId;
        for (const sink of entry.sinks) {
          const dstId = sink.gateId;
          if (srcId === dstId) continue;
          rawSuccs.get(srcId)?.add(dstId);
        }
      }
    } else {
      // Passive / stub-to-stub net with >=2 endpoints all classified as sinks or all drivers
      const eps = entry.drivers.length >= 2 ? entry.drivers : entry.sinks;
      if (eps.length >= 2) {
        const srcId = eps[0].gateId;
        for (let k = 1; k < eps.length; k++) {
          const dstId = eps[k].gateId;
          if (srcId !== dstId) {
            rawSuccs.get(srcId)?.add(dstId);
          }
        }
      }
    }
  }

  // 2. DFS feedback-arc breaker so cyclic SUBCIRCUIT graphs (e.g. CPU PC -> IF -> ID -> EX -> MEM -> PC)
  //    produce a clean compact DAG instead of exploding into 24 columns!
  const visitState = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=on-stack, 2=done
  const dfsOrder: GateInstance[] = [
    ...gates.filter((g) => g.type === 'MODULE_IN' || g.type === 'CONST'),
    ...gates.filter(
      (g) =>
        g.type !== 'MODULE_IN' &&
        g.type !== 'CONST' &&
        g.type !== 'MODULE_OUT' &&
        g.type !== 'MODULE_INOUT',
    ),
    ...gates.filter((g) => g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT'),
  ];

  const dfs = (u: string) => {
    visitState.set(u, 1);
    for (const v of rawSuccs.get(u) ?? []) {
      const st = visitState.get(v) ?? 0;
      if (st === 1) {
        // Back-edge (cycle / right-to-left feedback loop) -> exclude from forward layering!
        continue;
      }
      dataPreds.get(v)?.add(u);
      dataSuccs.get(u)?.add(v);
      if (st === 0) dfs(v);
    }
    visitState.set(u, 2);
  };
  for (const g of dfsOrder) {
    if ((visitState.get(g.id) ?? 0) === 0) dfs(g.id);
  }

  // 3. Assign topological layers on the acyclic forward DAG
  const layer = new Map<string, number>();
  for (const g of gates) {
    if (g.type === 'MODULE_IN' || g.type === 'CONST') layer.set(g.id, 0);
    else layer.set(g.id, 1);
  }

  // Lightweight forward ordering constraints from non-IO global generators (e.g. NOT(rst) -> clk_wiz -> clock-only blocks)
  // so generated clock/reset blocks sit strictly to the left of sinks that have no earlier data predecessors.
  const globalOrderPreds = new Map<string, Set<string>>();
  for (const [netName, entry] of netPinMap.entries()) {
    if (!isGlobalDistributionNet(netName, entry, gateById)) continue;
    for (const drv of entry.drivers) {
      const dg = gateById.get(drv.gateId);
      if (!dg || dg.type === 'MODULE_IN' || dg.type === 'CONST') continue;
      for (const sink of entry.sinks) {
        if (sink.gateId === drv.gateId) continue;
        const sg = gateById.get(sink.gateId);
        if (
          !sg ||
          sg.type === 'MODULE_IN' ||
          sg.type === 'CONST' ||
          sg.type === 'MODULE_OUT' ||
          sg.type === 'MODULE_INOUT'
        ) {
          continue;
        }
        const sinkHasDataPred = (dataPreds.get(sink.gateId)?.size ?? 0) > 0;
        if (globalSourceGateIds.has(sink.gateId) || !sinkHasDataPred) {
          // Guard against reversing an existing forward data path
          if (!dataSuccs.get(sink.gateId)?.has(drv.gateId)) {
            let set = globalOrderPreds.get(sink.gateId);
            if (!set) {
              set = new Set();
              globalOrderPreds.set(sink.gateId, set);
            }
            set.add(drv.gateId);
          }
        }
      }
    }
  }

  const maxRelax = Math.min(gates.length + 2, 36);
  for (let pass = 0; pass < maxRelax; pass++) {
    let changed = false;
    for (const g of gates) {
      if (
        g.type === 'MODULE_IN' ||
        g.type === 'CONST' ||
        g.type === 'MODULE_OUT' ||
        g.type === 'MODULE_INOUT'
      ) {
        continue;
      }
      let best = 1;
      for (const p of dataPreds.get(g.id) ?? []) {
        best = Math.max(best, (layer.get(p) ?? 0) + 1);
      }
      for (const p of globalOrderPreds.get(g.id) ?? []) {
        best = Math.max(best, (layer.get(p) ?? 0) + 1);
      }
      if (best > (layer.get(g.id) ?? 1)) {
        layer.set(g.id, best);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Place all MODULE_OUT and MODULE_INOUT cleanly in the rightmost column
  let maxInternalLayer = 0;
  for (const g of gates) {
    if (g.type !== 'MODULE_OUT' && g.type !== 'MODULE_INOUT') {
      maxInternalLayer = Math.max(maxInternalLayer, layer.get(g.id) ?? 0);
    }
  }
  const outLayer = maxInternalLayer + 1;
  for (const g of gates) {
    if (g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT') layer.set(g.id, outLayer);
  }

  // 3b. Right-pull (ALAP) pass for output-driving components:
  // Components feeding MODULE_OUT (especially those with many or exclusive MODULE_OUT connections)
  // are placed right next to MODULE_OUT (`outLayer - 1`) on the right side of the canvas!
  if (outLayer >= 3) {
    const outDirectCount = new Map<string, number>();
    const nonOutDirectCount = new Map<string, number>();
    for (const [netName, entry] of netPinMap.entries()) {
      // Exclude global clock/reset nets so high-fanout clocks don't distort output-proximity scoring
      if (isGlobalDistributionNet(netName, entry, gateById)) continue;
      let outSinks = 0;
      let otherSinks = 0;
      for (const s of entry.sinks) {
        const sg = gateById.get(s.gateId);
        if (!sg) continue;
        if (sg.type === 'MODULE_OUT' || sg.type === 'MODULE_INOUT') outSinks++;
        else otherSinks++;
      }
      if (outSinks === 0 && otherSinks === 0) continue;
      for (const d of entry.drivers) {
        if (outSinks > 0) {
          outDirectCount.set(d.gateId, (outDirectCount.get(d.gateId) ?? 0) + outSinks);
        }
        if (otherSinks > 0) {
          nonOutDirectCount.set(d.gateId, (nonOutDirectCount.get(d.gateId) ?? 0) + otherSinks);
        }
      }
    }

    // Pass 1: Move components whose outputs predominantly or exclusively drive MODULE_OUT to `outLayer - 1`
    for (const g of gates) {
      if (
        g.type === 'MODULE_IN' ||
        g.type === 'CONST' ||
        g.type === 'MODULE_OUT' ||
        g.type === 'MODULE_INOUT'
      ) {
        continue;
      }
      const outCnt = outDirectCount.get(g.id) ?? 0;
      if (outCnt === 0) continue;
      const succs = dataSuccs.get(g.id);
      let minInternalSuccLayer = outLayer;
      let internalSuccCnt = 0;
      if (succs) {
        for (const sid of succs) {
          const st = gateById.get(sid)?.type;
          if (st === 'MODULE_OUT' || st === 'MODULE_INOUT') continue;
          internalSuccCnt++;
          minInternalSuccLayer = Math.min(minInternalSuccLayer, layer.get(sid) ?? outLayer);
        }
      }
      const curL = layer.get(g.id) ?? 1;
      const otherCnt = Math.max(internalSuccCnt, nonOutDirectCount.get(g.id) ?? 0);
      if (internalSuccCnt === 0) {
        // Feeds only MODULE_OUT -> pull directly adjacent to MODULE_OUT!
        layer.set(g.id, outLayer - 1);
      } else if (outCnt > otherCnt) {
        // Predominantly feeds MODULE_OUT (more OUT pins than internal fanout) -> prioritize proximity to OUT!
        layer.set(g.id, outLayer - 1);
      } else if (minInternalSuccLayer - 1 > curL) {
        // Otherwise pull as far right as possible without reversing forward edges
        layer.set(g.id, minInternalSuccLayer - 1);
      }
    }

    // Pass 2: Pull immediate upstream gates that only feed right-pulled gates closer to their consumers (clean ALAP)
    for (let pass = 0; pass < 3; pass++) {
      let shifted = false;
      for (const g of gates) {
        if (
          g.type === 'MODULE_IN' ||
          g.type === 'CONST' ||
          g.type === 'MODULE_OUT' ||
          g.type === 'MODULE_INOUT' ||
          globalSourceGateIds.has(g.id)
        ) {
          continue;
        }
        const succs = dataSuccs.get(g.id);
        if (!succs || succs.size === 0) continue;
        let minSuccLayer = Infinity;
        for (const sid of succs) {
          minSuccLayer = Math.min(minSuccLayer, layer.get(sid) ?? outLayer);
        }
        const curL = layer.get(g.id) ?? 1;
        if (Number.isFinite(minSuccLayer) && minSuccLayer - 1 > curL && minSuccLayer < outLayer) {
          layer.set(g.id, minSuccLayer - 1);
          shifted = true;
        }
      }
      if (!shifted) break;
    }
  }

  // Group gates into columns
  const cols = new Map<number, GateInstance[]>();
  for (const g of gates) {
    const l = layer.get(g.id) ?? 0;
    let arr = cols.get(l);
    if (!arr) {
      arr = [];
      cols.set(l, arr);
    }
    arr.push(g);
  }

  const sortedLayers = [...cols.keys()].sort((a, b) => a - b);

  // Measure column widths & heights with generous vertical breathing room (GAP_Y = 80)
  const GAP_Y = 80;
  const START_X = 120;
  const START_Y = 140;

  const colMaxW = new Map<number, number>();
  const colTotalH = new Map<number, number>();
  for (const l of sortedLayers) {
    const list = cols.get(l)!;
    let maxW = 0;
    let totalH = 0;
    for (let i = 0; i < list.length; i++) {
      const sz = getGateSize(list[i], project);
      maxW = Math.max(maxW, sz.width);
      totalH += sz.height + (i > 0 ? GAP_Y : 0);
    }
    colMaxW.set(l, maxW);
    colTotalH.set(l, totalH);
  }

  // Count how many DISTINCT data nets actually start/end across the vertical gap immediately right of each layer l
  // (wires of the same net share a single vertical trunk, and horizontal pass-throughs use GAP_Y tracks!)
  const crossingNetsRightOf = new Map<number, Set<string>>();
  const markCrossingNet = (cl: number, key: string) => {
    let set = crossingNetsRightOf.get(cl);
    if (!set) {
      set = new Set();
      crossingNetsRightOf.set(cl, set);
    }
    set.add(key);
  };
  for (const [netName, entry] of netPinMap.entries()) {
    if (isGlobalDistributionNet(netName, entry, gateById)) continue;
    if (entry.drivers.length === 0 || entry.sinks.length === 0) continue;
    for (const drv of entry.drivers) {
      const lSrc = layer.get(drv.gateId) ?? 0;
      for (const sink of entry.sinks) {
        const lDst = layer.get(sink.gateId) ?? 0;
        if (lSrc === lDst) continue;
        const lMin = Math.min(lSrc, lDst);
        const lMax = Math.max(lSrc, lDst);
        markCrossingNet(lMin, netName);
        if (lMax - 1 !== lMin) {
          markCrossingNet(lMax - 1, netName);
        }
      }
    }
  }

  // Build edge weights & destination pin Y offsets so wide/primary datapaths align horizontally
  // while high-fanout 1-bit enable/control signals don't pull pipelines off-axis.
  const pinCache = new Map<string, ReturnType<typeof getGatePins>>();
  const lookupPinMeta = (gateId: string, pinId: string) => {
    const g = gateById.get(gateId);
    if (!g) return undefined;
    let pins = pinCache.get(gateId);
    if (!pins) {
      pins = getGatePins(g, project);
      pinCache.set(gateId, pins);
    }
    return pins.find((p) => p.id === pinId);
  };

  // Precompute max incoming non-CONST bit-width per gate so 1-bit handshake/control side-signals
  // (e.g. tvalid/tready/en/strobe or CONST tie-offs) feeding a multi-bit datapath block don't drag it off its bus axis.
  const maxInWidthByGate = new Map<string, number>();
  for (const [netName, entry] of netPinMap.entries()) {
    if (isGlobalDistributionNet(netName, entry, gateById)) continue;
    for (const drv of entry.drivers) {
      if (gateById.get(drv.gateId)?.type === 'CONST') continue;
      const srcPin = lookupPinMeta(drv.gateId, drv.pinId);
      for (const sink of entry.sinks) {
        if (drv.gateId === sink.gateId) continue;
        const dstPin = lookupPinMeta(sink.gateId, sink.pinId);
        const bw = Math.max(srcPin?.bitWidth ?? 1, dstPin?.bitWidth ?? 1);
        if (bw > (maxInWidthByGate.get(sink.gateId) ?? 0)) {
          maxInWidthByGate.set(sink.gateId, bw);
        }
      }
    }
  }

  const CTRL_PIN_NAME_RE =
    /^(?:en|ce|clk|clr|rst|rst_n|reset|reset_n|we|re|cs|oe|valid|ready|strobe|tvalid|tready|tlast|aresetn)$|(?:^|_)(?:tvalid|tready|tlast|valid|ready|strobe|en|ce|clk|rst|clr|reset)\d*$/i;

  interface EdgeLayoutInfo {
    weight: number;
    dstPinY: number;
    isPrimary: boolean;
  }
  const edgeInfo = new Map<string, EdgeLayoutInfo>();
  for (const [netName, entry] of netPinMap.entries()) {
    if (isGlobalDistributionNet(netName, entry, gateById)) continue;
    const fanout = entry.sinks.length;
    for (const drv of entry.drivers) {
      const drvGate = gateById.get(drv.gateId);
      const isConstTie = drvGate?.type === 'CONST';
      const srcPin = lookupPinMeta(drv.gateId, drv.pinId);
      for (const sink of entry.sinks) {
        if (drv.gateId === sink.gateId) continue;
        const dstPin = lookupPinMeta(sink.gateId, sink.pinId);
        const bw = Math.max(srcPin?.bitWidth ?? 1, dstPin?.bitWidth ?? 1);
        const dstName = dstPin?.name ?? sink.pinId;
        const isCtrlPin = CTRL_PIN_NAME_RE.test(sink.pinId) || CTRL_PIN_NAME_RE.test(dstName);
        const isNarrowSideControl = bw === 1 && (maxInWidthByGate.get(sink.gateId) ?? 1) >= 4;
        const isPrimary =
          !isConstTie && !isCtrlPin && !isNarrowSideControl && (bw > 1 || fanout <= 3);
        const weight = isPrimary
          ? 4.0 + Math.min(4.0, Math.log2(Math.max(1, bw)))
          : isConstTie
            ? 0.05
            : 0.15;
        const key = `${drv.gateId}->${sink.gateId}`;
        const prev = edgeInfo.get(key);
        if (!prev || weight > prev.weight) {
          edgeInfo.set(key, { weight, dstPinY: dstPin?.y ?? 0, isPrimary });
        }
      }
    }
  }

  // Detect general feed-forward bypass diamonds (e.g. tapped delay / comb / edge-detect):
  // `u -> v` directly AND `u -> B -> v` where `layer(u) < layer(B) < layer(v)`.
  // Offsetting `B` onto the side of `v`'s secondary pin keeps `u -> v` straight & unobstructed.
  const bypassBranch = new Map<string, { u: string; v: string; dir: -1 | 1 }>();
  for (const g of gates) {
    if (g.type === 'MODULE_IN' || g.type === 'CONST' || g.type === 'MODULE_OUT') continue;
    const gl = layer.get(g.id) ?? 1;
    const primPreds = [...(dataPreds.get(g.id) ?? [])].filter((p) => {
      const info = edgeInfo.get(`${p}->${g.id}`);
      return (layer.get(p) ?? 0) < gl && (info?.isPrimary ?? false);
    });
    const primSuccs = [...(dataSuccs.get(g.id) ?? [])].filter((s) => {
      const info = edgeInfo.get(`${g.id}->${s}`);
      return (layer.get(s) ?? 0) > gl && (info?.isPrimary ?? false);
    });
    if (primPreds.length !== 1 || primSuccs.length !== 1) continue;
    const u = primPreds[0];
    const v = primSuccs[0];
    const directInfo = edgeInfo.get(`${u}->${v}`);
    if (!directInfo || !directInfo.isPrimary) continue;
    const branchInfo = edgeInfo.get(`${g.id}->${v}`);
    const dir: -1 | 1 = branchInfo && branchInfo.dstPinY < directInfo.dstPinY ? -1 : 1;
    bypassBranch.set(g.id, { u, v, dir });
  }

  // Compute column X positions
  let curLeftX = START_X;
  const colCenterX = new Map<number, number>();
  for (const l of sortedLayers) {
    const list = cols.get(l)!;
    const colW = colMaxW.get(l) ?? 80;
    const centerX = snapToGrid(curLeftX + colW / 2, GRID_SIZE);
    colCenterX.set(l, centerX);
    for (const g of list) g.x = centerX;

    const crossingWires = crossingNetsRightOf.get(l)?.size ?? 0;
    const hasSubcircuit = list.some((g) => g.type === 'SUBCIRCUIT');
    const minChan = hasSubcircuit ? 160 : 100;
    const maxChan = hasSubcircuit ? 360 : 240;
    const channelX = Math.min(
      maxChan,
      Math.max(minChan, snapToGrid(80 + crossingWires * 16, GRID_SIZE)),
    );
    curLeftX = centerX + colW / 2 + channelX;
  }

  // Sugiyama block-compaction Y placer: preserves column order and strict >= gapY separation
  // while letting independent horizontal pipelines stay on dead-straight Y rails.
  const packColumnY = (
    list: GateInstance[],
    desiredY: Map<string, number>,
    minTopY: number,
  ): void => {
    if (list.length === 0) return;
    const heights = list.map((g) => getGateSize(g, project).height);
    interface Block {
      start: number;
      end: number;
      topY: number;
      totalH: number;
      desiredSum: number;
    }
    const blocks: Block[] = [];
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      const h = heights[i];
      const dy = desiredY.get(g.id) ?? minTopY + h / 2;
      const topY = Math.max(minTopY, dy - h / 2);
      blocks.push({ start: i, end: i, topY, totalH: h, desiredSum: dy });
      while (blocks.length >= 2) {
        const cur = blocks[blocks.length - 1];
        const prev = blocks[blocks.length - 2];
        if (cur.topY >= prev.topY + prev.totalH + GAP_Y) break;
        blocks.pop();
        prev.end = cur.end;
        prev.totalH = prev.totalH + GAP_Y + cur.totalH;
        prev.desiredSum += cur.desiredSum;
        const count = prev.end - prev.start + 1;
        prev.topY = Math.max(minTopY, prev.desiredSum / count - prev.totalH / 2);
      }
    }
    let cursor = minTopY;
    for (const blk of blocks) {
      let top = Math.max(blk.topY, cursor);
      for (let i = blk.start; i <= blk.end; i++) {
        const h = heights[i];
        const cy = snapToGrid(top + h / 2, GRID_SIZE);
        list[i].y = cy;
        top = cy + h / 2 + GAP_Y;
      }
      cursor = top;
    }
  };

  const yAssigned = new Map<string, number>();

  const weightedPredY = (g: GateInstance): number | null => {
    const branch = bypassBranch.get(g.id);
    if (branch && yAssigned.has(branch.u)) {
      const sz = getGateSize(g, project);
      return yAssigned.get(branch.u)! + branch.dir * (sz.height / 2 + GAP_Y);
    }
    let sum = 0;
    let wSum = 0;
    for (const p of dataPreds.get(g.id) ?? []) {
      if (!yAssigned.has(p)) continue;
      // Down-weight offset bypass side-branches when pulling the merge node `v` so `u -> v` stays straight!
      const pBranch = bypassBranch.get(p);
      const baseW = edgeInfo.get(`${p}->${g.id}`)?.weight ?? 1.0;
      const w = pBranch && pBranch.v === g.id ? 0.1 : baseW;
      sum += yAssigned.get(p)! * w;
      wSum += w;
    }
    return wSum > 0 ? sum / wSum : null;
  };

  const weightedSuccY = (g: GateInstance): number | null => {
    const branch = bypassBranch.get(g.id);
    if (branch && yAssigned.has(branch.v)) {
      const sz = getGateSize(g, project);
      return yAssigned.get(branch.v)! + branch.dir * (sz.height / 2 + GAP_Y);
    }
    let sum = 0;
    let wSum = 0;
    for (const s of dataSuccs.get(g.id) ?? []) {
      if (!yAssigned.has(s)) continue;
      // Don't let an intentionally offset bypass branch pull `u` off the straight `u -> v` line
      const sBranch = bypassBranch.get(s);
      const baseW = edgeInfo.get(`${g.id}->${s}`)?.weight ?? 1.0;
      const w = sBranch && sBranch.u === g.id ? 0.1 : baseW;
      sum += yAssigned.get(s)! * w;
      wSum += w;
    }
    return wSum > 0 ? sum / wSum : null;
  };

  const globalTopRank = (g: GateInstance) =>
    globalSourceGateIds.has(g.id) ? 0 : GLOBAL_RAIL_NET_RE.test(g.label) ? 1 : 2;
  const isGlobalTopGate = (g: GateInstance) => globalTopRank(g) < 2;

  // Put global clock/reset MODULE_IN ports at the very top of column 0 (aligned with top distribution rail!)
  const col0 = cols.get(0);
  if (col0) {
    col0.sort((a, b) => {
      const aGlob = globalTopRank(a);
      const bGlob = globalTopRank(b);
      if (aGlob !== bGlob) return aGlob - bGlob;
      return (a.props.portOrder ?? 999) - (b.props.portOrder ?? 999);
    });
  }

  // Pass 1 (left-to-right): order each column by weighted predecessor Y and place along predecessor lanes
  for (const l of sortedLayers) {
    const list = cols.get(l)!;
    if (l === 0) {
      let curTopY = START_Y;
      for (const g of list) {
        const sz = getGateSize(g, project);
        const cy = snapToGrid(curTopY + sz.height / 2, GRID_SIZE);
        g.y = cy;
        yAssigned.set(g.id, cy);
        curTopY = cy + sz.height / 2 + GAP_Y;
      }
      continue;
    }

    list.sort((a, b) => {
      const aGlob = globalTopRank(a);
      const bGlob = globalTopRank(b);
      if (aGlob !== bGlob) return aGlob - bGlob;
      const ay = weightedPredY(a) ?? Number.MAX_SAFE_INTEGER;
      const by = weightedPredY(b) ?? Number.MAX_SAFE_INTEGER;
      return ay - by;
    });

    const desiredY = new Map<string, number>();
    let fallbackY = START_Y;
    for (const g of list) {
      const sz = getGateSize(g, project);
      const py = isGlobalTopGate(g) ? START_Y + sz.height / 2 : weightedPredY(g);
      const target = py ?? fallbackY + sz.height / 2;
      desiredY.set(g.id, target);
      fallbackY = Math.max(fallbackY, target + sz.height / 2 + GAP_Y);
    }
    packColumnY(list, desiredY, START_Y);
    for (const g of list) yAssigned.set(g.id, g.y);
  }

  // Pass 2 (right-to-left): align source-less gates & column 0 inputs with their consumers
  for (let idx = sortedLayers.length - 2; idx >= 0; idx--) {
    const l = sortedLayers[idx];
    const list = cols.get(l)!;
    if (l === 0 && list.length > 1) {
      list.sort((a, b) => {
        const aGlob = globalTopRank(a);
        const bGlob = globalTopRank(b);
        if (aGlob !== bGlob) return aGlob - bGlob;
        if (aGlob < 2) return (a.props.portOrder ?? 999) - (b.props.portOrder ?? 999);
        const ay = weightedSuccY(a) ?? Number.MAX_SAFE_INTEGER;
        const by = weightedSuccY(b) ?? Number.MAX_SAFE_INTEGER;
        return ay - by;
      });
    }
    const desiredY = new Map<string, number>();
    let fallbackY = START_Y;
    for (const g of list) {
      const sz = getGateSize(g, project);
      if (isGlobalTopGate(g)) {
        desiredY.set(g.id, START_Y + sz.height / 2);
      } else {
        const py = l > 0 ? weightedPredY(g) : null;
        const sy = weightedSuccY(g);
        let target: number;
        if (py !== null && sy !== null && !bypassBranch.has(g.id)) {
          target = py * 0.75 + sy * 0.25;
        } else if (py !== null) {
          target = py;
        } else if (sy !== null) {
          target = sy;
        } else {
          target = fallbackY + sz.height / 2;
        }
        desiredY.set(g.id, target);
      }
      fallbackY = Math.max(fallbackY, (desiredY.get(g.id) ?? START_Y) + sz.height / 2 + GAP_Y);
    }
    packColumnY(list, desiredY, START_Y);
    for (const g of list) yAssigned.set(g.id, g.y);
  }

  // Pass 3 (left-to-right): lock straight horizontal pipelines & offset bypass branches cleanly
  for (let idx = 1; idx < sortedLayers.length; idx++) {
    const l = sortedLayers[idx];
    const list = cols.get(l)!;
    const desiredY = new Map<string, number>();
    let fallbackY = START_Y;
    for (const g of list) {
      const sz = getGateSize(g, project);
      if (isGlobalTopGate(g)) {
        desiredY.set(g.id, START_Y + sz.height / 2);
      } else {
        const py = weightedPredY(g);
        const sy = weightedSuccY(g);
        const target = py ?? sy ?? fallbackY + sz.height / 2;
        desiredY.set(g.id, target);
      }
      fallbackY = Math.max(fallbackY, (desiredY.get(g.id) ?? START_Y) + sz.height / 2 + GAP_Y);
    }
    packColumnY(list, desiredY, START_Y);
    for (const g of list) yAssigned.set(g.id, g.y);
  }

  // Normalize global top margin cleanly to START_Y
  let minTop = Infinity;
  for (const g of gates) {
    const sz = getGateSize(g, project);
    minTop = Math.min(minTop, g.y - sz.height / 2);
  }
  if (Number.isFinite(minTop)) {
    const shiftY = snapToGrid(START_Y - minTop, GRID_SIZE);
    if (shiftY !== 0) {
      for (const g of gates) g.y += shiftY;
    }
  }
}

const STRONG_OUT_NAMES = new Set([
  'y',
  'o',
  'q',
  'qn',
  's',
  'sum',
  'cout',
  'carry',
  'dout',
  'rdata',
  'rd_data',
  'res',
  'result',
  'valid_o',
  'ready_o',
  'ack',
  'done',
  'busy',
  'err',
  'irq',
  'tx',
  'txd',
  'sdo',
  'miso',
]);

const STRONG_IN_NAMES = new Set([
  'clk',
  'clock',
  'rst',
  'rst_n',
  'reset',
  'reset_n',
  'clr',
  'clear',
  'en',
  'enable',
  'we',
  're',
  'cs',
  'ce',
  'sel',
  'addr',
  'din',
  'wdata',
  'wr_data',
  'cin',
  'rx',
  'rxd',
  'sdi',
  'mosi',
  'a',
  'b',
  'c',
  'd',
  'd0',
  'd1',
  'd2',
  'd3',
]);

function classifyStubPortByName(pname: string): 'in' | 'out' | 'unknown' {
  const lower = pname.toLowerCase();

  // AXI-Stream standard conventions: m_axis_* produces data/valid, receives tready; s_axis_* receives data/valid, produces tready
  if (lower.startsWith('m_axis_')) {
    if (/(?:^|_)tready$/.test(lower)) return 'in';
    if (/(?:^|_)(?:tdata|tvalid|tlast|tuser|tkeep|tstrb)$/.test(lower)) return 'out';
  }
  if (lower.startsWith('s_axis_')) {
    if (/(?:^|_)tready$/.test(lower)) return 'out';
    if (/(?:^|_)(?:tdata|tvalid|tlast|tuser|tkeep|tstrb)$/.test(lower)) return 'in';
  }

  // Clock outputs (e.g. clk_wiz `clk_out1`, `clk_o`) vs clock/reset inputs (`aclk`, `SysClk100`, `ADC_SamplingClk`, `aRst_n`)
  if (/(?:^|_)clk_?out\d*$|^(?:clk_o|clock_o)$/.test(lower)) {
    return 'out';
  }
  if (
    /^(?:a|s|m|sys|adc|dac|ref|core|bus|p|h)?clk\d*$/.test(lower) ||
    /(?:^|_)(?:aclk|sclk|pclk|hclk|clk_?in\d*|samplingclk|inclk|inio_clk|dcoclk|clk)$/.test(
      lower,
    ) ||
    /^(?:a?rst|reset|clr|clear)(?:_?\w*)?$/.test(lower)
  ) {
    return 'in';
  }

  if (
    lower.startsWith('out') ||
    lower.endsWith('_o') ||
    /_out\d*$/.test(lower) ||
    /_dout\d*$/.test(lower) ||
    STRONG_OUT_NAMES.has(lower)
  ) {
    return 'out';
  }
  if (
    lower.startsWith('in') ||
    lower.endsWith('_i') ||
    /_in\d*$/.test(lower) ||
    /_din\d*$/.test(lower) ||
    STRONG_IN_NAMES.has(lower)
  ) {
    return 'in';
  }
  return 'unknown';
}

/** Extract bare base signal name from a port connection expression (e.g. `w[3:0]` -> `w`) */
function extractSimpleNetName(sigRaw: string): string | null {
  const s = sigRaw.trim();
  const m = s.match(/^(\w+)(?:\[[^\]]+\])?$/);
  return m ? m[1] : null;
}

export function importVerilogToCircuits(source: string, options?: ImportOptions): ImportResult {
  return importVerilogFilesToCircuits([{ name: '', content: source }], options);
}

/**
 * Import one or more Verilog / SystemVerilog files together so modules defined across
 * separate `.v` / `.sv` files resolve and reference each other seamlessly!
 */
export function importVerilogFilesToCircuits(
  files: HdlSourceFile[],
  options?: ImportOptions,
): ImportResult {
  const warnings: string[] = [];
  const nonEmptyFiles = files.filter((f) => f.content.trim().length > 0);
  if (nonEmptyFiles.length === 0) {
    throw new Error('Verilog/SystemVerilog のソースが空です。');
  }

  // Validate each file up-front so XML / Vivado .xci / binary / non-HDL files are rejected safely
  const validFiles: HdlSourceFile[] = [];
  const rejectedReasons: string[] = [];
  for (const f of nonEmptyFiles) {
    const check = inspectHdlSourceFile(f);
    if (check.valid) {
      validFiles.push(f);
    } else {
      const fname = f.name.trim() || '無名ファイル';
      const msg = `ファイル "${fname}" をスキップしました（${check.reason ?? '未対応形式'}）。`;
      warnings.push(msg);
      rejectedReasons.push(`${fname}: ${check.reason ?? '未対応形式'}`);
    }
  }
  if (validFiles.length === 0) {
    const detail = rejectedReasons.slice(0, 3).join(' / ');
    throw new Error(
      `有効な Verilog/SystemVerilog ファイルが見つかりませんでした。${detail ? `（${detail}）` : ''}`,
    );
  }

  interface ParsedWithMeta extends ParsedModule {
    hdlSource: string;
    hdlFileSource?: string;
    hdlFileName?: string;
  }

  // Pre-process multi-file `` `include ``, `` `define `` (object & function macros), `` `ifdef ``/`` `elsif ``/`` `else ``/`` `endif ``, and `` `undef ``!
  const rawFileByName = new Map<string, string>();
  for (const file of validFiles) {
    const norm = file.name.trim().replace(/\\/g, '/');
    if (norm) {
      rawFileByName.set(norm, file.content);
      const base = norm.split('/').pop();
      if (base && !rawFileByName.has(base)) rawFileByName.set(base, file.content);
    }
  }
  const preprocessedFiles = preprocessHdlFiles(validFiles, warnings);

  // Pre-scan shared package/header parameters, enums, structs, functions, interfaces, and package names across all files
  const sharedEnums = new Map<string, SvEnumType>();
  const sharedStructs = new Map<string, SvStructType>();
  const sharedParams = new Map<string, number>();
  const sharedConstArrays = new Map<string, ConstMemArray>();
  const sharedFunctions = new Map<string, PureSvFunction>();
  const sharedInterfaces = new Map<string, SvInterfaceDef>();
  const knownPackages = new Set<string>();
  const topParamRe =
    /\b(?:parameter|localparam)\s+(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?([^;]+);/g;
  for (const text of preprocessedFiles) {
    const cleanText = stripCommentsAndDirectives(text);
    for (const pm of cleanText.matchAll(/\bpackage\s+(\w+)\b/g)) knownPackages.add(pm[1]);
    for (const im of cleanText.matchAll(/\bimport\s+(\w+)\s*::/g)) knownPackages.add(im[1]);
    const withoutModules = cleanText.replace(/\bmodule\b[\s\S]*?\bendmodule\b/g, ' ');
    for (const [fnName, fnDef] of extractPureFunctions(withoutModules).entries()) {
      sharedFunctions.set(fnName, fnDef);
    }
    for (const [ifName, ifDef] of extractSvInterfaces(withoutModules).entries()) {
      sharedInterfaces.set(ifName, ifDef);
    }
    let tpm: RegExpExecArray | null;
    while ((tpm = topParamRe.exec(withoutModules)) !== null) {
      for (const entry of splitTopLevel(tpm[1], ',')) {
        const eqIdx = findTopLevelAssignEq(entry);
        if (eqIdx === -1) continue;
        const pName = entry.slice(0, eqIdx).trim();
        const pExprRaw = entry.slice(eqIdx + 1).trim();
        if (!/^\w+$/.test(pName)) continue;
        const pExpr = inlinePureFunctionCalls(
          pExprRaw,
          sharedFunctions,
          sharedParams,
          evalParamExpr,
        );
        const val = evalParamExpr(pExpr, sharedParams);
        if (val !== null) sharedParams.set(pName, val);
      }
    }
    extractConstMemArrays(withoutModules, sharedParams, sharedConstArrays, warnings);
    extractSvTypeDefs(withoutModules, sharedParams, sharedEnums, sharedStructs);
  }
  // Second pass over full file text in case typedefs are defined inside files alongside modules
  for (const text of preprocessedFiles) {
    extractSvTypeDefs(stripCommentsAndDirectives(text), sharedParams, sharedEnums, sharedStructs);
  }

  const parsedByName = new Map<string, ParsedWithMeta>();
  for (let fi = 0; fi < validFiles.length; fi++) {
    const file = validFiles[fi];
    const fileModules = parseModules(
      preprocessedFiles[fi],
      warnings,
      sharedEnums,
      sharedStructs,
      sharedParams,
      knownPackages,
      sharedConstArrays,
      sharedFunctions,
      sharedInterfaces,
      rawFileByName,
    );
    const origMap = extractOriginalModuleSources(file.content);
    const trimmedFile = file.content.trim();
    const cleanFileName = file.name.trim() || undefined;
    for (const pm of fileModules) {
      // Single-module files preserve full source (including `timescale, typedef, top comments, etc.)
      // so lines outside `module ... endmodule` are never silently dropped on import/re-synthesis.
      const modSrc = fileModules.length === 1 ? trimmedFile : (origMap.get(pm.name) ?? trimmedFile);
      if (parsedByName.has(pm.name)) {
        warnings.push(
          `モジュール "${pm.name}" が複数ファイルで定義されているため、後の定義（${cleanFileName ?? '入力'}）を採用しました。`,
        );
      }
      parsedByName.set(pm.name, {
        ...pm,
        hdlSource: modSrc,
        hdlFileSource: trimmedFile && trimmedFile !== modSrc.trim() ? trimmedFile : undefined,
        hdlFileName: cleanFileName,
      });
    }
  }

  const parsed = Array.from(parsedByName.values());
  if (parsed.length === 0) {
    throw new Error('Verilog/SystemVerilog の module ... endmodule 定義が見つかりませんでした。');
  }

  // Pick top module (respecting explicit user topModuleName if provided, else highest-hierarchy uninstantiated root)
  const explicitTop = options?.topModuleName
    ? parsed.find((pm) => pm.name === options.topModuleName)
    : undefined;
  const topCandidate = explicitTop ?? pickBestTopModule(parsed);

  const hdlProjectId =
    options?.hdlProjectId ??
    `hdlproj_${topCandidate.name}_${Math.random().toString(36).slice(2, 6)}`;
  const nameToId = new Map<string, string>();
  const reusedExistingIds = new Set<string>();
  const stubCircuits = new Map<string, CircuitDocument>();

  // Index existing project circuits by module name (so re-synthesis links to existing submodules!)
  const existingByName = new Map<string, CircuitDocument>();
  if (options?.existingCircuits) {
    for (const c of Object.values(options.existingCircuits)) {
      const baseName = c.isStub ? c.name.replace(/\s*\(External Stub\)$/, '') : c.name;
      if (!existingByName.has(baseName)) existingByName.set(baseName, c);
    }
  }

  for (const pm of parsed) {
    const preservedByName = options?.preserveIdByModuleName?.get(pm.name);
    if (preservedByName) {
      nameToId.set(pm.name, preservedByName);
    } else if (
      options?.preserveCircuitId &&
      (pm.name === topCandidate.name ||
        options.existingCircuits?.[options.preserveCircuitId]?.name === pm.name)
    ) {
      nameToId.set(pm.name, options.preserveCircuitId);
    } else {
      nameToId.set(pm.name, `mod_${pm.name}_${Math.random().toString(36).slice(2, 6)}`);
    }
  }

  // First pass: collect ALL external unknown module instances & infer stub port directions using
  // both name heuristics AND cross-instance / stub-to-stub dataflow analysis!
  interface StubPortAccum {
    name: string;
    bitWidth: number;
    nameHint: 'in' | 'out' | 'unknown';
    provenIn: boolean;
    provenOut: boolean;
    dir: 'in' | 'out';
  }
  const stubAccum = new Map<string, Map<string, StubPortAccum>>();

  // Pre-register any unknown module that already exists in `existingCircuits`
  for (const pm of parsed) {
    for (const inst of pm.instances) {
      if (nameToId.has(inst.moduleName)) continue;
      const existing = existingByName.get(inst.moduleName);
      if (existing && existing.id !== options?.preserveCircuitId) {
        nameToId.set(inst.moduleName, existing.id);
        reusedExistingIds.add(existing.id);
      }
    }
  }

  // Gather known driven / sink nets in each parent module for dataflow-based stub direction inference
  const parentNetEvidence = new Map<
    string,
    { drivenNets: Set<string>; sinkNets: Set<string>; outPorts: Set<string> }
  >();

  for (const pm of parsed) {
    const drivenNets = new Set<string>();
    const sinkNets = new Set<string>();
    const outPorts = new Set<string>();

    for (const p of pm.ports) {
      if (p.dir === 'in') drivenNets.add(p.name);
      else {
        sinkNets.add(p.name);
        outPorts.add(p.name);
      }
    }
    for (const prim of pm.primitives) {
      const o = extractSimpleNetName(prim.outNet);
      if (o) drivenNets.add(o);
      for (const inp of prim.inNets) {
        const s = extractSimpleNetName(inp);
        if (s) sinkNets.add(s);
      }
    }
    for (const a of pm.assigns) {
      for (const id of a.lhs.match(/\b[a-zA-Z_]\w*\b/g) ?? []) drivenNets.add(id);
      for (const id of a.rhs.match(/\b[a-zA-Z_]\w*\b/g) ?? []) sinkNets.add(id);
    }
    for (const ff of pm.ffs) {
      drivenNets.add(ff.target);
      sinkNets.add(ff.clkNet);
      if (ff.rstNet) sinkNets.add(ff.rstNet);
      for (const id of ff.dExpr.match(/\b[a-zA-Z_]\w*\b/g) ?? []) sinkNets.add(id);
      if (ff.enExpr) {
        for (const id of ff.enExpr.match(/\b[a-zA-Z_]\w*\b/g) ?? []) sinkNets.add(id);
      }
    }
    // Also include defined/reused submodule port directions
    for (const inst of pm.instances) {
      const defMod = parsedByName.get(inst.moduleName);
      if (defMod) {
        inst.conns.forEach((c, idx) => {
          const p = c.portName
            ? defMod.ports.find((pp) => pp.name === c.portName)
            : defMod.ports[idx];
          const net = extractSimpleNetName(c.signal);
          if (!p || !net) return;
          if (p.dir === 'out') drivenNets.add(net);
          else sinkNets.add(net);
        });
      }
    }

    parentNetEvidence.set(pm.name, { drivenNets, sinkNets, outPorts });
  }

  // Count how many stub connections touch each net per parent module so a shared multi-stub net
  // (e.g. clk_wiz `clk_out1` fanning out to 10 stubs + parent always blocks) does NOT falsely mark
  // every stub consumer as `provenOut`!
  const parentStubNetCounts = new Map<string, Map<string, number>>();
  for (const pm of parsed) {
    const counts = new Map<string, number>();
    for (const inst of pm.instances) {
      if (nameToId.has(inst.moduleName)) continue;
      for (const c of inst.conns) {
        const baseSig = extractSimpleNetName(c.signal);
        if (baseSig) counts.set(baseSig, (counts.get(baseSig) ?? 0) + 1);
      }
    }
    parentStubNetCounts.set(pm.name, counts);
  }

  // Collect all stub ports and apply name + parent dataflow evidence
  for (const pm of parsed) {
    const ev = parentNetEvidence.get(pm.name)!;
    const netCounts = parentStubNetCounts.get(pm.name)!;
    for (const inst of pm.instances) {
      if (nameToId.has(inst.moduleName)) continue;
      let pMap = stubAccum.get(inst.moduleName);
      if (!pMap) {
        pMap = new Map();
        stubAccum.set(inst.moduleName, pMap);
      }
      inst.conns.forEach((c, idx) => {
        const pname = c.portName || `p${idx}`;
        const baseSig = extractSimpleNetName(c.signal);
        const inferredW =
          (baseSig
            ? (pm.wires.get(baseSig) ?? pm.ports.find((pp) => pp.name === baseSig)?.bitWidth)
            : undefined) ?? 1;
        let acc = pMap.get(pname);
        if (!acc) {
          const hint = classifyStubPortByName(pname);
          acc = {
            name: pname,
            bitWidth: inferredW,
            nameHint: hint,
            provenIn: false,
            provenOut: false,
            dir: hint === 'out' ? 'out' : 'in',
          };
          pMap.set(pname, acc);
        } else if (inferredW > acc.bitWidth) {
          acc.bitWidth = inferredW;
        }
        if (baseSig) {
          const stubTouches = netCounts.get(baseSig) ?? 1;
          if (ev.outPorts.has(baseSig) && !ev.drivenNets.has(baseSig) && stubTouches === 1) {
            // Directly drives a parent MODULE_OUT port with no other driver -> definitely OUT
            acc.provenOut = true;
          } else if (ev.sinkNets.has(baseSig) && !ev.drivenNets.has(baseSig) && stubTouches === 1) {
            // Sole stub connected to an undriven internal wire consumed by parent logic -> OUT
            acc.provenOut = true;
          } else if (ev.drivenNets.has(baseSig) && !ev.outPorts.has(baseSig)) {
            acc.provenIn = true;
          }
        }
      });
    }
  }

  // Apply dataflow proofs before stub-to-stub pass
  for (const pMap of stubAccum.values()) {
    for (const acc of pMap.values()) {
      if (acc.provenOut && !acc.provenIn) acc.dir = 'out';
      else if (acc.provenIn && !acc.provenOut) acc.dir = 'in';
      else if (acc.nameHint === 'out') acc.dir = 'out';
    }
  }

  // Stub-to-stub net pass: for any internal wire shared by multiple external stubs (e.g. clk_out1
  // or stub-to-stub AXI bus) that still has no `'out'` port driving it, elect ONE best driver!
  for (const pm of parsed) {
    const ev = parentNetEvidence.get(pm.name)!;
    const stubNetRefs = new Map<
      string,
      { modName: string; portName: string; acc: StubPortAccum }[]
    >();
    for (const inst of pm.instances) {
      const pMap = stubAccum.get(inst.moduleName);
      if (!pMap) continue;
      inst.conns.forEach((c, idx) => {
        const pname = c.portName || `p${idx}`;
        const baseSig = extractSimpleNetName(c.signal);
        if (!baseSig || ev.drivenNets.has(baseSig)) return;
        const acc = pMap.get(pname);
        if (!acc) return;
        const list = stubNetRefs.get(baseSig) ?? [];
        list.push({ modName: inst.moduleName, portName: pname, acc });
        stubNetRefs.set(baseSig, list);
      });
    }

    for (const refs of stubNetRefs.values()) {
      if (refs.length < 2) continue;
      if (refs.some((r) => r.acc.dir === 'out')) continue;
      // Pick best driver candidate: prefer nameHint='out', else unknown-name & not provenIn, else first non-provenIn
      const candidate =
        refs.find((r) => r.acc.nameHint === 'out') ??
        refs.find((r) => !r.acc.provenIn && r.acc.nameHint !== 'in') ??
        refs.find((r) => !r.acc.provenIn) ??
        refs[0];
      candidate.acc.dir = 'out';
    }
  }

  // Materialize external stub CircuitDocuments
  for (const [modName, pMap] of stubAccum.entries()) {
    const stubId = `stub_${modName}_${Math.random().toString(36).slice(2, 6)}`;
    nameToId.set(modName, stubId);
    const stubPorts: StubPort[] = Array.from(pMap.values()).map((a) => ({
      name: a.name,
      dir: a.dir,
      bitWidth: a.bitWidth,
    }));
    stubCircuits.set(modName, {
      id: stubId,
      name: `${modName} (External Stub)`,
      description: `外部モジュール ${modName} の仮シンボル（実装なし・IO配線可視化用）`,
      gates: [],
      wires: [],
      isStub: true,
      stubPorts,
      hdlProjectId,
    });
    warnings.push(
      `外部モジュール "${modName}" の定義が見つからないため、IO を再現した仮モジュール（Stub）を配置しました。`,
    );
  }

  const tempProject: ProjectDocument = {
    version: 1,
    name: 'HDL Import',
    activeCircuitId: '',
    circuits: {},
    settings: {
      gridSize: GRID_SIZE,
      routeMode: 'grid',
      simMode: 'realtime',
      clockHz: 2,
      clockRunning: false,
      globalSubcircuitDisplay: 'instance',
      showNetLabels: true,
      showPinNames: true,
    },
  };

  // Seed tempProject with any reused existing project circuits (for pin lookup & sizing!)
  if (options?.existingCircuits) {
    for (const rid of reusedExistingIds) {
      const existing = options.existingCircuits[rid];
      if (existing) tempProject.circuits[rid] = existing;
    }
  }

  for (const stub of stubCircuits.values()) {
    tempProject.circuits[stub.id] = stub;
  }

  // Create placeholder shells for all defined modules so port order works regardless of module definition order
  const parsedPortNamesById = new Map<string, string[]>();
  const parsedPortGroupsById = new Map<string, Map<string, ParsedPortGroup>>();
  const gateIdToPortNet = new Map<string, string>();
  for (const pm of parsed) {
    const cid = nameToId.get(pm.name)!;
    parsedPortNamesById.set(
      cid,
      pm.ports.map((p) => p.displayLabel ?? p.name),
    );
    if (pm.portGroups && pm.portGroups.size > 0) {
      parsedPortGroupsById.set(cid, pm.portGroups);
    }
    const portGates: GateInstance[] = [];
    let inOrder = 0;
    let outOrder = 0;
    for (const port of pm.ports) {
      const visLabel = port.displayLabel ?? port.name;
      if (port.dir === 'in') {
        const id = uid('in');
        gateIdToPortNet.set(id, port.name);
        portGates.push({
          id,
          type: 'MODULE_IN',
          x: 0,
          y: inOrder * 60,
          rotation: 0,
          label: visLabel,
          props: { bitWidth: port.bitWidth, value: '0', portSide: 'left', portOrder: inOrder++ },
        });
      } else if (port.dir === 'inout') {
        const id = uid('io');
        gateIdToPortNet.set(id, port.name);
        portGates.push({
          id,
          type: 'MODULE_INOUT',
          x: 400,
          y: outOrder * 60,
          rotation: 0,
          label: visLabel,
          props: { bitWidth: port.bitWidth, value: 'Z', portSide: 'right', portOrder: outOrder++ },
        });
      } else {
        const id = uid('out');
        gateIdToPortNet.set(id, port.name);
        portGates.push({
          id,
          type: 'MODULE_OUT',
          x: 400,
          y: outOrder * 60,
          rotation: 0,
          label: visLabel,
          props: { bitWidth: port.bitWidth, portSide: 'right', portOrder: outOrder++ },
        });
      }
    }
    tempProject.circuits[cid] = {
      id: cid,
      name: pm.name,
      gates: portGates,
      wires: [],
      hdlSource: pm.hdlSource,
      hdlFileSource: pm.hdlFileSource,
      hdlFileName: pm.hdlFileName,
      hdlProjectId,
      hdlDiverged: false,
    };
  }

  // Sort modules bottom-up (leaf submodules first, parent modules last) so every child's
  // finalized gates, bounds, and symbol pins are settled BEFORE any parent routes wires to it!
  const parsedByModName = new Map(parsed.map((pm) => [pm.name, pm]));
  const synthOrder: typeof parsed = [];
  const visitState = new Map<string, 1 | 2>();
  const visitMod = (pm: (typeof parsed)[number]) => {
    const st = visitState.get(pm.name);
    if (st === 2 || st === 1) return;
    visitState.set(pm.name, 1);
    for (const inst of pm.instances) {
      const child = parsedByModName.get(inst.moduleName);
      if (child) visitMod(child);
    }
    visitState.set(pm.name, 2);
    synthOrder.push(pm);
  };
  for (const pm of parsed) visitMod(pm);

  // Second pass: synthesize internal gates, FFs/Registers, submodule instances, auto-layout, and route wires
  for (const pm of synthOrder) {
    const cid = nameToId.get(pm.name)!;
    const doc = tempProject.circuits[cid];
    const gates = doc.gates;
    const netPinMap = new Map<string, NetEntry>();

    // Build net width lookup for expression synthesis
    const netWidths = new Map<string, number>();
    for (const p of pm.ports) netWidths.set(p.name, p.bitWidth);
    for (const [wn, ww] of pm.wires.entries()) netWidths.set(wn, ww);

    const ctx: SynthContext = {
      modName: pm.name,
      gates,
      netPinMap,
      netWidths,
      signedNets: pm.signedNets,
      params: pm.params,
      bitSplitCache: new Map(),
      rangeSplitCache: new Map(),
      constCache: new Map(),
      exprCache: new Map(),
      warnings,
      warnedIssues: new Set(),
    };

    const inoutNetNames = new Set<string>();
    for (const g of gates) {
      const portNet = gateIdToPortNet.get(g.id) ?? g.label;
      if (g.type === 'MODULE_IN') {
        addNetDriver(netPinMap, portNet, { gateId: g.id, pinId: 'out' });
      } else if (g.type === 'MODULE_OUT') {
        addNetSink(netPinMap, portNet, { gateId: g.id, pinId: 'in' });
      } else if (g.type === 'MODULE_INOUT') {
        addNetSink(netPinMap, portNet, { gateId: g.id, pinId: 'io' });
        inoutNetNames.add(portNet);
      }
    }

    const lhsSliceAssigns = new Map<string, { lo: number; hi: number; srcNet: string }[]>();
    const pendingAliases: { src: string; dst: string; bw: number }[] = [];

    const connectToLhsTarget = (lhsRaw: string, srcNetRaw: string, bw: number) => {
      const lhs = lhsRaw.trim();
      const slice = parseSliceExpr(lhs, pm.params);
      if (slice) {
        const list = lhsSliceAssigns.get(slice.base) ?? [];
        list.push({ lo: slice.lo, hi: slice.hi, srcNet: srcNetRaw });
        lhsSliceAssigns.set(slice.base, list);
        return;
      }
      if (srcNetRaw === lhs) return;
      const srcW = netWidths.get(srcNetRaw) ?? bw;
      const srcNet = srcW < bw ? extendNet(srcNetRaw, srcW, bw, ctx) : srcNetRaw;
      const srcEntry = ensureNetEntry(netPinMap, srcNet);
      if (srcNet.startsWith('__') && srcEntry.drivers.length > 0) {
        for (const drv of srcEntry.drivers) {
          addNetDriver(netPinMap, lhs, drv);
        }
      } else {
        pendingAliases.push({ src: srcNet, dst: lhs, bw });
      }
    };

    // 0. Place IFACE_BUNDLE pack/unpack gates for whole-struct bus operations
    for (const sb of pm.structBundles ?? []) {
      const bid = uid('ifb');
      // SystemVerilog packed struct places first declared field at MSB, whereas IFACE_BUNDLE is LSB-first!
      const lsbFields = [...sb.structType.fields].reverse();
      gates.push({
        id: bid,
        type: 'IFACE_BUNDLE',
        x: 0,
        y: 0,
        rotation: 0,
        label: sb.mode === 'pack' ? `${sb.varName} (${sb.structType.name})` : `${sb.varName}`,
        props: {
          bundleMode: sb.mode,
          interfaceName: sb.structType.name,
          interfaceFields: lsbFields.map((f) => ({ name: f.displayName, bitWidth: f.bitWidth })),
        },
      });
      if (sb.mode === 'pack') {
        lsbFields.forEach((f, idx) => {
          addNetSink(netPinMap, `${sb.varName}__${f.name}`, { gateId: bid, pinId: `f_${idx}` });
        });
        addNetDriver(netPinMap, sb.busNet, { gateId: bid, pinId: 'bundle' });
      } else {
        addNetSink(netPinMap, sb.busNet, { gateId: bid, pinId: 'bundle' });
        lsbFields.forEach((f, idx) => {
          addNetDriver(netPinMap, `${sb.varName}__${f.name}`, { gateId: bid, pinId: `f_${idx}` });
        });
      }
    }

    // 1. Place primitives
    for (const prim of pm.primitives) {
      const gid = uid('g');
      const w = netWidths.get(prim.outNet) ?? 1;
      gates.push({
        id: gid,
        type: prim.kind,
        x: 0,
        y: 0,
        rotation: 0,
        label: prim.instName,
        props:
          prim.kind === 'NOT' || prim.kind === 'BUF'
            ? { bitWidth: w }
            : { bitWidth: w, inputCount: Math.max(2, prim.inNets.length) },
      });
      addNetDriver(netPinMap, prim.outNet, { gateId: gid, pinId: 'out' });
      prim.inNets.forEach((n, idx) => {
        const inNet = buildExprGate(n, ctx, w);
        addNetSink(netPinMap, inNet, { gateId: gid, pinId: `in${idx}` });
      });
    }

    // 2. Place combinational assigns (including synthesized always_comb / always @*)
    for (const asgn of pm.assigns) {
      const lhsTrim = asgn.lhs.trim();

      // 2a. LHS concatenation `{cout, sum} = a + b` or general `{hi, lo} = expr`
      if (hasOuterWrappingBraces(lhsTrim)) {
        const concatMatch = lhsTrim.match(/^\{\s*\w+\s*,\s*(\w+)\s*\}$/);
        if (concatMatch) {
          const sumName = concatMatch[1];
          const sumW = netWidths.get(sumName) ?? 1;
          if (tryBuildConcatAdderAssign(lhsTrim, asgn.rhs, ctx, sumW)) {
            continue;
          }
        }
        // General LHS concatenation: split RHS into LSB-first chunks via SPLITTER
        const msbItems = expandConcatItems(lhsTrim, pm.params);
        if (msbItems.length > 0) {
          const lsbItems = [...msbItems].reverse();
          const widths = lsbItems.map((it) => inferExprWidth(it, netWidths, 1, pm.params));
          const totalW = widths.reduce((a, b) => a + b, 0);
          const rhsNet = buildExprGate(asgn.rhs, ctx, totalW);
          if (lsbItems.length === 1) {
            connectToLhsTarget(lsbItems[0], rhsNet, totalW);
          } else {
            const splId = uid('lspl');
            gates.push({
              id: splId,
              type: 'SPLITTER',
              x: 0,
              y: 0,
              rotation: 0,
              label: 'SPLIT',
              props: { splitMode: 'split', splitWidths: widths, bitWidth: totalW },
            });
            addNetSink(netPinMap, rhsNet, { gateId: splId, pinId: 'bus' });
            lsbItems.forEach((item, idx) => {
              const partNet = `__lspl_${splId}_b${idx}`;
              addNetDriver(netPinMap, partNet, { gateId: splId, pinId: `b${idx}` });
              netWidths.set(partNet, widths[idx]);
              connectToLhsTarget(item, partNet, widths[idx]);
            });
          }
          continue;
        }
      }

      // 2b. LHS bit-select / part-select `assign y[i] = ...;` or `assign y[hi:lo] = ...;`
      const lhsSlice = parseSliceExpr(lhsTrim, pm.params);
      if (lhsSlice) {
        const sliceW = lhsSlice.hi - lhsSlice.lo + 1;
        const srcNet = buildExprGate(asgn.rhs, ctx, sliceW);
        connectToLhsTarget(lhsTrim, srcNet, sliceW);
        continue;
      }

      // 2c. Standard LHS net assignment
      const bw = netWidths.get(lhsTrim) ?? inferExprWidth(asgn.rhs, netWidths, 1, pm.params);
      netWidths.set(lhsTrim, bw);
      const srcNet = buildExprGate(asgn.rhs, ctx, bw);
      connectToLhsTarget(lhsTrim, srcNet, bw);
    }

    // 3. Place synthesized sequential FFs / Registers from always_ff / always @(posedge ...)
    for (const ff of pm.ffs) {
      const bw = netWidths.get(ff.target) ?? 1;
      const isMulti = bw > 1;
      const ffId = uid('ff');
      gates.push({
        id: ffId,
        type: isMulti ? 'REGISTER' : 'D_FF',
        x: 0,
        y: 0,
        rotation: 0,
        label: ff.target,
        props: {
          bitWidth: bw,
          hasEnable: Boolean(ff.enExpr),
          resetActiveLow: ff.rstActiveLow || undefined,
          syncReset: ff.syncReset || undefined,
          resetValue: ff.resetVal,
        },
      });

      // Output Q drives target net
      addNetDriver(netPinMap, ff.target, { gateId: ffId, pinId: 'q' });
      // Clock
      addNetSink(netPinMap, ff.clkNet, { gateId: ffId, pinId: 'clk' });
      // Data input D (may reference ff.target itself, e.g. cnt <= cnt + 1!)
      const dRaw = buildExprGate(ff.dExpr, ctx, bw);
      const dNet = extendNet(dRaw, ctx.netWidths.get(dRaw) ?? bw, bw, ctx);
      addNetSink(netPinMap, dNet, { gateId: ffId, pinId: 'd' });

      // Optional Enable
      if (ff.enExpr) {
        const enNet = buildExprGate(ff.enExpr, ctx, 1);
        addNetSink(netPinMap, enNet, { gateId: ffId, pinId: 'en' });
      }

      // Optional Reset (wired directly with native active-low / sync-reset support!)
      if (ff.rstNet) {
        const rstPin = isMulti ? 'clr' : 'rst';
        addNetSink(netPinMap, ff.rstNet, { gateId: ffId, pinId: rstPin });
      }
    }

    // 3b. Place synthesized transparent D_LATCH gates from always_latch blocks
    for (const lt of pm.latches) {
      const w = netWidths.get(lt.target) ?? 1;
      const ltId = uid('latch');
      gates.push({
        id: ltId,
        type: 'D_LATCH',
        x: 0,
        y: 0,
        rotation: 0,
        label: lt.target,
        props: { bitWidth: w },
      });
      addNetDriver(netPinMap, lt.target, { gateId: ltId, pinId: 'q' });
      const dNetRaw = buildExprGate(lt.dExpr, ctx, w);
      const dNet =
        (netWidths.get(dNetRaw) ?? w) < w
          ? extendNet(dNetRaw, netWidths.get(dNetRaw) ?? w, w, ctx)
          : dNetRaw;
      addNetSink(netPinMap, dNet, { gateId: ltId, pinId: 'd' });
      const enNet = buildExprGate(lt.enExpr, ctx, 1);
      addNetSink(netPinMap, enNet, { gateId: ltId, pinId: 'en' });
    }

    // 3c. Place inferred native RAM and ROM gates from unpacked memory arrays
    for (const mem of pm.memories) {
      const mid = uid(mem.kind === 'RAM' ? 'ram' : 'rom');
      gates.push({
        id: mid,
        type: mem.kind,
        x: 0,
        y: 0,
        rotation: 0,
        label: mem.name,
        props: {
          addrBits: mem.addrBits,
          dataBits: mem.dataBits,
          ...encodeMemoryProps(mem.memoryData, getDataBitMask(mem.dataBits)),
        },
      });
      const addrRaw = buildExprGate(mem.addrExpr, ctx, mem.addrBits);
      const addrCurW = ctx.netWidths.get(addrRaw) ?? mem.addrBits;
      const addrNet =
        addrCurW < mem.addrBits ? zeroExtendNet(addrRaw, addrCurW, mem.addrBits, ctx) : addrRaw;
      addNetSink(netPinMap, addrNet, { gateId: mid, pinId: 'addr' });

      if (mem.oeExpr) {
        const oeNet = buildExprGate(mem.oeExpr, ctx, 1);
        addNetSink(netPinMap, oeNet, { gateId: mid, pinId: 'oe' });
      }
      if (mem.outNet) {
        addNetDriver(netPinMap, mem.outNet, { gateId: mid, pinId: 'dout' });
        netWidths.set(mem.outNet, mem.dataBits);
      }

      if (mem.kind === 'RAM') {
        const dinRaw = buildExprGate(mem.dinExpr ?? '0', ctx, mem.dataBits);
        const dinCurW = ctx.netWidths.get(dinRaw) ?? mem.dataBits;
        const dinNet =
          dinCurW < mem.dataBits ? extendNet(dinRaw, dinCurW, mem.dataBits, ctx) : dinRaw;
        addNetSink(netPinMap, dinNet, { gateId: mid, pinId: 'din' });

        const weNet = buildExprGate(mem.weExpr ?? "1'b1", ctx, 1);
        addNetSink(netPinMap, weNet, { gateId: mid, pinId: 'we' });

        const clkSrc = mem.clkNegEdge
          ? buildExprGate(`~(${mem.clkNet ?? "1'b0"})`, ctx, 1)
          : (mem.clkNet ?? "1'b0");
        addNetSink(netPinMap, clkSrc, { gateId: mid, pinId: 'clk' });
      }
    }

    // 4. Place submodule instances (defined & external stubs)
    const declaredInParent = new Set<string>([
      ...pm.ports.map((p) => p.name),
      ...(pm.portGroups ? pm.portGroups.keys() : []),
      ...(pm.arrayDecls ? pm.arrayDecls.keys() : []),
      ...(pm.structVars ? pm.structVars.keys() : []),
      ...(pm.interfaceInsts ? pm.interfaceInsts.values() : []),
      ...pm.wires.keys(),
      ...pm.params.keys(),
    ]);
    for (const inst of pm.instances) {
      const targetId = nameToId.get(inst.moduleName);
      if (!targetId) continue;
      const gid = uid('sub');
      const gate: GateInstance = {
        id: gid,
        type: 'SUBCIRCUIT',
        x: 0,
        y: 0,
        rotation: 0,
        label: `${inst.instName} : ${inst.moduleName}`,
        props: {
          subcircuitId: targetId,
          displayMode: tempProject.circuits[targetId]?.isStub ? 'box' : 'live',
        },
      };
      gates.push(gate);

      const pins = getGatePins(gate, tempProject);
      const declaredPorts = parsedPortNamesById.get(targetId);
      const targetGroups = parsedPortGroupsById.get(targetId);
      const connectSinglePin = (pin: PinDef, sigExpr: string) => {
        if (pin.dir === 'out') {
          const outSlice = parseSliceExpr(sigExpr, pm.params);
          if (outSlice) {
            const tmpNet = `__sub_${gid}_${pin.id}`;
            addNetDriver(netPinMap, tmpNet, { gateId: gid, pinId: pin.id });
            netWidths.set(tmpNet, pin.bitWidth);
            connectToLhsTarget(sigExpr, tmpNet, pin.bitWidth);
          } else {
            addNetDriver(netPinMap, sigExpr, { gateId: gid, pinId: pin.id });
          }
        } else if (pin.dir === 'inout') {
          addNetSink(netPinMap, sigExpr, { gateId: gid, pinId: pin.id });
          inoutNetNames.add(sigExpr);
        } else {
          const netName = buildExprGate(sigExpr, ctx, pin.bitWidth);
          addNetSink(netPinMap, netName, { gateId: gid, pinId: pin.id });
        }
      };

      const connectedPinNames = new Set<string>();
      const connectedGroupNames = new Set<string>();

      const connectGroupToSignal = (group: ParsedPortGroup, sigTrim: string) => {
        connectedGroupNames.add(group.groupName);
        const parentGroup = pm.portGroups?.get(sigTrim);
        const parentArr = pm.arrayDecls?.get(sigTrim);
        let bitOffset = 0;
        group.members.forEach((member, mIdx) => {
          const mPin = pins.find((p) => p.name === member.displayLabel);
          if (!mPin) return;
          connectedPinNames.add(mPin.name);
          let mappedSig: string;
          if (parentGroup && member.fieldName) {
            const matchedParent = parentGroup.members.find(
              (pm2) => pm2.fieldName === member.fieldName,
            );
            mappedSig = matchedParent ? matchedParent.portName : `${sigTrim}__${member.fieldName}`;
          } else if (parentGroup && parentGroup.members[mIdx]) {
            mappedSig = parentGroup.members[mIdx].portName;
          } else if (parentArr && parentArr.dims.length === 1) {
            const [plo] = parentArr.dims[0];
            mappedSig = `${sigTrim}__${plo + mIdx}`;
          } else if ((group.kind === 'struct' || group.kind === 'interface') && member.fieldName) {
            mappedSig = `${sigTrim}__${member.fieldName}`;
          } else {
            // Flat packed vector connected to expanded packed array/struct port -> slice
            const hi = bitOffset + member.bitWidth - 1;
            mappedSig = `${sigTrim}[${hi}:${bitOffset}]`;
          }
          bitOffset += member.bitWidth;
          connectSinglePin(mPin, mappedSig);
        });
      };

      inst.conns.forEach((conn, cIdx) => {
        const sigTrim = conn.signal.trim();
        if (!sigTrim) {
          // Explicitly unconnected `.port()`: mark connected so wildcard `.*` does not auto-wire it
          if (conn.portName) {
            connectedPinNames.add(conn.portName);
            connectedGroupNames.add(conn.portName);
          }
          return;
        }

        // Expand grouped array / struct / interface port connections (e.g. `.in_arr(src_arr)`, `.pkt(my_pkt)`, `.m_bus(link_if)`)
        const group = conn.portName ? targetGroups?.get(conn.portName) : undefined;
        if (group) {
          connectGroupToSignal(group, sigTrim);
          return;
        }

        const declaredPortName = declaredPorts?.[cIdx];
        const pin = conn.portName
          ? pins.find((p) => p.name === conn.portName)
          : declaredPortName
            ? pins.find((p) => p.name === declaredPortName)
            : pins[cIdx];
        if (!pin) {
          const msg = conn.portName
            ? `[${pm.name}] インスタンス "${inst.instName}" (${inst.moduleName}) に存在しないポート ".${conn.portName}" が指定されています`
            : `[${pm.name}] インスタンス "${inst.instName}" (${inst.moduleName}) の位置指定ポート #${cIdx + 1} が定義ポート数 (${pins.length}) を超えています`;
          warnOnce(ctx, `inst-bad-port:${inst.instName}:${conn.portName ?? cIdx}`, msg);
          return;
        }
        connectedPinNames.add(pin.name);

        // Warn when an instantiated port connects to a signal identifier not declared in the parent module
        const sigNoLit = sigTrim
          .replace(/\b\d+'s?[bhdoBHDO][0-9a-fA-FxXzZ_?]+\b/g, ' ')
          .replace(/'[01xXzZ]\b/g, ' ')
          .replace(/\$\w+/g, ' ');
        for (const idM of sigNoLit.matchAll(/\b([a-zA-Z_]\w*)\b/g)) {
          const id = idM[1];
          if (KEYWORDS.has(id) || declaredInParent.has(id)) continue;
          if (idM.index > 0 && sigNoLit[idM.index - 1] === '.') continue;
          warnOnce(
            ctx,
            `inst-undecl-sig:${inst.instName}:${pin.name}:${id}`,
            `[${pm.name}] インスタンス "${inst.instName}" (${inst.moduleName}) のポート ".${pin.name}" に未宣言の信号 "${id}" が接続されています`,
          );
        }

        const sigFlattened = pm.arrayDecls
          ? flattenArrayAccesses(sigTrim, pm.arrayDecls, pm.params, {
              allowDynamicMux: pin.dir === 'in',
              allowWholePacked: pin.dir === 'in',
            })
          : sigTrim;
        connectSinglePin(pin, sigFlattened);
      });

      // SystemVerilog wildcard implicit port connection (`.*`): auto-wire remaining matching ports
      if (inst.hasWildcard) {
        if (targetGroups) {
          for (const [gName, group] of targetGroups.entries()) {
            if (connectedGroupNames.has(gName)) continue;
            if (declaredInParent.has(gName)) {
              connectGroupToSignal(group, gName);
            }
          }
        }
        for (const pin of pins) {
          if (connectedPinNames.has(pin.name)) continue;
          if (declaredInParent.has(pin.name)) {
            connectedPinNames.add(pin.name);
            connectSinglePin(pin, pin.name);
          }
        }
      }
    }

    // 4b. Materialize per-bit / slice LHS assignments (`assign y[0] = ...; assign y[1] = ...;`) into merge SPLITTERs
    for (const [baseNet, slices] of lhsSliceAssigns.entries()) {
      const sorted = [...slices].sort((a, b) => a.lo - b.lo);
      const maxBit = Math.max(...sorted.map((s) => s.hi));
      const totalW = Math.max(netWidths.get(baseNet) ?? 1, maxBit + 1);
      netWidths.set(baseNet, totalW);

      const chunks: { width: number; net: string }[] = [];
      let cursor = 0;
      for (const sl of sorted) {
        if (sl.lo > cursor) {
          const gapW = sl.lo - cursor;
          const gapNet = buildExprGate(`${gapW}'b${'z'.repeat(gapW)}`, ctx, gapW);
          chunks.push({ width: gapW, net: gapNet });
        }
        if (sl.hi >= cursor) {
          const w = sl.hi - sl.lo + 1;
          chunks.push({ width: w, net: sl.srcNet });
          cursor = sl.hi + 1;
        }
      }
      if (cursor < totalW) {
        const tailW = totalW - cursor;
        const tailNet = buildExprGate(`${tailW}'b${'z'.repeat(tailW)}`, ctx, tailW);
        chunks.push({ width: tailW, net: tailNet });
      }

      if (chunks.length === 1 && chunks[0].width === totalW) {
        connectToLhsTarget(baseNet, chunks[0].net, totalW);
      } else if (chunks.length > 0) {
        const splId = uid('mrg');
        gates.push({
          id: splId,
          type: 'SPLITTER',
          x: 0,
          y: 0,
          rotation: 0,
          label: baseNet,
          props: {
            splitMode: 'merge',
            splitWidths: chunks.map((c) => c.width),
            bitWidth: totalW,
          },
        });
        chunks.forEach((ch, idx) => {
          addNetSink(netPinMap, ch.net, { gateId: splId, pinId: `b${idx}` });
        });
        addNetDriver(netPinMap, baseNet, { gateId: splId, pinId: 'bus' });
      }
    }

    // 4c. Resolve net-to-net `assign dst = src;` aliases cleanly regardless of declaration order!
    const resolvedAlias = new Set<number>();
    for (let pass = 0; pass < pendingAliases.length + 1; pass++) {
      let progress = false;
      for (let i = 0; i < pendingAliases.length; i++) {
        if (resolvedAlias.has(i)) continue;
        const al = pendingAliases[i];
        // For `assign dst = inout_src;` where `dst` has no independent drivers (e.g. `assign rx = dq;`),
        // attach `dst`'s sinks directly onto the bidirectional `inout_src` net so Z/0/1/X pass through verbatim!
        if (inoutNetNames.has(al.src) && !inoutNetNames.has(al.dst)) {
          const dstEntry = ensureNetEntry(netPinMap, al.dst);
          if (dstEntry.drivers.length === 0 && dstEntry.sinks.length > 0) {
            for (const sk of dstEntry.sinks) {
              addNetSink(netPinMap, al.src, sk);
            }
            dstEntry.sinks.length = 0;
            resolvedAlias.add(i);
            progress = true;
          }
          continue;
        }
        if (inoutNetNames.has(al.dst)) continue;
        const srcEntry = ensureNetEntry(netPinMap, al.src);
        if (srcEntry.drivers.length > 0) {
          for (const drv of srcEntry.drivers) {
            addNetDriver(netPinMap, al.dst, drv);
          }
          resolvedAlias.add(i);
          progress = true;
        }
      }
      if (!progress) break;
    }
    // Any remaining unresolved alias (e.g. undriven net or loop) gets an explicit BUF so topology stays visible
    for (let i = 0; i < pendingAliases.length; i++) {
      if (resolvedAlias.has(i)) continue;
      const al = pendingAliases[i];
      const bufId = uid('buf');
      gates.push({
        id: bufId,
        type: 'BUF',
        x: 0,
        y: 0,
        rotation: 0,
        label: '',
        props: { bitWidth: al.bw },
      });
      addNetSink(netPinMap, al.src, { gateId: bufId, pinId: 'in0' });
      addNetDriver(netPinMap, al.dst, { gateId: bufId, pinId: 'out' });
    }

    // 4c. Compact contiguous unused outputs on split-mode SPLITTER gates (e.g. MSB sign-bit extraction [15, 1])
    compactUnusedSplitterOutputs(gates, netPinMap);

    // 5. Run layered non-overlapping topological auto-layout!
    autoLayoutGates(gates, netPinMap, tempProject);

    // 6. Route wires cleanly with obstacle avoidance + dedicated top/bottom detour corridors
    //    for global CLK/RST rails and right-to-left CPU feedback loops!
    const wires: Wire[] = [];
    const gateMap = new Map(gates.map((g) => [g.id, g]));
    const gateBoxes = gates.map((g) => ({ id: g.id, ...getGateBounds(g, tempProject) }));
    const layoutTopY = gateBoxes.length > 0 ? Math.min(...gateBoxes.map((b) => b.y)) : 100;
    const layoutBottomY =
      gateBoxes.length > 0 ? Math.max(...gateBoxes.map((b) => b.y + b.height)) : 300;

    let topRailIndex = 0;
    let bottomRailIndex = 0;

    const getPinInfo = (ref: PinRef) => {
      const g = gateMap.get(ref.gateId);
      if (!g) return null;
      const pin = getGatePins(g, tempProject).find((p) => p.id === ref.pinId);
      if (!pin) return null;
      return {
        pos: getPinWorldPos(g, pin),
        side: getPinWorldSide(pin.side, g.rotation),
      };
    };

    /**
     * Returns true ONLY when no obstacle-free orthogonal Z-route exists between two forward pins
     * (i.e. at least one intermediate gate genuinely blocks direct routing between them).
     */
    const hasInterveningGate = (
      fromGateId: string,
      toGateId: string,
      fromPos: { x: number; y: number },
      toPos: { x: number; y: number },
    ): boolean => {
      const xStart = snapToGrid(fromPos.x + GRID_SIZE, GRID_SIZE);
      const xEnd = snapToGrid(toPos.x - GRID_SIZE, GRID_SIZE);
      if (xEnd < xStart) return false;
      const yMin = Math.min(fromPos.y, toPos.y);
      const yMax = Math.max(fromPos.y, toPos.y);
      const pad = 6;
      // Pre-filter to only boxes whose bounding box overlaps the wire's XY corridor!
      const others = gateBoxes.filter(
        (b) =>
          b.id !== fromGateId &&
          b.id !== toGateId &&
          b.x + b.width + pad > xStart &&
          b.x - pad < xEnd &&
          b.y + b.height + pad > yMin &&
          b.y - pad < yMax,
      );
      if (others.length === 0) return false;

      const horizBlocked = (x1: number, x2: number, y: number): boolean => {
        const lo = Math.min(x1, x2);
        const hi = Math.max(x1, x2);
        for (const b of others) {
          if (
            b.x + b.width + pad > lo &&
            b.x - pad < hi &&
            b.y - pad < y &&
            b.y + b.height + pad > y
          ) {
            return true;
          }
        }
        return false;
      };
      const vertBlocked = (x: number, y1: number, y2: number): boolean => {
        const lo = Math.min(y1, y2);
        const hi = Math.max(y1, y2);
        for (const b of others) {
          if (
            b.x - pad < x &&
            b.x + b.width + pad > x &&
            b.y + b.height + pad > lo &&
            b.y - pad < hi
          ) {
            return true;
          }
        }
        return false;
      };

      // If ANY grid-aligned vertical channel midX gives a completely obstacle-free Z-route, no detour is needed!
      for (let midX = xStart; midX <= xEnd; midX += GRID_SIZE) {
        if (
          !horizBlocked(xStart, midX, fromPos.y) &&
          !vertBlocked(midX, yMin, yMax) &&
          !horizBlocked(midX, xEnd, toPos.y)
        ) {
          return false;
        }
      }
      return true;
    };

    const tempDoc: CircuitDocument = { ...doc, wires };
    const batchRouter = createBatchWireRouter(tempDoc, tempProject, GRID_SIZE);
    let estimatedWireCount = 0;
    for (const entry of netPinMap.values()) {
      estimatedWireCount += Math.max(entry.sinks.length, entry.drivers.length);
    }
    const useFastRouting = estimatedWireCount > 240;
    const usedGlobalRailYs = new Set<number>();

    const computeSpanYBounds = (minX: number, maxX: number) => {
      const loX = Math.min(minX, maxX) - GRID_SIZE * 2;
      const hiX = Math.max(minX, maxX) + GRID_SIZE * 2;
      let top = Infinity;
      let bot = -Infinity;
      for (const b of gateBoxes) {
        if (b.x + b.width >= loX && b.x <= hiX) {
          top = Math.min(top, b.y);
          bot = Math.max(bot, b.y + b.height);
        }
      }
      return {
        top: Number.isFinite(top) ? top : layoutTopY,
        bot: Number.isFinite(bot) ? bot : layoutBottomY,
      };
    };

    for (const [netName, entry] of netPinMap.entries()) {
      const visibleLabel = netName.startsWith('__') ? undefined : netName;
      const isGlobalNet = isGlobalDistributionNet(netName, entry, gateMap);

      const validDrivers = entry.drivers
        .map((drv) => ({ ref: drv, info: getPinInfo(drv) }))
        .filter((x): x is { ref: PinRef; info: NonNullable<ReturnType<typeof getPinInfo>> } =>
          Boolean(x.info),
        );

      // Sort sinks left-to-right for global bus rail, or farthest-first (main spine first!) for normal nets
      // so the longest trunk is established cleanly before intermediate sinks drop perpendicular T-stubs!
      const primaryPos = validDrivers[0]?.info.pos;
      const sortedSinks = entry.sinks
        .map((sink) => ({ ref: sink, info: getPinInfo(sink) }))
        .filter((x): x is { ref: PinRef; info: NonNullable<ReturnType<typeof getPinInfo>> } =>
          Boolean(x.info),
        )
        .sort((a, b) => {
          if (isGlobalNet) return a.info.pos.x - b.info.pos.x;
          if (primaryPos) {
            const da = Math.abs(a.info.pos.x - primaryPos.x);
            const db = Math.abs(b.info.pos.x - primaryPos.x);
            if (db !== da) return db - da;
          }
          return a.info.pos.y - b.info.pos.y;
        });

      // Allocate a single straight horizontal bus rail for global CLK/RST nets:
      // prefer the NEAREST completely unobstructed internal horizontal corridor close to the pins
      // before falling back to top/bottom span edges (eliminates both wiggly weaving and sky detours!).
      let sharedGlobalRailY: number | undefined;
      const ensureGlobalRailY = (): number => {
        if (sharedGlobalRailY === undefined) {
          const allPts = [...validDrivers, ...sortedSinks].map((x) => x.info.pos);
          const xs = allPts.map((p) => p.x);
          const ys = allPts.map((p) => p.y);
          const netMinX = xs.length > 0 ? Math.min(...xs) : 0;
          const netMaxX = xs.length > 0 ? Math.max(...xs) : 0;
          const avgPinY = ys.length > 0 ? ys.reduce((a, b) => a + b, 0) / ys.length : layoutTopY;
          const span = computeSpanYBounds(netMinX, netMaxX);

          const topCand = snapToGrid(span.top - 40, GRID_SIZE);
          const botCand = snapToGrid(span.bot + 40, GRID_SIZE);
          const isRailFree = (cy: number) =>
            !usedGlobalRailYs.has(cy) &&
            !gateBoxes.some(
              (b) =>
                b.x + b.width >= netMinX - GRID_SIZE &&
                b.x <= netMaxX + GRID_SIZE &&
                cy >= b.y - 10 &&
                cy <= b.y + b.height + 10,
            );

          // 1. Search outward from avgPinY inside [topCand..botCand] for an unobstructed straight corridor!
          const startY = snapToGrid(avgPinY, GRID_SIZE);
          const maxR = Math.max(Math.abs(startY - topCand), Math.abs(botCand - startY));
          let chosenY: number | undefined;
          for (let r = 0; r <= maxR; r += GRID_SIZE) {
            const cands = r === 0 ? [startY] : [startY - r, startY + r];
            for (const cy of cands) {
              if (cy < topCand || cy > botCand) continue;
              if (isRailFree(cy)) {
                chosenY = cy;
                break;
              }
            }
            if (chosenY !== undefined) break;
          }

          // 2. Fallback: step outward beyond top/bottom span bounds
          if (chosenY === undefined) {
            const useBottom = Math.abs(avgPinY - botCand) + 120 < Math.abs(avgPinY - topCand);
            let candY = useBottom ? botCand : topCand;
            const step = useBottom ? GRID_SIZE : -GRID_SIZE;
            for (let tries = 0; tries < 24; tries++) {
              if (isRailFree(candY)) break;
              candY += step;
            }
            chosenY = candY;
          }
          usedGlobalRailYs.add(chosenY);
          sharedGlobalRailY = chosenY;
        }
        return sharedGlobalRailY;
      };

      // When a global CLK/RST net fans out to >= 3 sinks (or any sink requires detouring), route ALL
      // sinks onto the single shared straight horizontal bus rail so the clock/reset tree never weaves!
      const useUnifiedGlobalRail =
        isGlobalNet &&
        validDrivers.length > 0 &&
        sortedSinks.length >= 2 &&
        (sortedSinks.length >= 3 ||
          sortedSinks.some(({ ref: sink, info: toInfo }) => {
            const drv = validDrivers[0];
            const fb = drv.info.pos.x >= toInfo.pos.x - GRID_SIZE;
            return fb || hasInterveningGate(drv.ref.gateId, sink.gateId, drv.info.pos, toInfo.pos);
          }));

      const routeConnection = (
        fromRef: PinRef,
        fromInfo: NonNullable<ReturnType<typeof getPinInfo>>,
        toRef: PinRef,
        toInfo: NonNullable<ReturnType<typeof getPinInfo>>,
      ) => {
        const isFeedback = fromInfo.pos.x >= toInfo.pos.x - GRID_SIZE;
        const fromGate = gateMap.get(fromRef.gateId);
        const toGate = gateMap.get(toRef.gateId);
        const isMacroSubcircuitFeedback =
          isFeedback && fromGate?.type === 'SUBCIRCUIT' && toGate?.type === 'SUBCIRCUIT';

        let preferredDetourY: number | undefined;
        let allowSharedDetourY = false;

        if (useUnifiedGlobalRail) {
          preferredDetourY = ensureGlobalRailY();
          allowSharedDetourY = true;
        } else if (isMacroSubcircuitFeedback) {
          // Right-to-left macro SUBCIRCUIT feedback loop (e.g. CPU WB->RF or EX->PC): detour cleanly below spanned modules
          const span = computeSpanYBounds(fromInfo.pos.x, toInfo.pos.x);
          preferredDetourY = snapToGrid(span.bot + 40 + bottomRailIndex++ * GRID_SIZE, GRID_SIZE);
          allowSharedDetourY = false;
        }
        // Local register/gate feedback loops and normal forward wires route locally via A* / nearest open corridor
        // instead of detouring all the way to the extreme top or bottom of the canvas!

        const pts = batchRouter.route(fromInfo.pos, toInfo.pos, {
          startSide: fromInfo.side,
          endSide: toInfo.side,
          routeMode: 'grid',
          preferredDetourY,
          allowSharedDetourY,
          fastMode: useFastRouting,
          netKey: `${fromRef.gateId}:${fromRef.pinId}`,
        });
        wires.push({
          id: uid('w'),
          from: fromRef,
          to: toRef,
          points: pts,
          netLabel: visibleLabel,
          routeMode: 'grid',
        });
      };

      if (validDrivers.length > 0 && sortedSinks.length > 0) {
        // Primary driver connects to every sink on the net
        const primary = validDrivers[0];
        for (const { ref: sink, info: toInfo } of sortedSinks) {
          routeConnection(primary.ref, primary.info, sink, toInfo);
        }

        // Additional drivers (e.g. multi-driver tri-state bus) tie cleanly onto the first sink of the same net
        const anchorSink = sortedSinks[0];
        for (let di = 1; di < validDrivers.length; di++) {
          const extra = validDrivers[di];
          routeConnection(extra.ref, extra.info, anchorSink.ref, anchorSink.info);
        }
      } else {
        // Fallback for stub-to-stub / passive nets where all pins were classified as sinks (or all drivers)
        const endpoints = validDrivers.length >= 2 ? validDrivers : sortedSinks;
        if (endpoints.length >= 2) {
          const sortedEps = [...endpoints].sort(
            (a, b) => a.info.pos.x - b.info.pos.x || a.info.pos.y - b.info.pos.y,
          );
          const anchor = sortedEps[0];
          for (let ei = 1; ei < sortedEps.length; ei++) {
            const peer = sortedEps[ei];
            routeConnection(anchor.ref, anchor.info, peer.ref, peer.info);
          }
        }
      }
    }

    doc.wires = wires;
  }

  // Pick top module (the one not instantiated by any other parsed module, or the last one)
  const topCircuitId = nameToId.get(topCandidate.name)!;

  // Return newly synthesized modules & stubs (excluding pre-existing reused circuits)
  const outCircuits = Object.values(tempProject.circuits).filter(
    (c) => !reusedExistingIds.has(c.id),
  );

  const moduleCircuitIds = parsed.map((pm) => nameToId.get(pm.name)!);
  const stubCircuitIds = Array.from(stubCircuits.values()).map((s) => s.id);
  const hdlProject: HdlProjectBundle = {
    id: hdlProjectId,
    name: options?.projectName?.trim() || topCandidate.name,
    files: validFiles.map((f, idx) => ({
      name:
        f.name.trim() ||
        (validFiles.length === 1 ? `${topCandidate.name}.sv` : `file_${idx + 1}.sv`),
      content: f.content,
    })),
    topModuleName: topCandidate.name,
    topCircuitId,
    moduleCircuitIds,
    stubCircuitIds,
  };

  return {
    circuits: outCircuits,
    topCircuitId,
    hdlProject,
    warnings,
  };
}

/**
 * Re-synthesize an existing circuit in-place from edited Verilog / SystemVerilog source,
 * preserving its circuit ID (so parent module instances stay connected!) and resolving any
 * other modules already present in the project.
 */
export function resynthesizeCircuitFromHdl(
  circuitId: string,
  newSource: string,
  project: ProjectDocument,
): ImportResult {
  const existing = project.circuits[circuitId];
  const result = importVerilogFilesToCircuits(
    [{ name: existing?.hdlFileName ?? '', content: newSource }],
    {
      existingCircuits: project.circuits,
      preserveCircuitId: circuitId,
      hdlProjectId: existing?.hdlProjectId,
    },
  );
  // Preserve original filename, exact user source text, & project membership metadata; clear divergence flag
  for (const c of result.circuits) {
    if (c.id === circuitId) {
      if (existing?.hdlFileName && !c.hdlFileName) c.hdlFileName = existing.hdlFileName;
      if (result.circuits.filter((x) => !x.isStub).length <= 1) {
        c.hdlSource = newSource;
      }
      c.hdlProjectId = existing?.hdlProjectId;
      c.hdlDiverged = false;
    }
  }
  return result;
}

/**
 * Re-synthesize an entire multi-file HDL Project Bundle in-place, preserving circuit IDs
 * for every matching module name and updating the designated top module!
 */
export function resynthesizeHdlProject(
  hdlProjectId: string,
  files: HdlSourceFile[],
  topModuleName: string | undefined,
  project: ProjectDocument,
): ImportResult {
  const existingBundle = project.hdlProjects?.[hdlProjectId];
  const preserveMap = new Map<string, string>();
  const otherCircuits: Record<string, CircuitDocument> = {};
  const bundleIds = new Set<string>([
    ...(existingBundle?.moduleCircuitIds ?? []),
    ...(existingBundle?.stubCircuitIds ?? []),
  ]);

  for (const c of Object.values(project.circuits)) {
    if (bundleIds.has(c.id)) {
      if (!c.isStub) preserveMap.set(c.name, c.id);
    } else {
      otherCircuits[c.id] = c;
    }
  }

  return importVerilogFilesToCircuits(files, {
    existingCircuits: otherCircuits,
    preserveIdByModuleName: preserveMap,
    topModuleName: topModuleName || existingBundle?.topModuleName,
    projectName: existingBundle?.name,
    hdlProjectId,
  });
}

// ============================================================================
// Netlist Exporters (Verilog, JSON Netlist, Graphviz DOT)
// ============================================================================

function sanitizeIdent(s: string, fallback: string): string {
  const normalized = overbarToIdentString(s);
  const cleaned = normalized.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(\d)/, '_$1');
  return cleaned || fallback;
}

interface ExportNetInfo {
  netName: string;
  bitWidth: number;
  connections: { gateId: string; gateLabel: string; pinId: string; pinName: string; dir: string }[];
}

function extractFlatNetlist(
  circuit: CircuitDocument,
  project: ProjectDocument,
): {
  nets: ExportNetInfo[];
  pinToNetName: Map<string, string>;
} {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const initial = parent.get(x);
    if (initial === undefined) {
      parent.set(x, x);
      return x;
    }
    let p: string = initial;
    while (p !== parent.get(p)) {
      const gp: string = parent.get(p) ?? p;
      parent.set(p, gp);
      p = gp;
    }
    parent.set(x, p);
    return p;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const labelHints = new Map<string, string>();
  const posMap = new Map<string, string>();

  for (const g of circuit.gates) {
    const pins = getGatePins(g, project);
    for (const p of pins) {
      const pk = `${g.id}:${p.id}`;
      const node = `pin:${pk}`;
      find(node);
      const pos = getPinWorldPos(g, p);
      const xy = `${Math.round(pos.x)},${Math.round(pos.y)}`;
      const ex = posMap.get(xy);
      if (ex) union(ex, node);
      else posMap.set(xy, node);

      if (g.type === 'TUNNEL' && g.props.netName) {
        union(node, `lbl:${g.props.netName}`);
        labelHints.set(`lbl:${g.props.netName}`, g.props.netName);
      }
      if (
        (g.type === 'MODULE_IN' || g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT') &&
        g.label
      ) {
        labelHints.set(node, g.label);
      }
    }
  }

  for (const w of circuit.wires) {
    const wn = `wire:${w.id}`;
    find(wn);
    if (w.from) union(wn, `pin:${w.from.gateId}:${w.from.pinId}`);
    if (w.to) union(wn, `pin:${w.to.gateId}:${w.to.pinId}`);
    if (w.netLabel) {
      union(wn, `lbl:${w.netLabel}`);
      labelHints.set(`lbl:${w.netLabel}`, w.netLabel);
    }
    if (w.points.length >= 2) {
      for (const ep of [w.points[0], w.points[w.points.length - 1]]) {
        const xy = `${Math.round(ep.x)},${Math.round(ep.y)}`;
        const ex = posMap.get(xy);
        if (ex) union(ex, wn);
        else posMap.set(xy, wn);
      }
    }
  }

  const rootName = new Map<string, string>();
  const usedNames = new Set<string>();
  for (const [node, hint] of labelHints.entries()) {
    const r = find(node);
    const base = sanitizeIdent(hint, 'net');
    if (!rootName.has(r) && !usedNames.has(base)) {
      rootName.set(r, base);
      usedNames.add(base);
    }
  }

  const netsByRoot = new Map<string, ExportNetInfo>();
  const pinToNetName = new Map<string, string>();
  let netCounter = 0;

  for (const g of circuit.gates) {
    const pins = getGatePins(g, project);
    for (const p of pins) {
      const pk = `${g.id}:${p.id}`;
      const r = find(`pin:${pk}`);
      let info = netsByRoot.get(r);
      if (!info) {
        let name = rootName.get(r);
        if (!name) {
          do {
            name = `n_${netCounter++}`;
          } while (usedNames.has(name));
          usedNames.add(name);
        }
        info = { netName: name, bitWidth: p.bitWidth, connections: [] };
        netsByRoot.set(r, info);
      }
      if (p.bitWidth > info.bitWidth) info.bitWidth = p.bitWidth;
      info.connections.push({
        gateId: g.id,
        gateLabel: g.label || g.type,
        pinId: p.id,
        pinName: p.name,
        dir: p.dir,
      });
      pinToNetName.set(pk, info.netName);
    }
  }

  return { nets: Array.from(netsByRoot.values()), pinToNetName };
}

export function exportVerilog(project: ProjectDocument, circuitId: string): string {
  const visited = new Set<string>();
  const chunks: string[] = [
    `// Generated by SchaltFlow Logic (Verilog-2001 / IEEE 1364-2001)`,
    `// Project: ${project.name}`,
    ``,
  ];

  const widthRange = (w: number): string => (w > 1 ? `[${w - 1}:0] ` : '');

  const emitCircuit = (cid: string) => {
    if (visited.has(cid)) return;
    visited.add(cid);
    const circuit = project.circuits[cid];
    if (!circuit || circuit.isStub) return;

    for (const g of circuit.gates) {
      if (g.type === 'SUBCIRCUIT' && g.props.subcircuitId) {
        emitCircuit(g.props.subcircuitId);
      }
    }

    const { nets, pinToNetName } = extractFlatNetlist(circuit, project);
    const modName = sanitizeIdent(circuit.name, 'top_module');

    const netPinCounts = new Map<string, number>();
    for (const n of nets) netPinCounts.set(n.netName, n.connections.length);

    const usedIdents = new Set<string>();
    const allocIdent = (base: string, fallback: string): string => {
      const clean = sanitizeIdent(base, fallback);
      if (!usedIdents.has(clean)) {
        usedIdents.add(clean);
        return clean;
      }
      let suffix = 2;
      while (usedIdents.has(`${clean}_${suffix}`)) suffix++;
      const unique = `${clean}_${suffix}`;
      usedIdents.add(unique);
      return unique;
    };

    const portGates = circuit.gates.filter(
      (g) => g.type === 'MODULE_IN' || g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT',
    );
    const portNames = new Set<string>();
    const portNameByGateId = new Map<string, string>();
    const portDecls: string[] = [];

    for (const pg of portGates) {
      const dir =
        pg.type === 'MODULE_IN' ? 'input ' : pg.type === 'MODULE_INOUT' ? 'inout ' : 'output';
      const w = pg.props.bitWidth ?? 1;
      const pname = allocIdent(pg.label || pg.id, pg.id);
      portNames.add(pname);
      portNameByGateId.set(pg.id, pname);
      portDecls.push(`  ${dir} wire ${widthRange(w)}${pname}`);
    }

    if (portDecls.length > 0) {
      chunks.push(`module ${modName} (`);
      chunks.push(portDecls.join(',\n'));
      chunks.push(`);`);
    } else {
      chunks.push(`module ${modName};`);
    }

    const wireDecls: string[] = [];
    for (const net of nets) {
      if (portNames.has(net.netName)) continue;
      if (net.connections.length <= 1) continue;
      usedIdents.add(net.netName);
      wireDecls.push(`  wire ${widthRange(net.bitWidth)}${net.netName};`);
    }

    const localDecls: string[] = [];
    const bodyLines: string[] = [];

    for (const pg of portGates) {
      const pname = portNameByGateId.get(pg.id) ?? sanitizeIdent(pg.label || pg.id, pg.id);
      if (pg.type === 'MODULE_IN') {
        const net = pinToNetName.get(`${pg.id}:out`);
        if (net && net !== pname && (netPinCounts.get(net) ?? 0) > 1) {
          bodyLines.push(`  assign ${net} = ${pname};`);
        }
      } else if (pg.type === 'MODULE_INOUT') {
        const net = pinToNetName.get(`${pg.id}:io`);
        if (net && net !== pname && (netPinCounts.get(net) ?? 0) > 1) {
          bodyLines.push(`  alias ${pname} = ${net};`);
        }
      } else {
        const net = pinToNetName.get(`${pg.id}:in`);
        if (net && net !== pname && (netPinCounts.get(net) ?? 0) > 1) {
          bodyLines.push(`  assign ${pname} = ${net};`);
        }
      }
    }

    let idx = 0;
    for (const g of circuit.gates) {
      if (
        g.type === 'MODULE_IN' ||
        g.type === 'MODULE_OUT' ||
        g.type === 'MODULE_INOUT' ||
        g.type === 'TUNNEL'
      ) {
        continue;
      }
      const getConnectedNet = (pinId: string): string | null => {
        const n = pinToNetName.get(`${g.id}:${pinId}`);
        if (!n || (netPinCounts.get(n) ?? 0) <= 1) return null;
        return n;
      };
      const getNet = (pinId: string, fallback = "1'bz"): string =>
        getConnectedNet(pinId) ?? fallback;
      const getOutNet = (pinId: string): string | null => getConnectedNet(pinId);
      const instBase = g.label || `${g.type.toLowerCase()}_${idx++}`;
      const inst = allocIdent(instBase, `u_${idx++}`);

      const formatResetLit = (raw: string | undefined, width: number): string => {
        const trimmed = raw?.trim();
        if (!trimmed || trimmed === '0') return `${width}'d0`;
        const lv = fromLiteral(trimmed, width);
        return `${width}'b${toBinString(lv).toLowerCase()}`;
      };
      const buildClkSens = (
        clk: string,
        rst: string | null,
        activeLow: boolean,
        syncReset: boolean,
      ): string => {
        if (!rst || syncReset) return `posedge ${clk}`;
        return `posedge ${clk} or ${activeLow ? 'negedge' : 'posedge'} ${rst}`;
      };
      const buildRstCond = (rst: string, activeLow: boolean): string =>
        activeLow ? `!${rst}` : rst;

      switch (g.type) {
        case 'AND':
        case 'OR':
        case 'XOR':
        case 'NAND':
        case 'NOR':
        case 'XNOR': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 1;
          const n = Math.max(2, Math.min(8, g.props.inputCount ?? 2));
          const ins = Array.from({ length: n }, (_, i) => getNet(`in${i}`, `${bw}'d0`));
          const opMap: Record<string, string> = {
            AND: '&',
            NAND: '&',
            OR: '|',
            NOR: '|',
            XOR: '^',
            XNOR: '^',
          };
          const expr = ins.join(` ${opMap[g.type]} `);
          const inv =
            g.type === 'NAND' || g.type === 'NOR' || g.type === 'XNOR' ? `~(${expr})` : expr;
          bodyLines.push(`  assign ${out} = ${inv};`);
          break;
        }
        case 'NOT': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 1;
          bodyLines.push(`  assign ${out} = ~${getNet('in0', `${bw}'d0`)};`);
          break;
        }
        case 'BUF': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 1;
          bodyLines.push(`  assign ${out} = ${getNet('in0', `${bw}'d0`)};`);
          break;
        }
        case 'TRIBUF':
        case 'TRIINV': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 1;
          const enRaw = getNet('en', "1'b0");
          const enExpr = g.props.enActiveLow ? `(~(${enRaw}))` : enRaw;
          const inRaw = getNet('in0', `${bw}'d0`);
          const dataExpr = g.type === 'TRIINV' ? `(~(${inRaw}))` : inRaw;
          bodyLines.push(`  assign ${out} = ${enExpr} ? ${dataExpr} : ${bw}'b${'z'.repeat(bw)};`);
          break;
        }
        case 'REDUCE': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 4;
          const opMap: Record<string, string> = {
            and: '&',
            or: '|',
            xor: '^',
            nand: '~&',
            nor: '~|',
            xnor: '~^',
          };
          const op = opMap[g.props.reduceOp ?? 'or'] ?? '|';
          bodyLines.push(`  assign ${out} = ${op}${getNet('in0', `${bw}'d0`)};`);
          break;
        }
        case 'CONST':
        case 'TOGGLE': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 1;
          const lv = fromLiteral(g.props.value ?? '0', bw);
          bodyLines.push(`  assign ${out} = ${bw}'b${toBinString(lv).toLowerCase()};`);
          break;
        }
        case 'BUTTON': {
          const out = getOutNet('out');
          if (!out) break;
          bodyLines.push(`  assign ${out} = 1'b0; // BUTTON ${inst}`);
          break;
        }
        case 'CLOCK': {
          const out = getOutNet('out');
          bodyLines.push(
            `  // CLOCK ${inst} (connect external FPGA clock pin to net ${out ?? 'unconnected'})`,
          );
          break;
        }
        case 'HALF_ADDER': {
          const sOut = getOutNet('s');
          const cOut = getOutNet('c');
          if (!sOut && !cOut) break;
          const a = getNet('a', "1'b0");
          const b = getNet('b', "1'b0");
          if (sOut && cOut) {
            bodyLines.push(`  assign {${cOut}, ${sOut}} = ${a} + ${b};`);
          } else if (sOut) {
            bodyLines.push(`  assign ${sOut} = ${a} + ${b};`);
          } else if (cOut) {
            const unusedS = allocIdent(`${inst}_unused_s`, `unused_s_${idx++}`);
            localDecls.push(`  wire ${unusedS};`);
            bodyLines.push(`  assign {${cOut}, ${unusedS}} = ${a} + ${b};`);
          }
          break;
        }
        case 'FULL_ADDER':
        case 'ADDER': {
          const sOut = getOutNet('s');
          const cOut = getOutNet('cout');
          if (!sOut && !cOut) break;
          const bw = g.type === 'FULL_ADDER' ? 1 : (g.props.bitWidth ?? 4);
          const a = getNet('a', `${bw}'d0`);
          const b = getNet('b', `${bw}'d0`);
          const rhs =
            g.type === 'ADDER' && g.props.hasCarryIn === false
              ? `${a} + ${b}`
              : `${a} + ${b} + ${getNet('cin', "1'b0")}`;
          if (sOut && cOut) {
            bodyLines.push(`  assign {${cOut}, ${sOut}} = ${rhs};`);
          } else if (sOut) {
            bodyLines.push(`  assign ${sOut} = ${rhs};`);
          } else if (cOut) {
            const unusedS = allocIdent(`${inst}_unused_s`, `unused_s_${idx++}`);
            localDecls.push(`  wire ${widthRange(bw)}${unusedS};`);
            bodyLines.push(`  assign {${cOut}, ${unusedS}} = ${rhs};`);
          }
          break;
        }
        case 'SUBTRACTOR': {
          const dOut = getOutNet('d');
          const bOut = getOutNet('bout');
          if (!dOut && !bOut) break;
          const bw = g.props.bitWidth ?? 4;
          const a = getNet('a', `${bw}'d0`);
          const b = getNet('b', `${bw}'d0`);
          const rhs =
            g.props.hasBorrowIn === true ? `${a} - ${b} - ${getNet('bin', "1'b0")}` : `${a} - ${b}`;
          if (dOut && bOut) {
            bodyLines.push(`  assign {${bOut}, ${dOut}} = ${rhs};`);
          } else if (dOut) {
            bodyLines.push(`  assign ${dOut} = ${rhs};`);
          } else if (bOut) {
            const unusedD = allocIdent(`${inst}_unused_d`, `unused_d_${idx++}`);
            localDecls.push(`  wire ${widthRange(bw)}${unusedD};`);
            bodyLines.push(`  assign {${bOut}, ${unusedD}} = ${rhs};`);
          }
          break;
        }
        case 'MULTIPLIER': {
          const pOut = getOutNet('p');
          if (!pOut) break;
          const bw = g.props.bitWidth ?? 4;
          const a = getNet('a', `${bw}'d0`);
          const b = getNet('b', `${bw}'d0`);
          if (g.props.signed) {
            bodyLines.push(`  assign ${pOut} = $signed(${a}) * $signed(${b});`);
          } else {
            bodyLines.push(`  assign ${pOut} = ${a} * ${b};`);
          }
          break;
        }
        case 'SHIFTER': {
          const out = getOutNet('out');
          if (!out) break;
          const bw = g.props.bitWidth ?? 4;
          const shamtW = Math.max(1, Math.ceil(Math.log2(Math.max(2, bw))));
          const src = getNet('in', `${bw}'d0`);
          const shamt = getNet('shamt', `${shamtW}'d0`);
          const mode = g.props.shiftMode ?? 'shl';
          if (mode === 'ashr') {
            bodyLines.push(`  assign ${out} = $signed(${src}) >>> ${shamt};`);
          } else if (mode === 'shr') {
            bodyLines.push(`  assign ${out} = ${src} >> ${shamt};`);
          } else {
            bodyLines.push(`  assign ${out} = ${src} << ${shamt};`);
          }
          break;
        }
        case 'MUX': {
          const out = getOutNet('out');
          if (!out) break;
          const { channels, selectBits: selBits } = getMuxConfig(g.props);
          const sel = getNet('sel', `${selBits}'d0`);
          const bw = g.props.bitWidth ?? 1;
          if (channels === 2 && selBits === 1) {
            bodyLines.push(
              `  assign ${out} = ${sel} ? ${getNet('d1', `${bw}'d0`)} : ${getNet('d0', `${bw}'d0`)};`,
            );
          } else {
            const fullSlots = 1 << selBits;
            let expr =
              channels === fullSlots
                ? getNet(`d${channels - 1}`, `${bw}'d0`)
                : `${bw}'b${'x'.repeat(bw)}`;
            const startIdx = channels === fullSlots ? channels - 2 : channels - 1;
            for (let i = startIdx; i >= 0; i--) {
              expr = `(${sel} == ${selBits}'d${i}) ? ${getNet(`d${i}`, `${bw}'d0`)} : (${expr})`;
            }
            bodyLines.push(`  assign ${out} = ${expr};`);
          }
          break;
        }
        case 'DEMUX': {
          const { channels, selectBits: selBits } = getMuxConfig(g.props);
          const bw = g.props.bitWidth ?? 1;
          const din = getNet('in', `${bw}'d0`);
          const sel = getNet('sel', `${selBits}'d0`);
          for (let i = 0; i < channels; i++) {
            const out = getOutNet(`y${i}`);
            if (!out) continue;
            bodyLines.push(`  assign ${out} = (${sel} == ${selBits}'d${i}) ? ${din} : ${bw}'d0;`);
          }
          break;
        }
        case 'DECODER': {
          const selBits = Math.max(1, Math.min(3, g.props.selectBits ?? 2));
          const outs = 1 << selBits;
          const sel = getNet('sel', `${selBits}'d0`);
          const en = getConnectedNet('en');
          for (let i = 0; i < outs; i++) {
            const out = getOutNet(`y${i}`);
            if (!out) continue;
            const cond = en
              ? `${en} && (${sel} == ${selBits}'d${i})`
              : `(${sel} == ${selBits}'d${i})`;
            bodyLines.push(`  assign ${out} = ${cond};`);
          }
          break;
        }
        case 'PRIORITY_ENCODER': {
          const yOut = getOutNet('y');
          const vOut = getOutNet('valid');
          if (!yOut && !vOut) break;
          const selBits = Math.max(2, Math.min(3, g.props.selectBits ?? 2));
          const ins = 1 << selBits;
          const yVar = allocIdent(`${inst}_y`, `penc_y_${idx++}`);
          const vVar = allocIdent(`${inst}_v`, `penc_v_${idx++}`);
          localDecls.push(`  reg ${widthRange(selBits)}${yVar};`);
          localDecls.push(`  reg ${vVar};`);
          bodyLines.push(`  always @(*) begin`);
          for (let i = ins - 1; i >= 0; i--) {
            const di = getNet(`d${i}`, "1'b0");
            const prefix = i === ins - 1 ? 'if' : 'else if';
            bodyLines.push(`    ${prefix} (${di}) begin`);
            bodyLines.push(`      ${yVar} = ${selBits}'d${i};`);
            bodyLines.push(`      ${vVar} = 1'b1;`);
            bodyLines.push(`    end`);
          }
          bodyLines.push(`    else begin`);
          bodyLines.push(`      ${yVar} = ${selBits}'d0;`);
          bodyLines.push(`      ${vVar} = 1'b0;`);
          bodyLines.push(`    end`);
          bodyLines.push(`  end`);
          if (yOut) bodyLines.push(`  assign ${yOut} = ${yVar};`);
          if (vOut) bodyLines.push(`  assign ${vOut} = ${vVar};`);
          break;
        }
        case 'COMPARATOR': {
          const bw = g.props.bitWidth ?? 4;
          const a = getNet('a', `${bw}'d0`);
          const b = getNet('b', `${bw}'d0`);
          const aCmp = g.props.signed ? `$signed(${a})` : a;
          const bCmp = g.props.signed ? `$signed(${b})` : b;
          const lt = getOutNet('lt');
          const eq = getOutNet('eq');
          const gt = getOutNet('gt');
          if (lt) bodyLines.push(`  assign ${lt} = (${aCmp} < ${bCmp});`);
          if (eq) bodyLines.push(`  assign ${eq} = (${a} == ${b});`);
          if (gt) bodyLines.push(`  assign ${gt} = (${aCmp} > ${bCmp});`);
          break;
        }
        case 'SPLITTER': {
          const widths = g.props.splitWidths ?? [1, 1, 1, 1];
          const total = widths.reduce((a, b) => a + b, 0);
          const isSplit = (g.props.splitMode ?? 'split') === 'split';
          if (isSplit) {
            const bus = getNet('bus', `${total}'d0`);
            let cursor = 0;
            widths.forEach((w, i) => {
              const out = getOutNet(`b${i}`);
              if (out) {
                const slice =
                  w === total && cursor === 0
                    ? bus
                    : w === 1
                      ? `${bus}[${cursor}]`
                      : `${bus}[${cursor + w - 1}:${cursor}]`;
                bodyLines.push(`  assign ${out} = ${slice};`);
              }
              cursor += w;
            });
          } else {
            const busOut = getOutNet('bus');
            if (busOut) {
              // LogicFlow bits[0] is LSB -> b0 is LSB, b_{n-1} is MSB -> Verilog concat is MSB-first
              const parts: string[] = [];
              for (let i = widths.length - 1; i >= 0; i--) {
                const w = widths[i];
                parts.push(getNet(`b${i}`, `${w}'d0`));
              }
              const rhs = parts.length === 1 ? parts[0] : `{${parts.join(', ')}}`;
              bodyLines.push(`  assign ${busOut} = ${rhs};`);
            }
          }
          break;
        }
        case 'BIT_EXT': {
          const out = getOutNet('out');
          if (!out) break;
          const inW = Math.max(1, Math.min(64, g.props.inBitWidth ?? 4));
          const outW = Math.max(1, Math.min(64, g.props.outBitWidth ?? 8));
          const src = getNet('in', `${inW}'d0`);
          if (outW === inW) {
            bodyLines.push(`  assign ${out} = ${src};`);
          } else if (outW < inW) {
            bodyLines.push(
              `  assign ${out} = ${outW === 1 ? `${src}[0]` : `${src}[${outW - 1}:0]`};`,
            );
          } else {
            const padW = outW - inW;
            if ((g.props.extMode ?? 'sign') === 'sign') {
              const signBit = inW === 1 ? src : `${src}[${inW - 1}]`;
              bodyLines.push(`  assign ${out} = {{${padW}{${signBit}}}, ${src}};`);
            } else {
              bodyLines.push(`  assign ${out} = {${padW}'d0, ${src}};`);
            }
          }
          break;
        }
        case 'IFACE_BUNDLE': {
          const fields = g.props.interfaceFields ?? [];
          const total = getInterfaceTotalWidth(g.props);
          const isPack = (g.props.bundleMode ?? 'pack') === 'pack';
          if (isPack) {
            const bundleOut = getOutNet('bundle');
            if (bundleOut && fields.length > 0) {
              const parts: string[] = [];
              for (let i = fields.length - 1; i >= 0; i--) {
                const w = Math.max(1, fields[i].bitWidth);
                parts.push(getNet(`f_${i}`, `${w}'d0`));
              }
              const rhs = parts.length === 1 ? parts[0] : `{${parts.join(', ')}}`;
              bodyLines.push(`  assign ${bundleOut} = ${rhs};`);
            }
          } else {
            const bundleIn = getNet('bundle', `${total}'d0`);
            let cursor = 0;
            fields.forEach((f, i) => {
              const w = Math.max(1, f.bitWidth);
              const out = getOutNet(`f_${i}`);
              if (out) {
                const slice =
                  w === total && cursor === 0
                    ? bundleIn
                    : w === 1
                      ? `${bundleIn}[${cursor}]`
                      : `${bundleIn}[${cursor + w - 1}:${cursor}]`;
                bodyLines.push(`  assign ${out} = ${slice};`);
              }
              cursor += w;
            });
          }
          break;
        }
        case 'D_FF':
        case 'REGISTER': {
          const qOut = getOutNet('q');
          const qnOut = g.type === 'D_FF' ? getOutNet('qn') : null;
          if (!qOut && !qnOut) break;
          const bw = g.props.bitWidth ?? (g.type === 'REGISTER' ? 4 : 1);
          const clk = getNet('clk', "1'b0");
          const d = getNet('d', `${bw}'d0`);
          const rstPin = g.type === 'REGISTER' ? 'clr' : 'rst';
          const rst = getConnectedNet(rstPin);
          const rstLow = Boolean(g.props.resetActiveLow);
          const syncRst = Boolean(g.props.syncReset);
          const rstLit = formatResetLit(g.props.resetValue, bw);
          const en = g.props.hasEnable !== false ? getConnectedNet('en') : null;
          const regVar = allocIdent(`${inst}_q`, `q_reg_${idx++}`);

          localDecls.push(`  reg ${widthRange(bw)}${regVar};`);
          bodyLines.push(`  initial ${regVar} = ${rstLit};`);
          bodyLines.push(`  always @(${buildClkSens(clk, rst, rstLow, syncRst)}) begin`);
          if (rst) {
            bodyLines.push(`    if (${buildRstCond(rst, rstLow)})`);
            bodyLines.push(`      ${regVar} <= ${rstLit};`);
            if (en) {
              bodyLines.push(`    else if (${en})`);
              bodyLines.push(`      ${regVar} <= ${d};`);
            } else {
              bodyLines.push(`    else`);
              bodyLines.push(`      ${regVar} <= ${d};`);
            }
          } else if (en) {
            bodyLines.push(`    if (${en})`);
            bodyLines.push(`      ${regVar} <= ${d};`);
          } else {
            bodyLines.push(`    ${regVar} <= ${d};`);
          }
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (qnOut) bodyLines.push(`  assign ${qnOut} = ~${regVar};`);
          break;
        }
        case 'JK_FF': {
          const qOut = getOutNet('q');
          const qnOut = getOutNet('qn');
          if (!qOut && !qnOut) break;
          const clk = getNet('clk', "1'b0");
          const j = getNet('j', "1'b0");
          const k = getNet('k', "1'b0");
          const rst = getConnectedNet('rst');
          const rstLow = Boolean(g.props.resetActiveLow);
          const syncRst = Boolean(g.props.syncReset);
          const regVar = allocIdent(`${inst}_q`, `jk_reg_${idx++}`);

          localDecls.push(`  reg ${regVar};`);
          bodyLines.push(`  initial ${regVar} = 1'b0;`);
          bodyLines.push(`  always @(${buildClkSens(clk, rst, rstLow, syncRst)}) begin`);
          if (rst) {
            bodyLines.push(`    if (${buildRstCond(rst, rstLow)})`);
            bodyLines.push(`      ${regVar} <= 1'b0;`);
            bodyLines.push(`    else if (${j} && !${k})`);
            bodyLines.push(`      ${regVar} <= 1'b1;`);
            bodyLines.push(`    else if (!${j} && ${k})`);
            bodyLines.push(`      ${regVar} <= 1'b0;`);
            bodyLines.push(`    else if (${j} && ${k})`);
            bodyLines.push(`      ${regVar} <= ~${regVar};`);
          } else {
            bodyLines.push(`    if (${j} && !${k})`);
            bodyLines.push(`      ${regVar} <= 1'b1;`);
            bodyLines.push(`    else if (!${j} && ${k})`);
            bodyLines.push(`      ${regVar} <= 1'b0;`);
            bodyLines.push(`    else if (${j} && ${k})`);
            bodyLines.push(`      ${regVar} <= ~${regVar};`);
          }
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (qnOut) bodyLines.push(`  assign ${qnOut} = ~${regVar};`);
          break;
        }
        case 'T_FF': {
          const qOut = getOutNet('q');
          const qnOut = getOutNet('qn');
          if (!qOut && !qnOut) break;
          const clk = getNet('clk', "1'b0");
          const t = getNet('t', "1'b0");
          const rst = getConnectedNet('rst');
          const rstLow = Boolean(g.props.resetActiveLow);
          const syncRst = Boolean(g.props.syncReset);
          const regVar = allocIdent(`${inst}_q`, `t_reg_${idx++}`);

          localDecls.push(`  reg ${regVar};`);
          bodyLines.push(`  initial ${regVar} = 1'b0;`);
          bodyLines.push(`  always @(${buildClkSens(clk, rst, rstLow, syncRst)}) begin`);
          if (rst) {
            bodyLines.push(`    if (${buildRstCond(rst, rstLow)})`);
            bodyLines.push(`      ${regVar} <= 1'b0;`);
            bodyLines.push(`    else if (${t})`);
            bodyLines.push(`      ${regVar} <= ~${regVar};`);
          } else {
            bodyLines.push(`    if (${t})`);
            bodyLines.push(`      ${regVar} <= ~${regVar};`);
          }
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (qnOut) bodyLines.push(`  assign ${qnOut} = ~${regVar};`);
          break;
        }
        case 'COUNTER': {
          const qOut = getOutNet('q');
          const ovfOut = getOutNet('ovf');
          if (!qOut && !ovfOut) break;
          const bw = g.props.bitWidth ?? 4;
          const maxVal = (1 << bw) - 1;
          const clk = getNet('clk', "1'b0");
          const en = getConnectedNet('en');
          const clr = getConnectedNet('clr');
          const rstLow = Boolean(g.props.resetActiveLow);
          const syncRst = Boolean(g.props.syncReset);
          const rstLit = formatResetLit(g.props.resetValue, bw);
          const regVar = allocIdent(`${inst}_cnt`, `cnt_reg_${idx++}`);

          localDecls.push(`  reg ${widthRange(bw)}${regVar};`);
          bodyLines.push(`  initial ${regVar} = ${rstLit};`);
          bodyLines.push(`  always @(${buildClkSens(clk, clr, rstLow, syncRst)}) begin`);
          if (clr) {
            bodyLines.push(`    if (${buildRstCond(clr, rstLow)})`);
            bodyLines.push(`      ${regVar} <= ${rstLit};`);
            if (en) {
              bodyLines.push(`    else if (${en})`);
              bodyLines.push(`      ${regVar} <= ${regVar} + ${bw}'d1;`);
            } else {
              bodyLines.push(`    else`);
              bodyLines.push(`      ${regVar} <= ${regVar} + ${bw}'d1;`);
            }
          } else if (en) {
            bodyLines.push(`    if (${en})`);
            bodyLines.push(`      ${regVar} <= ${regVar} + ${bw}'d1;`);
          } else {
            bodyLines.push(`    ${regVar} <= ${regVar} + ${bw}'d1;`);
          }
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (ovfOut) bodyLines.push(`  assign ${ovfOut} = (${regVar} == ${bw}'d${maxVal});`);
          break;
        }
        case 'SHIFT_REG': {
          const qOut = getOutNet('q');
          const soOut = getOutNet('sout');
          if (!qOut && !soOut) break;
          const bw = g.props.bitWidth ?? 4;
          const dir = g.props.shiftDir ?? 'right';
          const clk = getNet('clk', "1'b0");
          const sin = getNet('sin', "1'b0");
          const en = getConnectedNet('en');
          const load = getConnectedNet('load');
          const d = getNet('d', `${bw}'d0`);
          const clr = getConnectedNet('clr');
          const rstLow = Boolean(g.props.resetActiveLow);
          const syncRst = Boolean(g.props.syncReset);
          const rstLit = formatResetLit(g.props.resetValue, bw);
          const regVar = allocIdent(`${inst}_sreg`, `sreg_${idx++}`);
          const shiftExpr =
            bw === 1
              ? sin
              : dir === 'left'
                ? `{${regVar}[${bw - 2}:0], ${sin}}`
                : `{${sin}, ${regVar}[${bw - 1}:1]}`;

          localDecls.push(`  reg ${widthRange(bw)}${regVar};`);
          bodyLines.push(`  initial ${regVar} = ${rstLit};`);
          bodyLines.push(`  always @(${buildClkSens(clk, clr, rstLow, syncRst)}) begin`);
          const emitShiftStep = (indent: string) => {
            if (load) {
              bodyLines.push(`${indent}if (${load})`);
              bodyLines.push(`${indent}  ${regVar} <= ${d};`);
              bodyLines.push(`${indent}else`);
              bodyLines.push(`${indent}  ${regVar} <= ${shiftExpr};`);
            } else {
              bodyLines.push(`${indent}${regVar} <= ${shiftExpr};`);
            }
          };
          if (clr) {
            bodyLines.push(`    if (${buildRstCond(clr, rstLow)})`);
            bodyLines.push(`      ${regVar} <= ${rstLit};`);
            if (en) {
              bodyLines.push(`    else if (${en}) begin`);
              emitShiftStep('      ');
              bodyLines.push(`    end`);
            } else {
              bodyLines.push(`    else begin`);
              emitShiftStep('      ');
              bodyLines.push(`    end`);
            }
          } else if (en) {
            bodyLines.push(`    if (${en}) begin`);
            emitShiftStep('      ');
            bodyLines.push(`    end`);
          } else {
            emitShiftStep('    ');
          }
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (soOut) {
            const soExpr =
              bw === 1 ? regVar : dir === 'left' ? `${regVar}[${bw - 1}]` : `${regVar}[0]`;
            bodyLines.push(`  assign ${soOut} = ${soExpr};`);
          }
          break;
        }
        case 'D_LATCH': {
          const qOut = getOutNet('q');
          const qnOut = getOutNet('qn');
          if (!qOut && !qnOut) break;
          const bw = g.props.bitWidth ?? 1;
          const d = getNet('d', `${bw}'d0`);
          const en = getNet('en', "1'b0");
          const regVar = allocIdent(`${inst}_q`, `dlatch_${idx++}`);

          localDecls.push(`  reg ${widthRange(bw)}${regVar};`);
          bodyLines.push(`  initial ${regVar} = ${bw}'d0;`);
          bodyLines.push(`  always @(*) begin`);
          bodyLines.push(`    if (${en})`);
          bodyLines.push(`      ${regVar} = ${d};`);
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (qnOut) bodyLines.push(`  assign ${qnOut} = ~${regVar};`);
          break;
        }
        case 'SR_LATCH': {
          const qOut = getOutNet('q');
          const qnOut = getOutNet('qn');
          if (!qOut && !qnOut) break;
          const s = getNet('s', "1'b0");
          const r = getNet('r', "1'b0");
          const regVar = allocIdent(`${inst}_q`, `srlatch_${idx++}`);

          localDecls.push(`  reg ${regVar};`);
          bodyLines.push(`  initial ${regVar} = 1'b0;`);
          bodyLines.push(`  always @(*) begin`);
          bodyLines.push(`    if (${s} && !${r})`);
          bodyLines.push(`      ${regVar} = 1'b1;`);
          bodyLines.push(`    else if (!${s} && ${r})`);
          bodyLines.push(`      ${regVar} = 1'b0;`);
          bodyLines.push(`  end`);
          if (qOut) bodyLines.push(`  assign ${qOut} = ${regVar};`);
          if (qnOut) bodyLines.push(`  assign ${qnOut} = ~${regVar};`);
          break;
        }
        case 'ROM': {
          const dout = getOutNet('dout');
          if (!dout) break;
          const ab = clampMemAddrBits(g.props.addrBits, 4);
          const db = Math.max(1, Math.min(32, g.props.dataBits ?? 4));
          const size = 1 << ab;
          const mask = getDataBitMask(db);
          const addr = getNet('addr', `${ab}'d0`);
          const oe = getConnectedNet('oe');
          const romVar = allocIdent(`${inst}_data`, `rom_data_${idx++}`);

          localDecls.push(`  reg ${widthRange(db)}${romVar};`);
          bodyLines.push(`  always @(*) begin`);
          bodyLines.push(`    case (${addr})`);
          for (let a = 0; a < size; a++) {
            const val = (readMemoryWord(g.props, a) & mask) >>> 0;
            if (val !== 0) {
              bodyLines.push(`      ${ab}'d${a}: ${romVar} = ${db}'h${val.toString(16)};`);
            }
          }
          bodyLines.push(`      default: ${romVar} = ${db}'h0;`);
          bodyLines.push(`    endcase`);
          bodyLines.push(`  end`);
          if (oe) {
            bodyLines.push(`  assign ${dout} = ${oe} ? ${romVar} : ${db}'b${'z'.repeat(db)};`);
          } else {
            bodyLines.push(`  assign ${dout} = ${romVar};`);
          }
          break;
        }
        case 'RAM': {
          const dout = getOutNet('dout');
          const we = getConnectedNet('we');
          if (!dout && !we) break;
          const ab = clampMemAddrBits(g.props.addrBits, 4);
          const db = Math.max(1, Math.min(32, g.props.dataBits ?? 4));
          const size = 1 << ab;
          const mask = getDataBitMask(db);
          const addr = getNet('addr', `${ab}'d0`);
          const din = getNet('din', `${db}'d0`);
          const clk = getNet('clk', "1'b0");
          const oe = getConnectedNet('oe');
          const ramVar = allocIdent(`${inst}_mem`, `ram_mem_${idx++}`);

          localDecls.push(`  reg ${widthRange(db)}${ramVar} [0:${size - 1}];`);
          const nonZeroEntries: [number, number][] = [];
          for (let a = 0; a < size; a++) {
            const val = (readMemoryWord(g.props, a) & mask) >>> 0;
            if (val !== 0) nonZeroEntries.push([a, val]);
          }
          if (nonZeroEntries.length > 0) {
            bodyLines.push(`  initial begin`);
            for (const [a, val] of nonZeroEntries) {
              bodyLines.push(`    ${ramVar}[${a}] = ${db}'h${val.toString(16)};`);
            }
            bodyLines.push(`  end`);
          }
          if (we) {
            bodyLines.push(`  always @(posedge ${clk}) begin`);
            bodyLines.push(`    if (${we})`);
            bodyLines.push(`      ${ramVar}[${addr}] <= ${din};`);
            bodyLines.push(`  end`);
          }
          if (dout) {
            if (oe) {
              bodyLines.push(
                `  assign ${dout} = ${oe} ? ${ramVar}[${addr}] : ${db}'b${'z'.repeat(db)};`,
              );
            } else {
              bodyLines.push(`  assign ${dout} = ${ramVar}[${addr}];`);
            }
          }
          break;
        }
        case 'SUBCIRCUIT': {
          const sub = g.props.subcircuitId ? project.circuits[g.props.subcircuitId] : undefined;
          const subName = sanitizeIdent(
            sub?.name.replace(/\s*\(External Stub\)$/, '') ?? 'submod',
            'submod',
          );
          const pins = getGatePins(g, project);
          const conns = pins.map((p) => {
            const n = p.dir === 'out' ? (getOutNet(p.id) ?? '') : getNet(p.id, `${p.bitWidth}'d0`);
            return `.${sanitizeIdent(p.name, p.id)}(${n})`;
          });
          bodyLines.push(`  ${subName} ${inst} (${conns.join(', ')});`);
          break;
        }
        case 'LED':
        case 'NUM_DISPLAY':
        case 'SEVEN_SEG': {
          const pins = getGatePins(g, project);
          const summary = pins
            .map((p) => `${p.name}=${getConnectedNet(p.id) ?? "1'bz"}`)
            .join(', ');
          bodyLines.push(`  // ${g.type} ${inst} (${summary})`);
          break;
        }
        default:
          bodyLines.push(
            `  // ${g.type} ${inst} (${getGatePins(g, project)
              .map((p) => `${p.name}=${getConnectedNet(p.id) ?? "1'bz"}`)
              .join(', ')})`,
          );
      }
    }

    for (const line of wireDecls) chunks.push(line);
    for (const line of localDecls) chunks.push(line);
    if (wireDecls.length > 0 || localDecls.length > 0) chunks.push('');
    for (const line of bodyLines) chunks.push(line);
    chunks.push(`endmodule\n`);
  };

  emitCircuit(circuitId);
  return chunks.join('\n');
}

export function exportJsonNetlist(project: ProjectDocument, circuitId: string): string {
  const circuit = project.circuits[circuitId];
  if (!circuit) return '{}';
  const { nets } = extractFlatNetlist(circuit, project);
  return JSON.stringify(
    {
      format: 'schaltflow-logic-netlist-v1',
      module: circuit.name,
      instances: circuit.gates.map((g) => ({
        id: g.id,
        type: g.type,
        label: g.label,
        subcircuit: g.props.subcircuitId ? project.circuits[g.props.subcircuitId]?.name : undefined,
        props: g.props,
      })),
      nets,
    },
    null,
    2,
  );
}

export function exportDotGraph(project: ProjectDocument, circuitId: string): string {
  const circuit = project.circuits[circuitId];
  if (!circuit) return '';
  const { nets } = extractFlatNetlist(circuit, project);
  const lines = [
    `digraph "${circuit.name}" {`,
    `  rankdir=LR;`,
    `  node [shape=box, style=rounded, fontname="monospace"];`,
  ];
  for (const g of circuit.gates) {
    lines.push(`  "${g.id}" [label="${g.label || g.type}\\n(${g.type})"];`);
  }
  for (const net of nets) {
    const drivers = net.connections.filter((c) => c.dir === 'out');
    const sinks = net.connections.filter((c) => c.dir === 'in');
    for (const d of drivers) {
      for (const s of sinks) {
        lines.push(`  "${d.gateId}" -> "${s.gateId}" [label="${net.netName} [${net.bitWidth}]"];`);
      }
    }
  }
  lines.push('}');
  return lines.join('\n');
}
