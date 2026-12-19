import { describe, expect, it } from 'vitest';
import {
  importVerilogFilesToCircuits,
  importVerilogToCircuits,
  inspectHdlSourceFile,
} from '../src/core/hdl';
import { findSynthesisIgnoredLines } from '../src/core/hdlDiagnostics';
import { toUnsignedInt } from '../src/core/logic4';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import type { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuits: CircuitDocument[], topId?: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  const active = topId ?? circuits[0].id;
  return {
    version: 1,
    name: 'DigitalPortFeaturesTest',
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
    },
  };
}

function setPortValue(circuit: CircuitDocument, label: string, value: string): void {
  const gate = circuit.gates.find(
    (g) => (g.type === 'MODULE_IN' || g.type === 'MODULE_INOUT') && g.label === label,
  );
  if (!gate) {
    const names = circuit.gates
      .filter((g) => g.type === 'MODULE_IN' || g.type === 'MODULE_INOUT')
      .map((g) => g.label);
    throw new Error(
      `Input port "${label}" not found in ${circuit.name} (have: ${names.join(', ')})`,
    );
  }
  gate.props.value = value;
}

function readPortValue(
  circuit: CircuitDocument,
  snap: ReturnType<typeof simulateCircuit>,
  label: string,
) {
  const gate = circuit.gates.find(
    (g) => (g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT') && g.label === label,
  );
  if (!gate) {
    const names = circuit.gates
      .filter((g) => g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT')
      .map((g) => g.label);
    throw new Error(
      `Output port "${label}" not found in ${circuit.name} (have: ${names.join(', ')})`,
    );
  }
  const pinId = gate.type === 'MODULE_INOUT' ? 'io' : 'in';
  return snap.pinValues[`${gate.id}:${pinId}`];
}

describe('1. Preprocessor (`define fn macros, `ifdef/`elsif/`else/`endif, `undef, `include)', () => {
  it('expands function-like macros, backslash line continuations, `ifdef/`elsif/`else/`endif, and `undef', () => {
    const src = `
\`define USE_ADD
\`define ADD_BIAS(x, b) \\
  ((x) + (b))

module macro_alu (
  input  logic [3:0] a,
  input  logic [3:0] b,
  output logic [3:0] y,
  output logic [3:0] z
);
\`ifdef USE_SUB
  assign y = a - b;
\`elsif USE_ADD
  assign y = \`ADD_BIAS(a, b);
\`else
  assign y = a ^ b;
\`endif

\`undef USE_ADD
\`ifndef USE_ADD
  assign z = a & b;
\`else
  assign z = a | b;
\`endif
endmodule
`;
    const res = importVerilogToCircuits(src);
    expect(res.circuits).toHaveLength(1);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'a', '0x5');
    setPortValue(circ, 'b', '0x3');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(8);
    expect(toUnsignedInt(readPortValue(circ, snap, 'z'))).toBe(1);
  });

  it('resolves multi-file `include headers with function macros and conditional compilation', () => {
    const header = `
\`ifndef DEFS_SVH
\`define DEFS_SVH
\`define DATA_W 4
\`define MASK_LOW(v) ((v) & 4'h3)
\`endif
`;
    const top = `
\`include "defs.svh"
module inc_top (
  input  logic [\`DATA_W-1:0] d,
  output logic [\`DATA_W-1:0] q
);
  assign q = \`MASK_LOW(d);
endmodule
`;
    const res = importVerilogFilesToCircuits([
      { name: 'defs.svh', content: header },
      { name: 'inc_top.sv', content: top },
    ]);
    const topCirc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    setPortValue(topCirc, 'd', '0xE');
    const snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'q'))).toBe(2);
  });
});

