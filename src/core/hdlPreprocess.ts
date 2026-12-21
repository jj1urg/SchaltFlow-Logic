/**
 * Preprocessor, structural generate elaborator, pure combinational function inliner,
 * interface/modport extractor, `inside` operator rewriter, and `$readmemh`/`$readmemb`
 * loader for SchaltFlow-Logic's Verilog / SystemVerilog synthesis pipeline.
 *
 * Strictly DOM-free Pure TypeScript.
 */

export interface PreprocSourceFile {
  name: string;
  content: string;
}

export interface MacroDef {
  params?: string[];
  body: string;
}

export interface PureSvFunction {
  name: string;
  args: string[];
  body: string;
  returnWidthExpr?: string;
}

export interface SvInterfaceSignal {
  name: string;
  widthExpr?: string;
  signed: boolean;
}

export interface SvInterfaceModport {
  name: string;
  dirs: Map<string, 'in' | 'out' | 'inout'>;
}

export interface SvInterfaceDef {
  name: string;
  params: { name: string; defaultExpr: string }[];
  headerPorts: { name: string; widthExpr?: string; signed: boolean }[];
  signals: SvInterfaceSignal[];
  modports: Map<string, SvInterfaceModport>;
}

export type ConstEvalFn = (expr: string, params: Map<string, number>) => number | null;

// ============================================================================
// 1. Verilog / SystemVerilog Preprocessor
// ============================================================================

function splitTopLevelDelim(raw: string, delim: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inStr = false;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"' && raw[i - 1] !== '\\') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === delim && depth === 0) {
      parts.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail.length > 0 || parts.length > 0) parts.push(tail);
  return parts;
}

function stripCommentsPreserveLines(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"') {
      out += ch;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i] + src[i + 1];
          i += 2;
        } else {
          out += src[i];
          i++;
        }
      }
      if (i < src.length) {
        out += '"';
        i++;
      }
    } else if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function expandMacrosInLine(line: string, defines: Map<string, MacroDef>): string {
  let cur = line;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    let out = '';
    let i = 0;
    while (i < cur.length) {
      if (cur[i] === '"') {
        out += cur[i++];
        while (i < cur.length && cur[i] !== '"') {
          if (cur[i] === '\\' && i + 1 < cur.length) {
            out += cur[i] + cur[i + 1];
            i += 2;
          } else {
            out += cur[i++];
          }
        }
        if (i < cur.length) out += cur[i++];
        continue;
      }
      if (cur[i] === '`') {
        const m = cur.slice(i + 1).match(/^([A-Za-z_]\w*)/);
        if (m) {
          const name = m[1];
          const def = defines.get(name);
          if (def) {
            const afterName = i + 1 + name.length;
            if (def.params) {
              let p = afterName;
              while (p < cur.length && /\s/.test(cur[p])) p++;
              if (cur[p] === '(') {
                let depth = 1;
                let q = p + 1;
                let inStr = false;
                while (q < cur.length && depth > 0) {
                  const c = cur[q];
                  if (c === '"' && cur[q - 1] !== '\\') inStr = !inStr;
                  else if (!inStr) {
                    if (c === '(') depth++;
                    else if (c === ')') depth--;
                  }
                  q++;
                }
                if (depth === 0) {
                  const argVals = splitTopLevelDelim(cur.slice(p + 1, q - 1), ',');
                  let body = def.body;
                  def.params.forEach((paramName, idx) => {
                    const replacement = argVals[idx] ?? '';
                    body = body.replace(new RegExp(`\\b${paramName}\\b`, 'g'), replacement);
                  });
                  out += body;
                  i = q;
                  changed = true;
                  continue;
                }
              }
            } else {
              out += def.body;
              i = afterName;
              changed = true;
              continue;
            }
          }
        }
      }
      out += cur[i++];
    }
    cur = out;
    if (!changed) break;
  }
  return cur;
}

