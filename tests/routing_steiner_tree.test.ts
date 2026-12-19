import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GRID_SIZE } from '../src/core/catalog';
import { importVerilogToCircuits } from '../src/core/hdl';
import { createBatchWireRouter } from '../src/core/routing';
import { CircuitDocument, Point, Wire } from '../src/core/types';

/**
 * Compute the total cyclomatic number (number of independent closed loops) across all
 * electrical nets in a set of orthogonal grid wires.
 * For each net, if its union of routed unit grid edges forms a clean tree (no split-and-rejoin
 * rectangular loops like `━┳━━━┓ / └━━━┻━`), then `cycles === 0`.
 */
function countSameNetLoops(
  wires: Wire[],
  gridSize = GRID_SIZE,
): {
  totalLoops: number;
  loopingNets: { netKey: string; loops: number; edges: number; vertices: number }[];
} {
  const byNet = new Map<string, Wire[]>();
  for (const w of wires) {
    const key = w.from ? `${w.from.gateId}:${w.from.pinId}` : w.netLabel?.trim() || w.id;
    const arr = byNet.get(key) ?? [];
    arr.push(w);
    byNet.set(key, arr);
  }

  let totalLoops = 0;
  const loopingNets: { netKey: string; loops: number; edges: number; vertices: number }[] = [];

  for (const [netKey, netWires] of byNet.entries()) {
    if (netWires.length < 2) continue;
    const vertices = new Set<string>();
    const edges = new Set<string>();
    const adj = new Map<string, Set<string>>();

    const addEdge = (ax: number, ay: number, bx: number, by: number) => {
      const ka = `${ax},${ay}`;
      const kb = `${bx},${by}`;
      if (ka === kb) return;
      vertices.add(ka);
      vertices.add(kb);
      const ek = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      edges.add(ek);
      let sa = adj.get(ka);
      if (!sa) {
        sa = new Set();
        adj.set(ka, sa);
      }
      sa.add(kb);
      let sb = adj.get(kb);
      if (!sb) {
        sb = new Set();
        adj.set(kb, sb);
      }
      sb.add(ka);
    };

    for (const w of netWires) {
      for (let i = 0; i < w.points.length - 1; i++) {
        const a = w.points[i];
        const b = w.points[i + 1];
        const ax = Math.round(a.x / gridSize);
        const ay = Math.round(a.y / gridSize);
        const bx = Math.round(b.x / gridSize);
        const by = Math.round(b.y / gridSize);
        if (ax === bx) {
          const step = by >= ay ? 1 : -1;
          for (let y = ay; y !== by; y += step) addEdge(ax, y, ax, y + step);
        } else if (ay === by) {
          const step = bx >= ax ? 1 : -1;
          for (let x = ax; x !== bx; x += step) addEdge(x, ay, x + step, ay);
        }
      }
    }

    // Count connected components C
    const visited = new Set<string>();
    let components = 0;
    for (const v of vertices) {
      if (visited.has(v)) continue;
      components++;
      const stack = [v];
      visited.add(v);
      while (stack.length > 0) {
        const cur = stack.pop()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            stack.push(nxt);
          }
        }
      }
    }

    const loops = Math.max(0, edges.size - vertices.size + components);
    if (loops > 0) {
      totalLoops += loops;
      loopingNets.push({ netKey, loops, edges: edges.size, vertices: vertices.size });
    }
  }

  return { totalLoops, loopingNets };
}

/**
 * Count grid unit-segment pairs belonging to the SAME net that run parallel 1 grid cell (20px) apart
 * (e.g. `┣━━━━━━━┛` directly above `└━━━━━━━━━`). Pin-adjacent 1-cell stub pairs are excluded.
 */
