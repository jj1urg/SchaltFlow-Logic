import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  exportVerilog,
  importVerilogFilesToCircuits,
  importVerilogToCircuits,
  inspectHdlSourceFile,
} from '../src/core/hdl';
import { validateHdlSource } from '../src/core/hdlDiagnostics';
import { BIT_X, BIT_Z, fromLiteral, toUnsignedInt } from '../src/core/logic4';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import type { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuits: CircuitDocument[], topId?: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  const active = topId ?? circuits[0].id;
  return {
    version: 1,
    name: 'SVExtTest',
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
  if (!gate) throw new Error(`Port ${label} not found in ${circuit.name}`);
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
  if (!gate) throw new Error(`Output/Inout port ${label} not found in ${circuit.name}`);
  const pinId = gate.type === 'MODULE_INOUT' ? 'io' : 'in';
  return snap.pinValues[`${gate.id}:${pinId}`];
}

describe('Bidirectional inout Port & Split-Driver Simulation', () => {
  it('synthesizes inout transceiver module, simulates both directions without echo-back, detects conflict, and exports inout Verilog', () => {
    const src = `
module bus_node (
  input  logic       oe,
  input  logic [3:0] tx,
  output logic [3:0] rx,
  inout  logic [3:0] dq
);
  assign dq = oe ? tx : 4'bz;
  assign rx = dq;
endmodule
`;
    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const nodeCirc = imported.circuits[0];

    const inoutGate = nodeCirc.gates.find((g) => g.type === 'MODULE_INOUT' && g.label === 'dq');
    expect(inoutGate).toBeDefined();
    expect(inoutGate?.props.bitWidth).toBe(4);

    const proj = makeProject([nodeCirc]);
    const seq = createEmptySequentialState();

    // 1. External drives dq = 0xA, internal oe = 0 -> rx reads 0xA
    setPortValue(nodeCirc, 'oe', '0');
    setPortValue(nodeCirc, 'tx', '0x5');
    setPortValue(nodeCirc, 'dq', '0xA');
    let snap = simulateCircuit(nodeCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(nodeCirc, snap, 'rx'))).toBe(0xa);

    // 2. External releases dq = Z -> rx immediately returns to Z (no echo-back)
    setPortValue(nodeCirc, 'dq', 'ZZZZ');
    snap = simulateCircuit(nodeCirc, proj, seq);
    expect(readPortValue(nodeCirc, snap, 'rx').bits.every((b) => b === BIT_Z)).toBe(true);

    // 3. Internal drives tx = 0x5 with oe = 1 while external is Z -> dq and rx both become 0x5
    setPortValue(nodeCirc, 'oe', '1');
    snap = simulateCircuit(nodeCirc, proj, seq);
    expect(toUnsignedInt(readPortValue(nodeCirc, snap, 'dq'))).toBe(0x5);
    expect(toUnsignedInt(readPortValue(nodeCirc, snap, 'rx'))).toBe(0x5);

    // 4. Bus contention: external drives 0xF while internal drives 0x0 -> X conflict
    setPortValue(nodeCirc, 'tx', '0x0');
    setPortValue(nodeCirc, 'dq', '0xF');
    snap = simulateCircuit(nodeCirc, proj, seq);
    const dqVal = readPortValue(nodeCirc, snap, 'dq');
    expect(dqVal.bits.every((b) => b === BIT_X)).toBe(true);
    expect(snap.pinXCauses?.[`${inoutGate!.id}:io`]).toBe('conflict');

    // 5. Verilog export preserves `inout` port declaration
    const verilog = exportVerilog(proj, nodeCirc.id);
    expect(verilog).toMatch(/\binout\s+wire\s+\[3:0\]\s+dq\b/);
  });

  it('simulates two subcircuit instances communicating bidirectionally across a shared inout bus without echo-back', () => {
    const src = `
module bus_node (
  input  logic       oe,
  input  logic [3:0] tx,
  output logic [3:0] rx,
  inout  logic [3:0] dq
);
  assign dq = oe ? tx : 4'bz;
  assign rx = dq;
endmodule

module dual_bus_top (
  input  logic       oe_a,
  input  logic [3:0] tx_a,
  output logic [3:0] rx_a,
  input  logic       oe_b,
  input  logic [3:0] tx_b,
  output logic [3:0] rx_b
);
  wire [3:0] shared_bus;
  bus_node u_a (.oe(oe_a), .tx(tx_a), .rx(rx_a), .dq(shared_bus));
  bus_node u_b (.oe(oe_b), .tx(tx_b), .rx(rx_b), .dq(shared_bus));
endmodule
`;
    const imported = importVerilogToCircuits(src);
    const top = imported.circuits.find((c) => c.name === 'dual_bus_top')!;
    expect(top).toBeDefined();
    const proj = makeProject(imported.circuits, top.id);
    const seq = createEmptySequentialState();

    // Direction A -> B: A drives 0xC, B listens
    setPortValue(top, 'oe_a', '1');
    setPortValue(top, 'tx_a', '0xC');
    setPortValue(top, 'oe_b', '0');
    setPortValue(top, 'tx_b', '0x3');
    let snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'rx_b'))).toBe(0xc);
    expect(toUnsignedInt(readPortValue(top, snap, 'rx_a'))).toBe(0xc);

    // Direction B -> A: A releases, B drives 0x3 (must NOT latch previous 0xC!)
    setPortValue(top, 'oe_a', '0');
    setPortValue(top, 'oe_b', '1');
    snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'rx_a'))).toBe(0x3);
    expect(toUnsignedInt(readPortValue(top, snap, 'rx_b'))).toBe(0x3);

    // Both release -> bus returns to Z
    setPortValue(top, 'oe_b', '0');
    snap = simulateCircuit(top, proj, seq);
    expect(readPortValue(top, snap, 'rx_a').bits.every((b) => b === BIT_Z)).toBe(true);
    expect(readPortValue(top, snap, 'rx_b').bits.every((b) => b === BIT_Z)).toBe(true);

    // Both drive conflicting values (0xF vs 0x0) -> X
    setPortValue(top, 'oe_a', '1');
    setPortValue(top, 'tx_a', '0xF');
    setPortValue(top, 'oe_b', '1');
    setPortValue(top, 'tx_b', '0x0');
    snap = simulateCircuit(top, proj, seq);
    expect(readPortValue(top, snap, 'rx_a')).toEqual(fromLiteral('XXXX', 4));
    expect(readPortValue(top, snap, 'rx_b')).toEqual(fromLiteral('XXXX', 4));
  });
});

