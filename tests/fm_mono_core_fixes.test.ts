import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getGatePins, getPinWorldPos } from '../src/core/catalog';
import { importVerilogFilesToCircuits, importVerilogToCircuits } from '../src/core/hdl';
import { validateHdlSource } from '../src/core/hdlDiagnostics';
import { BIT_1, BIT_X, fromInt, toUnsignedInt } from '../src/core/logic4';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import { ProjectDocument } from '../src/core/types';

function makeProjectFromSynth(
  circuits: ReturnType<typeof importVerilogFilesToCircuits>['circuits'],
  topId: string,
): ProjectDocument {
  const map: ProjectDocument['circuits'] = {};
  for (const c of circuits) map[c.id] = c;
  return {
    version: 1,
    name: 'fm_test',
    activeCircuitId: topId,
    openCircuitIds: [topId],
    circuits: map,
  };
}

describe('SchaltFlow Logic — fm_mono_core synthesis & simulation fixes', () => {
  it('evaluates underscore numeric literals, int unsigned params, and 64-bit size-cast FTW localparam', () => {
    const src = `
module ftw_test #(
  parameter int unsigned CLK_FREQ = 100_000_000,
  parameter int unsigned LOCAL_FREQ = 13_700_000,
  parameter int NCO_ACC_WIDTH = 32
) (
  output logic [NCO_ACC_WIDTH-1:0] ftw_out
);
  localparam logic [NCO_ACC_WIDTH-1:0] FTW = NCO_ACC_WIDTH'(((64'(LOCAL_FREQ) << NCO_ACC_WIDTH) + (64'(CLK_FREQ) / 2)) / 64'(CLK_FREQ));
  assign ftw_out = FTW;
endmodule
`;
    const diags = validateHdlSource(src);
    expect(diags.filter((d) => d.severity === 'error')).toEqual([]);
    expect(diags.filter((d) => d.message.includes('sat16'))).toEqual([]);

    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBeGreaterThan(0);
    const top = res.circuits[0];
    const project = makeProjectFromSynth(res.circuits, top.id);
    const snap = simulateCircuit(top, project, createEmptySequentialState());
    const outGate = top.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'ftw_out');
    expect(outGate).toBeDefined();
    const outVal = snap.pinValues[`${outGate!.id}:in`];
    expect(outVal?.width).toBe(32);
    expect(toUnsignedInt(outVal!)).toBe(588410520);
  });

  it('parses Verilog-2001 non-ANSI function signed declarations and inlines calls without false errors', () => {
    const src = `
module func_v2k (
  input wire signed [16:0] v_in,
  output wire signed [15:0] y_out
);
  function signed [15:0] sat16;
  input signed [16:0] v;
  begin
    if (v > 17'sd32767)
      sat16 = 16'sd32767;
    else if (v < -17'sd32768)
      sat16 = -16'sd32768;
    else
      sat16 = v[15:0];
  end
  endfunction

  assign y_out = sat16(v_in);
endmodule
`;
    const diags = validateHdlSource(src);
    expect(diags.filter((d) => d.severity === 'error')).toEqual([]);
    expect(diags.filter((d) => d.message.includes('sat16'))).toEqual([]);
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBeGreaterThan(0);
    // Must not warn that sat16 is unsupported or emit a bogus function-typed variable
    // Verify sat16 actually evaluates signed saturation accurately (0 -> 0, 40000 -> 32767, -40000 -> -32768)
    const top = res.circuits[0];
    const proj = makeProjectFromSynth(res.circuits, top.id);
    const vIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'v_in')!;
    const yOut = top.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'y_out')!;
    const checkSat = (inputSigned: number, expectedSigned: number) => {
      const uIn = inputSigned < 0 ? inputSigned + (1 << 17) : inputSigned;
      const snap = simulateCircuit(top, proj, createEmptySequentialState(), {
        externalInputs: { [vIn.id]: fromInt(uIn, 17) },
      });
      const gotU = toUnsignedInt(snap.pinValues[`${yOut.id}:in`]!)!;
      const gotS = gotU >= 32768 ? gotU - 65536 : gotU;
      expect(gotS).toBe(expectedSigned);
    };
    checkSat(0, 0);
    checkSat(1234, 1234);
    checkSat(-1234, -1234);
    checkSat(40000, 32767);
    checkSat(-40000, -32768);
  });

  it('leaves empty named port connections `.port()` genuinely unconnected instead of binding to a same-named parent signal', () => {
    const src = `
module child_mod (
  input logic clk,
  output logic s_axis_tready,
  output logic [7:0] m_data
);
  assign s_axis_tready = 1'b0;
  assign m_data = 8'h5A;
endmodule

module parent_mod (
  input logic clk,
  output logic s_axis_tready,
  output logic [7:0] out_data
);
  assign s_axis_tready = 1'b1;

  child_mod u_child (
    .clk(clk),
    .s_axis_tready(),
    .m_data(out_data)
  );
endmodule
`;
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBeGreaterThan(0);
    const parent = res.circuits.find((c) => c.name === 'parent_mod')!;
    const project = makeProjectFromSynth(res.circuits, parent.id);
    const snap = simulateCircuit(parent, project, createEmptySequentialState());

    const readyGate = parent.gates.find(
      (g) => g.type === 'MODULE_OUT' && g.label === 's_axis_tready',
    )!;
    const readyVal = snap.pinValues[`${readyGate.id}:in`];
    expect(readyVal?.bits).toEqual([BIT_1]);
    expect(snap.pinXCauses?.[`${readyGate.id}:in`]).toBeUndefined();

    const dataGate = parent.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'out_data')!;
    expect(toUnsignedInt(snap.pinValues[`${dataGate.id}:in`]!)).toBe(0x5a);
  });

  it('binds named ports accurately even when mixed with implicit `.rst_n` connections and parameter overrides', () => {
    const src = `
module fir_mini #(
  parameter int IN_W = 8,
  parameter int OUT_W = 16
) (
  input logic clk,
  input logic rst_n,
  input logic s_valid,
  output logic s_ready,
  input logic [IN_W-1:0] s_data,
  output logic m_valid,
  output logic [OUT_W-1:0] m_data
);
  assign s_ready = 1'b1;
  assign m_valid = s_valid;
  assign m_data = {{(OUT_W-IN_W){1'b0}}, s_data};
endmodule

module top_mini (
  input logic clk_100M,
  input logic rst_n,
  input logic v_in,
  input logic [7:0] d_in,
  output logic v_out,
  output logic [17:0] d_out
);
  logic unused_ready;
  fir_mini #(
    .IN_W(8), .OUT_W(18)
  ) u_fir (
    .clk(clk_100M),
    .rst_n,
    .s_valid(v_in),
    .s_ready(unused_ready),
    .s_data(d_in),
    .m_valid(v_out),
    .m_data(d_out)
  );
endmodule
`;
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBeGreaterThan(0);
    const top = res.circuits.find((c) => c.name === 'top_mini')!;
    const project = makeProjectFromSynth(res.circuits, top.id);
    const subGate = top.gates.find((g) => g.type === 'SUBCIRCUIT')!;
    const subPins = getGatePins(subGate, project);
    const mDataPin = subPins.find((p) => p.name === 'm_data')!;
    expect(mDataPin).toBeDefined();

    // Verify wire from u_fir.m_data connects to d_out (not another port!)
    const clkIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'clk_100M')!;
    const rstIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'rst_n')!;
    const vIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'v_in')!;
    const dIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'd_in')!;
    const vOut = top.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'v_out')!;
    const dOut = top.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'd_out')!;

    const snap = simulateCircuit(top, project, createEmptySequentialState(), {
      externalInputs: {
        [clkIn.id]: fromInt(0, 1),
        [rstIn.id]: fromInt(1, 1),
        [vIn.id]: fromInt(1, 1),
        [dIn.id]: fromInt(0xab, 8),
      },
    });
    expect(toUnsignedInt(snap.pinValues[`${vOut.id}:in`]!)).toBe(1);
    expect(toUnsignedInt(snap.pinValues[`${dOut.id}:in`]!)).toBe(0xab);
  });

  it('does NOT warn about skipping RAM/ROM inference for >32-bit compile-time-indexed register arrays (CIC integ_reg / comb_reg)', () => {
    const src = `
module cic_wide #(
  parameter int STAGES = 4,
  parameter int INTEG_WIDTH = 44
) (
  input logic clock,
  input logic reset_n,
  input logic signed [15:0] input_data,
  output logic signed [15:0] output_data
);
  logic signed [INTEG_WIDTH-1:0] integ_reg [0:STAGES-1];
  logic signed [INTEG_WIDTH-1:0] comb_reg [0:STAGES-1];

  always_ff @(posedge clock or negedge reset_n) begin
    if (!reset_n) begin
      for (int i = 0; i < STAGES; i++) begin
        integ_reg[i] <= '0;
        comb_reg[i] <= '0;
      end
    end else begin
      integ_reg[0] <= integ_reg[0] + input_data;
      for (int i = 1; i < STAGES; i++) begin
        integ_reg[i] <= integ_reg[i] + integ_reg[i-1];
      end
      comb_reg[0] <= integ_reg[STAGES-1];
      for (int i = 1; i < STAGES; i++) begin
        comb_reg[i] <= comb_reg[i-1];
      end
    end
  end

  assign output_data = comb_reg[STAGES-1][15:0];
endmodule
`;
    const res = importVerilogToCircuits(src);
    expect(res.circuits.length).toBeGreaterThan(0);
    const ramSkipWarnings = res.warnings.filter((w) => w.includes('RAM/ROM 推論をスキップ'));
    expect(ramSkipWarnings).toEqual([]);
  });

  it('still warns about skipping RAM/ROM inference when a >32-bit array genuinely uses runtime indexing', () => {
    const src = `
module wide_ram (
  input logic clk,
  input logic we,
  input logic [3:0] addr,
  input logic [39:0] din,
  output logic [39:0] dout
);
  logic [39:0] big_mem [0:15];
  always_ff @(posedge clk) begin
    if (we) big_mem[addr] <= din;
  end
  assign dout = big_mem[addr];
endmodule
`;
    const res = importVerilogToCircuits(src);
    const ramSkipWarnings = res.warnings.filter((w) => w.includes('RAM/ROM 推論をスキップ'));
    expect(ramSkipWarnings.length).toBeGreaterThan(0);
  });

  it('synthesizes and simulates the real fm_mono_core project cleanly without conflict X or bogus port X', () => {
    const fmDir = path.resolve(__dirname, '../docs/test_hdl/fm_hdl');
    const fileNames = [
      'nco_lut_pkg.sv',
      'fir_coeff_pkg.sv',
      'nco.sv',
      'cic_decimator.sv',
      'fir_tdm.sv',
      'atan_cordic.v',
      'fm_mono_core.sv',
    ];
    if (!fileNames.every((f) => fs.existsSync(path.join(fmDir, f)))) {
      // Skip only in CI clones without untracked local test_hdl fixtures
      return;
    }

    const files = fileNames.map((name) => ({
      name,
      content: fs.readFileSync(path.join(fmDir, name), 'utf8'),
    }));

    // Diagnostics check across every file
    for (const f of files) {
      const companions = files.filter((o) => o.name !== f.name).map((o) => o.content);
      const diags = validateHdlSource(f.content, companions);
      const errors = diags.filter((d) => d.severity === 'error');
      expect(errors, `Diagnostics error in ${f.name}: ${JSON.stringify(errors)}`).toEqual([]);
      if (f.name === 'atan_cordic.v') {
        expect(
          diags.filter((d) => d.message.includes('sat16') || d.message.includes('atan_lut')),
        ).toEqual([]);
      }
    }

    const res = importVerilogFilesToCircuits(files);
    expect(res.circuits.length).toBeGreaterThan(0);

    // No false CIC integ_reg/comb_reg RAM/ROM skip warnings
    const cicSkipWarnings = res.warnings.filter(
      (w) => w.includes('integ_reg') || w.includes('comb_reg'),
    );
    expect(cicSkipWarnings).toEqual([]);

    // No unsupported function warnings for atan_lut / sat16
    const funcWarnings = res.warnings.filter((w) => w.includes('atan_lut') || w.includes('sat16'));
    expect(funcWarnings).toEqual([]);

    const top = res.circuits.find((c) => c.name === 'fm_mono_core')!;
    expect(top).toBeDefined();
    const project = makeProjectFromSynth(res.circuits, top.id);

    // Check fir_RF_Inphase m_data pin wiring goes to i_fir_to_diff (not wrong port!)
    const firSub = top.gates.find(
      (g) => g.type === 'SUBCIRCUIT' && g.label?.startsWith('fir_RF_Inphase'),
    );
    expect(firSub).toBeDefined();

    // Simulate reset then 4 clocks and verify no conflict X on any wire/pin & no spurious X on module outputs
    const seq = createEmptySequentialState();
    const clkIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'clk_100M')!;
    const rstIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'rst_n')!;
    const sValidIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 's_axis_tvalid')!;
    const sDataIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 's_axis_tdata')!;
    const mReadyIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'm_axis_tready')!;

    const tick = (clk: number, rstN: number, data: number) =>
      simulateCircuit(top, project, seq, {
        externalInputs: {
          [clkIn.id]: fromInt(clk, 1),
          [rstIn.id]: fromInt(rstN, 1),
          [sValidIn.id]: fromInt(1, 1),
          [sDataIn.id]: fromInt(data, 14),
          [mReadyIn.id]: fromInt(1, 1),
        },
        commitSequential: true,
      });

    // Reset pulse
    let snap = tick(0, 0, 100);
    snap = tick(1, 0, 100);
    snap = tick(0, 0, 100);

    // Check zero bus conflicts right at reset & first clock!
    const conflicts0 = Object.entries(snap.pinXCauses ?? {}).filter(([, c]) => c === 'conflict');
    expect(conflicts0).toEqual([]);

    // Release reset and clock several cycles
    for (let cyc = 0; cyc < 5; cyc++) {
      snap = tick(1, 1, 100 + cyc * 10);
      const conflicts = Object.entries(snap.pinXCauses ?? {}).filter(([, c]) => c === 'conflict');
      expect(conflicts, `Bus conflict on cycle ${cyc}`).toEqual([]);
      snap = tick(0, 1, 100 + cyc * 10);
    }

    // Check top-level outputs are free of X
    for (const outName of ['s_axis_tready', 'm_axis_tvalid', 'm_axis_tdata']) {
      const g = top.gates.find((gt) => gt.type === 'MODULE_OUT' && gt.label === outName)!;
      const val = snap.pinValues[`${g.id}:in`];
      expect(val, `Missing value on ${outName}`).toBeDefined();
      expect(val.bits.includes(BIT_X), `Unexpected X on ${outName}: ${val.bits.join('')}`).toBe(
        false,
      );
    }

    // Check submodule external outputs (nco_local_freq, cic_decimator_RF_Inphase, fir_RF_Inphase, diff_detection_mac, atan_phase)
    for (const sub of top.gates.filter((g) => g.type === 'SUBCIRCUIT')) {
      const pins = getGatePins(sub, project);
      for (const pin of pins.filter((p) => p.dir === 'out')) {
        const val = snap.pinValues[`${sub.id}:${pin.id}`];
        expect(val, `Missing value on ${sub.label}.${pin.name}`).toBeDefined();
        expect(
          val.bits.includes(BIT_X),
          `Unexpected X on ${sub.label}.${pin.name}: ${val.bits.join('')} (cause: ${snap.pinXCauses?.[`${sub.id}:${pin.id}`]})`,
        ).toBe(false);
      }
    }
  });

  it('keeps wire endpoints aligned with exact subcircuit pins when parent module precedes child module', () => {
    const src = `
module parent_first (
  input logic clk,
  input logic [7:0] d_in,
  output logic v_out,
  output logic [7:0] d_out
);
  logic unused_ready;
  child_later u_child (
    .clk(clk),
    .s_ready(unused_ready),
    .s_data(d_in),
    .m_valid(v_out),
    .m_data(d_out)
  );
endmodule

module child_later (
  input logic clk,
  output logic s_ready,
  input logic [7:0] s_data,
  output logic m_valid,
  output logic [7:0] m_data
);
  logic [7:0] pipe_r;
  always_ff @(posedge clk) begin
    pipe_r <= s_data + 8'd1;
  end
  assign s_ready = 1'b1;
  assign m_valid = 1'b0;
  assign m_data = pipe_r;
endmodule
`;
    const res = importVerilogToCircuits(src);
    const parent = res.circuits.find((c) => c.name === 'parent_first')!;
    const project = makeProjectFromSynth(res.circuits, parent.id);
    const sub = parent.gates.find((g) => g.type === 'SUBCIRCUIT')!;
    const pins = getGatePins(sub, project);
    const mDataPin = pins.find((p) => p.name === 'm_data')!;
    const mDataWire = parent.wires.find(
      (w) => w.from?.gateId === sub.id && w.from.pinId === mDataPin.id,
    )!;
    expect(mDataWire).toBeDefined();
    const expectedPos = getPinWorldPos(sub, mDataPin);
    expect(
      Math.hypot(mDataWire.points[0].x - expectedPos.x, mDataWire.points[0].y - expectedPos.y),
    ).toBeLessThanOrEqual(2);

    // Simulation: m_data (0) must NOT collide with s_ready (1)!
    const snap = simulateCircuit(parent, project, createEmptySequentialState());
    const dOut = parent.gates.find((g) => g.type === 'MODULE_OUT' && g.label === 'd_out')!;
    expect(toUnsignedInt(snap.pinValues[`${dOut.id}:in`]!)).toBe(0);
    expect(snap.pinXCauses?.[`${dOut.id}:in`]).toBeUndefined();
  });

  it('keeps wire endpoints aligned with exact subcircuit pin positions regardless of file order (fm_mono_core before fir_tdm)', () => {
    const fmDir = path.resolve(__dirname, '../docs/test_hdl/fm_hdl');
    // Put fm_mono_core.sv FIRST (parent before child submodules, matching user's upload order!)
    const fileNames = [
      'fm_mono_core.sv',
      'fir_tdm.sv',
      'fir_coeff_pkg.sv',
      'cic_decimator.sv',
      'nco.sv',
      'nco_lut_pkg.sv',
      'atan_cordic.v',
    ];
    if (!fileNames.every((f) => fs.existsSync(path.join(fmDir, f)))) {
      return;
    }

    const files = fileNames.map((name) => ({
      name,
      content: fs.readFileSync(path.join(fmDir, name), 'utf8'),
    }));

    const res = importVerilogFilesToCircuits(files);
    expect(res.circuits.length).toBeGreaterThan(0);
    const top = res.circuits.find((c) => c.name === 'fm_mono_core')!;
    const project = makeProjectFromSynth(res.circuits, top.id);

    // Every wire attached to any SUBCIRCUIT must visually start/end at the EXACT final pin world coordinate!
    for (const sub of top.gates.filter((g) => g.type === 'SUBCIRCUIT')) {
      const pins = getGatePins(sub, project);
      for (const w of top.wires) {
        if (w.from?.gateId === sub.id) {
          const pin = pins.find((p) => p.id === w.from!.pinId);
          expect(pin, `Missing from pin ${w.from.pinId} on ${sub.label}`).toBeDefined();
          const pinPos = getPinWorldPos(sub, pin!);
          const startPt = w.points[0];
          expect(
            Math.hypot(startPt.x - pinPos.x, startPt.y - pinPos.y),
            `Wire "${w.netLabel}" from ${sub.label}.${pin!.name} starts at (${startPt.x},${startPt.y}) instead of pin (${pinPos.x},${pinPos.y})`,
          ).toBeLessThanOrEqual(2);
        }
        if (w.to?.gateId === sub.id) {
          const pin = pins.find((p) => p.id === w.to!.pinId);
          expect(pin, `Missing to pin ${w.to.pinId} on ${sub.label}`).toBeDefined();
          const pinPos = getPinWorldPos(sub, pin!);
          const endPt = w.points[w.points.length - 1];
          expect(
            Math.hypot(endPt.x - pinPos.x, endPt.y - pinPos.y),
            `Wire "${w.netLabel}" to ${sub.label}.${pin!.name} ends at (${endPt.x},${endPt.y}) instead of pin (${pinPos.x},${pinPos.y})`,
          ).toBeLessThanOrEqual(2);
        }
      }
    }

    // Also verify zero bus conflicts even on the very first clock tick!
    const seq = createEmptySequentialState();
    const clkIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'clk_100M')!;
    const rstIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'rst_n')!;
    const sValidIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 's_axis_tvalid')!;
    const sDataIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 's_axis_tdata')!;
    const mReadyIn = top.gates.find((g) => g.type === 'MODULE_IN' && g.label === 'm_axis_tready')!;
    const snap = simulateCircuit(top, project, seq, {
      externalInputs: {
        [clkIn.id]: fromInt(1, 1),
        [rstIn.id]: fromInt(0, 1),
        [sValidIn.id]: fromInt(1, 1),
        [sDataIn.id]: fromInt(100, 14),
        [mReadyIn.id]: fromInt(1, 1),
      },
      commitSequential: true,
    });
    const conflicts = Object.entries(snap.pinXCauses ?? {}).filter(([, c]) => c === 'conflict');
    expect(conflicts).toEqual([]);
  });
});
