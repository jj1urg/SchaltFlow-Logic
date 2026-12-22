/**
 * Pure DOM-independent Verilog / SystemVerilog syntax & static diagnostic validator.
 * Gives immediate line-numbered errors/warnings in the HDL editor and prevents broken syntax
 * from silently synthesizing into disconnected circuits.
 */

export type HdlDiagnosticSeverity = 'error' | 'warning';

import { isPureCombinationalFunctionBody } from './hdlPreprocess';

export interface HdlDiagnostic {
  line: number; // 1-based line number
  column?: number; // 1-based column number
  length?: number; // caret highlight width
  severity: HdlDiagnosticSeverity;
  code?: string;
  caretLabel?: string;
  message: string;
  help?: string;
}

export interface FormattedRustHdlDiagnostic {
  severity: HdlDiagnosticSeverity;
  code?: string;
  header: string;
  location: string;
  lineNumber: number;
  lineText: string | null;
  caretPadding: number;
  caretLength: number;
  caretLabel?: string;
  help?: string;
  plainText: string;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

export function findClosestMatch(
  target: string,
  candidates: Iterable<string>,
  maxDist = 2,
): string | null {
  if (!target) return null;
  const limit = target.length <= 3 ? Math.min(1, maxDist) : maxDist;
  let best: string | null = null;
  let bestDist = limit + 1;
  const lower = target.toLowerCase();
  for (const cand of candidates) {
    if (!cand || cand === target) continue;
    if (Math.abs(cand.length - target.length) > limit) continue;
    const d = editDistance(lower, cand.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return bestDist <= limit ? best : null;
}

/**
 * Format an `HdlDiagnostic` into a `rustc`-style snippet with file:line:col,
 * exact source line, caret underline (`^^^`), and `help:` suggestion.
 */
export function formatRustHdlDiagnostic(
  diag: HdlDiagnostic,
  source: string,
  fileName = 'hdl.sv',
): FormattedRustHdlDiagnostic {
  const sevLabel = diag.severity === 'error' ? 'error' : 'warning';
  const codeTag = diag.code ? `[${diag.code}]` : '';
  const header = `${sevLabel}${codeTag}: ${diag.message}`;

  const lines = source.split(/\r?\n/);
  const lineText = diag.line >= 1 && diag.line <= lines.length ? lines[diag.line - 1] : null;
  const col = Math.max(1, diag.column ?? 1);
  const location = `${fileName}:${diag.line}:${col}`;
  const caretPadding =
    lineText !== null ? Math.min(col - 1, lineText.length) : Math.max(0, col - 1);
  const caretLength = Math.max(1, diag.length ?? 1);

  const gutterW = String(diag.line).length;
  const padGutter = ' '.repeat(gutterW);
  const outLines: string[] = [header, `${padGutter}--> ${location}`];
  if (lineText !== null) {
    const lineNumStr = String(diag.line).padStart(gutterW, ' ');
    const carets = '^'.repeat(caretLength);
    const suffix = diag.caretLabel ? ` ${diag.caretLabel}` : '';
    outLines.push(`${padGutter} |`);
    outLines.push(`${lineNumStr} | ${lineText}`);
    outLines.push(`${padGutter} | ${' '.repeat(caretPadding)}${carets}${suffix}`);
  }
  if (diag.help) {
    outLines.push(`  = help: ${diag.help}`);
  }

  return {
    severity: diag.severity,
    code: diag.code,
    header,
    location,
    lineNumber: diag.line,
    lineText,
    caretPadding,
    caretLength,
    caretLabel: diag.caretLabel,
    help: diag.help,
    plainText: outLines.join('\n'),
  };
}

export interface HdlIgnoredLine {
  line: number; // 1-based line number
  reason: string;
}

const SV_KEYWORDS = new Set([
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
  'real',
  'realtime',
  'string',
  'event',
  'signed',
  'unsigned',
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
  'property',
  'endproperty',
  'sequence',
  'endsequence',
  'typedef',
  'struct',
  'enum',
  'packed',
  'import',
  'export',
  'package',
  'endpackage',
  'interface',
  'endinterface',
  'assert',
  'assume',
  'cover',
  'restrict',
  'expect',
  'unique',
  'priority',
  'return',
  'automatic',
  'static',
  'and',
  'or',
  'xor',
  'nand',
  'nor',
  'xnor',
  'not',
  'buf',
  'bufif0',
  'bufif1',
  'notif0',
  'notif1',
  'timeunit',
  'timeprecision',
  'class',
  'endclass',
  'clocking',
  'endclocking',
  'covergroup',
  'endgroup',
  'specify',
  'endspecify',
  'disable',
  'iff',
  'byte',
  'shortint',
  'longint',
  'time',
  'shortreal',
  'void',
  'const',
  'var',
  'ref',
  'inside',
  'union',
  'break',
  'continue',
  'repeat',
  'forever',
  'do',
  'tri',
  'tri0',
  'tri1',
  'wand',
  'wor',
  'supply0',
  'supply1',
  'uwire',
  'defparam',
  'foreach',
  'modport',
]);

/** Replace comments, strings, and compiler directives with spaces while strictly preserving `\n` line numbers. */
function maskNonCodePreservingLines(
  src: string,
  diagnostics: HdlDiagnostic[],
): {
  masked: string;
  lineOfOffset: (off: number) => number;
  colOfOffset: (off: number) => number;
  sourceLines: string[];
} {
  const lineStarts: number[] = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\n') lineStarts.push(i + 1);
  }
  const lineOfOffset = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= off) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };
  const colOfOffset = (off: number): number => {
    const ln = lineOfOffset(off);
    return Math.max(1, off - lineStarts[ln - 1] + 1);
  };
  const sourceLines = src.split(/\r?\n/);

  const out: string[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }
    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      const startLine = lineOfOffset(i);
      out.push(' ', ' ');
      i += 2;
      let closed = false;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out.push(' ', ' ');
          i += 2;
          closed = true;
          break;
        }
        out.push(src[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (!closed) {
        diagnostics.push({
          line: startLine,
          column: colOfOffset(i - 2),
          length: 2,
          code: 'E0002',
          caretLabel: "閉じられていないコメント '/*'",
          severity: 'error',
          message: 'ブロックコメント `/* ... */` が閉じられていません',
          help: "コメントの末尾に '*/' を追加して閉じてください。",
        });
      }
      continue;
    }
    // Compiler directive at start of line (`timescale, `define, `ifdef, etc.)
    if (ch === '`') {
      // Mask entire line for line-start directives; otherwise mask just the macro token
      let lineStart = i;
      while (lineStart > 0 && src[lineStart - 1] !== '\n') lineStart--;
      const beforeOnLine = src.slice(lineStart, i).trim();
      if (beforeOnLine === '') {
        while (i < n && src[i] !== '\n') {
          out.push(' ');
          i++;
        }
      } else {
        // Inline macro token (e.g. `WIDTH): replace with a benign constant placeholder preserving exact column offsets
        out.push('0');
        i++;
        while (i < n && /\w/.test(src[i])) {
          out.push(' ');
          i++;
        }
      }
      continue;
    }
    // String literal
    if (ch === '"') {
      const startLine = lineOfOffset(i);
      out.push(' ');
      i++;
      let closed = false;
      while (i < n) {
        if (src[i] === '\\' && i + 1 < n) {
          out.push(' ', src[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          out.push(' ');
          i++;
          closed = true;
          break;
        }
        if (src[i] === '\n') {
          break;
        }
        out.push(' ');
        i++;
      }
      if (!closed) {
        diagnostics.push({
          line: startLine,
          column: colOfOffset(i),
          length: 1,
          code: 'E0003',
          caretLabel: '閉じられていない文字列リテラル',
          severity: 'error',
          message: '文字列リテラル `"` が閉じられていません',
          help: "文字列の末尾に '\"' を追加してください。",
        });
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return { masked: out.join(''), lineOfOffset, colOfOffset, sourceLines };
}

/** Validate sized & unsized numeric literals (e.g. 4'b102, 1'b, 4', ', 8'd12a) across masked code. */
function checkSizedNumericLiterals(
  masked: string,
  lineOfOffset: (off: number) => number,
  colOfOffset: (off: number) => number,
  diagnostics: HdlDiagnostic[],
): void {
  const n = masked.length;
  for (let i = 0; i < n; i++) {
    if (masked[i] !== "'") continue;

    // Optional bit-width prefix immediately before `'`
    let sizeStart = i;
    while (sizeStart > 0 && /[0-9]/.test(masked[sizeStart - 1])) sizeStart--;
    const sizePrefix = masked.slice(sizeStart, i);
    const hasIdentBefore = sizeStart > 0 && /[a-zA-Z_$]/.test(masked[sizeStart - 1]);
    const nextCh = masked[i + 1] ?? '';

    // 1. Valid SystemVerilog assignment pattern `'{...}` or static cast `'(...)`
    if (nextCh === '{' || nextCh === '(') {
      continue;
    }

    // 2. Valid SystemVerilog unsized fill literal (`'0`, `'1`, `'x`, `'X`, `'z`, `'Z`)
    if (
      sizePrefix === '' &&
      !hasIdentBefore &&
      /^[01xXzZ](?![0-9a-zA-Z_])/.test(masked.slice(i + 1))
    ) {
      i += 1;
      continue;
    }

    // 3. Based numeric literal (`[size]'[s|S](b|o|d|h)<digits>`)
    const basedM = !hasIdentBefore
      ? masked.slice(i + 1).match(/^([sS])?([bBoOdDhH])([0-9a-zA-Z?_]*)/)
      : null;
    if (basedM) {
      const signedPart = basedM[1] ?? '';
      const baseChar = basedM[2];
      const base = baseChar.toLowerCase();
      const rawDigits = basedM[3];
      const digits = rawDigits.replaceAll('_', '');
      const raw = masked.slice(sizeStart, i + 1 + basedM[0].length);
      const line = lineOfOffset(sizeStart);
      const column = colOfOffset(sizeStart);

      if (digits.length === 0) {
        diagnostics.push({
          line,
          column,
          length: raw.length,
          code: 'E0004',
          caretLabel: 'リテラルの値（桁）がありません',
          severity: 'error',
          message: `数値リテラル '${raw}' の値（桁）が記述されていません`,
          help: `基数 '${signedPart}${baseChar}' の後に数値を記述してください（例: ${sizePrefix || '1'}'${signedPart}${baseChar}0）。`,
        });
      } else if (base === 'b' && /[^01xXzZ?]/.test(digits)) {
        diagnostics.push({
          line,
          column,
          length: raw.length,
          code: 'E0004',
          caretLabel: '2進リテラルに不正な桁があります',
          severity: 'error',
          message: `2進リテラル '${raw}' に 0/1/x/z 以外の文字が含まれています`,
          help: "2進リテラル ('b) には 0, 1, x, z, ? のみ使用できます。10進なら 'd、16進なら 'h を使用してください。",
        });
      } else if (base === 'o' && /[^0-7xXzZ?]/.test(digits)) {
        diagnostics.push({
          line,
          column,
          length: raw.length,
          code: 'E0004',
          caretLabel: '8進リテラルに不正な桁があります',
          severity: 'error',
          message: `8進リテラル '${raw}' に 0〜7 以外の文字が含まれています`,
          help: "8進リテラル ('o) には 0〜7, x, z のみ使用できます。",
        });
      } else if (base === 'd' && /[^0-9xXzZ?]/.test(digits)) {
        diagnostics.push({
          line,
          column,
          length: raw.length,
          code: 'E0004',
          caretLabel: '10進リテラルに不正な桁があります',
          severity: 'error',
          message: `10進リテラル '${raw}' に数字以外の文字が含まれています`,
          help: "16進数を書く場合は 'd ではなく 'h を使用してください。",
        });
      } else if (base === 'h' && /[^0-9a-fA-FxXzZ?]/.test(digits)) {
        diagnostics.push({
          line,
          column,
          length: raw.length,
          code: 'E0004',
          caretLabel: '16進リテラルに不正な桁があります',
          severity: 'error',
          message: `16進リテラル '${raw}' に 0〜9 / A〜F 以外の文字が含まれています`,
          help: "16進リテラル ('h) には 0〜9, a〜f, A〜F, x, z, ? のみ使用できます。",
        });
      }
      i += basedM[0].length;
      continue;
    }

    // 4. Bare `'`, incomplete `4'`, or invalid base specifier (`4'z10`, `4'0`, `'01`, etc.)
    const tailM = masked.slice(i + 1).match(/^[0-9a-zA-Z?_]*/);
    const tail = tailM ? tailM[0] : '';
    const errStart = hasIdentBefore ? i : sizeStart;
    const raw = masked.slice(errStart, i + 1 + tail.length);
    const line = lineOfOffset(errStart);
    const column = colOfOffset(errStart);
    diagnostics.push({
      line,
      column,
      length: Math.max(1, raw.length),
      code: 'E0004',
      caretLabel: tail.length === 0 ? '不完全なリテラルです' : '不正なリテラル記法です',
      severity: 'error',
      message:
        tail.length === 0
          ? `不完全なリテラル '${raw}' があります`
          : `不正な数値リテラル '${raw}' があります`,
      help: "数値リテラルは 4'b0101 / 8'hFF / '0 のように正しい基数と値を記述してください。",
    });
    i += tail.length;
  }
}

/** Detect stray or misspelled tokens outside module/package/interface/typedef/import/param declarations. */
function checkTopLevelTokens(
  masked: string,
  lineOfOffset: (off: number) => number,
  colOfOffset: (off: number) => number,
  diagnostics: HdlDiagnostic[],
): void {
  const TOP_KEYWORDS = [
    'module',
    'package',
    'interface',
    'typedef',
    'import',
    'parameter',
    'localparam',
  ];
  // Strip valid top-level blocks/declarations preserving character offsets
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  let outside = masked;
  outside = outside.replace(/\bmodule\b[\s\S]*?\bendmodule\b(?:\s*:\s*\w+)?/g, blank);
  outside = outside.replace(/\bpackage\b[\s\S]*?\bendpackage\b(?:\s*:\s*\w+)?/g, blank);
  outside = outside.replace(/\binterface\b[\s\S]*?\bendinterface\b(?:\s*:\s*\w+)?/g, blank);
  outside = outside.replace(/\btypedef\s+(?:struct|enum)\b[\s\S]*?\{[\s\S]*?\}\s*\w+\s*;/g, blank);
  outside = outside.replace(/\btypedef\b[\s\S]*?;/g, blank);
  outside = outside.replace(/\bimport\b[\s\S]*?;/g, blank);
  outside = outside.replace(/\b(?:parameter|localparam)\b[\s\S]*?;/g, blank);
  outside = outside.replace(/\bfunction\b[\s\S]*?\bendfunction\b/g, blank);

  const firstWord = outside.match(/\b([a-zA-Z_]\w*)\b/);
  if (firstWord && firstWord.index !== undefined) {
    const word = firstWord[1];
    // Ignore stray `endmodule` etc. already reported by checkBalancedBlockKeywords
    if (
      word === 'endmodule' ||
      word === 'endpackage' ||
      word === 'endinterface' ||
      word === 'end' ||
      word === 'endcase'
    ) {
      return;
    }
    const suggestion = findClosestMatch(word, TOP_KEYWORDS);
    diagnostics.push({
      line: lineOfOffset(firstWord.index),
      column: colOfOffset(firstWord.index),
      length: word.length,
      code: 'E0010',
      caretLabel: 'モジュール／パッケージ外の不正なトークン',
      severity: 'error',
      message: `トップレベルで予期しないトークン '${word}' が見つかりました`,
      help: suggestion
        ? `もしかして '${suggestion}' の入力ミスですか？`
        : "トップレベルには 'module', 'package', 'interface', 'typedef', 'import' のみ記述できます。",
    });
  }
}

/** Check balanced `()`, `[]`, `{}` across the masked source. */
function checkBalancedDelimiters(
  masked: string,
  lineOfOffset: (off: number) => number,
  diagnostics: HdlDiagnostic[],
): void {
  const stack: { ch: string; line: number }[] = [];
  const matchOpen: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  const matchClose: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, line: lineOfOffset(i) });
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const expectedOpen = matchOpen[ch];
      if (stack.length === 0) {
        diagnostics.push({
          line: lineOfOffset(i),
          severity: 'error',
          message: `対応する開き括弧がない \`${ch}\` があります`,
        });
      } else if (stack[stack.length - 1].ch !== expectedOpen) {
        const top = stack.pop()!;
        diagnostics.push({
          line: lineOfOffset(i),
          severity: 'error',
          message: `括弧の不一致: ${top.line} 行目の \`${top.ch}\` に対して \`${ch}\` が現れました`,
        });
      } else {
        stack.pop();
      }
    }
  }

  for (const unclosed of stack) {
    diagnostics.push({
      line: unclosed.line,
      severity: 'error',
      message: `\`${unclosed.ch}\` に対応する閉じ括弧 \`${matchClose[unclosed.ch]}\` がありません`,
    });
  }
}

