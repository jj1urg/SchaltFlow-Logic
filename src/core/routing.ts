import {
  getGateBounds,
  getGatePins,
  getPinWorldPos,
  getPinWorldSide,
  GRID_SIZE,
  snapToGrid,
} from './catalog';
import { CircuitDocument, PinRef, PinSide, Point, ProjectDocument, RouteMode, Wire } from './types';

function pinRefKey(ref?: PinRef): string | null {
  return ref ? `${ref.gateId}:${ref.pinId}` : null;
}

function pointOnWireSegments(pt: Point, wire: Wire, tol = 1.0): boolean {
  const pts = wire.points;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const minX = Math.min(a.x, b.x) - tol;
    const maxX = Math.max(a.x, b.x) + tol;
    const minY = Math.min(a.y, b.y) - tol;
    const maxY = Math.max(a.y, b.y) + tol;
    if (pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) continue;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) {
      if (Math.hypot(pt.x - a.x, pt.y - a.y) <= tol) return true;
      continue;
    }
    const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq));
    const px = a.x + t * dx;
    const py = a.y + t * dy;
    if (Math.hypot(pt.x - px, pt.y - py) <= tol) return true;
  }
  return false;
}

function wiresShareJunction(a: Wire, b: Wire): boolean {
  if (a.points.length < 2 || b.points.length < 2) return false;
  const aStart = a.points[0];
  const aEnd = a.points[a.points.length - 1];
  if (pointOnWireSegments(aStart, b) || pointOnWireSegments(aEnd, b)) return true;
  const bStart = b.points[0];
  const bEnd = b.points[b.points.length - 1];
  return pointOnWireSegments(bStart, a) || pointOnWireSegments(bEnd, a);
}

/**
 * Find all existing wire IDs that belong to the same electrical topology / net
 * as a wire connecting `from`, `to`, and/or `netLabel` (including T-junction chains).
 */
function collectSameNetWireIds(
  wires: Wire[],
  from?: PinRef,
  to?: PinRef,
  netLabel?: string,
  ignoreWireId?: string,
): Set<string> {
  const sameIds = new Set<string>();
  const sameWires: Wire[] = [];
  const targetPins = new Set<string>();
  const targetLabels = new Set<string>();
  const fk = pinRefKey(from);
  const tk = pinRefKey(to);
  if (fk) targetPins.add(fk);
  if (tk) targetPins.add(tk);
  const normLabel = netLabel?.trim();
  if (normLabel) targetLabels.add(normLabel);
  if (targetPins.size === 0 && targetLabels.size === 0) return sameIds;

  let changed = true;
  while (changed) {
    changed = false;
    for (const w of wires) {
      if (w.id === ignoreWireId || sameIds.has(w.id)) continue;
      const wfk = pinRefKey(w.from);
      const wtk = pinRefKey(w.to);
      const wl = w.netLabel?.trim();
      let matches =
        (wfk !== null && targetPins.has(wfk)) ||
        (wtk !== null && targetPins.has(wtk)) ||
        (Boolean(wl) && targetLabels.has(wl!));
      if (!matches && sameWires.length > 0) {
        for (const sw of sameWires) {
          if (wiresShareJunction(w, sw)) {
            matches = true;
            break;
          }
        }
      }
      if (matches) {
        sameIds.add(w.id);
        sameWires.push(w);
        if (wfk) targetPins.add(wfk);
        if (wtk) targetPins.add(wtk);
        if (wl) targetLabels.add(wl);
        changed = true;
      }
    }
  }
  return sameIds;
}

/** A* direction codes: 0 = right (+x), 1 = left (-x), 2 = down (+y), 3 = up (-y), 4 = none */
function sideToOutDir(side?: PinSide): number {
  switch (side) {
    case 'right':
      return 0;
    case 'left':
      return 1;
    case 'bottom':
      return 2;
    case 'top':
      return 3;
    default:
      return 4;
  }
}

/** Direction of the final stub segment entering a pin on `side` (opposite of `sideToOutDir`). */
function sideToInDir(side?: PinSide): number {
  switch (side) {
    case 'left':
      return 0;
    case 'right':
      return 1;
    case 'top':
      return 2;
    case 'bottom':
      return 3;
    default:
      return 4;
  }
}

// Shared A* routing cost constants (keep all step costs >= 1.0 for Manhattan heuristic admissibility)
const SAME_NET_STEP_COST = 1.0;
const PARALLEL_ADJ_STEP_COST = 1.25; // Slight (-0.10) preference for neat side-by-side bus bundling
const EMPTY_STEP_COST = 1.35;
const BEND_PENALTY = 4.0; // Strongly prefer razor-straight orthogonal paths over zig-zags
const FOREIGN_CROSSING_PENALTY = 1.0; // Crossing a perpendicular wire straight is much cleaner than dodging it
const SAME_NET_PARALLEL_ADJ_PENALTY = 6.0; // Strongly discourage 1-cell parallel shadow copies of the SAME net
const FOREIGN_OVERLAP_PENALTY = 85;

function sideDir(side?: PinSide): Point {
  switch (side) {
    case 'left':
      return { x: -1, y: 0 };
    case 'right':
      return { x: 1, y: 0 };
    case 'top':
      return { x: 0, y: -1 };
    case 'bottom':
      return { x: 0, y: 1 };
    default:
      return { x: 0, y: 0 };
  }
}

const COORD_BIAS = 1_000_000;
const COORD_STRIDE = 2_000_000;

function packCell(gx: number, gy: number): number {
  return (gx + COORD_BIAS) * COORD_STRIDE + (gy + COORD_BIAS);
}

export interface BatchWireRouter {
  route(
    start: Point,
    end: Point,
    options: {
      startSide?: PinSide;
      endSide?: PinSide;
      routeMode: RouteMode;
      preferredDetourY?: number;
      allowSharedDetourY?: boolean;
      fastMode?: boolean;
      /** Electrical net identifier: wires with the same netKey may share trunk segments cleanly */
      netKey?: string;
    },
  ): Point[];
}

/**
 * Incremental obstacle-aware wire router for batch routing (e.g. HDL auto-import).
 * Pre-indexes all gate obstacles ONCE and incrementally marks each newly routed wire,
 * reducing multi-hundred-wire batch routing from O(W^3) to ~O(W).
 * Tracks per-segment net ownership so wires of the SAME net share clean T-branching trunks
 * while wires of DIFFERENT nets strictly avoid collinear overlap.
 */
