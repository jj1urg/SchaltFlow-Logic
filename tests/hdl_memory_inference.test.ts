import { describe, expect, it } from 'vitest';
import { exportVerilog, importVerilogToCircuits } from '../src/core/hdl';
import { validateHdlSource } from '../src/core/hdlDiagnostics';
import { BIT_Z, fromInt, LogicValue, toUnsignedInt } from '../src/core/logic4';
import {
  createEmptySequentialState,
  SequentialState,
  simulateCircuit,
} from '../src/core/simulator';
import { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuits: CircuitDocument[], topId: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  return {
    version: 1,
    name: 'mem_infer_test',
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

function evalTop(
  project: ProjectDocument,
  circuitId: string,
  seq: SequentialState,
  inputs: Record<string, LogicValue>,
): Record<string, LogicValue> {
  const doc = project.circuits[circuitId];
  const ext: Record<string, LogicValue> = {};
  for (const g of doc.gates) {
    if (g.type === 'MODULE_IN' && g.label in inputs) ext[g.id] = inputs[g.label];
  }
  const sim = simulateCircuit(doc, project, seq, { externalInputs: ext });
  const out: Record<string, LogicValue> = {};
  for (const g of doc.gates) {
    if (g.type === 'MODULE_OUT') {
      out[g.label] = sim.pinValues[`${g.id}:in`];
    }
  }
  return out;
}

describe('HDL ROM & RAM Component Inference', () => {
  it('infers a ROM gate from always_comb case(addr) constant lookup table and simulates all addresses', () => {
    const src = `
      module rom_16x8 (
        input  logic [3:0] addr,
        output logic [7:0] dout
      );
        always_comb begin
          case (addr)
            4'h0: dout = 8'h12;
            4'h1: dout = 8'h34;
            4'h2: dout = 8'h56;
            4'h5: dout = 8'hAB;
            4'hF: dout = 8'hFE;
            default: dout = 8'h00;
          endcase
        end
      endmodule
    `;
    expect(validateHdlSource(src).filter((d) => d.severity === 'error')).toEqual([]);

    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const roms = top.gates.filter((g) => g.type === 'ROM');
    expect(roms.length).toBe(1);
    expect(top.gates.filter((g) => g.type === 'MUX').length).toBe(0);
    expect(roms[0].props.addrBits).toBe(4);
    expect(roms[0].props.dataBits).toBe(8);
    expect(roms[0].props.memoryData?.[0]).toBe(0x12);
    expect(roms[0].props.memoryData?.[1]).toBe(0x34);
    expect(roms[0].props.memoryData?.[2]).toBe(0x56);
    expect(roms[0].props.memoryData?.[5]).toBe(0xab);
    expect(roms[0].props.memoryData?.[15]).toBe(0xfe);
    expect(roms[0].props.memoryData?.[3]).toBe(0x00);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const expected: Record<number, number> = { 0: 0x12, 1: 0x34, 2: 0x56, 5: 0xab, 15: 0xfe };
    for (let a = 0; a < 16; a++) {
      const out = evalTop(proj, res.topCircuitId, createEmptySequentialState(), {
        addr: fromInt(a, 4),
      });
      expect(toUnsignedInt(out.dout)).toBe(expected[a] ?? 0);
    }
  });

  it('infers a large 64x8 ROM gate from 6-bit case(addr) and supports OE tri-state output', () => {
    const src = `
      module rom_64x8_oe (
        input  logic [5:0] addr,
        input  logic       oe,
        output logic [7:0] dout
      );
        logic [7:0] rom_val;
        always @(*) begin
          case (addr)
            6'd0:  rom_val = 8'h01;
            6'd17: rom_val = 8'h7A;
            6'd63: rom_val = 8'hC9;
            default: rom_val = 8'hFF;
          endcase
        end
        assign dout = oe ? rom_val : 8'bz;
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const roms = top.gates.filter((g) => g.type === 'ROM');
    expect(roms.length).toBe(1);
    expect(roms[0].props.addrBits).toBe(6);
    expect(roms[0].props.dataBits).toBe(8);
    expect(roms[0].props.memoryData?.[17]).toBe(0x7a);
    expect(roms[0].props.memoryData?.[63]).toBe(0xc9);
    expect(roms[0].props.memoryData?.[10]).toBe(0xff);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const outEn = evalTop(proj, res.topCircuitId, createEmptySequentialState(), {
      addr: fromInt(17, 6),
      oe: fromInt(1, 1),
    });
    expect(toUnsignedInt(outEn.dout)).toBe(0x7a);

    const outHiZ = evalTop(proj, res.topCircuitId, createEmptySequentialState(), {
      addr: fromInt(17, 6),
      oe: fromInt(0, 1),
    });
    expect(outHiZ.dout.bits).toEqual(Array(8).fill(BIT_Z));
  });

  it('infers a ROM gate from read-only unpacked arrays initialized via initial block or SV array literal', () => {
    const srcInitial = `
      module rom_initial (
        input  logic [2:0] addr,
        output logic [7:0] dout
      );
        reg [7:0] lut [0:7];
        initial begin
          for (int i = 0; i < 8; i++) begin
            lut[i] = i * 3 + 1;
          end
        end
        assign dout = lut[addr];
      endmodule
    `;
    expect(validateHdlSource(srcInitial).filter((d) => d.severity === 'error')).toEqual([]);
    const resInit = importVerilogToCircuits(srcInitial);
    const topInit = resInit.circuits.find((c) => c.id === resInit.topCircuitId)!;
    const romInit = topInit.gates.filter((g) => g.type === 'ROM');
    expect(romInit.length).toBe(1);
    expect(romInit[0].props.addrBits).toBe(3);
    expect(romInit[0].props.dataBits).toBe(8);

    const projInit = makeProject(resInit.circuits, resInit.topCircuitId);
    for (let a = 0; a < 8; a++) {
      const out = evalTop(projInit, resInit.topCircuitId, createEmptySequentialState(), {
        addr: fromInt(a, 3),
      });
      expect(toUnsignedInt(out.dout)).toBe(a * 3 + 1);
    }

    const srcLiteral = `
      module rom_literal (
        input  logic [1:0] addr,
        output logic [7:0] dout
      );
        logic [7:0] lut [0:3] = '{8'hA1, 8'hB2, 8'hC3, 8'hD4};
        assign dout = lut[addr];
      endmodule
    `;
    expect(validateHdlSource(srcLiteral).filter((d) => d.severity === 'error')).toEqual([]);
    const resLit = importVerilogToCircuits(srcLiteral);
    const topLit = resLit.circuits.find((c) => c.id === resLit.topCircuitId)!;
    const romLit = topLit.gates.filter((g) => g.type === 'ROM');
    expect(romLit.length).toBe(1);
    expect(romLit[0].props.memoryData).toEqual([0xa1, 0xb2, 0xc3, 0xd4]);
  });

  it('infers a RAM gate from unpacked array with synchronous write, async read, OE tri-state, and initial data', () => {
    const src = `
      module ram_16x8 (
        input  logic       clk,
        input  logic       we,
        input  logic       oe,
        input  logic [3:0] addr,
        input  logic [7:0] din,
        output logic [7:0] dout
      );
        reg [7:0] mem [0:15];
        initial begin
          mem[0] = 8'hAA;
          mem[3] = 8'h55;
        end
        always @(posedge clk) begin
          if (we)
            mem[addr] <= din;
        end
        assign dout = oe ? mem[addr] : 8'bz;
      endmodule
    `;
    expect(validateHdlSource(src).filter((d) => d.severity === 'error')).toEqual([]);

    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const rams = top.gates.filter((g) => g.type === 'RAM');
    expect(rams.length).toBe(1);
    expect(top.gates.filter((g) => g.type === 'REGISTER').length).toBe(0);
    expect(rams[0].props.addrBits).toBe(4);
    expect(rams[0].props.dataBits).toBe(8);
    expect(rams[0].props.memoryData?.[0]).toBe(0xaa);
    expect(rams[0].props.memoryData?.[3]).toBe(0x55);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // Initial memory readout
    let out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      oe: fromInt(1, 1),
      addr: fromInt(0, 4),
      din: fromInt(0, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0xaa);

    out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      oe: fromInt(1, 1),
      addr: fromInt(3, 4),
      din: fromInt(0, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0x55);

    // OE = 0 produces High-Z
    out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      oe: fromInt(0, 1),
      addr: fromInt(3, 4),
      din: fromInt(0, 8),
    });
    expect(out.dout.bits).toEqual(Array(8).fill(BIT_Z));

    // Write 0x3C to addr 5 on rising clock edge
    out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(1, 1),
      oe: fromInt(1, 1),
      addr: fromInt(5, 4),
      din: fromInt(0x3c, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0x3c);

    // Falling edge + we=0 with different din should preserve 0x3C
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      oe: fromInt(1, 1),
      addr: fromInt(5, 4),
      din: fromInt(0xff, 8),
    });
    out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(0, 1),
      oe: fromInt(1, 1),
      addr: fromInt(5, 4),
      din: fromInt(0xff, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0x3c);
  });

  it('infers a RAM gate + output REGISTER for synchronous-read BRAM style and supports 256x8 arrays', () => {
    const src = `
      module bram_256x8 (
        input  logic       clk,
        input  logic       we,
        input  logic [7:0] addr,
        input  logic [7:0] din,
        output logic [7:0] dout
      );
        logic [7:0] mem [256];
        always_ff @(posedge clk) begin
          if (we) mem[addr] <= din;
          dout <= mem[addr];
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const rams = top.gates.filter((g) => g.type === 'RAM');
    const regs = top.gates.filter((g) => g.type === 'REGISTER');
    expect(rams.length).toBe(1);
    expect(regs.length).toBe(1);
    expect(rams[0].props.addrBits).toBe(8);
    expect(rams[0].props.dataBits).toBe(8);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();

    // Write 0x9F to addr 200 on cycle 1
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(1, 1),
      addr: fromInt(200, 8),
      din: fromInt(0x9f, 8),
    });
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(1, 1),
      addr: fromInt(200, 8),
      din: fromInt(0x9f, 8),
    });
    // Cycle 2: read addr 200 synchronously into dout register
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      addr: fromInt(200, 8),
      din: fromInt(0, 8),
    });
    const out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(0, 1),
      addr: fromInt(200, 8),
      din: fromInt(0, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0x9f);
  });

  it('infers a RAM gate with multiplexed address and warning when separate read/write addresses are used', () => {
    const src = `
      module ram_dual_addr (
        input  logic       clk,
        input  logic       we,
        input  logic [3:0] waddr,
        input  logic [3:0] raddr,
        input  logic [7:0] din,
        output logic [7:0] dout
      );
        reg [7:0] mem [0:15];
        always @(posedge clk) begin
          if (we) mem[waddr] <= din;
        end
        assign dout = mem[raddr];
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const rams = top.gates.filter((g) => g.type === 'RAM');
    expect(rams.length).toBe(1);
    expect(res.warnings.some((w) => /RAM|単一ポート|single-port/i.test(w))).toBe(true);

    const proj = makeProject(res.circuits, res.topCircuitId);
    const seq = createEmptySequentialState();
    // Write 0x42 to waddr=6 while raddr=0
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(1, 1),
      waddr: fromInt(6, 4),
      raddr: fromInt(0, 4),
      din: fromInt(0x42, 8),
    });
    evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(1, 1),
      waddr: fromInt(6, 4),
      raddr: fromInt(0, 4),
      din: fromInt(0x42, 8),
    });
    // Read back from raddr=6 with we=0
    const out = evalTop(proj, res.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      waddr: fromInt(0, 4),
      raddr: fromInt(6, 4),
      din: fromInt(0, 8),
    });
    expect(toUnsignedInt(out.dout)).toBe(0x42);
  });

  it('round-trips exported ROM and RAM gates back into native ROM and RAM gates via Verilog export/import', () => {
    const doc: CircuitDocument = {
      id: 'c_mem_rt',
      name: 'mem_roundtrip',
      gates: [
        {
          id: 'in_clk',
          type: 'MODULE_IN',
          x: 0,
          y: 0,
          rotation: 0,
          label: 'clk',
          props: { bitWidth: 1, portSide: 'left', portOrder: 0 },
        },
        {
          id: 'in_we',
          type: 'MODULE_IN',
          x: 0,
          y: 60,
          rotation: 0,
          label: 'we',
          props: { bitWidth: 1, portSide: 'left', portOrder: 1 },
        },
        {
          id: 'in_oe',
          type: 'MODULE_IN',
          x: 0,
          y: 120,
          rotation: 0,
          label: 'oe',
          props: { bitWidth: 1, portSide: 'left', portOrder: 2 },
        },
        {
          id: 'in_addr',
          type: 'MODULE_IN',
          x: 0,
          y: 180,
          rotation: 0,
          label: 'addr',
          props: { bitWidth: 4, portSide: 'left', portOrder: 3 },
        },
        {
          id: 'in_din',
          type: 'MODULE_IN',
          x: 0,
          y: 240,
          rotation: 0,
          label: 'din',
          props: { bitWidth: 4, portSide: 'left', portOrder: 4 },
        },
        {
          id: 'g_rom',
          type: 'ROM',
          x: 240,
          y: 60,
          rotation: 0,
          label: 'u_rom',
          props: {
            addrBits: 4,
            dataBits: 4,
            memoryData: [1, 3, 5, 7, 9, 11, 13, 15, 0, 2, 4, 6, 8, 10, 12, 14],
          },
        },
        {
          id: 'g_ram',
          type: 'RAM',
          x: 240,
          y: 220,
          rotation: 0,
          label: 'u_ram',
          props: {
            addrBits: 4,
            dataBits: 4,
            memoryData: [0, 0x5, 0xa, 0xf, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          },
        },
        {
          id: 'out_rom',
          type: 'MODULE_OUT',
          x: 480,
          y: 60,
          rotation: 0,
          label: 'rom_out',
          props: { bitWidth: 4, portSide: 'right', portOrder: 0 },
        },
        {
          id: 'out_ram',
          type: 'MODULE_OUT',
          x: 480,
          y: 220,
          rotation: 0,
          label: 'ram_out',
          props: { bitWidth: 4, portSide: 'right', portOrder: 1 },
        },
      ],
      wires: [
        {
          id: 'w1',
          from: { gateId: 'in_addr', pinId: 'out' },
          to: { gateId: 'g_rom', pinId: 'addr' },
          points: [],
        },
        {
          id: 'w2',
          from: { gateId: 'g_rom', pinId: 'dout' },
          to: { gateId: 'out_rom', pinId: 'in' },
          points: [],
        },
        {
          id: 'w3',
          from: { gateId: 'in_addr', pinId: 'out' },
          to: { gateId: 'g_ram', pinId: 'addr' },
          points: [],
        },
        {
          id: 'w4',
          from: { gateId: 'in_din', pinId: 'out' },
          to: { gateId: 'g_ram', pinId: 'din' },
          points: [],
        },
        {
          id: 'w5',
          from: { gateId: 'in_we', pinId: 'out' },
          to: { gateId: 'g_ram', pinId: 'we' },
          points: [],
        },
        {
          id: 'w6',
          from: { gateId: 'in_clk', pinId: 'out' },
          to: { gateId: 'g_ram', pinId: 'clk' },
          points: [],
        },
        {
          id: 'w7',
          from: { gateId: 'in_oe', pinId: 'out' },
          to: { gateId: 'g_ram', pinId: 'oe' },
          points: [],
        },
        {
          id: 'w8',
          from: { gateId: 'g_ram', pinId: 'dout' },
          to: { gateId: 'out_ram', pinId: 'in' },
          points: [],
        },
      ],
    };

    const origProj = makeProject([doc], doc.id);
    const verilog = exportVerilog(origProj, doc.id);
    const rt = importVerilogToCircuits(verilog);
    const rtTop = rt.circuits.find((c) => c.id === rt.topCircuitId)!;

    expect(rtTop.gates.filter((g) => g.type === 'ROM').length).toBe(1);
    expect(rtTop.gates.filter((g) => g.type === 'RAM').length).toBe(1);

    const rtProj = makeProject(rt.circuits, rt.topCircuitId);
    const seq = createEmptySequentialState();
    const out1 = evalTop(rtProj, rt.topCircuitId, seq, {
      clk: fromInt(0, 1),
      we: fromInt(0, 1),
      oe: fromInt(1, 1),
      addr: fromInt(2, 4),
      din: fromInt(0, 4),
    });
    expect(toUnsignedInt(out1.rom_out)).toBe(5);
    expect(toUnsignedInt(out1.ram_out)).toBe(0xa);

    // Write 0xE into RAM[7] and verify readback
    const out2 = evalTop(rtProj, rt.topCircuitId, seq, {
      clk: fromInt(1, 1),
      we: fromInt(1, 1),
      oe: fromInt(1, 1),
      addr: fromInt(7, 4),
      din: fromInt(0xe, 4),
    });
    expect(toUnsignedInt(out2.rom_out)).toBe(15);
    expect(toUnsignedInt(out2.ram_out)).toBe(0xe);
  });

  it('does not falsely infer RAM for constant-indexed shift-register arrays or ROM for 1-bit decoders', () => {
    const src = `
      module shift_and_dec (
        input  logic       clk,
        input  logic [3:0] d,
        input  logic [1:0] sel,
        output logic [3:0] q,
        output logic       flag
      );
        logic [3:0] pipe [0:2];
        always_ff @(posedge clk) begin
          pipe[0] <= d;
          for (int i = 1; i < 3; i++) begin
            pipe[i] <= pipe[i - 1];
          end
        end
        assign q = pipe[2];

        always_comb begin
          case (sel)
            2'd0: flag = 1'b1;
            2'd1: flag = 1'b0;
            2'd2: flag = 1'b1;
            default: flag = 1'b0;
          endcase
        end
      endmodule
    `;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    expect(top.gates.filter((g) => g.type === 'RAM').length).toBe(0);
    expect(top.gates.filter((g) => g.type === 'ROM').length).toBe(0);
    expect(top.gates.filter((g) => g.type === 'REGISTER').length).toBe(3);
  });
});