describe('Packed & Unpacked Array Module Ports', () => {
  it('expands packed array ports into numbered multi-bit ports, supports for-loops, dynamic indexing, and flat vector packing', () => {
    const src = `
module packed_vec_demo (
  input  logic [3:0][3:0] a,
  input  logic [1:0]      sel,
  output logic [3:0][3:0] y,
  output logic [3:0]      picked,
  output logic [15:0]     flat
);
  always_comb begin
    for (int i = 0; i < 4; i++) begin
      y[i] = a[i] ^ 4'hF;
    end
  end
  assign picked = a[sel];
  assign flat = a;
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const circ = imported.circuits[0];

    const inLabels = circ.gates
      .filter((g) => g.type === 'MODULE_IN')
      .map((g) => `${g.label}:${g.props.bitWidth}`);
    expect(inLabels).toEqual(['a[0]:4', 'a[1]:4', 'a[2]:4', 'a[3]:4', 'sel:2']);

    const outLabels = circ.gates
      .filter((g) => g.type === 'MODULE_OUT')
      .map((g) => `${g.label}:${g.props.bitWidth}`);
    expect(outLabels).toEqual(['y[0]:4', 'y[1]:4', 'y[2]:4', 'y[3]:4', 'picked:4', 'flat:16']);

    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();
    setPortValue(circ, 'a[0]', '0x1');
    setPortValue(circ, 'a[1]', '0x2');
    setPortValue(circ, 'a[2]', '0xA');
    setPortValue(circ, 'a[3]', '0xD');
    setPortValue(circ, 'sel', '2');

    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y[0]'))).toBe(0xe);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y[1]'))).toBe(0xd);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y[2]'))).toBe(0x5);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y[3]'))).toBe(0x2);
    expect(toUnsignedInt(readPortValue(circ, snap, 'picked'))).toBe(0xa);
    // Packed [3:0][3:0]: a[3] is MSB [15:12], a[0] is LSB [3:0] -> 0xDA21
    expect(toUnsignedInt(readPortValue(circ, snap, 'flat'))).toBe(0xda21);
  });

  it('expands unpacked array ports ([0:3] and SV [4]) and connects them across submodule instantiation', () => {
    const src = `
module arr_rot (
  input  logic [3:0] in_arr [0:3],
  output logic [3:0] out_arr [4]
);
  assign out_arr[0] = in_arr[3];
  assign out_arr[1] = in_arr[0];
  assign out_arr[2] = in_arr[1];
  assign out_arr[3] = in_arr[2];
endmodule

module arr_top (
  input  logic [3:0] src_arr [4],
  output logic [3:0] dst_arr [4]
);
  arr_rot u0 (.in_arr(src_arr), .out_arr(dst_arr));
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    const top = imported.circuits.find((c) => c.name === 'arr_top')!;
    expect(top).toBeDefined();

    const proj = makeProject(imported.circuits, top.id);
    const seq = createEmptySequentialState();
    setPortValue(top, 'src_arr[0]', '0x1');
    setPortValue(top, 'src_arr[1]', '0x2');
    setPortValue(top, 'src_arr[2]', '0x3');
    setPortValue(top, 'src_arr[3]', '0x9');

    const snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'dst_arr[0]'))).toBe(0x9);
    expect(toUnsignedInt(readPortValue(top, snap, 'dst_arr[1]'))).toBe(0x1);
    expect(toUnsignedInt(readPortValue(top, snap, 'dst_arr[2]'))).toBe(0x2);
    expect(toUnsignedInt(readPortValue(top, snap, 'dst_arr[3]'))).toBe(0x3);
  });
});