export function createBatchWireRouter(
  circuit: CircuitDocument,
  project?: ProjectDocument,
  gridSize = GRID_SIZE,
): BatchWireRouter {
  const g = gridSize;
  const blockedCells = new Set<number>();
  // Segment / node owner netId: >0 = exclusive owner netId, -1 = shared by >=2 distinct nets
  const horizOwner = new Map<number, number>();
  const vertOwner = new Map<number, number>();
  const nodeOwner = new Map<number, number>();
  const netKeyToId = new Map<string, number>();
  let nextNetId = 1;

  // Per-net rooted Steiner tree (guarantees zero closed loops & clean single-trunk T-branching!)
  interface NetTreeNode {
    gx: number;
    gy: number;
    parentKey: number | null;
    depth: number;
    hasHoriz: boolean;
    hasVert: boolean;
  }
  interface NetTree {
    rootStart: Point;
    rootKey: number;
    nodes: Map<number, NetTreeNode>;
    /** Pin-tip cells (start & sink ends) already touched by this net — never step through them */
    pinCells: Set<number>;
  }
  const netTrees = new Map<number, NetTree>();
  const netSharedRailGy = new Map<number, number>();

  const traceTreePathToRoot = (tree: NetTree, nodeKey: number): Point[] => {
    const rev: Point[] = [];
    let cur: number | null = nodeKey;
    let guard = 0;
    while (cur !== null && guard++ < 20000) {
      const n = tree.nodes.get(cur);
      if (!n) break;
      rev.push({ x: n.gx * g, y: n.gy * g });
      cur = n.parentKey;
    }
    rev.reverse();
    return rev;
  };

  /** Expand a polyline (from sStub..eStub) into unit grid cell coordinates */
  const expandGridSteps = (pts: Point[]): { gx: number; gy: number; key: number }[] => {
    const steps: { gx: number; gy: number; key: number }[] = [];
    const pushUnique = (gx: number, gy: number) => {
      const key = packCell(gx, gy);
      if (steps.length === 0 || steps[steps.length - 1].key !== key) {
        steps.push({ gx, gy, key });
      }
    };
    if (pts.length === 1) {
      pushUnique(Math.round(pts[0].x / g), Math.round(pts[0].y / g));
      return steps;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = Math.round(pts[i].x / g);
      const ay = Math.round(pts[i].y / g);
      const bx = Math.round(pts[i + 1].x / g);
      const by = Math.round(pts[i + 1].y / g);
      if (ax === bx) {
        const dir = by >= ay ? 1 : -1;
        for (let y = ay; y !== by; y += dir) pushUnique(ax, y);
        pushUnique(bx, by);
      } else if (ay === by) {
        const dir = bx >= ax ? 1 : -1;
        for (let x = ax; x !== bx; x += dir) pushUnique(x, ay);
        pushUnique(bx, by);
      } else {
        pushUnique(ax, ay);
        pushUnique(bx, by);
      }
    }
    return steps;
  };

  /**
   * Splice a newly routed grid path `gridPts` (`sStub..eStub`) onto an existing rooted `NetTree`
   * at the LAST vertex that already belongs to `tree.nodes`, eliminating any split-and-rejoin
   * closed loops and registering the fresh branch cells into `tree.nodes`.
   */
  const spliceAndRecordOnNetTree = (
    netId: number,
    start: Point,
    end: Point,
    sStub: Point,
    rawGridPts: Point[],
  ): Point[] => {
    const steps = expandGridSteps(rawGridPts);
    if (steps.length === 0) return simplifyPolyline([start, ...rawGridPts, end]);

    const rootKey = packCell(Math.round(sStub.x / g), Math.round(sStub.y / g));
    const startPinKey = packCell(Math.round(start.x / g), Math.round(start.y / g));
    const endPinKey = packCell(Math.round(end.x / g), Math.round(end.y / g));
    let tree = netTrees.get(netId);
    if (!tree) {
      tree = {
        rootStart: { x: start.x, y: start.y },
        rootKey,
        nodes: new Map(),
        pinCells: new Set([startPinKey, endPinKey]),
      };
      netTrees.set(netId, tree);
      // Seed root and record unique loop-free prefix of first wire
      const rootStep = steps[0];
      tree.nodes.set(rootStep.key, {
        gx: rootStep.gx,
        gy: rootStep.gy,
        parentKey: null,
        depth: 0,
        hasHoriz: false,
        hasVert: false,
      });
      // Strip any accidental self-revisits along the first wire
      const cleanSteps = [rootStep];
      const posInClean = new Map<number, number>([[rootStep.key, 0]]);
      for (let i = 1; i < steps.length; i++) {
        const st = steps[i];
        const prevIdx = posInClean.get(st.key);
        if (prevIdx !== undefined) {
          for (let j = cleanSteps.length - 1; j > prevIdx; j--) {
            posInClean.delete(cleanSteps[j].key);
            cleanSteps.pop();
          }
        } else {
          posInClean.set(st.key, cleanSteps.length);
          cleanSteps.push(st);
        }
      }
      for (let i = 1; i < cleanSteps.length; i++) {
        const cur = cleanSteps[i];
        const prev = cleanSteps[i - 1];
        const isH = cur.gy === prev.gy;
        const prevNode = tree.nodes.get(prev.key)!;
        if (isH) prevNode.hasHoriz = true;
        else prevNode.hasVert = true;
        tree.nodes.set(cur.key, {
          gx: cur.gx,
          gy: cur.gy,
          parentKey: prev.key,
          depth: i,
          hasHoriz: isH,
          hasVert: !isH,
        });
      }
      return simplifyPolyline([
        start,
        ...cleanSteps.map((s) => ({ x: s.gx * g, y: s.gy * g })),
        end,
      ]);
    }

    // Only splice when sharing the same primary driver pin
    if (tree.rootStart.x !== start.x || tree.rootStart.y !== start.y) {
      return simplifyPolyline([start, ...rawGridPts, end]);
    }

    // Find the LAST grid step that already belongs to `tree.nodes`
    let attachIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (tree.nodes.has(steps[i].key)) {
        attachIdx = i;
        break;
      }
    }
    if (attachIdx === -1) {
      return simplifyPolyline([start, ...rawGridPts, end]);
    }

    const attachStep = steps[attachIdx];
    const prefixPts = traceTreePathToRoot(tree, attachStep.key);

    // Deduplicate any self-loop in the strictly fresh suffix after `attachIdx`
    const freshSuffix: { gx: number; gy: number; key: number }[] = [attachStep];
    const seenSuffix = new Map<number, number>([[attachStep.key, 0]]);
    for (let i = attachIdx + 1; i < steps.length; i++) {
      const st = steps[i];
      const prevIdx = seenSuffix.get(st.key);
      if (prevIdx !== undefined) {
        for (let j = freshSuffix.length - 1; j > prevIdx; j--) {
          seenSuffix.delete(freshSuffix[j].key);
          freshSuffix.pop();
        }
      } else {
        seenSuffix.set(st.key, freshSuffix.length);
        freshSuffix.push(st);
      }
    }

    // Register fresh branch nodes into `tree.nodes` (guaranteed disjoint from prior nodes -> strictly acyclic!)
    tree.pinCells.add(endPinKey);
    let parentKey = attachStep.key;
    let parentDepth = tree.nodes.get(parentKey)!.depth;
    for (let i = 1; i < freshSuffix.length; i++) {
      const cur = freshSuffix[i];
      const prevNode = tree.nodes.get(parentKey)!;
      const isH = cur.gy === prevNode.gy;
      if (isH) prevNode.hasHoriz = true;
      else prevNode.hasVert = true;
      parentDepth += 1;
      tree.nodes.set(cur.key, {
        gx: cur.gx,
        gy: cur.gy,
        parentKey,
        depth: parentDepth,
        hasHoriz: isH,
        hasVert: !isH,
      });
      parentKey = cur.key;
    }

    const suffixPts = freshSuffix.slice(1).map((s) => ({ x: s.gx * g, y: s.gy * g }));
    return simplifyPolyline([start, ...prefixPts, ...suffixPts, end]);
  };

  const resolveNetId = (netKey?: string): number => {
    if (!netKey) return nextNetId++;
    let id = netKeyToId.get(netKey);
    if (id === undefined) {
      id = nextNetId++;
      netKeyToId.set(netKey, id);
    }
    return id;
  };

  const markOwner = (map: Map<number, number>, key: number, netId: number) => {
    const prev = map.get(key);
    if (prev === undefined) map.set(key, netId);
    else if (prev !== netId) map.set(key, -1);
  };

  const isForeign = (map: Map<number, number>, key: number, netId: number): boolean => {
    const o = map.get(key);
    return o !== undefined && o !== netId;
  };

  const isSameExclusive = (map: Map<number, number>, key: number, netId: number): boolean =>
    map.get(key) === netId;

  interface GridGateBox {
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    bx0: number;
    bx1: number;
  }
  const gateGridBoxes: GridGateBox[] = [];

  for (const gate of circuit.gates) {
    const b = getGateBounds(gate, project);
    const x0 = Math.floor((b.x - 2) / g);
    const x1 = Math.ceil((b.x + b.width + 2) / g);
    const y0 = Math.floor((b.y - 2) / g);
    const y1 = Math.ceil((b.y + b.height + 2) / g);
    gateGridBoxes.push({ x0, x1, y0, y1, bx0: b.x, bx1: b.x + b.width });
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        blockedCells.add(packCell(x, y));
      }
    }
  }

  const recordWirePoints = (pts: Point[], netId: number) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const ax = Math.round(a.x / g);
      const ay = Math.round(a.y / g);
      const bx = Math.round(b.x / g);
      const by = Math.round(b.y / g);
      if (ax === bx) {
        const yMin = Math.min(ay, by);
        const yMax = Math.max(ay, by);
        for (let y = yMin; y < yMax; y++) {
          const k = packCell(ax, y);
          markOwner(vertOwner, k, netId);
          markOwner(nodeOwner, k, netId);
        }
      } else if (ay === by) {
        const xMin = Math.min(ax, bx);
        const xMax = Math.max(ax, bx);
        for (let x = xMin; x < xMax; x++) {
          const k = packCell(x, ay);
          markOwner(horizOwner, k, netId);
          markOwner(nodeOwner, k, netId);
        }
      }
    }
  };

  for (const wire of circuit.wires) {
    const preKey = wire.netLabel?.trim() || pinRefKey(wire.from) || undefined;
    recordWirePoints(wire.points, resolveNetId(preKey));
  }

  const findFreeChannelX = (
    baseGx: number,
    yA: number,
    yB: number,
    netId: number,
    preferDir: -1 | 0 | 1 = 0,
    restrictDir: -1 | 0 | 1 = 0,
    horizY?: number,
    skipStartCell?: number,
    skipEndCell?: number,
  ): number => {
    const yMin = Math.min(yA, yB);
    const yMax = Math.max(yA, yB);
    const span = yMax - yMin;
    // Sample stride keeps scoring O(1)-bounded even on 5000px-tall layouts
    const yStep = span > 160 ? Math.ceil(span / 160) : 1;
    const scoreX = (cx: number) => {
      let cost = 0;
      for (let y = yMin; y <= yMax; y += yStep) {
        const k = packCell(cx, y);
        if (y < yMax && isForeign(vertOwner, k, netId)) cost += 100;
        if (k !== skipStartCell && k !== skipEndCell && blockedCells.has(k)) cost += 250;
      }
      if (horizY !== undefined && cx !== baseGx) {
        const hxMin = Math.min(baseGx, cx);
        const hxMax = Math.max(baseGx, cx);
        for (let x = hxMin; x <= hxMax; x++) {
          if (x !== baseGx) {
            const hk = packCell(x, horizY);
            if (hk !== skipStartCell && hk !== skipEndCell && blockedCells.has(hk)) cost += 500;
          }
        }
      }
      return cost;
    };
    let bestGx = baseGx;
    let bestCost = scoreX(baseGx);
    if (bestCost === 0) return bestGx * g;
    for (let offset = 1; offset <= 16; offset++) {
      const cands =
        restrictDir > 0
          ? [baseGx + offset]
          : restrictDir < 0
            ? [baseGx - offset]
            : preferDir > 0
              ? [baseGx + offset, baseGx - offset]
              : [baseGx - offset, baseGx + offset];
      for (const cand of cands) {
        const c = scoreX(cand);
        if (c < bestCost) {
          bestCost = c;
          bestGx = cand;
          if (c === 0) return bestGx * g;
        }
      }
    }
    return bestGx * g;
  };

  const findFreeTrackY = (
    baseGy: number,
    xA: number,
    xB: number,
    stepDir: -1 | 1,
    netId: number,
    ignoreWireOverlap = false,
    skipStartCell?: number,
    skipEndCell?: number,
  ): number => {
    const xMin = Math.min(xA, xB);
    const xMax = Math.max(xA, xB);
    const span = xMax - xMin;
    const xStep = span > 160 ? Math.ceil(span / 160) : 1;
    const scoreY = (cy: number) => {
      let cost = 0;
      for (let x = xMin; x <= xMax; x += xStep) {
        const k = packCell(x, cy);
        if (!ignoreWireOverlap && x < xMax && isForeign(horizOwner, k, netId)) cost += 100;
        if (k !== skipStartCell && k !== skipEndCell && blockedCells.has(k)) cost += 250;
      }
      return cost;
    };
    let bestGy = baseGy;
    let bestCost = scoreY(baseGy);
    if (bestCost === 0) return bestGy * g;
    for (let offset = 1; offset <= 18; offset++) {
      const cand = baseGy + stepDir * offset;
      const c = scoreY(cand);
      if (c < bestCost) {
        bestCost = c;
        bestGy = cand;
        if (c === 0) return bestGy * g;
      }
    }
    return bestGy * g;
  };

  return {
    route(start, end, options) {
      const {
        startSide,
        endSide,
        routeMode,
        preferredDetourY,
        allowSharedDetourY,
        fastMode,
        netKey,
      } = options;
      const netId = resolveNetId(netKey);
      if (routeMode === 'free') {
        const pts = simplifyPolyline([start, end]);
        recordWirePoints(pts, netId);
        return pts;
      }

      const sd = sideDir(startSide);
      const ed = sideDir(endSide);
      const sStub: Point = {
        x: snapToGrid(start.x + sd.x * g, g),
        y: snapToGrid(start.y + sd.y * g, g),
      };
      const eStub: Point = {
        x: snapToGrid(end.x + ed.x * g, g),
        y: snapToGrid(end.y + ed.y * g, g),
      };

      const gx0 = Math.round(sStub.x / g);
      const gy0 = Math.round(sStub.y / g);
      const gx1 = Math.round(eStub.x / g);
      const gy1 = Math.round(eStub.y / g);
      const startKey = packCell(gx0, gy0);
      const endKey = packCell(gx1, gy1);

      const existingTree = netTrees.get(netId);
      const canUseNetTree = Boolean(
        existingTree &&
        existingTree.rootStart.x === start.x &&
        existingTree.rootStart.y === start.y,
      );

      // Fast exact hit: target stub already lies on the net's routed Steiner tree!
      if (canUseNetTree && existingTree!.nodes.has(endKey)) {
        const treePts = traceTreePathToRoot(existingTree!, endKey);
        const pts = simplifyPolyline([start, ...treePts, end]);
        recordWirePoints(pts, netId);
        return pts;
      }

      const finalizeGridRoute = (gridPts: Point[]): Point[] => {
        const pts = spliceAndRecordOnNetTree(netId, start, end, sStub, gridPts);
        recordWirePoints(pts, netId);
        return pts;
      };

      const hasBlockedH = (xA: number, xB: number, y: number): boolean => {
        for (let x = Math.min(xA, xB); x <= Math.max(xA, xB); x++) {
          const k = packCell(x, y);
          if (k !== startKey && k !== endKey && blockedCells.has(k)) return true;
        }
        return false;
      };
      const hasBlockedV = (x: number, yA: number, yB: number): boolean => {
        for (let y = Math.min(yA, yB); y <= Math.max(yA, yB); y++) {
          const k = packCell(x, y);
          if (k !== startKey && k !== endKey && blockedCells.has(k)) return true;
        }
        return false;
      };

      const buildDetourRoute = (
        detourGy: number,
        stepDir: -1 | 1,
        allowSharedY = false,
      ): Point[] | null => {
        const exitPref: -1 | 0 | 1 = sd.x > 0 ? 1 : sd.x < 0 ? -1 : 0;
        const entryPref: -1 | 0 | 1 = ed.x > 0 ? 1 : ed.x < 0 ? -1 : 0;
        const targetRailGy = allowSharedY ? (netSharedRailGy.get(netId) ?? detourGy) : detourGy;
        const entryX = findFreeChannelX(
          gx1,
          targetRailGy,
          gy1,
          netId,
          entryPref,
          entryPref,
          gy1,
          startKey,
          endKey,
        );
        const entryGx = Math.round(entryX / g);

        // If this net already has a routed horizontal rail, branch straight off it
        // instead of carving a second parallel exit vertical from `start`!
        if (canUseNetTree && allowSharedY) {
          let bestRailNode: NetTreeNode | null = null;
          let bestRailDist = Infinity;
          for (const n of existingTree!.nodes.values()) {
            if (n.gy === targetRailGy) {
              const d = Math.abs(n.gx - entryGx);
              if (d < bestRailDist) {
                bestRailDist = d;
                bestRailNode = n;
              }
            }
          }
          if (bestRailNode) {
            if (
              hasBlockedH(bestRailNode.gx, entryGx, bestRailNode.gy) ||
              hasBlockedV(entryGx, bestRailNode.gy, gy1) ||
              hasBlockedH(entryGx, gx1, gy1)
            ) {
              return null;
            }
            const railY = bestRailNode.gy * g;
            return [
              { x: bestRailNode.gx * g, y: railY },
              { x: entryX, y: railY },
              { x: entryX, y: eStub.y },
              eStub,
            ];
          }
        }

        const exitX = findFreeChannelX(
          gx0,
          gy0,
          targetRailGy,
          netId,
          exitPref,
          exitPref,
          gy0,
          startKey,
          endKey,
        );
        const exitGx = Math.round(exitX / g);
        const trackY = findFreeTrackY(
          targetRailGy,
          exitGx,
          entryGx,
          stepDir,
          netId,
          allowSharedY,
          startKey,
          endKey,
        );
        const trackGy = Math.round(trackY / g);
        if (
          hasBlockedH(gx0, exitGx, gy0) ||
          hasBlockedV(exitGx, gy0, trackGy) ||
          hasBlockedH(exitGx, entryGx, trackGy) ||
          hasBlockedV(entryGx, trackGy, gy1) ||
          hasBlockedH(entryGx, gx1, gy1)
        ) {
          return null;
        }
        if (allowSharedY && !netSharedRailGy.has(netId)) {
          netSharedRailGy.set(netId, trackGy);
        }
        return [
          sStub,
          { x: exitX, y: sStub.y },
          { x: exitX, y: trackY },
          { x: entryX, y: trackY },
          { x: entryX, y: eStub.y },
          eStub,
        ];
      };

      if (preferredDetourY !== undefined) {
        const detourGy = Math.round(preferredDetourY / g);
        const stepDir: -1 | 1 = detourGy <= Math.min(gy0, gy1) ? -1 : 1;
        const detourPts = buildDetourRoute(detourGy, stepDir, Boolean(allowSharedDetourY));
        if (detourPts) {
          return finalizeGridRoute(detourPts);
        }
        // If direct rail drop is blocked by an intervening gate, fall through to Multi-Source Steiner A*
        // so it routes cleanly around the gate from the existing rail with ZERO gate-body crossings!
      }

      const spanMinX = Math.min(start.x, end.x) - g * 2;
      const spanMaxX = Math.max(start.x, end.x) + g * 2;
      let obsMinGy = Math.min(gy0, gy1);
      let obsMaxGy = Math.max(gy0, gy1);
      for (const gb of gateGridBoxes) {
        if (gb.bx1 >= spanMinX && gb.bx0 <= spanMaxX) {
          if (gb.y0 < obsMinGy) obsMinGy = gb.y0;
          if (gb.y1 > obsMaxGy) obsMaxGy = gb.y1;
        }
      }

      const buildFallbackRoute = (): Point[] => {
        const checkH = (xA: number, xB: number, y: number) => {
          for (let x = Math.min(xA, xB); x <= Math.max(xA, xB); x++) {
            const k = packCell(x, y);
            if (k !== startKey && k !== endKey && blockedCells.has(k)) return true;
          }
          return false;
        };
        const checkV = (x: number, yA: number, yB: number) => {
          for (let y = Math.min(yA, yB); y <= Math.max(yA, yB); y++) {
            const k = packCell(x, y);
            if (k !== startKey && k !== endKey && blockedCells.has(k)) return true;
          }
          return false;
        };
        const countHOverlap = (xA: number, xB: number, y: number) => {
          let n = 0;
          const lo = Math.min(xA, xB);
          const hi = Math.max(xA, xB);
          for (let x = lo; x < hi; x++) {
            if (isForeign(horizOwner, packCell(x, y), netId)) n++;
          }
          return n;
        };
        const countVOverlap = (x: number, yA: number, yB: number) => {
          let n = 0;
          const lo = Math.min(yA, yB);
          const hi = Math.max(yA, yB);
          for (let y = lo; y < hi; y++) {
            if (isForeign(vertOwner, packCell(x, y), netId)) n++;
          }
          return n;
        };
        const countSameH = (xA: number, xB: number, y: number) => {
          let n = 0;
          const lo = Math.min(xA, xB);
          const hi = Math.max(xA, xB);
          for (let x = lo; x < hi; x++) {
            if (isSameExclusive(horizOwner, packCell(x, y), netId)) n++;
          }
          return n;
        };
        const countSameV = (x: number, yA: number, yB: number) => {
          let n = 0;
          const lo = Math.min(yA, yB);
          const hi = Math.max(yA, yB);
          for (let y = lo; y < hi; y++) {
            if (isSameExclusive(vertOwner, packCell(x, y), netId)) n++;
          }
          return n;
        };

        // 1. For forward connections (gx1 >= gx0), try clean obstacle-free 3-segment Z-routes across [gx0..gx1]
        if (gx1 >= gx0) {
          const midCenter = Math.round((gx0 + gx1) / 2);
          const maxSpan = Math.max(midCenter - gx0, gx1 - midCenter);
          let bestZMidGx: number | null = null;
          let bestZScore = Infinity;
          for (let delta = 0; delta <= maxSpan; delta++) {
            const cands = delta === 0 ? [midCenter] : [midCenter - delta, midCenter + delta];
            for (const candGx of cands) {
              if (candGx < gx0 || candGx > gx1) continue;
              if (
                checkH(gx0, candGx, gy0) ||
                checkV(candGx, gy0, gy1) ||
                checkH(candGx, gx1, gy1)
              ) {
                continue;
              }
              const overlap =
                countHOverlap(gx0, candGx, gy0) +
                countVOverlap(candGx, gy0, gy1) +
                countHOverlap(candGx, gx1, gy1);
              const sharedSame =
                countSameH(gx0, candGx, gy0) +
                countSameV(candGx, gy0, gy1) +
                countSameH(candGx, gx1, gy1);
              // Prefer sharing an existing same-net trunk over opening a parallel vertical track
              const score = overlap * 100 + delta - sharedSame * 2;
              if (score < bestZScore) {
                bestZScore = score;
                bestZMidGx = candGx;
              }
            }
          }
          if (bestZMidGx !== null) {
            const midX = bestZMidGx * g;
            return [sStub, { x: midX, y: sStub.y }, { x: midX, y: eStub.y }, eStub];
          }
        }

        // 2. Search outward from the wire's own Y for the NEAREST obstacle-free local horizontal corridor!
        //    This keeps local feedback loops and multi-column wires inside GAP_Y corridors instead of jumping
        //    all the way to the extreme top or bottom of the circuit.
        const exitPref: -1 | 0 | 1 = sd.x > 0 ? 1 : sd.x < 0 ? -1 : 0;
        const entryPref: -1 | 0 | 1 = ed.x > 0 ? 1 : ed.x < 0 ? -1 : 0;
        const centerGy = Math.round((gy0 + gy1) / 2);
        const topGy = obsMinGy - 2;
        const botGy = obsMaxGy + 2;
        const maxRadius = Math.max(Math.abs(centerGy - topGy), Math.abs(botGy - centerGy));
        const roughMinGx = Math.min(gx0, gx1);
        const roughMaxGx = Math.max(gx0, gx1);

        let bestRoute: Point[] | null = null;
        let bestScore = Infinity;

        for (let r = 0; r <= maxRadius; r++) {
          // Stop as soon as even the minimum possible vertical detour exceeds our best clean route
          if (bestRoute && r * 2 >= bestScore) break;
          const candGys = r === 0 ? [centerGy] : [centerGy - r, centerGy + r];
          for (const candGy of candGys) {
            if (candGy < topGy || candGy > botGy) continue;
            const minDetour = Math.abs(gy0 - candGy) + Math.abs(gy1 - candGy);
            if (minDetour >= bestScore) continue;
            // Fast horizontal pre-reject before expensive channel searches
            if (checkH(roughMinGx, roughMaxGx, candGy)) continue;

            const exitX = findFreeChannelX(
              gx0,
              gy0,
              candGy,
              netId,
              exitPref,
              exitPref,
              gy0,
              startKey,
              endKey,
            );
            const entryX = findFreeChannelX(
              gx1,
              candGy,
              gy1,
              netId,
              entryPref,
              entryPref,
              gy1,
              startKey,
              endKey,
            );
            const exitGx = Math.round(exitX / g);
            const entryGx = Math.round(entryX / g);

            if (
              checkH(gx0, exitGx, gy0) ||
              checkV(exitGx, gy0, candGy) ||
              checkH(exitGx, entryGx, candGy) ||
              checkV(entryGx, candGy, gy1) ||
              checkH(entryGx, gx1, gy1)
            ) {
              continue;
            }

            const overlap =
              countHOverlap(exitGx, entryGx, candGy) +
              countVOverlap(exitGx, gy0, candGy) +
              countVOverlap(entryGx, candGy, gy1);
            const sharedSame =
              countSameH(exitGx, entryGx, candGy) +
              countSameV(exitGx, gy0, candGy) +
              countSameV(entryGx, candGy, gy1);
            const extraHoriz = Math.abs(exitGx - gx0) + Math.abs(entryGx - gx1);
            const score = Math.max(
              0,
              minDetour + extraHoriz + overlap * 8 - Math.min(minDetour, sharedSame * 0.5),
            );
            if (score < bestScore) {
              bestScore = score;
              const trackY = candGy * g;
              bestRoute = [
                sStub,
                { x: exitX, y: sStub.y },
                { x: exitX, y: trackY },
                { x: entryX, y: trackY },
                { x: entryX, y: eStub.y },
                eStub,
              ];
            }
          }
          if (bestRoute && bestScore <= r * 2 + 4) break;
        }

        if (bestRoute) return bestRoute;

        const distTop = Math.abs(gy0 - topGy) + Math.abs(gy1 - topGy);
        const distBot = Math.abs(gy0 - botGy) + Math.abs(gy1 - botGy);
        const fallbackDetour =
          distTop <= distBot ? buildDetourRoute(topGy, -1) : buildDetourRoute(botGy, 1);
        if (fallbackDetour) return fallbackDetour;
        const safeTrackY = (distTop <= distBot ? topGy : botGy) * g;
        return [sStub, { x: sStub.x, y: safeTrackY }, { x: eStub.x, y: safeTrackY }, eStub];
      };

      // Local A* search window around the nearest existing tree anchor (for multi-source Steiner
      // branching) and the target stub `eStub`.
      let anchorGx = gx0;
      let anchorGy = gy0;
      if (canUseNetTree && existingTree!.nodes.size > 0) {
        let bestDist = Infinity;
        for (const n of existingTree!.nodes.values()) {
          const d = Math.abs(n.gx - gx1) + Math.abs(n.gy - gy1);
          if (d < bestDist) {
            bestDist = d;
            anchorGx = n.gx;
            anchorGy = n.gy;
          }
        }
      }

      const marginX = fastMode ? 4 : 8;
      const marginY = fastMode ? 6 : 14;
      const minGx = canUseNetTree
        ? Math.min(anchorGx, gx1) - marginX
        : startSide === 'right' && gx1 >= gx0
          ? gx0 - 2
          : endSide === 'right' && gx1 <= gx0
            ? gx1 - 2
            : Math.min(gx0, gx1) - marginX;
      const maxGx = canUseNetTree
        ? Math.max(anchorGx, gx1) + marginX
        : endSide === 'left' && gx1 >= gx0
          ? gx1 + 2
          : startSide === 'left' && gx1 <= gx0
            ? gx0 + 2
            : Math.max(gx0, gx1) + marginX;
      const minGy = Math.min(anchorGy, gy1) - marginY;
      const maxGy = Math.max(anchorGy, gy1) + marginY;

      const gridW = maxGx - minGx + 1;
      const gridH = maxGy - minGy + 1;
      const astarLimit = fastMode ? 2400 : 12000;
      if (
        gridW * gridH > astarLimit ||
        (fastMode && Math.abs(gx1 - anchorGx) + Math.abs(gy1 - anchorGy) > 55)
      ) {
        return finalizeGridRoute(buildFallbackRoute());
      }

      const cellCount = gridW * gridH;
      const totalStates = cellCount * 5;
      const bestCost = new Float64Array(totalStates);
      bestCost.fill(Infinity);
      const parentState = new Int32Array(totalStates);
      parentState.fill(-1);

      const heapState: number[] = [];
      const heapF: number[] = [];
      const heapG: number[] = [];

      const heapPush = (st: number, gCost: number, fCost: number) => {
        let i = heapState.length;
        heapState.push(st);
        heapG.push(gCost);
        heapF.push(fCost);
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (heapF[p] <= fCost) break;
          heapState[i] = heapState[p];
          heapG[i] = heapG[p];
          heapF[i] = heapF[p];
          i = p;
        }
        heapState[i] = st;
        heapG[i] = gCost;
        heapF[i] = fCost;
      };

      const heapPop = (): { st: number; gCost: number } => {
        const topSt = heapState[0];
        const topG = heapG[0];
        const lastIdx = heapState.length - 1;
        const lastSt = heapState.pop()!;
        const lastG = heapG.pop()!;
        const lastF = heapF.pop()!;
        if (lastIdx > 0) {
          let i = 0;
          const len = heapState.length;
          while (true) {
            const l = (i << 1) + 1;
            const r = l + 1;
            let smallest = i;
            if (l < len && heapF[l] < (smallest === i ? lastF : heapF[smallest])) smallest = l;
            if (r < len && heapF[r] < (smallest === i ? lastF : heapF[smallest])) smallest = r;
            if (smallest === i) break;
            heapState[i] = heapState[smallest];
            heapG[i] = heapG[smallest];
            heapF[i] = heapF[smallest];
            i = smallest;
          }
          heapState[i] = lastSt;
          heapG[i] = lastG;
          heapF[i] = lastF;
        }
        return { st: topSt, gCost: topG };
      };

      const BLOCKED_PENALTY = 10000;
      const dxArr = [1, -1, 0, 0];
      const dyArr = [0, 0, 1, -1];
      const goalCell = (gy1 - minGy) * gridW + (gx1 - minGx);
      const initDir = sideToOutDir(startSide);
      const endArrivalDir = sideToInDir(endSide);

      // Multi-Source Steiner A*: when this net already has a routed tree, seed EVERY existing
      // tree vertex inside the search window at `g = 0.10 * depth` (93% trunk-sharing discount)
      // and forbid stepping back onto any tree vertex -> mathematically guarantees ZERO closed loops!
      const TRUNK_DEPTH_WEIGHT = 0.1;
      if (canUseNetTree && existingTree!.nodes.size > 0) {
        let seededCount = 0;
        const seedTreeState = (
          cellIdx: number,
          dir: number,
          gx: number,
          gy: number,
          seedG: number,
        ) => {
          const stIdx = cellIdx * 5 + dir;
          if (seedG < bestCost[stIdx]) {
            bestCost[stIdx] = seedG;
            heapPush(stIdx, seedG, seedG + Math.abs(gx1 - gx) + Math.abs(gy1 - gy));
            seededCount++;
          }
        };
        for (const n of existingTree!.nodes.values()) {
          if (n.gx < minGx || n.gx > maxGx || n.gy < minGy || n.gy > maxGy) continue;
          const cellIdx = (n.gy - minGy) * gridW + (n.gx - minGx);
          const seedG = n.depth * TRUNK_DEPTH_WEIGHT;
          if (n.parentKey === null) {
            seedTreeState(cellIdx, initDir, n.gx, n.gy, seedG);
          } else {
            // Seed only existing trunk axis directions so straight trunk continuation costs 0 bend
            // while perpendicular T-branching properly accounts for 1 bend (prevents dropping down pin columns!).
            if (n.hasHoriz) {
              seedTreeState(cellIdx, 0, n.gx, n.gy, seedG);
              seedTreeState(cellIdx, 1, n.gx, n.gy, seedG);
            }
            if (n.hasVert) {
              seedTreeState(cellIdx, 2, n.gx, n.gy, seedG);
              seedTreeState(cellIdx, 3, n.gx, n.gy, seedG);
            }
            if (!n.hasHoriz && !n.hasVert) {
              seedTreeState(cellIdx, 4, n.gx, n.gy, seedG);
            }
          }
        }
        if (seededCount === 0 && gx0 >= minGx && gx0 <= maxGx && gy0 >= minGy && gy0 <= maxGy) {
          const startCell = (gy0 - minGy) * gridW + (gx0 - minGx);
          const startState = startCell * 5 + initDir;
          bestCost[startState] = 0;
          heapPush(startState, 0, Math.abs(gx1 - gx0) + Math.abs(gy1 - gy0));
        }
      } else {
        const startCell = (gy0 - minGy) * gridW + (gx0 - minGx);
        const startState = startCell * 5 + initDir;
        bestCost[startState] = 0;
        heapPush(startState, 0, Math.abs(gx1 - gx0) + Math.abs(gy1 - gy0));
      }

      let foundState = -1;
      let expanded = 0;
      const MAX_EXPAND = fastMode ? 1200 : 8000;
      const midGx = (gx0 + gx1) / 2;
      const halfSpanX = Math.max(1, Math.abs(gx1 - gx0) / 2);
      const startIsHoriz = startSide === 'left' || startSide === 'right';
      const endIsHoriz = endSide === 'left' || endSide === 'right';
      const hasChannelRoom = startIsHoriz && endIsHoriz && Math.abs(gx1 - gx0) >= 3 && gy0 !== gy1;

      while (heapState.length > 0 && expanded < MAX_EXPAND) {
        const { st, gCost } = heapPop();
        if (gCost > bestCost[st]) continue;
        expanded++;

        const cell = Math.trunc(st / 5);
        if (cell === goalCell) {
          foundState = st;
          break;
        }
        const curDir = st - cell * 5;
        const ly = Math.trunc(cell / gridW);
        const lx = cell - ly * gridW;
        const curGx = lx + minGx;
        const curGy = ly + minGy;
        const curKey = packCell(curGx, curGy);

        for (let d = 0; d < 4; d++) {
          const nlx = lx + dxArr[d];
          const nly = ly + dyArr[d];
          if (nlx < 0 || nlx >= gridW || nly < 0 || nly >= gridH) continue;

          const nCell = nly * gridW + nlx;
          const nx = nlx + minGx;
          const ny = nly + minGy;
          const nKey = packCell(nx, ny);

          // Forbid stepping back onto an existing node or pin tip of the same net's Steiner tree (prevents closed loops!)
          if (
            canUseNetTree &&
            (existingTree!.nodes.has(nKey) || (nKey !== endKey && existingTree!.pinCells.has(nKey)))
          ) {
            continue;
          }

          const isHorizStep = d === 0 || d === 1;
          const segMap = isHorizStep ? horizOwner : vertOwner;
          const segKeyCell = d === 0 || d === 2 ? curKey : nKey;
          const segOwner = segMap.get(segKeyCell);
          const sameNetSeg = segOwner === netId;
          const foreignSeg = segOwner !== undefined && segOwner !== netId;

          // Same-net trunk segments cost 1.0 (admissible with Manhattan h);
          // fresh segments running 1-cell parallel adjacent to a foreign wire get a subtle -0.10 preference (1.25 vs 1.35)
          // so buses pack neatly side-by-side, while 1-cell parallel shadow copies of the SAME net are heavily penalized!
          let stepCost: number;
          if (sameNetSeg) {
            stepCost = SAME_NET_STEP_COST;
          } else if (!foreignSeg) {
            const adjDelta = isHorizStep ? 1 : COORD_STRIDE;
            const adjSameParallel =
              isSameExclusive(segMap, segKeyCell - adjDelta, netId) ||
              isSameExclusive(segMap, segKeyCell + adjDelta, netId);
            const onTerminalStub = isHorizStep
              ? nx === gx1 || curGx === gx1 || nx === gx0 || curGx === gx0
              : ny === gy1 || curGy === gy1 || ny === gy0 || curGy === gy0;
            if (adjSameParallel && !onTerminalStub) {
              stepCost = EMPTY_STEP_COST + SAME_NET_PARALLEL_ADJ_PENALTY;
            } else {
              const adjForeignParallel =
                isForeign(segMap, segKeyCell - adjDelta, netId) ||
                isForeign(segMap, segKeyCell + adjDelta, netId);
              stepCost = adjForeignParallel ? PARALLEL_ADJ_STEP_COST : EMPTY_STEP_COST;
            }
          } else {
            stepCost = EMPTY_STEP_COST;
          }

          if (curDir !== 4 && curDir !== d) {
            stepCost += d === (curDir ^ 1) ? BEND_PENALTY * 2 : BEND_PENALTY;
          }
          if (nCell === goalCell && endArrivalDir !== 4 && d !== endArrivalDir) {
            stepCost += d === (endArrivalDir ^ 1) ? BEND_PENALTY * 2 : BEND_PENALTY;
          }
          if (nKey !== startKey && nKey !== endKey && blockedCells.has(nKey)) {
            stepCost += BLOCKED_PENALTY;
          }

          if (foreignSeg) {
            stepCost += FOREIGN_OVERLAP_PENALTY;
          } else if (!sameNetSeg && isForeign(nodeOwner, nKey, netId)) {
            stepCost += FOREIGN_CROSSING_PENALTY;
          }

          if (!sameNetSeg && hasChannelRoom && (d === 2 || d === 3)) {
            const distRatio = Math.min(1.5, Math.abs(nx - midGx) / halfSpanX);
            stepCost += distRatio * 0.35;
            if (nx === gx0 || nx === gx1) stepCost += 0.7;
          }

          const ng = gCost + stepCost;
          const nState = nCell * 5 + d;
          if (bestCost[nState] <= ng) continue;
          bestCost[nState] = ng;
          parentState[nState] = st;
          const h = Math.abs(gx1 - nx) + Math.abs(gy1 - ny);
          heapPush(nState, ng, ng + h);
        }
      }

      let gridPts: Point[];
      if (foundState !== -1 && bestCost[foundState] < BLOCKED_PENALTY) {
        gridPts = [];
        let curSt = foundState;
        while (curSt !== -1) {
          const cell = Math.trunc(curSt / 5);
          const ly = Math.trunc(cell / gridW);
          const lx = cell - ly * gridW;
          gridPts.push({ x: (lx + minGx) * g, y: (ly + minGy) * g });
          curSt = parentState[curSt];
        }
        gridPts.reverse();
      } else {
        gridPts = buildFallbackRoute();
      }
      return finalizeGridRoute(gridPts);
    },
  };
}

