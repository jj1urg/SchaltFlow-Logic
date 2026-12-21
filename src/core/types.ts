import { LogicValue, XCause } from './logic4';

export type PinSide = 'left' | 'right' | 'top' | 'bottom';
export type PinDir = 'in' | 'out' | 'inout';
export type Rotation = 0 | 90 | 180 | 270;
export type RouteMode = 'grid' | 'free';
export type SimMode = 'realtime' | 'manual';
export type InputMode = 'auto' | 'trackpad' | 'mouse';
export type SubcircuitDisplayMode = 'box' | 'preview' | 'live';

export type GateCategory =
  | 'io'
  | 'gates'
  | 'combinational'
  | 'sequential'
  | 'memory'
  | 'wiring'
  | 'modules';

export type GateType =
  // I/O & Probes
  | 'MODULE_IN'
  | 'MODULE_OUT'
  | 'MODULE_INOUT'
  | 'TOGGLE'
  | 'BUTTON'
  | 'CLOCK'
  | 'CONST'
  | 'LED'
  | 'SEVEN_SEG'
  | 'NUM_DISPLAY'
  // Wiring & Buses
  | 'TUNNEL'
  | 'SPLITTER'
  | 'BIT_EXT'
  | 'IFACE_BUNDLE'
  // Basic Logic Gates
  | 'AND'
  | 'OR'
  | 'NOT'
  | 'NAND'
  | 'NOR'
  | 'XOR'
  | 'XNOR'
  | 'BUF'
  | 'TRIBUF'
  | 'TRIINV'
  | 'REDUCE'
  // Combinational
  | 'MUX'
  | 'DEMUX'
  | 'DECODER'
  | 'PRIORITY_ENCODER'
  | 'HALF_ADDER'
  | 'FULL_ADDER'
  | 'ADDER'
  | 'SUBTRACTOR'
  | 'MULTIPLIER'
  | 'SHIFTER'
  | 'COMPARATOR'
  // Sequential
  | 'SR_LATCH'
  | 'D_LATCH'
  | 'D_FF'
  | 'JK_FF'
  | 'T_FF'
  | 'REGISTER'
  | 'COUNTER'
  | 'SHIFT_REG'
  // Memory
  | 'RAM'
  | 'ROM'
  // Custom Module
  | 'SUBCIRCUIT';

export interface Point {
  x: number;
  y: number;
}

export interface PinDef {
  id: string;
  name: string;
  dir: PinDir;
  side: PinSide;
  /** Local offset relative to gate center (before rotation) */
  x: number;
  y: number;
  bitWidth: number;
}

export interface PinRef {
  gateId: string;
  pinId: string;
}

export interface InterfaceField {
  name: string;
  bitWidth: number;
}

