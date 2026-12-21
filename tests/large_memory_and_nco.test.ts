import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportVerilog, importVerilogFilesToCircuits } from '../src/core/hdl';
import { fromInt, toUnsignedInt } from '../src/core/logic4';
import {
  clampMemAddrBits,
  encodeMemoryProps,
  getMemoryPageRange,
  MAX_MEM_ADDR_BITS,
  MAX_MEM_DEPTH,
  materializeMemoryArray,
  readMemoryWord,
} from '../src/core/memoryData';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import type { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuits: CircuitDocument[], topId?: string): ProjectDocument {
  const map: Record<string, CircuitDocument> = {};
  for (const c of circuits) map[c.id] = c;
  const active = topId ?? circuits[0].id;
  return {
    version: 1,
    name: 'LargeMemTest',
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

function makeNcoFallbackSources(): { pkg: string; nco: string } {
  const depth = 1024;
  const entries: string[] = [];
  for (let i = 0; i < depth; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * i) / depth) * 8191);
    const masked = val < 0 ? (val + (1 << 14)) & 0x3fff : val & 0x3fff;
    entries.push(`    14'sh${masked.toString(16).toUpperCase().padStart(4, '0')}`);
  }
  const pkg = `package nco_lut_pkg;
  localparam int LUT_ADDR_WIDTH = 10;
  localparam int DATA_WIDTH = 14;
  localparam int LUT_DEPTH = 1 << LUT_ADDR_WIDTH;
  localparam logic signed [DATA_WIDTH-1:0] LUT [0:LUT_DEPTH-1] = '{
${entries.join(',\n')}
  };
endpackage
`;
  const nco = `module nco
  import nco_lut_pkg::*;
#(
  parameter int PHASE_WIDTH = 32
)(
  input logic clk,
  input logic rst_n,
  input logic [PHASE_WIDTH-1:0] ftw,
  output logic signed [DATA_WIDTH-1:0] cos_out,
  output logic signed [DATA_WIDTH-1:0] sin_out,
  output logic output_valid
);
  logic [PHASE_WIDTH-1:0] phase_acc;
  logic [LUT_ADDR_WIDTH-1:0] sin_addr, cos_addr;

  assign sin_addr = phase_acc[PHASE_WIDTH-1 -: LUT_ADDR_WIDTH];
  assign cos_addr = sin_addr + (1 << (LUT_ADDR_WIDTH - 2));
  assign output_valid = 1'b1;

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) phase_acc <= '0;
    else phase_acc <= phase_acc + ftw;
  end

  always_ff @(posedge clk) begin
    sin_out <= LUT[sin_addr];
    cos_out <= LUT[cos_addr];
  end
endmodule
`;
  return { pkg, nco };
}

function loadNcoSources(): { pkg: string; nco: string } {
  const baseDir = path.resolve(__dirname, '../docs/test_hdl/fm_hdl');
  const pkgPath = path.join(baseDir, 'nco_lut_pkg.sv');
  const ncoPath = path.join(baseDir, 'nco.sv');
  if (fs.existsSync(pkgPath) && fs.existsSync(ncoPath)) {
    return {
      pkg: fs.readFileSync(pkgPath, 'utf8'),
      nco: fs.readFileSync(ncoPath, 'utf8'),
    };
  }
  return makeNcoFallbackSources();
}

