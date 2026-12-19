import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  importVerilogFilesToCircuits,
  importVerilogToCircuits,
  listNonModuleProjectFiles,
} from '../src/core/hdl';
import { findSynthesisIgnoredLines, validateHdlSource } from '../src/core/hdlDiagnostics';
import { toUnsignedInt } from '../src/core/logic4';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import type { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuits: CircuitDocument[], topId?: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  const active = topId ?? circuits[0].id;
  return {
    version: 1,
    name: 'AccMultifileTest',
    activeCircuitId: active,
    openTabIds: circuits.map((c) => c.id),
    circuits: map,
    settings: {
      gridSize: 20,
      routeMode: 'grid',
      simMode: 'realtime',
      clockHz: 1,
      clockRunning: false,
      globalSubcircuitDisplay: 'instance',
      showNetLabels: true,
      showPinNames: true,
    },
  };
}

function setPort(circuit: CircuitDocument, label: string, value: string): void {
  const gate = circuit.gates.find(
    (g) => (g.type === 'MODULE_IN' || g.type === 'MODULE_INOUT') && g.label === label,
  );
  if (!gate) {
    const have = circuit.gates
      .filter((g) => g.type === 'MODULE_IN' || g.type === 'MODULE_INOUT')
      .map((g) => `${g.label}(${g.props.bitWidth ?? 1})`);
    throw new Error(`Input "${label}" not found in ${circuit.name} (have: ${have.join(', ')})`);
  }
  gate.props.value = value;
}