export interface GateProps {
  bitWidth?: number;
  inputCount?: number;
  selectBits?: number;
  /** Toggle / Const value string (e.g. "1", "0", "0xA", "X", "Z") */
  value?: string;
  /** Button currently pressed */
  pressed?: boolean;
  /** Display radix for NUM_DISPLAY */
  radix?: 'hex' | 'dec' | 'signed' | 'bin';
  /** Fixed-point fractional bit count for NUM_DISPLAY (0..bitWidth, default 0) */
  fracBits?: number;
  /** SEVEN_SEG mode: 'hex' (4/8-bit 1..2 digit decoder) or 'direct' (7-bit segments) */
  segMode?: 'hex' | 'direct';
  /** Number of HEX digits for SEVEN_SEG in hex mode (1..2, default 1) */
  segDigits?: number;
  /** Net name for TUNNEL */
  netName?: string;
  /** Splitter mode: 'split' (1->N) or 'merge' (N->1) */
  splitMode?: 'split' | 'merge';
  /** Splitter fanout bit widths, e.g. [1,1,1,1] */
  splitWidths?: number[];
  /** Interface bundle mode: 'pack' or 'unpack' */
  bundleMode?: 'pack' | 'unpack';
  /** Interface bundle fields (SystemVerilog interface-like named bus) */
  interfaceName?: string;
  interfaceFields?: InterfaceField[];
  /** Module port side when this circuit is used as a subcircuit */
  portSide?: PinSide;
  portOrder?: number;
  /** Memory configuration (RAM/ROM) */
  addrBits?: number;
  dataBits?: number;
  /** Initial / current memory contents indexed by address (trailing zeros omitted) */
  memoryData?: number[];
  /** Sparse memory contents (`addr -> value`) for large low-density RAM/ROM */
  memorySparse?: Record<string, number>;
  /** Subcircuit reference */
  subcircuitId?: string;
  displayMode?: SubcircuitDisplayMode;
  /** Clock phase / enabled */
  clockHigh?: boolean;
  /** Whether multi-bit ADDER exposes a Carry-In (Cin) pin (defaults to true when omitted for backward compatibility) */
  hasCarryIn?: boolean;
  /** Whether SUBTRACTOR exposes a Borrow-In (Bin) pin (defaults to false) */
  hasBorrowIn?: boolean;
  /** Whether D_FF / REGISTER exposes an Enable (EN) pin (defaults to true when omitted for backward compatibility) */
  hasEnable?: boolean;
  /** Signed two's complement interpretation for COMPARATOR / MULTIPLIER */
  signed?: boolean;
  /** Input bit width for BIT_EXT */
  inBitWidth?: number;
  /** Output bit width for MULTIPLIER / BIT_EXT */
  outBitWidth?: number;
  /** Extension mode for BIT_EXT: 'sign' or 'zero' */
  extMode?: 'sign' | 'zero';
  /** Barrel shift mode for SHIFTER */
  shiftMode?: 'shl' | 'shr' | 'ashr';
  /** Bitwise reduction operator for REDUCE */
  reduceOp?: 'and' | 'or' | 'xor' | 'nand' | 'nor' | 'xnor';
  /** Shift direction for SHIFT_REG */
  shiftDir?: 'left' | 'right';
  /** Active-low enable (~{EN}) for TRIBUF / TRIINV (EN=0 enables output, EN=1 drives Hi-Z) */
  enActiveLow?: boolean;
  /** Active-low reset / clear (~{RST} / ~{CLR}) for sequential gates */
  resetActiveLow?: boolean;
  /** Synchronous reset (clock edge only) instead of async reset */
  syncReset?: boolean;
  /** Reset / power-on value literal (default '0') for D_FF, REGISTER, COUNTER, SHIFT_REG */
  resetValue?: string;
}

export interface GateInstance {
  id: string;
  type: GateType;
  x: number;
  y: number;
  rotation: Rotation;
  label: string;
  props: GateProps;
}

export interface Wire {
  id: string;
  from?: PinRef;
  to?: PinRef;
  points: Point[];
  netLabel?: string;
  routeMode: RouteMode;
}

export interface ModuleSymbolPin {
  portGateId: string;
  name: string;
  dir: 'in' | 'out' | 'inout';
  side: PinSide;
  order: number;
  bitWidth: number;
}

export interface ModuleSymbolConfig {
  width: number;
  height: number;
  pins: ModuleSymbolPin[];
}

export interface StubPort {
  name: string;
  dir: 'in' | 'out' | 'inout';
  bitWidth: number;
}

export interface HdlProjectFile {
  name: string;
  content: string;
}

export interface HdlProjectBundle {
  id: string;
  name: string;
  /** All source files bundled together as one unified HDL source project */
  files: HdlProjectFile[];
  /** Designated top module name */
  topModuleName: string;
  /** CircuitDocument ID of the designated top module */
  topCircuitId: string;
  /** CircuitDocument IDs of all defined modules in this HDL project */
  moduleCircuitIds: string[];
  /** CircuitDocument IDs of external stub boxes generated for this HDL project */
  stubCircuitIds: string[];
}