function segKey(ax: number, ay: number, bx: number, by: number): string {
  if (ax < bx || (ax === bx && ay < by)) return `${ax},${ay}-${bx},${by}`;
  return `${bx},${by}-${ax},${ay}`;
}

export function simplifyPolyline(points: Point[]): Point[] {
  if (points.length <= 2) return points;
  const dedup: Point[] = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const prev = dedup[dedup.length - 1];
    if (Math.hypot(points[i].x - prev.x, points[i].y - prev.y) > 0.5) {
      dedup.push(points[i]);
    }
  }
  if (dedup.length <= 2) return dedup;
  const out: Point[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1];
    const b = dedup[i];
    const c = dedup[i + 1];
    const collinearX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const collinearY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!collinearX && !collinearY) {
      out.push(b);
    }
  }
  out.push(dedup[dedup.length - 1]);
  return out;
}

/**
 * Obstacle-aware, anti-overlap orthogonal A* wire router (Grid-Fit) or direct polyline (Free).
 * Supports dedicated horizontal detour corridors (`preferredDetourY`) for global clock/reset rails
 * and right-to-left feedback signals so wires cleanly route around modules instead of crossing them.
 */
export function routeWire(
  start: Point,
  end: Point,
  options: {
    startSide?: PinSide;
    endSide?: PinSide;
    circuit: CircuitDocument;
    project?: ProjectDocument;
    routeMode: RouteMode;
    ignoreWireId?: string;
    gridSize?: number;
    /** Optional horizontal corridor Y (world coords) for detour routing around modules */
    preferredDetourY?: number;
    /** When true (e.g. shared global CLK/RST trunk), allow sharing the same horizontal rail Y */
    allowSharedDetourY?: boolean;
    /** Optional endpoint / net metadata so wires of the same topology share clean trunk segments */
    from?: PinRef;
    to?: PinRef;
    netLabel?: string;
  },
): Point[] {
  const {
    startSide,
    endSide,
    circuit,
    project,
    routeMode,
    ignoreWireId,
    preferredDetourY,
    allowSharedDetourY,
    from,
    to,
    netLabel,
  } = options;
  const g = options.gridSize ?? GRID_SIZE;

  if (routeMode === 'free') {
    return simplifyPolyline([start, end]);
  }

  // Compute grid-snapped entry/exit stub points slightly outside pins
  const sd = sideDir(startSide);
  const ed = sideDir(endSide);
  const sStub: Point = {
    x: snapToGrid(start.x + sd.x * g, g),
    y: snapToGrid(start.y + sd.y * g, g),
  };
  const eStub: Point = {
    x: snapToGrid(end.x + ed.x * g, g),
    y: snapToGrid(end.y + ed.y * g, g),
  };

  const gx0 = Math.round(sStub.x / g);
  const gy0 = Math.round(sStub.y / g);
  const gx1 = Math.round(eStub.x / g);
  const gy1 = Math.round(eStub.y / g);

  // Build obstacle grid (gate bodies) and track vertical extent of gates between start and end
  const blockedCells = new Set<string>();
  const spanMinX = Math.min(start.x, end.x) - g * 2;
  const spanMaxX = Math.max(start.x, end.x) + g * 2;
  let obsMinGy = Math.min(gy0, gy1);
  let obsMaxGy = Math.max(gy0, gy1);

  for (const gate of circuit.gates) {
    const b = getGateBounds(gate, project);
    const x0 = Math.floor((b.x - 2) / g);
    const x1 = Math.ceil((b.x + b.width + 2) / g);
    const y0 = Math.floor((b.y - 2) / g);
    const y1 = Math.ceil((b.y + b.height + 2) / g);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        blockedCells.add(`${x},${y}`);
      }
    }
    if (b.x + b.width >= spanMinX && b.x <= spanMaxX) {
      obsMinGy = Math.min(obsMinGy, y0);
      obsMaxGy = Math.max(obsMaxGy, y1);
    }
  }
  blockedCells.delete(`${gx0},${gy0}`);
  blockedCells.delete(`${gx1},${gy1}`);

  const margin = 8;
  // Prevent forward A* routes from looping backward behind right-facing source pins or past left-facing target pins!
  const minGx =
    startSide === 'right' && gx1 >= gx0
      ? gx0
      : endSide === 'right' && gx1 <= gx0
        ? gx1
        : Math.min(gx0, gx1) - margin;
  const maxGx =
    endSide === 'left' && gx1 >= gx0
      ? gx1
      : startSide === 'left' && gx1 <= gx0
        ? gx0
        : Math.max(gx0, gx1) + margin;
  const minGy = Math.min(Math.min(gy0, gy1) - margin, obsMinGy - 3);
  const maxGy = Math.max(Math.max(gy0, gy1) + margin, obsMaxGy + 3);

  const sameNetWireIds = collectSameNetWireIds(circuit.wires, from, to, netLabel, ignoreWireId);

  const usedSegments = new Set<string>();
  const usedNodes = new Set<string>();
  for (const wire of circuit.wires) {
    if (wire.id === ignoreWireId || sameNetWireIds.has(wire.id)) continue;
    for (let i = 0; i < wire.points.length - 1; i++) {
      const a = wire.points[i];
      const b = wire.points[i + 1];
      const ax = Math.round(a.x / g);
      const ay = Math.round(a.y / g);
      const bx = Math.round(b.x / g);
      const by = Math.round(b.y / g);
      if (ax === bx) {
        const yMin = Math.min(ay, by);
        const yMax = Math.max(ay, by);
        for (let y = yMin; y < yMax; y++) {
          usedSegments.add(segKey(ax, y, ax, y + 1));
          usedNodes.add(`${ax},${y}`);
        }
      } else if (ay === by) {
        const xMin = Math.min(ax, bx);
        const xMax = Math.max(ax, bx);
        for (let x = xMin; x < xMax; x++) {
          usedSegments.add(segKey(x, ay, x + 1, ay));
          usedNodes.add(`${x},${ay}`);
        }
      }
    }
  }

  /** Helper: pick a clean vertical channel X that avoids overlapping existing vertical segments & gates */
  const findFreeChannelX = (
    baseGx: number,
    yA: number,
    yB: number,
    preferDir: -1 | 0 | 1 = 0,
    restrictDir: -1 | 0 | 1 = 0,
    horizY?: number,
  ): number => {
    const yMin = Math.min(yA, yB);
    const yMax = Math.max(yA, yB);
    const scoreX = (cx: number) => {
      let cost = 0;
      for (let y = yMin; y <= yMax; y++) {
        if (y < yMax && usedSegments.has(segKey(cx, y, cx, y + 1))) cost += 100;
        if (blockedCells.has(`${cx},${y}`)) cost += 250;
      }
      if (horizY !== undefined && cx !== baseGx) {
        const hxMin = Math.min(baseGx, cx);
        const hxMax = Math.max(baseGx, cx);
        for (let x = hxMin; x <= hxMax; x++) {
          if (x !== baseGx && blockedCells.has(`${x},${horizY}`)) cost += 500;
        }
      }
      return cost;
    };
    let bestGx = baseGx;
    let bestCost = scoreX(baseGx);
    if (bestCost === 0) return bestGx * g;
    for (let offset = 1; offset <= 16; offset++) {
      const cands =
        restrictDir > 0
          ? [baseGx + offset]
          : restrictDir < 0
            ? [baseGx - offset]
            : preferDir > 0
              ? [baseGx + offset, baseGx - offset]
              : [baseGx - offset, baseGx + offset];
      for (const cand of cands) {
        const c = scoreX(cand);
        if (c < bestCost) {
          bestCost = c;
          bestGx = cand;
          if (c === 0) return bestGx * g;
        }
      }
    }
    return bestGx * g;
  };

  /** Helper: pick a clean horizontal rail Y that avoids overlapping gates and parallel horizontal wires */
  const findFreeTrackY = (
    baseGy: number,
    xA: number,
    xB: number,
    stepDir: -1 | 1,
    ignoreWireOverlap = false,
  ): number => {
    const xMin = Math.min(xA, xB);
    const xMax = Math.max(xA, xB);
    const scoreY = (cy: number) => {
      let cost = 0;
      for (let x = xMin; x <= xMax; x++) {
        if (!ignoreWireOverlap && x < xMax && usedSegments.has(segKey(x, cy, x + 1, cy))) {
          cost += 100;
        }
        if (blockedCells.has(`${x},${cy}`)) cost += 250;
      }
      return cost;
    };
    let bestGy = baseGy;
    let bestCost = scoreY(baseGy);
    if (bestCost === 0) return bestGy * g;
    for (let offset = 1; offset <= 18; offset++) {
      const cand = baseGy + stepDir * offset;
      const c = scoreY(cand);
      if (c < bestCost) {
        bestCost = c;
        bestGy = cand;
        if (c === 0) return bestGy * g;
      }
    }
    return bestGy * g;
  };

  /** Build a clean obstacle-free U-detour path along a horizontal rail at `detourGy` */
  const buildDetourRoute = (detourGy: number, stepDir: -1 | 1, allowSharedY = false): Point[] => {
    const exitPref: -1 | 0 | 1 = sd.x > 0 ? 1 : sd.x < 0 ? -1 : 0;
    const entryPref: -1 | 0 | 1 = ed.x > 0 ? 1 : ed.x < 0 ? -1 : 0;
    // Constrain channel search to the pin's outward half-space so wires NEVER cut backward through their own gate body!
    const exitX = findFreeChannelX(gx0, gy0, detourGy, exitPref, exitPref, gy0);
    const entryX = findFreeChannelX(gx1, detourGy, gy1, entryPref, entryPref, gy1);
    const trackY = findFreeTrackY(
      detourGy,
      Math.round(exitX / g),
      Math.round(entryX / g),
      stepDir,
      allowSharedY,
    );
    return simplifyPolyline([
      start,
      sStub,
      { x: exitX, y: sStub.y },
      { x: exitX, y: trackY },
      { x: entryX, y: trackY },
      { x: entryX, y: eStub.y },
      eStub,
      end,
    ]);
  };

  // Explicit corridor routing (global CLK/RST top rail or right-to-left feedback bottom rail)
  if (preferredDetourY !== undefined) {
    const detourGy = Math.round(preferredDetourY / g);
    const stepDir: -1 | 1 = detourGy <= Math.min(gy0, gy1) ? -1 : 1;
    return buildDetourRoute(detourGy, stepDir, Boolean(allowSharedDetourY));
  }

  /** Obstacle-aware fallback when A* area is huge or exhausted */
  const buildFallbackRoute = (): Point[] => {
    // Check if a clean Z-route intersects any blocked gate cells
    const midX = findFreeChannelX(Math.round((gx0 + gx1) / 2), gy0, gy1);
    const midGx = Math.round(midX / g);
    let hitsObstacle = gx1 < gx0; // right-to-left wires prefer detouring around modules
    if (!hitsObstacle) {
      const checkH = (xA: number, xB: number, y: number) => {
        for (let x = Math.min(xA, xB); x <= Math.max(xA, xB); x++) {
          if (blockedCells.has(`${x},${y}`)) return true;
        }
        return false;
      };
      const checkV = (x: number, yA: number, yB: number) => {
        for (let y = Math.min(yA, yB); y <= Math.max(yA, yB); y++) {
          if (blockedCells.has(`${x},${y}`)) return true;
        }
        return false;
      };
      hitsObstacle = checkH(gx0, midGx, gy0) || checkV(midGx, gy0, gy1) || checkH(midGx, gx1, gy1);
    }

    if (!hitsObstacle) {
      return simplifyPolyline([
        start,
        sStub,
        { x: midX, y: sStub.y },
        { x: midX, y: eStub.y },
        eStub,
        end,
      ]);
    }

    // Choose shorter vertical detour: above all intervening gates vs below all intervening gates
    const topGy = obsMinGy - 2;
    const botGy = obsMaxGy + 2;
    const distTop = Math.abs(gy0 - topGy) + Math.abs(gy1 - topGy);
    const distBot = Math.abs(gy0 - botGy) + Math.abs(gy1 - botGy);
    return distTop <= distBot ? buildDetourRoute(topGy, -1) : buildDetourRoute(botGy, 1);
  };

  // Limit A* search box for very long routes to guarantee snappy frame times
  const gridW = maxGx - minGx + 1;
  const gridH = maxGy - minGy + 1;
  if (gridW * gridH > 9000) {
    return buildFallbackRoute();
  }

  // Fast flat TypedArray lookup grids + Binary Min-Heap A* (50x-100x faster than string Maps + linear scan!)
  const cellCount = gridW * gridH;
  const blockedArr = new Uint8Array(cellCount);
  const usedNodeArr = new Uint8Array(cellCount);
  const usedHorizArr = new Uint8Array(cellCount); // segment (x,y)-(x+1,y)
  const usedVertArr = new Uint8Array(cellCount); // segment (x,y)-(x,y+1)

  for (const gate of circuit.gates) {
    const b = getGateBounds(gate, project);
    const x0 = Math.max(minGx, Math.floor((b.x - 2) / g));
    const x1 = Math.min(maxGx, Math.ceil((b.x + b.width + 2) / g));
    const y0 = Math.max(minGy, Math.floor((b.y - 2) / g));
    const y1 = Math.min(maxGy, Math.ceil((b.y + b.height + 2) / g));
    for (let y = y0; y <= y1; y++) {
      const row = (y - minGy) * gridW;
      for (let x = x0; x <= x1; x++) {
        blockedArr[row + (x - minGx)] = 1;
      }
    }
  }
  blockedArr[(gy0 - minGy) * gridW + (gx0 - minGx)] = 0;
  blockedArr[(gy1 - minGy) * gridW + (gx1 - minGx)] = 0;

  // Bitflags in typed arrays: 1 = foreign net, 2 = same net (trunk-shareable), 3 = both
  for (const wire of circuit.wires) {
    if (wire.id === ignoreWireId) continue;
    const flag = sameNetWireIds.has(wire.id) ? 2 : 1;
    for (let i = 0; i < wire.points.length - 1; i++) {
      const a = wire.points[i];
      const b = wire.points[i + 1];
      const ax = Math.round(a.x / g);
      const ay = Math.round(a.y / g);
      const bx = Math.round(b.x / g);
      const by = Math.round(b.y / g);
      if (ax === bx && ax >= minGx && ax <= maxGx) {
        const yMin = Math.max(minGy, Math.min(ay, by));
        const yMax = Math.min(maxGy, Math.max(ay, by));
        const lx = ax - minGx;
        for (let y = yMin; y < yMax; y++) {
          const idx = (y - minGy) * gridW + lx;
          usedVertArr[idx] |= flag;
          usedNodeArr[idx] |= flag;
        }
      } else if (ay === by && ay >= minGy && ay <= maxGy) {
        const xMin = Math.max(minGx, Math.min(ax, bx));
        const xMax = Math.min(maxGx, Math.max(ax, bx));
        const row = (ay - minGy) * gridW;
        for (let x = xMin; x < xMax; x++) {
          const idx = row + (x - minGx);
          usedHorizArr[idx] |= flag;
          usedNodeArr[idx] |= flag;
        }
      }
    }
  }

  // Binary min-heap keyed by fCost with O(1) TypedArray state & parent tracking
  const totalStates = cellCount * 5; // dir: 0..3 plus 4 = start(-1)
  const bestCost = new Float64Array(totalStates);
  bestCost.fill(Infinity);
  const parentState = new Int32Array(totalStates);
  parentState.fill(-1);

  const heapState: number[] = [];
  const heapF: number[] = [];
  const heapG: number[] = [];

  const heapPush = (st: number, gCost: number, fCost: number) => {
    let i = heapState.length;
    heapState.push(st);
    heapG.push(gCost);
    heapF.push(fCost);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= fCost) break;
      heapState[i] = heapState[p];
      heapG[i] = heapG[p];
      heapF[i] = heapF[p];
      i = p;
    }
    heapState[i] = st;
    heapG[i] = gCost;
    heapF[i] = fCost;
  };

  const heapPop = (): { st: number; gCost: number } => {
    const topSt = heapState[0];
    const topG = heapG[0];
    const lastIdx = heapState.length - 1;
    const lastSt = heapState.pop()!;
    const lastG = heapG.pop()!;
    const lastF = heapF.pop()!;
    if (lastIdx > 0) {
      let i = 0;
      const len = heapState.length;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && heapF[l] < (smallest === i ? lastF : heapF[smallest])) smallest = l;
        if (r < len && heapF[r] < (smallest === i ? lastF : heapF[smallest])) smallest = r;
        if (smallest === i) break;
        heapState[i] = heapState[smallest];
        heapG[i] = heapG[smallest];
        heapF[i] = heapF[smallest];
        i = smallest;
      }
      heapState[i] = lastSt;
      heapG[i] = lastG;
      heapF[i] = lastF;
    }
    return { st: topSt, gCost: topG };
  };

  const dxArr = [1, -1, 0, 0];
  const dyArr = [0, 0, 1, -1];
  const startCell = (gy0 - minGy) * gridW + (gx0 - minGx);
  const goalCell = (gy1 - minGy) * gridW + (gx1 - minGx);
  const initDir = sideToOutDir(startSide);
  const endArrivalDir = sideToInDir(endSide);
  const startState = startCell * 5 + initDir;
  bestCost[startState] = 0;
  heapPush(startState, 0, Math.abs(gx1 - gx0) + Math.abs(gy1 - gy0));

  let foundState = -1;
  let expanded = 0;
  const MAX_EXPAND = 6500;
  const midGx = (gx0 + gx1) / 2;
  const halfSpanX = Math.max(1, Math.abs(gx1 - gx0) / 2);
  const startIsHoriz = startSide === 'left' || startSide === 'right';
  const endIsHoriz = endSide === 'left' || endSide === 'right';
  const hasChannelRoom = startIsHoriz && endIsHoriz && Math.abs(gx1 - gx0) >= 3 && gy0 !== gy1;

  while (heapState.length > 0 && expanded < MAX_EXPAND) {
    const { st, gCost } = heapPop();
    if (gCost > bestCost[st]) continue; // stale duplicate heap entry
    expanded++;

    const cell = Math.trunc(st / 5);
    if (cell === goalCell) {
      foundState = st;
      break;
    }
    const curDir = st - cell * 5;
    const ly = Math.trunc(cell / gridW);
    const lx = cell - ly * gridW;

    for (let d = 0; d < 4; d++) {
      const nlx = lx + dxArr[d];
      const nly = ly + dyArr[d];
      if (nlx < 0 || nlx >= gridW || nly < 0 || nly >= gridH) continue;

      const nCell = nly * gridW + nlx;
      const isHorizStep = d === 0 || d === 1;
      const segIdx = d === 0 || d === 2 ? cell : nCell;
      // Check segment overlap via flat typed arrays (1 = foreign, 2 = same-net trunk, 3 = both)
      const segFlag = isHorizStep ? usedHorizArr[segIdx] : usedVertArr[segIdx];
      const sameNetSeg = segFlag === 2;
      const foreignSeg = (segFlag & 1) !== 0;

      let stepCost: number;
      if (sameNetSeg) {
        stepCost = SAME_NET_STEP_COST;
      } else if (!foreignSeg) {
        let adjForeignParallel = false;
        if (isHorizStep) {
          if (ly > 0 && (usedHorizArr[segIdx - gridW] & 1) !== 0) adjForeignParallel = true;
          else if (ly + 1 < gridH && (usedHorizArr[segIdx + gridW] & 1) !== 0)
            adjForeignParallel = true;
        } else {
          if (lx > 0 && (usedVertArr[segIdx - 1] & 1) !== 0) adjForeignParallel = true;
          else if (lx + 1 < gridW && (usedVertArr[segIdx + 1] & 1) !== 0) adjForeignParallel = true;
        }
        stepCost = adjForeignParallel ? PARALLEL_ADJ_STEP_COST : EMPTY_STEP_COST;
      } else {
        stepCost = EMPTY_STEP_COST;
      }

      if (curDir !== 4 && curDir !== d) {
        stepCost += d === (curDir ^ 1) ? BEND_PENALTY * 2 : BEND_PENALTY;
      }
      if (nCell === goalCell && endArrivalDir !== 4 && d !== endArrivalDir) {
        stepCost += d === (endArrivalDir ^ 1) ? BEND_PENALTY * 2 : BEND_PENALTY;
      }
      if (blockedArr[nCell]) stepCost += 240;

      if (foreignSeg) stepCost += FOREIGN_OVERLAP_PENALTY;
      else if (!sameNetSeg && (usedNodeArr[nCell] & 1) !== 0) stepCost += FOREIGN_CROSSING_PENALTY;

      if (!sameNetSeg && hasChannelRoom && (d === 2 || d === 3)) {
        const nx = nlx + minGx;
        const distRatio = Math.min(1.5, Math.abs(nx - midGx) / halfSpanX);
        stepCost += distRatio * 0.35;
        if (nx === gx0 || nx === gx1) stepCost += 0.7;
      }

      const ng = gCost + stepCost;
      const nState = nCell * 5 + d;
      if (bestCost[nState] <= ng) continue;
      bestCost[nState] = ng;
      parentState[nState] = st;
      const h = Math.abs(gx1 - (nlx + minGx)) + Math.abs(gy1 - (nly + minGy));
      heapPush(nState, ng, ng + h);
    }
  }

  if (foundState !== -1) {
    const gridPts: Point[] = [];
    let curSt = foundState;
    while (curSt !== -1) {
      const cell = Math.trunc(curSt / 5);
      const ly = Math.trunc(cell / gridW);
      const lx = cell - ly * gridW;
      gridPts.push({ x: (lx + minGx) * g, y: (ly + minGy) * g });
      curSt = parentState[curSt];
    }
    gridPts.reverse();
    return simplifyPolyline([start, ...gridPts, end]);
  }

  return buildFallbackRoute();
}

