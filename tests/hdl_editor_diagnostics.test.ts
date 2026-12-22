import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { importVerilogToCircuits, resynthesizeCircuitFromHdl } from '../src/core/hdl';
import { findSynthesisIgnoredLines, validateHdlSource } from '../src/core/hdlDiagnostics';
import type { ProjectDocument } from '../src/core/types';
import {
  copyCurrentLine,
  cutCurrentLine,
  deleteSelectedLines,
  duplicateSelectedLines,
  indentSelection,
  insertAutoIndentedNewline,
  moveSelectedLines,
  toggleLineComment,
} from '../src/core/hdlEditor';

describe('HDL Editor VS Code Shortcuts', () => {
  it('1. cuts and copies the entire current line when selection is empty (Ctrl+X / Ctrl+C)', () => {
    const src = 'line0\n  assign y = a;\nline2';
    // Cursor inside line 1
    const pos = 'line0\n  ass'.length;
    expect(copyCurrentLine(src, pos, pos)).toBe('  assign y = a;\n');
    expect(copyCurrentLine(src, pos, pos + 3)).toBeNull();

    const cut = cutCurrentLine(src, pos, pos);
    expect(cut).not.toBeNull();
    expect(cut!.value).toBe('line0\nline2');
    expect(cut!.clipboardText).toBe('  assign y = a;\n');
    // When selection is non-empty, cutCurrentLine defers to native cut
    expect(cutCurrentLine(src, pos, pos + 3)).toBeNull();
  });

  it('2. moves single line and multi-line selections up/down (Alt+Up / Alt+Down)', () => {
    const src = 'alpha\nbeta\ngamma\ndelta';
    // Move `beta` down -> `alpha\ngamma\nbeta\ndelta`
    const bStart = 'alpha\n'.length + 1;
    const movedDown = moveSelectedLines(src, bStart, bStart, 1);
    expect(movedDown.value).toBe('alpha\ngamma\nbeta\ndelta');
    expect(movedDown.value.slice(movedDown.selectionStart, movedDown.selectionStart + 3)).toBe(
      'eta',
    );

    // Move multi-line selection (`beta\ngamma`) up -> `beta\ngamma\nalpha\ndelta`
    const s = 'alpha\n'.length;
    const e = 'alpha\nbeta\ngam'.length;
    const movedUp = moveSelectedLines(src, s, e, -1);
    expect(movedUp.value).toBe('beta\ngamma\nalpha\ndelta');
    expect(movedUp.value.slice(movedUp.selectionStart, movedUp.selectionEnd)).toBe('beta\ngam');

    // Moving line 0 up is a safe no-op
    expect(moveSelectedLines(src, 0, 0, -1).value).toBe(src);
  });

  it('3. duplicates lines, deletes lines, toggles // comments, indents/outdents, and auto-indents', () => {
    const src = 'module m;\n  assign y = a;\nendmodule';
    const pos = 'module m;\n  assign'.length;

    // Duplicate line downward (Shift+Alt+Down)
    const dup = duplicateSelectedLines(src, pos, pos, 1);
    expect(dup.value).toBe('module m;\n  assign y = a;\n  assign y = a;\nendmodule');

    // Delete line (Ctrl+Shift+K)
    const del = deleteSelectedLines(src, pos, pos);
    expect(del.value).toBe('module m;\nendmodule');

    // Toggle line comment on & off (Ctrl+/)
    const cmt = toggleLineComment(src, pos, pos);
    expect(cmt.value).toBe('module m;\n  // assign y = a;\nendmodule');
    const uncmt = toggleLineComment(cmt.value, cmt.selectionStart, cmt.selectionEnd);
    expect(uncmt.value).toBe(src);

    // Multi-line Tab / Shift+Tab
    const ind = indentSelection('a\nb\nc', 0, 3, false);
    expect(ind.value).toBe('  a\n  b\nc');
    const out = indentSelection(ind.value, ind.selectionStart, ind.selectionEnd, true);
    expect(out.value).toBe('a\nb\nc');

    // Smart Enter after `begin` increases indent by 2 spaces
    const blk = '  always_comb begin';
    const ent = insertAutoIndentedNewline(blk, blk.length, blk.length);
    expect(ent.value).toBe('  always_comb begin\n    ');
  });
});