describe('2. Structural generate ... endgenerate & genvar', () => {
  it('unrolls generate for-loop with submodule instantiations (4-bit ripple carry adder)', () => {
    const src = `
module full_adder (
  input  logic a,
  input  logic b,
  input  logic cin,
  output logic sum,
  output logic cout
);
  assign sum = a ^ b ^ cin;
  assign cout = (a & b) | (b & cin) | (a & cin);
endmodule

module ripple_adder #(parameter int N = 4) (
  input  logic [N-1:0] a,
  input  logic [N-1:0] b,
  input  logic         cin,
  output logic [N-1:0] sum,
  output logic         cout
);
  logic [N:0] c;
  assign c[0] = cin;
  genvar i;
  generate
    for (i = 0; i < N; i = i + 1) begin : gen_fa
      full_adder u_fa (
        .a(a[i]),
        .b(b[i]),
        .cin(c[i]),
        .sum(sum[i]),
        .cout(c[i+1])
      );
    end
  endgenerate
  assign cout = c[N];
endmodule
`;
    const res = importVerilogToCircuits(src);
    const topCirc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(topCirc.name).toBe('ripple_adder');
    // Should contain 4 full_adder subcircuit instances
    const subInsts = topCirc.gates.filter((g) => g.type === 'SUBCIRCUIT');
    expect(subInsts.length).toBe(4);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // 7 + 6 + 1 = 14 (sum=14, cout=0)
    setPortValue(topCirc, 'a', '0x7');
    setPortValue(topCirc, 'b', '0x6');
    setPortValue(topCirc, 'cin', '1');
    let snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'sum'))).toBe(14);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'cout'))).toBe(0);

    // 11 + 9 + 0 = 20 (sum=4, cout=1)
    setPortValue(topCirc, 'a', '0xB');
    setPortValue(topCirc, 'b', '0x9');
    setPortValue(topCirc, 'cin', '0');
    snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'sum'))).toBe(4);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'cout'))).toBe(1);
  });

  it('evaluates generate if / else if / else and generate case at elaboration time', () => {
    const src = `
module gen_sel #(parameter int MODE = 2, parameter int OP = 1) (
  input  logic [3:0] a,
  input  logic [3:0] b,
  output logic [3:0] y,
  output logic [3:0] z
);
  generate
    if (MODE == 1) begin : m1
      assign y = a & b;
    end else if (MODE == 2) begin : m2
      assign y = a + b;
    end else begin : m3
      assign y = a ^ b;
    end

    case (OP)
      0: assign z = a;
      1: assign z = ~a;
      default: assign z = b;
    endcase
  endgenerate
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'a', '0x5');
    setPortValue(circ, 'b', '0x4');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(9);
    expect(toUnsignedInt(readPortValue(circ, snap, 'z'))).toBe(0xa);
  });
});

describe('3. Pure Combinational function ... endfunction Inlining', () => {
  it('inlines pure combinational module functions with local vars, if/else, and return', () => {
    const src = `
module fn_clamp (
  input  logic [3:0] x,
  input  logic [3:0] max_v,
  output logic [3:0] y,
  output logic       par
);
  function automatic logic [3:0] clamp4(input logic [3:0] val, input logic [3:0] lim);
    logic [3:0] res;
    if (val > lim)
      res = lim;
    else
      res = val;
    return res;
  endfunction

  function automatic logic parity4(input logic [3:0] v);
    parity4 = v[0] ^ v[1] ^ v[2] ^ v[3];
  endfunction

  assign y = clamp4(x, max_v);
  always_comb begin
    par = parity4(y);
  end
endmodule
`;
    const res = importVerilogToCircuits(src);
    expect(res.warnings.filter((w) => w.includes('未対応'))).toHaveLength(0);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    // x=12 > max_v=9 -> y=9 (4'b1001, parity=0)
    setPortValue(circ, 'x', '0xC');
    setPortValue(circ, 'max_v', '0x9');
    let snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(9);
    expect(toUnsignedInt(readPortValue(circ, snap, 'par'))).toBe(0);

    // x=7 <= max_v=9 -> y=7 (4'b0111, parity=1)
    setPortValue(circ, 'x', '0x7');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(7);
    expect(toUnsignedInt(readPortValue(circ, snap, 'par'))).toBe(1);

    // Diagnostics should NOT flag pure combinational functions as ignored!
    const ignored = findSynthesisIgnoredLines(src);
    expect(ignored.some((item) => item.reason.includes('function'))).toBe(false);
  });

  it('supports package-level pure functions in both expressions and constant localparams', () => {
    const pkg = `
package math_pkg;
  function automatic int double_plus_one(input int n);
    return (n * 2) + 1;
  endfunction
  function automatic logic [3:0] swap_nib2(input logic [3:0] x);
    return {x[1:0], x[3:2]};
  endfunction
endpackage
`;
    const mod = `
module pkg_fn_mod (
  input  logic [3:0] a,
  output logic [3:0] y
);
  import math_pkg::*;
  localparam int BIAS = double_plus_one(2); // 5
  assign y = swap_nib2(a) ^ BIAS[3:0];
endmodule
`;
    const res = importVerilogFilesToCircuits([
      { name: 'math_pkg.sv', content: pkg },
      { name: 'pkg_fn_mod.sv', content: mod },
    ]);
    const circ = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // a = 4'b1001 -> swap_nib2 = 4'b0110 (6) -> 6 ^ 5 = 3
    setPortValue(circ, 'a', '0x9');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(3);
  });
});

describe('4. interface ... endinterface & modport Synthesis', () => {
  it('synthesizes parameterized interface with master/slave modports across modules and simulates end-to-end', () => {
    const ifSrc = `
interface stream_if #(parameter int W = 4);
  logic         valid;
  logic         ready;
  logic [W-1:0] data;

  modport master (
    output valid,
    output data,
    input  ready
  );

  modport slave (
    input  valid,
    input  data,
    output ready
  );
endinterface
`;
    const topSrc = `
module producer (
  input  logic [3:0] in_d,
  input  logic       in_v,
  output logic       out_r,
  stream_if.master   m_bus
);
  assign m_bus.valid = in_v;
  assign m_bus.data  = in_d ^ 4'h5;
  assign out_r       = m_bus.ready;
endmodule

module consumer (
  stream_if.slave    s_bus,
  input  logic       en,
  output logic [3:0] out_d
);
  assign s_bus.ready = en;
  assign out_d       = s_bus.valid ? s_bus.data : 4'h0;
endmodule

module sys_top (
  input  logic [3:0] in_d,
  input  logic       in_v,
  input  logic       en,
  output logic       out_r,
  output logic [3:0] out_d
);
  stream_if #(.W(4)) link_if ();
  producer u_prod (
    .in_d(in_d),
    .in_v(in_v),
    .out_r(out_r),
    .m_bus(link_if)
  );
  consumer u_cons (
    .s_bus(link_if),
    .en(en),
    .out_d(out_d)
  );
endmodule
`;
    const res = importVerilogFilesToCircuits([
      { name: 'stream_if.sv', content: ifSrc },
      { name: 'sys_top.sv', content: topSrc },
    ]);
    const topCirc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(topCirc.name).toBe('sys_top');
    const prodCirc = res.circuits.find((c) => c.name === 'producer')!;
    expect(prodCirc.gates.some((g) => g.type === 'MODULE_OUT' && g.label === 'm_bus.data')).toBe(
      true,
    );
    expect(prodCirc.gates.some((g) => g.type === 'MODULE_IN' && g.label === 'm_bus.ready')).toBe(
      true,
    );

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    setPortValue(topCirc, 'in_d', '0xA');
    setPortValue(topCirc, 'in_v', '1');
    setPortValue(topCirc, 'en', '1');
    let snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'out_d'))).toBe(0xf); // 0xA ^ 0x5
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'out_r'))).toBe(1);

    setPortValue(topCirc, 'in_v', '0');
    setPortValue(topCirc, 'en', '0');
    snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'out_d'))).toBe(0);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'out_r'))).toBe(0);
  });
});

describe('5. inside Set Membership Operator', () => {
  it("synthesizes value items, inclusive ranges [lo:hi], and wildcard patterns 4'b11??", () => {
    const src = `
module inside_dec (
  input  logic [3:0] x,
  output logic       hit
);
  assign hit = x inside {4'd1, [4'd4:4'd6], 4'b11??};
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();
    const expected = new Set([1, 4, 5, 6, 12, 13, 14, 15]);

    for (let v = 0; v < 16; v++) {
      setPortValue(circ, 'x', String(v));
      const snap = simulateCircuit(circ, proj, seq);
      expect(toUnsignedInt(readPortValue(circ, snap, 'hit'))).toBe(expected.has(v) ? 1 : 0);
    }
  });

  it('supports inside operator inside always_comb with typedef enum states', () => {
    const src = `
typedef enum logic [1:0] {
  S_IDLE = 2'd0,
  S_RUN  = 2'd1,
  S_WAIT = 2'd2,
  S_DONE = 2'd3
} fsm_t;

module enum_inside (
  input  fsm_t st,
  output logic active
);
  always_comb begin
    if (st inside {S_RUN, S_WAIT})
      active = 1'b1;
    else
      active = 1'b0;
  end
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    for (const [val, exp] of [
      [0, 0],
      [1, 1],
      [2, 1],
      [3, 0],
    ]) {
      setPortValue(circ, 'st', String(val));
      const snap = simulateCircuit(circ, proj, seq);
      expect(toUnsignedInt(readPortValue(circ, snap, 'active'))).toBe(exp);
    }
  });
});

describe('6. Wildcard Implicit Port Connection (.*)', () => {
  it('connects matching local signals via .* alongside explicit overrides', () => {
    const src = `
module add_unit (
  input  logic [3:0] a,
  input  logic [3:0] b,
  output logic [3:0] y
);
  assign y = a + b;
endmodule

module wildcard_top (
  input  logic [3:0] a,
  input  logic [3:0] b,
  output logic [3:0] sum_out
);
  add_unit u_add (
    .y(sum_out),
    .*
  );
endmodule
`;
    const res = importVerilogToCircuits(src);
    const topCirc = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    setPortValue(topCirc, 'a', '0x6');
    setPortValue(topCirc, 'b', '0x7');
    const snap = simulateCircuit(topCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(topCirc, snap, 'sum_out'))).toBe(13);
  });
});

describe('7. $bits(...) Static Constant Evaluation', () => {
  it('evaluates $bits on typedef structs, declared signals, and expressions', () => {
    const src = `
typedef struct packed {
  logic [2:0] tag;
  logic [4:0] payload;
} my_pkt_t;

module bits_test (
  input  logic [3:0] a,
  output logic [$bits(a)-1:0] y,
  output logic [3:0] pkt_w
);
  localparam int PKT_W = $bits(my_pkt_t);
  assign y = a;
  assign pkt_w = PKT_W[3:0];
endmodule
`;
    const res = importVerilogToCircuits(src);
    const circ = res.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'a', '0xB');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y'))).toBe(0xb);
    expect(toUnsignedInt(readPortValue(circ, snap, 'pkt_w'))).toBe(8);
  });
});

describe('8. $readmemh / $readmemb ROM Initialization', () => {
  it('accepts .hex/.mem files and initializes synthesized ROM via $readmemh and $readmemb', () => {
    const hexFile = {
      name: 'lut.hex',
      content: `
// Lookup table with address jump
A1
0F // addr 1
@3
55_
`,
    };
    expect(inspectHdlSourceFile(hexFile).valid).toBe(true);

    const binFile = {
      name: 'flags.mem',
      content: `
0001
0010
0100
`,
    };
    expect(inspectHdlSourceFile(binFile).valid).toBe(true);

    const romSrc = `
module mem_rom_top (
  input  logic [1:0] addr,
  output logic [7:0] hex_out,
  output logic [3:0] bin_out
);
  logic [7:0] hex_mem [0:3];
  logic [3:0] bin_mem [0:3];

  initial begin
    $readmemh("lut.hex", hex_mem);
    $readmemb("flags.mem", bin_mem, 1, 3);
  end

  assign hex_out = hex_mem[addr];
  assign bin_out = bin_mem[addr];
endmodule
`;
    const res = importVerilogFilesToCircuits([
      hexFile,
      binFile,
      { name: 'mem_rom_top.sv', content: romSrc },
    ]);
    const circ = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const roms = circ.gates.filter((g) => g.type === 'ROM');
    expect(roms.length).toBe(2);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    const expectedHex = [0xa1, 0x0f, 0x00, 0x55];
    const expectedBin = [0x0, 0x1, 0x2, 0x4];
    for (let a = 0; a < 4; a++) {
      setPortValue(circ, 'addr', String(a));
      const snap = simulateCircuit(circ, proj, seq);
      expect(toUnsignedInt(readPortValue(circ, snap, 'hex_out'))).toBe(expectedHex[a]);
      expect(toUnsignedInt(readPortValue(circ, snap, 'bin_out'))).toBe(expectedBin[a]);
    }

    // Diagnostics: initial block with $readmemh/$readmemb must NOT be marked ignored
    const ignored = findSynthesisIgnoredLines(romSrc);
    expect(ignored.some((item) => item.reason.includes('initial'))).toBe(false);
  });

  it('still flags non-synthesizable functions containing $display as ignored in diagnostics', () => {
    const src = `
module dbg_fn (input logic a, output logic y);
  function void log_it(input logic v);
    $display("v=%b", v);
  endfunction
  assign y = a;
endmodule
`;
    const ignored = findSynthesisIgnoredLines(src);
    expect(ignored.some((item) => item.reason.includes('function'))).toBe(true);
  });
});