describe('SchaltFlow Logic — Large ROM/RAM compact storage & paging helpers', () => {
  it('supports up to 16-bit address widths (65,536 words) and trims/sparsifies storage cleanly', () => {
    expect(MAX_MEM_ADDR_BITS).toBe(16);
    expect(MAX_MEM_DEPTH).toBe(65536);
    expect(clampMemAddrBits(10)).toBe(10);
    expect(clampMemAddrBits(16)).toBe(16);
    expect(clampMemAddrBits(24)).toBe(16);

    // All-zero 65,536-word RAM compresses to empty array (no JSON bloat)
    const emptyEncoded = encodeMemoryProps(
      Array.from({ length: 65536 }, () => 0),
      0xff,
    );
    expect(emptyEncoded.memoryData).toEqual([]);
    expect(emptyEncoded.memorySparse).toBeUndefined();

    // Sparse 65,536-word memory with only 3 high addresses uses memorySparse map
    const sparseWords = Array.from({ length: 65536 }, () => 0);
    sparseWords[0x1234] = 0xab;
    sparseWords[0x8000] = 0xcd;
    sparseWords[0xffff] = 0xef;
    const sparseEncoded = encodeMemoryProps(sparseWords, 0xff);
    expect(sparseEncoded.memoryData).toBeUndefined();
    expect(sparseEncoded.memorySparse).toEqual({
      '4660': 0xab,
      '32768': 0xcd,
      '65535': 0xef,
    });
    expect(readMemoryWord(sparseEncoded, 0x1234)).toBe(0xab);
    expect(readMemoryWord(sparseEncoded, 0xffff)).toBe(0xef);
    expect(readMemoryWord(sparseEncoded, 0x0001)).toBe(0);

    const materialized = materializeMemoryArray(sparseEncoded, 65536, 0xff);
    expect(materialized.length).toBe(65536);
    expect(materialized[0x1234]).toBe(0xab);
    expect(materialized[0xffff]).toBe(0xef);
    expect(materialized[10]).toBe(0);

    // Pagination helper
    const page0 = getMemoryPageRange(1024, 0, 64);
    expect(page0).toEqual({ pageIndex: 0, pageCount: 16, startAddr: 0, endAddr: 63 });
    const pageClamped = getMemoryPageRange(1024, 999, 64);
    expect(pageClamped).toEqual({ pageIndex: 15, pageCount: 16, startAddr: 960, endAddr: 1023 });
  });
});

describe('SchaltFlow Logic — NCO 10-bit (1024-word) dual-read ROM synthesis & simulation', () => {
  it('synthesizes nco.sv + nco_lut_pkg.sv into two 1024x14 ROMs and produces quadrature sin/cos outputs', () => {
    const { pkg, nco } = loadNcoSources();
    const res = importVerilogFilesToCircuits([
      { name: 'nco_lut_pkg.sv', content: pkg },
      { name: 'nco.sv', content: nco },
    ]);

    const ncoCircuit = res.circuits.find((c) => c.name === 'nco');
    expect(ncoCircuit).toBeDefined();
    const circuit = ncoCircuit!;

    // Must infer 2 ROM gates (LUT_0 for sin_addr, LUT_1 for cos_addr) with addrBits = 10, dataBits = 14
    const romGates = circuit.gates.filter((g) => g.type === 'ROM');
    expect(romGates).toHaveLength(2);
    for (const rg of romGates) {
      expect(rg.props.addrBits).toBe(10);
      expect(rg.props.dataBits).toBe(14);
      // Verify peak sine entry at quarter-wave (index 256) is 0x1FFF (+8191)
      expect(readMemoryWord(rg.props, 256)).toBe(0x1fff);
      expect(readMemoryWord(rg.props, 0)).toBe(0x0000);
    }

    // Live 4-value simulation of NCO: reset then step by quarter-period (ftw = 256 << 22 = 0x40000000)
    const project = makeProject(res.circuits, circuit.id);
    const clkGate = circuit.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'clk')!;
    const rstGate = circuit.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'rst_n')!;
    const ftwGate = circuit.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'ftw')!;
    const sinGate = circuit.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'sin_out')!;
    const cosGate = circuit.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'cos_out')!;

    const seq = createEmptySequentialState();
    const step = (clk: number, rstN: number, ftwBin: string) => {
      clkGate.props.value = clk ? '1' : '0';
      rstGate.props.value = rstN ? '1' : '0';
      ftwGate.props.value = ftwBin;
      return simulateCircuit(circuit, project, seq);
    };

    const readOut = (snap: ReturnType<typeof simulateCircuit>, gateId: string): number | null => {
      const val = snap.pinValues[`${gateId}:in`];
      return val ? toUnsignedInt(val) : null;
    };

    const quarterFtw = (0x40000000 >>> 0).toString(2).padStart(32, '0');

    // Reset phase_acc = 0 -> on rising clock edge, sin_out <= LUT[0]=0x0000, cos_out <= LUT[256]=0x1FFF
    step(0, 0, quarterFtw);
    const s0 = step(1, 0, quarterFtw);
    expect(readOut(s0, sinGate.id)).toBe(0x0000);
    expect(readOut(s0, cosGate.id)).toBe(0x1fff);

    // Release reset & clock once -> phase_acc becomes 0x40000000 (top 10 bits = 256)
    step(0, 1, quarterFtw);
    step(1, 1, quarterFtw);
    step(0, 1, quarterFtw);
    const s2 = step(1, 1, quarterFtw); // samples addr 256 (sin=0x1FFF) and 512 (cos=0x0000)
    expect(readOut(s2, sinGate.id)).toBe(0x1fff);
    expect(readOut(s2, cosGate.id)).toBe(0x0000);
  });
});

