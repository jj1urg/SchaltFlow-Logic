import { getGatePins, getInterfaceTotalWidth, getMuxConfig, getPinWorldPos } from './catalog';
import {
  clampMemAddrBits,
  getDataBitMask,
  materializeMemoryArray,
  readMemoryWord,
} from './memoryData';
import {
  addVectors,
  BIT_0,
  BIT_1,
  BIT_X,
  BIT_Z,
  Bit,
  bitAnd,
  bitBuf,
  bitNot,
  bitOr,
  bitXor,
  compareVectors,
  extendVector,
  fitValueWidth,
  fromInt,
  fromLiteral,
  hasBusContention,
  LogicValue,
  makeUniform,
  multiplyVectors,
  reduceVector,
  resizeValue,
  resolveValues,
  shiftVector,
  subtractVectors,
  toUnsignedInt,
  valuesEqual,
  vecReduce,
  vecTriBuf,
  vecUnary,
  XCause,
} from './logic4';
import {
  CircuitDocument,
  GateInstance,
  PinDef,
  Point,
  ProjectDocument,
  SequentialState,
  SimulationSnapshot,
} from './types';

export function createEmptySequentialState(): SequentialState {
  return {
    registers: {},
    prevClock: {},
    ramData: {},
    subStates: {},
    prevNetValues: {},
  };
}

function pinKey(gateId: string, pinId: string): string {
  return `${gateId}:${pinId}`;
}

function ptKey(p: Point): string {
  return `${Math.round(p.x)},${Math.round(p.y)}`;
}

/** Check if point `p` lies strictly on segment `(a, b)` within epsilon */
function pointOnSegment(p: Point, a: Point, b: Point, eps = 3): boolean {
  const minX = Math.min(a.x, b.x) - eps;
  const maxX = Math.max(a.x, b.x) + eps;
  const minY = Math.min(a.y, b.y) - eps;
  const maxY = Math.max(a.y, b.y) + eps;
  if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y) <= eps;
  const cross = Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx);
  return cross / Math.sqrt(lenSq) <= eps;
}

class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    const initial = this.parent.get(x);
    if (initial === undefined) {
      this.parent.set(x, x);
      return x;
    }
    let p: string = initial;
    while (p !== this.parent.get(p)) {
      const gp: string = this.parent.get(p) ?? p;
      this.parent.set(p, gp);
      p = gp;
    }
    this.parent.set(x, p);
    return p;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

interface CombinationalScc {
  gates: GateInstance[];
  isCyclic: boolean;
  /** Nets whose last topological driving SCC is this SCC */
  ownedNets: string[];
}

interface NetGraph {
  pinToNet: Map<string, string>;
  wireToNet: Map<string, string>;
  netLabelToNet: Map<string, string>;
  netPins: Map<string, { gateId: string; pin: PinDef }[]>;
  netWidth: Map<string, number>;
  /** Stable signature per driven net (sorted output pin keys) for persisting gate-level latch states */
  netSig: Map<string, string>;
  gatePins: Map<string, PinDef[]>;
  /** Topologically ordered strongly connected components of the combinational gate graph */
  sccs: CombinationalScc[];
}

/** True if input `pinId` of `gate` can affect its combinational outputs in the same tick */
function isCombinationalInputPin(gate: GateInstance, pinId: string): boolean {
  switch (gate.type) {
    case 'D_FF':
    case 'JK_FF':
    case 'T_FF':
      return !gate.props.syncReset && pinId === 'rst';
    case 'REGISTER':
    case 'COUNTER':
    case 'SHIFT_REG':
      return !gate.props.syncReset && pinId === 'clr';
    case 'RAM':
      return pinId === 'addr' || pinId === 'oe';
    default:
      return true;
  }
}

/** Compute topologically ordered SCCs (Tarjan, iterative to avoid stack overflow on large graphs) */
function computeCombinationalSccs(
  gates: GateInstance[],
  netPins: Map<string, { gateId: string; pin: PinDef }[]>,
  netWidth: Map<string, number>,
): CombinationalScc[] {
  const n = gates.length;
  if (n === 0) return [];

  const gateIdxById = new Map<string, number>();
  for (let i = 0; i < n; i++) gateIdxById.set(gates[i].id, i);

  const adjSets: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const hasSelfLoop: boolean[] = Array.from({ length: n }, () => false);
  const netDrivers = new Map<string, number[]>();

  for (const [netId, pins] of netPins.entries()) {
    const drivers: number[] = [];
    const combReaders: number[] = [];
    for (const p of pins) {
      const idx = gateIdxById.get(p.gateId);
      if (idx === undefined) continue;
      const gType = gates[idx].type;
      if (p.pin.dir === 'out') {
        drivers.push(idx);
      } else if (p.pin.dir === 'inout' && (gType === 'MODULE_INOUT' || gType === 'SUBCIRCUIT')) {
        drivers.push(idx);
        if (gType === 'SUBCIRCUIT') {
          combReaders.push(idx);
        }
      } else if (p.pin.dir === 'in' && isCombinationalInputPin(gates[idx], p.pin.id)) {
        combReaders.push(idx);
      }
    }
    if (drivers.length > 0) {
      netDrivers.set(netId, drivers);
      for (const d of drivers) {
        for (const r of combReaders) {
          if (d === r) {
            hasSelfLoop[d] = true;
          } else {
            adjSets[d].add(r);
          }
        }
      }
    }
  }

  const adj: number[][] = adjSets.map((s) => Array.from(s));
  const index: number[] = Array.from({ length: n }, () => -1);
  const lowlink: number[] = Array.from({ length: n }, () => 0);
  const onStack: boolean[] = Array.from({ length: n }, () => false);
  const tarjanStack: number[] = [];
  const rawSccs: number[][] = [];
  let nextIndex = 0;

  // Iterative Tarjan DFS
  for (let start = 0; start < n; start++) {
    if (index[start] !== -1) continue;
    const callStack: { v: number; edgeIdx: number }[] = [{ v: start, edgeIdx: 0 }];
    index[start] = lowlink[start] = nextIndex++;
    tarjanStack.push(start);
    onStack[start] = true;

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const v = frame.v;
      const neighbors = adj[v];
      if (frame.edgeIdx < neighbors.length) {
        const w = neighbors[frame.edgeIdx++];
        if (index[w] === -1) {
          index[w] = lowlink[w] = nextIndex++;
          tarjanStack.push(w);
          onStack[w] = true;
          callStack.push({ v: w, edgeIdx: 0 });
        } else if (onStack[w]) {
          if (index[w] < lowlink[v]) lowlink[v] = index[w];
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          if (lowlink[v] < lowlink[parent]) lowlink[parent] = lowlink[v];
        }
        if (lowlink[v] === index[v]) {
          const comp: number[] = [];
          while (tarjanStack.length > 0) {
            const w = tarjanStack.pop()!;
            onStack[w] = false;
            comp.push(w);
            if (w === v) break;
          }
          comp.sort((a, b) => a - b);
          rawSccs.push(comp);
        }
      }
    }
  }

  // Tarjan emits SCCs in reverse topological order; reverse to get sources -> sinks
  rawSccs.reverse();

  const gateToScc: number[] = Array.from({ length: n }, () => 0);
  const sccs: CombinationalScc[] = rawSccs.map((comp, sccIdx) => {
    for (const gi of comp) gateToScc[gi] = sccIdx;
    return {
      gates: comp.map((gi) => gates[gi]),
      isCyclic: comp.length > 1 || hasSelfLoop[comp[0]],
      ownedNets: [],
    };
  });

  // Assign each driven net to its last topological driving SCC so multi-driver nets
  // are resolved only once all upstream driving SCCs have produced their values.
  for (const netId of netWidth.keys()) {
    const drivers = netDrivers.get(netId);
    if (!drivers || drivers.length === 0) continue;
    let lastScc = 0;
    for (const d of drivers) {
      if (gateToScc[d] > lastScc) lastScc = gateToScc[d];
    }
    sccs[lastScc].ownedNets.push(netId);
  }

  return sccs;
}