/** Update wires attached to moved gates so they stay cleanly attached and non-overlapping */
export function rerouteWiresForGates(
  movedGateIds: Set<string>,
  circuit: CircuitDocument,
  project?: ProjectDocument,
): Wire[] {
  const gateMap = new Map(circuit.gates.map((g) => [g.id, g]));
  const pinCache = new Map<string, ReturnType<typeof getGatePins>>();

  const lookupPin = (gateId: string, pinId: string) => {
    const gate = gateMap.get(gateId);
    if (!gate) return null;
    let pins = pinCache.get(gateId);
    if (!pins) {
      pins = getGatePins(gate, project);
      pinCache.set(gateId, pins);
    }
    const pin = pins.find((p) => p.id === pinId);
    if (!pin) return null;
    return {
      pos: getPinWorldPos(gate, pin),
      side: getPinWorldSide(pin.side, gate.rotation),
    };
  };

  // Clone array progressively so later re-routed wires avoid earlier ones
  const nextWires = circuit.wires.map((w) => ({ ...w, points: w.points.slice() }));
  const tempCircuit: CircuitDocument = { ...circuit, wires: nextWires };

  for (let i = 0; i < nextWires.length; i++) {
    const w = nextWires[i];
    const fromMoved = w.from && movedGateIds.has(w.from.gateId);
    const toMoved = w.to && movedGateIds.has(w.to.gateId);
    if (!fromMoved && !toMoved) continue;

    const fromInfo = w.from ? lookupPin(w.from.gateId, w.from.pinId) : null;
    const toInfo = w.to ? lookupPin(w.to.gateId, w.to.pinId) : null;

    const startPt = fromInfo ? fromInfo.pos : w.points[0];
    const endPt = toInfo ? toInfo.pos : w.points[w.points.length - 1];

    if (w.routeMode === 'free' && w.points.length > 2) {
      const pts = w.points.slice();
      pts[0] = startPt;
      pts[pts.length - 1] = endPt;
      nextWires[i] = { ...w, points: pts };
    } else {
      const routed = routeWire(startPt, endPt, {
        startSide: fromInfo?.side,
        endSide: toInfo?.side,
        circuit: tempCircuit,
        project,
        routeMode: w.routeMode,
        ignoreWireId: w.id,
        from: w.from,
        to: w.to,
        netLabel: w.netLabel,
      });
      nextWires[i] = { ...w, points: routed };
    }
  }

  return nextWires;
}

