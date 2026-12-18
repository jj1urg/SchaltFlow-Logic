import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, ExternalLink, Maximize2, Minus, Move, Plus, Radio, X } from 'lucide-react';
import {
  computeTouchPanVelocity,
  computeWheelPanVelocity,
  hitTestGate,
  hitTestPin,
  PanSample,
  PinHit,
  screenToWorld,
  stepInertiaVelocity,
  Viewport,
  WheelPanSample,
} from '../canvas/hitTest';
import { renderCanvas } from '../canvas/renderer';
import { getGateBounds, resolveCircuitSymbolPins } from '../core/catalog';
import { resolveLiveSubcircuitPath } from '../core/debug';
import { BIT_X, dominantState, formatValue, SIGNAL_COLORS, X_CAUSE_COLORS } from '../core/logic4';
import { CircuitDocument, ProjectDocument, SimulationSnapshot } from '../core/types';
import { OverbarText } from './OverbarText';

interface LiveSubcircuitPopupProps {
  rootCircuit: CircuitDocument;
  project: ProjectDocument;
  rootSnapshot: SimulationSnapshot | null;
  simActive: boolean;
  gatePath: string[];
  onChangeGatePath: (nextPath: string[]) => void;
  onOpenCircuitTab: (circuitId: string) => void;
  onClose: () => void;
}

const MIN_W = 460;
const MIN_H = 340;

