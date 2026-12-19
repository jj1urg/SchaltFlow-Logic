import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getGateBounds, getGatePins } from '../src/core/catalog';
import {
  buildHdlModuleTree,
  exportVerilog,
  importVerilogFilesToCircuits,
  importVerilogToCircuits,
  inferTopModuleName,
  inspectHdlSourceFile,
  listModuleNamesInFiles,
  resynthesizeCircuitFromHdl,
  resynthesizeHdlProject,
} from '../src/core/hdl';
import { BIT_0, BIT_1, BIT_X, BIT_Z, fromInt, LogicValue, toUnsignedInt } from '../src/core/logic4';
import {
  findOrthogonalCrossings,
  findWireJunctions,
  rerouteWiresForGates,
} from '../src/core/routing';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProj(circuits: CircuitDocument[], topId: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  return {
    version: 1,
    name: 'HdlAdvancedTest',
    activeCircuitId: topId,
    openTabIds: [topId],
    circuits: map,
    settings: {
      gridSize: 20,
      routeMode: 'grid',
      simMode: 'realtime',
      clockHz: 2,
      clockRunning: false,
      globalSubcircuitDisplay: 'instance',
      showNetLabels: true,
      showPinNames: true,
    },
  };
}

function evalSeq(
  proj: ProjectDocument,
  cid: string,
  seq: ReturnType<typeof createEmptySequentialState>,
  inputs: Record<string, LogicValue>,
) {
  const circ = proj.circuits[cid];
  const ext: Record<string, LogicValue> = {};
  for (const g of circ.gates) {
    if (g.type === 'MODULE_IN' && g.label in inputs) ext[g.id] = inputs[g.label];
  }
  const snap = simulateCircuit(circ, proj, seq, { externalInputs: ext });
  const out: Record<string, LogicValue> = {};
  for (const g of circ.gates) {
    if (g.type === 'MODULE_OUT') out[g.label] = snap.pinValues[`${g.id}:in`];
  }
  return out;
}