export interface WireCrossing {
  wireId: string;
  segIndex: number;
  x: number;
  y: number;
}

/** Detect orthogonal non-connected crossings (horizontal over vertical) so renderer draws bridge hops.
 * Deduplicates overlapping vertical crossings at the same (or very close) X on a horizontal segment
 * so the renderer never backtracks a straight line through an already-drawn bridge arc!
 */
export function findOrthogonalCrossings(wires: Wire[]): WireCrossing[] {
  interface VSeg {
    wireIdx: number;
    x: number;
    yMin: number;
    yMax: number;
  }
  const vSegs: VSeg[] = [];
  for (let j = 0; j < wires.length; j++) {
    const wb = wires[j];
    for (let sj = 0; sj < wb.points.length - 1; sj++) {
      const b1 = wb.points[sj];
      const b2 = wb.points[sj + 1];
      if (Math.abs(b1.x - b2.x) > 0.5) continue;
      const vyMin = Math.min(b1.y, b2.y);
      const vyMax = Math.max(b1.y, b2.y);
      if (vyMax - vyMin < 14) continue;
      vSegs.push({ wireIdx: j, x: b1.x, yMin: vyMin, yMax: vyMax });
    }
  }
  if (vSegs.length === 0) return [];
  vSegs.sort((a, b) => a.x - b.x);

  // Binary search lower bound for vSegs[idx].x > targetX
  const lowerBound = (targetX: number): number => {
    let lo = 0;
    let hi = vSegs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (vSegs[mid].x <= targetX) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const crossings: WireCrossing[] = [];
  for (let i = 0; i < wires.length; i++) {
    const wa = wires[i];
    for (let si = 0; si < wa.points.length - 1; si++) {
      const a1 = wa.points[si];
      const a2 = wa.points[si + 1];
      // Only place hop on horizontal segments crossing vertical segments of other wires
      if (Math.abs(a1.y - a2.y) > 0.5) continue;
      const hy = a1.y;
      const hxMin = Math.min(a1.x, a2.x);
      const hxMax = Math.max(a1.x, a2.x);
      if (hxMax - hxMin < 14) continue;

      const xLo = hxMin + 7;
      const xHi = hxMax - 7;
      let lastX = -Infinity;
      for (let idx = lowerBound(xLo); idx < vSegs.length; idx++) {
        const vs = vSegs[idx];
        if (vs.x >= xHi) break;
        if (vs.wireIdx === i) continue;
        if (hy > vs.yMin + 7 && hy < vs.yMax - 7) {
          // vSegs is already sorted by x, so we can deduplicate on the fly!
          if (vs.x - lastX >= 12) {
            crossings.push({ wireId: wa.id, segIndex: si, x: vs.x, y: hy });
            lastX = vs.x;
          }
        }
      }
    }
  }
  return crossings;
}

/**
 * Detect genuine T-junction / multi-way branch solder dots (degree >= 3).
 * Two wires meeting 1-to-1 end-to-end have branch degree 2 and do NOT get a spurious midpoint dot;
 * an endpoint landing in the interior of another wire counts as 1 + 2 = 3 branches (gets a dot),
 * and 3+ wire endpoints meeting at the same point also count as >= 3 branches (gets a dot).
 */
export function findWireJunctions(wires: Wire[]): { x: number; y: number; wireId: string }[] {
  const junctions: { x: number; y: number; wireId: string }[] = [];
  const seen = new Set<string>();
  const EPS = 3;

  // Spatial grid bucket (cell size = 20px) for O(1) endpoint/segment lookup on huge circuits
  const CELL = 20;
  const endBuckets = new Map<number, { x: number; y: number; wireIdx: number }[]>();
  const hSegBuckets = new Map<
    number,
    { wireIdx: number; y: number; xMin: number; xMax: number }[]
  >();
  const vSegBuckets = new Map<
    number,
    { wireIdx: number; x: number; yMin: number; yMax: number }[]
  >();
  const diagSegs: { wireIdx: number; a: Point; b: Point }[] = [];

  const pushBucket = <T>(map: Map<number, T[]>, key: number, item: T) => {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(item);
  };

  for (let j = 0; j < wires.length; j++) {
    const wb = wires[j];
    if (wb.points.length < 2) continue;
    const wStart = wb.points[0];
    const wEnd = wb.points[wb.points.length - 1];
    pushBucket(endBuckets, packCell(Math.round(wStart.x / CELL), Math.round(wStart.y / CELL)), {
      x: wStart.x,
      y: wStart.y,
      wireIdx: j,
    });
    if (Math.hypot(wEnd.x - wStart.x, wEnd.y - wStart.y) > EPS) {
      pushBucket(endBuckets, packCell(Math.round(wEnd.x / CELL), Math.round(wEnd.y / CELL)), {
        x: wEnd.x,
        y: wEnd.y,
        wireIdx: j,
      });
    }
    for (let k = 0; k < wb.points.length - 1; k++) {
      const a = wb.points[k];
      const b = wb.points[k + 1];
      if (Math.abs(a.y - b.y) <= 0.5) {
        const yKey = Math.round(a.y / CELL);
        pushBucket(hSegBuckets, yKey, {
          wireIdx: j,
          y: a.y,
          xMin: Math.min(a.x, b.x),
          xMax: Math.max(a.x, b.x),
        });
      } else if (Math.abs(a.x - b.x) <= 0.5) {
        const xKey = Math.round(a.x / CELL);
        pushBucket(vSegBuckets, xKey, {
          wireIdx: j,
          x: a.x,
          yMin: Math.min(a.y, b.y),
          yMax: Math.max(a.y, b.y),
        });
      } else {
        diagSegs.push({ wireIdx: j, a, b });
      }
    }
  }

  for (let i = 0; i < wires.length; i++) {
    const wa = wires[i];
    if (wa.points.length < 2) continue;
    const ends = [wa.points[0], wa.points[wa.points.length - 1]];
    for (const ep of ends) {
      const key = `${Math.round(ep.x)},${Math.round(ep.y)}`;
      if (seen.has(key)) continue;

      let branchCount = 0;
      const matchedWireEnd = new Set<number>();
      const cx = Math.round(ep.x / CELL);
      const cy = Math.round(ep.y / CELL);

      // 1. Check nearby endpoints in 3x3 grid neighborhood
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const list = endBuckets.get(packCell(cx + dx, cy + dy));
          if (!list) continue;
          for (const item of list) {
            if (Math.hypot(ep.x - item.x, ep.y - item.y) <= EPS) {
              branchCount += 1;
              matchedWireEnd.add(item.wireIdx);
            }
          }
        }
      }

      // 2. If < 3 already, check if ep lies strictly in interior of any horizontal/vertical/diagonal segment
      if (branchCount < 3) {
        for (let dy = -1; dy <= 1 && branchCount < 3; dy++) {
          const hList = hSegBuckets.get(cy + dy);
          if (!hList) continue;
          for (const hs of hList) {
            if (matchedWireEnd.has(hs.wireIdx)) continue;
            if (Math.abs(ep.y - hs.y) <= EPS && ep.x >= hs.xMin - EPS && ep.x <= hs.xMax + EPS) {
              branchCount += 2;
              matchedWireEnd.add(hs.wireIdx);
              if (branchCount >= 3) break;
            }
          }
        }
      }

      if (branchCount < 3) {
        for (let dx = -1; dx <= 1 && branchCount < 3; dx++) {
          const vList = vSegBuckets.get(cx + dx);
          if (!vList) continue;
          for (const vs of vList) {
            if (matchedWireEnd.has(vs.wireIdx)) continue;
            if (Math.abs(ep.x - vs.x) <= EPS && ep.y >= vs.yMin - EPS && ep.y <= vs.yMax + EPS) {
              branchCount += 2;
              matchedWireEnd.add(vs.wireIdx);
              if (branchCount >= 3) break;
            }
          }
        }
      }

      if (branchCount < 3 && diagSegs.length > 0) {
        for (const ds of diagSegs) {
          if (matchedWireEnd.has(ds.wireIdx)) continue;
          const minX = Math.min(ds.a.x, ds.b.x) - EPS;
          const maxX = Math.max(ds.a.x, ds.b.x) + EPS;
          const minY = Math.min(ds.a.y, ds.b.y) - EPS;
          const maxY = Math.max(ds.a.y, ds.b.y) + EPS;
          if (ep.x >= minX && ep.x <= maxX && ep.y >= minY && ep.y <= maxY) {
            const dx = ds.b.x - ds.a.x;
            const dy = ds.b.y - ds.a.y;
            const len = Math.hypot(dx, dy);
            const dist =
              len < 1e-6
                ? Math.hypot(ep.x - ds.a.x, ep.y - ds.a.y)
                : Math.abs((ep.x - ds.a.x) * dy - (ep.y - ds.a.y) * dx) / len;
            if (dist <= EPS) {
              branchCount += 2;
              matchedWireEnd.add(ds.wireIdx);
              if (branchCount >= 3) break;
            }
          }
        }
      }

      if (branchCount >= 3) {
        seen.add(key);
        junctions.push({ x: ep.x, y: ep.y, wireId: wa.id });
      }
    }

    // Also place T-junction solder dots where an interior bend vertex of a wire branches off
    // the middle of a same-topology wire's shared trunk segment!
    const waFrom = pinRefKey(wa.from);
    const waTo = pinRefKey(wa.to);
    const waLabel = wa.netLabel?.trim();
    const sharesTopology = (otherIdx: number): boolean => {
      if (otherIdx === i) return false;
      const wb = wires[otherIdx];
      if (waFrom && (pinRefKey(wb.from) === waFrom || pinRefKey(wb.to) === waFrom)) return true;
      if (waTo && (pinRefKey(wb.from) === waTo || pinRefKey(wb.to) === waTo)) return true;
      if (waLabel && wb.netLabel?.trim() === waLabel) return true;
      return false;
    };

    for (let vi = 1; vi < wa.points.length - 1; vi++) {
      const vp = wa.points[vi];
      const key = `${Math.round(vp.x)},${Math.round(vp.y)}`;
      if (seen.has(key)) continue;
      const cx = Math.round(vp.x / CELL);
      const cy = Math.round(vp.y / CELL);
      let isBranch = false;

      for (let dy = -1; dy <= 1 && !isBranch; dy++) {
        const hList = hSegBuckets.get(cy + dy);
        if (!hList) continue;
        for (const hs of hList) {
          if (!sharesTopology(hs.wireIdx)) continue;
          if (Math.abs(vp.y - hs.y) <= EPS && vp.x > hs.xMin + EPS && vp.x < hs.xMax - EPS) {
            isBranch = true;
            break;
          }
        }
      }
      if (!isBranch) {
        for (let dx = -1; dx <= 1 && !isBranch; dx++) {
          const vList = vSegBuckets.get(cx + dx);
          if (!vList) continue;
          for (const vs of vList) {
            if (!sharesTopology(vs.wireIdx)) continue;
            if (Math.abs(vp.x - vs.x) <= EPS && vp.y > vs.yMin + EPS && vp.y < vs.yMax - EPS) {
              isBranch = true;
              break;
            }
          }
        }
      }

      if (isBranch) {
        seen.add(key);
        junctions.push({ x: vp.x, y: vp.y, wireId: wa.id });
      }
    }
  }
  return junctions;
}