export const LiveSubcircuitPopup: React.FC<LiveSubcircuitPopupProps> = ({
  rootCircuit,
  project,
  rootSnapshot,
  simActive,
  gatePath,
  onChangeGatePath,
  onOpenCircuitTab,
  onClose,
}) => {
  const resolved = useMemo(
    () => resolveLiveSubcircuitPath(rootCircuit, project, rootSnapshot, gatePath),
    [rootCircuit, project, rootSnapshot, gatePath],
  );

  const [box, setBox] = useState(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isShort = vh <= 520;
    const isPhonePortrait = vw <= 600 && !isShort;
    const isNarrow = vw <= 900;
    const maxH = Math.max(190, vh - (isShort ? 58 : 96));

    if (isShort) {
      // Smartphone landscape: centered compact popup
      const w = Math.min(440, Math.max(260, Math.round(vw * 0.54)));
      const h = Math.min(maxH, Math.max(190, Math.round(vh * 0.64)));
      return {
        x: Math.max(8, Math.round((vw - w) / 2)),
        y: Math.max(44, Math.round((vh - h) / 2)),
        w,
        h,
      };
    }

    if (isPhonePortrait) {
      // Smartphone portrait: centered compact popup
      const w = Math.min(340, Math.max(260, Math.round(vw * 0.84)));
      const h = Math.min(maxH, Math.max(210, Math.round(vh * 0.44)));
      return {
        x: Math.max(8, Math.round((vw - w) / 2)),
        y: Math.max(48, Math.round((vh - h) / 2)),
        w,
        h,
      };
    }

    if (isNarrow) {
      // Tablet portrait (601..900px): centered
      const w = Math.min(540, Math.max(320, Math.round(vw * 0.74)));
      const h = Math.min(maxH, Math.max(280, Math.round(vh * 0.48)));
      return {
        x: Math.max(12, Math.round((vw - w) / 2)),
        y: Math.max(48, Math.round((vh - h) / 2)),
        w,
        h,
      };
    }

    // Desktop / iPad landscape
    const w = Math.min(760, Math.max(MIN_W, Math.round(vw * 0.56)));
    const h = Math.min(540, Math.max(MIN_H, Math.round(vh * 0.6)));
    return {
      x: Math.max(24, Math.round((vw - w) / 2) + 40),
      y: Math.max(88, Math.round((vh - h) / 2)),
      w,
      h,
    };
  });
  const [animState, setAnimState] = useState<'enter' | 'open' | 'closing'>('enter');

  // Trigger smooth scale-up entrance animation on mount
  useEffect(() => {
    const raf = requestAnimationFrame(() => setAnimState('open'));
    return () => cancelAnimationFrame(raf);
  }, []);

  const handleAnimatedClose = useCallback(() => {
    setAnimState('closing');
    window.setTimeout(() => onClose(), 160);
  }, [onClose]);

  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<Viewport>({ x: 40, y: 40, zoom: 1 });
  const [zoomPct, setZoomPct] = useState(100);
  const [renderTick, setRenderTick] = useState(0);
  const [hoveredPin, setHoveredPin] = useState<PinHit | null>(null);
  const [hoveredGateId, setHoveredGateId] = useState<string | null>(null);

  const panRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  );
  const mouseHoldTimerRef = useRef<number | null>(null);
  const clearMouseHoldTimer = useCallback(() => {
    if (mouseHoldTimerRef.current !== null) {
      window.clearTimeout(mouseHoldTimerRef.current);
      mouseHoldTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => clearMouseHoldTimer(), [clearMouseHoldTimer]);
  const dragWinRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const resizeWinRef = useRef<{
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);

  const pathKey = gatePath.join('/');

  const resolvedCircuitId = resolved?.circuit.id ?? '';
  const resolvedRef = useRef(resolved);
  resolvedRef.current = resolved;
  const projectRef = useRef(project);
  projectRef.current = project;
  const inputModeRef = useRef(project.settings.inputMode ?? 'auto');
  inputModeRef.current = project.settings.inputMode ?? 'auto';
  const lastTrackpadTsRef = useRef<number>(0);

  const fitCircuitToPopup = useCallback(() => {
    const wrap = canvasWrapRef.current;
    const curResolved = resolvedRef.current;
    if (!wrap || !curResolved) return;
    // Use untransformed layout dimensions (clientWidth/clientHeight) rather than getBoundingClientRect()
    // so CSS entrance scale animation (scale(0.84) -> scale(1)) never skews initial fit or canvas backing size!
    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (width < 10 || height < 10) return;

    const gates = curResolved.circuit.gates;
    if (gates.length === 0) {
      viewportRef.current = { x: width / 2, y: height / 2, zoom: 1 };
      setZoomPct(100);
      setRenderTick((t) => t + 1);
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const g of gates) {
      const b = getGateBounds(g, projectRef.current);
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.x + b.width > maxX) maxX = b.x + b.width;
      if (b.y + b.height > maxY) maxY = b.y + b.height;
    }

    const contentW = Math.max(120, maxX - minX + 90);
    const contentH = Math.max(90, maxY - minY + 90);
    const zoom = Math.max(0.2, Math.min(1.8, Math.min(width / contentW, height / contentH)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    viewportRef.current = {
      x: width / 2 - cx * zoom,
      y: height / 2 - cy * zoom,
      zoom,
    };
    setZoomPct(Math.round(zoom * 100));
    setRenderTick((t) => t + 1);
  }, []);

  // Auto-fit ONLY when opening or navigating to a different instance path (never on live signal updates!)
  useEffect(() => {
    const crumbs = crumbsRef.current;
    if (crumbs) {
      crumbs.scrollLeft = crumbs.scrollWidth;
    }
    if (!resolvedCircuitId) return;
    fitCircuitToPopup();
  }, [pathKey, resolvedCircuitId, fitCircuitToPopup]);

  // Track popup container resizes so canvas redraws sharply
  useEffect(() => {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => setRenderTick((t) => t + 1));
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  // Render live subcircuit canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = canvasWrapRef.current;
    if (!canvas || !wrap || !resolved) return;

    const width = wrap.clientWidth;
    const height = wrap.clientHeight;
    if (width < 4 || height < 4) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.floor(width * dpr);
    const ch = Math.floor(height * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    renderCanvas(ctx, width, height, resolved.circuit, project, resolved.snapshot, {
      viewport: viewportRef.current,
      selectedGateIds: new Set(),
      selectedWireIds: new Set(),
      hoveredPin,
      hoveredFloatingEnd: null,
      hoveredGateId,
      hoveredWire: null,
      hoveredWireHandle: null,
      wiringPreview: null,
      marquee: null,
      simActive,
    });
  }, [resolved, project, simActive, hoveredPin, hoveredGateId, renderTick, box.w, box.h]);

  // Global mouse & touch listeners for popup window drag & resize
  useEffect(() => {
    const applyDrag = (clientX: number, clientY: number) => {
      if (dragWinRef.current) {
        const d = dragWinRef.current;
        const nx = Math.max(8, Math.min(window.innerWidth - 160, d.origX + (clientX - d.startX)));
        const ny = Math.max(48, Math.min(window.innerHeight - 80, d.origY + (clientY - d.startY)));
        setBox((prev) => ({ ...prev, x: nx, y: ny }));
      } else if (resizeWinRef.current) {
        const r = resizeWinRef.current;
        const isCompactViewport = window.innerWidth <= 900 || window.innerHeight <= 520;
        const minW = isCompactViewport ? 240 : MIN_W;
        const minH = isCompactViewport ? 190 : MIN_H;
        const nw = Math.max(minW, Math.min(window.innerWidth - 16, r.origW + (clientX - r.startX)));
        const nh = Math.max(
          minH,
          Math.min(window.innerHeight - 56, r.origH + (clientY - r.startY)),
        );
        setBox((prev) => ({ ...prev, w: nw, h: nh }));
      }
    };
    const onMove = (e: MouseEvent) => applyDrag(e.clientX, e.clientY);
    const onTouchMove = (e: TouchEvent) => {
      if ((!dragWinRef.current && !resizeWinRef.current) || e.touches.length !== 1) return;
      e.preventDefault();
      applyDrag(e.touches[0].clientX, e.touches[0].clientY);
    };
    const onUp = () => {
      dragWinRef.current = null;
      resizeWinRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onUp);
    window.addEventListener('touchcancel', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onUp);
      window.removeEventListener('touchcancel', onUp);
    };
  }, []);

  const navCtxRef = useRef({ gatePath, onChangeGatePath });
  navCtxRef.current = { gatePath, onChangeGatePath };

  // Wheel zoom & pan + unified 1-finger/2-finger touch controller (matches CircuitCanvas mobile UX!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const clientToCanvasPt = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      const scaleX = rect.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / rect.width : 1;
      const scaleY =
        rect.height > 0 && canvas.clientHeight > 0 ? canvas.clientHeight / rect.height : 1;
      return {
        x: (clientX - rect.left) * scaleX,
        y: (clientY - rect.top) * scaleY,
      };
    };

    const zoomAtClientPt = (clientX: number, clientY: number, factor: number) => {
      const { x: sx, y: sy } = clientToCanvasPt(clientX, clientY);
      const vp = viewportRef.current;
      const nextZoom = Math.max(0.15, Math.min(3.5, vp.zoom * factor));
      const wx = (sx - vp.x) / vp.zoom;
      const wy = (sy - vp.y) / vp.zoom;
      viewportRef.current = {
        x: sx - wx * nextZoom,
        y: sy - wy * nextZoom,
        zoom: nextZoom,
      };
      setZoomPct(Math.round(nextZoom * 100));
      setRenderTick((t) => t + 1);
    };

    const panBy = (dx: number, dy: number) => {
      const vp = viewportRef.current;
      viewportRef.current = {
        ...vp,
        x: vp.x - dx,
        y: vp.y - dy,
      };
      setRenderTick((t) => t + 1);
    };

    let wheelPanSamples: WheelPanSample[] = [];
    let wheelInertiaTimer: number | null = null;
    const clearWheelInertia = () => {
      if (wheelInertiaTimer !== null) {
        window.clearTimeout(wheelInertiaTimer);
        wheelInertiaTimer = null;
      }
      wheelPanSamples = [];
    };

    const recordTrackpadPanWheel = (panDx: number, panDy: number, now: number) => {
      if (wheelInertiaTimer !== null) {
        window.clearTimeout(wheelInertiaTimer);
        wheelInertiaTimer = null;
      }
      wheelPanSamples.push({ dx: panDx, dy: panDy, t: now });
      while (
        wheelPanSamples.length > 12 ||
        (wheelPanSamples.length > 2 && now - wheelPanSamples[0].t > 120)
      ) {
        wheelPanSamples.shift();
      }
      wheelInertiaTimer = window.setTimeout(() => {
        wheelInertiaTimer = null;
        const vel = computeWheelPanVelocity(wheelPanSamples, performance.now());
        wheelPanSamples = [];
        if (vel.x !== 0 || vel.y !== 0) {
          startInertia(vel.x, vel.y);
        }
      }, 48);
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      stopInertia();

      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      const mode = inputModeRef.current;
      const now = performance.now();

      // 1. Trackpad pinch-to-zoom (Ctrl+Wheel) or Meta+Wheel -> Always zoom popup canvas
      if (e.ctrlKey || e.metaKey) {
        clearWheelInertia();
        const factor = Math.max(0.75, Math.min(1.35, Math.exp(-dy * 0.01)));
        zoomAtClientPt(e.clientX, e.clientY, factor);
        return;
      }

      // 2. Explicit Trackpad mode -> 2-finger scroll always pans
      if (mode === 'trackpad') {
        panBy(dx, dy);
        recordTrackpadPanWheel(-dx, -dy, now);
        return;
      }

      // 3. Explicit Mouse mode -> Wheel zooms (Shift+Wheel pans horizontally)
      if (mode === 'mouse') {
        clearWheelInertia();
        if (e.shiftKey) {
          panBy(dx || dy, 0);
          return;
        }
        const factor = dy < 0 ? 1.12 : 1 / 1.12;
        zoomAtClientPt(e.clientX, e.clientY, factor);
        return;
      }

      // 4. Auto mode: match CircuitCanvas heuristic so 2-finger vertical scroll never triggers zoom!
      const looksLikeTrackpad =
        Math.abs(e.deltaX) > 0 ||
        (e.deltaMode === 0 && (!Number.isInteger(e.deltaY) || Math.abs(e.deltaY) < 48)) ||
        now - lastTrackpadTsRef.current < 600;

      if (looksLikeTrackpad) {
        lastTrackpadTsRef.current = now;
        panBy(dx, dy);
        recordTrackpadPanWheel(-dx, -dy, now);
      } else {
        clearWheelInertia();
        const factor = dy < 0 ? 1.12 : 1 / 1.12;
        zoomAtClientPt(e.clientX, e.clientY, factor);
      }
    };

    // Smooth exponential-decay inertia animation for 1-finger touch pan (matching top-level canvas)
    let inertiaRaf: number | null = null;
    const stopInertia = () => {
      if (inertiaRaf !== null) {
        window.cancelAnimationFrame(inertiaRaf);
        inertiaRaf = null;
      }
    };

    const startInertia = (initVx: number, initVy: number) => {
      stopInertia();
      let vx = initVx;
      let vy = initVy;
      let lastTs = performance.now();
      const tick = (now: number) => {
        const dt = now - lastTs;
        lastTs = now;
        const step = stepInertiaVelocity(vx, vy, dt);
        vx = step.vx;
        vy = step.vy;
        if (Math.abs(step.dx) > 0.01 || Math.abs(step.dy) > 0.01) {
          const vp = viewportRef.current;
          viewportRef.current = { ...vp, x: vp.x + step.dx, y: vp.y + step.dy };
          setRenderTick((t) => t + 1);
        }
        if (step.active) {
          inertiaRaf = window.requestAnimationFrame(tick);
        } else {
          inertiaRaf = null;
        }
      };
      inertiaRaf = window.requestAnimationFrame(tick);
    };

    const recordPanSample = (samples: PanSample[], x: number, y: number, now: number) => {
      samples.push({ x, y, t: now });
      while (samples.length > 8 || (samples.length > 2 && now - samples[0].t > 100)) {
        samples.shift();
      }
    };

    // Safari / WebKit trackpad pinch gestures
    let lastGestureScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      clearWheelInertia();
      stopInertia();
      lastGestureScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const ge = e as unknown as { scale?: number; clientX?: number; clientY?: number };
      if (typeof ge.scale === 'number' && ge.scale > 0) {
        const factor = ge.scale / lastGestureScale;
        lastGestureScale = ge.scale;
        const rect = canvas.getBoundingClientRect();
        zoomAtClientPt(
          ge.clientX ?? rect.left + rect.width / 2,
          ge.clientY ?? rect.top + rect.height / 2,
          factor,
        );
      }
    };

    // Unified 1-finger (pan + inertia / double-tap & long-press subcircuit dive) & 2-finger (pinch + pan) touch controller
    let pinchState: { dist: number; cx: number; cy: number } | null = null;
    let singleTouch: {
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      moved: boolean;
      liveOpened: boolean;
      holdTimer: number | null;
      panSamples: PanSample[];
    } | null = null;
    let lastTapInfo: { ts: number; gateId: string } | null = null;

    const clearTouchHoldTimer = () => {
      if (singleTouch?.holdTimer != null) {
        window.clearTimeout(singleTouch.holdTimer);
        singleTouch.holdTimer = null;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      // Block iOS Safari full-canvas blue tap flash, callout, and page bounce
      e.preventDefault();
      clearWheelInertia();
      stopInertia();
      if (e.touches.length === 2) {
        clearTouchHoldTimer();
        singleTouch = null;
        const [t1, t2] = [e.touches[0], e.touches[1]];
        pinchState = {
          dist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
          cx: (t1.clientX + t2.clientX) / 2,
          cy: (t1.clientY + t2.clientY) / 2,
        };
        return;
      }
      if (e.touches.length === 1) {
        pinchState = null;
        const t = e.touches[0];
        const st = {
          startX: t.clientX,
          startY: t.clientY,
          lastX: t.clientX,
          lastY: t.clientY,
          moved: false,
          liveOpened: false,
          holdTimer: null as number | null,
          panSamples: [{ x: t.clientX, y: t.clientY, t: performance.now() }],
        };
        singleTouch = st;

        // Long-press (300ms) on a child SUBCIRCUIT dives directly into it (matching top-level canvas!)
        const curResolved = resolvedRef.current;
        if (curResolved) {
          const world = screenToWorld(clientToCanvasPt(t.clientX, t.clientY), viewportRef.current);
          const gate = hitTestGate(world, curResolved.circuit, projectRef.current);
          if (gate?.type === 'SUBCIRCUIT' && gate.props.subcircuitId) {
            const subDoc = projectRef.current.circuits[gate.props.subcircuitId];
            if (subDoc && !subDoc.isStub) {
              const targetGateId = gate.id;
              st.holdTimer = window.setTimeout(() => {
                if (singleTouch !== st || st.moved) return;
                st.holdTimer = null;
                st.liveOpened = true;
                lastTapInfo = null;
                navCtxRef.current.onChangeGatePath([...navCtxRef.current.gatePath, targetGateId]);
                try {
                  navigator.vibrate?.(18);
                } catch {
                  // ignore unsupported vibration
                }
              }, 300);
            }
          }
        }
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 2 && pinchState) {
        e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
        const cx = (t1.clientX + t2.clientX) / 2;
        const cy = (t1.clientY + t2.clientY) / 2;
        const panDx = cx - pinchState.cx;
        const panDy = cy - pinchState.cy;
        const factor = pinchState.dist > 1 ? dist / pinchState.dist : 1;
        const { x: sx, y: sy } = clientToCanvasPt(cx, cy);
        const vp = viewportRef.current;
        const movedX = vp.x + panDx;
        const movedY = vp.y + panDy;
        const nextZoom = Math.max(0.15, Math.min(3.5, vp.zoom * factor));
        const wx = (sx - movedX) / vp.zoom;
        const wy = (sy - movedY) / vp.zoom;
        viewportRef.current = { zoom: nextZoom, x: sx - wx * nextZoom, y: sy - wy * nextZoom };
        setZoomPct(Math.round(nextZoom * 100));
        setRenderTick((t) => t + 1);
        pinchState = { dist, cx, cy };
        return;
      }
      if (e.touches.length === 1 && singleTouch) {
        e.preventDefault();
        if (singleTouch.liveOpened) return;
        const t = e.touches[0];
        if (
          !singleTouch.moved &&
          Math.hypot(t.clientX - singleTouch.startX, t.clientY - singleTouch.startY) > 6
        ) {
          clearTouchHoldTimer();
          singleTouch.moved = true;
        }
        if (singleTouch.moved) {
          const stepDx = t.clientX - singleTouch.lastX;
          const stepDy = t.clientY - singleTouch.lastY;
          recordPanSample(singleTouch.panSamples, t.clientX, t.clientY, performance.now());
          if (stepDx !== 0 || stepDy !== 0) {
            const vp = viewportRef.current;
            viewportRef.current = { ...vp, x: vp.x + stepDx, y: vp.y + stepDy };
            setRenderTick((tick) => tick + 1);
          }
        }
        singleTouch.lastX = t.clientX;
        singleTouch.lastY = t.clientY;
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (pinchState && e.touches.length === 1) {
        // Hand off smoothly from 2-finger pinch to 1-finger pan without jumping
        pinchState = null;
        const rem = e.touches[0];
        singleTouch = {
          startX: rem.clientX,
          startY: rem.clientY,
          lastX: rem.clientX,
          lastY: rem.clientY,
          moved: true,
          liveOpened: false,
          holdTimer: null,
          panSamples: [{ x: rem.clientX, y: rem.clientY, t: performance.now() }],
        };
        return;
      }
      if (e.touches.length < 2) pinchState = null;
      if (e.touches.length > 0) return;

      const st = singleTouch;
      clearTouchHoldTimer();
      singleTouch = null;
      if (!st || st.liveOpened) return;
      if (st.moved) {
        const vel = computeTouchPanVelocity(st.panSamples, performance.now());
        if (vel.x !== 0 || vel.y !== 0) {
          startInertia(vel.x, vel.y);
        }
        return;
      }

      // Double-tap on a child SUBCIRCUIT dives into it (matching top canvas!)
      const curResolved = resolvedRef.current;
      if (!curResolved) return;
      const world = screenToWorld(clientToCanvasPt(st.startX, st.startY), viewportRef.current);
      const gate = hitTestGate(world, curResolved.circuit, projectRef.current);
      if (gate?.type === 'SUBCIRCUIT' && gate.props.subcircuitId) {
        const now = performance.now();
        if (lastTapInfo && lastTapInfo.gateId === gate.id && now - lastTapInfo.ts < 340) {
          lastTapInfo = null;
          const subDoc = projectRef.current.circuits[gate.props.subcircuitId];
          if (subDoc && !subDoc.isStub) {
            navCtxRef.current.onChangeGatePath([...navCtxRef.current.gatePath, gate.id]);
          }
          return;
        }
        lastTapInfo = { ts: now, gateId: gate.id };
      } else {
        lastTapInfo = null;
      }
    };

    const onTouchCancel = () => {
      clearTouchHoldTimer();
      pinchState = null;
      singleTouch = null;
      stopInertia();
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('gesturestart', onGestureStart, { passive: false });
    canvas.addEventListener('gesturechange', onGestureChange, { passive: false });
    canvas.addEventListener('touchstart', onTouchStart, { passive: false });
    canvas.addEventListener('touchmove', onTouchMove, { passive: false });
    canvas.addEventListener('touchend', onTouchEnd);
    canvas.addEventListener('touchcancel', onTouchCancel);
    return () => {
      clearWheelInertia();
      clearTouchHoldTimer();
      stopInertia();
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('gesturestart', onGestureStart);
      canvas.removeEventListener('gesturechange', onGestureChange);
      canvas.removeEventListener('touchstart', onTouchStart);
      canvas.removeEventListener('touchmove', onTouchMove);
      canvas.removeEventListener('touchend', onTouchEnd);
      canvas.removeEventListener('touchcancel', onTouchCancel);
    };
  }, []);

  if (!resolved) return null;

  const { circuit, snapshot, breadcrumbs, isStub } = resolved;

  const adjustZoom = (factor: number) => {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const vp = viewportRef.current;
    const nextZoom = Math.max(0.15, Math.min(3.5, vp.zoom * factor));
    const cx = wrap.clientWidth / 2;
    const cy = wrap.clientHeight / 2;
    const wx = (cx - vp.x) / vp.zoom;
    const wy = (cy - vp.y) / vp.zoom;
    viewportRef.current = {
      x: cx - wx * nextZoom,
      y: cy - wy * nextZoom,
      zoom: nextZoom,
    };
    setZoomPct(Math.round(nextZoom * 100));
    setRenderTick((t) => t + 1);
  };

  const handleCanvasMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    clearMouseHoldTimer();
    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: viewportRef.current.x,
      origY: viewportRef.current.y,
    };

    // Mouse long-press (320ms) on a child SUBCIRCUIT dives into it (matching main canvas behavior)
    if (e.button === 0 && canvasRef.current) {
      const canvas = canvasRef.current;
      const rect = canvas.getBoundingClientRect();
      const scaleX = rect.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / rect.width : 1;
      const scaleY =
        rect.height > 0 && canvas.clientHeight > 0 ? canvas.clientHeight / rect.height : 1;
      const world = screenToWorld(
        { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY },
        viewportRef.current,
      );
      const gate = hitTestGate(world, circuit, project);
      if (gate?.type === 'SUBCIRCUIT' && gate.props.subcircuitId) {
        const subDoc = project.circuits[gate.props.subcircuitId];
        if (subDoc && !subDoc.isStub) {
          const targetId = gate.id;
          mouseHoldTimerRef.current = window.setTimeout(() => {
            mouseHoldTimerRef.current = null;
            panRef.current = null;
            navCtxRef.current.onChangeGatePath([...navCtxRef.current.gatePath, targetId]);
          }, 320);
        }
      }
    }
  };

  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (panRef.current) {
      const p = panRef.current;
      if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) > 5) {
        clearMouseHoldTimer();
      }
      viewportRef.current = {
        ...viewportRef.current,
        x: p.origX + (e.clientX - p.startX),
        y: p.origY + (e.clientY - p.startY),
      };
      setRenderTick((t) => t + 1);
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / rect.width : 1;
    const scaleY =
      rect.height > 0 && canvas.clientHeight > 0 ? canvas.clientHeight / rect.height : 1;
    const world = screenToWorld(
      { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY },
      viewportRef.current,
    );
    const pin = hitTestPin(world, circuit, project, 13 / Math.max(0.5, viewportRef.current.zoom));
    setHoveredPin(pin);
    const gate = pin ? null : hitTestGate(world, circuit, project);
    setHoveredGateId(gate ? gate.id : null);
  };

  const handleCanvasMouseUp = () => {
    clearMouseHoldTimer();
    panRef.current = null;
  };

  const handleCanvasDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    clearMouseHoldTimer();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / rect.width : 1;
    const scaleY =
      rect.height > 0 && canvas.clientHeight > 0 ? canvas.clientHeight / rect.height : 1;
    const world = screenToWorld(
      { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY },
      viewportRef.current,
    );
    const gate = hitTestGate(world, circuit, project);
    if (gate?.type === 'SUBCIRCUIT' && gate.props.subcircuitId) {
      const subDoc = project.circuits[gate.props.subcircuitId];
      if (subDoc && !subDoc.isStub) {
        onChangeGatePath([...gatePath, gate.id]);
      }
    }
  };

  const resolvedOrder = new Map(
    resolveCircuitSymbolPins(circuit).map((sp, idx) => [sp.portGateId, idx]),
  );
  const portGates = circuit.gates
    .filter((g) => g.type === 'MODULE_IN' || g.type === 'MODULE_OUT' || g.type === 'MODULE_INOUT')
    .sort((a, b) => {
      if (a.type !== b.type) {
        const rank = (t: string) => (t === 'MODULE_IN' ? 0 : t === 'MODULE_INOUT' ? 1 : 2);
        return rank(a.type) - rank(b.type);
      }
      return (resolvedOrder.get(a.id) ?? 999) - (resolvedOrder.get(b.id) ?? 999);
    });

  const isCompactPopup = box.w < 450;

  return (
    <div
      className={`live-popup-window live-popup-${animState} ${isCompactPopup ? 'popup-compact' : ''}`}
      style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    >
      {/* Draggable Header Bar (mouse + mobile touch) */}
      <div
        className="live-popup-header"
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest('button')) return;
          dragWinRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: box.x,
            origY: box.y,
          };
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) return;
          const target = e.target as HTMLElement;
          if (target.closest('button')) return;
          const crumbsEl = target.closest('.live-popup-crumbs') as HTMLElement | null;
          if (crumbsEl && crumbsEl.scrollWidth > crumbsEl.clientWidth + 1) return;
          dragWinRef.current = {
            startX: e.touches[0].clientX,
            startY: e.touches[0].clientY,
            origX: box.x,
            origY: box.y,
          };
        }}
      >
        <div className="live-popup-title-row">
          <Move size={13} className="live-popup-grip" />
          <span className={`live-popup-badge ${simActive ? 'is-live' : 'is-paused'}`}>
            <Radio size={11} />
            <span className="live-badge-full">{simActive ? 'LIVE 反映中' : '停止中'}</span>
            <span className="live-badge-short">{simActive ? 'LIVE' : '停止'}</span>
          </span>
          <div
            ref={crumbsRef}
            className="live-popup-crumbs"
            title="パンくずクリックで上位モジュールへ戻る"
            onTouchStart={(e) => {
              const el = e.currentTarget;
              if (el.scrollWidth > el.clientWidth + 1) {
                e.stopPropagation();
              }
            }}
          >
            <span className="live-crumb-root">{rootCircuit.name}</span>
            {breadcrumbs.map((crumb, idx) => (
              <React.Fragment key={crumb.gateId}>
                <ChevronRight size={12} className="live-crumb-sep" />
                <button
                  className={`live-crumb-btn ${idx === breadcrumbs.length - 1 ? 'active' : ''}`}
                  onClick={() => onChangeGatePath(gatePath.slice(0, idx + 1))}
                  title={`${crumb.instanceLabel} : ${crumb.moduleName}`}
                >
                  {crumb.instanceLabel}
                  {crumb.instanceLabel !== crumb.moduleName && (
                    <span className="live-crumb-mod">:{crumb.moduleName}</span>
                  )}
                </button>
              </React.Fragment>
            ))}
          </div>
        </div>

        <div className="live-popup-actions">
          <button className="icon-btn" onClick={() => adjustZoom(1 / 1.2)} title="縮小">
            <Minus size={13} />
          </button>
          <span className="live-popup-zoom">{zoomPct}%</span>
          <button className="icon-btn" onClick={() => adjustZoom(1.2)} title="拡大">
            <Plus size={13} />
          </button>
          <button className="icon-btn" onClick={fitCircuitToPopup} title="全体表示">
            <Maximize2 size={13} />
          </button>
          {!isStub && (
            <button
              className="pill-btn live-popup-edit-btn"
              onClick={() => onOpenCircuitTab(circuit.id)}
              title="定義を別タブで開く（独立編集・単体テスト）"
            >
              <ExternalLink size={12} />
              <span className="live-edit-full">別タブで編集</span>
              <span className="live-edit-short">別タブ</span>
            </button>
          )}
        </div>

        <button
          className="icon-btn live-popup-close-btn"
          onClick={handleAnimatedClose}
          title="ポップアップを閉じる"
          aria-label="ポップアップを閉じる"
        >
          <X size={14} />
        </button>
      </div>

      {/* Live Canvas Area */}
      <div ref={canvasWrapRef} className="live-popup-canvas-wrap">
        {isStub ? (
          <div className="live-popup-empty">
            外部仮モジュール（Stub）のため内部回路は定義されていません。
          </div>
        ) : (
          <>
            <canvas
              ref={canvasRef}
              className="live-popup-canvas"
              onMouseDown={handleCanvasMouseDown}
              onMouseMove={handleCanvasMouseMove}
              onMouseUp={handleCanvasMouseUp}
              onMouseLeave={() => {
                clearMouseHoldTimer();
                panRef.current = null;
                setHoveredPin(null);
                setHoveredGateId(null);
              }}
              onDoubleClick={handleCanvasDoubleClick}
            />
            <div className="live-popup-hint">
              親回路を操作するとリアルタイム反映 · ドラッグ移動 / ホイール拡大縮小 /
              子モジュールをダブルクリック・長押しで潜入
            </div>
          </>
        )}
      </div>

      {/* Live Port Readout Strip */}
      {portGates.length > 0 && (
        <div className="live-popup-ports">
          {portGates.map((pg) => {
            const pk = `${pg.id}:${pg.type === 'MODULE_IN' ? 'out' : pg.type === 'MODULE_INOUT' ? 'io' : 'in'}`;
            const val = snapshot?.pinValues[pk];
            const bit = dominantState(val);
            const xCause = bit === BIT_X ? snapshot?.pinXCauses?.[pk] : undefined;
            const color = simActive
              ? xCause
                ? X_CAUSE_COLORS[xCause]
                : SIGNAL_COLORS[bit]
              : '#64748b';
            return (
              <span key={pg.id} className="live-port-chip">
                <span
                  className={`live-port-dir ${pg.type === 'MODULE_IN' ? 'in' : pg.type === 'MODULE_INOUT' ? 'inout' : 'out'}`}
                >
                  {pg.type === 'MODULE_IN' ? 'IN' : pg.type === 'MODULE_INOUT' ? 'IO' : 'OUT'}
                </span>
                <span className="live-port-name">
                  <OverbarText text={pg.label} />
                </span>
                <span className="live-port-val" style={{ color }}>
                  {simActive && val ? formatValue(val, val.width > 1 ? 'hex' : 'bin') : '--'}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {/* Resize Corner Handle (mouse + mobile touch) */}
      <div
        className="live-popup-resize"
        onMouseDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          resizeWinRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origW: box.w,
            origH: box.h,
          };
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) return;
          e.stopPropagation();
          resizeWinRef.current = {
            startX: e.touches[0].clientX,
            startY: e.touches[0].clientY,
            origW: box.w,
            origH: box.h,
          };
        }}
        title="ドラッグしてサイズ変更"
      />
    </div>
  );
};