function countSameNetParallelAdjacentCells(wires: Wire[], gridSize = GRID_SIZE): number {
  const byNet = new Map<string, Wire[]>();
  for (const w of wires) {
    const key = w.from ? `${w.from.gateId}:${w.from.pinId}` : w.netLabel?.trim() || w.id;
    const arr = byNet.get(key) ?? [];
    arr.push(w);
    byNet.set(key, arr);
  }

  let parallelPairs = 0;
  for (const netWires of byNet.values()) {
    if (netWires.length < 2) continue;
    const hSegs = new Set<string>();
    const vSegs = new Set<string>();
    const pinEndCols = new Set<number>();
    const pinEndRows = new Set<number>();

    for (const w of netWires) {
      if (w.points.length >= 2) {
        const p0 = w.points[0];
        const p1 = w.points[w.points.length - 1];
        pinEndCols.add(Math.round(p0.x / gridSize));
        pinEndCols.add(Math.round(p1.x / gridSize));
        pinEndRows.add(Math.round(p0.y / gridSize));
        pinEndRows.add(Math.round(p1.y / gridSize));
      }
      for (let i = 0; i < w.points.length - 1; i++) {
        const ax = Math.round(w.points[i].x / gridSize);
        const ay = Math.round(w.points[i].y / gridSize);
        const bx = Math.round(w.points[i + 1].x / gridSize);
        const by = Math.round(w.points[i + 1].y / gridSize);
        if (ay === by) {
          const lo = Math.min(ax, bx);
          const hi = Math.max(ax, bx);
          for (let x = lo; x < hi; x++) hSegs.add(`${x},${ay}`);
        } else if (ax === bx) {
          const lo = Math.min(ay, by);
          const hi = Math.max(ay, by);
          for (let y = lo; y < hi; y++) vSegs.add(`${ax},${y}`);
        }
      }
    }

    // Count runs of >= 2 consecutive 1-cell parallel same-net horizontal segments
    for (const key of hSegs) {
      const [xs, ys] = key.split(',').map(Number);
      if (hSegs.has(`${xs},${ys + 1}`) && !pinEndCols.has(xs) && !pinEndCols.has(xs + 1)) {
        parallelPairs++;
      }
    }
    for (const key of vSegs) {
      const [xs, ys] = key.split(',').map(Number);
      if (vSegs.has(`${xs + 1},${ys}`) && !pinEndRows.has(ys) && !pinEndRows.has(ys + 1)) {
        parallelPairs++;
      }
    }
  }
  return parallelPairs;
}

