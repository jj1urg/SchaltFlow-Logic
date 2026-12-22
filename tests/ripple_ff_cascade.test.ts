import { describe, expect, it } from 'vitest';
import { fromInt, toUnsignedInt } from '../src/core/logic4';
import { createEmptySequentialState, simulateCircuit } from '../src/core/simulator';
import { CircuitDocument, ProjectDocument } from '../src/core/types';

function makeProject(circuit: CircuitDocument): ProjectDocument {
  return {
    version: 1,
    name: 'ripple_test',
    activeCircuitId: circuit.id,
    openTabIds: [circuit.id],
    circuits: { [circuit.id]: circuit },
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

/**
 * Build a 3-stage asynchronous ripple counter matching the user's JK-FF circuit:
 *   Q_in -> NOT -> JK0.clk
 *   JK0.q -> NOT -> JK1.clk
 *   JK1.q -> NOT -> JK2.clk
 *   CONST(1) -> J, K on all 3 JK-FFs
 *   rst_in (active-low) -> RST on all 3 JK-FFs
 */
function build3StageRippleJkCounter(): CircuitDocument {
  return {
    id: 'c_ripple',
    name: 'RippleJK3',
    gates: [
      {
        id: 'in_q',
        type: 'MODULE_IN',
        x: 0,
        y: 100,
        rotation: 0,
        label: 'Q',
        props: { bitWidth: 1, value: '0' },
      },
      {
        id: 'in_rst',
        type: 'MODULE_IN',
        x: 0,
        y: 200,
        rotation: 0,
        label: 'RST_N',
        props: { bitWidth: 1, value: '1' },
      },
      {
        id: 'c1',
        type: 'CONST',
        x: 60,
        y: 0,
        rotation: 0,
        label: '1',
        props: { bitWidth: 1, value: '1' },
      },
      { id: 'not0', type: 'NOT', x: 100, y: 100, rotation: 0, label: '', props: { bitWidth: 1 } },
      {
        id: 'jk0',
        type: 'JK_FF',
        x: 220,
        y: 100,
        rotation: 0,
        label: 'JK0',
        props: { bitWidth: 1, resetActiveLow: true },
      },
      { id: 'not1', type: 'NOT', x: 340, y: 100, rotation: 0, label: '', props: { bitWidth: 1 } },
      {
        id: 'jk1',
        type: 'JK_FF',
        x: 460,
        y: 100,
        rotation: 0,
        label: 'JK1',
        props: { bitWidth: 1, resetActiveLow: true },
      },
      { id: 'not2', type: 'NOT', x: 580, y: 100, rotation: 0, label: '', props: { bitWidth: 1 } },
      {
        id: 'jk2',
        type: 'JK_FF',
        x: 700,
        y: 100,
        rotation: 0,
        label: 'JK2',
        props: { bitWidth: 1, resetActiveLow: true },
      },
      {
        id: 'out0',
        type: 'MODULE_OUT',
        x: 860,
        y: 40,
        rotation: 0,
        label: 'Q0',
        props: { bitWidth: 1 },
      },
      {
        id: 'out1',
        type: 'MODULE_OUT',
        x: 860,
        y: 100,
        rotation: 0,
        label: 'Q1',
        props: { bitWidth: 1 },
      },
      {
        id: 'out2',
        type: 'MODULE_OUT',
        x: 860,
        y: 160,
        rotation: 0,
        label: 'Q2',
        props: { bitWidth: 1 },
      },
    ],
    wires: [
      {
        id: 'w_q0',
        from: { gateId: 'in_q', pinId: 'out' },
        to: { gateId: 'not0', pinId: 'in0' },
        points: [],
      },
      {
        id: 'w_c0',
        from: { gateId: 'not0', pinId: 'out' },
        to: { gateId: 'jk0', pinId: 'clk' },
        points: [],
      },
      {
        id: 'w_q1',
        from: { gateId: 'jk0', pinId: 'q' },
        to: { gateId: 'not1', pinId: 'in0' },
        points: [],
      },
      {
        id: 'w_c1',
        from: { gateId: 'not1', pinId: 'out' },
        to: { gateId: 'jk1', pinId: 'clk' },
        points: [],
      },
      {
        id: 'w_q2',
        from: { gateId: 'jk1', pinId: 'q' },
        to: { gateId: 'not2', pinId: 'in0' },
        points: [],
      },
      {
        id: 'w_c2',
        from: { gateId: 'not2', pinId: 'out' },
        to: { gateId: 'jk2', pinId: 'clk' },
        points: [],
      },
      {
        id: 'w_j0',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk0', pinId: 'j' },
        points: [],
      },
      {
        id: 'w_k0',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk0', pinId: 'k' },
        points: [],
      },
      {
        id: 'w_j1',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk1', pinId: 'j' },
        points: [],
      },
      {
        id: 'w_k1',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk1', pinId: 'k' },
        points: [],
      },
      {
        id: 'w_j2',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk2', pinId: 'j' },
        points: [],
      },
      {
        id: 'w_k2',
        from: { gateId: 'c1', pinId: 'out' },
        to: { gateId: 'jk2', pinId: 'k' },
        points: [],
      },
      {
        id: 'w_r0',
        from: { gateId: 'in_rst', pinId: 'out' },
        to: { gateId: 'jk0', pinId: 'rst' },
        points: [],
      },
      {
        id: 'w_r1',
        from: { gateId: 'in_rst', pinId: 'out' },
        to: { gateId: 'jk1', pinId: 'rst' },
        points: [],
      },
      {
        id: 'w_r2',
        from: { gateId: 'in_rst', pinId: 'out' },
        to: { gateId: 'jk2', pinId: 'rst' },
        points: [],
      },
      {
        id: 'w_o0',
        from: { gateId: 'jk0', pinId: 'q' },
        to: { gateId: 'out0', pinId: 'in' },
        points: [],
      },
      {
        id: 'w_o1',
        from: { gateId: 'jk1', pinId: 'q' },
        to: { gateId: 'out1', pinId: 'in' },
        points: [],
      },
      {
        id: 'w_o2',
        from: { gateId: 'jk2', pinId: 'q' },
        to: { gateId: 'out2', pinId: 'in' },
        points: [],
      },
    ],
  };
}

describe('SchaltFlow Logic — Cascaded asynchronous ripple JK-FF counter', () => {
  it('propagates cascaded JK-FF clock rising edges on the exact falling edge of Q (never delayed to the next rising edge of Q)', () => {
    const circuit = build3StageRippleJkCounter();
    const project = makeProject(circuit);
    const seq = createEmptySequentialState();

    const step = (qIn: number, rstN = 1) => {
      const snap = simulateCircuit(circuit, project, seq, {
        externalInputs: {
          in_q: fromInt(qIn, 1),
          in_rst: fromInt(rstN, 1),
        },
        commitSequential: true,
      });
      const b0 = toUnsignedInt(snap.pinValues['out0:in']!)!;
      const b1 = toUnsignedInt(snap.pinValues['out1:in']!)!;
      const b2 = toUnsignedInt(snap.pinValues['out2:in']!)!;
      return b0 + (b1 << 1) + (b2 << 2);
    };

    // Reset with Q=1 (so JK0.clk = 0)
    expect(step(1, 0)).toBe(0);
    // Release reset with Q=1 -> still 0
    expect(step(1, 1)).toBe(0);

    // Count 1..8 on Q falling edges (1 -> 0); rising edges (0 -> 1) MUST NOT change count!
    for (let expected = 1; expected <= 8; expected++) {
      const modExp = expected % 8;
      // Falling edge of Q -> JK0.clk rises 0 -> 1 -> cascades immediately to JK1/JK2!
      expect(step(0, 1), `Falling edge #${expected} should immediately reach ${modExp}`).toBe(
        modExp,
      );
      // Subsequent rising edge of Q -> JK0.clk falls 1 -> 0 -> MUST NOT change JK0/JK1/JK2!
      expect(step(1, 1), `Rising edge after #${expected} must hold ${modExp}`).toBe(modExp);
    }
  });

  it('keeps synchronous shift registers advancing by strictly 1 stage per rising clock edge', () => {
    const circuit: CircuitDocument = {
      id: 'c_sync',
      name: 'SyncShift3',
      gates: [
        {
          id: 'clk',
          type: 'MODULE_IN',
          x: 0,
          y: 0,
          rotation: 0,
          label: 'CLK',
          props: { bitWidth: 1, value: '0' },
        },
        {
          id: 'din',
          type: 'MODULE_IN',
          x: 0,
          y: 60,
          rotation: 0,
          label: 'D',
          props: { bitWidth: 1, value: '1' },
        },
        {
          id: 'ff0',
          type: 'D_FF',
          x: 160,
          y: 40,
          rotation: 0,
          label: 'FF0',
          props: { bitWidth: 1, hasEnable: false },
        },
        {
          id: 'ff1',
          type: 'D_FF',
          x: 320,
          y: 40,
          rotation: 0,
          label: 'FF1',
          props: { bitWidth: 1, hasEnable: false },
        },
        {
          id: 'ff2',
          type: 'D_FF',
          x: 480,
          y: 40,
          rotation: 0,
          label: 'FF2',
          props: { bitWidth: 1, hasEnable: false },
        },
        {
          id: 'o0',
          type: 'MODULE_OUT',
          x: 620,
          y: 0,
          rotation: 0,
          label: 'Q0',
          props: { bitWidth: 1 },
        },
        {
          id: 'o1',
          type: 'MODULE_OUT',
          x: 620,
          y: 60,
          rotation: 0,
          label: 'Q1',
          props: { bitWidth: 1 },
        },
        {
          id: 'o2',
          type: 'MODULE_OUT',
          x: 620,
          y: 120,
          rotation: 0,
          label: 'Q2',
          props: { bitWidth: 1 },
        },
      ],
      wires: [
        {
          id: 'w1',
          from: { gateId: 'clk', pinId: 'out' },
          to: { gateId: 'ff0', pinId: 'clk' },
          points: [],
        },
        {
          id: 'w2',
          from: { gateId: 'clk', pinId: 'out' },
          to: { gateId: 'ff1', pinId: 'clk' },
          points: [],
        },
        {
          id: 'w3',
          from: { gateId: 'clk', pinId: 'out' },
          to: { gateId: 'ff2', pinId: 'clk' },
          points: [],
        },
        {
          id: 'w4',
          from: { gateId: 'din', pinId: 'out' },
          to: { gateId: 'ff0', pinId: 'd' },
          points: [],
        },
        {
          id: 'w5',
          from: { gateId: 'ff0', pinId: 'q' },
          to: { gateId: 'ff1', pinId: 'd' },
          points: [],
        },
        {
          id: 'w6',
          from: { gateId: 'ff1', pinId: 'q' },
          to: { gateId: 'ff2', pinId: 'd' },
          points: [],
        },
        {
          id: 'w7',
          from: { gateId: 'ff0', pinId: 'q' },
          to: { gateId: 'o0', pinId: 'in' },
          points: [],
        },
        {
          id: 'w8',
          from: { gateId: 'ff1', pinId: 'q' },
          to: { gateId: 'o1', pinId: 'in' },
          points: [],
        },
        {
          id: 'w9',
          from: { gateId: 'ff2', pinId: 'q' },
          to: { gateId: 'o2', pinId: 'in' },
          points: [],
        },
      ],
    };
    const project = makeProject(circuit);
    const seq = createEmptySequentialState();
    const tick = (clk: number, d: number) => {
      const s = simulateCircuit(circuit, project, seq, {
        externalInputs: { clk: fromInt(clk, 1), din: fromInt(d, 1) },
        commitSequential: true,
      });
      return [
        toUnsignedInt(s.pinValues['o0:in']!)!,
        toUnsignedInt(s.pinValues['o1:in']!)!,
        toUnsignedInt(s.pinValues['o2:in']!)!,
      ];
    };

    expect(tick(0, 1)).toEqual([0, 0, 0]);
    expect(tick(1, 1)).toEqual([1, 0, 0]);
    expect(tick(0, 0)).toEqual([1, 0, 0]);
    expect(tick(1, 0)).toEqual([0, 1, 0]);
    expect(tick(0, 0)).toEqual([0, 1, 0]);
    expect(tick(1, 0)).toEqual([0, 0, 1]);
  });
});