function preprocessSingleFileText(
  fileName: string,
  content: string,
  fileByName: Map<string, PreprocSourceFile>,
  defines: Map<string, MacroDef>,
  warnings: string[],
  includeStack: Set<string>,
): string {
  const normSelf = fileName.trim().replace(/\\/g, '/');
  const baseSelf = normSelf.split('/').pop() ?? normSelf;
  if (baseSelf && includeStack.has(baseSelf)) {
    warnings.push(`循環 \`include が検出されました: ${fileName}`);
    return '';
  }
  if (baseSelf) includeStack.add(baseSelf);

  const cleaned = stripCommentsPreserveLines(content);
  const lines = cleaned.split(/\r?\n/);
  const outLines: string[] = [];
  const condStack: { active: boolean; matched: boolean; parentActive: boolean }[] = [];
  const isActive = () => condStack.length === 0 || condStack[condStack.length - 1].active;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    let rawLine = lines[lineIdx];
    let continuationBlanks = 0;
    while (rawLine.trimEnd().endsWith('\\') && lineIdx + 1 < lines.length) {
      rawLine = `${rawLine.trimEnd().slice(0, -1)} ${lines[++lineIdx]}`;
      continuationBlanks++;
    }
    const trimmed = rawLine.trim();

    if (/^`ifdef\b/.test(trimmed)) {
      const parentActive = isActive();
      const name = trimmed.slice(6).trim().split(/\s+/)[0] ?? '';
      const cond = Boolean(name) && defines.has(name);
      condStack.push({ active: parentActive && cond, matched: cond, parentActive });
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }
    if (/^`ifndef\b/.test(trimmed)) {
      const parentActive = isActive();
      const name = trimmed.slice(7).trim().split(/\s+/)[0] ?? '';
      const cond = Boolean(name) && !defines.has(name);
      condStack.push({ active: parentActive && cond, matched: cond, parentActive });
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }
    if (/^`elsif\b/.test(trimmed)) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        const name = trimmed.slice(6).trim().split(/\s+/)[0] ?? '';
        const cond = !top.matched && Boolean(name) && defines.has(name);
        top.active = top.parentActive && cond;
        if (cond) top.matched = true;
      }
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }
    if (/^`else\b/.test(trimmed)) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        top.active = top.parentActive && !top.matched;
        top.matched = true;
      }
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }
    if (/^`endif\b/.test(trimmed)) {
      if (condStack.length > 0) condStack.pop();
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    if (!isActive()) {
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    if (/^`undef\b/.test(trimmed)) {
      const name = trimmed.slice(6).trim().split(/\s+/)[0] ?? '';
      if (name) defines.delete(name);
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    if (/^`define\b/.test(trimmed)) {
      const rest = trimmed.slice(7).trim();
      const fnM = rest.match(/^([A-Za-z_]\w*)\(([^)]*)\)(?:\s+([\s\S]*))?$/);
      if (fnM) {
        const params = fnM[2]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        defines.set(fnM[1], { params, body: (fnM[3] ?? '').trim() });
      } else {
        const objM = rest.match(/^([A-Za-z_]\w*)(?:\s+([\s\S]*))?$/);
        if (objM) {
          defines.set(objM[1], { body: (objM[2] ?? '').trim() });
        }
      }
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    const incM = trimmed.match(/^`include\s+"([^"]+)"/);
    if (incM) {
      const incPath = incM[1].trim().replace(/\\/g, '/');
      const incBase = incPath.split('/').pop() ?? incPath;
      const target = fileByName.get(incPath) ?? fileByName.get(incBase);
      if (target) {
        const expanded = preprocessSingleFileText(
          target.name,
          target.content,
          fileByName,
          defines,
          warnings,
          includeStack,
        );
        outLines.push(expanded);
      } else {
        outLines.push('');
      }
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    // Drop simulation-only compiler directives so they don't pollute downstream parsing
    if (
      /^`(?:timescale|default_nettype|celldefine|endcelldefine|resetall|pragma|begin_keywords|end_keywords|unconnected_drive|nounconnected_drive|line)\b/.test(
        trimmed,
      )
    ) {
      outLines.push('');
      for (let k = 0; k < continuationBlanks; k++) outLines.push('');
      continue;
    }

    outLines.push(expandMacrosInLine(rawLine, defines));
    for (let k = 0; k < continuationBlanks; k++) outLines.push('');
  }

  if (baseSelf) includeStack.delete(baseSelf);
  return outLines.join('\n');
}

/**
 * Preprocess one or more Verilog/SV files in order, supporting:
 * - `` `define NAME value `` & function-like `` `define NAME(a, b) body ``
 * - backslash `\` line continuations
 * - nested `` `ifdef `` / `` `ifndef `` / `` `elsif `` / `` `else `` / `` `endif ``
 * - `` `undef ``
 * - multi-file `` `include "file.svh" ``
 */
export function preprocessHdlFiles(files: PreprocSourceFile[], warnings: string[] = []): string[] {
  const fileByName = new Map<string, PreprocSourceFile>();
  for (const file of files) {
    const norm = file.name.trim().replace(/\\/g, '/');
    if (norm) {
      fileByName.set(norm, file);
      const base = norm.split('/').pop();
      if (base && !fileByName.has(base)) fileByName.set(base, file);
    }
  }

  // Sort header files (.svh/.vh) logically first ONLY for gathering top-level shared defines
  // when a file doesn't explicitly `include them, while preserving per-file `ifdef/`undef semantics!
  const results: string[] = [];
  const sharedDefines = new Map<string, MacroDef>();

  // First pass: preprocess headers that are NOT explicitly included anywhere so standalone header tabs still share macros
  const explicitlyIncluded = new Set<string>();
  for (const f of files) {
    for (const m of f.content.matchAll(/^[ \t]*`include\s+"([^"]+)"/gm)) {
      const p = m[1].trim().replace(/\\/g, '/');
      explicitlyIncluded.add(p);
      const b = p.split('/').pop();
      if (b) explicitlyIncluded.add(b);
    }
  }

  for (const f of files) {
    const norm = f.name.trim().replace(/\\/g, '/');
    const base = norm.split('/').pop() ?? norm;
    const isHeader = /\.(?:svh|vh)$/i.test(base);
    if (isHeader && !explicitlyIncluded.has(norm) && !explicitlyIncluded.has(base)) {
      preprocessSingleFileText(f.name, f.content, fileByName, sharedDefines, warnings, new Set());
    }
  }

  for (const f of files) {
    const norm = f.name.trim().replace(/\\/g, '/');
    const base = norm.split('/').pop() ?? norm;
    const isExplicitlyIncludedHeader =
      /\.(?:svh|vh)$/i.test(base) && (explicitlyIncluded.has(norm) || explicitlyIncluded.has(base));
    if (isExplicitlyIncludedHeader) {
      // Header files explicitly `include`d by another file shouldn't pollute global defines before their `include` site
      // (important for include guards like `ifndef DEFS_SVH / `define DEFS_SVH!).
      const localDefs = new Map<string, MacroDef>(sharedDefines);
      results.push(
        preprocessSingleFileText(f.name, f.content, fileByName, localDefs, warnings, new Set()),
      );
      continue;
    }
    const fileDefs = new Map<string, MacroDef>(sharedDefines);
    results.push(
      preprocessSingleFileText(f.name, f.content, fileByName, fileDefs, warnings, new Set()),
    );
    // Keep non-header defines available if later files depend on compilation-unit macros
    for (const [k, v] of fileDefs.entries()) {
      if (!sharedDefines.has(k)) sharedDefines.set(k, v);
    }
  }

  return results;
}

// ============================================================================
// 2. Structural `generate ... endgenerate` / `genvar` Elaborator
// ============================================================================

const STRUCTURAL_KEYWORDS = new Set([
  'module',
  'endmodule',
  'input',
  'output',
  'inout',
  'wire',
  'reg',
  'logic',
  'bit',
  'int',
  'integer',
  'signed',
  'unsigned',
  'parameter',
  'localparam',
  'assign',
  'always',
  'always_comb',
  'always_ff',
  'always_latch',
  'initial',
  'final',
  'begin',
  'end',
  'if',
  'else',
  'case',
  'casez',
  'casex',
  'endcase',
  'default',
  'for',
  'while',
  'do',
  'generate',
  'endgenerate',
  'genvar',
  'function',
  'endfunction',
  'task',
  'endtask',
  'and',
  'or',
  'xor',
  'nand',
  'nor',
  'xnor',
  'not',
  'buf',
  'typedef',
  'enum',
  'struct',
  'import',
  'export',
  'return',
]);

function skipWs(src: string, pos: number): number {
  let p = pos;
  while (p < src.length && /\s/.test(src[p])) p++;
  return p;
}

function findMatchingParen(src: string, openIdx: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' && src[i - 1] !== '\\') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractBlockOrStmt(
  src: string,
  startPos: number,
): { inner: string; label?: string; end: number } | null {
  let p = skipWs(src, startPos);
  if (p >= src.length) return null;

  if (/^begin\b/.test(src.slice(p))) {
    let cursor = p + 5;
    let label: string | undefined;
    const lblM = src.slice(cursor).match(/^\s*:\s*(\w+)/);
    if (lblM) {
      label = lblM[1];
      cursor += lblM[0].length;
    }
    const bodyStart = cursor;
    let depth = 1;
    const tokRe = /\b(begin|end)\b/g;
    tokRe.lastIndex = cursor;
    let m: RegExpExecArray | null;
    while ((m = tokRe.exec(src)) !== null) {
      if (m[1] === 'begin') depth++;
      else {
        depth--;
        if (depth === 0) {
          let endPos = m.index + m[0].length;
          // Optional SystemVerilog trailing `: label` after `end`
          const endLbl = src.slice(endPos).match(/^\s*:\s*\w+/);
          if (endLbl) endPos += endLbl[0].length;
          return { inner: src.slice(bodyStart, m.index), label, end: endPos };
        }
      }
    }
    return { inner: src.slice(bodyStart), label, end: src.length };
  }

  // Nested `if`, `for`, `case`, `always*` single statement
  if (/^(?:always_ff|always_comb|always_latch|always|initial|final)\b/.test(src.slice(p))) {
    const kwM = src
      .slice(p)
      .match(/^(?:always_ff|always_comb|always_latch|always|initial|final)\b/);
    let k = p + (kwM?.[0].length ?? 0);
    k = skipWs(src, k);
    if (src[k] === '@') {
      k = skipWs(src, k + 1);
      if (src[k] === '*') k++;
      else if (src[k] === '(') {
        const close = findMatchingParen(src, k);
        if (close !== -1) k = close + 1;
      }
    }
    const inner = extractBlockOrStmt(src, k);
    if (inner) return { inner: src.slice(p, inner.end), end: inner.end };
  }

  if (/^for\s*\(/.test(src.slice(p))) {
    const open = src.indexOf('(', p);
    const close = findMatchingParen(src, open);
    if (close !== -1) {
      const inner = extractBlockOrStmt(src, close + 1);
      if (inner) return { inner: src.slice(p, inner.end), end: inner.end };
    }
  }

  if (/^if\s*\(/.test(src.slice(p))) {
    const open = src.indexOf('(', p);
    const close = findMatchingParen(src, open);
    if (close !== -1) {
      const thenBlk = extractBlockOrStmt(src, close + 1);
      if (thenBlk) {
        let end = thenBlk.end;
        const afterThen = skipWs(src, end);
        if (/^else\b/.test(src.slice(afterThen))) {
          const elseBlk = extractBlockOrStmt(src, afterThen + 4);
          if (elseBlk) end = elseBlk.end;
        }
        return { inner: src.slice(p, end), end };
      }
    }
  }

  if (/^(?:case|casez|casex)\s*\(/.test(src.slice(p))) {
    let depth = 0;
    const tokRe = /\b(case|casez|casex|endcase)\b/g;
    tokRe.lastIndex = p;
    let m: RegExpExecArray | null;
    while ((m = tokRe.exec(src)) !== null) {
      if (m[1] === 'endcase') {
        depth--;
        if (depth === 0) {
          const end = m.index + m[0].length;
          return { inner: src.slice(p, end), end };
        }
      } else {
        depth++;
      }
    }
  }

  // Single semicolon-terminated statement
  let pDepth = 0;
  let inStr = false;
  for (let i = p; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"' && src[i - 1] !== '\\') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === '(' || ch === '{' || ch === '[') pDepth++;
    else if (ch === ')' || ch === '}' || ch === ']') pDepth = Math.max(0, pDepth - 1);
    else if (ch === ';' && pDepth === 0) {
      return { inner: src.slice(p, i + 1), end: i + 1 };
    }
  }
  return { inner: src.slice(p), end: src.length };
}

/** Substitute a genvar identifier with its integer value, preserving `.portName` identifiers */
function substituteGenvar(body: string, varName: string, val: number): string {
  const re = new RegExp(`(?<!\\.)\\b${varName}\\b`, 'g');
  return body.replace(re, String(val));
}

/** Make submodule/primitive instance names unique per generate loop iteration */
function suffixGenerateInstances(body: string, suffix: string): string {
  // Rewrite statement-level module instantiations `modName [#(...)] instName (`
  return body.replace(
    /(^|[;\n]\s*)(\w+)(\s*#\s*\([^)]*\)\s*|\s+)(\w+)(\s*\()/g,
    (full, lead: string, mod: string, mid: string, inst: string, open: string) => {
      if (STRUCTURAL_KEYWORDS.has(mod) || STRUCTURAL_KEYWORDS.has(inst)) return full;
      return `${lead}${mod}${mid}${inst}_${suffix}${open}`;
    },
  );
}

/**
 * Elaborate module-level `generate ... endgenerate`, `generate for`, `generate if / else if / else`,
 * and `generate case` constructs (with or without explicit `generate` wrapper keywords),
 * while leaving procedural `always*` / `initial` / `function` blocks untouched.
 */
export function expandGenerateBlocks(
  body: string,
  params: Map<string, number>,
  evalConst: ConstEvalFn,
  depth = 0,
): string {
  if (depth > 8) return body;
  if (!/\b(?:generate|genvar|for|if|case|casez|casex)\b/.test(body)) return body;

  let out = '';
  let i = 0;
  const len = body.length;

  while (i < len) {
    // Copy whitespace quickly
    if (/\s/.test(body[i])) {
      out += body[i++];
      continue;
    }

    const slice = body.slice(i);

    // 1. Skip procedural / non-generate blocks untouched!
    const procM = slice.match(/^(always_ff|always_comb|always_latch|always|initial|final)\b/);
    if (procM) {
      let k = skipWs(body, i + procM[0].length);
      if (body[k] === '@') {
        k = skipWs(body, k + 1);
        if (body[k] === '*') k++;
        else if (body[k] === '(') {
          const close = findMatchingParen(body, k);
          if (close !== -1) k = close + 1;
        }
      }
      const blk = extractBlockOrStmt(body, k);
      if (blk) {
        out += body.slice(i, blk.end);
        i = blk.end;
        continue;
      }
    }

    // Skip function / task / property / sequence / class / clocking blocks untouched
    const pairM = slice.match(
      /^(function|task|property|sequence|covergroup|clocking|class|specify)\b/,
    );
    if (pairM) {
      const endKw = pairM[1] === 'covergroup' ? 'endgroup' : `end${pairM[1]}`;
      const endRe = new RegExp(`\\b${endKw}\\b`, 'g');
      endRe.lastIndex = i + pairM[0].length;
      const em = endRe.exec(body);
      if (em) {
        const endPos = em.index + em[0].length;
        out += body.slice(i, endPos);
        i = endPos;
        continue;
      }
    }

    // 2. Strip `genvar i, j;` declarations cleanly
    const genvarM = slice.match(/^genvar\s+[^;]+;/);
    if (genvarM) {
      i += genvarM[0].length;
      continue;
    }

    // 3. Explicit `generate ... endgenerate` wrapper
    const genM = slice.match(/^generate\b/);
    if (genM) {
      let gDepth = 1;
      const tokRe = /\b(generate|endgenerate)\b/g;
      tokRe.lastIndex = i + genM[0].length;
      let tm: RegExpExecArray | null;
      let innerEnd = len;
      let afterEnd = len;
      while ((tm = tokRe.exec(body)) !== null) {
        if (tm[1] === 'generate') gDepth++;
        else {
          gDepth--;
          if (gDepth === 0) {
            innerEnd = tm.index;
            afterEnd = tm.index + tm[0].length;
            break;
          }
        }
      }
      const inner = body.slice(i + genM[0].length, innerEnd);
      out += expandGenerateBlocks(inner, params, evalConst, depth + 1);
      i = afterEnd;
      continue;
    }

    // 4. Module-level `for (init; cond; step) begin [: label] ... end`
    const forM = slice.match(/^for\s*\(/);
    if (forM) {
      const openParen = i + forM[0].length - 1;
      const closeParen = findMatchingParen(body, openParen);
      if (closeParen !== -1) {
        const header = body.slice(openParen + 1, closeParen);
        const parts = header.split(';').map((s) => s.trim());
        const blk = extractBlockOrStmt(body, closeParen + 1);
        if (parts.length === 3 && blk) {
          const initM = parts[0].match(/^(?:(?:genvar|int|integer)\s+)?(\w+)\s*=\s*(.+)$/);
          if (initM) {
            const varName = initM[1];
            const startVal = evalConst(initM[2], params);
            if (startVal !== null) {
              const stepStr = parts[2].trim();
              let cur = startVal;
              let iter = 0;
              const pieces: string[] = [];
              while (iter < 64) {
                const iterParams = new Map(params);
                iterParams.set(varName, cur);
                const condVal = evalConst(parts[1], iterParams);
                if (condVal === null || condVal === 0) break;

                const subbed = substituteGenvar(blk.inner, varName, cur);
                const suffix = blk.label ? `${blk.label}_${cur}` : `g${cur}`;
                const renamed = suffixGenerateInstances(subbed, suffix);
                pieces.push(expandGenerateBlocks(renamed, iterParams, evalConst, depth + 1));

                // Compute next iteration value
                let nextVal: number | null = null;
                if (
                  stepStr === `${varName}++` ||
                  stepStr === `++${varName}` ||
                  new RegExp(`^${varName}\\s*\\+=\\s*1$`).test(stepStr)
                ) {
                  nextVal = cur + 1;
                } else if (
                  stepStr === `${varName}--` ||
                  stepStr === `--${varName}` ||
                  new RegExp(`^${varName}\\s*-=\\s*1$`).test(stepStr)
                ) {
                  nextVal = cur - 1;
                } else {
                  const incM = stepStr.match(new RegExp(`^${varName}\\s*(\\+=|-=)\\s*(.+)$`));
                  if (incM) {
                    const delta = evalConst(incM[2], iterParams);
                    if (delta !== null) nextVal = incM[1] === '+=' ? cur + delta : cur - delta;
                  } else {
                    const asgnM = stepStr.match(new RegExp(`^${varName}\\s*=\\s*(.+)$`));
                    if (asgnM) nextVal = evalConst(asgnM[1], iterParams);
                  }
                }
                if (nextVal === null || nextVal === cur) break;
                cur = nextVal;
                iter++;
              }
              out += `\n${pieces.join('\n')}\n`;
              i = blk.end;
              continue;
            }
          }
        }
      }
    }

    // 5. Module-level `if (cond) ... [else if (...) ...] [else ...]`
    const ifM = slice.match(/^if\s*\(/);
    if (ifM) {
      let cursor = i;
      let selectedInner = '';
      let matched = false;
      let parsedOk = true;

      while (cursor < len) {
        const branchSlice = body.slice(cursor);
        const condHead = branchSlice.match(/^if\s*\(/);
        if (!condHead) break;
        const openP = cursor + condHead[0].length - 1;
        const closeP = findMatchingParen(body, openP);
        if (closeP === -1) {
          parsedOk = false;
          break;
        }
        const condExpr = body.slice(openP + 1, closeP).trim();
        const thenBlk = extractBlockOrStmt(body, closeP + 1);
        if (!thenBlk) {
          parsedOk = false;
          break;
        }
        if (!matched) {
          const condVal = evalConst(condExpr, params);
          if (condVal !== null && condVal !== 0) {
            selectedInner = thenBlk.inner;
            matched = true;
          }
        }
        cursor = skipWs(body, thenBlk.end);
        if (/^else\b/.test(body.slice(cursor))) {
          cursor = skipWs(body, cursor + 4);
          if (/^if\s*\(/.test(body.slice(cursor))) {
            continue;
          }
          const elseBlk = extractBlockOrStmt(body, cursor);
          if (!elseBlk) {
            parsedOk = false;
            break;
          }
          if (!matched) {
            selectedInner = elseBlk.inner;
            matched = true;
          }
          cursor = elseBlk.end;
          break;
        }
        break;
      }

      if (parsedOk) {
        if (selectedInner) {
          out += `\n${expandGenerateBlocks(selectedInner, params, evalConst, depth + 1)}\n`;
        }
        i = cursor;
        continue;
      }
    }

    // 6. Module-level `case (expr) ... endcase`
    const caseM = slice.match(/^(?:case|casez|casex)\s*\(/);
    if (caseM) {
      const openP = i + caseM[0].length - 1;
      const closeP = findMatchingParen(body, openP);
      if (closeP !== -1) {
        const selExpr = body.slice(openP + 1, closeP).trim();
        const selVal = evalConst(selExpr, params);
        // Find matching endcase
        let cDepth = 1;
        const tokRe = /\b(case|casez|casex|endcase)\b/g;
        tokRe.lastIndex = closeP + 1;
        let tm: RegExpExecArray | null;
        let endcaseIdx = -1;
        let afterEndcase = len;
        while ((tm = tokRe.exec(body)) !== null) {
          if (tm[1] === 'endcase') {
            cDepth--;
            if (cDepth === 0) {
              endcaseIdx = tm.index;
              afterEndcase = tm.index + tm[0].length;
              break;
            }
          } else {
            cDepth++;
          }
        }
        if (endcaseIdx !== -1 && selVal !== null) {
          const caseBody = body.slice(closeP + 1, endcaseIdx);
          let pos = 0;
          let matchedBody = '';
          let defaultBody = '';
          let foundMatch = false;
          while (pos < caseBody.length) {
            pos = skipWs(caseBody, pos);
            if (pos >= caseBody.length) break;
            // Find `:` outside parens
            let colonIdx = -1;
            let pD = 0;
            for (let k = pos; k < caseBody.length; k++) {
              if (caseBody[k] === '(') pD++;
              else if (caseBody[k] === ')') pD = Math.max(0, pD - 1);
              else if (caseBody[k] === ':' && pD === 0) {
                colonIdx = k;
                break;
              }
            }
            if (colonIdx === -1) break;
            const labelsRaw = caseBody.slice(pos, colonIdx).trim();
            const itemBlk = extractBlockOrStmt(caseBody, colonIdx + 1);
            if (!itemBlk) break;
            if (/^default\b/.test(labelsRaw)) {
              defaultBody = itemBlk.inner;
            } else if (!foundMatch) {
              for (const lbl of splitTopLevelDelim(labelsRaw, ',')) {
                const lv = evalConst(lbl, params);
                if (lv !== null && lv === selVal) {
                  matchedBody = itemBlk.inner;
                  foundMatch = true;
                  break;
                }
              }
            }
            pos = itemBlk.end;
          }
          const chosen = foundMatch ? matchedBody : defaultBody;
          if (chosen) {
            out += `\n${expandGenerateBlocks(chosen, params, evalConst, depth + 1)}\n`;
          }
          i = afterEndcase;
          continue;
        }
      }
    }

    // 7. Copy normal statement up to `;` (preserving strings & parens)
    const stmtStart = i;
    let pD = 0;
    let inStr = false;
    while (i < len) {
      const ch = body[i];
      if (ch === '"' && body[i - 1] !== '\\') {
        inStr = !inStr;
        i++;
        continue;
      }
      if (inStr) {
        i++;
        continue;
      }
      if (ch === '(' || ch === '{' || ch === '[') pD++;
      else if (ch === ')' || ch === '}' || ch === ']') pD = Math.max(0, pD - 1);
      else if (ch === ';' && pD === 0) {
        i++;
        break;
      }
      i++;
    }
    out += body.slice(stmtStart, i);
  }

  return out;
}

// ============================================================================
// 3. Pure Combinational `function ... endfunction` Extraction & Inlining
// ============================================================================

const NON_SYNTH_FUNC_RE =
  /(?:\$(?:display|write|strobe|monitor|finish|stop|fatal|error|warning|info|readmem[hb]|fopen|fclose|fscanf|time|realtime|random|urandom)\b|#\s*(?:\d+|\()|@\s*\(|\b(?:wait|fork|join|disable|event)\b|->)/;

export function isPureCombinationalFunctionBody(body: string): boolean {
  return !NON_SYNTH_FUNC_RE.test(body);
}

/**
 * Extract pure combinational `function ... endfunction` definitions from Verilog/SV source.
 * Supports ANSI header arguments `(input logic [3:0] a, b)` and non-ANSI body input declarations.
 */
export function extractPureFunctions(code: string): Map<string, PureSvFunction> {
  const funcs = new Map<string, PureSvFunction>();
  const fnRe = /\bfunction\b([\s\S]*?)\bendfunction\b(?:\s*:\s*\w+)?/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(code)) !== null) {
    const raw = m[1].trim();
    // Parse header up to first `;`
    const semiIdx = raw.indexOf(';');
    if (semiIdx === -1) continue;
    const header = raw.slice(0, semiIdx).trim();
    let body = raw.slice(semiIdx + 1).trim();

    if (!isPureCombinationalFunctionBody(body)) continue;

    // Header forms:
    //   [automatic|static] [returnType] fnName (args)
    //   [automatic|static] [returnType] fnName
    const openP = header.indexOf('(');
    const closeP = openP !== -1 ? findMatchingParen(header, openP) : -1;
    const beforeParen = (openP !== -1 ? header.slice(0, openP) : header).trim();
    const argsRaw = openP !== -1 && closeP !== -1 ? header.slice(openP + 1, closeP).trim() : '';

    const nameM = beforeParen.match(/(\w+)$/);
    if (!nameM) continue;
    const fnName = nameM[1];
    const retPrefix = beforeParen.slice(0, beforeParen.length - fnName.length).trim();
    const retWidthM = retPrefix.match(/(\[[^\]]+\])\s*$/);
    const returnWidthExpr = retWidthM ? retWidthM[1] : undefined;

    const args: string[] = [];
    if (argsRaw) {
      for (const part of splitTopLevelDelim(argsRaw, ',')) {
        const noInit = part.replace(/\s*=[\s\S]*$/, '').trim();
        const argNameM = noInit.match(/(\w+)\s*$/);
        if (argNameM && !STRUCTURAL_KEYWORDS.has(argNameM[1])) {
          args.push(argNameM[1]);
        }
      }
    }

    // Non-ANSI input declarations inside function body: `input [3:0] a, b;`
    if (args.length === 0) {
      body = body.replace(
        /\binput\s+(?:(?:logic|reg|wire|bit|int|integer|signed|unsigned)\s+)*(?:\[[^\]]+\]\s*)?([^;]+);/g,
        (_, namesPart: string) => {
          for (const item of splitTopLevelDelim(namesPart, ',')) {
            const nm = item.trim().match(/^(\w+)/);
            if (nm) args.push(nm[1]);
          }
          return '';
        },
      );
    }

    funcs.set(fnName, { name: fnName, args, body: body.trim(), returnWidthExpr });
  }
  return funcs;
}

/** Substitute known variable bindings into an expression safely (preserving `.field` and literals) */
function substExprVars(expr: string, env: Map<string, string>): string {
  if (env.size === 0) return expr;
  // Tokenize carefully so we never substitute inside numeric literals or `.field` names
  let out = '';
  let i = 0;
  const len = expr.length;
  while (i < len) {
    // Skip sized Verilog literals like 4'b1010, 8'hFF
    const litM = expr.slice(i).match(/^(?:\d+)?'s?[bhdoBHDO][0-9a-fA-FxXzZ_?]+/);
    if (litM) {
      out += litM[0];
      i += litM[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(expr[i])) {
      let j = i + 1;
      while (j < len && /\w/.test(expr[j])) j++;
      const ident = expr.slice(i, j);
      const prevCh = i > 0 ? expr[i - 1] : '';
      const bound = prevCh !== '.' && prevCh !== '$' ? env.get(ident) : undefined;
      if (bound !== undefined) {
        const cleanBound = bound.trim();
        const isAtomic = /^(?:[A-Za-z_]\w*|\d+(?:'s?[bhdoBHDO][0-9a-fA-FxXzZ_?]+)?)$/.test(
          cleanBound,
        );
        out += isAtomic ? cleanBound : `(${cleanBound})`;
      } else {
        out += ident;
      }
      i = j;
      continue;
    }
    out += expr[i++];
  }
  return out;
}

function evalPureFuncStatements(
  stmts: string,
  env: Map<string, string>,
  params: Map<string, number>,
  evalConst: ConstEvalFn,
): Map<string, string> {
  const cur = new Map(env);
  let i = 0;
  const src = stmts.trim();
  const len = src.length;

  while (i < len) {
    i = skipWs(src, i);
    if (i >= len) break;

    const slice = src.slice(i);

    // Unwrap bare `begin ... end`
    if (/^begin\b/.test(slice)) {
      const blk = extractBlockOrStmt(src, i);
      if (blk) {
        const innerEnv = evalPureFuncStatements(blk.inner, cur, params, evalConst);
        for (const [k, v] of innerEnv.entries()) cur.set(k, v);
        i = blk.end;
        continue;
      }
    }

    // Local variable declaration inside function: `logic [3:0] res = expr;` or `logic[3:0] res;`
    const declM = slice.match(
      /^(?:logic|reg|bit|int|integer|wire)(?:\s+|(?=\[))(?:(?:signed|unsigned)(?:\s+|(?=\[)))?(?:\[[^\]]+\]\s*)?([^;]+);/,
    );
    if (declM) {
      for (const item of splitTopLevelDelim(declM[1], ',')) {
        const eqIdx = item.indexOf('=');
        if (eqIdx !== -1) {
          const vName = item.slice(0, eqIdx).trim();
          const initExpr = item.slice(eqIdx + 1).trim();
          if (/^\w+$/.test(vName)) cur.set(vName, substExprVars(initExpr, cur));
        } else {
          const vName = item.trim();
          if (/^\w+$/.test(vName) && !cur.has(vName)) cur.set(vName, '0');
        }
      }
      i += declM[0].length;
      continue;
    }

    // `return expr;`
    const retM = slice.match(/^return\s+([^;]+);/);
    if (retM) {
      cur.set('__ret__', substExprVars(retM[1].trim(), cur));
      return cur;
    }

    // `for (init; cond; step) body` inside pure function (unroll statically)
    const forM = slice.match(/^for\s*\(/);
    if (forM) {
      const openP = i + forM[0].length - 1;
      const closeP = findMatchingParen(src, openP);
      if (closeP !== -1) {
        const header = src.slice(openP + 1, closeP);
        const parts = header.split(';').map((s) => s.trim());
        const blk = extractBlockOrStmt(src, closeP + 1);
        if (parts.length === 3 && blk) {
          const initM = parts[0].match(/^(?:(?:int|integer)\s+)?(\w+)\s*=\s*(.+)$/);
          if (initM) {
            const vName = initM[1];
            const startVal = evalConst(initM[2], params);
            if (startVal !== null) {
              let v = startVal;
              let iter = 0;
              while (iter < 64) {
                const lp = new Map(params);
                lp.set(vName, v);
                const condVal = evalConst(parts[1], lp);
                if (condVal === null || condVal === 0) break;
                const iterEnv = new Map(cur);
                iterEnv.set(vName, String(v));
                const nextEnv = evalPureFuncStatements(blk.inner, iterEnv, lp, evalConst);
                for (const [k, val] of nextEnv.entries()) {
                  if (k !== vName) cur.set(k, val);
                }
                const stepStr = parts[2].trim();
                let nextV: number | null = null;
                if (stepStr === `${vName}++` || stepStr === `++${vName}`) nextV = v + 1;
                else if (stepStr === `${vName}--` || stepStr === `--${vName}`) nextV = v - 1;
                else {
                  const am = stepStr.match(new RegExp(`^${vName}\\s*=\\s*(.+)$`));
                  if (am) nextV = evalConst(am[1], lp);
                }
                if (nextV === null || nextV === v) break;
                v = nextV;
                iter++;
              }
              i = blk.end;
              continue;
            }
          }
        }
      }
    }

    // `if (cond) thenBlk [else elseBlk]`
    const ifM = slice.match(/^(?:unique\s+|priority\s+)?if\s*\(/);
    if (ifM) {
      const openP = i + ifM[0].length - 1;
      const closeP = findMatchingParen(src, openP);
      if (closeP !== -1) {
        const condExpr = substExprVars(src.slice(openP + 1, closeP).trim(), cur);
        const thenBlk = extractBlockOrStmt(src, closeP + 1);
        if (thenBlk) {
          let endPos = thenBlk.end;
          let elseInner = '';
          const afterThen = skipWs(src, endPos);
          if (/^else\b/.test(src.slice(afterThen))) {
            const elseBlk = extractBlockOrStmt(src, afterThen + 4);
            if (elseBlk) {
              elseInner = elseBlk.inner;
              endPos = elseBlk.end;
            }
          }
          const condVal = evalConst(condExpr, params);
          if (condVal !== null) {
            const branchInner = condVal !== 0 ? thenBlk.inner : elseInner;
            if (branchInner) {
              const takenEnv = evalPureFuncStatements(branchInner, cur, params, evalConst);
              for (const [k, v] of takenEnv.entries()) cur.set(k, v);
            }
            i = endPos;
            continue;
          }
          const thenEnv = evalPureFuncStatements(thenBlk.inner, cur, params, evalConst);
          const elseEnv = elseInner
            ? evalPureFuncStatements(elseInner, cur, params, evalConst)
            : new Map(cur);
          const allKeys = new Set([...thenEnv.keys(), ...elseEnv.keys()]);
          for (const k of allKeys) {
            const tv = thenEnv.get(k);
            const fv = elseEnv.get(k);
            if (tv === fv) {
              if (tv !== undefined) cur.set(k, tv);
            } else if (tv !== undefined && fv !== undefined) {
              cur.set(k, `((${condExpr}) ? (${tv}) : (${fv}))`);
            } else if (tv !== undefined) {
              cur.set(k, tv);
            } else if (fv !== undefined) {
              cur.set(k, fv);
            }
          }
          i = endPos;
          continue;
        }
      }
    }

    // `case (sel) ... endcase`
    const caseM = slice.match(/^(?:unique\s+|priority\s+)?(?:case|casez|casex)\s*\(/);
    if (caseM) {
      const openP = i + caseM[0].length - 1;
      const closeP = findMatchingParen(src, openP);
      if (closeP !== -1) {
        const selExpr = substExprVars(src.slice(openP + 1, closeP).trim(), cur);
        let cDepth = 1;
        const tokRe = /\b(case|casez|casex|endcase)\b/g;
        tokRe.lastIndex = closeP + 1;
        let tm: RegExpExecArray | null;
        let endcaseIdx = -1;
        let afterEndcase = len;
        while ((tm = tokRe.exec(src)) !== null) {
          if (tm[1] === 'endcase') {
            cDepth--;
            if (cDepth === 0) {
              endcaseIdx = tm.index;
              afterEndcase = tm.index + tm[0].length;
              break;
            }
          } else {
            cDepth++;
          }
        }
        if (endcaseIdx !== -1) {
          const caseBody = src.slice(closeP + 1, endcaseIdx);
          const constSelVal = evalConst(selExpr, params);
          let matchedConstEnv: Map<string, string> | null = null;
          const branches: { cond: string; env: Map<string, string> }[] = [];
          let defEnv = new Map(cur);
          let pos = 0;
          while (pos < caseBody.length) {
            pos = skipWs(caseBody, pos);
            if (pos >= caseBody.length) break;
            let colonIdx = -1;
            let pD = 0;
            for (let k = pos; k < caseBody.length; k++) {
              if (caseBody[k] === '(') pD++;
              else if (caseBody[k] === ')') pD = Math.max(0, pD - 1);
              else if (caseBody[k] === ':' && pD === 0) {
                colonIdx = k;
                break;
              }
            }
            if (colonIdx === -1) break;
            const labelsRaw = caseBody.slice(pos, colonIdx).trim();
            const itemBlk = extractBlockOrStmt(caseBody, colonIdx + 1);
            if (!itemBlk) break;
            const bEnv = evalPureFuncStatements(itemBlk.inner, cur, params, evalConst);
            if (/^default\b/.test(labelsRaw)) {
              defEnv = bEnv;
            } else {
              const labelList = splitTopLevelDelim(labelsRaw, ',');
              if (constSelVal !== null && matchedConstEnv === null) {
                for (const lbl of labelList) {
                  const lv = evalConst(substExprVars(lbl, cur), params);
                  if (lv !== null && lv === constSelVal) {
                    matchedConstEnv = bEnv;
                    break;
                  }
                }
              }
              const conds = labelList.map(
                (lbl) => `((${selExpr}) == (${substExprVars(lbl, cur)}))`,
              );
              branches.push({ cond: conds.join(' | '), env: bEnv });
            }
            pos = itemBlk.end;
          }
          if (constSelVal !== null) {
            const chosen = matchedConstEnv ?? defEnv;
            for (const [k, v] of chosen.entries()) cur.set(k, v);
            i = afterEndcase;
            continue;
          }
          const allKeys = new Set<string>(defEnv.keys());
          for (const b of branches) for (const k of b.env.keys()) allKeys.add(k);
          for (const k of allKeys) {
            let exprAcc = defEnv.get(k) ?? cur.get(k) ?? '0';
            for (let bi = branches.length - 1; bi >= 0; bi--) {
              const bv = branches[bi].env.get(k);
              if (bv !== undefined && bv !== exprAcc) {
                exprAcc = `((${branches[bi].cond}) ? (${bv}) : (${exprAcc}))`;
              }
            }
            cur.set(k, exprAcc);
          }
          i = afterEndcase;
          continue;
        }
      }
    }

    // Simple blocking/non-blocking assignment `target = expr;`
    const stmtBlk = extractBlockOrStmt(src, i);
    if (!stmtBlk) break;
    const stmtStr = stmtBlk.inner.trim().replace(/;$/, '').trim();
    const asgnM = stmtStr.match(/^(\w+)\s*<?=?\s*([\s\S]+)$/);
    if (asgnM && !stmtStr.includes('==')) {
      const lhs = asgnM[1];
      const rhs = asgnM[2].trim();
      cur.set(lhs, substExprVars(rhs, cur));
    }
    i = stmtBlk.end;
  }

  return cur;
}

/**
 * Inline calls to known pure combinational functions (`fnName(arg1, arg2)`) inside any
 * expression or module body, recursively up to 6 passes.
 */
export function inlinePureFunctionCalls(
  text: string,
  functions: Map<string, PureSvFunction>,
  params: Map<string, number>,
  evalConst: ConstEvalFn,
): string {
  if (functions.size === 0) return text;
  let cur = text;

  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    let out = '';
    let i = 0;
    const len = cur.length;

    while (i < len) {
      if (cur[i] === '"') {
        out += cur[i++];
        while (i < len && cur[i] !== '"') {
          if (cur[i] === '\\' && i + 1 < len) {
            out += cur[i] + cur[i + 1];
            i += 2;
          } else {
            out += cur[i++];
          }
        }
        if (i < len) out += cur[i++];
        continue;
      }

      if (/[A-Za-z_]/.test(cur[i])) {
        const prevCh = i > 0 ? cur[i - 1] : '';
        let j = i + 1;
        while (j < len && /\w/.test(cur[j])) j++;
        const ident = cur.slice(i, j);
        const fn = prevCh !== '.' && prevCh !== '$' ? functions.get(ident) : undefined;
        if (fn) {
          const p = skipWs(cur, j);
          if (cur[p] === '(') {
            const closeP = findMatchingParen(cur, p);
            if (closeP !== -1) {
              // Ensure we don't accidentally match a `function` declaration header itself
              const before = cur.slice(Math.max(0, i - 40), i);
              if (!/\bfunction\b[^;]*$/.test(before)) {
                const rawArgs = cur.slice(p + 1, closeP).trim();
                const callArgs = rawArgs ? splitTopLevelDelim(rawArgs, ',') : [];
                const env = new Map<string, string>();
                fn.args.forEach((argName, idx) => {
                  env.set(argName, callArgs[idx] ?? '0');
                });
                const resEnv = evalPureFuncStatements(fn.body, env, params, evalConst);
                const retExpr = resEnv.get('__ret__') ?? resEnv.get(fn.name);
                if (retExpr !== undefined) {
                  out += `(${retExpr})`;
                  i = closeP + 1;
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
        out += ident;
        i = j;
        continue;
      }
      out += cur[i++];
    }

    cur = out;
    if (!changed) break;
  }

  return cur;
}

// ============================================================================
// 4. `interface ... endinterface` & `modport` Extraction
// ============================================================================

export function extractSvInterfaces(code: string): Map<string, SvInterfaceDef> {
  const result = new Map<string, SvInterfaceDef>();
  const ifaceRe =
    /\binterface\s+(?:automatic\s+|static\s+)?(\w+)\s*(?:#\s*\(([\s\S]*?)\)\s*)?(?:\(([\s\S]*?)\)\s*)?;([\s\S]*?)\bendinterface\b(?:\s*:\s*\w+)?/g;
  let m: RegExpExecArray | null;
  while ((m = ifaceRe.exec(code)) !== null) {
    const name = m[1];
    const paramRaw = m[2] ?? '';
    const portRaw = m[3] ?? '';
    const body = m[4] ?? '';

    const params: { name: string; defaultExpr: string }[] = [];
    if (paramRaw.trim()) {
      for (const entry of splitTopLevelDelim(paramRaw, ',')) {
        const pm = entry.match(
          /^(?:parameter\s+)?(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?(\w+)\s*=\s*([\s\S]+)$/,
        );
        if (pm) params.push({ name: pm[1], defaultExpr: pm[2].trim() });
      }
    }

    const headerPorts: { name: string; widthExpr?: string; signed: boolean }[] = [];
    const signals: SvInterfaceSignal[] = [];
    const seenSig = new Set<string>();

    if (portRaw.trim()) {
      for (const entry of splitTopLevelDelim(portRaw, ',')) {
        const tr = entry.replace(/\s*=[\s\S]*$/, '').trim();
        const pm = tr.match(
          /^(?:(?:input|output|inout)(?:\s+|(?=\[)))?(?:(?:logic|wire|reg|bit)(?:\s+|(?=\[)))?(signed(?:\s+|(?=\[))|unsigned(?:\s+|(?=\[)))?(\[[^\]]+\]\s*)?(\w+)$/,
        );
        if (pm) {
          const sigName = pm[3];
          const sigObj = {
            name: sigName,
            widthExpr: pm[2]?.trim(),
            signed: (pm[1] ?? '').trim() === 'signed',
          };
          headerPorts.push(sigObj);
          if (!seenSig.has(sigName)) {
            seenSig.add(sigName);
            signals.push(sigObj);
          }
        }
      }
    }

    // Parse body parameter/localparam declarations
    for (const pm of body.matchAll(
      /\b(?:parameter|localparam)\s+(?:(?:int|integer|logic|bit|signed|unsigned)\s+)*(?:\[[^\]]+\]\s+)?([^;]+);/g,
    )) {
      for (const entry of splitTopLevelDelim(pm[1], ',')) {
        const eq = entry.indexOf('=');
        if (eq === -1) continue;
        const pn = entry.slice(0, eq).trim();
        const pe = entry.slice(eq + 1).trim();
        if (/^\w+$/.test(pn)) params.push({ name: pn, defaultExpr: pe });
      }
    }

    // Parse body signal declarations (`logic [W-1:0] data, valid;`)
    const bodyWithoutModports = body.replace(/\bmodport\s+\w+\s*\([\s\S]*?\)\s*;/g, ' ');
    for (const dm of bodyWithoutModports.matchAll(
      /\b(?:logic|wire|reg|bit)(?:\s+|(?=\[))(signed(?:\s+|(?=\[))|unsigned(?:\s+|(?=\[)))?(\[[^\]]+\]\s*)?([^;]+);/g,
    )) {
      const signed = (dm[1] ?? '').trim() === 'signed';
      const widthExpr = dm[2]?.trim();
      for (const item of splitTopLevelDelim(dm[3], ',')) {
        const noInit = item.replace(/\s*=[\s\S]*$/, '').trim();
        const nm = noInit.match(/^(\w+)$/);
        if (nm && !seenSig.has(nm[1])) {
          seenSig.add(nm[1]);
          signals.push({ name: nm[1], widthExpr, signed });
        }
      }
    }

    // Parse `modport mp_name (input a, b, output c);`
    const modports = new Map<string, SvInterfaceModport>();
    for (const mp of body.matchAll(/\bmodport\s+(\w+)\s*\(([\s\S]*?)\)\s*;/g)) {
      const mpName = mp[1];
      const dirs = new Map<string, 'in' | 'out' | 'inout'>();
      let curDir: 'in' | 'out' | 'inout' = 'in';
      for (const item of splitTopLevelDelim(mp[2], ',')) {
        const tr = item.trim();
        if (!tr) continue;
        const dirM = tr.match(/^(input|output|inout)\s+(.+)$/);
        let rest = tr;
        if (dirM) {
          curDir = dirM[1] === 'output' ? 'out' : dirM[1] === 'inout' ? 'inout' : 'in';
          rest = dirM[2].trim();
        }
        const sigM = rest.match(/^(\w+)$/);
        if (sigM) dirs.set(sigM[1], curDir);
      }
      modports.set(mpName, { name: mpName, dirs });
    }

    result.set(name, { name, params, headerPorts, signals, modports });
  }
  return result;
}

// ============================================================================
// 5. `inside` Set Membership Operator Rewriter
// ============================================================================

/** Convert a Verilog wildcard literal (e.g. `4'b11??`, `8'hA?`) to `(lhs & mask) == val`, or null if no wildcards */
function buildWildcardMatchExpr(lhs: string, rawItem: string): string | null {
  const m = rawItem.trim().match(/^(\d+)?'s?([bhBH])([0-9a-fA-FxXzZ?_]+)$/);
  if (!m) return null;
  const base = m[2].toLowerCase();
  const digits = m[3].replace(/_/g, '');
  if (!/[?xXzZ]/.test(digits)) return null;

  let bits = '';
  if (base === 'b') {
    bits = digits.toLowerCase();
  } else {
    for (const ch of digits.toLowerCase()) {
      if (ch === '?' || ch === 'x' || ch === 'z') bits += '????';
      else bits += parseInt(ch, 16).toString(2).padStart(4, '0');
    }
  }
  const declaredW = m[1] ? parseInt(m[1], 10) : bits.length;
  if (bits.length < declaredW) bits = bits.padStart(declaredW, '0');
  else if (bits.length > declaredW) bits = bits.slice(bits.length - declaredW);

  let maskBits = '';
  let valBits = '';
  for (const b of bits) {
    if (b === '?' || b === 'x' || b === 'z') {
      maskBits += '0';
      valBits += '0';
    } else {
      maskBits += '1';
      valBits += b;
    }
  }
  return `(((${lhs}) & ${declaredW}'b${maskBits}) == ${declaredW}'b${valBits})`;
}

/**
 * Rewrite SystemVerilog `lhs inside { item1, [lo:hi], 4'b11??, ... }` expressions
 * into equivalent pure Verilog boolean expressions for synthesis.
 */
export function expandInsideExpressions(code: string): string {
  if (!/\binside\s*\{/.test(code)) return code;

  let cur = code;
  for (let pass = 0; pass < 12; pass++) {
    const m = /\binside\s*\{/.exec(cur);
    if (!m) break;

    const insideStart = m.index;
    const openBrace = cur.indexOf('{', insideStart);
    // Find matching `}`
    let depth = 0;
    let closeBrace = -1;
    for (let i = openBrace; i < cur.length; i++) {
      if (cur[i] === '{') depth++;
      else if (cur[i] === '}') {
        depth--;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace === -1) break;

    // Scan backward from `insideStart` to extract the LHS operand of `inside`
    let lhsEnd = insideStart;
    while (lhsEnd > 0 && /\s/.test(cur[lhsEnd - 1])) lhsEnd--;
    let lhsStart = lhsEnd;
    let pD = 0;
    let bD = 0;
    let cD = 0;
    while (lhsStart > 0) {
      const ch = cur[lhsStart - 1];
      if (ch === ')') {
        pD++;
        lhsStart--;
        continue;
      }
      if (ch === ']') {
        bD++;
        lhsStart--;
        continue;
      }
      if (ch === '}') {
        cD++;
        lhsStart--;
        continue;
      }
      if (ch === '(') {
        if (pD > 0) {
          pD--;
          lhsStart--;
          continue;
        }
        break;
      }
      if (ch === '[') {
        if (bD > 0) {
          bD--;
          lhsStart--;
          continue;
        }
        break;
      }
      if (ch === '{') {
        if (cD > 0) {
          cD--;
          lhsStart--;
          continue;
        }
        break;
      }
      if (pD === 0 && bD === 0 && cD === 0) {
        if (/[;,?:=&|!<>]/.test(ch)) break;
        // Stop at leading keyword like `if`, `assign`, `return`
        if (/\s/.test(ch)) {
          const beforeWs = cur.slice(0, lhsStart).trimEnd();
          const lastWordM = beforeWs.match(/(\w+)$/);
          if (lastWordM && /^(?:if|else|return|assign|case|while|not|and|or)$/.test(lastWordM[1])) {
            break;
          }
          // Stop before whitespace if we already collected a complete identifier/paren/slice
          const collected = cur.slice(lhsStart, lhsEnd).trim();
          if (collected && !/[+\-*/%]$/.test(beforeWs)) break;
        }
      }
      lhsStart--;
    }

    const lhs = cur.slice(lhsStart, lhsEnd).trim();
    if (!lhs) break;
    const setRaw = cur.slice(openBrace + 1, closeBrace).trim();
    const items = splitTopLevelDelim(setRaw, ',').filter(Boolean);

    const clauses: string[] = [];
    for (const item of items) {
      const tr = item.trim();
      // Range item `[lo:hi]`
      if (tr.startsWith('[') && tr.endsWith(']')) {
        const inner = tr.slice(1, -1);
        const colonIdx = inner.indexOf(':');
        if (colonIdx !== -1) {
          const lo = inner.slice(0, colonIdx).trim();
          const hi = inner.slice(colonIdx + 1).trim();
          clauses.push(`(((${lhs}) >= (${lo})) & ((${lhs}) <= (${hi})))`);
          continue;
        }
      }
      // Wildcard literal `4'b11??` / `8'hA?`
      const wc = buildWildcardMatchExpr(lhs, tr);
      if (wc) {
        clauses.push(wc);
        continue;
      }
      // Standard equality item
      clauses.push(`((${lhs}) == (${tr}))`);
    }

    const replacement = clauses.length > 0 ? `(${clauses.join(' | ')})` : "1'b0";
    cur = cur.slice(0, lhsStart) + replacement + cur.slice(closeBrace + 1);
  }

  return cur;
}

// ============================================================================
// 6. `$readmemh` / `$readmemb` Memory File Parser
// ============================================================================

export function parseReadmemData(
  content: string,
  radix: 2 | 16,
  size: number,
  elemWidth: number,
  startAddr?: number,
  endAddr?: number,
): { addr: number; value: number }[] {
  const cleaned = content.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  const tokens = cleaned.split(/\s+/).filter(Boolean);

  const lo = startAddr !== undefined ? startAddr : 0;
  const hi = endAddr !== undefined ? endAddr : size - 1;
  const step = hi >= lo ? 1 : -1;
  let addr = lo;
  const mask = elemWidth >= 32 ? 0xffffffff : (1 << elemWidth) - 1;
  const entries: { addr: number; value: number }[] = [];

  for (const tok of tokens) {
    if (tok.startsWith('@')) {
      // IEEE 1800: `@addr` is ALWAYS hexadecimal even in $readmemb
      const jump = parseInt(tok.slice(1).replace(/_/g, ''), 16);
      if (Number.isFinite(jump)) addr = jump;
      continue;
    }
    const cleanNum = tok.replace(/_/g, '').replace(/[xXzZ?]/g, '0');
    const val = parseInt(cleanNum, radix);
    if (!Number.isFinite(val)) continue;
    const inBounds = addr >= 0 && addr < size && (step > 0 ? addr <= hi : addr >= hi);
    if (inBounds) {
      entries.push({ addr, value: (val & mask) >>> 0 });
    }
    addr += step;
  }

  return entries;
}