describe('Same-net Steiner-tree routing (zero closed loops & no redundant parallel splits)', () => {
  it('routes multi-column fanout sinks without creating split-and-rejoin rectangular loops', () => {
    // Reproduces the classic pattern: 1 driver fanning out to sinks at staggered X & Y coordinates
    // with an obstacle box in between (where single-source A* previously split into top+bottom loops!)
    const circ: CircuitDocument = {
      id: 'c_loop',
      name: 'LoopTest',
      gates: [
        { id: 'obs1', type: 'AND', x: 240, y: 140, rotation: 0, label: 'OBS', props: {} },
        { id: 'obs2', type: 'OR', x: 420, y: 200, rotation: 0, label: 'OBS2', props: {} },
      ],
      wires: [],
    };
    const router = createBatchWireRouter(circ, undefined, GRID_SIZE);
    const start: Point = { x: 80, y: 160 };
    const targets: Point[] = [
      { x: 360, y: 120 },
      { x: 360, y: 200 },
      { x: 540, y: 120 },
      { x: 540, y: 180 },
      { x: 540, y: 260 },
      { x: 640, y: 200 },
    ];
    const routed: Wire[] = targets.map((t, idx) => ({
      id: `w_${idx}`,
      from: { gateId: 'drv', pinId: 'out' },
      to: { gateId: `s_${idx}`, pinId: 'in' },
      points: router.route(start, t, {
        startSide: 'right',
        endSide: 'left',
        routeMode: 'grid',
        netKey: 'shared_bus',
      }),
      netLabel: 'shared_bus',
      routeMode: 'grid',
    }));

    const { totalLoops, loopingNets } = countSameNetLoops(routed);
    expect(loopingNets).toEqual([]);
    expect(totalLoops).toBe(0);
  });

  it('produces zero same-net closed loops on a multi-branch decoder HDL circuit', () => {
    const src = `
module mini_dec (
  input  logic [5:0] op,
  input  logic [3:0] flags,
  output logic       w_ac,
  output logic       w_ram,
  output logic       w_com,
  output logic       w_pc,
  output logic       hlt,
  output logic [1:0] r_sel
);
  logic f_sel;
  always_comb begin
    w_ac = 1'b0; w_ram = 1'b0; w_com = 1'b0; w_pc = 1'b0; hlt = 1'b0;
    r_sel = 2'b00; f_sel = 1'b0;
    case (op[5])
      1'b0: begin
        case (op[4:3])
          2'b01: w_ac  = 1'b1;
          2'b10: w_ram = 1'b1;
          2'b11: w_com = 1'b1;
          default: ;
        endcase
        case (op[2:0])
          3'b001: r_sel = 2'b11;
          3'b010: r_sel = 2'b01;
          3'b011: r_sel = 2'b10;
          3'b100: r_sel = 2'b01;
          3'b101: r_sel = 2'b10;
          default: ;
        endcase
      end
      1'b1: begin
        r_sel = op[0] ? 2'b10 : 2'b01;
        case (op[2:1])
          2'b00: f_sel = flags[0];
          2'b01: f_sel = flags[1];
          2'b10: f_sel = flags[2];
          2'b11: f_sel = flags[3];
        endcase
        w_pc = (op[4] & op[3]) | ((~op[4]) & (op[3] == f_sel));
        if (op[4:3] == 2'b10) hlt = 1'b1;
      end
    endcase
  end
endmodule
`;
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
    const { totalLoops, loopingNets } = countSameNetLoops(top.wires);
    expect(loopingNets).toEqual([]);
    expect(totalLoops).toBe(0);
  });

  it('produces zero same-net closed loops on real-world cic_decimator.sv and adc_test.v', () => {
    for (const relPath of [
      'docs/test_hdl/fm_hdl/cic_decimator.sv',
      'docs/test_hdl/fm_ip/adc_test.v',
    ]) {
      const src = readFileSync(join(process.cwd(), relPath), 'utf-8');
      const res = importVerilogToCircuits(src);
      const top = res.circuits.find((c) => c.id === res.topCircuitId)!;
      const { totalLoops, loopingNets } = countSameNetLoops(top.wires);
      expect(loopingNets).toEqual([]);
      expect(totalLoops).toBe(0);
    }
  });

  it('avoids 1-cell parallel double horizontal trunks on the same net (`┣━━━━┛` above `└━━━━━━`)', () => {
    const circ: CircuitDocument = {
      id: 'c_par_same',
      name: 'NoSameNetDoubleTrack',
      gates: [{ id: 'obs', type: 'AND', x: 200, y: 120, rotation: 0, label: 'OBS', props: {} }],
      wires: [],
    };
    const router = createBatchWireRouter(circ, undefined, GRID_SIZE);
    const start: Point = { x: 80, y: 140 };
    const targets: Point[] = [
      { x: 340, y: 140 },
      { x: 480, y: 220 },
    ];
    const routed: Wire[] = targets.map((t, idx) => ({
      id: `w_${idx}`,
      from: { gateId: 'drv', pinId: 'out' },
      to: { gateId: `s_${idx}`, pinId: 'in' },
      points: router.route(start, t, {
        startSide: 'right',
        endSide: 'left',
        routeMode: 'grid',
        netKey: 'drv:out',
      }),
      routeMode: 'grid',
    }));

    expect(countSameNetLoops(routed).totalLoops).toBe(0);
    expect(countSameNetParallelAdjacentCells(routed)).toBeLessThanOrEqual(1);
  });

  it('keeps global clk and rst_n nets straight with minimal bends and avoids parallel same-net splits', () => {
    const src = readFileSync(
      join(process.cwd(), 'docs', 'test_hdl', 'fm_hdl', 'cic_decimator.sv'),
      'utf-8',
    );
    const res = importVerilogToCircuits(src);
    const top = res.circuits.find((c) => c.id === res.topCircuitId)!;

    const globalWires = top.wires.filter((w) => /(?:clk|rst|reset)/i.test(w.netLabel ?? ''));
    expect(globalWires.length).toBeGreaterThanOrEqual(10);

    const bendCounts = globalWires.map((w) => Math.max(0, w.points.length - 2));
    const maxBends = Math.max(...bendCounts);
    const avgBends = bendCounts.reduce((a, b) => a + b, 0) / bendCounts.length;
    const parallelCells = countSameNetParallelAdjacentCells(top.wires);

    // Every global clk/rst wire stays clean & straight (previously maxBends=7!)
    expect(maxBends).toBeLessThanOrEqual(5);
    expect(avgBends).toBeLessThanOrEqual(4.2);
    expect(parallelCells).toBeLessThanOrEqual(2);
  });
});