describe('SchaltFlow Logic — 16-bit memory simulation, export, and overflow warnings', () => {
  it('simulates and exports a 16-bit (65,536-word) sparse ROM gate at high addresses', () => {
    const sparse = encodeMemoryProps(
      (() => {
        const arr = Array.from({ length: 65536 }, () => 0);
        arr[0xabcd] = 0x5a;
        return arr;
      })(),
      0xff,
    );
    const circuit: CircuitDocument = {
      id: 'c_rom16',
      name: 'rom16_test',
      gates: [
        {
          id: 'in_addr',
          type: 'MODULE_IN',
          x: 40,
          y: 80,
          rotation: 0,
          props: { bitWidth: 16, value: (0xabcd).toString(2).padStart(16, '0') },
          label: 'addr',
        },
        {
          id: 'rom0',
          type: 'ROM',
          x: 200,
          y: 80,
          rotation: 0,
          props: { addrBits: 16, dataBits: 8, ...sparse },
          label: 'ROM16',
        },
        {
          id: 'out_d',
          type: 'MODULE_OUT',
          x: 380,
          y: 80,
          rotation: 0,
          props: { bitWidth: 8 },
          label: 'dout',
        },
      ],
      wires: [
        {
          id: 'w1',
          from: { gateId: 'in_addr', pinId: 'out' },
          to: { gateId: 'rom0', pinId: 'addr' },
          points: [],
        },
        {
          id: 'w2',
          from: { gateId: 'rom0', pinId: 'dout' },
          to: { gateId: 'out_d', pinId: 'in' },
          points: [],
        },
      ],
    };
    const project = makeProject([circuit], circuit.id);

    const snap = simulateCircuit(circuit, project, createEmptySequentialState());
    const outVal = snap.pinValues['out_d:in']!;
    expect(toUnsignedInt(outVal)).toBe(0x5a);
    expect(outVal.width).toBe(8);

    const verilog = exportVerilog(project, circuit.id);
    expect(verilog).toContain("16'd43981: ");
    expect(verilog).toContain("8'h5a");
  });

  it('emits an explicit diagnostic warning instead of silently skipping arrays deeper than 65,536 words', () => {
    const sv = `module huge_mem (
  input  logic [16:0] addr,
  input  logic        clk,
  input  logic        we,
  input  logic [7:0]  din,
  output logic [7:0]  dout
);
  logic [7:0] mem [0:131071];
  always_ff @(posedge clk) begin
    if (we) mem[addr] <= din;
    dout <= mem[addr];
  end
endmodule
`;
    const res = importVerilogFilesToCircuits([{ name: 'huge_mem.sv', content: sv }]);
    expect(res.circuits.length).toBeGreaterThanOrEqual(1);
    expect(res.warnings.some((w) => w.includes('mem') && w.includes('65536'))).toBe(true);
  });
});

describe('16-bit LogicVec address helper sanity', () => {
  it('encodes 16-bit address values cleanly', () => {
    expect(toUnsignedInt(fromInt(0xabcd, 16))).toBe(0xabcd);
  });
});