describe('HDL Advanced Fixes (Portless TB, Non-Synthesizable Strip, always/always_ff, Auto-Layout)', () => {
  it('1. parses portless testbench modules (module tb; ... endmodule) cleanly', () => {
    const src = `
      \`timescale 1ns/1ps
      module dut (
        input  logic a,
        input  logic b,
        output logic y
      );
        assign y = a ^ b;
      endmodule

      module tb;
        logic a, b, y;
        dut u_dut (.a(a), .b(b), .y(y));
        initial begin
          a = 0; b = 1;
          #10;
          $display("y=%b", y);
          $finish;
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBe(2);
    const tb = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(tb.name).toBe('tb');
    // tb instantiates dut (1 SUBCIRCUIT), and initial/$display/$finish were cleanly ignored!
    const subs = tb.gates.filter((g) => g.type === 'SUBCIRCUIT');
    expect(subs.length).toBe(1);
    expect(res.circuits.some((c) => c.isStub)).toBe(false);
  });

  it('2. ignores assert/assume/cover/initial/task/function/system tasks without creating phantom "asser" stub modules', () => {
    const src = `
      \`timescale 1ns / 1ps
      \`default_nettype none

      module sv_verified (
        input  logic a,
        input  logic b,
        output logic y
      );
        import my_pkg::*;
        typedef logic [3:0] nibble_t;

        function automatic logic helper(input logic x);
          return ~x;
        endfunction

        task log_state();
          $display("state=%b", y);
        endtask

        assign y = a & b;

        // Assertions & verification statements that MUST be ignored (no "asser" module!)
        assert(a == b) else $error("mismatch");
        chk_lbl: assert property (@(posedge a) y == (a & b));
        assume(a || !a);
        cover(y == 1'b1);

        initial begin
          $dumpfile("wave.vcd");
          $dumpvars(0, sv_verified);
          #100 $finish;
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBe(1);
    expect(res.circuits.some((c) => c.isStub)).toBe(false);
    expect(res.warnings).toEqual([]);

    const proj = makeProj(res.circuits, res.topCircuitId);
    for (let m = 0; m < 4; m++) {
      const a = m & 1;
      const b = (m >> 1) & 1;
      const out = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
        a: fromInt(a, 1),
        b: fromInt(b, 1),
      });
      expect(out.y.bits[0]).toBe(a & b);
    }
  });

  it('3a. synthesizes always_ff @(posedge clk or negedge rst_n) with enable into working sequential REGISTER/D_FF', () => {
    const src = `
      module counter_sv (
        input  logic       clk,
        input  logic       rst_n,
        input  logic       en,
        output logic [3:0] count,
        output logic       flag
      );
        always_ff @(posedge clk or negedge rst_n) begin
          if (!rst_n) begin
            count <= 4'd0;
            flag  <= 1'b0;
          end else if (en) begin
            count <= count + 4'd1;
            flag  <= ~flag;
          end
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    expect(res.warnings).toEqual([]);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    // Synthesized a REGISTER for 4-bit count and a D_FF for 1-bit flag!
    expect(top.gates.some((g) => g.type === 'REGISTER' && g.label === 'count')).toBe(true);
    expect(top.gates.some((g) => g.type === 'D_FF' && g.label === 'flag')).toBe(true);

    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // Active-low reset (rst_n = 0) holds count = 0, flag = 0
    let out = evalSeq(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      en: fromInt(1, 1),
    });
    expect(toUnsignedInt(out.count)).toBe(0);
    expect(out.flag.bits[0]).toBe(BIT_0);

    // Release reset (rst_n = 1) and clock 3 times with en = 1
    for (let i = 1; i <= 3; i++) {
      evalSeq(proj, res.topCircuitId, seq, {
        clk: fromInt(0, 1),
        rst_n: fromInt(1, 1),
        en: fromInt(1, 1),
      });
      out = evalSeq(proj, res.topCircuitId, seq, {
        clk: fromInt(1, 1),
        rst_n: fromInt(1, 1),
        en: fromInt(1, 1),
      });
      expect(toUnsignedInt(out.count)).toBe(i);
      expect(out.flag.bits[0]).toBe(i & 1);
    }

    // With en = 0, rising clock edge holds count = 3!
    evalSeq(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(1, 1),
      en: fromInt(0, 1),
    });
    out = evalSeq(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      en: fromInt(0, 1),
    });
    expect(toUnsignedInt(out.count)).toBe(3);

    // Assert rst_n = 0 -> asynchronously clears back to 0!
    out = evalSeq(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      en: fromInt(1, 1),
    });
    expect(toUnsignedInt(out.count)).toBe(0);
    expect(out.flag.bits[0]).toBe(BIT_0);
  });

  it('3b. synthesizes always @(*) and always_comb with if/else and case statements accurately', () => {
    const src = `
      module comb_proc (
        input  logic [1:0] op,
        input  logic [3:0] a,
        input  logic [3:0] b,
        input  logic       inv,
        output logic [3:0] y
      );
        logic [3:0] alu_raw;
        always_comb begin
          case (op)
            2'd0: alu_raw = a & b;
            2'd1: alu_raw = a | b;
            2'd2: alu_raw = a ^ b;
            default: alu_raw = a + b;
          endcase
        end

        always @(*) begin
          if (inv)
            y = ~alu_raw;
          else
            y = alu_raw;
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    expect(res.warnings).toEqual([]);
    const proj = makeProj(res.circuits, res.topCircuitId);

    const a = 0b1100;
    const b = 0b1010;
    const expectedRaw = [a & b, a | b, a ^ b, (a + b) & 0xf];
    for (let op = 0; op < 4; op++) {
      for (const inv of [0, 1]) {
        const out = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
          op: fromInt(op, 2),
          a: fromInt(a, 4),
          b: fromInt(b, 4),
          inv: fromInt(inv, 1),
        });
        const exp = inv ? ~expectedRaw[op] & 0xf : expectedRaw[op];
        expect(toUnsignedInt(out.y)).toBe(exp);
      }
    }
  });

  it('6. auto-layouts imported gates and submodules with ZERO bounding-box overlaps', () => {
    const src = `
      module sub_a (input logic x, input logic y, output logic z);
        assign z = x ^ y;
      endmodule

      module complex_layout (
        input  logic a,
        input  logic b,
        input  logic c,
        input  logic clk,
        input  logic rst,
        output logic y0,
        output logic y1,
        output logic y2
      );
        logic w1, w2, w3;
        assign w1 = (a & b) | (~c);
        sub_a u1 (.x(a), .y(b), .z(w2));
        sub_a u2 (.x(w2), .y(c), .z(w3));
        ext_ip u_ext (.in0(w1), .in1(w3), .out0(y2));

        always_ff @(posedge clk or posedge rst) begin
          if (rst) y0 <= 1'b0;
          else y0 <= w1 ^ w3;
        end
        assign y1 = w2 & w3;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const top = proj.circuits[res.topCircuitId];

    // Check pairwise bounding boxes of EVERY gate in the imported top circuit -> ZERO overlaps!
    const boxes = top.gates.map((g) => ({ id: g.id, type: g.type, ...getGateBounds(g, proj) }));
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const A = boxes[i];
        const B = boxes[j];
        const overlapX = A.x < B.x + B.width && A.x + A.width > B.x;
        const overlapY = A.y < B.y + B.height && A.y + A.height > B.y;
        expect(
          overlapX && overlapY,
          `Overlap between ${A.id}(${A.type}) and ${B.id}(${B.type})`,
        ).toBe(false);
      }
    }
  });

  it('7. keeps continuous assign connections intact for bit-selects, slices, concats, multi-assign, and multi-driver tri-state buses', () => {
    const src = `
      module assign_torture (
        input  logic [3:0] a,
        input  logic [3:0] b,
        input  logic       en1,
        input  logic       en2,
        output logic [3:0] rev,
        output logic [3:0] concat_out,
        output logic [1:0] hi_out,
        output logic       par_out,
        output logic [3:0] diff_out,
        output logic [3:0] bus_out
      );
        // Out-of-order alias + comma-separated assigns + delay
        logic [1:0] hi_mid;
        assign hi_out = hi_mid;
        assign #5 hi_mid = a[3:2], par_out = ^a;

        // Per-bit LHS assigns using RHS bit-selects (bit reversal)
        assign rev[0] = a[3];
        assign rev[1] = a[2];
        assign rev[2] = a[1];
        assign rev[3] = a[0];

        // RHS concatenation & subtraction
        assign concat_out = {a[1:0], b[3:2]};
        assign diff_out = a - b;

        // Multi-driver tri-state bus (must preserve BOTH drivers!)
        assign bus_out = en1 ? a : 4'bzzzz;
        assign bus_out = en2 ? b : 4'bzzzz;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    expect(res.warnings).toEqual([]);
    const proj = makeProj(res.circuits, res.topCircuitId);

    // Case 1: en1=1, en2=0 -> bus_out = a
    const out1 = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1101, 4),
      b: fromInt(0b0110, 4),
      en1: fromInt(1, 1),
      en2: fromInt(0, 1),
    });
    expect(toUnsignedInt(out1.hi_out)).toBe(0b11);
    expect(out1.par_out.bits[0]).toBe(BIT_1); // 1^1^0^1 = 1
    expect(toUnsignedInt(out1.rev)).toBe(0b1011);
    expect(toUnsignedInt(out1.concat_out)).toBe(0b0101); // {a[1:0]=01, b[3:2]=01}
    expect(toUnsignedInt(out1.diff_out)).toBe((0b1101 - 0b0110) & 0xf);
    expect(toUnsignedInt(out1.bus_out)).toBe(0b1101);

    // Case 2: en1=0, en2=1 -> bus_out = b
    const out2 = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1101, 4),
      b: fromInt(0b0110, 4),
      en1: fromInt(0, 1),
      en2: fromInt(1, 1),
    });
    expect(toUnsignedInt(out2.bus_out)).toBe(0b0110);

    // Case 3: en1=0, en2=0 -> bus_out = ZZZZ
    const outZ = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1101, 4),
      b: fromInt(0b0110, 4),
      en1: fromInt(0, 1),
      en2: fromInt(0, 1),
    });
    expect(outZ.bus_out.bits).toEqual([BIT_Z, BIT_Z, BIT_Z, BIT_Z]);

    // Case 4: en1=1, en2=1 -> bus contention where bits differ -> X
    const outX = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1101, 4),
      b: fromInt(0b0110, 4),
      en1: fromInt(1, 1),
      en2: fromInt(1, 1),
    });
    // bit0: 1 vs 0 -> X; bit1: 0 vs 1 -> X; bit2: 1 vs 1 -> 1; bit3: 1 vs 0 -> X
    expect(outX.bus_out.bits).toEqual([BIT_X, BIT_X, BIT_1, BIT_X]);
  });

  it('8. synthesizes case / chained select into a SINGLE multi-input MUX and round-trips via Verilog export', () => {
    const src4 = `
      module mux4_case (
        input  logic [1:0] sel,
        input  logic [3:0] d0,
        input  logic [3:0] d1,
        input  logic [3:0] d2,
        input  logic [3:0] d3,
        output logic [3:0] y
      );
        always_comb begin
          case (sel)
            2'd0: y = d0;
            2'd1: y = d1;
            2'd2: y = d2;
            2'd3: y = d3;
          endcase
        end
      endmodule
    `;
    const res4 = importVerilogToCircuits(src4);
    const top4 = res4.circuits.find((c) => c.id === res4.topCircuitId)!;
    const muxes4 = top4.gates.filter((g) => g.type === 'MUX');
    const cmps4 = top4.gates.filter((g) => g.type === 'COMPARATOR');
    // Must synthesize ONE single 4:1 MUX with ZERO comparators!
    expect(muxes4.length).toBe(1);
    expect(cmps4.length).toBe(0);
    expect(muxes4[0].props.inputCount).toBe(4);
    expect(muxes4[0].props.selectBits).toBe(2);

    const proj4 = makeProj(res4.circuits, res4.topCircuitId);
    const vals = [0x2, 0x5, 0xa, 0xf];
    for (let s = 0; s < 4; s++) {
      const out = evalSeq(proj4, res4.topCircuitId, createEmptySequentialState(), {
        sel: fromInt(s, 2),
        d0: fromInt(vals[0], 4),
        d1: fromInt(vals[1], 4),
        d2: fromInt(vals[2], 4),
        d3: fromInt(vals[3], 4),
      });
      expect(toUnsignedInt(out.y)).toBe(vals[s]);
    }

    // Export Verilog & re-import -> still ONE single 4:1 MUX!
    const verilogOut = exportVerilog(proj4, res4.topCircuitId);
    const rt = importVerilogToCircuits(verilogOut);
    const rtTop = rt.circuits.find((c) => c.id === rt.topCircuitId)!;
    expect(rtTop.gates.filter((g) => g.type === 'MUX').length).toBe(1);
    expect(rtTop.gates.filter((g) => g.type === 'MUX')[0].props.inputCount).toBe(4);
    expect(rtTop.gates.filter((g) => g.type === 'COMPARATOR').length).toBe(0);

    // 3-input case (no default) -> ONE single 3:1 MUX (sel=3 -> X)
    const src3 = `
      module mux3_case (
        input  logic [1:0] sel,
        input  logic [3:0] a,
        input  logic [3:0] b,
        input  logic [3:0] c,
        output logic [3:0] y
      );
        always_comb begin
          case (sel)
            2'd0: y = a;
            2'd1: y = b;
            2'd2: y = c;
          endcase
        end
      endmodule
    `;
    const res3 = importVerilogToCircuits(src3);
    const top3 = res3.circuits.find((c) => c.id === res3.topCircuitId)!;
    const muxes3 = top3.gates.filter((g) => g.type === 'MUX');
    expect(muxes3.length).toBe(1);
    expect(muxes3[0].props.inputCount).toBe(3);
    expect(muxes3[0].props.selectBits).toBe(2);

    const proj3 = makeProj(res3.circuits, res3.topCircuitId);
    for (let s = 0; s < 3; s++) {
      const out = evalSeq(proj3, res3.topCircuitId, createEmptySequentialState(), {
        sel: fromInt(s, 2),
        a: fromInt(1, 4),
        b: fromInt(4, 4),
        c: fromInt(9, 4),
      });
      expect(toUnsignedInt(out.y)).toBe([1, 4, 9][s]);
    }
    const outUndef = evalSeq(proj3, res3.topCircuitId, createEmptySequentialState(), {
      sel: fromInt(3, 2),
      a: fromInt(1, 4),
      b: fromInt(4, 4),
      c: fromInt(9, 4),
    });
    expect(outUndef.y.bits.every((b) => b === BIT_X)).toBe(true);
  });

  it('9. preserves original untouched per-module HDL source and full file source (with comments & assertions)', () => {
    const src = `\`timescale 1ns/1ps
// Shared header comment

module leaf_xor (
  input  logic a, // first input
  input  logic b,
  output logic y
);
  // Comment inside module + non-synthesizable assert must stay intact in hdlSource!
  assign y = a ^ b;
  assert (y === (a ^ b));
endmodule

module top_wrapper (
  input  logic x,
  input  logic y,
  output logic z
);
  leaf_xor u0 (.a(x), .b(y), .y(z));
endmodule`;

    const res = importVerilogToCircuits(src);
    const leaf = res.circuits.find((c) => c.name === 'leaf_xor')!;
    const top = res.circuits.find((c) => c.name === 'top_wrapper')!;

    // Per-module hdlSource preserves comments, indentation, and assertions verbatim
    expect(leaf.hdlSource).toBeDefined();
    expect(leaf.hdlSource).toContain('module leaf_xor');
    expect(leaf.hdlSource).toContain('// first input');
    expect(leaf.hdlSource).toContain('assert (y === (a ^ b));');
    expect(leaf.hdlSource).toContain('endmodule');
    expect(leaf.hdlSource).not.toContain('module top_wrapper');

    expect(top.hdlSource).toBeDefined();
    expect(top.hdlSource).toContain('module top_wrapper');
    expect(top.hdlSource).toContain('leaf_xor u0');
    expect(top.hdlSource).not.toContain('module leaf_xor');

    // Full original file source (including `timescale and both modules) is preserved for multi-module files
    expect(leaf.hdlFileSource).toBe(src.trim());
    expect(top.hdlFileSource).toBe(src.trim());

    // Single-module file with no extra text outside module omits redundant hdlFileSource
    const singleSrc = `module solo (input logic a, output logic y);\n  assign y = ~a;\nendmodule`;
    const singleRes = importVerilogToCircuits(singleSrc);
    expect(singleRes.circuits[0].hdlSource).toBe(singleSrc);
    expect(singleRes.circuits[0].hdlFileSource).toBeUndefined();
  });

  it('10. wires stub-to-stub-only nets even when port directions are ambiguous, identical, or multi-driven', () => {
    const src = `
      module stub_chain (
        input  logic       clk,
        input  logic [7:0] ext_in,
        output logic [7:0] ext_out
      );
        logic [7:0] link_ab;
        logic [7:0] shared_bus;
        logic [7:0] dual_out_wire;

        // Stub-to-stub wire with unknown port names (.p_mid / .q_mid)
        ip_stage_a u_a (.clk(clk), .data(ext_in), .p_mid(link_ab), .dout(dual_out_wire));
        ip_stage_b u_b (.clk(clk), .q_mid(link_ab), .final_sig(ext_out), .dout(dual_out_wire));

        // Same external stub instantiated twice sharing a wire on identically named port (.bus)
        ip_peer u_p1 (.bus(shared_bus));
        ip_peer u_p2 (.bus(shared_bus));
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    // 1. Stub-to-stub link_ab MUST have a routed wire connecting u_a and u_b!
    const linkWires = top.wires.filter((w) => w.netLabel === 'link_ab');
    expect(linkWires.length).toBeGreaterThanOrEqual(1);
    expect(linkWires[0].points.length).toBeGreaterThanOrEqual(2);

    // 2. Identical-port stub-to-stub wire shared_bus (both pins on ip_peer.bus) MUST be wired!
    const sharedWires = top.wires.filter((w) => w.netLabel === 'shared_bus');
    expect(sharedWires.length).toBeGreaterThanOrEqual(1);

    // 3. Multi-driver stub-to-stub wire dual_out_wire (both pins named .dout) MUST be wired!
    const dualWires = top.wires.filter((w) => w.netLabel === 'dual_out_wire');
    expect(dualWires.length).toBeGreaterThanOrEqual(1);

    // 4. Stub port driving MODULE_OUT (final_sig -> ext_out) MUST be wired!
    const outWires = top.wires.filter((w) => w.netLabel === 'ext_out');
    expect(outWires.length).toBeGreaterThanOrEqual(1);
  });

  it('11. imports multiple .v/.sv files together with cross-file module resolution and supports in-place HDL resynthesis', () => {
    const fileTop = {
      name: 'top.sv',
      content: `
        module top_sys (
          input  logic [3:0] a,
          input  logic [3:0] b,
          output logic [3:0] y
        );
          logic [3:0] mid;
          sub_xor u_xor (.x(a), .y(b), .z(mid));
          sub_inv u_inv (.d(mid), .q(y));
        endmodule
      `,
    };
    const fileXor = {
      name: 'sub_xor.sv',
      content: `
        module sub_xor (
          input  logic [3:0] x,
          input  logic [3:0] y,
          output logic [3:0] z
        );
          assign z = x ^ y;
        endmodule
      `,
    };
    const fileInv = {
      name: 'sub_inv.v',
      content: `
        module sub_inv (
          input  [3:0] d,
          output [3:0] q
        );
          assign q = ~d;
        endmodule
      `,
    };

    // Order deliberately puts top.sv FIRST before sub_xor.sv & sub_inv.v!
    const res = importVerilogFilesToCircuits([fileTop, fileXor, fileInv]);
    expect(res.warnings).toEqual([]);
    expect(res.circuits.length).toBe(3);
    expect(res.circuits.some((c) => c.isStub)).toBe(false);

    const topDoc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const xorDoc = res.circuits.find((c) => c.name === 'sub_xor')!;
    const invDoc = res.circuits.find((c) => c.name === 'sub_inv')!;
    expect(topDoc.name).toBe('top_sys');
    expect(topDoc.hdlFileName).toBe('top.sv');
    expect(xorDoc.hdlFileName).toBe('sub_xor.sv');
    expect(invDoc.hdlFileName).toBe('sub_inv.v');

    const proj = makeProj(res.circuits, res.topCircuitId);
    const outBefore = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1010, 4),
      b: fromInt(0b0110, 4),
    });
    // ~(1010 ^ 0110) = ~(1100) = 0011
    expect(toUnsignedInt(outBefore.y)).toBe(0b0011);

    // Simulate schematic divergence, then re-synthesize sub_xor in-place to AND instead of XOR!
    proj.circuits[xorDoc.id].hdlDiverged = true;
    const editedXorSrc = `
      module sub_xor (
        input  logic [3:0] x,
        input  logic [3:0] y,
        output logic [3:0] z
      );
        assign z = x & y;
      endmodule
    `;
    const resynth = resynthesizeCircuitFromHdl(xorDoc.id, editedXorSrc, proj);
    expect(resynth.warnings).toEqual([]);
    const updatedXor = resynth.circuits.find((c) => c.id === xorDoc.id)!;
    expect(updatedXor).toBeDefined();
    expect(updatedXor.hdlDiverged).toBe(false);
    expect(updatedXor.hdlFileName).toBe('sub_xor.sv');

    // Apply in-place update into proj — top_sys automatically uses the newly synthesized sub_xor!
    for (const c of resynth.circuits) proj.circuits[c.id] = c;
    const outAfter = evalSeq(proj, res.topCircuitId, createEmptySequentialState(), {
      a: fromInt(0b1010, 4),
      b: fromInt(0b0110, 4),
    });
    // ~(1010 & 0110) = ~(0010) = 1101
    expect(toUnsignedInt(outAfter.y)).toBe(0b1101);
  });

  it('12. bundles multi-file imports into a unified HdlProjectBundle with explicit top-module designation & project-wide resynthesis', () => {
    const f1 = {
      name: 'leaf.sv',
      content: `
        module leaf_and (input logic a, input logic b, output logic y);
          assign y = a & b;
        endmodule
      `,
    };
    const f2 = {
      name: 'mid.sv',
      content: `
        module mid_wrap (input logic a, input logic b, output logic y);
          leaf_and u0 (.a(a), .b(b), .y(y));
        endmodule
      `,
    };
    const f3 = {
      name: 'tb.sv',
      content: `
        module tb_top;
          logic a, b, y;
          mid_wrap u_dut (.a(a), .b(b), .y(y));
          unknown_stim u_st (.out(a));
        endmodule
      `,
    };

    // Detect all module names across files for UI dropdown
    const detected = listModuleNamesInFiles([f1, f2, f3]);
    expect(detected.map((d) => d.name)).toEqual(['leaf_and', 'mid_wrap', 'tb_top']);

    // Explicitly designate `mid_wrap` as top module instead of `tb_top`!
    const res = importVerilogFilesToCircuits([f1, f2, f3], {
      projectName: 'MyCoreIP',
      topModuleName: 'mid_wrap',
    });
    expect(res.hdlProject.name).toBe('MyCoreIP');
    expect(res.hdlProject.topModuleName).toBe('mid_wrap');
    expect(res.hdlProject.files.length).toBe(3);
    expect(res.hdlProject.moduleCircuitIds.length).toBe(3);
    expect(res.hdlProject.stubCircuitIds.length).toBe(1);

    const topCircuit = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(topCircuit.name).toBe('mid_wrap');
    expect(topCircuit.hdlProjectId).toBe(res.hdlProject.id);

    // Every defined module shares the same hdlProjectId, and stub is isolated in stubCircuitIds (isStub=true)
    const stubDoc = res.circuits.find((c) => c.id === res.hdlProject.stubCircuitIds[0])!;
    expect(stubDoc.isStub).toBe(true);
    expect(res.hdlProject.moduleCircuitIds).not.toContain(stubDoc.id);

    // Project-wide resynthesis preserves circuit IDs for existing modules and switches top module cleanly!
    const proj = makeProj(res.circuits, res.topCircuitId);
    proj.hdlProjects = { [res.hdlProject.id]: res.hdlProject };
    const origMidId = topCircuit.id;
    const origLeafId = res.circuits.find((c) => c.name === 'leaf_and')!.id;

    const f1Edited = {
      name: 'leaf.sv',
      content: `
        module leaf_and (input logic a, input logic b, output logic y);
          assign y = a | b;
        endmodule
      `,
    };
    const resynth = resynthesizeHdlProject(res.hdlProject.id, [f1Edited, f2], 'mid_wrap', proj);
    expect(resynth.hdlProject.id).toBe(res.hdlProject.id);
    expect(resynth.hdlProject.moduleCircuitIds).toContain(origMidId);
    expect(resynth.hdlProject.moduleCircuitIds).toContain(origLeafId);
    expect(resynth.hdlProject.stubCircuitIds.length).toBe(0);

    for (const c of resynth.circuits) proj.circuits[c.id] = c;
    const out = evalSeq(proj, origMidId, createEmptySequentialState(), {
      a: fromInt(1, 1),
      b: fromInt(0, 1),
    });
    // Now OR instead of AND: 1 | 0 = 1
    expect(out.y.bits[0]).toBe(BIT_1);
  });

  it('13. builds hierarchical HDL module tree and detours global CLK and right-to-left CPU feedback loops cleanly around modules', () => {
    const cpuFiles = [
      {
        name: 'stages.sv',
        content: `
          module add_unit (input logic [3:0] a, input logic [3:0] b, output logic [3:0] s);
            assign s = a + b;
          endmodule

          module stage_pc (
            input  logic       clk,
            input  logic       rst_n,
            input  logic [3:0] next_pc,
            output logic [3:0] pc
          );
            always_ff @(posedge clk or negedge rst_n) begin
              if (!rst_n) pc <= 4'd0;
              else pc <= next_pc;
            end
          endmodule

          module stage_dec (
            input  logic       clk,
            input  logic [3:0] pc_in,
            output logic [3:0] op_out
          );
            always_ff @(posedge clk) op_out <= pc_in ^ 4'd3;
          endmodule

          module stage_ex (
            input  logic       clk,
            input  logic [3:0] op_in,
            output logic [3:0] ex_out
          );
            logic [3:0] sum_w;
            add_unit u_add (.a(op_in), .b(4'd1), .s(sum_w));
            always_ff @(posedge clk) ex_out <= sum_w;
          endmodule

          module unused_helper (input logic x, output logic y);
            assign y = ~x;
          endmodule
        `,
      },
      {
        name: 'cpu_top.sv',
        content: `
          module cpu_top (
            input  logic       clk,
            input  logic       rst_n,
            output logic [3:0] dbg_out
          );
            logic [3:0] pc_w, dec_w, ex_fb;
            stage_pc  u_pc  (.clk(clk), .rst_n(rst_n), .next_pc(ex_fb), .pc(pc_w));
            stage_dec u_dec (.clk(clk), .pc_in(pc_w), .op_out(dec_w));
            stage_ex  u_ex  (.clk(clk), .op_in(dec_w), .ex_out(ex_fb));
            assign dbg_out = ex_fb;
          endmodule
        `,
      },
    ];

    const res = importVerilogFilesToCircuits(cpuFiles, {
      projectName: 'MiniCPU',
      topModuleName: 'cpu_top',
    });
    const proj = makeProj(res.circuits, res.topCircuitId);
    const top = proj.circuits[res.topCircuitId];

    // 1. Module Hierarchy Tree: cpu_top -> (u_pc, u_dec, u_ex -> u_add), plus orphan unused_helper!
    const tree = buildHdlModuleTree(res.hdlProject, proj.circuits);
    expect(tree.root?.moduleName).toBe('cpu_top');
    expect(tree.root?.children.map((c) => c.moduleName)).toEqual([
      'stage_pc',
      'stage_dec',
      'stage_ex',
    ]);
    const exNode = tree.root!.children.find((c) => c.moduleName === 'stage_ex')!;
    expect(exNode.children.length).toBe(1);
    expect(exNode.children[0].moduleName).toBe('add_unit');
    expect(tree.orphans.map((o) => o.moduleName)).toEqual(['unused_helper']);

    // 2. Layout: ZERO overlapping bounding boxes across all gates/subcircuits!
    const boxes = top.gates.map((g) => ({ id: g.id, type: g.type, ...getGateBounds(g, proj) }));
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const A = boxes[i];
        const B = boxes[j];
        expect(
          A.x < B.x + B.width &&
            A.x + A.width > B.x &&
            A.y < B.y + B.height &&
            A.y + A.height > B.y,
        ).toBe(false);
      }
    }

    const layoutTopY = Math.min(...boxes.map((b) => b.y));
    const layoutBottomY = Math.max(...boxes.map((b) => b.y + b.height));

    // 3. Global CLK wires detour ABOVE module bodies ONLY when intermediate modules block direct routing!
    const uPc = top.gates.find((g) => g.label.startsWith('u_pc'))!;
    const uDec = top.gates.find((g) => g.label.startsWith('u_dec'))!;
    const uEx = top.gates.find((g) => g.label.startsWith('u_ex'))!;
    const clkWires = top.wires.filter((w) => w.netLabel === 'clk');
    expect(clkWires.length).toBe(3);
    const clkToPc = clkWires.find((w) => w.to?.gateId === uPc.id)!;
    const clkToDec = clkWires.find((w) => w.to?.gateId === uDec.id)!;
    const clkToEx = clkWires.find((w) => w.to?.gateId === uEx.id)!;
    const moduleTopY = Math.min(...boxes.filter((b) => b.type === 'SUBCIRCUIT').map((b) => b.y));
    // Direct neighbor u_pc has no intervening module -> routes directly without unnecessary top-rail detour
    expect(Math.min(...clkToPc.points.map((p) => p.y))).toBeGreaterThanOrEqual(layoutTopY);
    // Downstream u_dec & u_ex pass cleanly above all module bodies (either along the top clk rail or via top detour)
    expect(Math.min(...clkToDec.points.map((p) => p.y))).toBeLessThan(moduleTopY);
    expect(Math.min(...clkToEx.points.map((p) => p.y))).toBeLessThan(moduleTopY);

    // 4. Right-to-left feedback wire `ex_fb` (u_ex -> u_pc) detours BELOW all module bodies!
    const fbWire = top.wires.find(
      (w) => w.netLabel === 'ex_fb' && w.from?.gateId === uEx.id && w.to?.gateId === uPc.id,
    );
    expect(fbWire).toBeDefined();
    const maxFbY = Math.max(...fbWire!.points.map((p) => p.y));
    expect(maxFbY).toBeGreaterThan(layoutBottomY);
  });

  it('14. real-world TD4 CPU (docs/test_hdl/td4): infers td4_cpu as top over unused rom_16x8 and routes/simulates fast', () => {
    const hdlDir = join(process.cwd(), 'docs', 'test_hdl', 'td4');
    const fileNames = readdirSync(hdlDir)
      .filter((f) => f.endsWith('.sv') || f.endsWith('.v'))
      .sort(); // alphabetical order puts rom_16x8bit.sv BEFORE td4_cpu.sv!
    const files = fileNames.map((name) => ({
      name,
      content: readFileSync(join(hdlDir, name), 'utf-8'),
    }));

    // Smart top-module inference MUST choose `td4_cpu` (8 instances) over alphabetically earlier files (e.g. alu.sv)
    // AND over an unused alphabetically-first leaf module!
    expect(inferTopModuleName(files)).toBe('td4_cpu');
    expect(
      inferTopModuleName([
        {
          name: 'aaa_unused.sv',
          content: 'module aaa_unused(input logic a, output logic y); assign y = a; endmodule',
        },
        ...files,
      ]),
    ).toBe('td4_cpu');

    const t0 = performance.now();
    const res = importVerilogFilesToCircuits(files);
    const importMs = performance.now() - t0;

    const topDoc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(topDoc.name).toBe('td4_cpu');
    expect(res.hdlProject.topModuleName).toBe('td4_cpu');

    // Module tree shows td4_cpu as root with all its instantiated submodules
    const proj = makeProj(res.circuits, res.topCircuitId);
    const tree = buildHdlModuleTree(res.hdlProject, proj.circuits);
    expect(tree.root?.moduleName).toBe('td4_cpu');
    expect(tree.root?.children.length).toBeGreaterThanOrEqual(7);

    // Performance check: full 7-file import + auto-layout + all 30+ A* routes completes quickly
    expect(importMs).toBeLessThan(1000);

    // Rerouting the heaviest module (decoder_inst with 12 pins) must be snappy (< 80ms)
    const decGate = topDoc.gates.find((g) => g.label.includes('decoder_inst'))!;
    expect(decGate).toBeDefined();
    const tReroute0 = performance.now();
    const rerouted = rerouteWiresForGates(new Set([decGate.id]), topDoc, proj);
    const rerouteMs = performance.now() - tReroute0;
    expect(rerouted.length).toBe(topDoc.wires.length);
    expect(rerouteMs).toBeLessThan(80);
  });

  it('15. classifies X signal causes (conflict, oscillation, stub, unknown) accurately in SimulationSnapshot', () => {
    // 1. Bus contention (0 vs 1 -> 'conflict')
    const conflictRes = importVerilogToCircuits(`
      module m_conflict (input logic a, input logic b, output logic y);
        assign y = 1'b1 ? a : 1'bz;
        assign y = 1'b1 ? b : 1'bz;
      endmodule
    `);
    const pConf = makeProj(conflictRes.circuits, conflictRes.topCircuitId);
    const cConf = pConf.circuits[conflictRes.topCircuitId];
    const inConf: Record<string, LogicValue> = {};
    for (const g of cConf.gates) {
      if (g.type === 'MODULE_IN') inConf[g.id] = fromInt(g.label === 'a' ? 1 : 0, 1);
    }
    const snapConf = simulateCircuit(cConf, pConf, createEmptySequentialState(), {
      externalInputs: inConf,
    });
    const yOutConf = cConf.gates.find((g) => g.type === 'MODULE_OUT')!;
    expect(snapConf.pinXCauses?.[`${yOutConf.id}:in`]).toBe('conflict');

    // 2. Combinational feedback oscillation (transparent D_LATCH with inverted Q feedback -> 'oscillation')
    const oscCirc: CircuitDocument = {
      id: 'c_osc',
      name: 'Osc',
      gates: [
        {
          id: 'c_en',
          type: 'CONST',
          x: 40,
          y: 100,
          rotation: 0,
          label: '1',
          props: { bitWidth: 1, value: '1' },
        },
        {
          id: 'lat',
          type: 'D_LATCH',
          x: 160,
          y: 100,
          rotation: 0,
          label: 'L1',
          props: { bitWidth: 1 },
        },
        {
          id: 'inv',
          type: 'NOT',
          x: 280,
          y: 100,
          rotation: 0,
          label: 'N1',
          props: { bitWidth: 1 },
        },
      ],
      wires: [
        {
          id: 'w_en',
          from: { gateId: 'c_en', pinId: 'out' },
          to: { gateId: 'lat', pinId: 'en' },
          points: [],
          routeMode: 'grid',
        },
        {
          id: 'w_q',
          from: { gateId: 'lat', pinId: 'q' },
          to: { gateId: 'inv', pinId: 'in0' },
          points: [],
          routeMode: 'grid',
        },
        {
          id: 'w_osc',
          from: { gateId: 'inv', pinId: 'out' },
          to: { gateId: 'lat', pinId: 'd' },
          points: [],
          routeMode: 'grid',
        },
      ],
    };
    const pOsc = makeProj([oscCirc], 'c_osc');
    const snapOsc = simulateCircuit(oscCirc, pOsc, createEmptySequentialState());
    expect(snapOsc.oscillating).toBe(true);
    expect(snapOsc.wireXCauses?.['w_osc']).toBe('oscillation');

    // 3. Unimplemented external stub output ('stub') vs downstream propagated X ('unknown')
    const stubRes = importVerilogToCircuits(`
      module m_stub (output logic raw_x, output logic prop_x);
        ext_rom u_rom (.dout(raw_x));
        assign prop_x = ~raw_x;
      endmodule
    `);
    const pStub = makeProj(stubRes.circuits, stubRes.topCircuitId);
    const cStub = pStub.circuits[stubRes.topCircuitId];
    const snapStub = simulateCircuit(cStub, pStub, createEmptySequentialState());
    const rawOut = cStub.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'raw_x')!;
    const propOut = cStub.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'prop_x')!;
    expect(snapStub.pinXCauses?.[`${rawOut.id}:in`]).toBe('stub');
    expect(snapStub.pinXCauses?.[`${propOut.id}:in`]).toBe('unknown');
  });

  it('16. synthesizes carryless HDL adders without floating Z Cin pins (including 5-bit carry-capture alu.sv) and avoids unnecessary CLK/RST detours', () => {
    // 1. Real-world alu.sv: `logic [4:0] sum_temp = mux_out + Im;` (4-bit + 4-bit -> 5-bit with carry)
    const aluSrc = readFileSync(join(process.cwd(), 'docs', 'test_hdl', 'td4', 'alu.sv'), 'utf-8');
    const aluRes = importVerilogToCircuits(aluSrc);
    const aluTop = aluRes.circuits.find((c) => c.id === aluRes.topCircuitId)!;
    const aluAdders = aluTop.gates.filter((g) => g.type === 'ADDER');
    expect(aluAdders.length).toBe(1);
    expect(aluAdders[0].props.bitWidth).toBe(4);
    expect(aluAdders[0].props.hasCarryIn).toBe(false);
    // Carryless ADDER must NOT expose a floating Cin pin!
    expect(getGatePins(aluAdders[0]).some((p) => p.id === 'cin')).toBe(false);

    const aluProj = makeProj(aluRes.circuits, aluRes.topCircuitId);
    const aluSeq = createEmptySequentialState();
    // Release reset (rst_n=1), evaluate 3 + 5 = 8 (no carry)
    evalSeq(aluProj, aluTop.id, aluSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      mux_out: fromInt(3, 4),
      Im: fromInt(5, 4),
    });
    const outNoCarry = evalSeq(aluProj, aluTop.id, aluSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      mux_out: fromInt(3, 4),
      Im: fromInt(5, 4),
    });
    expect(toUnsignedInt(outNoCarry.alu_result)).toBe(8);
    expect(outNoCarry.carry_f.bits[0]).toBe(BIT_0);

    // Evaluate 12 + 7 = 19 -> alu_result = 3, carry_f = 1 after posedge clk
    evalSeq(aluProj, aluTop.id, aluSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(1, 1),
      mux_out: fromInt(12, 4),
      Im: fromInt(7, 4),
    });
    const outCarry = evalSeq(aluProj, aluTop.id, aluSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      mux_out: fromInt(12, 4),
      Im: fromInt(7, 4),
    });
    expect(toUnsignedInt(outCarry.alu_result)).toBe(3);
    expect(outCarry.carry_f.bits[0]).toBe(BIT_1);

    // 2. Width-mismatched addition (`4-bit + 1-bit`) zero-extends cleanly without Z->X propagation
    const mixedAddRes = importVerilogToCircuits(`
      module add_mixed (
        input  logic [3:0] a,
        input  logic       inc,
        output logic [3:0] y
      );
        assign y = a + inc;
      endmodule
    `);
    const mixedTop = mixedAddRes.circuits.find((c) => c.id === mixedAddRes.topCircuitId)!;
    const mixedAdder = mixedTop.gates.find((g) => g.type === 'ADDER')!;
    expect(mixedAdder.props.hasCarryIn).toBe(false);
    expect(getGatePins(mixedAdder).some((p) => p.id === 'cin')).toBe(false);
    const mixedProj = makeProj(mixedAddRes.circuits, mixedTop.id);
    const mixedOut = evalSeq(mixedProj, mixedTop.id, createEmptySequentialState(), {
      a: fromInt(6, 4),
      inc: fromInt(1, 1),
    });
    expect(toUnsignedInt(mixedOut.y)).toBe(7);

    // 3. Explicit 3-term carry-in addition `{cout, s} = a + b + cin` retains Cin pin and computes accurately
    const withCinRes = importVerilogToCircuits(`
      module add_with_cin (
        input  logic [3:0] a,
        input  logic [3:0] b,
        input  logic       cin,
        output logic [3:0] s,
        output logic       cout
      );
        assign {cout, s} = a + b + cin;
      endmodule
    `);
    const cinTop = withCinRes.circuits.find((c) => c.id === withCinRes.topCircuitId)!;
    const cinAdder = cinTop.gates.find((g) => g.type === 'ADDER')!;
    expect(cinAdder.props.hasCarryIn).toBe(true);
    expect(getGatePins(cinAdder).some((p) => p.id === 'cin')).toBe(true);
    const cinProj = makeProj(withCinRes.circuits, cinTop.id);
    const cinOut = evalSeq(cinProj, cinTop.id, createEmptySequentialState(), {
      a: fromInt(15, 4),
      b: fromInt(0, 4),
      cin: fromInt(1, 1),
    });
    expect(toUnsignedInt(cinOut.s)).toBe(0);
    expect(cinOut.cout.bits[0]).toBe(BIT_1);

    // 4. CLK & RST feeding parallel adjacent registers with NO intervening modules must NOT detour above layoutTopY!
    const directClkRes = importVerilogToCircuits(`
      module dual_regs (
        input  logic       clk,
        input  logic       rst_n,
        input  logic [3:0] d0,
        input  logic [3:0] d1,
        output logic [3:0] q0,
        output logic [3:0] q1
      );
        always_ff @(posedge clk or negedge rst_n) begin
          if (!rst_n) q0 <= 4'd0;
          else q0 <= d0;
        end
        always_ff @(posedge clk or negedge rst_n) begin
          if (!rst_n) q1 <= 4'd0;
          else q1 <= d1;
        end
      endmodule
    `);
    const directTop = directClkRes.circuits.find((c) => c.id === directClkRes.topCircuitId)!;
    const directProj = makeProj(directClkRes.circuits, directTop.id);
    const directBoxes = directTop.gates.map((g) => getGateBounds(g, directProj));
    const directTopY = Math.min(...directBoxes.map((b) => b.y));
    const clkDirectWires = directTop.wires.filter((w) => w.netLabel === 'clk');
    expect(clkDirectWires.length).toBe(2);
    for (const cw of clkDirectWires) {
      expect(Math.min(...cw.points.map((p) => p.y))).toBeGreaterThanOrEqual(directTopY);
    }
  });

  it('17. omits floating EN pins on HDL-synthesized D_FF/REGISTER without enable condition and keeps EN when guarded by if(en)', () => {
    // 1. alu.sv: D_FF (`carry_f`) has no enable condition -> hasEnable=false, no `en` pin
    const aluSrc = readFileSync(join(process.cwd(), 'docs', 'test_hdl', 'td4', 'alu.sv'), 'utf-8');
    const aluRes = importVerilogToCircuits(aluSrc);
    const aluTop = aluRes.circuits.find((c) => c.id === aluRes.topCircuitId)!;
    const dff = aluTop.gates.find((g) => g.type === 'D_FF')!;
    expect(dff).toBeDefined();
    expect(dff.props.hasEnable).toBe(false);
    expect(getGatePins(dff).some((p) => p.id === 'en')).toBe(false);

    // 2. pc_4bit.sv: REGISTER (`pc_out`) uses `if (pc_we) ... else ...` (always updates on clk) -> hasEnable=false, no `en` pin
    const pcSrc = readFileSync(
      join(process.cwd(), 'docs', 'test_hdl', 'td4', 'pc_4bit.sv'),
      'utf-8',
    );
    const pcRes = importVerilogToCircuits(pcSrc);
    const pcTop = pcRes.circuits.find((c) => c.id === pcRes.topCircuitId)!;
    const pcReg = pcTop.gates.find((g) => g.type === 'REGISTER')!;
    expect(pcReg).toBeDefined();
    expect(pcReg.props.hasEnable).toBe(false);
    expect(getGatePins(pcReg).some((p) => p.id === 'en')).toBe(false);

    const pcProj = makeProj(pcRes.circuits, pcTop.id);
    const pcSeq = createEmptySequentialState();
    // Reset to 0
    evalSeq(pcProj, pcTop.id, pcSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      pc_we: fromInt(0, 1),
      Im: fromInt(0, 4),
    });
    // Rising clock edge with rst_n=1, pc_we=0 -> increments 0 -> 1
    const pc1 = evalSeq(pcProj, pcTop.id, pcSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      pc_we: fromInt(0, 1),
      Im: fromInt(0, 4),
    });
    expect(toUnsignedInt(pc1.pc_out)).toBe(1);
    // Second rising edge with pc_we=1, Im=9 -> jumps to 9
    evalSeq(pcProj, pcTop.id, pcSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(1, 1),
      pc_we: fromInt(1, 1),
      Im: fromInt(9, 4),
    });
    const pc2 = evalSeq(pcProj, pcTop.id, pcSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      pc_we: fromInt(1, 1),
      Im: fromInt(9, 4),
    });
    expect(toUnsignedInt(pc2.pc_out)).toBe(9);

    // 3. register_4bit.sv: REGISTER (`data_out`) has `if (we)` -> hasEnable=true, exposes `en` pin and honors we=0/1
    const regSrc = readFileSync(
      join(process.cwd(), 'docs', 'test_hdl', 'td4', 'register_4bit.sv'),
      'utf-8',
    );
    const regRes = importVerilogToCircuits(regSrc);
    const regTop = regRes.circuits.find((c) => c.id === regRes.topCircuitId)!;
    const regGate = regTop.gates.find((g) => g.type === 'REGISTER')!;
    expect(regGate).toBeDefined();
    expect(regGate.props.hasEnable).toBe(true);
    expect(getGatePins(regGate).some((p) => p.id === 'en')).toBe(true);

    const regProj = makeProj(regRes.circuits, regTop.id);
    const regSeq = createEmptySequentialState();
    evalSeq(regProj, regTop.id, regSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      we: fromInt(0, 1),
      data_in: fromInt(0xa, 4),
    });
    // Rising edge with we=0 -> must hold 0
    const held = evalSeq(regProj, regTop.id, regSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      we: fromInt(0, 1),
      data_in: fromInt(0xa, 4),
    });
    expect(toUnsignedInt(held.data_out)).toBe(0);
    // Rising edge with we=1 -> latches 0xA
    evalSeq(regProj, regTop.id, regSeq, {
      clk: fromInt(0, 1),
      rst_n: fromInt(1, 1),
      we: fromInt(1, 1),
      data_in: fromInt(0xa, 4),
    });
    const loaded = evalSeq(regProj, regTop.id, regSeq, {
      clk: fromInt(1, 1),
      rst_n: fromInt(1, 1),
      we: fromInt(1, 1),
      data_in: fromInt(0xa, 4),
    });
    expect(toUnsignedInt(loaded.data_out)).toBe(0xa);
  });

  it('18. synthesizes docs/test_hdl/td4/instruction_decoder.sv accurately with connected carry_f, deduplicated CONSTs, and no backward CONST wires', () => {
    const src = readFileSync(
      join(process.cwd(), 'docs', 'test_hdl', 'td4', 'instruction_decoder.sv'),
      'utf-8',
    );
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    // 1. carry_f input MUST be wired (used by JEC/JNC branches inside case)!
    const carryIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'carry_f')!;
    expect(carryIn).toBeDefined();
    expect(top.wires.some((w) => w.from?.gateId === carryIn.id)).toBe(true);

    // 2. Identical CONST gates (1'b0, 1'b1, 2'b11, ...) MUST be deduplicated cleanly!
    const constGates = top.gates.filter((g) => g.type === 'CONST');
    expect(constGates.length).toBeLessThanOrEqual(8);

    // 3. No wire leaving a CONST gate may cut backward through the gate's left side!
    const constById = new Map(constGates.map((g) => [g.id, g]));
    for (const w of top.wires) {
      if (w.from && constById.has(w.from.gateId)) {
        const cg = constById.get(w.from.gateId)!;
        const minX = Math.min(...w.points.map((p) => p.x));
        expect(minX).toBeGreaterThanOrEqual(cg.x);
      }
    }

    // 4. Exhaustive truth-table verification for every (opcode, carry_f) combination!
    const proj = makeProj(res.circuits, top.id);
    for (let op = 0; op < 16; op++) {
      for (const cf of [0, 1]) {
        const imm = 0b1010;
        const instr = (op << 4) | imm;
        const out = evalSeq(proj, top.id, createEmptySequentialState(), {
          instruction: fromInt(instr, 8),
          carry_f: fromInt(cf, 1),
        });
        expect(toUnsignedInt(out.Im)).toBe(imm);

        const hi = (op >> 2) & 0b11;
        const lo = op & 0b11;
        const expClkStop = hi === 3 && lo === 0 ? 1 : 0;
        const expPcWe =
          hi === 3 && ((lo === 1 && cf === 1) || (lo === 2 && cf === 0) || lo === 3) ? 1 : 0;
        const expAWe = hi === 0 ? 1 : 0;
        const expBWe = hi === 1 ? 1 : 0;
        const expOutWe = hi === 2 ? 1 : 0;
        const expASel = hi !== 3 && lo === 0 ? 1 : 0;
        const expBSel = hi !== 3 && lo === 1 ? 1 : 0;
        const expInSel = hi !== 3 && lo === 2 ? 1 : 0;
        const expZSel = hi !== 3 && lo === 3 ? 1 : 0;

        expect(out.clk_stop.bits[0]).toBe(expClkStop ? BIT_1 : BIT_0);
        expect(out.PC_we.bits[0]).toBe(expPcWe ? BIT_1 : BIT_0);
        expect(out.A_we.bits[0]).toBe(expAWe ? BIT_1 : BIT_0);
        expect(out.B_we.bits[0]).toBe(expBWe ? BIT_1 : BIT_0);
        expect(out.OUT_we.bits[0]).toBe(expOutWe ? BIT_1 : BIT_0);
        expect(out.A_sel.bits[0]).toBe(expASel ? BIT_1 : BIT_0);
        expect(out.B_sel.bits[0]).toBe(expBSel ? BIT_1 : BIT_0);
        expect(out.IN_sel.bits[0]).toBe(expInSel ? BIT_1 : BIT_0);
        expect(out.Z_sel.bits[0]).toBe(expZSel ? BIT_1 : BIT_0);
      }
    }
  });

  it('19. synthesizes complex SystemVerilog always_ff with $clog2, for-loops, 1D/2D arrays, and indexed part-select (docs/test_hdl/fm_hdl/cic_decimator.sv)', () => {
    const src = readFileSync(
      join(process.cwd(), 'docs', 'test_hdl', 'fm_hdl', 'cic_decimator.sv'),
      'utf-8',
    );
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    // Must synthesize all integrator, comb, delay, counter, and strobe registers (not just I/O ports!)
    const regs = top.gates.filter((g) => g.type === 'REGISTER' || g.type === 'D_FF');
    // 4 integ_reg + 4 comb_reg + 4 comb_delay_reg + decim_counter + decim_strobe + comb_valid_counter + output_data_valid = 16
    expect(regs.length).toBeGreaterThanOrEqual(16);
    expect(top.gates.some((g) => g.type === 'ADDER')).toBe(true);
    expect(top.wires.length).toBeGreaterThan(20);

    // Simulate a fast small-parameter CIC (STAGES=2, RATIO=2, DELAY=1, INPUT_WIDTH=4, OUTPUT_WIDTH=6) to verify exact RTL behavior!
    const smallCic = src
      .replace(/STAGES\s*=\s*4/, 'STAGES = 2')
      .replace(/RATIO\s*=\s*128/, 'RATIO = 2')
      .replace(/INPUT_WIDTH\s*=\s*16/, 'INPUT_WIDTH = 4')
      .replace(/OUTPUT_WIDTH\s*=\s*25/, 'OUTPUT_WIDTH = 6');
    const smallRes = importVerilogToCircuits(smallCic);
    const smallTop = smallRes.circuits.find((c) => c.id === smallRes.topCircuitId)!;
    const proj = makeProj(smallRes.circuits, smallTop.id);
    const seq = createEmptySequentialState();

    // Reset pulse
    evalSeq(proj, smallTop.id, seq, {
      clock: fromInt(0, 1),
      reset_n: fromInt(0, 1),
      input_data: fromInt(1, 4),
      input_data_valid: fromInt(0, 1),
    });
    evalSeq(proj, smallTop.id, seq, {
      clock: fromInt(1, 1),
      reset_n: fromInt(0, 1),
      input_data: fromInt(1, 4),
      input_data_valid: fromInt(0, 1),
    });

    // Feed constant DC = +1 with valid=1 for 8 clock cycles; output_data_valid must assert with valid non-X output_data!
    let sawValid = false;
    let lastValidData: number | null = null;
    for (let cyc = 0; cyc < 8; cyc++) {
      evalSeq(proj, smallTop.id, seq, {
        clock: fromInt(0, 1),
        reset_n: fromInt(1, 1),
        input_data: fromInt(1, 4),
        input_data_valid: fromInt(1, 1),
      });
      const out = evalSeq(proj, smallTop.id, seq, {
        clock: fromInt(1, 1),
        reset_n: fromInt(1, 1),
        input_data: fromInt(1, 4),
        input_data_valid: fromInt(1, 1),
      });
      if (out.output_data_valid.bits[0] === BIT_1) {
        sawValid = true;
        lastValidData = toUnsignedInt(out.output_data);
      }
    }
    expect(sawValid).toBe(true);
    // Steady-state DC gain of 2-stage CIC with RATIO=2, DELAY=1 is R^N = 2^2 = 4 (input=1 -> output=4)
    expect(lastValidData).toBe(4);
  });

  it('20. places components heavily driving MODULE_OUT right next to MODULE_OUT on the right side of the canvas', () => {
    const src = `
      module out_right_pull (
        input  logic [3:0] a,
        input  logic [3:0] b,
        output logic [3:0] y_deep,
        output logic [3:0] y_direct
      );
        logic [3:0] s1, s2;
        assign s1 = a ^ b;
        assign s2 = ~s1;
        assign y_deep = s2 & a;
        // Single-stage gate driving MODULE_OUT directly should still be placed right beside MODULE_OUT!
        assign y_direct = a | b;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    const orGate = top.gates.find((g) => g.type === 'OR')!;
    const andGate = top.gates.find((g) => g.type === 'AND')!;
    const xorGate = top.gates.find((g) => g.type === 'XOR')!;
    const outDirect = top.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'y_direct')!;

    expect(orGate).toBeDefined();
    expect(andGate).toBeDefined();
    expect(xorGate).toBeDefined();
    // OR drives MODULE_OUT directly -> aligned right next to MODULE_OUT at the same rightmost internal column as AND!
    expect(orGate.x).toBe(andGate.x);
    expect(orGate.x).toBeGreaterThan(xorGate.x);
    expect(orGate.x).toBeLessThan(outDirect.x);
  });

  it('21. classifies shared clock stub inputs accurately and right-aligns multi-MODULE_OUT stub modules next to MODULE_OUT', () => {
    const src = `
      module scope_top (
        input  wire clk_in1_0,
        input  wire reset_n,
        input  wire [13:0] dZmodADC_Data,
        output wire ZmodAdcClkIn_p,
        output wire ZmodAdcClkIn_n,
        output wire sZmodADC_CS,
        output wire sZmodADC_Sclk,
        output wire sZmodCh1CouplingH,
        output wire sZmodCh1CouplingL,
        output wire sZmodCh2CouplingH,
        output wire sZmodCh2CouplingL,
        output wire [13:0] dac_out
      );
        wire clk_out1, clk_out2;
        wire [31:0] adc_data;
        wire [31:0] stage1_out, stage2_out;
        reg [15:0] reg_a, reg_b;

        always @(posedge clk_out1) begin
          reg_a <= adc_data[15:0];
          reg_b <= reg_a + 16'd1;
        end

        clk_wiz_0 u_clk (
          .clk_in1(clk_in1_0),
          .resetn(reset_n),
          .clk_out1(clk_out1),
          .clk_out2(clk_out2)
        );

        ZmodScopeController_0 u_scope (
          .SysClk100(clk_out1),
          .ADC_SamplingClk(clk_out1),
          .ADC_InClk(clk_out2),
          .aRst_n(reset_n),
          .dZmodADC_Data(dZmodADC_Data),
          .cDataAxisTdata(adc_data),
          .ZmodAdcClkIn_p(ZmodAdcClkIn_p),
          .ZmodAdcClkIn_n(ZmodAdcClkIn_n),
          .sZmodADC_CS(sZmodADC_CS),
          .sZmodADC_Sclk(sZmodADC_Sclk),
          .sZmodCh1CouplingH(sZmodCh1CouplingH),
          .sZmodCh1CouplingL(sZmodCh1CouplingL),
          .sZmodCh2CouplingH(sZmodCh2CouplingH),
          .sZmodCh2CouplingL(sZmodCh2CouplingL)
        );

        dsp_stage_a u_s1 (
          .aclk(clk_out1),
          .s_axis_data_tdata(adc_data),
          .m_axis_data_tdata(stage1_out)
        );

        dsp_stage_b u_s2 (
          .aclk(clk_out1),
          .s_axis_data_tdata(stage1_out),
          .m_axis_data_tdata(stage2_out)
        );

        dac_ctrl u_dac (
          .SysClk100(clk_out1),
          .cDataAxisTdata(stage2_out),
          .dZmodDAC_Data(dac_out)
        );
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    // Shared clock consumer pins must be inferred as 'in', while clk_wiz.clk_out1 is 'out'
    const scopeStub = res.circuits.find((c) => c.name.includes('ZmodScopeController_0'))!;
    expect(scopeStub.stubPorts?.find((p) => p.name === 'SysClk100')?.dir).toBe('in');
    expect(scopeStub.stubPorts?.find((p) => p.name === 'ADC_SamplingClk')?.dir).toBe('in');
    expect(scopeStub.stubPorts?.find((p) => p.name === 'ZmodAdcClkIn_p')?.dir).toBe('out');

    const clkWizStub = res.circuits.find((c) => c.name.includes('clk_wiz_0'))!;
    expect(clkWizStub.stubPorts?.find((p) => p.name === 'clk_out1')?.dir).toBe('out');
    expect(clkWizStub.stubPorts?.find((p) => p.name === 'clk_in1')?.dir).toBe('in');

    // ZmodScopeController_0 (driving 8 MODULE_OUT ports vs 1 internal wire) must be placed right beside MODULE_OUT!
    const xs = [...new Set(top.gates.map((g) => g.x))].sort((a, b) => a - b);
    const scopeGate = top.gates.find((g) => g.label.includes('u_scope'))!;
    const dacGate = top.gates.find((g) => g.label.includes('u_dac'))!;
    const clkWizGate = top.gates.find((g) => g.label.includes('u_clk'))!;
    expect(xs.indexOf(scopeGate.x)).toBe(xs.length - 2);
    expect(xs.indexOf(dacGate.x)).toBe(xs.length - 2);
    // Global clock source stays on the left side (column 1) rather than being pulled right
    expect(xs.indexOf(clkWizGate.x)).toBe(1);
  });

  it('22. safely rejects non-HDL files (Vivado .xci XML, JSON, binary, plain text) without hanging', () => {
    const xciXml = `<?xml version="1.0" encoding="UTF-8"?>
<spirit:design xmlns:spirit="http://www.spiritconsortium.org/XMLSchema/SPIRIT/1685-2009">
  <spirit:componentInstances><spirit:instanceName>clk_wiz_0</spirit:instanceName></spirit:componentInstances>
</spirit:design>`;
    const validMod = `module inv1(input wire a, output wire y); assign y = ~a; endmodule`;

    expect(inspectHdlSourceFile({ name: 'clk_wiz_0.xci.txt', content: xciXml }).valid).toBe(false);
    expect(inspectHdlSourceFile({ name: 'cfg.json', content: '{"a": 1}' }).valid).toBe(false);
    expect(inspectHdlSourceFile({ name: 'bin.dat', content: 'abc\0def' }).valid).toBe(false);
    expect(inspectHdlSourceFile({ name: 'inv1.v.txt', content: validMod }).valid).toBe(true);

    // Mixed batch keeps valid Verilog files, excludes .xci XML from hdlProject.files, and emits warnings
    const res = importVerilogFilesToCircuits([
      { name: 'clk_wiz_0.xci.txt', content: xciXml },
      { name: 'inv1.v.txt', content: validMod },
    ]);
    expect(res.hdlProject.topModuleName).toBe('inv1');
    expect(res.hdlProject.files.map((f) => f.name)).toEqual(['inv1.v.txt']);
    expect(res.warnings.some((w) => w.includes('clk_wiz_0.xci.txt'))).toBe(true);

    // Pure non-HDL input throws a clear error
    expect(() =>
      importVerilogFilesToCircuits([{ name: 'clk_wiz_0.xci.txt', content: xciXml }]),
    ).toThrow(/有効な Verilog\/SystemVerilog ファイルが見つかりませんでした/);
  });

  it('23. synthesizes, batch-routes, and simulates large 16-stage pipelined CORDIC-style for-loops fast without freezing', () => {
    const cordicLike = `
      module cordic_pipe (
        input  wire clk,
        input  wire rst,
        input  wire ce,
        input  wire signed [15:0] x_in,
        input  wire signed [15:0] y_in,
        output wire [15:0] angle_out
      );
        parameter ITER = 16;
        localparam signed [16:0] PI_SCALED  = 17'sd32768;
        localparam signed [16:0] NPI_SCALED = -17'sd32768;

        function signed [15:0] lut;
          input [4:0] idx;
          begin
            lut = 16'sd1;
          end
        endfunction

        reg signed [17:0] x_pipe [0:ITER];
        reg signed [17:0] y_pipe [0:ITER];
        reg signed [16:0] z_pipe [0:ITER];
        integer k;

        assign angle_out = z_pipe[ITER][15:0];

        always @(posedge clk) begin
          if (!rst) begin
            for (k = 0; k <= ITER; k = k + 1) begin
              x_pipe[k] <= 0;
              y_pipe[k] <= 0;
              z_pipe[k] <= 0;
            end
          end else if (ce) begin
            x_pipe[0] <= -{{2{x_in[15]}}, x_in};
            y_pipe[0] <= {{2{y_in[15]}}, y_in};
            z_pipe[0] <= (y_in[15] == 0) ? PI_SCALED : NPI_SCALED;

            for (k = 0; k < ITER; k = k + 1) begin
              if (y_pipe[k][17] == 0) begin
                x_pipe[k+1] <= x_pipe[k] + (y_pipe[k] >>> k);
                y_pipe[k+1] <= y_pipe[k] - (x_pipe[k] >>> k);
                z_pipe[k+1] <= z_pipe[k] + lut(k);
              end else begin
                x_pipe[k+1] <= x_pipe[k] - (y_pipe[k] >>> k);
                y_pipe[k+1] <= y_pipe[k] + (x_pipe[k] >>> k);
                z_pipe[k+1] <= z_pipe[k] - lut(k);
              end
            end
          end
        end
      endmodule
    `;

    const t0 = Date.now();
    const res = importVerilogToCircuits(cordicLike);
    const importMs = Date.now() - t0;
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    expect(importMs).toBeLessThan(3000);
    expect(top.gates.length).toBeGreaterThan(200);
    expect(top.wires.length).toBeGreaterThan(400);
    // Pure combinational `function signed [15:0] lut` is now inlined and synthesized without warnings
    expect(res.warnings.some((w) => w.includes('lut'))).toBe(false);

    // Ensure crossing/junction detection & simulation stay responsive on large wire counts
    const t1 = Date.now();
    findOrthogonalCrossings(top.wires);
    findWireJunctions(top.wires);
    const geomMs = Date.now() - t1;
    expect(geomMs).toBeLessThan(1000);

    const proj = makeProj(res.circuits, top.id);
    const seq = createEmptySequentialState();
    const t2 = Date.now();
    simulateCircuit(top, proj, seq);
    expect(Date.now() - t2).toBeLessThan(500);
  });
});
