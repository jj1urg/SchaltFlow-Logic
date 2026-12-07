import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getGatePins } from '../src/core/catalog';
import {
  importVerilogFilesToCircuits,
  importVerilogToCircuits,
  resynthesizeCircuitFromHdl,
  resynthesizeHdlProject,
} from '../src/core/hdl';
import { validateHdlSource } from '../src/core/hdlDiagnostics';
import { fromInt, LogicValue, toUnsignedInt } from '../src/core/logic4';

function toSignedInt(val: LogicValue): number | null {
  const u = toUnsignedInt(val);
  if (u === null) return null;
  const signBit = 1 << (val.width - 1);
  return u >= signBit ? u - (1 << val.width) : u;
}
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import { CircuitDocument, HdlProjectBundle, ProjectDocument } from '../src/core/types';

function makeProj(
  circuits: CircuitDocument[],
  topId: string,
  hdlProjects?: Record<string, HdlProjectBundle>,
): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  return {
    version: 1,
    name: 'HdlComprehensiveTest',
    activeCircuitId: topId,
    openTabIds: [topId],
    circuits: map,
    hdlProjects,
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

function evalCircuit(
  proj: ProjectDocument,
  cid: string,
  seq: ReturnType<typeof createEmptySequentialState>,
  inputs: Record<string, LogicValue>,
): Record<string, LogicValue> {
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

describe('HDL Signed Arithmetic, Shifts & Sign-Extension Semantics', () => {
  it('evaluates signed vs unsigned comparisons and keeps $signed()/$unsigned() isolated from base net', () => {
    const src = `
      module signed_cmp_mix (
        input  logic [3:0]        u_a,
        input  logic [3:0]        u_b,
        input  logic signed [3:0] s_a,
        input  logic signed [3:0] s_b,
        output logic              u_lt,
        output logic              cast_s_lt,
        output logic              s_lt,
        output logic              s_ge,
        output logic              cast_u_lt
      );
        assign u_lt      = u_a < u_b;
        assign cast_s_lt = $signed(u_a) < $signed(u_b);
        assign s_lt      = s_a < s_b;
        assign s_ge      = s_a >= s_b;
        assign cast_u_lt = $unsigned(s_a) < $unsigned(s_b);
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // 4'b1101 = -3 (signed) / 13 (unsigned), 4'b0010 = +2
    const out = evalCircuit(proj, res.topCircuitId, seq, {
      u_a: fromInt(0b1101, 4),
      u_b: fromInt(0b0010, 4),
      s_a: fromInt(0b1101, 4),
      s_b: fromInt(0b0010, 4),
    });

    // Unsigned: 13 < 2 is false; Signed: -3 < 2 is true
    expect(toUnsignedInt(out.u_lt)).toBe(0);
    expect(toUnsignedInt(out.cast_s_lt)).toBe(1);
    expect(toUnsignedInt(out.s_lt)).toBe(1);
    expect(toUnsignedInt(out.s_ge)).toBe(0);
    // $unsigned(s_a) must NOT remain signed: 13 < 2 is false
    expect(toUnsignedInt(out.cast_u_lt)).toBe(0);

    // Equal negative numbers: -4 == -4 -> s_lt=0, s_ge=1
    const eqOut = evalCircuit(proj, res.topCircuitId, seq, {
      u_a: fromInt(0b1100, 4),
      u_b: fromInt(0b1100, 4),
      s_a: fromInt(0b1100, 4),
      s_b: fromInt(0b1100, 4),
    });
    expect(toUnsignedInt(eqOut.s_lt)).toBe(0);
    expect(toUnsignedInt(eqOut.s_ge)).toBe(1);
  });

  it('distinguishes arithmetic right shift (>>>) from logical right shift (>>) for both constant and variable shifts', () => {
    const src = `
      module shift_signed_test (
        input  logic signed [7:0] s_in,
        input  logic [2:0]        sh,
        output logic signed [7:0] ashr_const,
        output logic [7:0]        lshr_const,
        output logic [7:0]        ushr_cast,
        output logic signed [7:0] ashr_var,
        output logic [7:0]        lshr_var
      );
        assign ashr_const = s_in >>> 2;
        assign lshr_const = s_in >> 2;
        assign ushr_cast  = $unsigned(s_in) >>> 2;
        assign ashr_var   = s_in >>> sh;
        assign lshr_var   = s_in >> sh;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // s_in = 8'b1000_0100 = -124 (unsigned 132)
    // ashr by 2 -> 8'b1110_0001 = -31 (0xE1)
    // lshr by 2 -> 8'b0010_0001 = +33 (0x21)
    const out = evalCircuit(proj, res.topCircuitId, seq, {
      s_in: fromInt(0b10000100, 8),
      sh: fromInt(3, 3),
    });
    expect(toUnsignedInt(out.ashr_const)).toBe(0b11100001);
    expect(toSignedInt(out.ashr_const)).toBe(-31);
    expect(toUnsignedInt(out.lshr_const)).toBe(0b00100001);
    expect(toUnsignedInt(out.ushr_cast)).toBe(0b00100001);
    // Variable shift by 3: -124 >>> 3 = 8'b1111_0000 = -16, 132 >> 3 = 8'b0001_0000 = 16
    expect(toUnsignedInt(out.ashr_var)).toBe(0b11110000);
    expect(toSignedInt(out.ashr_var)).toBe(-16);
    expect(toUnsignedInt(out.lshr_var)).toBe(0b00010000);
  });

  it('simulates signed addition, subtraction, multiplication, unary minus, and explicit sign extension accurately', () => {
    const src = `
      module signed_arith_ops (
        input  logic signed [3:0] a,
        input  logic signed [3:0] b,
        output logic signed [7:0] sum_ext,
        output logic signed [3:0] diff_4,
        output logic signed [7:0] prod,
        output logic signed [3:0] neg_a,
        output logic signed [7:0] sext_a
      );
        assign sum_ext = a + b;
        assign diff_4  = a - b;
        assign prod    = a * b;
        assign neg_a   = -a;
        assign sext_a  = {{4{a[3]}}, a};
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // a = -3 (4'b1101), b = -5 (4'b1011)
    const out1 = evalCircuit(proj, res.topCircuitId, seq, {
      a: fromInt(0b1101, 4),
      b: fromInt(0b1011, 4),
    });
    expect(toSignedInt(out1.sum_ext)).toBe(-8);
    expect(toSignedInt(out1.diff_4)).toBe(2); // -3 - (-5) = +2
    expect(toSignedInt(out1.prod)).toBe(15); // (-3) * (-5) = +15
    expect(toSignedInt(out1.neg_a)).toBe(3); // -(-3) = +3
    expect(toSignedInt(out1.sext_a)).toBe(-3);
    expect(toUnsignedInt(out1.sext_a)).toBe(0xfd);

    // a = -3 (4'b1101), b = +4 (4'b0100)
    const out2 = evalCircuit(proj, res.topCircuitId, seq, {
      a: fromInt(0b1101, 4),
      b: fromInt(0b0100, 4),
    });
    expect(toSignedInt(out2.sum_ext)).toBe(1);
    expect(toSignedInt(out2.prod)).toBe(-12);
  });
});

describe('Verilog / SV Expression & Syntax Boundary Cases', () => {
  it('distinguishes multi-bit logical operators (&&, ||, !) from bitwise operators (&, |, ~)', () => {
    const src = `
      module logical_vs_bitwise (
        input  logic [3:0] a,
        input  logic [3:0] b,
        output logic       land_out,
        output logic       lor_out,
        output logic       lnot_a,
        output logic [3:0] band_out,
        output logic [3:0] bor_out,
        output logic [3:0] bnot_a
      );
        assign land_out = a && b;
        assign lor_out  = a || b;
        assign lnot_a   = !a;
        assign band_out = a & b;
        assign bor_out  = a | b;
        assign bnot_a   = ~a;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // Non-overlapping nonzero nibbles: 4'b0100 and 4'b0010
    const out1 = evalCircuit(proj, res.topCircuitId, seq, {
      a: fromInt(0b0100, 4),
      b: fromInt(0b0010, 4),
    });
    expect(toUnsignedInt(out1.land_out)).toBe(1);
    expect(toUnsignedInt(out1.lor_out)).toBe(1);
    expect(toUnsignedInt(out1.lnot_a)).toBe(0);
    expect(toUnsignedInt(out1.band_out)).toBe(0b0000);
    expect(toUnsignedInt(out1.bor_out)).toBe(0b0110);
    expect(toUnsignedInt(out1.bnot_a)).toBe(0b1011);

    // a = 0, b = 4'b1000
    const out2 = evalCircuit(proj, res.topCircuitId, seq, {
      a: fromInt(0b0000, 4),
      b: fromInt(0b1000, 4),
    });
    expect(toUnsignedInt(out2.land_out)).toBe(0);
    expect(toUnsignedInt(out2.lor_out)).toBe(1);
    expect(toUnsignedInt(out2.lnot_a)).toBe(1);

    // a = 0, b = 0
    const out3 = evalCircuit(proj, res.topCircuitId, seq, {
      a: fromInt(0b0000, 4),
      b: fromInt(0b0000, 4),
    });
    expect(toUnsignedInt(out3.land_out)).toBe(0);
    expect(toUnsignedInt(out3.lor_out)).toBe(0);
    expect(toUnsignedInt(out3.lnot_a)).toBe(1);
  });

  it('synthesizes replication, zero-extension, indexed part-selects (+: / -:), and all unary reductions', () => {
    const src = `
      module expr_boundaries #(parameter BASE = 4) (
        input  logic       bit_in,
        input  logic [3:0] nib,
        input  logic [7:0] bus,
        output logic [3:0] rep4,
        output logic [7:0] zext8,
        output logic [3:0] hi_plus,
        output logic [3:0] hi_minus,
        output logic       r_and,
        output logic       r_or,
        output logic       r_xor,
        output logic       r_nand,
        output logic       r_nor,
        output logic       r_xnor
      );
        assign rep4     = {4{bit_in}};
        assign zext8    = {4'd0, nib};
        assign hi_plus  = bus[BASE +: 4];
        assign hi_minus = bus[7 -: 4];
        assign r_and    = &nib;
        assign r_or     = |nib;
        assign r_xor    = ^nib;
        assign r_nand   = ~&nib;
        assign r_nor    = ~|nib;
        assign r_xnor   = ~^nib;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const out = evalCircuit(proj, res.topCircuitId, seq, {
      bit_in: fromInt(1, 1),
      nib: fromInt(0b1010, 4),
      bus: fromInt(0xa5, 8),
    });
    expect(toUnsignedInt(out.rep4)).toBe(0b1111);
    expect(toUnsignedInt(out.zext8)).toBe(0x0a);
    expect(toUnsignedInt(out.hi_plus)).toBe(0xa);
    expect(toUnsignedInt(out.hi_minus)).toBe(0xa);
    expect(toUnsignedInt(out.r_and)).toBe(0);
    expect(toUnsignedInt(out.r_or)).toBe(1);
    expect(toUnsignedInt(out.r_xor)).toBe(0); // 1^0^1^0 = 0
    expect(toUnsignedInt(out.r_nand)).toBe(1);
    expect(toUnsignedInt(out.r_nor)).toBe(0);
    expect(toUnsignedInt(out.r_xnor)).toBe(1);
  });

  it('synthesizes casez and casex wildcard patterns (?, z, x) with top-down priority order', () => {
    const src = `
      module priority_casez_casex (
        input  logic [3:0] req,
        output logic [1:0] idx_z,
        output logic       valid_z,
        output logic [1:0] idx_x
      );
        always_comb begin
          valid_z = 1'b1;
          casez (req)
            4'b1???: idx_z = 2'd3;
            4'b01??: idx_z = 2'd2;
            4'b001?: idx_z = 2'd1;
            4'b0001: idx_z = 2'd0;
            default: begin
              idx_z   = 2'd0;
              valid_z = 1'b0;
            end
          endcase
        end

        always_comb begin
          casex (req)
            4'b1xxx: idx_x = 2'd3;
            4'b01xx: idx_x = 2'd2;
            4'b001z: idx_x = 2'd1;
            default: idx_x = 2'd0;
          endcase
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const cases: Array<{ req: number; idx: number; valid: number }> = [
      { req: 0b0000, idx: 0, valid: 0 },
      { req: 0b0001, idx: 0, valid: 1 },
      { req: 0b0010, idx: 1, valid: 1 },
      { req: 0b0011, idx: 1, valid: 1 },
      { req: 0b0101, idx: 2, valid: 1 },
      { req: 0b1001, idx: 3, valid: 1 },
      { req: 0b1111, idx: 3, valid: 1 },
    ];
    for (const tc of cases) {
      const out = evalCircuit(proj, res.topCircuitId, seq, { req: fromInt(tc.req, 4) });
      expect(toUnsignedInt(out.idx_z)).toBe(tc.idx);
      expect(toUnsignedInt(out.valid_z)).toBe(tc.valid);
      expect(toUnsignedInt(out.idx_x)).toBe(tc.idx);
    }
  });
});

describe('Always Constructs (always_comb, always @(*), always_latch, always_ff)', () => {
  it('synthesizes always_comb and always @(*) with default overrides, nested if/else-if, and case blocks', () => {
    const src = `
      module always_comb_variants (
        input  logic [1:0] mode,
        input  logic       flag,
        input  logic [3:0] a,
        input  logic [3:0] b,
        output logic [3:0] y_comb,
        output logic       is_zero,
        output logic [3:0] y_star
      );
        always_comb begin
          y_comb  = 4'h0;
          is_zero = 1'b0;
          if (mode == 2'd0) begin
            y_comb = a & b;
          end else if (mode == 2'd1) begin
            y_comb = a | b;
          end else if (mode == 2'd2) begin
            if (flag) y_comb = a + b;
            else      y_comb = a - b;
          end else begin
            y_comb  = 4'h0;
            is_zero = 1'b1;
          end
        end

        always @* begin
          y_star = a;
          if (flag) y_star = b;
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const a = fromInt(6, 4);
    const b = fromInt(3, 4);

    // mode 0: 6 & 3 = 2
    let out = evalCircuit(proj, res.topCircuitId, seq, {
      mode: fromInt(0, 2),
      flag: fromInt(0, 1),
      a,
      b,
    });
    expect(toUnsignedInt(out.y_comb)).toBe(2);
    expect(toUnsignedInt(out.is_zero)).toBe(0);
    expect(toUnsignedInt(out.y_star)).toBe(6);

    // mode 1: 6 | 3 = 7
    out = evalCircuit(proj, res.topCircuitId, seq, {
      mode: fromInt(1, 2),
      flag: fromInt(1, 1),
      a,
      b,
    });
    expect(toUnsignedInt(out.y_comb)).toBe(7);
    expect(toUnsignedInt(out.y_star)).toBe(3);

    // mode 2, flag=1: 6+3=9; flag=0: 6-3=3
    out = evalCircuit(proj, res.topCircuitId, seq, {
      mode: fromInt(2, 2),
      flag: fromInt(1, 1),
      a,
      b,
    });
    expect(toUnsignedInt(out.y_comb)).toBe(9);
    out = evalCircuit(proj, res.topCircuitId, seq, {
      mode: fromInt(2, 2),
      flag: fromInt(0, 1),
      a,
      b,
    });
    expect(toUnsignedInt(out.y_comb)).toBe(3);

    // mode 3: y_comb=0, is_zero=1
    out = evalCircuit(proj, res.topCircuitId, seq, {
      mode: fromInt(3, 2),
      flag: fromInt(0, 1),
      a,
      b,
    });
    expect(toUnsignedInt(out.y_comb)).toBe(0);
    expect(toUnsignedInt(out.is_zero)).toBe(1);
  });

  it('synthesizes always_latch into real D_LATCH gates that pass when enabled and hold state when disabled', () => {
    const src = `
      module transparent_latches (
        input  logic       en,
        input  logic       en_n,
        input  logic       d1,
        input  logic [3:0] d4,
        output logic       q1,
        output logic [3:0] q4
      );
        always_latch begin
          if (en) q1 = d1;
        end

        always_latch begin
          if (!en_n) q4 = d4;
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    // Verify genuine D_LATCH gates were instantiated
    const latches = circ.gates.filter((g) => g.type === 'D_LATCH');
    expect(latches).toHaveLength(2);
    expect(latches.some((g) => (g.props.bitWidth ?? 1) === 4)).toBe(true);

    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // Enable both latches (en=1, en_n=0): outputs follow inputs transparently
    let out = evalCircuit(proj, res.topCircuitId, seq, {
      en: fromInt(1, 1),
      en_n: fromInt(0, 1),
      d1: fromInt(1, 1),
      d4: fromInt(0b1010, 4),
    });
    expect(toUnsignedInt(out.q1)).toBe(1);
    expect(toUnsignedInt(out.q4)).toBe(0b1010);

    // Disable both latches (en=0, en_n=1) and change D inputs: outputs MUST hold previous values
    out = evalCircuit(proj, res.topCircuitId, seq, {
      en: fromInt(0, 1),
      en_n: fromInt(1, 1),
      d1: fromInt(0, 1),
      d4: fromInt(0b0101, 4),
    });
    expect(toUnsignedInt(out.q1)).toBe(1);
    expect(toUnsignedInt(out.q4)).toBe(0b1010);

    // Re-enable q4 only (en=0, en_n=0): q4 updates to 0101 while q1 still holds 1
    out = evalCircuit(proj, res.topCircuitId, seq, {
      en: fromInt(0, 1),
      en_n: fromInt(0, 1),
      d1: fromInt(0, 1),
      d4: fromInt(0b0101, 4),
    });
    expect(toUnsignedInt(out.q1)).toBe(1);
    expect(toUnsignedInt(out.q4)).toBe(0b0101);
  });

  it('synthesizes always_ff with sync reset, non-zero reset value, and multi-register FSM state transitions', () => {
    const src = `
      module sync_reset_fsm (
        input  logic       clk,
        input  logic       rst,
        input  logic       start,
        output logic [1:0] state,
        output logic [3:0] count
      );
        always_ff @(posedge clk) begin
          if (rst) begin
            state <= 2'd0;
            count <= 4'hA;
          end else begin
            case (state)
              2'd0: if (start) state <= 2'd1;
              2'd1: begin
                count <= count + 4'd1;
                if (count == 4'hC) state <= 2'd2;
              end
              2'd2: state <= 2'd0;
              default: state <= 2'd0;
            endcase
          end
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const regs = circ.gates.filter((g) => g.type === 'REGISTER' || g.type === 'D_FF');
    expect(regs.length).toBe(2);
    expect(regs.every((g) => g.props.syncReset === true)).toBe(true);

    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const step = (clk: number, rst: number, start: number) =>
      evalCircuit(proj, res.topCircuitId, seq, {
        clk: fromInt(clk, 1),
        rst: fromInt(rst, 1),
        start: fromInt(start, 1),
      });

    // Synchronous reset: asserting rst=1 with clk=0 should NOT reset yet until posedge clk
    step(0, 1, 0);
    let out = step(1, 1, 0); // posedge clk with rst=1 -> state=0, count=0xA
    expect(toUnsignedInt(out.state)).toBe(0);
    expect(toUnsignedInt(out.count)).toBe(0xa);

    // Release reset, assert start=1 -> state becomes 1, count remains 0xA
    step(0, 0, 1);
    out = step(1, 0, 1);
    expect(toUnsignedInt(out.state)).toBe(1);
    expect(toUnsignedInt(out.count)).toBe(0xa);

    // Cycle 1 in RUN: count 0xA -> 0xB, state stays 1
    step(0, 0, 0);
    out = step(1, 0, 0);
    expect(toUnsignedInt(out.state)).toBe(1);
    expect(toUnsignedInt(out.count)).toBe(0xb);

    // Cycle 2 in RUN: count 0xB -> 0xC, state stays 1
    step(0, 0, 0);
    out = step(1, 0, 0);
    expect(toUnsignedInt(out.state)).toBe(1);
    expect(toUnsignedInt(out.count)).toBe(0xc);

    // Cycle 3 in RUN: count==0xC -> state becomes 2, count becomes 0xD
    step(0, 0, 0);
    out = step(1, 0, 0);
    expect(toUnsignedInt(out.state)).toBe(2);
    expect(toUnsignedInt(out.count)).toBe(0xd);

    // Verify sync reset does NOT trigger asynchronously when clk=0
    out = step(0, 1, 0);
    expect(toUnsignedInt(out.state)).toBe(2);
    expect(toUnsignedInt(out.count)).toBe(0xd);

    // Next posedge clk with rst=1 synchronously reloads state=0, count=0xA
    out = step(1, 1, 0);
    expect(toUnsignedInt(out.state)).toBe(0);
    expect(toUnsignedInt(out.count)).toBe(0xa);
  });
});

describe('In-Place HDL Resynthesis Diff Edge Cases', () => {
  it('preserves circuitId while updating added/removed ports and widened bit widths in resynthesizeCircuitFromHdl', () => {
    const initialSrc = `
      module alu_unit (
        input  logic [3:0] a,
        input  logic [3:0] b,
        output logic [3:0] y
      );
        assign y = a + b;
      endmodule
    `;
    const initRes = importVerilogToCircuits(initialSrc);
    const aluId = initRes.topCircuitId;
    const proj = makeProj(initRes.circuits, aluId);
    proj.circuits[aluId].hdlDiverged = true;
    proj.circuits[aluId].hdlFileName = 'alu_unit.sv';

    // Edit HDL: widen a/b/y from 4-bit to 8-bit, add `sel` port, remove nothing then add `zero`
    const editedSrc = `
      module alu_unit (
        input  logic [7:0] a,
        input  logic [7:0] b,
        input  logic       sub_en,
        output logic [7:0] y,
        output logic       is_zero
      );
        assign y       = sub_en ? (a - b) : (a + b);
        assign is_zero = ~|y;
      endmodule
    `;
    const reRes = resynthesizeCircuitFromHdl(aluId, editedSrc, proj);
    const updated = reRes.circuits.find((c) => c.id === aluId)!;

    expect(updated).toBeDefined();
    expect(updated.id).toBe(aluId);
    expect(updated.hdlDiverged).toBe(false);
    expect(updated.hdlFileName).toBe('alu_unit.sv');

    const inPorts = updated.gates.filter((g) => g.type === 'MODULE_IN');
    const outPorts = updated.gates.filter((g) => g.type === 'MODULE_OUT');
    expect(inPorts.map((g) => `${g.label}:${g.props.bitWidth}`).sort()).toEqual([
      'a:8',
      'b:8',
      'sub_en:1',
    ]);
    expect(outPorts.map((g) => `${g.label}:${g.props.bitWidth}`).sort()).toEqual([
      'is_zero:1',
      'y:8',
    ]);

    // Simulate updated 8-bit subtraction: 50 - 50 = 0, is_zero = 1
    proj.circuits[aluId] = updated;
    const seq = createEmptySequentialState();
    const out = evalCircuit(proj, aluId, seq, {
      a: fromInt(50, 8),
      b: fromInt(50, 8),
      sub_en: fromInt(1, 1),
    });
    expect(toUnsignedInt(out.y)).toBe(0);
    expect(toUnsignedInt(out.is_zero)).toBe(1);
  });

  it('promotes an external stub to a real module and preserves parent circuitId during resynthesizeHdlProject', () => {
    const topFile = {
      name: 'top.sv',
      content: `
        module top_sys (
          input  logic [3:0] x,
          input  logic [3:0] y,
          output logic [3:0] z
        );
          adder_blk u_add (.a(x), .b(y), .s(z));
        endmodule
      `,
    };

    // Initial import: `adder_blk` is missing -> created as External Stub
    const initRes = importVerilogFilesToCircuits([topFile], { projectName: 'MyBundle' });
    expect(initRes.hdlProject).toBeDefined();
    const bundle = initRes.hdlProject!;
    const origTopId = initRes.topCircuitId;
    const stubCirc = initRes.circuits.find((c) => c.isStub && c.name.startsWith('adder_blk'));
    expect(stubCirc?.isStub).toBe(true);

    const proj = makeProj(initRes.circuits, origTopId, { [bundle.id]: bundle });

    // Now add the real `adder_blk.sv` and resynthesize the project bundle in-place
    const adderFile = {
      name: 'adder_blk.sv',
      content: `
        module adder_blk (
          input  logic [3:0] a,
          input  logic [3:0] b,
          output logic [3:0] s
        );
          assign s = a + b;
        endmodule
      `,
    };
    const reRes = resynthesizeHdlProject(bundle.id, [topFile, adderFile], 'top_sys', proj);

    // Parent circuit ID is preserved, and `adder_blk` is now a real non-stub module
    expect(reRes.topCircuitId).toBe(origTopId);
    const realAdder = reRes.circuits.find((c) => c.name === 'adder_blk')!;
    expect(realAdder).toBeDefined();
    expect(realAdder.isStub).toBeFalsy();
    expect(reRes.hdlProject?.stubCircuitIds).toHaveLength(0);

    // Check parent's SUBCIRCUIT instance resolves pins cleanly and simulates end-to-end (5 + 6 = 11)
    const proj2 = makeProj(reRes.circuits, reRes.topCircuitId, {
      [reRes.hdlProject!.id]: reRes.hdlProject!,
    });
    const subGate = proj2.circuits[origTopId].gates.find((g) => g.type === 'SUBCIRCUIT')!;
    expect(
      getGatePins(subGate, proj2)
        .map((p) => p.name)
        .sort(),
    ).toEqual(['a', 'b', 's']);

    const out = evalCircuit(proj2, origTopId, createEmptySequentialState(), {
      x: fromInt(5, 4),
      y: fromInt(6, 4),
    });
    expect(toUnsignedInt(out.z)).toBe(11);
  });
});

describe('Real-World TD4 CPU Program Execution & Uncovered Fixtures', () => {
  it('executes a custom machine-code program on the real TD4 CPU (MOV A, ADD A, MOV B, OUT B, HALT)', () => {
    const td4Dir = join(process.cwd(), 'docs/test_hdl/td4');
    if (!existsSync(td4Dir)) return;

    const files = readdirSync(td4Dir)
      .filter((f) => f.endsWith('.sv') && f !== 'rom_16x8bit.sv')
      .map((f) => ({ name: f, content: readFileSync(join(td4Dir, f), 'utf-8') }));

    // Custom TD4 program using instruction_decoder.sv opcodes:
    //   0: MOV A, 3   (0011_0011) -> A = 0 + 3 = 3
    //   1: ADD A, 4   (0000_0100) -> A = 3 + 4 = 7
    //   2: MOV B, A+2 (0100_0010) -> B = 7 + 2 = 9
    //   3: OUT B+1    (1001_0001) -> OUT_port = 9 + 1 = 10 (4'hA)
    //   4: HALT       (1100_0000) -> clk_stop = 1 (CPU halts, OUT_port stays 10)
    //   5: OUT 0+15   (1011_1111) -> must NEVER execute because HALT stopped the clock!
    const customRom = {
      name: 'rom_16x8bit.sv',
      content: `
        module rom_16x8bit (
          input  logic [3:0] address,
          output logic [7:0] data
        );
          always_comb begin
            case (address)
              4'h0: data = 8'b0011_0011;
              4'h1: data = 8'b0000_0100;
              4'h2: data = 8'b0100_0010;
              4'h3: data = 8'b1001_0001;
              4'h4: data = 8'b1100_0000;
              4'h5: data = 8'b1011_1111;
              default: data = 8'b0000_0000;
            endcase
          end
        endmodule
      `,
    };

    const res = importVerilogFilesToCircuits([...files, customRom], { topModuleName: 'td4_cpu' });
    const proj = makeProj(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();
    const inZero = fromInt(0, 4);

    // Active-low async reset pulse
    evalCircuit(proj, res.topCircuitId, seq, {
      clk_in: fromInt(0, 1),
      rst_n: fromInt(0, 1),
      IN_port: inZero,
    });
    evalCircuit(proj, res.topCircuitId, seq, {
      clk_in: fromInt(0, 1),
      rst_n: fromInt(1, 1),
      IN_port: inZero,
    });

    const tick = () => {
      evalCircuit(proj, res.topCircuitId, seq, {
        clk_in: fromInt(1, 1),
        rst_n: fromInt(1, 1),
        IN_port: inZero,
      });
      return evalCircuit(proj, res.topCircuitId, seq, {
        clk_in: fromInt(0, 1),
        rst_n: fromInt(1, 1),
        IN_port: inZero,
      });
    };

    // Execute 4 instructions: MOV A,3 -> ADD A,4 -> MOV B,A+2 -> OUT B+1
    tick(); // addr 0: A <= 3, PC <= 1
    tick(); // addr 1: A <= 7, PC <= 2
    tick(); // addr 2: B <= 9, PC <= 3
    const afterOut = tick(); // addr 3: OUT_port <= 10, PC <= 4 (HALT)
    expect(toUnsignedInt(afterOut.OUT_port)).toBe(10);

    // Extra clock pulses after HALT must keep OUT_port frozen at 10 (never reaching addr 5)
    tick();
    const afterHalt = tick();
    expect(toUnsignedInt(afterHalt.OUT_port)).toBe(10);
  });

  it('parses, validates, and synthesizes previously uncovered real-world fixtures (atan_cordic.v & tb_cic_decimator.sv)', () => {
    const atanPath = join(process.cwd(), 'docs/test_hdl/fm_ip/atan_cordic.v');
    if (existsSync(atanPath)) {
      const src = readFileSync(atanPath, 'utf-8');
      const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
      expect(errs, `atan_cordic.v diagnostics: ${JSON.stringify(errs)}`).toEqual([]);
      const res = importVerilogToCircuits(src);
      expect(res.circuits.length).toBeGreaterThanOrEqual(1);
      const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
      expect(top.gates.length).toBeGreaterThan(5);
    }

    const tbPath = join(process.cwd(), 'docs/test_hdl/fm_hdl/tb_cic_decimator.sv');
    if (existsSync(tbPath)) {
      const src = readFileSync(tbPath, 'utf-8');
      const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
      expect(errs, `tb_cic_decimator.sv diagnostics: ${JSON.stringify(errs)}`).toEqual([]);
      const res = importVerilogToCircuits(src);
      expect(res.circuits.length).toBeGreaterThanOrEqual(1);
    }
  });
});