export interface CircuitDocument {
  id: string;
  name: string;
  description?: string;
  gates: GateInstance[];
  wires: Wire[];
  symbolConfig?: ModuleSymbolConfig;
  /** True for external modules imported from Verilog/SV without implementation */
  isStub?: boolean;
  stubPorts?: StubPort[];
  /** Original Verilog / SystemVerilog source snippet for this module (when imported from HDL) */
  hdlSource?: string;
  /** Full original HDL file text when imported alongside other modules/directives */
  hdlFileSource?: string;
  /** Original filename from which this HDL module was imported (e.g. "alu.sv") */
  hdlFileName?: string;
  /** ID of the parent HdlProjectBundle when imported as part of an HDL source project */
  hdlProjectId?: string;
  /** True when the schematic side was manually edited after importing/synthesizing from HDL */
  hdlDiverged?: boolean;
}

export interface ProjectSettings {
  gridSize: number;
  routeMode: RouteMode;
  simMode: SimMode;
  inputMode?: InputMode;
  clockHz: number;
  clockRunning: boolean;
  globalSubcircuitDisplay: 'instance' | SubcircuitDisplayMode;
  showNetLabels: boolean;
  showPinNames: boolean;
}

export interface ProjectDocument {
  version: 1;
  name: string;
  activeCircuitId: string;
  /** Circuit IDs currently open as tabs in the top bar (submodules/stubs stay hidden until user opens them) */
  openTabIds?: string[];
  /** Optional user-defined display order of custom modules in the component palette */
  customModuleOrder?: string[];
  /** Optional user-defined display order of HDL project bundles in the component palette */
  hdlProjectOrder?: string[];
  /** Unified HDL source project bundles (multi-file / multi-module imports with designated top module) */
  hdlProjects?: Record<string, HdlProjectBundle>;
  circuits: Record<string, CircuitDocument>;
  settings: ProjectSettings;
}

/** Mutable sequential state persisted across simulation ticks per circuit instance */
export interface SequentialState {
  /** Stored values per gateId (FF Q, Register, Counter, Latch) */
  registers: Record<string, LogicValue>;
  /** Previous clock bit per gateId for rising-edge detection */
  prevClock: Record<string, number>;
  /** Runtime RAM contents per gateId */
  ramData: Record<string, number[]>;
  /** Nested sequential state per subcircuit gateId */
  subStates: Record<string, SequentialState>;
  /** Persisted settled net values keyed by stable driver-pin signature so gate-level latches hold state */
  prevNetValues?: Record<string, LogicValue>;
  /** One-shot flag set on manual reset to initialize bistable propagated-X feedback loops */
  resetUnknownLoops?: boolean;
}

/** Computed real-time signal snapshot for rendering */
export interface SimulationSnapshot {
  /** Value per pin key `${gateId}:${pinId}` (resolved net value) */
  pinValues: Record<string, LogicValue>;
  /** Output pin's own driven value before bus resolution (used to show Z on disabled TRIBUF and own 0/1 on bus conflicts) */
  pinDrivenValues?: Record<string, LogicValue>;
  /** Value per wireId */
  wireValues: Record<string, LogicValue>;
  /** Value per named net / tunnel */
  netValues: Record<string, LogicValue>;
  /** Optional root cause for pins currently holding X (conflict / oscillation / stub / unknown) */
  pinXCauses?: Record<string, XCause>;
  /** Optional root cause for wires currently holding X (conflict / oscillation / stub / unknown) */
  wireXCauses?: Record<string, XCause>;
  /** Stored internal value for display (registers, counters, latches) */
  gateInternalValues: Record<string, LogicValue>;
  /** Runtime RAM readout */
  ramData: Record<string, number[]>;
  /** Nested snapshots per subcircuit gateId (for live peek-inside rendering!) */
  subSnapshots: Record<string, SimulationSnapshot>;
  /** Internal driver contribution of each MODULE_INOUT gate (excluding external parent injection) */
  inoutInternalDrives?: Record<string, LogicValue>;
  /** Number of delta cycles taken to settle (and whether oscillation occurred) */
  iterations: number;
  oscillating: boolean;
}