/** Build connectivity graph from wires, pin positions, T-junctions, wire net labels, and tunnels */
function buildNetGraph(circuit: CircuitDocument, project: ProjectDocument): NetGraph {
  const uf = new UnionFind();
  const gatePins = new Map<string, PinDef[]>();
  const posToNode = new Map<string, string>();

  const pinNodes: { key: string; gateId: string; pin: PinDef; pos: Point }[] = [];

  for (const gate of circuit.gates) {
    const pins = getGatePins(gate, project);
    gatePins.set(gate.id, pins);
    for (const pin of pins) {
      const pKey = pinKey(gate.id, pin.id);
      const node = `pin:${pKey}`;
      uf.find(node);
      const pos = getPinWorldPos(gate, pin);
      pinNodes.push({ key: pKey, gateId: gate.id, pin, pos });

      const pk = ptKey(pos);
      const existing = posToNode.get(pk);
      if (existing) uf.union(existing, node);
      else posToNode.set(pk, node);

      // Tunnels connect wirelessly by netName
      if (gate.type === 'TUNNEL' && gate.props.netName?.trim()) {
        const netNode = `label:${gate.props.netName.trim()}`;
        uf.union(node, netNode);
      }
    }
  }

  // Register wires and their explicit endpoint refs + geometric connections
  for (const wire of circuit.wires) {
    const wNode = `wire:${wire.id}`;
    uf.find(wNode);

    if (wire.from) {
      uf.union(wNode, `pin:${pinKey(wire.from.gateId, wire.from.pinId)}`);
    }
    if (wire.to) {
      uf.union(wNode, `pin:${pinKey(wire.to.gateId, wire.to.pinId)}`);
    }
    if (wire.netLabel?.trim()) {
      uf.union(wNode, `label:${wire.netLabel.trim()}`);
    }

    // Connect endpoints to pins or other wire endpoints at identical coordinates
    const endpoints: Point[] = [];
    if (wire.points.length > 0) {
      endpoints.push(wire.points[0]);
      if (wire.points.length > 1) endpoints.push(wire.points[wire.points.length - 1]);
    }
    for (const ep of endpoints) {
      const pk = ptKey(ep);
      const existing = posToNode.get(pk);
      if (existing) uf.union(existing, wNode);
      else posToNode.set(pk, wNode);
    }
  }

  // T-junction detection: a FREE wire endpoint (not bound to a pin) landing onto another wire's segment connects them.
  // Passing wires with explicit from/to pin refs must NEVER short-circuit unrelated pins or wires they pass beside!
  for (let i = 0; i < circuit.wires.length; i++) {
    const wa = circuit.wires[i];
    if (wa.points.length < 2) continue;
    const freeEnds: Point[] = [];
    if (!wa.from) freeEnds.push(wa.points[0]);
    if (!wa.to) freeEnds.push(wa.points[wa.points.length - 1]);
    if (freeEnds.length === 0) continue;

    for (let j = 0; j < circuit.wires.length; j++) {
      if (i === j) continue;
      const wb = circuit.wires[j];
      for (let k = 0; k < wb.points.length - 1; k++) {
        for (const ep of freeEnds) {
          if (pointOnSegment(ep, wb.points[k], wb.points[k + 1], 4)) {
            uf.union(`wire:${wa.id}`, `wire:${wb.id}`);
          }
        }
      }
    }
  }

  const pinToNet = new Map<string, string>();
  const wireToNet = new Map<string, string>();
  const netLabelToNet = new Map<string, string>();
  const netPins = new Map<string, { gateId: string; pin: PinDef }[]>();
  const netWidth = new Map<string, number>();

  for (const pn of pinNodes) {
    const root = uf.find(`pin:${pn.key}`);
    pinToNet.set(pn.key, root);
    let arr = netPins.get(root);
    if (!arr) {
      arr = [];
      netPins.set(root, arr);
    }
    arr.push({ gateId: pn.gateId, pin: pn.pin });
    const prevW = netWidth.get(root) ?? 0;
    if (pn.pin.bitWidth > prevW) netWidth.set(root, pn.pin.bitWidth);
  }

  for (const wire of circuit.wires) {
    const root = uf.find(`wire:${wire.id}`);
    wireToNet.set(wire.id, root);
    if (wire.netLabel?.trim()) {
      netLabelToNet.set(wire.netLabel.trim(), root);
    }
    if (!netWidth.has(root)) netWidth.set(root, 1);
  }

  for (const gate of circuit.gates) {
    if (gate.type === 'TUNNEL' && gate.props.netName?.trim()) {
      const name = gate.props.netName.trim();
      netLabelToNet.set(name, uf.find(`label:${name}`));
    }
  }

  // Compute stable driver-pin signature per net so gate-level feedback latches retain state across edits & ticks
  const netSig = new Map<string, string>();
  for (const [netId, pins] of netPins.entries()) {
    const drivers: string[] = [];
    for (const p of pins) {
      if (p.pin.dir === 'out') drivers.push(pinKey(p.gateId, p.pin.id));
    }
    if (drivers.length > 0) {
      drivers.sort();
      netSig.set(netId, drivers.join(','));
    }
  }

  const sccs = computeCombinationalSccs(circuit.gates, netPins, netWidth);

  return { pinToNet, wireToNet, netLabelToNet, netPins, netWidth, netSig, gatePins, sccs };
}

export interface RuntimeInputOverride {
  value?: string;
  pressed?: boolean;
  clockHigh?: boolean;
}

export interface CompiledCircuit {
  circuit: CircuitDocument;
  graph: NetGraph;
  subCompiled: Record<string, CompiledCircuit>;
}

/**
 * Pre-compile a circuit's connectivity graph (Union-Find netlist, pin tables, and nested subcircuits)
 * once so subsequent simulation ticks run with zero netlist rebuilding overhead.
 */
export function compileCircuit(
  circuit: CircuitDocument,
  project: ProjectDocument,
  visited = new Set<string>(),
): CompiledCircuit {
  const graph = buildNetGraph(circuit, project);
  const subCompiled: Record<string, CompiledCircuit> = {};
  const nextVisited = new Set(visited);
  nextVisited.add(circuit.id);

  for (const gate of circuit.gates) {
    if (gate.type === 'SUBCIRCUIT' && gate.props.subcircuitId) {
      const subId = gate.props.subcircuitId;
      if (subCompiled[subId] || nextVisited.has(subId)) continue;
      const subDoc = project.circuits[subId];
      if (subDoc && !subDoc.isStub) {
        subCompiled[subId] = compileCircuit(subDoc, project, nextVisited);
      }
    }
  }

  return { circuit, graph, subCompiled };
}

export interface SimulateOptions {
  /** Override values for MODULE_IN ports (used when simulating a subcircuit) */
  externalInputs?: Record<string, LogicValue>;
  /** Lightweight runtime overrides for TOGGLE / BUTTON / CLOCK / MODULE_IN (avoids cloning ProjectDocument) */
  runtimeInputs?: Record<string, RuntimeInputOverride>;
  /** Recursion depth guard to prevent infinite cyclic module instantiation */
  depth?: number;
  /** Advance sequential edge-triggered elements on rising clock edges */
  commitSequential?: boolean;
  /** Internal guard to avoid nested unknown-X loop probes inside subcircuit probes */
  skipUnknownLoopProbe?: boolean;
  /** Persist settled net values into seqState.prevNetValues even when commitSequential is false */
  persistNetValues?: boolean;
  /** Internal counter for bounded asynchronous ripple-clock cascading within a single tick */
  seqCascadeDepth?: number;
}

const MAX_DEPTH = 12;
const MAX_SEQ_CASCADE = 16;
const MAX_DELTA_ITERATIONS = 48;
const MAX_PROBE_ITERATIONS = 24;

export function simulateCircuit(
  circuit: CircuitDocument,
  project: ProjectDocument,
  seqState: SequentialState,
  options: SimulateOptions = {},
): SimulationSnapshot {
  const compiled = compileCircuit(circuit, project);
  return simulateCompiledCircuit(compiled, project, seqState, options);
}