/** Check balanced block keywords: module/endmodule, begin/end, case/endcase, generate/endgenerate, etc. */
function checkBalancedBlockKeywords(
  masked: string,
  lineOfOffset: (off: number) => number,
  diagnostics: HdlDiagnostic[],
  rawSource?: string,
): void {
  const openToClose: Record<string, string> = {
    module: 'endmodule',
    begin: 'end',
    case: 'endcase',
    casex: 'endcase',
    casez: 'endcase',
    generate: 'endgenerate',
    function: 'endfunction',
    task: 'endtask',
    property: 'endproperty',
    sequence: 'endsequence',
    package: 'endpackage',
    interface: 'endinterface',
  };
  const closeToExpected: Record<string, string[]> = {
    endmodule: ['module'],
    end: ['begin'],
    endcase: ['case', 'casex', 'casez'],
    endgenerate: ['generate'],
    endfunction: ['function'],
    endtask: ['task'],
    endproperty: ['property'],
    endsequence: ['sequence'],
    endpackage: ['package'],
    endinterface: ['interface'],
  };

  const stack: { kw: string; line: number }[] = [];
  const wordRe = /\b([a-zA-Z_]\w*)\b/g;
  let m: RegExpExecArray | null;
  let moduleCount = 0;
  let packageOrIfaceCount = 0;

  while ((m = wordRe.exec(masked)) !== null) {
    const word = m[1];
    const pos = m.index;
    // Ignore `.port` or `end : label` preceded by dot or colon
    if (pos > 0 && masked[pos - 1] === '.') continue;

    if (openToClose[word]) {
      // Ignore `export "DPI-C" function` or `import ...` style rare prefixes; normal open pushes
      if (word === 'module') moduleCount++;
      if (word === 'package' || word === 'interface') packageOrIfaceCount++;
      stack.push({ kw: word, line: lineOfOffset(pos) });
    } else if (closeToExpected[word]) {
      const allowed = closeToExpected[word];
      if (stack.length === 0) {
        diagnostics.push({
          line: lineOfOffset(pos),
          severity: 'error',
          message: `対応する開始キーワードがない \`${word}\` があります`,
        });
      } else {
        const top = stack[stack.length - 1];
        if (allowed.includes(top.kw)) {
          stack.pop();
        } else {
          // Search deeper in stack to report accurate missing inner closer
          const matchIdx = [...stack].reverse().findIndex((item) => allowed.includes(item.kw));
          if (matchIdx !== -1) {
            const realIdx = stack.length - 1 - matchIdx;
            for (let k = stack.length - 1; k > realIdx; k--) {
              const missing = stack.pop()!;
              diagnostics.push({
                line: missing.line,
                severity: 'error',
                message: `\`${missing.kw}\` に対応する \`${openToClose[missing.kw]}\` がありません`,
              });
            }
            stack.pop();
          } else {
            diagnostics.push({
              line: lineOfOffset(pos),
              severity: 'error',
              message: `\`${word}\` に対応する開始キーワードが見つかりません`,
            });
          }
        }
      }
    }
  }

  for (const unclosed of stack) {
    diagnostics.push({
      line: unclosed.line,
      severity: 'error',
      message: `\`${unclosed.kw}\` に対応する \`${openToClose[unclosed.kw]}\` がありません`,
    });
  }

  const hasHeaderDecls =
    packageOrIfaceCount > 0 ||
    /\b(?:typedef|localparam|parameter|enum|struct|import)\b/.test(masked) ||
    Boolean(
      rawSource && /(?:^|\n)[ \t]*`(?:define|include|ifdef|ifndef|timescale)\b/.test(rawSource),
    );

  if (moduleCount === 0 && !hasHeaderDecls && masked.trim().length > 0) {
    diagnostics.push({
      line: 1,
      severity: 'error',
      message: 'Verilog / SystemVerilog の `module ... endmodule` 定義が見つかりません',
    });
  }
}

/** Validate an expression fragment (RHS of `assign` or assignment, condition, etc.) for syntax errors. */
function validateExprSyntax(expr: string, line: number, diagnostics: HdlDiagnostic[]): void {
  const s = expr.trim();
  if (!s) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '右辺の式がありません',
      severity: 'error',
      message: '代入の右辺式が空です',
      help: "代入演算子 ('=' / '<=') の右側に式やリテラル（例: 1'b0）を記述してください。",
    });
    return;
  }
  // Normalize sized/based numeric literals (e.g. `4'b1???`, `8'hFF`, `'0`) and `$sysfunc` to `0`
  // so wildcard `?` digits inside casez/casex literals never masquerade as ternary `?` operators.
  const norm = s
    .replace(/\b\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ?_]+/g, ' 0 ')
    .replace(/'[01xXzZ]\b/g, ' 0 ')
    .replace(/\$\w+/g, ' 0 ');
  const normTrim = norm.trim();

  // Trailing binary / ternary / unary-prefix operator (e.g. `a &`, `a +`, `a ? b`, `~`, `!`)
  if (
    /(?:===|!==|<<<|>>>|&&|\|\||==|!=|<=|>=|<<|>>|~&|~\||~\^|\^~|[+\-*/%&|^?:,~!])$/.test(normTrim)
  ) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '式が演算子で途切れています',
      severity: 'error',
      message: `式の末尾が演算子で途切れています: \`${s.slice(-16)}\``,
      help: '演算子の後に右辺オペランドを記述するか、不要な演算子を削除してください。',
    });
    return;
  }
  // Leading binary-only operator (not unary +, -, ~, !, &, |, ^, ~&, ~|, ~^)
  if (/^(?:===|!==|<<<|>>>|\*|\/|%|&&|\|\||==|!=|<=|>=|<<|>>|\?|:|,)/.test(normTrim)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '式の先頭に不正な演算子があります',
      severity: 'error',
      message: `式の先頭に不正な演算子があります: \`${s.slice(0, 16)}\``,
      help: '二項演算子の左側に式を追加するか、不要な演算子を削除してください。',
    });
    return;
  }
  // Invalid consecutive binary operators (e.g., `a & | b`, `a + * b`)
  if (/(?:[&|^+\-*/%]\s*(?:\*|\/|%|&&|\|\||===|!==|==|!=|<=|>=))/.test(normTrim)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '演算子が連続しています',
      severity: 'error',
      message: `演算子の並びが不正です: \`${s.slice(0, 32)}\``,
      help: '演算子の間に式または括弧を記述してください。',
    });
    return;
  }
  // Empty `()` (not preceded by a function/system-task name), empty `{}`, or empty `[]`
  if (/(?:^|[^a-zA-Z0-9_$'])\(\s*\)/.test(s)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: "空の括弧 '()' があります",
      severity: 'error',
      message: "式の中に空の括弧 '()' があります",
      help: '括弧の中に有効な式を記述するか、不要な括弧を削除してください。',
    });
    return;
  }
  if (/(?<!')\{\s*\}/.test(s)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: "空の連結 '{}' があります",
      severity: 'error',
      message: "空のビット連結 '{}' があります",
      help: '連結する信号またはリテラルを `{}` 内に記述してください。',
    });
    return;
  }
  if (/\[\s*\]/.test(s)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: "空の添字 '[]' があります",
      severity: 'error',
      message: "空のビット選択／配列添字 '[]' があります",
      help: '添字式またはビット範囲（例: `[7:0]`）を記述してください。',
    });
    return;
  }
  // Empty comma slot (e.g. `{a, }`, `{, a}`, `{a,,b}`)
  if (/(?:[([{,]\s*,)|(,\s*[)\]}])/.test(s)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: "カンマ ',' の前後に式がありません",
      severity: 'error',
      message: "カンマ ',' の前後に式または要素が記述されていません",
      help: "余分な ',' を削除するか、欠けている式を補ってください。",
    });
    return;
  }
  // Missing middle branch in ternary (`s ? : b`)
  if (/\?\s*:/.test(normTrim)) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '三項演算子の真値式がありません',
      severity: 'error',
      message: "三項演算子 '? :' の真値側の式が空です",
      help: '条件式 ? 真の値 : 偽の値 の形式で記述してください。',
    });
    return;
  }
  // Adjacent operands with missing operator (e.g. `a b`, `a 1'b0`, `(a) b`, `(a) (b)`)
  const adjWordM = norm.match(/\b([a-zA-Z_]\w*|\d[\d_]*)\s+([a-zA-Z_]\w*|\d[\d_]*)\b/);
  if (adjWordM && !SV_KEYWORDS.has(adjWordM[1]) && !SV_KEYWORDS.has(adjWordM[2])) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '演算子が不足しています',
      severity: 'error',
      message: `式の中に演算子なしで並んだトークンがあります: \`${adjWordM[0]}\``,
      help: "オペランドの間に演算子（'+', '&', '|', '==' など）またはカンマ ',' を記述してください。",
    });
    return;
  }
  const adjCloseM = norm.match(/([)\]}])\s+([a-zA-Z_]\w*|\d[\d_]*|\()/);
  if (adjCloseM && !SV_KEYWORDS.has(adjCloseM[2])) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '演算子が不足しています',
      severity: 'error',
      message: `括弧の後ろに演算子なしで式が続いています: \`${adjCloseM[0]}\``,
      help: "括弧の後ろに演算子（'+', '&', '|', '==' など）またはカンマ ',' を記述してください。",
    });
    return;
  }
  // Ternary `?` without matching `:`
  let qCount = 0;
  let cCount = 0;
  let bDepth = 0;
  for (let i = 0; i < normTrim.length; i++) {
    const ch = normTrim[i];
    if (ch === '[') bDepth++;
    else if (ch === ']') bDepth = Math.max(0, bDepth - 1);
    else if (bDepth === 0) {
      if (ch === '?') qCount++;
      else if (ch === ':') cCount++;
    }
  }
  if (qCount > cCount) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: "三項演算子の ':' がありません",
      severity: 'error',
      message: '三項演算子 `? :` の `:` が不足しています',
      help: '条件式 ? 真の値 : 偽の値 の形式で記述してください。',
    });
  }
}