export function getSegmentOrientation(a: Point, b: Point): 'h' | 'v' | 'diag' {
  if (Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) >= 0.5) return 'h';
  if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) >= 0.5) return 'v';
  return 'diag';
}

/** Infer the outward continuation side at a floating wire tip so A* extends smoothly forward */
export function inferWireEndOutwardSide(
  points: Point[],
  end: 'start' | 'end',
): PinSide | undefined {
  if (points.length < 2) return undefined;
  const tip = end === 'start' ? points[0] : points[points.length - 1];
  const neighbor = end === 'start' ? points[1] : points[points.length - 2];
  const dx = tip.x - neighbor.x;
  const dy = tip.y - neighbor.y;
  if (Math.hypot(dx, dy) < 0.5) return undefined;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'right' : 'left';
  return dy >= 0 ? 'bottom' : 'top';
}

/**
 * Manually drag a wire segment while keeping both pin endpoints fixed.
 * - Horizontal segment: shifts Y (inserting corner stubs if touching an endpoint)
 * - Vertical segment: shifts X (inserting corner stubs if touching an endpoint)
 * - Diagonal segment: bends the segment by inserting a waypoint at targetWorld
 */
export function dragWireSegment(
  origPoints: Point[],
  segIndex: number,
  targetWorld: Point,
  routeMode: RouteMode,
  gridSize = GRID_SIZE,
): Point[] {
  if (origPoints.length < 2 || segIndex < 0 || segIndex >= origPoints.length - 1) {
    return origPoints.slice();
  }
  const pts = origPoints.map((p) => ({ x: p.x, y: p.y }));
  const a = pts[segIndex];
  const b = pts[segIndex + 1];
  const orient = getSegmentOrientation(a, b);
  const snap = routeMode === 'grid';

  if (orient === 'h') {
    const newY = snap ? snapToGrid(targetWorld.y, gridSize) : Math.round(targetWorld.y);
    const touchesStart = segIndex === 0;
    const touchesEnd = segIndex === pts.length - 2;
    const result: Point[] = [];
    for (let i = 0; i < pts.length; i++) {
      if (i === segIndex) {
        if (touchesStart) {
          result.push({ x: a.x, y: a.y });
          result.push({ x: a.x, y: newY });
        } else {
          result.push({ x: a.x, y: newY });
        }
      } else if (i === segIndex + 1) {
        if (touchesEnd) {
          result.push({ x: b.x, y: newY });
          result.push({ x: b.x, y: b.y });
        } else {
          result.push({ x: b.x, y: newY });
        }
      } else {
        result.push(pts[i]);
      }
    }
    return result;
  }

  if (orient === 'v') {
    const newX = snap ? snapToGrid(targetWorld.x, gridSize) : Math.round(targetWorld.x);
    const touchesStart = segIndex === 0;
    const touchesEnd = segIndex === pts.length - 2;
    const result: Point[] = [];
    for (let i = 0; i < pts.length; i++) {
      if (i === segIndex) {
        if (touchesStart) {
          result.push({ x: a.x, y: a.y });
          result.push({ x: newX, y: a.y });
        } else {
          result.push({ x: newX, y: a.y });
        }
      } else if (i === segIndex + 1) {
        if (touchesEnd) {
          result.push({ x: newX, y: b.y });
          result.push({ x: b.x, y: b.y });
        } else {
          result.push({ x: newX, y: b.y });
        }
      } else {
        result.push(pts[i]);
      }
    }
    return result;
  }

  // Diagonal segment: insert a bend waypoint at targetWorld
  const bend: Point = {
    x: snap ? snapToGrid(targetWorld.x, gridSize) : Math.round(targetWorld.x),
    y: snap ? snapToGrid(targetWorld.y, gridSize) : Math.round(targetWorld.y),
  };
  pts.splice(segIndex + 1, 0, bend);
  return pts;
}