describe('SystemVerilog enum & struct Synthesis', () => {
  it('synthesizes typedef enum FSM ports, case/equality comparisons, and sequential state transitions', () => {
    const src = `
typedef enum logic [1:0] {
  IDLE = 2'd0,
  RUN  = 2'd1,
  DONE = 2'd2
} state_t;

module fsm_enum_demo (
  input  logic   clk,
  input  logic   rst,
  input  logic   go,
  output state_t st,
  output logic   busy
);
  state_t next_st;
  always_comb begin
    case (st)
      IDLE:    next_st = go ? RUN : IDLE;
      RUN:     next_st = DONE;
      DONE:    next_st = IDLE;
      default: next_st = IDLE;
    endcase
  end
  always_ff @(posedge clk or posedge rst) begin
    if (rst) st <= IDLE;
    else     st <= next_st;
  end
  assign busy = (st == RUN);
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const circ = imported.circuits[0];

    const stPort = circ.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'st');
    expect(stPort).toBeDefined();
    expect(stPort?.props.bitWidth).toBe(2);

    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    // Reset -> IDLE (0)
    setPortValue(circ, 'rst', '1');
    setPortValue(circ, 'clk', '0');
    setPortValue(circ, 'go', '0');
    let snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'st'))).toBe(0);
    expect(toUnsignedInt(readPortValue(circ, snap, 'busy'))).toBe(0);

    // Release reset, go=1, rising clock -> RUN (1), busy=1
    setPortValue(circ, 'rst', '0');
    setPortValue(circ, 'go', '1');
    simulateCircuit(circ, proj, seq);
    setPortValue(circ, 'clk', '1');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'st'))).toBe(1);
    expect(toUnsignedInt(readPortValue(circ, snap, 'busy'))).toBe(1);

    // Next rising clock -> DONE (2), busy=0
    setPortValue(circ, 'clk', '0');
    simulateCircuit(circ, proj, seq);
    setPortValue(circ, 'clk', '1');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'st'))).toBe(2);
    expect(toUnsignedInt(readPortValue(circ, snap, 'busy'))).toBe(0);
  });

  it('expands struct ports per logic field, supports member access, struct literals, and bundles whole-struct buses with IFACE_BUNDLE', () => {
    const src = `
typedef struct packed {
  logic       valid;
  logic [3:0] data;
} pkt_t;

module pkt_mux_pack (
  input  logic       sel,
  input  pkt_t       a,
  input  pkt_t       b,
  output pkt_t       y,
  output logic [4:0] raw_bus
);
  assign y = sel ? b : a;
  assign raw_bus = y;
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const circ = imported.circuits[0];

    const inLabels = circ.gates
      .filter((g) => g.type === 'MODULE_IN')
      .map((g) => `${g.label}:${g.props.bitWidth}`);
    expect(inLabels).toEqual(['sel:1', 'a.valid:1', 'a.data:4', 'b.valid:1', 'b.data:4']);

    const outLabels = circ.gates
      .filter((g) => g.type === 'MODULE_OUT')
      .map((g) => `${g.label}:${g.props.bitWidth}`);
    expect(outLabels).toEqual(['y.valid:1', 'y.data:4', 'raw_bus:5']);

    // Uses existing IFACE_BUNDLE to pack/unpack whole-struct bus!
    const bundles = circ.gates.filter((g) => g.type === 'IFACE_BUNDLE');
    expect(bundles.length).toBeGreaterThanOrEqual(1);

    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();
    setPortValue(circ, 'a.valid', '1');
    setPortValue(circ, 'a.data', '0xA');
    setPortValue(circ, 'b.valid', '0');
    setPortValue(circ, 'b.data', '0x5');

    // sel=0 -> selects a (valid=1, data=0xA, raw_bus = {1'b1, 4'hA} = 5'b11010 = 0x1A)
    setPortValue(circ, 'sel', '0');
    let snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y.valid'))).toBe(1);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y.data'))).toBe(0xa);
    expect(toUnsignedInt(readPortValue(circ, snap, 'raw_bus'))).toBe(0x1a);

    // sel=1 -> selects b (valid=0, data=0x5, raw_bus = {1'b0, 4'h5} = 0x05)
    setPortValue(circ, 'sel', '1');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y.valid'))).toBe(0);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y.data'))).toBe(0x5);
    expect(toUnsignedInt(readPortValue(circ, snap, 'raw_bus'))).toBe(0x05);
  });

  it('supports struct member access, struct literal assignment, and struct port passing across submodules', () => {
    const src = `
typedef struct packed {
  logic       en;
  logic [3:0] val;
} cmd_t;

module cmd_inc (
  input  cmd_t in_cmd,
  output cmd_t out_cmd
);
  assign out_cmd = '{en: in_cmd.en, val: in_cmd.val + 4'd1};
endmodule

module cmd_top (
  input  cmd_t req,
  output cmd_t resp
);
  cmd_inc u0 (.in_cmd(req), .out_cmd(resp));
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    const top = imported.circuits.find((c) => c.name === 'cmd_top')!;
    expect(top).toBeDefined();

    const proj = makeProject(imported.circuits, top.id);
    const seq = createEmptySequentialState();
    setPortValue(top, 'req.en', '1');
    setPortValue(top, 'req.val', '0x6');

    const snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'resp.en'))).toBe(1);
    expect(toUnsignedInt(readPortValue(top, snap, 'resp.val'))).toBe(0x7);
  });
});

describe('Indexed Part-Select ([base +: width] / [base -: width]) Assignments', () => {
  it('supports constant indexed part-select with ternary/comparison localparam expressions', () => {
    const src = `
module acc_scale #(
  parameter int ACC_W = 16,
  parameter int OUT_W = 8
) (
  input  logic [ACC_W-1:0] acc_reg,
  output logic [OUT_W-1:0] y_up,
  output logic [OUT_W-1:0] y_dn
);
  localparam int SHIFT = (ACC_W > OUT_W) ? (ACC_W - OUT_W) : 0;
  assign y_up = acc_reg[SHIFT +: OUT_W];
  assign y_dn = acc_reg[ACC_W-1 -: OUT_W];
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const circ = imported.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'acc_reg', '0xAB12');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_up'))).toBe(0xab);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_dn'))).toBe(0xab);
  });

  it('supports runtime dynamic base indexed part-select (acc_reg[shift +: OUT_W] and [shift -: OUT_W])', () => {
    const src = `
module dyn_part_select #(
  parameter int OUT_W = 4
) (
  input  logic [15:0]      acc_reg,
  input  logic [3:0]       shift,
  output logic [OUT_W-1:0] y_up,
  output logic [OUT_W-1:0] y_dn
);
  assign y_up = acc_reg[shift +: OUT_W];
  assign y_dn = acc_reg[shift -: OUT_W];
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    const circ = imported.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'acc_reg', '0xABCD');
    setPortValue(circ, 'shift', '4');
    let snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_up'))).toBe(0xc);

    setPortValue(circ, 'shift', '8');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_up'))).toBe(0xb);

    setPortValue(circ, 'shift', '11');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_dn'))).toBe(0xb);

    setPortValue(circ, 'shift', '15');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'y_dn'))).toBe(0xa);
  });

  it('supports LHS indexed part-select and comma-separated localparam declarations', () => {
    const src = `
module lhs_part_select (
  input  logic [3:0] lo_in,
  input  logic [3:0] hi_in,
  output logic [7:0] out_bus
);
  localparam int SHIFT = 4, OUT_W = 4;
  assign out_bus[0 +: OUT_W] = lo_in;
  assign out_bus[SHIFT +: OUT_W] = hi_in;
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    const circ = imported.circuits[0];
    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    setPortValue(circ, 'lo_in', '0x3');
    setPortValue(circ, 'hi_in', '0xE');
    const snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'out_bus'))).toBe(0xe3);
  });
});