function readPort(
  circuit: CircuitDocument,
  snap: ReturnType<typeof simulateCircuit>,
  label: string,
): number | null {
  const gate = circuit.gates.find(
    (g) => (g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT') && g.label === label,
  );
  if (!gate) {
    const have = circuit.gates
      .filter((g) => g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT')
      .map((g) => `${g.label}(${g.props.bitWidth ?? 1})`);
    throw new Error(`Output "${label}" not found in ${circuit.name} (have: ${have.join(', ')})`);
  }
  const pinId = gate.type === 'MODULE_INOUT' ? 'io' : 'in';
  return toUnsignedInt(snap.pinValues[`${gate.id}:${pinId}`]);
}

describe('Whitespace-free bit-range declarations (`logic[N:0]`, `wire[N:0]`, `reg[N:0]`)', () => {
  it('synthesizes ports and internal signals declared without spaces before `[hi:lo]`', () => {
    const src = `
module tight_ranges (
  input  logic[7:0]        a,
  input  logic signed[7:0] b,
  output logic[7:0]        y
);
  logic[7:0] tmp;
  wire[3:0]  lo_nib;
  assign lo_nib = a[3:0];
  always_comb begin
    tmp = {b[7:4], lo_nib};
  end
  assign y = tmp;
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPort(circ, 'a', '0x3C');
    setPort(circ, 'b', '0xA5');
    const snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'y')).toBe(0xac);
  });
});

const INLINE_ENUM_SVH = `\`ifndef ENUM_SVH
\`define ENUM_SVH

typedef enum logic[1:0] {
  flag_z = 2'b00,
  flag_n = 2'b01,
  flag_c = 2'b10,
  flag_v = 2'b11
} flag_sel_e;

typedef enum logic {
  l_zero = 1'b0,
  l_ac   = 1'b1
} alu_l_sel_e;

typedef enum logic[1:0] {
  r_zero = 2'b00,
  r_imm  = 2'b01,
  r_ram  = 2'b10,
  r_com  = 2'b11
} alu_r_sel_e;

typedef enum logic {
  alu_add = 1'b0,
  alu_sub = 1'b1
} alu_op_e;

typedef struct packed {
  logic zero;
  logic negative;
  logic carry;
  logic overflow;
} flag_s;

typedef struct packed {
  logic ac_write;
  logic ram_write;
  logic com_write;
  logic pc_write;
  alu_l_sel_e alu_l_sel;
  alu_r_sel_e alu_r_sel;
  alu_op_e    alu_op;
  logic hlt;
} ctrl_s;

\`endif
`;

const INLINE_DECODER_SV = `\`include "enum.svh"
module decoder(
  input  logic[11:0] inst,
  input  flag_s      flags,
  output ctrl_s      ctrl,
  output logic[5:0]  operand_out
);
  logic [5:0] opcode;
  assign opcode = inst[11:6];
  assign operand_out = inst[5:0];
  logic flag_selected;

  always_comb begin
    ctrl = '0;
    flag_selected = 1'b0;
    case (opcode[5])
      1'b0: begin
        case (opcode[4:3])
          2'b00:   begin end
          2'b01:   ctrl.ac_write  = 1'b1;
          2'b10:   ctrl.ram_write = 1'b1;
          2'b11:   ctrl.com_write = 1'b1;
          default: ;
        endcase
        case (opcode[2:0])
          3'b000: begin ctrl.alu_l_sel = l_ac;   ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_zero; end
          3'b001: begin ctrl.alu_l_sel = l_zero; ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_com;  end
          3'b010: begin ctrl.alu_l_sel = l_zero; ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_imm;  end
          3'b011: begin ctrl.alu_l_sel = l_zero; ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_ram;  end
          3'b100: begin ctrl.alu_l_sel = l_ac;   ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_imm;  end
          3'b101: begin ctrl.alu_l_sel = l_ac;   ctrl.alu_op = alu_add; ctrl.alu_r_sel = r_ram;  end
          3'b110: begin ctrl.alu_l_sel = l_ac;   ctrl.alu_op = alu_sub; ctrl.alu_r_sel = r_imm;  end
          3'b111: begin ctrl.alu_l_sel = l_ac;   ctrl.alu_op = alu_sub; ctrl.alu_r_sel = r_ram;  end
          default: ;
        endcase
      end
      1'b1: begin
        ctrl.alu_l_sel = l_zero;
        ctrl.alu_op    = alu_add;
        case (opcode[0])
          1'b0:    ctrl.alu_r_sel = r_imm;
          1'b1:    ctrl.alu_r_sel = r_ram;
          default: ;
        endcase
        case (opcode[2:1])
          2'b00:   flag_selected = flags.zero;
          2'b01:   flag_selected = flags.negative;
          2'b10:   flag_selected = flags.carry;
          2'b11:   flag_selected = flags.overflow;
          default: ;
        endcase
        ctrl.pc_write = (opcode[4] & opcode[3]) | ((~opcode[4]) & (opcode[3] == flag_selected));
        if (opcode[4:3] == 2'b10) begin
          ctrl.hlt = 1'b1;
        end
      end
      default: ;
    endcase
  end
endmodule
`;

describe("Real-world acc/decoder.sv + acc/enum.svh (typedef struct/enum, nested case, ctrl = '0)", () => {
  const accDir = path.resolve(process.cwd(), 'docs/test_hdl/acc');
  const enumPath = path.join(accDir, 'enum.svh');
  const decPath = path.join(accDir, 'decoder.sv');
  const enumSvh = fs.existsSync(enumPath) ? fs.readFileSync(enumPath, 'utf-8') : INLINE_ENUM_SVH;
  const decoderSv = fs.existsSync(decPath) ? fs.readFileSync(decPath, 'utf-8') : INLINE_DECODER_SV;

  it('synthesizes all ports (including logic[11:0] inst, logic[5:0] operand_out, flag_s, ctrl_s) and simulates all instruction classes accurately', () => {
    const res = importVerilogFilesToCircuits([
      { name: 'enum.svh', content: enumSvh },
      { name: 'decoder.sv', content: decoderSv },
    ]);
    const circ = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(circ.name).toBe('decoder');

    // Verify whitespace-free vector ports exist with correct widths
    const instGate = circ.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'inst');
    const opOutGate = circ.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'operand_out');
    expect(instGate?.props.bitWidth).toBe(12);
    expect(opOutGate?.props.bitWidth).toBe(6);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const setFlags = (z: number, n: number, c: number, v: number) => {
      setPort(circ, 'flags.zero', String(z));
      setPort(circ, 'flags.negative', String(n));
      setPort(circ, 'flags.carry', String(c));
      setPort(circ, 'flags.overflow', String(v));
    };

    // 1. MOV Im: opcode = 6'b001010 (write=AC, op=MOV 0+Imm), operand = 6'b010101 (21)
    setFlags(0, 0, 0, 0);
    setPort(circ, 'inst', String((0b001010 << 6) | 0b010101));
    let snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'operand_out')).toBe(0b010101);
    expect(readPort(circ, snap, 'ctrl.ac_write')).toBe(1);
    expect(readPort(circ, snap, 'ctrl.ram_write')).toBe(0);
    expect(readPort(circ, snap, 'ctrl.com_write')).toBe(0);
    expect(readPort(circ, snap, 'ctrl.pc_write')).toBe(0);
    expect(readPort(circ, snap, 'ctrl.alu_l_sel')).toBe(0); // l_zero
    expect(readPort(circ, snap, 'ctrl.alu_r_sel')).toBe(1); // r_imm
    expect(readPort(circ, snap, 'ctrl.alu_op')).toBe(0); // alu_add
    expect(readPort(circ, snap, 'ctrl.hlt')).toBe(0);

    // 2. SUB [ADDR]: opcode = 6'b001111 (write=AC, op=AC-RAM), operand = 6'b110011
    setPort(circ, 'inst', String((0b001111 << 6) | 0b110011));
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'ctrl.ac_write')).toBe(1);
    expect(readPort(circ, snap, 'ctrl.alu_l_sel')).toBe(1); // l_ac
    expect(readPort(circ, snap, 'ctrl.alu_r_sel')).toBe(2); // r_ram
    expect(readPort(circ, snap, 'ctrl.alu_op')).toBe(1); // alu_sub
    expect(readPort(circ, snap, 'ctrl.hlt')).toBe(0);

    // 3. Conditional JMP Imm on flags.zero == 1: opcode = 6'b101000 (OP[5]=1, OP[4:3]=01, OP[2:1]=00->zero, OP[0]=0->imm)
    setFlags(1, 0, 0, 0);
    setPort(circ, 'inst', String((0b101000 << 6) | 0b000111));
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'ctrl.pc_write')).toBe(1);
    expect(readPort(circ, snap, 'ctrl.alu_l_sel')).toBe(0); // l_zero
    expect(readPort(circ, snap, 'ctrl.alu_r_sel')).toBe(1); // r_imm
    expect(readPort(circ, snap, 'ctrl.ac_write')).toBe(0);
    expect(readPort(circ, snap, 'ctrl.hlt')).toBe(0);

    // Same JMP Imm when flags.zero == 0 -> pc_write == 0
    setFlags(0, 0, 0, 0);
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'ctrl.pc_write')).toBe(0);

    // 4. Unconditional JMP [ADDR]: opcode = 6'b111001 (OP[4:3]=11, OP[0]=1->ram)
    setPort(circ, 'inst', String((0b111001 << 6) | 0b001000));
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'ctrl.pc_write')).toBe(1);
    expect(readPort(circ, snap, 'ctrl.alu_r_sel')).toBe(2); // r_ram
    expect(readPort(circ, snap, 'ctrl.hlt')).toBe(0);

    // 5. HLT: opcode = 6'b110000 (OP[5:3] == 3'b110)
    setPort(circ, 'inst', String((0b110000 << 6) | 0));
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'ctrl.hlt')).toBe(1);
  });

  it('validates decoder.sv + enum.svh with companion context without false errors or warnings', () => {
    const enumDiags = validateHdlSource(enumSvh, [decoderSv]);
    expect(enumDiags).toHaveLength(0);

    const decDiags = validateHdlSource(decoderSv, [enumSvh]);
    expect(decDiags.filter((d) => d.severity === 'error')).toHaveLength(0);
    expect(decDiags.filter((d) => d.severity === 'warning')).toHaveLength(0);

    // Cross-file enum constant used in top-level `assign` must NOT trigger undeclared warning when companion header is supplied
    const useEnumInAssign = `
\`include "enum.svh"
module use_enum (output alu_l_sel_e sel);
  assign sel = l_ac;
endmodule
`;
    const withoutCompanion = validateHdlSource(useEnumInAssign);
    expect(withoutCompanion.some((d) => d.message.includes('l_ac'))).toBe(true);

    const withCompanion = validateHdlSource(useEnumInAssign, [enumSvh]);
    expect(withCompanion).toHaveLength(0);
  });
});