export function simulateCompiledCircuit(
  compiled: CompiledCircuit,
  project: ProjectDocument,
  seqState: SequentialState,
  options: SimulateOptions = {},
): SimulationSnapshot {
  const { circuit, graph, subCompiled } = compiled;
  const depth = options.depth ?? 0;
  const commitSequential = options.commitSequential ?? true;

  const netValues = new Map<string, LogicValue>();
  const netXCauses = new Map<string, XCause>();
  const prevNetMap = seqState.prevNetValues;
  for (const [netId, w] of graph.netWidth.entries()) {
    const sig = graph.netSig.get(netId);
    const prev = sig && prevNetMap ? prevNetMap[sig] : undefined;
    netValues.set(netId, prev ? fitValueWidth(prev, w) : makeUniform(BIT_Z, w));
  }

  const gateInternalValues: Record<string, LogicValue> = {};
  const subSnapshots: Record<string, SimulationSnapshot> = {};
  const pinDrivenValues: Record<string, LogicValue> = {};

  // Helper to read an input pin's current net value fitted to pin's width (lower bits / MSB zero-pad if active)
  const makeReadPin =
    (valsMap: Map<string, LogicValue>) =>
    (gateId: string, pinId: string, width: number): LogicValue => {
      const netId = graph.pinToNet.get(pinKey(gateId, pinId));
      if (!netId) return makeUniform(BIT_Z, width);
      const val = valsMap.get(netId);
      if (!val) return makeUniform(BIT_Z, width);
      return fitValueWidth(val, width);
    };
  const readPin = makeReadPin(netValues);

  // Track pending sequential updates to commit at end of stabilization
  const pendingNextReg = new Map<string, LogicValue>();
  const pendingRamWrites: { gateId: string; addr: number; data: number; size: number }[] = [];

  const getSeqResetValue = (gate: GateInstance, width: number): LogicValue => {
    const raw = gate.props.resetValue?.trim();
    if (!raw || raw === '0') return makeUniform(BIT_0, width);
    return fromLiteral(raw, width);
  };

  // Pre-seed registers & RAM in seqState
  for (const gate of circuit.gates) {
    if (
      gate.type === 'SR_LATCH' ||
      gate.type === 'D_LATCH' ||
      gate.type === 'D_FF' ||
      gate.type === 'JK_FF' ||
      gate.type === 'T_FF' ||
      gate.type === 'REGISTER' ||
      gate.type === 'COUNTER' ||
      gate.type === 'SHIFT_REG'
    ) {
      const bw = Math.max(1, gate.props.bitWidth ?? 1);
      if (!seqState.registers[gate.id] || seqState.registers[gate.id].width !== bw) {
        seqState.registers[gate.id] = getSeqResetValue(gate, bw);
      }
    }
    if (gate.type === 'RAM') {
      const size = 1 << clampMemAddrBits(gate.props.addrBits, 4);
      if (!seqState.ramData[gate.id] || seqState.ramData[gate.id].length !== size) {
        seqState.ramData[gate.id] = materializeMemoryArray(
          gate.props,
          size,
          getDataBitMask(gate.props.dataBits),
        );
      }
    }
  }

  let iterations = graph.sccs.length > 0 ? 1 : 0;
  let oscillating = false;

  /**
   * Evaluate a single gate's combinational outputs against `readPinFn`, pushing outputs to `drivePinFn`.
   * Clocked rising-edge sampling (D_FF/JK_FF/T_FF/REGISTER/COUNTER/SHIFT_REG/RAM writes) is performed
   * once after all combinational SCCs have settled so SCC topological ordering is cycle-free across FFs.
   * When `recordSideEffects` is false (used by the read-only cycle-breaking probe),
   * sequential state, pending writes, and snapshot maps are never mutated.
   */
  const evaluateGate = (
    gate: GateInstance,
    readPinFn: (gateId: string, pinId: string, width: number) => LogicValue,
    drivePinFn: (gateId: string, pinId: string, val: LogicValue) => void,
    recordSideEffects: boolean,
    pinStubDriven: Set<string>,
    pinOscSubDriven: Set<string>,
    readExternalPinFn?: (gateId: string, pinId: string, width: number) => LogicValue,
  ) => {
    const p = gate.props;
    const bw = Math.max(1, p.bitWidth ?? 1);
    const rt = options.runtimeInputs?.[gate.id];

    switch (gate.type) {
      case 'MODULE_IN': {
        const ext = options.externalInputs?.[gate.id];
        const valStr = rt?.value ?? p.value ?? '0';
        const val = ext ? resizeValue(ext, bw, BIT_0) : fromLiteral(valStr, bw);
        drivePinFn(gate.id, 'out', val);
        break;
      }
      case 'MODULE_INOUT': {
        const ext = options.externalInputs?.[gate.id];
        const valStr = rt?.value ?? p.value ?? 'Z';
        const val = ext ? fitValueWidth(ext, bw) : fromLiteral(valStr, bw);
        drivePinFn(gate.id, 'io', val);
        break;
      }
      case 'TOGGLE': {
        const valStr = rt?.value ?? p.value ?? '0';
        drivePinFn(gate.id, 'out', fromLiteral(valStr, bw));
        break;
      }
      case 'BUTTON': {
        const pressed = rt?.pressed ?? !!p.pressed;
        drivePinFn(gate.id, 'out', makeUniform(pressed ? BIT_1 : BIT_0, bw));
        break;
      }
      case 'CLOCK': {
        const high = rt?.clockHigh ?? !!p.clockHigh;
        drivePinFn(gate.id, 'out', makeUniform(high ? BIT_1 : BIT_0, bw));
        break;
      }
      case 'CONST': {
        drivePinFn(gate.id, 'out', fromLiteral(p.value ?? '1', bw));
        break;
      }
      case 'MODULE_OUT':
      case 'LED':
      case 'SEVEN_SEG':
      case 'NUM_DISPLAY':
      case 'TUNNEL':
        // Pure sinks or passive nets
        break;

      case 'SPLITTER': {
        const widths = p.splitWidths ?? [1, 1, 1, 1];
        const total = widths.reduce((a, b) => a + b, 0);
        const isSplit = (p.splitMode ?? 'split') === 'split';
        if (isSplit) {
          const busVal = readPinFn(gate.id, 'bus', total);
          let cursor = 0;
          widths.forEach((w, idx) => {
            const slice = busVal.bits.slice(cursor, cursor + w);
            cursor += w;
            drivePinFn(gate.id, `b${idx}`, { width: w, bits: slice });
          });
        } else {
          const merged: Bit[] = [];
          widths.forEach((w, idx) => {
            const part = readPinFn(gate.id, `b${idx}`, w);
            merged.push(...part.bits);
          });
          drivePinFn(gate.id, 'bus', { width: total, bits: merged });
        }
        break;
      }

      case 'BIT_EXT': {
        const inW = Math.max(1, Math.min(64, p.inBitWidth ?? 4));
        const outW = Math.max(1, Math.min(64, p.outBitWidth ?? 8));
        const mode = p.extMode ?? 'sign';
        const val = readPinFn(gate.id, 'in', inW);
        drivePinFn(gate.id, 'out', extendVector(val, inW, outW, mode));
        break;
      }

      case 'IFACE_BUNDLE': {
        const fields = p.interfaceFields ?? [];
        const total = getInterfaceTotalWidth(p);
        const isPack = (p.bundleMode ?? 'pack') === 'pack';
        if (isPack) {
          const merged: Bit[] = [];
          fields.forEach((f, idx) => {
            const part = readPinFn(gate.id, `f_${idx}`, Math.max(1, f.bitWidth));
            merged.push(...part.bits);
          });
          drivePinFn(gate.id, 'bundle', { width: total, bits: merged.length ? merged : [BIT_Z] });
        } else {
          const busVal = readPinFn(gate.id, 'bundle', total);
          let cursor = 0;
          fields.forEach((f, idx) => {
            const w = Math.max(1, f.bitWidth);
            const slice = busVal.bits.slice(cursor, cursor + w);
            cursor += w;
            drivePinFn(gate.id, `f_${idx}`, { width: w, bits: slice });
          });
        }
        break;
      }

      case 'NOT': {
        const a = readPinFn(gate.id, 'in0', bw);
        drivePinFn(gate.id, 'out', vecUnary(a, bitNot));
        break;
      }
      case 'BUF': {
        const a = readPinFn(gate.id, 'in0', bw);
        drivePinFn(gate.id, 'out', vecUnary(a, bitBuf));
        break;
      }
      case 'TRIBUF':
      case 'TRIINV': {
        const a = readPinFn(gate.id, 'in0', bw);
        const enRaw = readPinFn(gate.id, 'en', 1).bits[0];
        const effEn = p.enActiveLow ? bitNot(enRaw) : enRaw;
        const data = gate.type === 'TRIINV' ? vecUnary(a, bitNot) : a;
        const triOut = vecTriBuf(data, effEn);
        if (recordSideEffects) gateInternalValues[gate.id] = triOut;
        drivePinFn(gate.id, 'out', triOut);
        break;
      }
      case 'REDUCE': {
        const a = readPinFn(gate.id, 'in0', bw);
        const op = p.reduceOp ?? 'or';
        drivePinFn(gate.id, 'out', { width: 1, bits: [reduceVector(a, op)] });
        break;
      }
      case 'AND':
      case 'NAND':
      case 'OR':
      case 'NOR':
      case 'XOR':
      case 'XNOR': {
        const n = Math.max(2, Math.min(8, p.inputCount ?? 2));
        const ins: LogicValue[] = [];
        for (let i = 0; i < n; i++) ins.push(readPinFn(gate.id, `in${i}`, bw));
        let out: LogicValue;
        if (gate.type === 'AND' || gate.type === 'NAND') {
          out = vecReduce(ins, bw, bitAnd, BIT_1);
        } else if (gate.type === 'OR' || gate.type === 'NOR') {
          out = vecReduce(ins, bw, bitOr, BIT_0);
        } else {
          out = vecReduce(ins, bw, bitXor, BIT_0);
        }
        if (gate.type === 'NAND' || gate.type === 'NOR' || gate.type === 'XNOR') {
          out = vecUnary(out, bitNot);
        }
        drivePinFn(gate.id, 'out', out);
        break;
      }

      case 'MUX': {
        const { channels, selectBits } = getMuxConfig(p);
        const selVal = readPinFn(gate.id, 'sel', selectBits);
        const selIdx = toUnsignedInt(selVal);
        if (selIdx !== null) {
          if (selIdx >= channels) {
            drivePinFn(gate.id, 'out', makeUniform(BIT_X, bw));
          } else {
            const chosen = readPinFn(gate.id, `d${selIdx}`, bw);
            drivePinFn(gate.id, 'out', vecUnary(chosen, bitBuf));
          }
        } else {
          // Exact 4-state MUX: if all channels compatible with known select bits agree on a bit, emit it!
          const maxCodes = 1 << selectBits;
          const compatible: LogicValue[] = [];
          let hasOutOfRange = false;
          for (let code = 0; code < maxCodes; code++) {
            let match = true;
            for (let b = 0; b < selectBits; b++) {
              const sb = selVal.bits[b];
              const cb = (code >> b) & 1;
              if ((sb === BIT_0 && cb !== 0) || (sb === BIT_1 && cb !== 1)) {
                match = false;
                break;
              }
            }
            if (!match) continue;
            if (code >= channels) {
              hasOutOfRange = true;
              break;
            }
            compatible.push(vecUnary(readPinFn(gate.id, `d${code}`, bw), bitBuf));
          }
          if (hasOutOfRange || compatible.length === 0) {
            drivePinFn(gate.id, 'out', makeUniform(BIT_X, bw));
          } else {
            const bits: Bit[] = new Array(bw);
            for (let b = 0; b < bw; b++) {
              const first = compatible[0].bits[b];
              let agree = first === BIT_0 || first === BIT_1;
              for (let k = 1; agree && k < compatible.length; k++) {
                if (compatible[k].bits[b] !== first) agree = false;
              }
              bits[b] = agree ? first : BIT_X;
            }
            drivePinFn(gate.id, 'out', { width: bw, bits });
          }
        }
        break;
      }

      case 'DEMUX': {
        const { channels, selectBits } = getMuxConfig(p);
        const din = readPinFn(gate.id, 'in', bw);
        const selVal = readPinFn(gate.id, 'sel', selectBits);
        const selIdx = toUnsignedInt(selVal);
        for (let i = 0; i < channels; i++) {
          if (selIdx === null) {
            drivePinFn(gate.id, `y${i}`, makeUniform(BIT_X, bw));
          } else if (i === selIdx) {
            drivePinFn(gate.id, `y${i}`, vecUnary(din, bitBuf));
          } else {
            drivePinFn(gate.id, `y${i}`, makeUniform(BIT_0, bw));
          }
        }
        break;
      }

      case 'DECODER': {
        const selBits = Math.max(1, Math.min(3, p.selectBits ?? 2));
        const outs = 1 << selBits;
        const enRaw = readPinFn(gate.id, 'en', 1).bits[0];
        // Floating EN defaults to active (1) for convenience
        const en = enRaw === BIT_Z ? BIT_1 : enRaw;
        const selVal = readPinFn(gate.id, 'sel', selBits);
        const selIdx = toUnsignedInt(selVal);
        for (let i = 0; i < outs; i++) {
          if (en === BIT_0) {
            drivePinFn(gate.id, `y${i}`, makeUniform(BIT_0, 1));
          } else if (en !== BIT_1 || selIdx === null) {
            drivePinFn(gate.id, `y${i}`, makeUniform(BIT_X, 1));
          } else {
            drivePinFn(gate.id, `y${i}`, makeUniform(i === selIdx ? BIT_1 : BIT_0, 1));
          }
        }
        break;
      }

      case 'PRIORITY_ENCODER': {
        const selBits = Math.max(2, Math.min(3, p.selectBits ?? 2));
        const ins = 1 << selBits;
        let winner = -1;
        let hitUnknown = false;
        for (let i = ins - 1; i >= 0; i--) {
          const b = readPinFn(gate.id, `d${i}`, 1).bits[0];
          if (b === BIT_1) {
            winner = i;
            break;
          }
          if (b === BIT_X) {
            hitUnknown = true;
            break;
          }
        }
        if (winner >= 0) {
          drivePinFn(gate.id, 'y', fromInt(winner, selBits));
          drivePinFn(gate.id, 'valid', { width: 1, bits: [BIT_1] });
        } else if (hitUnknown) {
          drivePinFn(gate.id, 'y', makeUniform(BIT_X, selBits));
          drivePinFn(gate.id, 'valid', { width: 1, bits: [BIT_X] });
        } else {
          drivePinFn(gate.id, 'y', makeUniform(BIT_0, selBits));
          drivePinFn(gate.id, 'valid', { width: 1, bits: [BIT_0] });
        }
        break;
      }

      case 'HALF_ADDER': {
        const a = readPinFn(gate.id, 'a', 1).bits[0];
        const b = readPinFn(gate.id, 'b', 1).bits[0];
        const s = bitXor(a, b);
        const c = bitAnd(a, b);
        drivePinFn(gate.id, 's', { width: 1, bits: [s] });
        drivePinFn(gate.id, 'c', { width: 1, bits: [c] });
        break;
      }

      case 'FULL_ADDER':
      case 'ADDER': {
        const w = gate.type === 'FULL_ADDER' ? 1 : bw;
        const a = readPinFn(gate.id, 'a', w);
        const b = readPinFn(gate.id, 'b', w);
        const hasCin = gate.type === 'FULL_ADDER' || gate.props.hasCarryIn !== false;
        const cinRaw = hasCin ? readPinFn(gate.id, 'cin', 1).bits[0] : BIT_0;
        const cin = cinRaw === BIT_Z ? BIT_0 : cinRaw;
        const { sum, cout } = addVectors(a, b, cin, w);
        drivePinFn(gate.id, 's', sum);
        drivePinFn(gate.id, 'cout', { width: 1, bits: [cout] });
        break;
      }

      case 'SUBTRACTOR': {
        const a = readPinFn(gate.id, 'a', bw);
        const b = readPinFn(gate.id, 'b', bw);
        const hasBin = p.hasBorrowIn === true;
        const binRaw = hasBin ? readPinFn(gate.id, 'bin', 1).bits[0] : BIT_0;
        const bin = binRaw === BIT_Z ? BIT_0 : binRaw;
        const { diff, bout } = subtractVectors(a, b, bin, bw);
        drivePinFn(gate.id, 'd', diff);
        drivePinFn(gate.id, 'bout', { width: 1, bits: [bout] });
        break;
      }

      case 'MULTIPLIER': {
        const outW = Math.max(1, Math.min(64, p.outBitWidth ?? Math.min(64, bw * 2)));
        const a = readPinFn(gate.id, 'a', bw);
        const b = readPinFn(gate.id, 'b', bw);
        drivePinFn(gate.id, 'p', multiplyVectors(a, b, bw, outW, Boolean(p.signed)));
        break;
      }

      case 'SHIFTER': {
        const shamtW = Math.max(1, Math.ceil(Math.log2(Math.max(2, bw))));
        const a = readPinFn(gate.id, 'in', bw);
        const shamtRaw = readPinFn(gate.id, 'shamt', shamtW);
        const shamt: LogicValue = {
          width: shamtW,
          bits: shamtRaw.bits.map((b) => (b === BIT_Z ? BIT_0 : b)),
        };
        const mode = p.shiftMode ?? 'shl';
        drivePinFn(gate.id, 'out', shiftVector(a, shamt, bw, mode));
        break;
      }

      case 'COMPARATOR': {
        const a = readPinFn(gate.id, 'a', bw);
        const b = readPinFn(gate.id, 'b', bw);
        const { lt, eq, gt } = compareVectors(a, b, bw, Boolean(p.signed));
        drivePinFn(gate.id, 'lt', { width: 1, bits: [lt] });
        drivePinFn(gate.id, 'eq', { width: 1, bits: [eq] });
        drivePinFn(gate.id, 'gt', { width: 1, bits: [gt] });
        break;
      }

      case 'SR_LATCH': {
        const s = readPinFn(gate.id, 's', 1).bits[0];
        const r = readPinFn(gate.id, 'r', 1).bits[0];
        let q = seqState.registers[gate.id] ?? makeUniform(BIT_0, 1);
        if (s === BIT_1 && r === BIT_1) {
          q = makeUniform(BIT_X, 1);
        } else if (s === BIT_1 && (r === BIT_0 || r === BIT_Z)) {
          q = makeUniform(BIT_1, 1);
        } else if (r === BIT_1 && (s === BIT_0 || s === BIT_Z)) {
          q = makeUniform(BIT_0, 1);
        }
        if (recordSideEffects) {
          if (commitSequential) seqState.registers[gate.id] = q;
          gateInternalValues[gate.id] = q;
        }
        drivePinFn(gate.id, 'q', q);
        drivePinFn(gate.id, 'qn', vecUnary(q, bitNot));
        break;
      }

      case 'D_LATCH': {
        const d = readPinFn(gate.id, 'd', bw);
        const en = readPinFn(gate.id, 'en', 1).bits[0];
        let q = seqState.registers[gate.id] ?? makeUniform(BIT_0, bw);
        if (en === BIT_1) {
          q = vecUnary(d, bitBuf);
          if (recordSideEffects && commitSequential) seqState.registers[gate.id] = q;
        } else if (en === BIT_X) {
          q = makeUniform(BIT_X, bw);
        }
        if (recordSideEffects) gateInternalValues[gate.id] = q;
        drivePinFn(gate.id, 'q', q);
        drivePinFn(gate.id, 'qn', vecUnary(q, bitNot));
        break;
      }

      case 'D_FF':
      case 'JK_FF':
      case 'T_FF':
      case 'REGISTER':
      case 'COUNTER':
      case 'SHIFT_REG': {
        const resetVal = getSeqResetValue(gate, bw);
        const qCur = seqState.registers[gate.id] ?? resetVal;
        const rstPin =
          gate.type === 'REGISTER' || gate.type === 'COUNTER' || gate.type === 'SHIFT_REG'
            ? 'clr'
            : 'rst';
        const isSyncReset = Boolean(gate.props.syncReset);
        let qOut = qCur;
        if (!isSyncReset) {
          const rst = readPinFn(gate.id, rstPin, 1).bits[0];
          const rstActive = gate.props.resetActiveLow ? rst === BIT_0 : rst === BIT_1;
          if (rstActive) {
            qOut = resetVal;
          }
        }

        if (recordSideEffects) gateInternalValues[gate.id] = qOut;
        drivePinFn(gate.id, 'q', qOut);
        if (gate.type === 'D_FF' || gate.type === 'JK_FF' || gate.type === 'T_FF') {
          drivePinFn(gate.id, 'qn', vecUnary(qOut, bitNot));
        } else if (gate.type === 'COUNTER') {
          const curU = toUnsignedInt(qOut);
          const maxVal = (1 << bw) - 1;
          const ovf: Bit = curU === null ? BIT_X : curU === maxVal ? BIT_1 : BIT_0;
          drivePinFn(gate.id, 'ovf', { width: 1, bits: [ovf] });
        } else if (gate.type === 'SHIFT_REG') {
          const dir = gate.props.shiftDir ?? 'right';
          const soutBit = dir === 'left' ? qOut.bits[bw - 1] : qOut.bits[0];
          drivePinFn(gate.id, 'sout', { width: 1, bits: [soutBit ?? BIT_0] });
        }
        break;
      }

      case 'RAM': {
        const ab = clampMemAddrBits(p.addrBits, 4);
        const db = Math.max(1, Math.min(32, p.dataBits ?? 4));
        const size = 1 << ab;
        const mem = seqState.ramData[gate.id] ?? new Array<number>(size).fill(0);
        const addrVal = readPinFn(gate.id, 'addr', ab);
        const addr = toUnsignedInt(addrVal);
        const oeRaw = readPinFn(gate.id, 'oe', 1).bits[0];
        const oe = oeRaw === BIT_Z ? BIT_1 : oeRaw;

        if (oe === BIT_0) {
          drivePinFn(gate.id, 'dout', makeUniform(BIT_Z, db));
        } else if (oe !== BIT_1 || addr === null) {
          drivePinFn(gate.id, 'dout', makeUniform(BIT_X, db));
        } else {
          drivePinFn(gate.id, 'dout', fromInt(mem[addr % size] ?? 0, db));
        }
        break;
      }

      case 'ROM': {
        const ab = clampMemAddrBits(p.addrBits, 4);
        const db = Math.max(1, Math.min(32, p.dataBits ?? 4));
        const size = 1 << ab;
        const addrVal = readPinFn(gate.id, 'addr', ab);
        const addr = toUnsignedInt(addrVal);
        const oeRaw = readPinFn(gate.id, 'oe', 1).bits[0];
        const oe = oeRaw === BIT_Z ? BIT_1 : oeRaw;
        if (oe === BIT_0) {
          drivePinFn(gate.id, 'dout', makeUniform(BIT_Z, db));
        } else if (oe !== BIT_1 || addr === null) {
          drivePinFn(gate.id, 'dout', makeUniform(BIT_X, db));
        } else {
          drivePinFn(gate.id, 'dout', fromInt(readMemoryWord(p, addr % size), db));
        }
        break;
      }

      case 'SUBCIRCUIT': {
        const subId = p.subcircuitId;
        const subDoc = subId ? project.circuits[subId] : undefined;
        if (!subDoc || depth >= MAX_DEPTH) break;
        if (subDoc.isStub) {
          // Unimplemented HDL external module stub outputs X (cause: 'stub') on output pins
          const pins = graph.gatePins.get(gate.id) ?? [];
          for (const pin of pins) {
            if (pin.dir === 'out') {
              const pk = pinKey(gate.id, pin.id);
              drivePinFn(gate.id, pin.id, makeUniform(BIT_X, pin.bitWidth));
              pinStubDriven.add(pk);
              pinOscSubDriven.delete(pk);
            }
          }
          break;
        }

        if (!seqState.subStates[gate.id]) {
          seqState.subStates[gate.id] = createEmptySequentialState();
        }
        const subSeq = seqState.subStates[gate.id];
        const extInputs: Record<string, LogicValue> = {};
        const pins = graph.gatePins.get(gate.id) ?? [];
        for (const pin of pins) {
          if (pin.dir === 'in') {
            extInputs[pin.id] = readPinFn(gate.id, pin.id, pin.bitWidth);
          } else if (pin.dir === 'inout') {
            extInputs[pin.id] = readExternalPinFn
              ? readExternalPinFn(gate.id, pin.id, pin.bitWidth)
              : makeUniform(BIT_Z, pin.bitWidth);
          }
        }

        const subComp = subCompiled[subId!] ?? compileCircuit(subDoc, project);
        const snap = simulateCompiledCircuit(subComp, project, subSeq, {
          externalInputs: extInputs,
          depth: depth + 1,
          commitSequential: false, // commit subcircuit sequential once parent stabilizes
          skipUnknownLoopProbe: !recordSideEffects,
        });
        if (recordSideEffects) subSnapshots[gate.id] = snap;

        // Read MODULE_OUT and MODULE_INOUT internal drive values from subcircuit snapshot
        for (const pin of pins) {
          if (pin.dir === 'out') {
            const pk = pinKey(gate.id, pin.id);
            const childPinKey = pinKey(pin.id, 'in');
            const outVal = snap.pinValues[childPinKey] ?? makeUniform(BIT_Z, pin.bitWidth);
            drivePinFn(gate.id, pin.id, fitValueWidth(outVal, pin.bitWidth));
            pinStubDriven.delete(pk);
            if (snap.pinXCauses?.[childPinKey] === 'oscillation') {
              pinOscSubDriven.add(pk);
            } else {
              pinOscSubDriven.delete(pk);
            }
          } else if (pin.dir === 'inout') {
            const pk = pinKey(gate.id, pin.id);
            const internalDrive =
              snap.inoutInternalDrives?.[pin.id] ?? makeUniform(BIT_Z, pin.bitWidth);
            drivePinFn(gate.id, pin.id, fitValueWidth(internalDrive, pin.bitWidth));
            pinStubDriven.delete(pk);
            pinOscSubDriven.delete(pk);
          }
        }
        break;
      }
    }
  };

  // Per-net driver table (netId -> Map<driverPinKey, LogicValue>) preserved across topological SCCs
  const netDriverValues = new Map<string, Map<string, LogicValue>>();
  const pinStubDriven = new Set<string>();
  const pinOscSubDriven = new Set<string>();

  const drivePin = (gateId: string, pinId: string, val: LogicValue) => {
    const pk = pinKey(gateId, pinId);
    pinDrivenValues[pk] = val;
    const netId = graph.pinToNet.get(pk);
    if (!netId) return;
    let map = netDriverValues.get(netId);
    if (!map) {
      map = new Map<string, LogicValue>();
      netDriverValues.set(netId, map);
    }
    map.set(pk, val);
  };

  /** Resolve all drivers on a pin's net EXCEPT the pin itself (prevents bidirectional inout echo-back) */
  const readExternalPin = (gateId: string, pinId: string, width: number): LogicValue => {
    const pk = pinKey(gateId, pinId);
    const netId = graph.pinToNet.get(pk);
    if (!netId) return makeUniform(BIT_Z, width);
    const driverMap = netDriverValues.get(netId);
    if (!driverMap) return makeUniform(BIT_Z, width);
    const others: LogicValue[] = [];
    for (const [drvPk, val] of driverMap.entries()) {
      if (drvPk !== pk) others.push(val);
    }
    if (others.length === 0) return makeUniform(BIT_Z, width);
    return fitValueWidth(resolveValues(others, graph.netWidth.get(netId) ?? width), width);
  };

  const resolveOwnedNet = (netId: string): { changed: boolean; isOscSub: boolean } => {
    const w = graph.netWidth.get(netId) ?? 1;
    const driverMap = netDriverValues.get(netId);
    const drivers: LogicValue[] = [];
    let hasOscSub = false;
    let hasStub = false;
    if (driverMap) {
      for (const [pk, val] of driverMap.entries()) {
        drivers.push(val);
        if (pinOscSubDriven.has(pk)) hasOscSub = true;
        if (pinStubDriven.has(pk)) hasStub = true;
      }
    }
    const nextVal = resolveValues(drivers, w);
    const prevVal = netValues.get(netId);
    const changed = !valuesEqual(prevVal, nextVal);
    if (changed) {
      netValues.set(netId, nextVal);
    }
    if (nextVal.bits.includes(BIT_X)) {
      if (hasBusContention(drivers, w)) {
        netXCauses.set(netId, 'conflict');
      } else if (hasOscSub) {
        netXCauses.set(netId, 'oscillation');
      } else if (hasStub) {
        netXCauses.set(netId, 'stub');
      } else {
        netXCauses.set(netId, 'unknown');
      }
    } else {
      netXCauses.delete(netId);
    }
    return { changed, isOscSub: hasOscSub };
  };

  const allowBistableReset = Boolean(seqState.resetUnknownLoops && commitSequential);

  // Evaluate SCCs in exact topological order:
  // - Acyclic upstream logic (e.g. CLK -> ~CLK inverter, forward transmission gates) settles in 1 pass
  //   before downstream cyclic feedback latches run, eliminating 1-delta skew glitches/false oscillations.
  // - Each cyclic SCC iterates locally to a fixed point; any remaining 'unknown' X nets or unconverged
  //   transient cycles are analyzed via a 2-step cycle-breaking probe (open-loop clamp -> free-running)
  //   that cleanly distinguishes true oscillators from bistable latches and uniquely determined loops.
  for (const scc of graph.sccs) {
    if (!scc.isCyclic) {
      for (const gate of scc.gates) {
        evaluateGate(
          gate,
          readPin,
          drivePin,
          true,
          pinStubDriven,
          pinOscSubDriven,
          readExternalPin,
        );
      }
      for (const netId of scc.ownedNets) {
        resolveOwnedNet(netId);
      }
      continue;
    }

    let unconverged = false;
    let lastChangedNets = new Set<string>();
    for (let iter = 0; iter < MAX_DELTA_ITERATIONS; iter++) {
      if (iter + 1 > iterations) iterations = iter + 1;
      for (const gate of scc.gates) {
        evaluateGate(
          gate,
          readPin,
          drivePin,
          true,
          pinStubDriven,
          pinOscSubDriven,
          readExternalPin,
        );
      }
      let changed = false;
      const changedNets = new Set<string>();
      for (const netId of scc.ownedNets) {
        if (resolveOwnedNet(netId).changed) {
          changedNets.add(netId);
          changed = true;
        }
      }
      if (!changed) break;
      if (iter === MAX_DELTA_ITERATIONS - 1) {
        unconverged = true;
        lastChangedNets = changedNets;
      }
    }

    if (unconverged) {
      if (options.skipUnknownLoopProbe) {
        oscillating = true;
        for (const netId of lastChangedNets) {
          const w = graph.netWidth.get(netId) ?? 1;
          netValues.set(netId, makeUniform(BIT_X, w));
          netXCauses.set(netId, 'oscillation');
        }
        continue;
      }
      // Mark unconverged nets as candidate 'unknown' X so the cycle-breaking probe below tests
      // whether this SCC genuinely has no stable fixed point (true oscillator) vs. a bistable latch
      // with a circulating synchronous glitch.
      for (const netId of lastChangedNets) {
        const w = graph.netWidth.get(netId) ?? 1;
        const driverMap = netDriverValues.get(netId);
        let hasOscSub = false;
        if (driverMap) {
          for (const pk of driverMap.keys()) {
            if (pinOscSubDriven.has(pk)) hasOscSub = true;
          }
        }
        netValues.set(netId, makeUniform(BIT_X, w));
        if (hasOscSub) {
          netXCauses.set(netId, 'oscillation');
          oscillating = true;
        } else {
          netXCauses.set(netId, 'unknown');
        }
      }
    }

    if (options.skipUnknownLoopProbe) continue;

    const probeTargets: string[] = [];
    for (const netId of scc.ownedNets) {
      if (netXCauses.get(netId) === 'unknown' && netValues.get(netId)?.bits.includes(BIT_X)) {
        probeTargets.push(netId);
      }
    }
    if (probeTargets.length === 0) continue;

    const ownedSet = new Set(scc.ownedNets);
    const probePasses = Math.min(128, Math.max(MAX_PROBE_ITERATIONS, scc.gates.length * 3 + 4));
    const watchWindow = Math.min(probePasses, Math.max(6, scc.gates.length + 2));

    const runSccProbe = (seedBit: Bit) => {
      const pVals = new Map<string, LogicValue>();
      const pDriverVals = new Map<string, Map<string, LogicValue>>();
      for (const nid of scc.ownedNets) {
        const v = netValues.get(nid);
        if (v) pVals.set(nid, v);
        const existingDrivers = netDriverValues.get(nid);
        pDriverVals.set(nid, existingDrivers ? new Map(existingDrivers) : new Map());
      }

      const pReadPin = (gateId: string, pinId: string, width: number): LogicValue => {
        const netId = graph.pinToNet.get(pinKey(gateId, pinId));
        if (!netId) return makeUniform(BIT_Z, width);
        const val = pVals.get(netId) ?? netValues.get(netId);
        if (!val) return makeUniform(BIT_Z, width);
        return fitValueWidth(val, width);
      };

      const dummyStub = new Set<string>();
      const dummyOsc = new Set<string>();

      const stepRelax = (clamped: Set<string>, maxPasses: number) => {
        let converged = false;
        const togglingNets = new Set<string>();
        const watchStart = maxPasses - watchWindow;

        for (let pass = 0; pass < maxPasses; pass++) {
          let changed = false;
          const passChanged = new Set<string>();

          const pDrivePin = (gateId: string, pinId: string, val: LogicValue) => {
            const pk = pinKey(gateId, pinId);
            const netId = graph.pinToNet.get(pk);
            if (!netId || !ownedSet.has(netId)) return;
            let dMap = pDriverVals.get(netId);
            if (!dMap) {
              dMap = new Map<string, LogicValue>();
              pDriverVals.set(netId, dMap);
            }
            dMap.set(pk, val);
            if (clamped.has(netId)) return;
            const w = graph.netWidth.get(netId) ?? val.width;
            const nextVal = resolveValues(Array.from(dMap.values()), w);
            const prevVal = pVals.get(netId);
            if (!valuesEqual(prevVal, nextVal)) {
              pVals.set(netId, nextVal);
              passChanged.add(netId);
              changed = true;
            }
          };

          const pReadExternalPin = (gateId: string, pinId: string, width: number): LogicValue => {
            const pk = pinKey(gateId, pinId);
            const netId = graph.pinToNet.get(pk);
            if (!netId) return makeUniform(BIT_Z, width);
            const dMap = pDriverVals.get(netId);
            if (!dMap) return makeUniform(BIT_Z, width);
            const others: LogicValue[] = [];
            for (const [drvPk, val] of dMap.entries()) {
              if (drvPk !== pk) others.push(val);
            }
            if (others.length === 0) return makeUniform(BIT_Z, width);
            return fitValueWidth(resolveValues(others, graph.netWidth.get(netId) ?? width), width);
          };

          for (const gate of scc.gates) {
            evaluateGate(gate, pReadPin, pDrivePin, false, dummyStub, dummyOsc, pReadExternalPin);
          }

          if (!changed) {
            converged = true;
            togglingNets.clear();
            break;
          }
          if (pass >= watchStart) {
            for (const nid of passChanged) togglingNets.add(nid);
          }
        }
        return { converged, togglingNets };
      };

      // Step 1: Cycle-breaking open-loop seeding.
      // Clamp one still-X net at a time and propagate through the SCC so every feedback cycle
      // reaches a self-consistent open-loop state regardless of gate ordering or multi-driver nets.
      const clamped = new Set<string>();
      const openLoopPasses = Math.min(48, Math.max(12, scc.gates.length + 2));
      for (const nid of probeTargets) {
        const cur = pVals.get(nid);
        if (!cur || !cur.bits.includes(BIT_X)) continue;
        clamped.add(nid);
        pVals.set(nid, {
          width: cur.width,
          bits: cur.bits.map((b) => (b === BIT_X ? seedBit : b)),
        });
        stepRelax(clamped, openLoopPasses);
      }

      // Step 2: Unclamp all seeded nets and run free-running Gauss-Seidel relaxation.
      // Bistable latches stay locked at their consistent fixed point (0 changes -> converged!),
      // uniquely determined loops converge to the same bit for both seeds,
      // and genuine oscillators keep toggling indefinitely.
      const { converged, togglingNets } = stepRelax(new Set<string>(), probePasses);
      return { values: pVals, converged, togglingNets };
    };

    const probe0 = runSccProbe(BIT_0);
    const probe1 = runSccProbe(BIT_1);
    let sccOscillating = false;
    let anyResolved = false;

    for (const netId of probeTargets) {
      if (probe0.togglingNets.has(netId) || probe1.togglingNets.has(netId)) {
        oscillating = true;
        sccOscillating = true;
        const w = graph.netWidth.get(netId) ?? 1;
        netValues.set(netId, makeUniform(BIT_X, w));
        netXCauses.set(netId, 'oscillation');
        continue;
      }
      const cur = netValues.get(netId);
      const v0 = probe0.values.get(netId);
      const v1 = probe1.values.get(netId);
      if (!cur || !v0 || !v1) continue;

      let changedBits = false;
      const nextBits = cur.bits.slice();
      for (let b = 0; b < cur.width; b++) {
        if (cur.bits[b] !== BIT_X) continue;
        const b0 = v0.bits[b];
        const b1 = v1.bits[b];
        if (b0 === b1 && (b0 === BIT_0 || b0 === BIT_1)) {
          nextBits[b] = b0;
          changedBits = true;
        } else if (
          allowBistableReset &&
          probe0.converged &&
          probe1.converged &&
          (b0 === BIT_0 || b0 === BIT_1)
        ) {
          nextBits[b] = b0;
          changedBits = true;
        }
      }
      if (changedBits) {
        const nextVal: LogicValue = { width: cur.width, bits: nextBits };
        netValues.set(netId, nextVal);
        anyResolved = true;
        if (!nextBits.includes(BIT_X)) {
          netXCauses.delete(netId);
        }
      }
    }

    // Refresh gateInternalValues / subSnapshots / pinDrivenValues / netDriverValues for this SCC
    if (anyResolved && !sccOscillating) {
      for (const gate of scc.gates) {
        evaluateGate(gate, readPin, drivePin, true, pinStubDriven, pinOscSubDriven);
      }
    }
  }

  if (commitSequential && seqState.resetUnknownLoops) {
    seqState.resetUnknownLoops = false;
  }

  // Persist settled non-oscillating net values so gate-level feedback latches retain state across ticks
  if (!options.skipUnknownLoopProbe && (commitSequential || options.persistNetValues)) {
    if (!seqState.prevNetValues) seqState.prevNetValues = {};
    for (const [netId, sig] of graph.netSig.entries()) {
      if (netXCauses.get(netId) === 'oscillation') continue;
      const val = netValues.get(netId);
      if (!val || val.bits.every((b) => b === BIT_Z)) {
        delete seqState.prevNetValues[sig];
      } else {
        seqState.prevNetValues[sig] = val;
      }
    }
  }

  // Sample edge-triggered sequential inputs against the final settled combinational net values,
  // then commit sequential state transitions.
  if (commitSequential) {
    for (const gate of circuit.gates) {
      const p = gate.props;
      const bw = Math.max(1, p.bitWidth ?? 1);
      if (
        gate.type === 'D_FF' ||
        gate.type === 'JK_FF' ||
        gate.type === 'T_FF' ||
        gate.type === 'REGISTER' ||
        gate.type === 'COUNTER' ||
        gate.type === 'SHIFT_REG'
      ) {
        const resetVal = getSeqResetValue(gate, bw);
        const qCur = seqState.registers[gate.id] ?? resetVal;
        const rstPin =
          gate.type === 'REGISTER' || gate.type === 'COUNTER' || gate.type === 'SHIFT_REG'
            ? 'clr'
            : 'rst';
        const rst = readPin(gate.id, rstPin, 1).bits[0];
        const rstActive = p.resetActiveLow ? rst === BIT_0 : rst === BIT_1;
        const isSyncReset = Boolean(p.syncReset);
        const clk = readPin(gate.id, 'clk', 1).bits[0];
        const prevClk = seqState.prevClock[gate.id] ?? BIT_0;
        const rising = prevClk === BIT_0 && clk === BIT_1;

        if (!isSyncReset && rstActive) {
          pendingNextReg.set(gate.id, resetVal);
        } else if (rising) {
          if (isSyncReset && rstActive) {
            pendingNextReg.set(gate.id, resetVal);
          } else if (gate.type === 'D_FF' || gate.type === 'REGISTER') {
            const hasEn = p.hasEnable !== false;
            const enRaw = hasEn ? readPin(gate.id, 'en', 1).bits[0] : BIT_1;
            const en = enRaw === BIT_Z ? BIT_1 : enRaw;
            if (en === BIT_1) {
              const d = readPin(gate.id, 'd', bw);
              pendingNextReg.set(gate.id, vecUnary(d, bitBuf));
            }
          } else if (gate.type === 'JK_FF') {
            const j = readPin(gate.id, 'j', 1).bits[0];
            const k = readPin(gate.id, 'k', 1).bits[0];
            const cur = qCur.bits[0];
            let nextBit: Bit = cur;
            if (j === BIT_0 && k === BIT_0) nextBit = cur;
            else if (j === BIT_0 && k === BIT_1) nextBit = BIT_0;
            else if (j === BIT_1 && k === BIT_0) nextBit = BIT_1;
            else if (j === BIT_1 && k === BIT_1) nextBit = bitNot(cur);
            else nextBit = BIT_X;
            pendingNextReg.set(gate.id, { width: 1, bits: [nextBit] });
          } else if (gate.type === 'T_FF') {
            const t = readPin(gate.id, 't', 1).bits[0];
            const cur = qCur.bits[0];
            let nextBit: Bit = cur;
            if (t === BIT_1) nextBit = bitNot(cur);
            else if (t === BIT_X) nextBit = BIT_X;
            pendingNextReg.set(gate.id, { width: 1, bits: [nextBit] });
          } else if (gate.type === 'COUNTER') {
            const enRaw = readPin(gate.id, 'en', 1).bits[0];
            const en = enRaw === BIT_Z ? BIT_1 : enRaw;
            if (en === BIT_1) {
              const curU = toUnsignedInt(qCur);
              const maxMask = (1 << bw) - 1;
              const nextU = curU === null ? 0 : (curU + 1) & maxMask;
              pendingNextReg.set(gate.id, fromInt(nextU, bw));
            }
          } else if (gate.type === 'SHIFT_REG') {
            const enRaw = readPin(gate.id, 'en', 1).bits[0];
            const en = enRaw === BIT_Z ? BIT_1 : enRaw;
            if (en === BIT_1) {
              const ldRaw = readPin(gate.id, 'load', 1).bits[0];
              const ld = ldRaw === BIT_Z ? BIT_0 : ldRaw;
              if (ld === BIT_1) {
                const d = readPin(gate.id, 'd', bw);
                pendingNextReg.set(gate.id, vecUnary(d, bitBuf));
              } else {
                const sinRaw = readPin(gate.id, 'sin', 1).bits[0];
                const sinBit = sinRaw === BIT_Z ? BIT_0 : bitBuf(sinRaw);
                const dir = p.shiftDir ?? 'right';
                const nextBits: Bit[] = [];
                if (dir === 'left') {
                  nextBits.push(sinBit);
                  for (let i = 1; i < bw; i++) nextBits.push(bitBuf(qCur.bits[i - 1]));
                } else {
                  for (let i = 0; i < bw - 1; i++) nextBits.push(bitBuf(qCur.bits[i + 1]));
                  nextBits.push(sinBit);
                }
                pendingNextReg.set(gate.id, { width: bw, bits: nextBits });
              }
            }
          }
        }
      } else if (gate.type === 'RAM') {
        const ab = clampMemAddrBits(p.addrBits, 4);
        const db = Math.max(1, Math.min(32, p.dataBits ?? 4));
        const size = 1 << ab;
        const addr = toUnsignedInt(readPin(gate.id, 'addr', ab));
        const we = readPin(gate.id, 'we', 1).bits[0];
        const clk = readPin(gate.id, 'clk', 1).bits[0];
        const prevClk = seqState.prevClock[gate.id] ?? BIT_0;
        if (prevClk === BIT_0 && clk === BIT_1 && we === BIT_1 && addr !== null) {
          const din = toUnsignedInt(readPin(gate.id, 'din', db));
          if (din !== null) {
            pendingRamWrites.push({ gateId: gate.id, addr: addr % size, data: din, size });
          }
        }
      }
    }

    let anySequentialChanged = false;
    for (const [gateId, nextVal] of pendingNextReg.entries()) {
      if (!valuesEqual(seqState.registers[gateId], nextVal)) {
        seqState.registers[gateId] = nextVal;
        anySequentialChanged = true;
      }
    }
    for (const w of pendingRamWrites) {
      const mem = seqState.ramData[w.gateId] ?? new Array<number>(w.size).fill(0);
      if (mem[w.addr] !== w.data) {
        mem[w.addr] = w.data;
        seqState.ramData[w.gateId] = mem;
        anySequentialChanged = true;
      }
    }
    // Update prevClock for all clocked elements
    for (const gate of circuit.gates) {
      if (
        gate.type === 'D_FF' ||
        gate.type === 'JK_FF' ||
        gate.type === 'T_FF' ||
        gate.type === 'REGISTER' ||
        gate.type === 'COUNTER' ||
        gate.type === 'SHIFT_REG' ||
        gate.type === 'RAM'
      ) {
        const clk = readPin(gate.id, 'clk', 1).bits[0];
        seqState.prevClock[gate.id] = clk;
      }
      // Also commit subcircuits once and detect whether any subcircuit output changed!
      if (gate.type === 'SUBCIRCUIT' && gate.props.subcircuitId && depth < MAX_DEPTH) {
        const subDoc = project.circuits[gate.props.subcircuitId];
        if (subDoc && !subDoc.isStub) {
          const prevSubSnap = subSnapshots[gate.id];
          const subSeq = seqState.subStates[gate.id] ?? createEmptySequentialState();
          seqState.subStates[gate.id] = subSeq;
          const extInputs: Record<string, LogicValue> = {};
          const pins = graph.gatePins.get(gate.id) ?? [];
          for (const pin of pins) {
            if (pin.dir === 'in') {
              extInputs[pin.id] = readPin(gate.id, pin.id, pin.bitWidth);
            } else if (pin.dir === 'inout') {
              extInputs[pin.id] = readExternalPin(gate.id, pin.id, pin.bitWidth);
            }
          }
          const subComp = subCompiled[gate.props.subcircuitId] ?? compileCircuit(subDoc, project);
          const nextSubSnap = simulateCompiledCircuit(subComp, project, subSeq, {
            externalInputs: extInputs,
            depth: depth + 1,
            commitSequential: true,
          });
          subSnapshots[gate.id] = nextSubSnap;

          for (const pin of pins) {
            if (pin.dir === 'out') {
              const prevOut = prevSubSnap?.pinValues[pinKey(pin.id, 'in')];
              const nextOut = nextSubSnap.pinValues[pinKey(pin.id, 'in')];
              if (!valuesEqual(prevOut, nextOut)) {
                anySequentialChanged = true;
              }
            } else if (pin.dir === 'inout') {
              const prevOut = prevSubSnap?.inoutInternalDrives?.[pin.id];
              const nextOut = nextSubSnap.inoutInternalDrives?.[pin.id];
              if (!valuesEqual(prevOut, nextOut)) {
                anySequentialChanged = true;
              }
            }
          }
        }
      }
    }

    // Re-evaluate combinational outputs AND allow bounded asynchronous ripple-clock cascading
    // (e.g. cascaded JK-FF / T-FF ripple counters where FF1.Q/QN drives FF2.CLK) so downstream
    // rising & falling clock edges settle on the exact triggering input edge rather than 1 tick late!
    if (anySequentialChanged) {
      const nextCascade = (options.seqCascadeDepth ?? 0) + 1;
      return simulateCompiledCircuit(compiled, project, seqState, {
        ...options,
        commitSequential: nextCascade <= MAX_SEQ_CASCADE,
        seqCascadeDepth: nextCascade,
        persistNetValues: true,
      });
    }
  }

  // Assemble final snapshot (including X root causes for cause-aware UI coloring)
  const pinValues: Record<string, LogicValue> = {};
  const pinXCauses: Record<string, XCause> = {};
  for (const [pKey, netId] of graph.pinToNet.entries()) {
    const val = netValues.get(netId);
    if (val) pinValues[pKey] = val;
    const xc = netXCauses.get(netId);
    if (xc) pinXCauses[pKey] = xc;
  }

  const wireValues: Record<string, LogicValue> = {};
  const wireXCauses: Record<string, XCause> = {};
  for (const [wireId, netId] of graph.wireToNet.entries()) {
    const val = netValues.get(netId);
    if (val) wireValues[wireId] = val;
    const xc = netXCauses.get(netId);
    if (xc) wireXCauses[wireId] = xc;
  }

  const namedNetValues: Record<string, LogicValue> = {};
  for (const [name, netId] of graph.netLabelToNet.entries()) {
    const val = netValues.get(netId);
    if (val) namedNetValues[name] = val;
  }

  const ramCopy: Record<string, number[]> = {};
  for (const [gid, arr] of Object.entries(seqState.ramData)) {
    ramCopy[gid] = arr.slice();
  }

  const inoutInternalDrives: Record<string, LogicValue> = {};
  for (const gate of circuit.gates) {
    if (gate.type === 'MODULE_INOUT') {
      const bw = Math.max(1, gate.props.bitWidth ?? 1);
      inoutInternalDrives[gate.id] = readExternalPin(gate.id, 'io', bw);
    }
  }

  return {
    pinValues,
    pinDrivenValues,
    wireValues,
    netValues: namedNetValues,
    pinXCauses,
    wireXCauses,
    gateInternalValues,
    ramData: ramCopy,
    subSnapshots,
    inoutInternalDrives,
    iterations,
    oscillating,
  };
}