describe('RAM Inference with `{default: ...}` & Multi-File package / .svh Support', () => {
  it("infers native RAM from `logic signed [IN_W-1:0] buf_mem [0:BUF_DEPTH-1] = '{default: '0};` and supports non-zero default/keyed init", () => {
    const src = `
module ring_buf_ram #(
  parameter int IN_W = 8,
  parameter int BUF_DEPTH = 4
) (
  input  logic                   clk,
  input  logic                   we,
  input  logic [1:0]             ptr,
  input  logic signed [IN_W-1:0] din,
  output logic signed [IN_W-1:0] dout
);
  logic signed [IN_W-1:0] buf_mem [0:BUF_DEPTH-1] = '{default: '0};

  always_ff @(posedge clk) begin
    if (we) begin
      buf_mem[ptr] <= din;
    end
  end

  assign dout = buf_mem[ptr];
endmodule
`;
    const errs = validateHdlSource(src).filter((d) => d.severity === 'error');
    expect(errs).toEqual([]);

    const imported = importVerilogToCircuits(src);
    expect(imported.circuits).toHaveLength(1);
    const circ = imported.circuits[0];
    const ramGate = circ.gates.find((g) => g.type === 'RAM');
    expect(ramGate).toBeDefined();
    expect(ramGate?.props.addrBits).toBe(2);
    expect(ramGate?.props.dataBits).toBe(8);
    expect(ramGate?.props.memoryData).toEqual([0, 0, 0, 0]);

    const proj = makeProject([circ]);
    const seq = createEmptySequentialState();

    // Initially 0 from `'{default: '0}`
    setPortValue(circ, 'clk', '0');
    setPortValue(circ, 'we', '0');
    setPortValue(circ, 'ptr', '2');
    setPortValue(circ, 'din', '0x5A');
    let snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'dout'))).toBe(0x00);

    // Write 0x5A to addr 2
    setPortValue(circ, 'we', '1');
    simulateCircuit(circ, proj, seq);
    setPortValue(circ, 'clk', '1');
    snap = simulateCircuit(circ, proj, seq);
    expect(toUnsignedInt(readPortValue(circ, snap, 'dout'))).toBe(0x5a);

    // Also verify keyed + non-zero default initializer (`'{1: 4'h5, default: '1}`)
    const initSrc = `
module ram_default_ones (
  input  logic       clk,
  input  logic       we,
  input  logic [1:0] addr,
  input  logic [3:0] din,
  output logic [3:0] dout
);
  logic [3:0] mem [0:3] = '{1: 4'h5, default: '1};
  always_ff @(posedge clk) if (we) mem[addr] <= din;
  assign dout = mem[addr];
endmodule
`;
    const initImp = importVerilogToCircuits(initSrc);
    const initRam = initImp.circuits[0].gates.find((g) => g.type === 'RAM');
    expect(initRam).toBeDefined();
    expect(initRam?.props.memoryData).toEqual([0xf, 0x5, 0xf, 0xf]);
  });

  it('accepts package-only .sv and .svh header files, shares typedef/localparam/define across modules, and preserves them in hdlProject.files', () => {
    const defsSvh = {
      name: 'defs.svh',
      content: `
\`define BUF_DEPTH 4
localparam int EXTRA_SHIFT = 4;
`,
    };
    const pkgSv = {
      name: 'dsp_pkg.sv',
      content: `
package dsp_pkg;
  localparam int IN_W = 8;
  typedef enum logic [1:0] {
    MODE_BYPASS = 2'd0,
    MODE_RAM    = 2'd1
  } mode_t;
endpackage
`,
    };
    const topSv = {
      name: 'dsp_top.sv',
      content: `
\`include "defs.svh"
module dsp_top (
  input  logic                        clk,
  input  logic                        we,
  input  logic [1:0]                  ptr,
  input  dsp_pkg::mode_t              mode,
  input  logic signed [dsp_pkg::IN_W-1:0] din,
  output logic signed [dsp_pkg::IN_W-1:0] dout
);
  import dsp_pkg::*;
  logic signed [IN_W-1:0] buf_mem [0:\`BUF_DEPTH-1] = '{default: '0};

  always_ff @(posedge clk) begin
    if (we) buf_mem[ptr] <= din;
  end

  assign dout = (mode == MODE_RAM) ? buf_mem[ptr] : din;
endmodule
`,
    };

    // File inspector accepts package-only .sv and .svh headers (and rejects non-HDL)
    expect(inspectHdlSourceFile(defsSvh).valid).toBe(true);
    expect(inspectHdlSourceFile(pkgSv).valid).toBe(true);
    expect(inspectHdlSourceFile({ name: 'notes.txt', content: 'just plain text' }).valid).toBe(
      false,
    );

    // Static syntax validator produces 0 errors on package-only .sv, .svh, and importing module (with companion files)
    expect(validateHdlSource(defsSvh.content).filter((d) => d.severity === 'error')).toEqual([]);
    expect(
      validateHdlSource(pkgSv.content, [defsSvh.content]).filter((d) => d.severity === 'error'),
    ).toEqual([]);
    expect(
      validateHdlSource(topSv.content, [defsSvh.content, pkgSv.content]).filter(
        (d) => d.severity === 'error',
      ),
    ).toEqual([]);

    const imported = importVerilogFilesToCircuits([defsSvh, pkgSv, topSv]);
    expect(imported.circuits).toHaveLength(1);
    expect(imported.hdlProject.files.map((f) => f.name)).toEqual([
      'defs.svh',
      'dsp_pkg.sv',
      'dsp_top.sv',
    ]);

    const top = imported.circuits[0];
    const ramGate = top.gates.find((g) => g.type === 'RAM');
    expect(ramGate).toBeDefined();
    expect(ramGate?.props.addrBits).toBe(2);
    expect(ramGate?.props.dataBits).toBe(8);

    const proj = makeProject([top]);
    const seq = createEmptySequentialState();

    // Write 0x3C to ptr=1
    setPortValue(top, 'clk', '0');
    setPortValue(top, 'we', '1');
    setPortValue(top, 'ptr', '1');
    setPortValue(top, 'mode', '1'); // MODE_RAM
    setPortValue(top, 'din', '0x3C');
    simulateCircuit(top, proj, seq);
    setPortValue(top, 'clk', '1');
    let snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'dout'))).toBe(0x3c);

    // Switch mode to MODE_BYPASS (0) with din=0x77 -> outputs 0x77
    setPortValue(top, 'we', '0');
    setPortValue(top, 'mode', '0');
    setPortValue(top, 'din', '0x77');
    snap = simulateCircuit(top, proj, seq);
    expect(toUnsignedInt(readPortValue(top, snap, 'dout'))).toBe(0x77);
  });

  it('synthesizes real-world fir_coeff_pkg.sv + fir_tdm.sv (header import, 25-bit RAM buf_mem, 18-bit package ROM COEFF, data_reg/coeff_reg wiring, and FIR simulation)', () => {
    const pkgPath = path.resolve(process.cwd(), 'docs/test_hdl/fm_hdl/fir_coeff_pkg.sv');
    const firPath = path.resolve(process.cwd(), 'docs/test_hdl/fm_hdl/fir_tdm.sv');
    if (!fs.existsSync(pkgPath) || !fs.existsSync(firPath)) return;

    const pkgFile = { name: 'fir_coeff_pkg.sv', content: fs.readFileSync(pkgPath, 'utf8') };
    const firFile = { name: 'fir_tdm.sv', content: fs.readFileSync(firPath, 'utf8') };

    expect(validateHdlSource(pkgFile.content).filter((d) => d.severity === 'error')).toEqual([]);
    expect(
      validateHdlSource(firFile.content, [pkgFile.content]).filter((d) => d.severity === 'error'),
    ).toEqual([]);

    const imported = importVerilogFilesToCircuits([pkgFile, firFile]);
    expect(imported.circuits).toHaveLength(1);
    const fir = imported.circuits[0];
    expect(fir.name).toBe('fir_tdm');

    // buf_mem inferred as 64x25 RAM
    const bufRam = fir.gates.find((g) => g.type === 'RAM' && g.label === 'buf_mem');
    expect(bufRam).toBeDefined();
    expect(bufRam?.props.addrBits).toBe(6);
    expect(bufRam?.props.dataBits).toBe(25);

    // COEFF package localparam array inferred as 64x18 ROM with exact signed hex table
    const coeffRom = fir.gates.find((g) => g.type === 'ROM' && g.label === 'COEFF');
    expect(coeffRom).toBeDefined();
    expect(coeffRom?.props.addrBits).toBe(6);
    expect(coeffRom?.props.dataBits).toBe(18);
    expect(coeffRom?.props.memoryData?.[0]).toBe(0x3ffee);
    expect(coeffRom?.props.memoryData?.[30]).toBe(0x08313);
    expect(coeffRom?.props.memoryData?.[60]).toBe(0x3ffee);

    // data_reg (25-bit) and coeff_reg (18-bit) must be wired from buf_mem.dout and COEFF.dout
    const dataReg = fir.gates.find((g) => g.type === 'REGISTER' && g.label === 'data_reg');
    const coeffReg = fir.gates.find((g) => g.type === 'REGISTER' && g.label === 'coeff_reg');
    expect(dataReg?.props.bitWidth).toBe(25);
    expect(coeffReg?.props.bitWidth).toBe(18);

    const hasWire = (fromGateId: string, fromPin: string, toGateId: string, toPin: string) =>
      fir.wires.some(
        (w) =>
          (w.from?.gateId === fromGateId &&
            w.from?.pinId === fromPin &&
            w.to?.gateId === toGateId &&
            w.to?.pinId === toPin) ||
          (w.to?.gateId === fromGateId &&
            w.to?.pinId === fromPin &&
            w.from?.gateId === toGateId &&
            w.from?.pinId === toPin),
      );
    expect(hasWire(bufRam!.id, 'dout', dataReg!.id, 'd')).toBe(true);
    expect(hasWire(coeffRom!.id, 'dout', coeffReg!.id, 'd')).toBe(true);

    // Simulate reset + 1 input sample strobe and verify s_ready & m_valid pulse with deterministic m_data
    const proj = makeProject([fir]);
    const seq = createEmptySequentialState();
    const tick = () => {
      setPortValue(fir, 'clk', '0');
      simulateCircuit(fir, proj, seq);
      setPortValue(fir, 'clk', '1');
      return simulateCircuit(fir, proj, seq);
    };

    setPortValue(fir, 'rst_n', '0');
    setPortValue(fir, 's_valid', '0');
    setPortValue(fir, 's_data', '0');
    let snap = tick();
    expect(toUnsignedInt(readPortValue(fir, snap, 's_ready'))).toBe(1);

    // Feed impulse sample
    setPortValue(fir, 'rst_n', '1');
    setPortValue(fir, 's_valid', '1');
    setPortValue(fir, 's_data', '0x400000');
    snap = tick();
    expect(toUnsignedInt(readPortValue(fir, snap, 's_ready'))).toBe(0);

    setPortValue(fir, 's_valid', '0');
    let sawValid = false;
    let outputVal: number | null = null;
    for (let cyc = 0; cyc < 70; cyc++) {
      snap = tick();
      if (toUnsignedInt(readPortValue(fir, snap, 'm_valid')) === 1) {
        sawValid = true;
        outputVal = toUnsignedInt(readPortValue(fir, snap, 'm_data'));
        break;
      }
    }
    expect(sawValid).toBe(true);
    expect(outputVal).not.toBeNull();
    expect(toUnsignedInt(readPortValue(fir, snap, 's_ready'))).toBe(1);
  });
});