describe('Body-declared typedef enum & struct variables with procedural whole-struct assignments', () => {
  it('synthesizes local enum and struct variables initialized via fill literal and copied in always_comb', () => {
    const src = `
typedef enum logic[1:0] {
  OP_NOP = 2'b00,
  OP_SET = 2'b01,
  OP_ALL = 2'b10
} my_op_e;

typedef struct packed {
  logic       en;
  logic[2:0]  val;
} pkt_s;

module local_struct_enum (
  input  my_op_e op_in,
  input  logic[2:0] d,
  output pkt_s   out_pkt
);
  my_op_e cur_op;
  pkt_s   tmp;
  assign cur_op = op_in;

  always_comb begin
    tmp = '0;
    case (cur_op)
      OP_SET: begin
        tmp.en  = 1'b1;
        tmp.val = d;
      end
      OP_ALL: begin
        tmp = '1;
      end
      default: ;
    endcase
    out_pkt = tmp;
  end
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPort(circ, 'd', '5');

    // OP_NOP -> '0
    setPort(circ, 'op_in', '0');
    let snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'out_pkt.en')).toBe(0);
    expect(readPort(circ, snap, 'out_pkt.val')).toBe(0);

    // OP_SET -> en=1, val=5
    setPort(circ, 'op_in', '1');
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'out_pkt.en')).toBe(1);
    expect(readPort(circ, snap, 'out_pkt.val')).toBe(5);

    // OP_ALL -> '1 -> en=1, val=7
    setPort(circ, 'op_in', '2');
    snap = simulateCircuit(circ, proj, seq);
    expect(readPort(circ, snap, 'out_pkt.en')).toBe(1);
    expect(readPort(circ, snap, 'out_pkt.val')).toBe(7);
  });
});

describe('Non-module project file classification & package import diagnostics', () => {
  it('lists package, interface, header (.svh), and memory data (.hex) files separately from module files', () => {
    const files = [
      {
        name: 'top.sv',
        content: 'module top(input logic a, output logic y); assign y = a; endmodule',
      },
      { name: 'enum.svh', content: '`ifndef E\n`define E\ntypedef enum logic {A, B} e_t;\n`endif' },
      { name: 'math_pkg.sv', content: 'package math_pkg; localparam int W = 8; endpackage' },
      { name: 'bus_if.sv', content: 'interface bus_if; logic valid; endinterface' },
      { name: 'rom.hex', content: '01\n02\n03\n' },
    ];
    const nonMods = listNonModuleProjectFiles(files);
    expect(nonMods.map((f) => ({ name: f.fileName, kind: f.kind, index: f.fileIndex }))).toEqual([
      { name: 'enum.svh', kind: 'hdr', index: 1 },
      { name: 'math_pkg.sv', kind: 'pkg', index: 2 },
      { name: 'bus_if.sv', kind: 'if', index: 3 },
      { name: 'rom.hex', kind: 'mem', index: 4 },
    ]);
  });

  it('does not highlight SystemVerilog package `import pkg::*;` as an ignored line, while keeping DPI imports ignored', () => {
    const src = `
module use_pkg (input logic a, output logic y);
  import fir_coeff_pkg::*;
  import "DPI-C" function void dbg_c();
  assign y = a;
endmodule
`;
    const ignored = findSynthesisIgnoredLines(src);
    expect(ignored.some((x) => x.line === 3)).toBe(false);
    expect(ignored.some((x) => x.line === 4)).toBe(true);
  });
});