/** Validate a Verilog/SV assignment LHS (lvalue): identifier (+ member/slice chain) or `{ lval, ... }`. */
function validateLvalueSyntax(lhsRaw: string, line: number, diagnostics: HdlDiagnostic[]): boolean {
  const lhs = lhsRaw.trim();
  if (!lhs) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '代入の左辺がありません',
      severity: 'error',
      message: '代入の左辺が空です',
      help: '代入先の信号名を左辺に記述してください。',
    });
    return false;
  }
  if (lhs.startsWith('{') && lhs.endsWith('}')) {
    const inner = lhs.slice(1, -1).trim();
    if (!inner) {
      diagnostics.push({
        line,
        code: 'E0013',
        caretLabel: "空の連結 '{}' へは代入できません",
        severity: 'error',
        message: "代入の左辺 '{}' が空です",
        help: '左辺の連結内に代入先の信号名を記述してください。',
      });
      return false;
    }
    let depth = 0;
    let start = 0;
    const parts: string[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(inner.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(inner.slice(start));
    for (const p of parts) {
      if (!validateLvalueSyntax(p, line, diagnostics)) return false;
    }
    return true;
  }

  // Must start with a non-keyword identifier
  const headM = lhs.match(/^([a-zA-Z_]\w*)/);
  if (!headM || SV_KEYWORDS.has(headM[1])) {
    diagnostics.push({
      line,
      code: 'E0013',
      caretLabel: '不正な代入左辺です',
      severity: 'error',
      message: `代入の左辺として不正な記述です: \`${lhs.slice(0, 32)}\``,
      help: '代入の左辺には宣言済みの信号名（または `{a, b}` のような連結）のみ記述できます。',
    });
    return false;
  }

  // Remaining characters must strictly be `.member` or `[slice]` chains
  let p = headM[0].length;
  while (p < lhs.length) {
    while (p < lhs.length && /\s/.test(lhs[p])) p++;
    if (p >= lhs.length) break;
    if (lhs[p] === '.') {
      p++;
      const memM = lhs.slice(p).match(/^[a-zA-Z_]\w*/);
      if (!memM) {
        diagnostics.push({
          line,
          code: 'E0013',
          caretLabel: 'メンバー名が不正です',
          severity: 'error',
          message: `代入の左辺のメンバー指定が不正です: \`${lhs.slice(0, 32)}\``,
          help: "'.' の後ろには構造体メンバー名を記述してください。",
        });
        return false;
      }
      p += memM[0].length;
    } else if (lhs[p] === '[') {
      const startB = p;
      let d = 0;
      while (p < lhs.length) {
        if (lhs[p] === '[') d++;
        else if (lhs[p] === ']') {
          d--;
          if (d === 0) {
            p++;
            break;
          }
        }
        p++;
      }
      const inside = lhs.slice(startB + 1, p - 1).trim();
      if (!inside || /^:|:$/.test(inside)) {
        diagnostics.push({
          line,
          code: 'E0013',
          caretLabel: 'ビット範囲／添字が不完全です',
          severity: 'error',
          message: `左辺のビット範囲／添字が不完全です: \`${lhs.slice(startB, p)}\``,
          help: '添字または範囲（例: `[7:0]`）を正しく記述してください。',
        });
        return false;
      }
    } else {
      diagnostics.push({
        line,
        code: 'E0013',
        caretLabel: '代入の左辺として不正です',
        severity: 'error',
        message: `代入の左辺に式や不正なトークンが含まれています: \`${lhs.slice(0, 32)}\``,
        help: '左辺には信号名、添字/範囲選択、構造体メンバー、または連結 `{...}` のみ記述できます。',
      });
      return false;
    }
  }
  return true;
}

/** Check statements inside each `module ... endmodule` for missing semicolons, malformed assigns, duplicate decls, input writes, and undeclared signals. */
function checkModuleBodies(
  masked: string,
  lineOfOffset: (off: number) => number,
  colOfOffset: (off: number) => number,
  sourceLines: string[],
  diagnostics: HdlDiagnostic[],
  companionMaskedSources: string[] = [],
): void {
  const modRe =
    /\bmodule\s+(\w+)\s*(?:import\s+[\s\S]*?;\s*)*(?:#\s*\(([\s\S]*?)\)\s*)?(?:\(([\s\S]*?)\)\s*)?;([\s\S]*?)\bendmodule\b/g;
  let m: RegExpExecArray | null;
  const seenModuleNames = new Set<string>();

  // Also detect `module <name> (...)` missing header semicolon before body!
  const badHeaderRe =
    /\bmodule\s+(\w+)\s*(?:import\s+[\s\S]*?;\s*)*(?:#\s*\([\s\S]*?\)\s*)?(?:\([\s\S]*?\)\s*)?(?=[\r\n]+\s*(?:input|output|wire|logic|reg|assign|always|parameter|localparam|endmodule)\b)/g;
  let bh: RegExpExecArray | null;
  while ((bh = badHeaderRe.exec(masked)) !== null) {
    if (!bh[0].includes(';')) {
      diagnostics.push({
        line: lineOfOffset(bh.index + bh[0].length),
        severity: 'error',
        message: `モジュール \`${bh[1]}\` のヘッダ末尾にセミコロン \`;\` がありません`,
      });
    }
  }

  // Helper to collect function names declared via `function [automatic|static] [retType] fnName [(...)] ;`
  const collectFunctionNames = (text: string, target: Set<string>) => {
    const fnRe = /\bfunction\b([^;]+);/g;
    let fm: RegExpExecArray | null;
    while ((fm = fnRe.exec(text)) !== null) {
      const header = fm[1];
      const parenIdx = header.indexOf('(');
      const beforeParen = (parenIdx !== -1 ? header.slice(0, parenIdx) : header).trim();
      const nm = beforeParen.match(/(\w+)\s*$/);
      if (nm && !SV_KEYWORDS.has(nm[1])) target.add(nm[1]);
    }
  };

  // Pre-scan `typedef enum`, `typedef struct`, `interface`, `function`, and top-level `parameter`/`localparam` across this file & companion project files
  const globalTypedefs = new Set<string>();
  const globalEnumMembers = new Set<string>();
  const scanSharedDecls = (text: string) => {
    const tdEnumRe = /\btypedef\s+enum\b[\s\S]*?\{([\s\S]*?)\}\s*(\w+)\s*;/g;
    let tm: RegExpExecArray | null;
    while ((tm = tdEnumRe.exec(text)) !== null) {
      globalTypedefs.add(tm[2]);
      for (const item of tm[1].split(',')) {
        const im = item.trim().match(/^(\w+)/);
        if (im && !SV_KEYWORDS.has(im[1])) globalEnumMembers.add(im[1]);
      }
    }
    const tdStructRe = /\btypedef\s+struct\b[\s\S]*?\{[\s\S]*?\}\s*(\w+)\s*;/g;
    while ((tm = tdStructRe.exec(text)) !== null) {
      globalTypedefs.add(tm[1]);
    }
    const tdSimpleRe = /\btypedef\s+(?!enum\b|struct\b)[^;]*?\b(\w+)\s*;/g;
    while ((tm = tdSimpleRe.exec(text)) !== null) {
      globalTypedefs.add(tm[1]);
    }
    const ifaceRe = /\binterface\s+(\w+)\b/g;
    while ((tm = ifaceRe.exec(text)) !== null) {
      globalTypedefs.add(tm[1]);
    }
    const withoutMods = text.replace(/\bmodule\b[\s\S]*?\bendmodule\b/g, ' ');
    collectFunctionNames(withoutMods, globalEnumMembers);
    const topParamRe =
      /\b(?:parameter|localparam)\s+(?:(?:int|integer|logic|bit|byte|shortint|longint|real|signed|unsigned)\s+)*(?:\[[^\]]+\]\s*)*([^;]+);/g;
    while ((tm = topParamRe.exec(withoutMods)) !== null) {
      let depth = 0;
      let start = 0;
      const body = tm[1];
      const parts: string[] = [];
      for (let k = 0; k < body.length; k++) {
        const ch = body[k];
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === ',' && depth === 0) {
          parts.push(body.slice(start, k));
          start = k + 1;
        }
      }
      parts.push(body.slice(start));
      for (const item of parts) {
        const lhs = item
          .split('=')[0]
          .replace(/\[[^\]]*\]/g, ' ')
          .trim();
        const nm = lhs.match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) globalEnumMembers.add(nm[1]);
      }
    }
  };
  scanSharedDecls(masked);
  for (const comp of companionMaskedSources) {
    scanSharedDecls(comp);
  }

  const splitTopLevelCommas = (
    raw: string,
    baseOffset: number,
  ): Array<{ text: string; offset: number }> => {
    const items: Array<{ text: string; offset: number }> = [];
    let start = 0;
    let depth = 0;
    for (let idx = 0; idx < raw.length; idx++) {
      const ch = raw[idx];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        items.push({ text: raw.slice(start, idx), offset: baseOffset + start });
        start = idx + 1;
      }
    }
    if (start <= raw.length) {
      items.push({ text: raw.slice(start), offset: baseOffset + start });
    }
    return items;
  };

  const findTopLevelEqualsOffsets = (raw: string): number[] => {
    const offs: number[] = [];
    let depth = 0;
    for (let idx = 0; idx < raw.length; idx++) {
      const ch = raw[idx];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (
        depth === 0 &&
        ch === '=' &&
        raw[idx - 1] !== '=' &&
        raw[idx - 1] !== '!' &&
        raw[idx - 1] !== '<' &&
        raw[idx - 1] !== '>' &&
        raw[idx + 1] !== '='
      ) {
        offs.push(idx);
      }
    }
    return offs;
  };

  while ((m = modRe.exec(masked)) !== null) {
    const modName = m[1];
    if (seenModuleNames.has(modName)) {
      diagnostics.push({
        line: lineOfOffset(m.index),
        column: colOfOffset(m.index),
        length: modName.length,
        code: 'E0101',
        caretLabel: 'モジュール名が重複しています',
        severity: 'error',
        message: `モジュール '${modName}' はすでに定義されています`,
        help: '重複したモジュール名を変更するか、不要な定義を削除してください。',
      });
    }
    seenModuleNames.add(modName);

    const paramsRaw = m[2] ?? '';
    const portsRaw = m[3] ?? '';
    const bodyRaw = m[4] ?? '';
    const paramsStartOff = paramsRaw ? m.index + m[0].indexOf(paramsRaw) : m.index;
    const portsStartOff = portsRaw
      ? m.index +
        m[0].indexOf(portsRaw, paramsRaw ? paramsStartOff - m.index + paramsRaw.length : 0)
      : m.index;
    const bodyStartOff = m.index + m[0].indexOf(bodyRaw);

    // Check missing commas & trailing commas in `#(...)` parameter list
    if (paramsRaw) {
      const trimmedParamsEnd = paramsRaw.trimEnd();
      if (trimmedParamsEnd.endsWith(',')) {
        const commaOff = paramsStartOff + trimmedParamsEnd.length - 1;
        diagnostics.push({
          line: lineOfOffset(commaOff),
          column: colOfOffset(commaOff),
          length: 1,
          code: 'E0001',
          caretLabel: "余分な ',' があります",
          severity: 'error',
          message: `モジュール '${modName}' のパラメータリスト末尾に余分なカンマ ',' があります`,
          help: "最後のパラメータ宣言の末尾から ',' を削除してください。",
        });
      }
      for (const item of splitTopLevelCommas(paramsRaw, paramsStartOff)) {
        const eqs = findTopLevelEqualsOffsets(item.text);
        if (eqs.length >= 2) {
          const between = item.text.slice(eqs[0], eqs[1]);
          const nlIdx = between.indexOf('\n');
          const errOff =
            nlIdx !== -1 ? item.offset + eqs[0] + Math.max(0, nlIdx - 1) : item.offset + eqs[0];
          const errLine = lineOfOffset(errOff);
          const errText = sourceLines[errLine - 1] ?? '';
          diagnostics.push({
            line: errLine,
            column: errText.trimEnd().length + 1,
            length: 1,
            code: 'E0001',
            caretLabel: "',' がありません",
            severity: 'error',
            message: `モジュール '${modName}' のパラメータ宣言間にカンマ ',' が不足しています`,
            help: "パラメータ宣言の末尾に ',' を追加してください。",
          });
        } else if (eqs.length === 1) {
          const rhs = item.text.slice(eqs[0] + 1).trim();
          if (!rhs) {
            validateExprSyntax(rhs, lineOfOffset(item.offset + eqs[0]), diagnostics);
          }
        }
      }
    }

    // Check missing commas & trailing commas in `(...)` port list
    if (portsRaw) {
      const trimmedPortsEnd = portsRaw.trimEnd();
      if (trimmedPortsEnd.endsWith(',')) {
        const commaOff = portsStartOff + trimmedPortsEnd.length - 1;
        diagnostics.push({
          line: lineOfOffset(commaOff),
          column: colOfOffset(commaOff),
          length: 1,
          code: 'E0001',
          caretLabel: "余分な ',' があります",
          severity: 'error',
          message: `モジュール '${modName}' のポートリスト末尾に余分なカンマ ',' があります`,
          help: "最後のポート宣言の末尾から ',' を削除してください。",
        });
      }
      for (const item of splitTopLevelCommas(portsRaw, portsStartOff)) {
        const dirMatches = [...item.text.matchAll(/\b(?:input|output|inout)\b/g)];
        if (dirMatches.length >= 2 && dirMatches[1].index !== undefined) {
          const beforeSecond = item.text.slice(0, dirMatches[1].index).trimEnd();
          const errLine = lineOfOffset(item.offset + Math.max(0, beforeSecond.length - 1));
          const errText = sourceLines[errLine - 1] ?? '';
          diagnostics.push({
            line: errLine,
            column: errText.trimEnd().length + 1,
            length: 1,
            code: 'E0001',
            caretLabel: "',' がありません",
            severity: 'error',
            message: `モジュール '${modName}' のポート宣言間にカンマ ',' が不足しています`,
            help: "ポート宣言の末尾に ',' を追加してください。",
          });
        }
      }
    }

    // Collect declared identifiers (ports, params, localparams, wires/logic/reg/int/genvar, typedef vars & enum members)
    const declared = new Set<string>(globalEnumMembers);
    const inputPorts = new Set<string>();
    const constParams = new Set<string>();
    const seenPortNames = new Set<string>();
    for (const pm of paramsRaw.matchAll(/\b(\w+)\s*=/g)) {
      if (!SV_KEYWORDS.has(pm[1])) {
        declared.add(pm[1]);
        constParams.add(pm[1]);
      }
    }
    if (portsRaw) {
      let lastPortDir: 'input' | 'output' | 'inout' | null = null;
      for (const part of portsRaw.split(',')) {
        const dirM = part.match(/\b(input|output|inout)\b/);
        if (dirM) lastPortDir = dirM[1] as 'input' | 'output' | 'inout';
        const cleaned = part
          .replace(/\s*=[\s\S]*$/, '')
          .replace(/(?:\s*\[[^\]]*\])+\s*$/, '')
          .trim();
        const nm = cleaned.match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) {
          if (seenPortNames.has(nm[1])) {
            diagnostics.push({
              line: lineOfOffset(m.index),
              code: 'E0102',
              severity: 'error',
              message: `モジュール '${modName}' でポート '${nm[1]}' が重複宣言されています`,
              help: 'ポート名が一意になるように修正してください。',
            });
          }
          seenPortNames.add(nm[1]);
          declared.add(nm[1]);
          if (lastPortDir === 'input') inputPorts.add(nm[1]);
        }
      }
    }

    // Register module-local function names BEFORE masking `function ... endfunction`
    collectFunctionNames(bodyRaw, declared);

    // Mask non-synthesizable blocks (`initial`, `task`, `function`, `property`, `sequence`, `assert`) preserving newlines
    let scanBody = bodyRaw;
    const maskMatch = (str: string, re: RegExp) =>
      str.replace(re, (seg) => seg.replace(/[^\n]/g, ' '));
    scanBody = maskMatch(
      scanBody,
      /\b(?:task\b[\s\S]*?\bendtask|function\b[\s\S]*?\bendfunction|property\b[\s\S]*?\bendproperty|sequence\b[\s\S]*?\bendsequence|covergroup\b[\s\S]*?\bendgroup|specify\b[\s\S]*?\bendspecify)\b/g,
    );

    // Also collect module-local task names & named block labels (`begin : label`)
    const taskNameRe = /\btask\b(?:\s+(?:automatic|static))?\s+(\w+)/g;
    let tnm: RegExpExecArray | null;
    while ((tnm = taskNameRe.exec(bodyRaw)) !== null) {
      if (!SV_KEYWORDS.has(tnm[1])) declared.add(tnm[1]);
    }
    for (const blkM of bodyRaw.matchAll(/\bbegin\s*:\s*(\w+)/g)) {
      if (!SV_KEYWORDS.has(blkM[1])) declared.add(blkM[1]);
    }

    // Also detect inline `typedef enum { ... }` and anonymous `enum { ... } var;` / `struct { ... } var;` inside module body
    const localEnumRe = /\btypedef\s+enum\b[\s\S]*?\{([\s\S]*?)\}\s*(\w+)\s*;/g;
    let lem: RegExpExecArray | null;
    while ((lem = localEnumRe.exec(scanBody)) !== null) {
      globalTypedefs.add(lem[2]);
      for (const item of lem[1].split(',')) {
        const im = item.trim().match(/^(\w+)/);
        if (im && !SV_KEYWORDS.has(im[1])) declared.add(im[1]);
      }
    }
    const anonEnumRe = /(?<!\btypedef\s)\benum\b[\s\S]*?\{([\s\S]*?)\}\s*([^;]+);/g;
    while ((lem = anonEnumRe.exec(scanBody)) !== null) {
      for (const item of lem[1].split(',')) {
        const im = item.trim().match(/^(\w+)/);
        if (im && !SV_KEYWORDS.has(im[1])) declared.add(im[1]);
      }
      for (const v of splitTopLevelCommas(lem[2], 0)) {
        const nm = v.text
          .split('=')[0]
          .replace(/\[[^\]]*\]/g, ' ')
          .trim()
          .match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) declared.add(nm[1]);
      }
    }
    const anonStructRe = /(?<!\btypedef\s)\bstruct\b[\s\S]*?\{[\s\S]*?\}\s*([^;]+);/g;
    while ((lem = anonStructRe.exec(scanBody)) !== null) {
      for (const v of splitTopLevelCommas(lem[1], 0)) {
        const nm = v.text
          .split('=')[0]
          .replace(/\[[^\]]*\]/g, ' ')
          .trim()
          .match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) declared.add(nm[1]);
      }
    }
    const declRe =
      /\b(input|output|inout|wire|logic|reg|bit|byte|shortint|int|longint|integer|time|real|genvar|parameter|localparam)\b([^;]*);/g;
    let dm: RegExpExecArray | null;
    const seenBodyVarDecls = new Set<string>();
    while ((dm = declRe.exec(scanBody)) !== null) {
      const kw = dm[1];
      const seg = dm[2];
      const declAbsOff = bodyStartOff + dm.index;
      // Skip `for (int i = 0; ...)` loop initializers
      const beforeDecl = scanBody.slice(Math.max(0, dm.index - 12), dm.index);
      const isForInit = /\bfor\s*\(\s*$/.test(beforeDecl);
      for (const itemObj of splitTopLevelCommas(seg, 0)) {
        const item = itemObj.text;
        const lhs = item
          .split('=')[0]
          .replace(/\[[^\]]*\]/g, ' ')
          .trim();
        const nm = lhs.match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) {
          const name = nm[1];
          declared.add(name);
          if (kw === 'input') inputPorts.add(name);
          if (kw === 'parameter' || kw === 'localparam') constParams.add(name);
          if (
            !isForInit &&
            (kw === 'logic' ||
              kw === 'reg' ||
              kw === 'wire' ||
              kw === 'bit' ||
              kw === 'int' ||
              kw === 'integer')
          ) {
            // Check only module-scope declarations (rough depth check: skip local vars inside begin..end)
            const prefixBefore = scanBody.slice(0, dm.index);
            const begins = (prefixBefore.match(/\bbegin\b/g) ?? []).length;
            const ends = (prefixBefore.match(/\bend\b/g) ?? []).length;
            if (begins === ends) {
              if (seenBodyVarDecls.has(name)) {
                const ln = lineOfOffset(declAbsOff);
                diagnostics.push({
                  line: ln,
                  column: colOfOffset(declAbsOff),
                  length: name.length,
                  code: 'E0102',
                  caretLabel: '信号名が重複しています',
                  severity: 'error',
                  message: `モジュール '${modName}' で信号 '${name}' が重複宣言されています`,
                  help: '重複している宣言を削除するか、別名に変更してください。',
                });
              }
              seenBodyVarDecls.add(name);
            }
          }
        }
      }
    }
    for (const tdName of globalTypedefs) {
      const tdVarRe = new RegExp(`\\b${tdName}\\b\\s+([^;]+);`, 'g');
      while ((dm = tdVarRe.exec(scanBody)) !== null) {
        for (const itemObj of splitTopLevelCommas(dm[1], 0)) {
          const lhs = itemObj.text
            .split('=')[0]
            .replace(/\[[^\]]*\]/g, ' ')
            .trim();
          const nm = lhs.match(/(\w+)\s*$/);
          if (nm && !SV_KEYWORDS.has(nm[1])) declared.add(nm[1]);
        }
      }
    }
    // Package-qualified variable declarations (`my_pkg::my_t sig_name;`)
    const pkgVarRe = /\b\w+::\w+\s+([^;]+);/g;
    while ((dm = pkgVarRe.exec(scanBody)) !== null) {
      for (const itemObj of splitTopLevelCommas(dm[1], 0)) {
        const lhs = itemObj.text
          .split('=')[0]
          .replace(/\[[^\]]*\]/g, ' ')
          .trim();
        const nm = lhs.match(/(\w+)\s*$/);
        if (nm && !SV_KEYWORDS.has(nm[1])) declared.add(nm[1]);
      }
    }

    /** Check for undeclared signal / parameter references in any expression (emits blocking E0107 error). */
    const checkUndeclaredInExpr = (
      expr: string,
      baseLine: number,
      extraLocalDecls?: ReadonlySet<string>,
    ) => {
      if (declared.size === 0) return;
      const stripped = expr
        .replace(/\b\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_?]+/g, (s) => ' '.repeat(s.length))
        .replace(/'[01xXzZ]\b/g, (s) => ' '.repeat(s.length))
        .replace(/\$\w+/g, (s) => ' '.repeat(s.length));

      const seen = new Set<string>();
      const lines = stripped.split('\n');
      for (let li = 0; li < lines.length; li++) {
        const lnText = lines[li];
        const targetLine = baseLine + li;
        for (const idM of lnText.matchAll(/\b([a-zA-Z_]\w*)\b/g)) {
          const id = idM[1];
          const idx = idM.index ?? 0;
          if (
            SV_KEYWORDS.has(id) ||
            declared.has(id) ||
            globalTypedefs.has(id) ||
            extraLocalDecls?.has(id) ||
            seen.has(id)
          ) {
            continue;
          }
          // Skip struct member / named port after `.`, macro after `` ` ``
          if (idx > 0 && (lnText[idx - 1] === '.' || lnText[idx - 1] === '`')) continue;
          // Skip package prefix before `::` and member after `::`
          if (lnText.slice(idx + id.length).startsWith('::')) continue;
          if (idx >= 2 && lnText.slice(idx - 2, idx) === '::') continue;
          // Skip type cast / assignment pattern prefix (`my_type'(...)`, `my_type'{...}`)
          if (lnText[idx + id.length] === "'") continue;
          // Skip named field key inside assignment pattern `'{ field: val }`
          const after = lnText.slice(idx + id.length);
          if (/^\s*:(?!:)/.test(after)) {
            const before = lnText.slice(0, idx).trimEnd();
            if (before.endsWith('{') || before.endsWith(',')) continue;
          }
          seen.add(id);
          const sug = findClosestMatch(id, declared);
          const rawLine = sourceLines[targetLine - 1] ?? '';
          const rawIdx = rawLine.search(new RegExp(`\\b${id}\\b`));
          const rawCol = rawIdx !== -1 ? rawIdx + 1 : 1;
          diagnostics.push({
            line: targetLine,
            column: rawCol,
            length: id.length,
            code: 'E0107',
            caretLabel: `未宣言の信号 '${id}'`,
            severity: 'error',
            message: `未宣言の信号 "${id}" が参照されています`,
            help: sug
              ? `もしかして '${sug}' の入力ミスですか？`
              : `モジュール '${modName}' 内で 'logic ${id};' のように宣言してください。`,
          });
        }
      }
    };

    /** Validate `[hi:lo]` / `[idx]` bit-range brackets inside declarations (catches `[7:]`, `[:0]`, `[]`, undeclared widths). */
    const validateDeclBitRanges = (
      declText: string,
      baseOffset: number,
      extraLocalDecls?: ReadonlySet<string>,
    ) => {
      let idx = 0;
      while (idx < declText.length) {
        if (declText[idx] !== '[') {
          idx++;
          continue;
        }
        const start = idx;
        let d = 0;
        while (idx < declText.length) {
          if (declText[idx] === '[') d++;
          else if (declText[idx] === ']') {
            d--;
            if (d === 0) {
              idx++;
              break;
            }
          }
          idx++;
        }
        const inner = declText.slice(start + 1, idx - 1).trim();
        const ln = lineOfOffset(baseOffset + start);
        if (!inner || /^:|:$/.test(inner)) {
          diagnostics.push({
            line: ln,
            column: colOfOffset(baseOffset + start),
            length: Math.max(2, idx - start),
            code: 'E0013',
            caretLabel: 'ビット範囲が不完全です',
            severity: 'error',
            message: `ビット幅／配列範囲の指定が不完全です: \`${declText.slice(start, idx)}\``,
            help: 'ビット範囲は `[7:0]` や `[WIDTH-1:0]` のように上下限を両方記述してください。',
          });
        } else {
          checkUndeclaredInExpr(inner, ln, extraLocalDecls);
        }
      }
    };

    // Validate bit ranges in `#(...)` params and `(...)` ports now that `declared` is populated
    if (paramsRaw) {
      for (const item of splitTopLevelCommas(paramsRaw, paramsStartOff)) {
        const eqs = findTopLevelEqualsOffsets(item.text);
        const beforeEq = eqs.length > 0 ? item.text.slice(0, eqs[0]) : item.text;
        validateDeclBitRanges(beforeEq, item.offset);
      }
    }
    if (portsRaw) {
      for (const item of splitTopLevelCommas(portsRaw, portsStartOff)) {
        const eqs = findTopLevelEqualsOffsets(item.text);
        const beforeEq = eqs.length > 0 ? item.text.slice(0, eqs[0]) : item.text;
        validateDeclBitRanges(beforeEq, item.offset);
      }
    }

    // Remove `always*` / `initial` / `final` blocks before checking top-level module statements,
    // while checking missing semicolons inside simple statements!
    const topLevelChunks: { text: string; offset: number }[] = [];
    let i = 0;
    const blen = scanBody.length;
    let chunkStart = 0;

    const skipOneProceduralStmt = (startIdx: number): number => {
      let p = startIdx;
      while (p < blen && /\s/.test(scanBody[p])) p++;
      if (p >= blen) return blen;
      // Optional `unique` / `priority` qualifier
      const qualM = scanBody.slice(p).match(/^(?:unique|priority)\b\s*/);
      if (qualM) p += qualM[0].length;
      // `begin ... end`
      if (/^begin\b/.test(scanBody.slice(p))) {
        let depth = 0;
        const kwRe = /\b(begin|end)\b/g;
        kwRe.lastIndex = p;
        let km: RegExpExecArray | null;
        while ((km = kwRe.exec(scanBody)) !== null) {
          if (km[1] === 'begin') depth++;
          else {
            depth--;
            if (depth === 0) {
              let endPos = km.index + km[0].length;
              const lblM = scanBody.slice(endPos).match(/^\s*:\s*\w+/);
              if (lblM) endPos += lblM[0].length;
              return endPos;
            }
          }
        }
        return blen;
      }
      // `case` / `casez` / `casex` ... `endcase`
      if (/^(?:case|casez|casex)\b/.test(scanBody.slice(p))) {
        let depth = 0;
        const kwRe = /\b(case|casez|casex|endcase)\b/g;
        kwRe.lastIndex = p;
        let km: RegExpExecArray | null;
        while ((km = kwRe.exec(scanBody)) !== null) {
          if (km[1] === 'endcase') {
            depth--;
            if (depth === 0) return km.index + km[0].length;
          } else {
            depth++;
          }
        }
        return blen;
      }
      // `if (...) stmt [else stmt]`
      const ifM = scanBody.slice(p).match(/^if\b\s*/);
      if (ifM) {
        p += ifM[0].length;
        if (scanBody[p] === '(') {
          let d = 1;
          p++;
          while (p < blen && d > 0) {
            if (scanBody[p] === '(') d++;
            else if (scanBody[p] === ')') d--;
            p++;
          }
        }
        p = skipOneProceduralStmt(p);
        let q = p;
        while (q < blen && /\s/.test(scanBody[q])) q++;
        if (/^else\b/.test(scanBody.slice(q))) {
          p = skipOneProceduralStmt(q + 4);
        }
        return p;
      }
      // `for (...) stmt` / `while (...) stmt`
      const loopM = scanBody.slice(p).match(/^(?:for|while)\b\s*/);
      if (loopM) {
        p += loopM[0].length;
        if (scanBody[p] === '(') {
          let d = 1;
          p++;
          while (p < blen && d > 0) {
            if (scanBody[p] === '(') d++;
            else if (scanBody[p] === ')') d--;
            p++;
          }
        }
        return skipOneProceduralStmt(p);
      }
      // Single simple statement up to `;` at depth 0
      let d = 0;
      while (p < blen) {
        const ch = scanBody[p];
        if (ch === '(' || ch === '[' || ch === '{') d++;
        else if (ch === ')' || ch === ']' || ch === '}') d = Math.max(0, d - 1);
        else if (ch === ';' && d === 0) return p + 1;
        p++;
      }
      return blen;
    };

    const skipBalancedBlock = (startIdx: number): number => {
      let p = startIdx;
      while (p < blen && /\s/.test(scanBody[p])) p++;
      // Optional `@(...)` or `@*`
      if (scanBody[p] === '@') {
        p++;
        while (p < blen && /\s/.test(scanBody[p])) p++;
        if (scanBody[p] === '(') {
          let d = 1;
          p++;
          while (p < blen && d > 0) {
            if (scanBody[p] === '(') d++;
            else if (scanBody[p] === ')') d--;
            p++;
          }
        } else if (scanBody[p] === '*') {
          p++;
        }
      }
      return skipOneProceduralStmt(p);
    };

    const alwaysChunks: { text: string; offset: number }[] = [];
    while (i < blen) {
      const procM = scanBody
        .slice(i)
        .match(/^\b(always_ff|always_comb|always_latch|always|initial|final)\b/);
      if (procM && (i === 0 || !/\w/.test(scanBody[i - 1]))) {
        if (i > chunkStart) {
          topLevelChunks.push({
            text: scanBody.slice(chunkStart, i),
            offset: bodyStartOff + chunkStart,
          });
        }
        const procEnd = skipBalancedBlock(i + procM[0].length);
        if (procM[1].startsWith('always')) {
          alwaysChunks.push({
            text: scanBody.slice(i, procEnd),
            offset: bodyStartOff + i,
          });
        }
        i = procEnd;
        chunkStart = i;
        continue;
      }
      i++;
    }
    if (chunkStart < blen) {
      topLevelChunks.push({ text: scanBody.slice(chunkStart), offset: bodyStartOff + chunkStart });
    }

    // Validate statements inside always* blocks (headers, control conditions, undeclared signals, missing semicolons, malformed statements, input/param writes)
    for (const ac of alwaysChunks) {
      const blankPreservingNewlines = (s: string) => s.replace(/[^\n]/g, ' ');
      const alwaysLocalDecls = new Set<string>();

      // 1. Validate & mask `always*` header + optional `@(...)` / `@*` sensitivity list
      let headerEnd = 0;
      const headKwM = ac.text.match(/^(always(?:_ff|_comb|_latch)?)/);
      const alwaysKw = headKwM ? headKwM[1] : 'always';
      headerEnd = headKwM ? headKwM[0].length : 0;
      while (headerEnd < ac.text.length && /\s/.test(ac.text[headerEnd])) headerEnd++;
      let hasAt = false;
      if (ac.text[headerEnd] === '@') {
        hasAt = true;
        const atOff = headerEnd;
        const atLine = lineOfOffset(ac.offset + atOff);
        headerEnd++;
        while (headerEnd < ac.text.length && /\s/.test(ac.text[headerEnd])) headerEnd++;
        if (ac.text[headerEnd] === '*') {
          headerEnd++;
        } else if (ac.text[headerEnd] === '(') {
          const sensStart = headerEnd + 1;
          let d = 1;
          headerEnd++;
          while (headerEnd < ac.text.length && d > 0) {
            if (ac.text[headerEnd] === '(') d++;
            else if (ac.text[headerEnd] === ')') d--;
            headerEnd++;
          }
          const sensInner = ac.text.slice(sensStart, headerEnd - 1);
          const sensTrim = sensInner.trim();
          if (!sensTrim) {
            diagnostics.push({
              line: atLine,
              column: colOfOffset(ac.offset + atOff),
              length: Math.max(2, headerEnd - atOff),
              code: 'E0014',
              caretLabel: 'センシティビティリストが空です',
              severity: 'error',
              message: `'${alwaysKw}' のセンシティビティリスト '@()' が空です`,
              help: "'@(posedge clk)' または '@(*)' のように感度リストを記述してください。",
            });
          } else if (sensTrim !== '*') {
            const sensItems = sensTrim.split(/\s*(?:,|\bor\b)\s*/);
            for (const rawItem of sensItems) {
              const it = rawItem.trim();
              if (!it) {
                diagnostics.push({
                  line: atLine,
                  code: 'E0014',
                  caretLabel: 'センシティビティリストが不完全です',
                  severity: 'error',
                  message: `センシティビティリストに空の項目があります: '@(${sensTrim.slice(0, 32)})'`,
                  help: "余分な ',' や 'or' を削除してください。",
                });
                continue;
              }
              const edgeM = it.match(/^(?:posedge|negedge|edge)\b\s*([\s\S]*)$/);
              const sigPart = edgeM ? edgeM[1].trim() : it;
              if (!sigPart) {
                diagnostics.push({
                  line: atLine,
                  code: 'E0014',
                  caretLabel: 'エッジ指定の後に信号名がありません',
                  severity: 'error',
                  message: `センシティビティリストの '${it}' の後に信号名がありません`,
                  help: "例: '@(posedge clk or negedge rst_n)'",
                });
                continue;
              }
              const twoWordM = sigPart.match(/^([a-zA-Z_]\w*)\s+([a-zA-Z_]\w*)$/);
              if (twoWordM) {
                const edgeSug = findClosestMatch(twoWordM[1], ['posedge', 'negedge', 'edge']);
                diagnostics.push({
                  line: atLine,
                  code: 'E0014',
                  caretLabel: edgeSug
                    ? `'${edgeSug}' の入力ミスですか？`
                    : 'センシティビティ指定が不正です',
                  severity: 'error',
                  message: `センシティビティリストの記述が不正です: \`${it}\``,
                  help: edgeSug
                    ? `もしかして '${edgeSug} ${twoWordM[2]}' の入力ミスですか？`
                    : "有効なエッジ指定は 'posedge' / 'negedge' / 'edge' です。",
                });
                checkUndeclaredInExpr(twoWordM[2], atLine, alwaysLocalDecls);
                continue;
              }
              validateExprSyntax(sigPart, atLine, diagnostics);
              checkUndeclaredInExpr(sigPart, atLine, alwaysLocalDecls);
            }
          }
        }
      }
      if (alwaysKw === 'always_ff' && !hasAt) {
        diagnostics.push({
          line: lineOfOffset(ac.offset),
          column: colOfOffset(ac.offset),
          length: alwaysKw.length,
          code: 'E0014',
          caretLabel: 'センシティビティリストが必要です',
          severity: 'error',
          message: "'always_ff' には '@(posedge clk)' のようなセンシティビティリストが必要です",
          help: "例: 'always_ff @(posedge clk) begin ... end'",
        });
      }

      let bodyOnly =
        blankPreservingNewlines(ac.text.slice(0, headerEnd)) + ac.text.slice(headerEnd);

      // 2. Validate & mask control headers with balanced parens (`if (...)`, `for (...)`, `while (...)`, `case* (...)`)
      const maskCtrlHeaders = (srcText: string): string => {
        const chars = Array.from(srcText);
        const ctrlRe = /\b(if|for|while|case|casez|casex)\s*\(/g;
        let cm: RegExpExecArray | null;
        while ((cm = ctrlRe.exec(srcText)) !== null) {
          const ctrlKw = cm[1];
          const openIdx = cm.index + cm[0].length - 1;
          let p = openIdx;
          let d = 0;
          while (p < chars.length) {
            if (chars[p] === '(') d++;
            else if (chars[p] === ')') {
              d--;
              if (d === 0) {
                p++;
                break;
              }
            }
            p++;
          }
          const inner = srcText.slice(openIdx + 1, p - 1);
          const ctrlLine = lineOfOffset(ac.offset + cm.index);
          const innerLine = lineOfOffset(ac.offset + openIdx + 1);

          if (ctrlKw === 'for') {
            const forParts: string[] = [];
            let fs = 0;
            let fd = 0;
            for (let k = 0; k < inner.length; k++) {
              const ch = inner[k];
              if (ch === '(' || ch === '[' || ch === '{') fd++;
              else if (ch === ')' || ch === ']' || ch === '}') fd = Math.max(0, fd - 1);
              else if (ch === ';' && fd === 0) {
                forParts.push(inner.slice(fs, k));
                fs = k + 1;
              }
            }
            forParts.push(inner.slice(fs));
            if (forParts.length !== 3) {
              diagnostics.push({
                line: ctrlLine,
                code: 'E0014',
                caretLabel: "for 文には ';' が 2 つ必要です",
                severity: 'error',
                message: `for 文のヘッダが不正です: \`for (${inner.trim().slice(0, 32)})\``,
                help: 'for (int i = 0; i < N; i = i + 1) の形式で記述してください。',
              });
            } else {
              const [initPart, condPart, stepPart] = forParts;
              const initDeclM = initPart
                .trim()
                .match(
                  /^(?:int|integer|genvar|logic|reg|bit)\s+(?:(?:signed|unsigned)\s+)?(?:\[[^\]]*\]\s*)?([a-zA-Z_]\w*)/,
                );
              if (initDeclM && !SV_KEYWORDS.has(initDeclM[1])) {
                alwaysLocalDecls.add(initDeclM[1]);
              }
              if (condPart.trim()) {
                validateExprSyntax(condPart, innerLine, diagnostics);
                checkUndeclaredInExpr(condPart, innerLine, alwaysLocalDecls);
              }
              if (stepPart.trim()) {
                checkUndeclaredInExpr(stepPart, innerLine, alwaysLocalDecls);
              }
            }
          } else {
            const innerTrim = inner.trim();
            if (!innerTrim) {
              diagnostics.push({
                line: ctrlLine,
                column: colOfOffset(ac.offset + cm.index),
                length: Math.max(2, p - cm.index),
                code: 'E0014',
                caretLabel: `'${ctrlKw}' の条件式が空です`,
                severity: 'error',
                message: `'${ctrlKw} ()' の条件式が空です`,
                help: `括弧の中に有効な条件式を記述してください（例: ${ctrlKw} (en)）。`,
              });
            } else {
              if (findTopLevelEqualsOffsets(innerTrim).length > 0) {
                diagnostics.push({
                  line: innerLine,
                  code: 'E0014',
                  caretLabel: "比較には '==' を使用してください",
                  severity: 'error',
                  message: `'${ctrlKw}' の条件式に代入演算子 '=' が含まれています: \`${innerTrim.slice(0, 32)}\``,
                  help: "等値比較を行う場合は '=' ではなく '==' を使用してください。",
                });
              } else {
                validateExprSyntax(innerTrim, innerLine, diagnostics);
              }
              checkUndeclaredInExpr(inner, innerLine, alwaysLocalDecls);
            }
          }

          for (let k = cm.index; k < p; k++) {
            if (chars[k] !== '\n') chars[k] = ' ';
          }
          ctrlRe.lastIndex = p;
        }
        return chars.join('');
      };
      bodyOnly = maskCtrlHeaders(bodyOnly);

      // 3. Detect bare control keywords (`if`, `case`, `for`, `while`) missing `(...)`!
      const bareCtrlRe = /\b(if|for|while|case|casez|casex)\b/g;
      let bcm: RegExpExecArray | null;
      while ((bcm = bareCtrlRe.exec(bodyOnly)) !== null) {
        const kw = bcm[1];
        const ln = lineOfOffset(ac.offset + bcm.index);
        diagnostics.push({
          line: ln,
          column: colOfOffset(ac.offset + bcm.index),
          length: kw.length,
          code: 'E0014',
          caretLabel: `'${kw}' の条件式には '( )' が必要です`,
          severity: 'error',
          message: `'${kw}' の後ろに括弧 '( ... )' で囲まれた条件式がありません`,
          help: `条件式を括弧で囲んでください（例: ${kw} (cond) ...）。`,
        });
      }

      // Mask `begin [: label]`, `end [: label]`, `else`, `endcase`, `unique`, `priority`, `default:`
      bodyOnly = bodyOnly.replace(
        /\b(?:begin|end)\b(?:\s*:\s*\w+)?|\b(?:else|endcase|unique|priority)\b|\bdefault\s*:/g,
        blankPreservingNewlines,
      );

      // Split into semicolon-delimited statements at paren/bracket depth 0
      let sStart = 0;
      let pDepth = 0;
      const checkAlwaysStmt = (rawStmt: string, absOff: number, hasSemi: boolean) => {
        // Strip & validate one or more leading case arm labels like `2'd0:`, `4'b1???:`, or stacked `2'b00: begin end\n 2'b01:`
        let cleaned = rawStmt;
        for (;;) {
          const caseArmM = cleaned.match(/^([\s\S]*?(?<!:):(?!:))([\s\S]*)$/);
          if (!caseArmM) break;
          // Ignore `?` inside casez/casex numeric literals (e.g. `4'b1???:`) when distinguishing ternary `? :`
          const armNoLit = caseArmM[1].replace(/\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ?_]+/g, '');
          if (armNoLit.includes('?') || caseArmM[1].includes('=')) break;
          const armRaw = caseArmM[1].slice(0, -1);
          const armTrim = armRaw.trim();
          const armLead = armRaw.length - armRaw.trimStart().length;
          const armLine = lineOfOffset(absOff + armLead);
          if (armTrim && armTrim !== 'default') {
            for (const armItem of splitTopLevelCommas(armTrim, 0)) {
              const a = armItem.text.trim();
              if (!a) {
                diagnostics.push({
                  line: armLine,
                  code: 'E0013',
                  caretLabel: 'case ラベルが空です',
                  severity: 'error',
                  message: 'case 分岐ラベルが空です',
                  help: "有効な定数・列挙値または 'default' を記述してください。",
                });
              } else {
                validateExprSyntax(a, armLine, diagnostics);
                checkUndeclaredInExpr(a, armLine, alwaysLocalDecls);
              }
            }
          }
          absOff += caseArmM[1].length;
          cleaned = caseArmM[2];
        }
        const trimmed = cleaned.trim();
        if (!trimmed) return;
        const leadWs = cleaned.length - cleaned.trimStart().length;
        const stmtLine = lineOfOffset(absOff + leadWs);

        // Skip system task calls (`$display(...)`) or assertions
        if (/^(?:assert|assume|cover|\$)\b/.test(trimmed)) {
          return;
        }
        // Local variable declarations inside always* blocks: register & validate initializer
        const firstWord = trimmed.match(/^(\w+)/)?.[1] ?? '';
        if (
          /^(?:logic|reg|wire|bit|byte|shortint|int|longint|integer|real|localparam|parameter)\b/.test(
            trimmed,
          ) ||
          globalTypedefs.has(firstWord)
        ) {
          const declBody = trimmed.replace(
            /^(?:(?:logic|reg|wire|bit|byte|shortint|int|longint|integer|real|localparam|parameter|signed|unsigned|automatic|static)\b\s*)+/,
            '',
          );
          for (const itemObj of splitTopLevelCommas(declBody, 0)) {
            const eqs = findTopLevelEqualsOffsets(itemObj.text);
            const lhsPart = (eqs.length > 0 ? itemObj.text.slice(0, eqs[0]) : itemObj.text)
              .replace(/\[[^\]]*\]/g, ' ')
              .trim();
            const nm = lhsPart.match(/(\w+)\s*$/);
            if (nm && !SV_KEYWORDS.has(nm[1])) alwaysLocalDecls.add(nm[1]);
            if (eqs.length === 1) {
              const rhsInit = itemObj.text.slice(eqs[0] + 1).trim();
              validateExprSyntax(rhsInit, stmtLine, diagnostics);
              checkUndeclaredInExpr(rhsInit, stmtLine, alwaysLocalDecls);
            }
          }
          return;
        }

        if (!hasSemi) {
          const endLine = lineOfOffset(absOff + cleaned.trimEnd().length - 1);
          const endText = sourceLines[endLine - 1] ?? '';
          diagnostics.push({
            line: endLine,
            column: endText.trimEnd().length + 1,
            length: 1,
            code: 'E0001',
            caretLabel: "';' がありません",
            severity: 'error',
            message: `always ブロック内の文末に ';' がありません`,
            help: "この行の末尾に ';' を追加してください。",
          });
          return;
        }

        // Check for two assignments accidentally glued across lines due to a missing ';'
        const stmtLines = trimmed.split('\n');
        if (stmtLines.length >= 2) {
          for (let li = 0; li < stmtLines.length - 1; li++) {
            const cur = stmtLines[li].trim();
            const nxt = stmtLines[li + 1].trim();
            const curHasAssign = /(?<![=!<>])(?:<=|=)(?!=)/.test(cur);
            const nxtHasAssign =
              /^(?:\{[^}]+\}|[a-zA-Z_]\w*(?:\s*\[[^\]]+\])?(?:\.\w+)?)\s*(?:<=|=(?!=))/.test(nxt);
            if (
              curHasAssign &&
              nxtHasAssign &&
              !cur.endsWith(',') &&
              !cur.endsWith('?') &&
              !cur.endsWith(':') &&
              !/[+\-*/%&|^~]$/.test(cur)
            ) {
              const targetLine = stmtLine + li;
              const targetText = sourceLines[targetLine - 1] ?? '';
              diagnostics.push({
                line: targetLine,
                column: targetText.trimEnd().length + 1,
                length: 1,
                code: 'E0001',
                caretLabel: "';' がありません",
                severity: 'error',
                message: `文の末尾に ';' が不足しています`,
                help: "この行の末尾に ';' を追加してください。",
              });
              return;
            }
          }
        }

        // Skip duplicate error if a bare `if`/`case`/`for`/`while` was already flagged on this statement
        if (/^(?:if|for|while|case|casez|casex)\b/.test(trimmed)) {
          return;
        }

        // Increment/decrement statement (`i++`, `i--`, `++i`, `--i`)
        const incDecM =
          trimmed.match(/^([a-zA-Z_]\w*(?:\[[^\]]*\])*)\s*(?:\+\+|--)$/) ??
          trimmed.match(/^(?:\+\+|--)\s*([a-zA-Z_]\w*(?:\[[^\]]*\])*)$/);
        if (incDecM) {
          checkUndeclaredInExpr(incDecM[1], stmtLine, alwaysLocalDecls);
          return;
        }

        // Explicit task/function call WITH parentheses (`my_task(...)`) — bare identifiers like `foo;` are REJECTED!
        const callM = trimmed.match(/^([a-zA-Z_]\w*)\s*\(([\s\S]*)\)$/);
        if (callM && (declared.has(callM[1]) || alwaysLocalDecls.has(callM[1]))) {
          if (callM[2].trim()) {
            checkUndeclaredInExpr(callM[2], stmtLine, alwaysLocalDecls);
          }
          return;
        }

        // Must be a valid assignment (`=`, `<=`, `+=`, `-=`)
        let assignOpIdx = -1;
        let assignOpLen = 0;
        {
          let d = 0;
          for (let p = 0; p < trimmed.length; p++) {
            const ch = trimmed[p];
            if (ch === '(' || ch === '[' || ch === '{') d++;
            else if (ch === ')' || ch === ']' || ch === '}') d = Math.max(0, d - 1);
            else if (d === 0) {
              if ((ch === '<' || ch === '+' || ch === '-') && trimmed[p + 1] === '=') {
                assignOpIdx = p;
                assignOpLen = 2;
                break;
              }
              if (
                ch === '=' &&
                trimmed[p - 1] !== '=' &&
                trimmed[p - 1] !== '!' &&
                trimmed[p - 1] !== '<' &&
                trimmed[p - 1] !== '>' &&
                trimmed[p + 1] !== '='
              ) {
                assignOpIdx = p;
                assignOpLen = 1;
                break;
              }
            }
          }
        }
        if (assignOpIdx === -1) {
          diagnostics.push({
            line: stmtLine,
            column: colOfOffset(absOff + leadWs),
            length: Math.min(24, trimmed.split('\n')[0].length),
            code: 'E0012',
            caretLabel: "代入演算子 ('=' / '<=') が必要です",
            severity: 'error',
            message: `always ブロック内で解釈できない文です: \`${trimmed.split('\n')[0].slice(0, 40)}\``,
            help: "信号への代入には '=' (組合せ) または '<=' (順序) を使用してください。",
          });
          return;
        }

        const lhs = trimmed.slice(0, assignOpIdx).trim();
        const rhs = trimmed.slice(assignOpIdx + assignOpLen).trim();
        const lhsValid = validateLvalueSyntax(lhs, stmtLine, diagnostics);
        validateExprSyntax(rhs, stmtLine, diagnostics);

        if (lhsValid) {
          checkUndeclaredInExpr(lhs, stmtLine, alwaysLocalDecls);
        }
        if (rhs) {
          const rhsStartOff = absOff + leadWs + assignOpIdx + assignOpLen;
          const rhsLine = lineOfOffset(rhsStartOff);
          checkUndeclaredInExpr(rhs, rhsLine, alwaysLocalDecls);
        }

        // Check writing to `input` port or `parameter` / `localparam`
        const assignLhsM = lhs.match(/^([a-zA-Z_]\w*)/);
        if (assignLhsM) {
          const targetId = assignLhsM[1];
          if (inputPorts.has(targetId)) {
            diagnostics.push({
              line: stmtLine,
              column: colOfOffset(absOff + leadWs),
              length: targetId.length,
              code: 'E0106',
              caretLabel: `input ポート '${targetId}' への書き込み`,
              severity: 'error',
              message: `input ポート '${targetId}' へは代入できません (${modName})`,
              help: "input ポートは読み取り専用です。出力する場合は 'output' または 'inout' に変更してください。",
            });
          } else if (constParams.has(targetId)) {
            diagnostics.push({
              line: stmtLine,
              column: colOfOffset(absOff + leadWs),
              length: targetId.length,
              code: 'E0106',
              caretLabel: `定数パラメータ '${targetId}' への書き込み`,
              severity: 'error',
              message: `parameter / localparam '${targetId}' へは代入できません (${modName})`,
              help: '値を変更したい場合は parameter ではなく logic / reg 変数として宣言してください。',
            });
          }
        }
      };

      for (let k = 0; k < bodyOnly.length; k++) {
        const ch = bodyOnly[k];
        if (ch === '(' || ch === '[' || ch === '{') pDepth++;
        else if (ch === ')' || ch === ']' || ch === '}') pDepth = Math.max(0, pDepth - 1);
        else if (ch === ';' && pDepth === 0) {
          checkAlwaysStmt(bodyOnly.slice(sStart, k), ac.offset + sStart, true);
          sStart = k + 1;
        }
      }
      if (sStart < bodyOnly.length) {
        checkAlwaysStmt(bodyOnly.slice(sStart), ac.offset + sStart, false);
      }
    }

    // Validate top-level statements separated by `;`
    for (const chunk of topLevelChunks) {
      const raw = chunk.text;
      let stmtStart = 0;
      let depth = 0;

      const processStmt = (stmtText: string, absOffset: number, hasSemicolon: boolean) => {
        let working = stmtText;
        let workOff = absOffset;

        // Unwrap leading `generate` / `endgenerate` / `begin [: lbl]` / `end [: lbl]` / `for (...)` / `if (...)` / `else`
        // so statements inside generate blocks (like `assign gen_inv[gi] = ...;`) are still validated!
        for (;;) {
          const lead = working.length - working.trimStart().length;
          if (lead > 0) {
            working = working.slice(lead);
            workOff += lead;
          }
          if (!working) return;
          const kwM = working.match(
            /^(?:generate|endgenerate|else)\b|^(?:begin|end)\b(?:\s*:\s*\w+)?/,
          );
          if (kwM) {
            working = working.slice(kwM[0].length);
            workOff += kwM[0].length;
            continue;
          }
          const genCtrlM = working.match(/^(for|if)\s*\(/);
          if (genCtrlM) {
            const openIdx = genCtrlM[0].length - 1;
            let p = openIdx;
            let d = 0;
            while (p < working.length) {
              if (working[p] === '(') d++;
              else if (working[p] === ')') {
                d--;
                if (d === 0) {
                  p++;
                  break;
                }
              }
              p++;
            }
            const inner = working.slice(openIdx + 1, p - 1);
            const cLine = lineOfOffset(workOff + openIdx + 1);
            if (genCtrlM[1] === 'if' && inner.trim()) {
              validateExprSyntax(inner, cLine, diagnostics);
              checkUndeclaredInExpr(inner, cLine);
            }
            working = working.slice(p);
            workOff += p;
            continue;
          }
          break;
        }

        const trimmed = working.trim();
        if (!trimmed) return;
        const line = lineOfOffset(workOff);

        // Skip non-synthesizable directives / meta-declarations (`import`, `export`, `typedef`, `timeunit`, `assert`, etc.)
        if (
          /^(?:import|export|typedef|timeunit|timeprecision|assert|assume|cover|restrict|expect)\b/.test(
            trimmed,
          )
        ) {
          return;
        }
        // Skip system task calls like `$display(...)`
        if (/^\$\w+/.test(trimmed)) return;

        if (!hasSemicolon) {
          const trimmedEndLen = working.trimEnd().length;
          const endLine = lineOfOffset(workOff + Math.max(0, trimmedEndLen - 1));
          const endLineText = sourceLines[endLine - 1] ?? '';
          diagnostics.push({
            line: endLine,
            column: endLineText.trimEnd().length + 1,
            length: 1,
            code: 'E0001',
            caretLabel: "';' がありません",
            severity: 'error',
            message: `文の末尾にセミコロン \`;\` が不足しています: \`${trimmed.split('\n')[0].slice(0, 40)}\``,
            help: "この行の末尾に ';' を追加してください。",
          });
          return;
        }

        // Check if a statement accidentally glued two lines together due to a missing semicolon
        // (e.g. `assign y = a & b\n  assign z = c;` or `logic w\n  assign w = a;`)
        if (
          /\n\s*(?:assign|input|output|inout|wire|logic|reg|bit|parameter|localparam)\b/.test(
            trimmed,
          )
        ) {
          // Allow multi-line `input`/`output` inside module body only if separated by comma
          const linesInStmt = trimmed.split('\n');
          for (let li = 0; li < linesInStmt.length - 1; li++) {
            const curLn = linesInStmt[li].trim();
            const nxtLn = linesInStmt[li + 1].trim();
            if (
              curLn &&
              !curLn.endsWith(',') &&
              !curLn.endsWith('(') &&
              /^(?:assign|wire|logic|reg|bit|parameter|localparam)\b/.test(nxtLn)
            ) {
              const targetLn = line + li;
              const targetText = sourceLines[targetLn - 1] ?? '';
              diagnostics.push({
                line: targetLn,
                column: targetText.trimEnd().length + 1,
                length: 1,
                code: 'E0001',
                caretLabel: "';' がありません",
                severity: 'error',
                message: `行末にセミコロン \`;\` が不足している可能性があります: \`${curLn.slice(0, 40)}\``,
                help: "この行の末尾に ';' を追加してください。",
              });
              break;
            }
          }
        }

        // Check `parameter` / `localparam` statements (missing commas, bit-ranges, RHS syntax & undeclared refs)
        if (/^(?:parameter|localparam)\b/.test(trimmed)) {
          for (const item of splitTopLevelCommas(trimmed, workOff)) {
            const eqs = findTopLevelEqualsOffsets(item.text);
            if (eqs.length >= 2) {
              const between = item.text.slice(eqs[0], eqs[1]);
              const nlIdx = between.indexOf('\n');
              const errOff =
                nlIdx !== -1 ? item.offset + eqs[0] + Math.max(0, nlIdx - 1) : item.offset + eqs[0];
              const errLine = lineOfOffset(errOff);
              const errText = sourceLines[errLine - 1] ?? '';
              diagnostics.push({
                line: errLine,
                column: errText.trimEnd().length + 1,
                length: 1,
                code: 'E0001',
                caretLabel: "',' または ';' がありません",
                severity: 'error',
                message: 'パラメータ宣言間にカンマ `,`（または `;`）が不足しています',
                help: "複数パラメータを並べる場合は ',' で区切るか、行末に ';' を追加してください。",
              });
              return;
            }
            const beforeEq = eqs.length > 0 ? item.text.slice(0, eqs[0]) : item.text;
            validateDeclBitRanges(beforeEq, item.offset);
            if (eqs.length === 1) {
              const rhsOff = item.offset + eqs[0] + 1;
              const rhsLine = lineOfOffset(rhsOff);
              const rhs = item.text.slice(eqs[0] + 1).trim();
              validateExprSyntax(rhs, rhsLine, diagnostics);
              if (rhs) checkUndeclaredInExpr(rhs, rhsLine);
            }
          }
          return;
        }

        // Validate `assign` statements specifically
        if (/^assign\b/.test(trimmed)) {
          const rest = trimmed
            .replace(/^assign\s+(?:\([^)]*\)\s*)?(?:#\s*(?:\([^)]*\)|\d+(?:\.\d+)?)\s*)?/, '')
            .trim();
          const eqIdx = rest.search(/(?<![=!<>])=(?!=)/);
          if (eqIdx === -1) {
            diagnostics.push({
              line,
              code: 'E0012',
              caretLabel: "'=' がありません",
              severity: 'error',
              message: '`assign` 文に `=` がありません',
              help: "例: 'assign y = a & b;'",
            });
            return;
          }
          const lhs = rest.slice(0, eqIdx).trim();
          const rhs = rest.slice(eqIdx + 1).trim();
          const lhsValid = validateLvalueSyntax(lhs, line, diagnostics);
          if (lhsValid) {
            checkUndeclaredInExpr(lhs, line);
          }
          // Check writing to input port or parameter/localparam
          const lhsTargetM = lhs.match(/^([a-zA-Z_]\w*)/);
          if (lhsTargetM) {
            const targetId = lhsTargetM[1];
            const lhsCol = (sourceLines[line - 1]?.indexOf(targetId) ?? 0) + 1;
            if (inputPorts.has(targetId)) {
              diagnostics.push({
                line,
                column: lhsCol,
                length: targetId.length,
                code: 'E0106',
                caretLabel: `input ポート '${targetId}' への書き込み`,
                severity: 'error',
                message: `input ポート '${targetId}' へは代入できません (${modName})`,
                help: "input ポートは読み取り専用です。出力する場合は 'output' または 'inout' に変更してください。",
              });
            } else if (constParams.has(targetId)) {
              diagnostics.push({
                line,
                column: lhsCol,
                length: targetId.length,
                code: 'E0106',
                caretLabel: `定数パラメータ '${targetId}' への書き込み`,
                severity: 'error',
                message: `parameter / localparam '${targetId}' へは代入できません (${modName})`,
                help: '値を変更したい場合は parameter ではなく logic / wire 変数として宣言してください。',
              });
            }
          }
          validateExprSyntax(rhs, line, diagnostics);
          if (rhs) {
            const eqOff = trimmed.indexOf('=');
            const rhsLine = eqOff !== -1 ? lineOfOffset(workOff + eqOff + 1) : line;
            checkUndeclaredInExpr(rhs, rhsLine);
          }
          return;
        }

        // Detect bare assignment outside `always` (forgot `assign` keyword!)
        if (/^(?:\{[^}]+\}|[a-zA-Z_]\w*(?:\s*\[[^\]]+\])?)\s*(?:<=|=(?!=))/.test(trimmed)) {
          diagnostics.push({
            line,
            code: 'E0012',
            caretLabel: "'assign' キーワードが必要です",
            severity: 'error',
            message:
              'モジュール直下の代入には `assign` が必要です（順序/組合せブロック内なら `always_comb` / `always_ff` を使用してください）',
            help: "組合せ代入なら先頭に 'assign ' を追加してください。",
          });
          return;
        }

        // Known valid top-level statements: declarations, primitives, module instantiations
        const firstIdent = trimmed.match(/^(\w+)\b/)?.[1] ?? '';
        const isPkgTypedefDecl = /^\w+::\w+\s+/.test(trimmed);
        const isTypedefVarDecl =
          globalTypedefs.has(firstIdent) || isPkgTypedefDecl || /^(?:enum|struct)\b/.test(trimmed);
        const isDecl =
          isTypedefVarDecl ||
          /^(?:input|output|inout|wire|logic|reg|bit|byte|shortint|int|longint|integer|time|real|realtime|string|event|genvar|tri|tri0|tri1|wand|wor|supply0|supply1|uwire)\b/.test(
            trimmed,
          );
        const isPrimitive =
          /^(?:and|or|xor|nand|nor|xnor|not|buf|bufif0|bufif1|notif0|notif1)\b/.test(trimmed);
        const isInst = /^\w+(?:\s*#\s*\([\s\S]*?\)\s*|\s+)\w+\s*\([\s\S]*\)$/.test(trimmed);

        if (isDecl) {
          if (/^(?:enum|struct)\b/.test(trimmed)) {
            return;
          }
          let rest = trimmed;
          let restOff = workOff;
          const stripLead = (re: RegExp) => {
            const mm = rest.match(re);
            if (mm) {
              rest = rest.slice(mm[0].length);
              restOff += mm[0].length;
              return true;
            }
            return false;
          };
          while (
            stripLead(
              /^(?:input|output|inout|wire|logic|reg|bit|byte|shortint|int|longint|integer|time|real|realtime|string|event|genvar|signed|unsigned|const|var|tri|tri0|tri1|wand|wor|supply0|supply1|uwire|automatic|static)\b\s*/,
            )
          ) {
            // strip stacked type/direction qualifiers
          }
          if (isPkgTypedefDecl) {
            stripLead(/^\w+::\w+\s+/);
          } else if (globalTypedefs.has(rest.match(/^(\w+)\b/)?.[1] ?? '')) {
            stripLead(/^\w+\s+/);
          }
          while (rest.startsWith('[')) {
            let p = 0;
            let d = 0;
            while (p < rest.length) {
              if (rest[p] === '[') d++;
              else if (rest[p] === ']') {
                d--;
                if (d === 0) {
                  p++;
                  break;
                }
              }
              p++;
            }
            validateDeclBitRanges(rest.slice(0, p), restOff);
            rest = rest.slice(p);
            restOff += p;
            const ws = rest.length - rest.trimStart().length;
            rest = rest.slice(ws);
            restOff += ws;
          }

          const declItems = splitTopLevelCommas(rest, restOff);
          for (const item of declItems) {
            const itemLead = item.text.length - item.text.trimStart().length;
            const eqs = findTopLevelEqualsOffsets(item.text);
            const nameAndDims = eqs.length > 0 ? item.text.slice(0, eqs[0]) : item.text;
            validateDeclBitRanges(nameAndDims, item.offset);
            const cleanName = nameAndDims.replace(/\[[^\]]*\]/g, ' ').trim();
            const itemLine = lineOfOffset(item.offset + itemLead);
            if (!cleanName) {
              diagnostics.push({
                line: itemLine,
                code: 'E0012',
                caretLabel: '信号名が記述されていません',
                severity: 'error',
                message: '変数／信号宣言に名前が記述されていません',
                help: "余分な ',' を削除するか、信号名を記述してください。",
              });
            } else if (!/^[a-zA-Z_]\w*$/.test(cleanName)) {
              const parts = cleanName.split(/\s+/);
              diagnostics.push({
                line: itemLine,
                code: 'E0001',
                caretLabel: "',' が不足しています",
                severity: 'error',
                message: `信号宣言の記述が不正です（カンマ ',' 不足の可能性があります）: \`${cleanName}\``,
                help:
                  parts.length >= 2
                    ? `複数宣言する場合は '${parts.join(', ')}' のようにカンマで区切ってください。`
                    : '有効な識別子名を指定してください。',
              });
            }
            if (eqs.length === 1) {
              const initOff = item.offset + eqs[0] + 1;
              const initLine = lineOfOffset(initOff);
              const initRhs = item.text.slice(eqs[0] + 1).trim();
              validateExprSyntax(initRhs, initLine, diagnostics);
              if (initRhs) checkUndeclaredInExpr(initRhs, initLine);
            }
          }
          return;
        }

        if (isPrimitive) {
          const openP = trimmed.indexOf('(');
          const closeP = trimmed.lastIndexOf(')');
          if (openP !== -1 && closeP > openP) {
            const inner = trimmed.slice(openP + 1, closeP);
            for (const item of splitTopLevelCommas(inner, workOff + openP + 1)) {
              const itemLead = item.text.length - item.text.trimStart().length;
              const expr = item.text.trim();
              const itemLine = lineOfOffset(item.offset + itemLead);
              validateExprSyntax(expr, itemLine, diagnostics);
              if (expr) checkUndeclaredInExpr(expr, itemLine);
            }
          }
          return;
        }

        if (isInst) {
          const validateParenConnList = (
            listRaw: string,
            listBaseOff: number,
            isPortList: boolean,
          ) => {
            let d = 0;
            for (let p = 0; p < listRaw.length; p++) {
              const ch = listRaw[p];
              if (ch === '(' || ch === '[' || ch === '{') d++;
              else if (ch === ')' || ch === ']' || ch === '}') {
                d = Math.max(0, d - 1);
                if (d === 0 && ch === ')') {
                  const afterClose = listRaw.slice(p + 1);
                  if (/^\s*\.\w+/.test(afterClose)) {
                    const errLine = lineOfOffset(listBaseOff + p);
                    diagnostics.push({
                      line: errLine,
                      column: colOfOffset(listBaseOff + p) + 1,
                      length: 1,
                      code: 'E0001',
                      caretLabel: "',' がありません",
                      severity: 'error',
                      message: isPortList
                        ? "インスタンスのポート接続間にカンマ ',' が不足しています"
                        : "インスタンスのパラメータ指定間にカンマ ',' が不足しています",
                      help: "各接続 '.port(sig)' の末尾を ',' で区切ってください。",
                    });
                    break;
                  }
                }
              }
            }
            for (const item of splitTopLevelCommas(listRaw, listBaseOff)) {
              const itemLead = item.text.length - item.text.trimStart().length;
              const t = item.text.trim();
              if (!t || t === '.*') continue;
              const itemLine = lineOfOffset(item.offset + itemLead);
              const namedM = t.match(/^\.(\w+)\s*\(([\s\S]*)\)$/);
              if (namedM) {
                const exprRaw = namedM[2];
                const expr = exprRaw.trim();
                if (expr) {
                  const openParenPos = item.text.indexOf('(', itemLead);
                  const exprLead = exprRaw.length - exprRaw.trimStart().length;
                  const exprLine =
                    openParenPos !== -1
                      ? lineOfOffset(item.offset + openParenPos + 1 + exprLead)
                      : itemLine;
                  validateExprSyntax(expr, exprLine, diagnostics);
                  checkUndeclaredInExpr(expr, exprLine);
                }
                continue;
              }
              const implicitM = t.match(/^\.(\w+)$/);
              if (implicitM) {
                checkUndeclaredInExpr(implicitM[1], itemLine);
                continue;
              }
              validateExprSyntax(t, itemLine, diagnostics);
              checkUndeclaredInExpr(t, itemLine);
            }
          };

          const hashIdx = trimmed.indexOf('#');
          let searchStart = 0;
          if (hashIdx !== -1) {
            const pOpen = trimmed.indexOf('(', hashIdx);
            if (pOpen !== -1) {
              let p = pOpen;
              let d = 0;
              while (p < trimmed.length) {
                if (trimmed[p] === '(') d++;
                else if (trimmed[p] === ')') {
                  d--;
                  if (d === 0) break;
                }
                p++;
              }
              if (p < trimmed.length) {
                validateParenConnList(trimmed.slice(pOpen + 1, p), workOff + pOpen + 1, false);
                searchStart = p + 1;
              }
            }
          }
          const portOpen = trimmed.indexOf('(', searchStart);
          const portClose = trimmed.lastIndexOf(')');
          if (portOpen !== -1 && portClose > portOpen) {
            validateParenConnList(
              trimmed.slice(portOpen + 1, portClose),
              workOff + portOpen + 1,
              true,
            );
          }
          return;
        }

        if (!isDecl && !isPrimitive && !isInst) {
          diagnostics.push({
            line,
            code: 'E0012',
            caretLabel: '解釈できない文です',
            severity: 'error',
            message: `構文エラーまたは未認識の文です: \`${trimmed.split('\n')[0].slice(0, 44)}\``,
            help: '正しい Verilog/SystemVerilog の宣言・assign・モジュールインスタンスとして記述してください。',
          });
        }
      };

      for (let k = 0; k < raw.length; k++) {
        const ch = raw[k];
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === ';' && depth === 0) {
          processStmt(raw.slice(stmtStart, k), chunk.offset + stmtStart, true);
          stmtStart = k + 1;
        }
      }
      if (stmtStart < raw.length) {
        processStmt(raw.slice(stmtStart), chunk.offset + stmtStart, false);
      }
    }
  }
}