/**
 * Manually drag an interior corner/waypoint (0 < pointIndex < points.length - 1).
 * In grid mode, keeps adjacent segments orthogonal while keeping pin endpoints fixed.
 */
export function dragWireWaypoint(
  origPoints: Point[],
  pointIndex: number,
  targetWorld: Point,
  routeMode: RouteMode,
  gridSize = GRID_SIZE,
): Point[] {
  if (pointIndex <= 0 || pointIndex >= origPoints.length - 1) {
    return origPoints.slice();
  }
  const pts = origPoints.map((p) => ({ x: p.x, y: p.y }));
  const nx = routeMode === 'grid' ? snapToGrid(targetWorld.x, gridSize) : Math.round(targetWorld.x);
  const ny = routeMode === 'grid' ? snapToGrid(targetWorld.y, gridSize) : Math.round(targetWorld.y);

  if (routeMode === 'free') {
    pts[pointIndex] = { x: nx, y: ny };
    return pts;
  }

  // Grid mode: preserve orthogonality on both incident segments
  const prev = pts[pointIndex - 1];
  const cur = pts[pointIndex];
  const next = pts[pointIndex + 1];
  const prevOrient = getSegmentOrientation(prev, cur);
  const nextOrient = getSegmentOrientation(cur, next);

  const result: Point[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (i === pointIndex - 1) {
      if (i === 0) {
        result.push(prev);
        if (prevOrient === 'h') result.push({ x: prev.x, y: ny });
        else if (prevOrient === 'v') result.push({ x: nx, y: prev.y });
      } else {
        if (prevOrient === 'h') result.push({ x: prev.x, y: ny });
        else if (prevOrient === 'v') result.push({ x: nx, y: prev.y });
        else result.push(prev);
      }
    } else if (i === pointIndex) {
      result.push({ x: nx, y: ny });
    } else if (i === pointIndex + 1) {
      if (i === pts.length - 1) {
        if (nextOrient === 'h') result.push({ x: next.x, y: ny });
        else if (nextOrient === 'v') result.push({ x: nx, y: next.y });
        result.push(next);
      } else {
        if (nextOrient === 'h') result.push({ x: next.x, y: ny });
        else if (nextOrient === 'v') result.push({ x: nx, y: next.y });
        else result.push(next);
      }
    } else {
      result.push(pts[i]);
    }
  }
  return result;
}