describe('HDL Static Syntax Diagnostics Validator', () => {
  it('4. reports line-numbered syntax errors for broken HDL (missing semicolon, unclosed paren, unclosed begin, malformed assign)', () => {
    const missingSemi = [
      'module m (input logic a, output logic y);',
      '  assign y = a',
      'endmodule',
    ].join('\n');
    const d1 = validateHdlSource(missingSemi);
    expect(d1.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);

    const unclosedParen = [
      'module m (input logic a, input logic b, output logic y);',
      '  assign y = (a & b;',
      'endmodule',
    ].join('\n');
    const d2 = validateHdlSource(unclosedParen);
    expect(d2.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);

    const unclosedBegin = [
      'module m (input logic a, output logic y);',
      '  always_comb begin',
      '    y = a;',
      'endmodule',
    ].join('\n');
    const d3 = validateHdlSource(unclosedBegin);
    expect(d3.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);

    const danglingOp = [
      'module m (input logic a, output logic y);',
      '  assign y = a & ;',
      'endmodule',
    ].join('\n');
    const d4 = validateHdlSource(danglingOp);
    expect(d4.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);

    const forgotAssign = [
      'module m (input logic a, output logic y);',
      '  y = a;',
      'endmodule',
    ].join('\n');
    const d5 = validateHdlSource(forgotAssign);
    expect(d5.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);
  });

  it('5. reports blocking errors for undeclared signal typos on assign RHS', () => {
    const src = [
      'module m (input logic a, input logic b, output logic y);',
      '  assign y = a & b_typo;',
      'endmodule',
    ].join('\n');
    const diags = validateHdlSource(src);
    expect(
      diags.some((d) => d.severity === 'error' && d.line === 2 && d.message.includes('b_typo')),
    ).toBe(true);
  });

  it('6. produces ZERO syntax errors on real-world SystemVerilog fixtures (TD4 CPU & CIC decimator)', () => {
    const td4Dir = path.resolve(process.cwd(), 'docs/test_hdl/td4');
    if (fs.existsSync(td4Dir)) {
      for (const fname of fs.readdirSync(td4Dir).filter((f) => /\.(?:v|sv)$/i.test(f))) {
        const content = fs.readFileSync(path.join(td4Dir, fname), 'utf8');
        const errs = validateHdlSource(content).filter((d) => d.severity === 'error');
        expect(errs, `Unexpected syntax errors in td4/${fname}: ${JSON.stringify(errs)}`).toEqual(
          [],
        );
      }
    }

    const cicPath = path.resolve(process.cwd(), 'docs/test_hdl/fm_hdl/cic_decimator.sv');
    if (fs.existsSync(cicPath)) {
      const content = fs.readFileSync(cicPath, 'utf8');
      const errs = validateHdlSource(content).filter((d) => d.severity === 'error');
      expect(errs, `Unexpected syntax errors in cic_decimator.sv: ${JSON.stringify(errs)}`).toEqual(
        [],
      );
    }
  });

  it('7. warns during synthesis when module instantiation connects undeclared signals or nonexistent ports', () => {
    const src = [
      'module sub_and (input logic a, input logic b, output logic y);',
      '  assign y = a & b;',
      'endmodule',
      '',
      'module top_mod (input logic in_a, output logic out_y);',
      '  sub_and u1 (.a(in_a), .b(missing_sig), .y(out_y), .ghost_port(in_a));',
      'endmodule',
    ].join('\n');

    const res = importVerilogToCircuits(src);
    expect(res.warnings.some((w) => w.includes('missing_sig') && w.includes('.b'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('.ghost_port') && w.includes('u1'))).toBe(true);
  });

  it('8. detects every core syntax error rule (empty source, unclosed comment/string, bracket mismatch, stray end/endcase, bad operators, missing ternary colon, missing header semicolon)', () => {
    // Empty source
    expect(validateHdlSource('   \n  ').some((d) => d.severity === 'error')).toBe(true);

    // No module definition
    expect(validateHdlSource('wire a; assign a = 1;').some((d) => d.severity === 'error')).toBe(
      true,
    );

    // Unclosed block comment
    const unclosedComment = 'module m;\n  /* comment never closes\nendmodule';
    expect(
      validateHdlSource(unclosedComment).some(
        (d) => d.severity === 'error' && d.line === 2 && d.message.includes('/*'),
      ),
    ).toBe(true);

    // Unclosed string literal
    const unclosedString = 'module m;\n  initial $display("unterminated);\nendmodule';
    expect(
      validateHdlSource(unclosedString).some(
        (d) => d.severity === 'error' && d.line === 2 && d.message.includes('"'),
      ),
    ).toBe(true);

    // Bracket mismatch `( ]` and stray `)`
    const mismatchBracket =
      'module m (input logic a, output logic y);\n  assign y = (a];\nendmodule';
    expect(
      validateHdlSource(mismatchBracket).some(
        (d) => d.severity === 'error' && d.line === 2 && d.message.includes('括弧の不一致'),
      ),
    ).toBe(true);

    const strayClose = 'module m (input logic a, output logic y);\n  assign y = a);\nendmodule';
    expect(validateHdlSource(strayClose).some((d) => d.severity === 'error' && d.line === 2)).toBe(
      true,
    );

    // Stray `end` and unclosed `case`
    const strayEnd = 'module m (input logic a, output logic y);\n  assign y = a;\n  end\nendmodule';
    expect(validateHdlSource(strayEnd).some((d) => d.severity === 'error' && d.line === 3)).toBe(
      true,
    );

    const unclosedCase = [
      'module m (input logic [1:0] s, output logic y);',
      '  always_comb begin',
      '    case (s)',
      "      2'd0: y = 1'b0;",
      '  end',
      'endmodule',
    ].join('\n');
    expect(validateHdlSource(unclosedCase).some((d) => d.severity === 'error')).toBe(true);

    // Leading invalid operator, consecutive operators, missing ternary `:`, empty assign LHS/RHS
    const leadOp = 'module m (input logic a, output logic y);\n  assign y = * a;\nendmodule';
    expect(validateHdlSource(leadOp).some((d) => d.severity === 'error' && d.line === 2)).toBe(
      true,
    );

    const dblOp =
      'module m (input logic a, input logic b, output logic y);\n  assign y = a + * b;\nendmodule';
    expect(validateHdlSource(dblOp).some((d) => d.severity === 'error' && d.line === 2)).toBe(true);

    const badTernary =
      'module m (input logic s, input logic a, output logic y);\n  assign y = s ? a;\nendmodule';
    expect(
      validateHdlSource(badTernary).some(
        (d) => d.severity === 'error' && d.line === 2 && d.message.includes('三項演算子'),
      ),
    ).toBe(true);

    const noEqAssign = 'module m (input logic a, output logic y);\n  assign y;\nendmodule';
    expect(validateHdlSource(noEqAssign).some((d) => d.severity === 'error' && d.line === 2)).toBe(
      true,
    );

    const missingHeaderSemi =
      'module m (input logic a, output logic y)\n  assign y = a;\nendmodule';
    expect(
      validateHdlSource(missingHeaderSemi).some((d) => d.severity === 'error' && d.line === 1),
    ).toBe(true);
  });

  it('9. produces ZERO false-positive errors on complex valid SV constructs (multi-line assign, casez, always_latch, generate, parameterized instances, keywords in comments/strings)', () => {
    const complexValidSv = `
      /* module fake_mod ( begin case ( [ { */
      // endmodule end endcase ) ] }
      module leaf_adder #(parameter WIDTH = 8) (
        input  logic signed [WIDTH-1:0] a,
        input  logic signed [WIDTH-1:0] b,
        output logic signed [WIDTH-1:0] s
      );
        assign s = a + b;
      endmodule

      module top_complex #(
        parameter int N = 4,
        localparam int W = 8
      ) (
        input  logic              clk,
        input  logic              rst_n,
        input  logic              en,
        input  logic [3:0]        req,
        input  logic signed [7:0] x,
        input  logic signed [7:0] y,
        output logic signed [7:0] sum_out,
        output logic [1:0]        prio_out,
        output logic [7:0]        latch_q,
        output logic [3:0]        gen_inv
      );
        // Multi-line continuous assignment with nested ternary & replication
        wire [7:0] muxed =
          (req[3]) ? x :
          (req[2]) ? y :
                     {{4{req[0]}}, req};

        // Parameterized instantiation
        leaf_adder #(.WIDTH(W)) u_leaf (
          .a(x),
          .b(y),
          .s(sum_out)
        );

        // casez inside always_comb
        always_comb begin
          casez (req)
            4'b1???: prio_out = 2'd3;
            4'b01??: prio_out = 2'd2;
            4'b001?: prio_out = 2'd1;
            default: prio_out = 2'd0;
          endcase
        end

        // always_latch
        always_latch begin
          if (en) latch_q = muxed;
        end

        // generate for block
        genvar gi;
        generate
          for (gi = 0; gi < N; gi = gi + 1) begin : g_inv
            assign gen_inv[gi] = ~req[gi];
          end
        endgenerate

        // Non-synthesizable display with keywords inside string literal
        initial begin
          $display("module begin ( ) [ endcase");
        end
      endmodule
    `;
    const diags = validateHdlSource(complexValidSv);
    const errs = diags.filter((d) => d.severity === 'error');
    expect(errs, `Unexpected false-positive errors: ${JSON.stringify(errs)}`).toEqual([]);

    // Also verify additional real-world fm_ip & fm_hdl fixtures have zero false-positive errors
    for (const rel of [
      'docs/test_hdl/fm_ip/atan_cordic.v',
      'docs/test_hdl/fm_hdl/tb_cic_decimator.sv',
    ]) {
      const full = path.resolve(process.cwd(), rel);
      if (fs.existsSync(full)) {
        const content = fs.readFileSync(full, 'utf8');
        const fileErrs = validateHdlSource(content).filter((d) => d.severity === 'error');
        expect(fileErrs, `False-positive errors in ${rel}: ${JSON.stringify(fileErrs)}`).toEqual(
          [],
        );
      }
    }
    // adc_test.v has one genuine implicit/undeclared wire (`DAC_cDataAxisTready` at L440) and zero other errors
    const adcPath = path.resolve(process.cwd(), 'docs/test_hdl/fm_ip/adc_test.v');
    if (fs.existsSync(adcPath)) {
      const adcErrs = validateHdlSource(fs.readFileSync(adcPath, 'utf8')).filter(
        (d) => d.severity === 'error',
      );
      expect(adcErrs.filter((d) => d.code !== 'E0107')).toEqual([]);
      expect(
        adcErrs.some(
          (d) => d.code === 'E0107' && d.line === 440 && d.message.includes('DAC_cDataAxisTready'),
        ),
      ).toBe(true);
    }
  });
});

describe('HDL Synthesis Ignored-Line Retention & Highlighting', () => {
  it('detects non-synthesizable lines with 1-based line numbers and reasons without deleting them', () => {
    const src = [
      '`timescale 1ns/1ps', // L1: ignored directive
      'module demo (', // L2
      '  input  logic a,', // L3
      '  output logic y', // L4
      ');', // L5
      '  assign y = a;', // L6: synthesized
      '  initial begin', // L7: ignored block
      '    $display("hello");', // L8: ignored
      '  end', // L9: ignored
      '  assert (y === a);', // L10: ignored assertion
      '  task automatic dbg();', // L11: ignored task
      '    $finish;', // L12: ignored
      '  endtask', // L13: ignored
      'endmodule', // L14
    ].join('\n');

    const ignored = findSynthesisIgnoredLines(src);
    const ignoredLineSet = new Set(ignored.map((x) => x.line));

    expect(ignoredLineSet.has(1)).toBe(true);
    expect(ignoredLineSet.has(7)).toBe(true);
    expect(ignoredLineSet.has(8)).toBe(true);
    expect(ignoredLineSet.has(9)).toBe(true);
    expect(ignoredLineSet.has(10)).toBe(true);
    expect(ignoredLineSet.has(11)).toBe(true);
    expect(ignoredLineSet.has(12)).toBe(true);
    expect(ignoredLineSet.has(13)).toBe(true);

    // Synthesizable lines must NOT be marked ignored
    expect(ignoredLineSet.has(2)).toBe(false);
    expect(ignoredLineSet.has(6)).toBe(false);
    expect(ignoredLineSet.has(14)).toBe(false);
  });

  it('does not flag ROM/RAM memory initialization initial blocks or $clog2 expressions as ignored', () => {
    const src = [
      'module rom_demo (',
      '  input  logic [1:0] addr,',
      '  output logic [3:0] data',
      ');',
      '  localparam W = $clog2(4);',
      '  logic [3:0] mem [0:3];',
      '  initial begin',
      "    mem[0] = 4'hA;",
      "    mem[1] = 4'h5;",
      '  end',
      '  assign data = mem[addr];',
      'endmodule',
    ].join('\n');

    const ignored = findSynthesisIgnoredLines(src);
    const ignoredLineSet = new Set(ignored.map((x) => x.line));
    expect(ignoredLineSet.has(5)).toBe(false);
    expect(ignoredLineSet.has(7)).toBe(false);
    expect(ignoredLineSet.has(8)).toBe(false);
  });

  it('preserves full source including lines outside module..endmodule during import and in-place re-synthesis', () => {
    const src = [
      '`timescale 1ns/1ps',
      '// Top header comment that must stay',
      'module keep_all (',
      '  input  logic a,',
      '  output logic y',
      ');',
      '  assign y = ~a;',
      '  initial $display("keep me");',
      'endmodule',
      '// Trailing note',
    ].join('\n');

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const c = imported.circuits[0];
    expect(c.hdlSource).toBe(src);

    const proj: ProjectDocument = {
      version: 1,
      name: 'Test',
      activeCircuitId: c.id,
      openTabIds: [c.id],
      circuits: { [c.id]: c },
      settings: {
        gridSize: 20,
        routeMode: 'grid',
        simMode: 'realtime',
        clockHz: 1,
        clockRunning: false,
        globalSubcircuitDisplay: 'instance',
      },
    };
    const edited = `${src}\n// Extra footer`;
    const resynth = resynthesizeCircuitFromHdl(c.id, edited, proj);
    const updated = resynth.circuits.find((x) => x.id === c.id)!;
    expect(updated.hdlSource).toBe(edited);
  });
});