/**
 * Validate a Verilog / SystemVerilog source string and return line-numbered diagnostics
 * sorted by line number (errors first on the same line).
 */
export function validateHdlSource(
  source: string,
  companionSources: string[] = [],
): HdlDiagnostic[] {
  const diagnostics: HdlDiagnostic[] = [];
  if (!source.trim()) {
    diagnostics.push({
      line: 1,
      severity: 'error',
      message: 'HDL ソースが空です',
    });
    return diagnostics;
  }

  const { masked, lineOfOffset, colOfOffset, sourceLines } = maskNonCodePreservingLines(
    source,
    diagnostics,
  );
  checkSizedNumericLiterals(masked, lineOfOffset, colOfOffset, diagnostics);
  checkBalancedDelimiters(masked, lineOfOffset, diagnostics);
  checkBalancedBlockKeywords(masked, lineOfOffset, diagnostics, source);
  checkTopLevelTokens(masked, lineOfOffset, colOfOffset, diagnostics);

  // Only inspect internal module bodies if overall module/delimiter structure isn't catastrophically unclosed
  const hasStructuralErr = diagnostics.some((d) => d.severity === 'error');
  if (!hasStructuralErr) {
    const companionMasked = companionSources
      .filter((s) => s.trim().length > 0)
      .map((s) => maskNonCodePreservingLines(s, []).masked);
    checkModuleBodies(masked, lineOfOffset, colOfOffset, sourceLines, diagnostics, companionMasked);
  }

  // Deduplicate identical (line, severity, message)
  const seen = new Set<string>();
  const unique = diagnostics.filter((d) => {
    const key = `${d.line}:${d.severity}:${d.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  unique.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return 0;
  });
  return unique;
}

/**
 * Find 1-based source line numbers that logic synthesis ignores (non-synthesizable blocks,
 * simulation directives, assertions, system task calls, etc.) so the HDL editor can keep
 * them verbatim and highlight them instead of deleting them.
 */
export function findSynthesisIgnoredLines(source: string): HdlIgnoredLine[] {
  if (!source) return [];

  const lineStarts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') lineStarts.push(i + 1);
  }
  const lineOfOffset = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const ignoredMap = new Map<number, string>();
  const markRange = (startOff: number, endOff: number, reason: string) => {
    const startLine = lineOfOffset(Math.max(0, startOff));
    const endLine = lineOfOffset(Math.max(startOff, endOff - 1));
    for (let ln = startLine; ln <= endLine; ln++) {
      if (!ignoredMap.has(ln)) {
        ignoredMap.set(ln, reason);
      }
    }
  };

  // Build comment/string-masked version (keeping compiler directives intact for detection, then masking)
  const chars = Array.from(source);
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      while (i < len && source[i] !== '\n') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i + 1 < len) {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (ch === '"') {
      chars[i] = ' ';
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < len) {
          if (source[i] !== '\n') chars[i] = ' ';
          i++;
        }
        if (source[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < len && source[i] === '"') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }
    i++;
  }
  const code = chars.join('');

  // 1. Compiler directives ignored by synthesis
  {
    const dirRe =
      /^[ \t]*(`(?:timescale|default_nettype|celldefine|endcelldefine|resetall|pragma|begin_keywords|end_keywords|unconnected_drive|nounconnected_drive)\b[^\n]*)/gm;
    let m: RegExpExecArray | null;
    while ((m = dirRe.exec(code)) !== null) {
      const directiveName = m[1].trim().split(/\s+/)[0];
      markRange(
        m.index,
        m.index + m[0].length,
        `シミュレーション用ディレクティブ (${directiveName})`,
      );
    }
  }

  // 2. Named end-delimited non-synthesizable blocks
  const pairBlocks: [string, string, string][] = [
    ['task', 'endtask', '非合成ブロック (task)'],
    ['property', 'endproperty', '検証用ブロック (property)'],
    ['sequence', 'endsequence', '検証用ブロック (sequence)'],
    ['covergroup', 'endgroup', '検証用ブロック (covergroup)'],
    ['clocking', 'endclocking', '検証用ブロック (clocking)'],
    ['class', 'endclass', '検証用ブロック (class)'],
    ['specify', 'endspecify', '遅延指定ブロック (specify)'],
  ];
  for (const [kwStart, kwEnd, reason] of pairBlocks) {
    const re = new RegExp(`\\b${kwStart}\\b[\\s\\S]*?\\b${kwEnd}\\b`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      markRange(m.index, m.index + m[0].length, reason);
    }
  }
  // Only mark `function ... endfunction` as ignored when it contains non-synthesizable constructs
  {
    const fnRe = /\bfunction\b([\s\S]*?)\bendfunction\b/g;
    let m: RegExpExecArray | null;
    while ((m = fnRe.exec(code)) !== null) {
      if (!isPureCombinationalFunctionBody(m[1])) {
        markRange(m.index, m.index + m[0].length, '非合成ブロック (function)');
      }
    }
  }

  // Helper to scan a procedural body (`begin ... end` or single statement up to `;`)
  const scanProcEnd = (startPos: number): number => {
    let p = startPos;
    while (p < code.length && /\s/.test(code[p])) p++;
    if (p >= code.length) return p;
    if (code.slice(p).startsWith('begin') && !/\w/.test(code[p + 5] ?? '')) {
      let depth = 0;
      const tokRe = /\b(?:begin|end)\b/g;
      tokRe.lastIndex = p;
      let tm: RegExpExecArray | null;
      while ((tm = tokRe.exec(code)) !== null) {
        if (tm[0] === 'begin') depth++;
        else {
          depth--;
          if (depth === 0) return tm.index + tm[0].length;
        }
      }
      return code.length;
    }
    let pDepth = 0;
    while (p < code.length) {
      const ch = code[p];
      if (ch === '(') pDepth++;
      else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
      else if (ch === ';' && pDepth === 0) return p + 1;
      p++;
    }
    return code.length;
  };

  // 3. `final` blocks (always ignored) and `initial` blocks (ignored unless pure memory array initialization)
  {
    const finalRe = /\bfinal\b/g;
    let m: RegExpExecArray | null;
    while ((m = finalRe.exec(code)) !== null) {
      const end = scanProcEnd(m.index + m[0].length);
      markRange(m.index, end, '非合成ブロック (final)');
      finalRe.lastIndex = Math.max(finalRe.lastIndex, end);
    }
  }
  {
    const initRe = /\binitial\b/g;
    let m: RegExpExecArray | null;
    while ((m = initRe.exec(code)) !== null) {
      const end = scanProcEnd(m.index + m[0].length);
      const body = code.slice(m.index + m[0].length, end);
      const hasMemInitAssign =
        /\b[a-zA-Z_]\w*\s*\[[^\]]+\]\s*<?=?\s*/.test(body) ||
        /\$(?:readmemh|readmemb)\b/.test(body);
      const hasSimConstruct =
        /\$(?!clog2\b|bits\b|signed\b|unsigned\b|size\b|left\b|right\b|high\b|low\b|readmemh\b|readmemb\b)\w+/.test(
          body,
        ) || /#\s*\d/.test(body);
      if (!hasMemInitAssign || hasSimConstruct) {
        markRange(m.index, end, '非合成ブロック (initial)');
      }
      initRe.lastIndex = Math.max(initRe.lastIndex, end);
    }
  }

  // 4. Assertions / assumptions / covers
  {
    const assertRe = /(?:\b\w+\s*:\s*)?\b(assert|assume|cover|restrict|expect)\b/g;
    let m: RegExpExecArray | null;
    while ((m = assertRe.exec(code)) !== null) {
      let k = m.index + m[0].length;
      let pDepth = 0;
      while (k < code.length) {
        const ch = code[k];
        if (ch === '(') pDepth++;
        else if (ch === ')') pDepth = Math.max(0, pDepth - 1);
        else if (ch === ';' && pDepth === 0) {
          k++;
          break;
        }
        k++;
      }
      markRange(m.index, k, `検証アサーション (${m[1]})`);
      assertRe.lastIndex = Math.max(assertRe.lastIndex, k);
    }
  }

  // 5. Standalone system task calls ($display, $finish, $monitor, etc.)
  {
    const sysRe =
      /(?:^|[;\n])[ \t]*(?:#\s*(?:\([^)]*\)|\d+)\s*)?(\$(?!clog2\b|bits\b|signed\b|unsigned\b|size\b|left\b|right\b|high\b|low\b)\w+)\s*(?:\([\s\S]*?\))?\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = sysRe.exec(code)) !== null) {
      const taskStart = m.index + m[0].indexOf('$');
      markRange(taskStart, m.index + m[0].length, `システムタスク (${m[1]})`);
    }
  }

  // 6. Non-structural declarations (timeunit, timeprecision, real, string, event, export, DPI import)
  // Note: SystemVerilog package `import pkg::*;` IS resolved by synthesis, so only non-package `import` (e.g. DPI-C) is flagged!
  {
    const declRe =
      /^[ \t]*(import|export|timeunit|timeprecision|real|realtime|string|event)\b[^;]*;/gm;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(code)) !== null) {
      if (m[1] === 'import' && /^[ \t]*import\s+[a-zA-Z_]\w*\s*::/.test(m[0])) {
        continue;
      }
      markRange(m.index, m.index + m[0].length, `非合成宣言 (${m[1]})`);
    }
  }

  return Array.from(ignoredMap.entries())
    .map(([line, reason]) => ({ line, reason }))
    .sort((a, b) => a.line - b.line);
}
