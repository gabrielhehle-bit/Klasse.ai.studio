import { resizeWidgetRect, type WidgetResizeDirection } from '../../lib/widgetResize';
import { fitCockpitWidgetFrame, getCockpitWidgetFrameMinimum, getCockpitWidgetUsableHeight, type CockpitWidgetGeometry } from '../../lib/cockpitWidgetGeometry';
import React, { useRef, useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { MASCOT_RITUAL_EVENT, MASCOT_RITUALS, normalizeClassMascot, reactToMascotAction, type ClassMascotAction } from "../../lib/classMascot";
import { X, Settings, PenTool, SlidersHorizontal, Check, Maximize2, Minimize2, LockKeyhole, MoreHorizontal, Rocket, Minus } from "lucide-react";
import { CockpitWidgetConfig } from "../../types";
import { useApp } from "../../context/AppContext";
import { WIDGET_MIN_SIZES, getWidgetMinSizeConfig } from "./widgetLayout";
import { getWidgetViewportDensity, getLegacyWidgetPadding, WIDGET_VIEWPORT_OVERFLOW } from "../../lib/widgetViewport";
import { getCockpitWidgetCanonicalDisplayLabel, getCockpitWidgetCatalogEntry, getCockpitWidgetDisplayLabel } from "../../lib/cockpitWidgetCatalog";

interface CockpitWidgetProps {
  widget: CockpitWidgetConfig;
  onUpdate: (updates: Partial<CockpitWidgetConfig>) => void;
  onGeometryChange?: (updates: Partial<CockpitWidgetGeometry>) => void;
  geometryScope?: string;
  onClose: () => void;
  onMinimize?: () => void;
  onFocus: () => void;
  zIndex: number;
  stageRef: React.RefObject<HTMLDivElement | null>;
  mascotStageRef?: React.RefObject<HTMLDivElement | null>;
  mascotPortalTarget?: HTMLElement | null;
  currentIsLight: boolean;
  activePultThemeVars: any;
  showSettingsButton?: boolean;
  settingsOpen?: boolean;
  onSettingsToggle?: () => void;
  headerExtra?: React.ReactNode;
  children: React.ReactNode;
  isFocused?: boolean;
  /** Keep child widget state mounted while the frame is minimized. */
  isMinimized?: boolean;
  layoutLocked?: boolean;
}

const OPTIMAL_WIDGET_SIZES: Record<string, { w: number; h: number }> = {
  timeline: { w: 46, h: 42 },
  clock: { w: 25, h: 28 },
  instruction: { w: 45, h: 50 },
  timer: { w: 23, h: 38 },
  trafficlight: { w: 16, h: 60 },
  randomname: { w: 50, h: 70 },
  classweeklyplan: { w: 100, h: 100 },
  homework: { w: 55, h: 62 },
  waldruhe: { w: 58, h: 62 },
  noisemeter: { w: 28, h: 42 },
  vocabulary: { w: 35, h: 48 },
  studentlist: { w: 25, h: 65 },
  kidattendance: { w: 50, h: 65 },
  groups: { w: 35, h: 48 },
  qrcode: { w: 24, h: 44 },
  image: { w: 32, h: 50 },
  phases: { w: 28, h: 58 },
  sounds: { w: 32, h: 45 },
  todo: { w: 26, h: 44 },
  dienste: { w: 32, h: 46 },
  klassenglas: { w: 42, h: 50 },
  links: { w: 28, h: 42 },
  drawing: { w: 60, h: 60 },
  pet: { w: 44, h: 66 },
  stopwatch: { w: 24, h: 34 },
  calculator: { w: 24, h: 46 },
  dice: { w: 24, h: 32 },
  weather: { w: 24, h: 32 },
  aiquiz: { w: 42, h: 55 },
  riddle: { w: 32, h: 45 },
  scoreboard: { w: 30, h: 45 },
  starsreview: { w: 55, h: 65 },
  wheel: { w: 50, h: 70 },
  breathing: { w: 28, h: 44 },
  kidweather: { w: 32, h: 45 },
  mathcards: { w: 32, h: 42 },
  wortsatzwerkstatt: { w: 42, h: 50 },
  scrambler: { w: 34, h: 45 },
  watertracker: { w: 26, h: 44 },
  wordchain: { w: 35, h: 48 },
  moodmeter: { w: 30, h: 45 },
  colormixer: { w: 45, h: 55 },
  wordgrid: { w: 42, h: 55 },
  rhythm: { w: 36, h: 48 },
  geometry: { w: 46, h: 58 },
  fractions: { w: 38, h: 48 },
  fractionvisualizer: { w: 38, h: 48 },
  wordclock: { w: 34, h: 42 },
  sorting: { w: 40, h: 52 },
  dailyquotes: { w: 34, h: 42 },
  dictionary: { w: 38, h: 50 },
  piano: { w: 55, h: 42 },
  bodyparts: { w: 44, h: 56 },
  toothbrush: { w: 28, h: 44 },
  challenge: { w: 32, h: 45 },
  compass: { w: 44, h: 56 },
  weekdays: { w: 46, h: 56 },
  piggybank: { w: 30, h: 44 },
  noisescales: { w: 34, h: 44 },
  wordscramble: { w: 36, h: 48 },
  shadowshapes: { w: 38, h: 50 },
  emotions: { w: 34, h: 46 },
  clocksync: { w: 36, h: 50 },
  soundmemory: { w: 38, h: 50 },
  spellingdetective: { w: 38, h: 48 },
  numberline: { w: 55, h: 38 },
  mathchain: { w: 42, h: 52 },
  thermometer: { w: 24, h: 55 },
  compoundsplit: { w: 36, h: 48 },
  soundquiz: { w: 36, h: 48 },
  mathduel: { w: 48, h: 55 },
  shapepuzzle: { w: 40, h: 52 },
  guitartuner: { w: 32, h: 46 },
  secretagent: { w: 38, h: 50 },
  fractioncake: { w: 38, h: 52 },
  sentencebuilding: { w: 46, h: 48 },
  patternmaker: { w: 44, h: 48 },
  wordexplorer: { w: 38, h: 50 },
  weightscale: { w: 40, h: 50 },
  geographyquiz: { w: 42, h: 52 },
  flagquiz: { w: 48, h: 56 },
  calmrain: { w: 36, h: 48 },
  estimationjar: { w: 34, h: 46 },
  reflexgame: { w: 40, h: 48 },
  mathpyramid: { w: 40, h: 52 },
  wastebin: { w: 44, h: 52 },
  tonetrainer: { w: 42, h: 50 },
  angledetective: { w: 44, h: 54 },
  rhymemachine: { w: 38, h: 50 },
  alphabetsoup: { w: 40, h: 52 },
  divrobot: { w: 36, h: 48 },
  classtarget: { w: 34, h: 55 },
  morsecode: { w: 42, h: 50 },
  punctuationzoo: { w: 42, h: 50 },
  secretcode: { w: 40, h: 50 },
  clockpuzzle: { w: 38, h: 50 },
  fractiongrid: { w: 42, h: 52 },
  trafficquiz: { w: 48, h: 58 },
  wordbuilder: { w: 46, h: 48 },
  watercycle: { w: 48, h: 58 },
  soundmachine: { w: 42, h: 50 },
  mathbalancer: { w: 44, h: 52 },
  animalvoice: { w: 38, h: 48 },
  constellation: { w: 48, h: 58 },
  multitrainer: { w: 38, h: 48 },
  moneycalc: { w: 40, h: 50 },
  anschauung: { w: 42, h: 52 },
  zahlenraum: { w: 46, h: 48 },
  kopfrechnen: { w: 38, h: 48 },
  storyemojis: { w: 42, h: 48 },
  abcorder: { w: 38, h: 48 },
  planetarium: { w: 50, h: 60 },
  tischcheck: { w: 32, h: 48 },
  faircall: { w: 35, h: 60 },
};

export const CockpitWidget: React.FC<CockpitWidgetProps> = ({
  widget,
  onUpdate,
  onGeometryChange = onUpdate,
  geometryScope,
  onClose,
  onMinimize,
  onFocus,
  zIndex,
  stageRef,
  mascotStageRef,
  mascotPortalTarget,
  currentIsLight,
  showSettingsButton,
  settingsOpen = false,
  onSettingsToggle,
  headerExtra,
  children,
  isFocused = false,
  isMinimized = false,
  layoutLocked = false,
}) => {
  const { app, setApp, calculateWidgetFontSize } = useApp();
  const isDirect = !!widget.settings?.isDirectMode;
  const isFreeMascot = widget.type === "pet" && !isDirect;
  const activeStageRef = isFreeMascot && mascotStageRef ? mascotStageRef : stageRef;
  const widgetRef = useRef<HTMLDivElement>(null);
  const widgetMenuAreaRef = useRef<HTMLDivElement>(null);
  const contentViewportRef = useRef<HTMLDivElement>(null);
  const [contentPixels, setContentPixels] = useState({ width: 0, height: 0 });
  const dragStartPos = useRef({ x: 0, y: 0, left: 0, top: 0 });
  const [geometryPreview, setGeometryPreview] = useState<Partial<CockpitWidgetGeometry> | null>(null);
  const cancelGeometryGesture = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelGeometryGesture.current?.(), [geometryScope, widget.id]);
  const suppressMascotTap = useRef(false);
  const lastMascotTap = useRef<{ time: number; x: number; y: number; pointerType: string } | null>(null);
  const suppressMascotTapTimer = useRef<number | null>(null);
  useEffect(() => () => { if (suppressMascotTapTimer.current !== null) clearTimeout(suppressMascotTapTimer.current); }, []);

  const [showSizeConfig, setShowSizeConfig] = useState(false);
  const [showWidgetMenu, setShowWidgetMenu] = useState(false);
  const [sizeInputWidth, setSizeInputWidth] = useState("");
  const [sizeInputHeight, setSizeInputHeight] = useState("");
  const [showExactSizeInputs, setShowExactSizeInputs] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isResizing, setIsResizing] = useState(false);

  useEffect(() => {
    if (isFreeMascot && showWidgetMenu) widgetMenuAreaRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [isFreeMascot, showWidgetMenu]);

  // Widget menus behave like real popovers: Escape or a click/tap outside closes
  // them. This is especially important on Smartboards where a menu otherwise
  // easily stays open over the lesson content.
  useEffect(() => {
    if (!showWidgetMenu && !showSizeConfig) return;

    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (widgetMenuAreaRef.current?.contains(target)) return;
      if (isFreeMascot && target instanceof Element && target.closest('.class-mascot-character')) return;
      setShowWidgetMenu(false);
      setShowSizeConfig(false);
      setShowExactSizeInputs(false);
    };

    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setShowWidgetMenu(false);
      setShowSizeConfig(false);
      setShowExactSizeInputs(false);
      if (isFreeMascot) widgetRef.current?.querySelector<HTMLButtonElement>('.class-mascot-character')?.focus();
    };

    document.addEventListener("pointerdown", closeOnOutsidePointer);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [isFreeMascot, showWidgetMenu, showSizeConfig]);

  // The check-in widget can request a temporary larger teaching view without
  // persisting width, height or position into a class layout / backup.
  useEffect(() => {
    if (widget.type !== "kidattendance") return;
    const handleExpand = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; expanded: boolean }>).detail;
      if (detail?.id === widget.id) setIsMaximized(detail.expanded);
    };
    window.addEventListener("klassio:checkin-expand", handleExpand);
    return () => window.removeEventListener("klassio:checkin-expand", handleExpand);
  }, [widget.id, widget.type]);

  useEffect(() => {
    if (widget.type === "kidattendance") {
      window.dispatchEvent(new CustomEvent("klassio:checkin-frame-size", {
        detail: { id: widget.id, expanded: isMaximized },
      }));
    }
  }, [isMaximized, widget.id, widget.type]);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    // A ref object stays identical when the cockpit DOM is replaced after remote
    // control. Observe the current portal node explicitly, otherwise the mascot
    // keeps measuring the old detached root and may disappear after returning.
    const stage = isFreeMascot ? mascotPortalTarget : activeStageRef.current;
    if (!stage) {
      if (isFreeMascot) setStageSize({ width: 0, height: 0 });
      return;
    }

    const updateStageSize = () => {
      const rect = stage.getBoundingClientRect();
      const width = stage.clientWidth * (stage.offsetWidth ? rect.width / stage.offsetWidth : 1);
      const height = stage.clientHeight * (stage.offsetHeight ? rect.height / stage.offsetHeight : 1);
      setStageSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };

    updateStageSize();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateStageSize);
      observer.observe(stage);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", updateStageSize);
    return () => window.removeEventListener("resize", updateStageSize);
  }, [activeStageRef, isFreeMascot, mascotPortalTarget]);

  // Sync inputs with widget dimensions when config opens or dims change externally
  useEffect(() => {
    setSizeInputWidth(Math.round(widget.w).toString());
    setSizeInputHeight(Math.round(widget.h).toString());
  }, [widget.w, widget.h, showSizeConfig]);

  const handleApplySizeConfig = (e: React.FormEvent) => {
    e.preventDefault();
    const stageRect = getResizeStageRect();
    if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) return;
    const wRaw = parseInt(sizeInputWidth, 10);
    const hRaw = parseInt(sizeInputHeight, 10);
    if (!isNaN(wRaw) && !isNaN(hRaw)) {
      const next = fitCockpitWidgetFrame({ ...widget, w: wRaw, h: hRaw }, stageRect, getWidgetMinSizeConfig(widget.type));
      onFocus();
      onGeometryChange(next);
      setShowExactSizeInputs(false);
      setShowSizeConfig(false);
    }
  };

  // Absolute percentages resolve against the stage padding box, excluding its border.
  // Keep viewport pixels for pointer geometry, including a possible CSS zoom.
  const getResizeStageRect = () => {
    const stage = activeStageRef.current;
    if (!stage) return null;
    const bounds = stage.getBoundingClientRect();
    const scaleX = stage.offsetWidth ? bounds.width / stage.offsetWidth : 1;
    const scaleY = stage.offsetHeight ? bounds.height / stage.offsetHeight : 1;
    return { left: bounds.left + stage.clientLeft * scaleX, top: bounds.top + stage.clientTop * scaleY,
      width: stage.clientWidth * scaleX, height: stage.clientHeight * scaleY };
  };

  const trackGeometryGesture = (
    event: React.PointerEvent<HTMLElement>,
    setInteracting: (interacting: boolean) => void,
    previewAt: (move: PointerEvent) => Partial<CockpitWidgetGeometry>,
  ) => {
    cancelGeometryGesture.current?.();
    const target = event.currentTarget;
    const pointerId = event.pointerId;
    const { clientX, clientY } = event;
    let lastPreview: Partial<CockpitWidgetGeometry> | null = null;
    target.setPointerCapture(pointerId);
    setInteracting(true);

    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      lastPreview = next.clientX === clientX && next.clientY === clientY ? null : previewAt(next);
      setGeometryPreview(lastPreview);
    };
    const cleanup = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", finish);
      target.removeEventListener("pointercancel", finish);
      target.removeEventListener("lostpointercapture", finish);
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      cancelGeometryGesture.current = null;
      setInteracting(false);
      setGeometryPreview(null);
    };
    const finish = (end: PointerEvent) => {
      if (end.pointerId !== pointerId) return;
      if (end.type === "pointerup" && lastPreview) onGeometryChange(lastPreview);
      cleanup();
    };

    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", finish);
    target.addEventListener("pointercancel", finish);
    target.addEventListener("lostpointercapture", finish);
    cancelGeometryGesture.current = cleanup;
  };

  const handlePointerDownDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary || e.button !== 0 || isMaximized || layoutLocked) return;
    e.preventDefault();
    onFocus();

    const stageRect = getResizeStageRect();
    const rect = widgetRef.current?.getBoundingClientRect();
    if (!stageRect || !rect || stageRect.width <= 0 || stageRect.height <= 0) return;
    dragStartPos.current = {
      x: e.clientX, y: e.clientY,
      left: rect.left - stageRect.left, top: rect.top - stageRect.top,
    };
    const usableHeight = getCockpitWidgetUsableHeight(widget.type, stageRect.height);

    trackGeometryGesture(e, setIsDragging, move => {
      const deltaX = move.clientX - dragStartPos.current.x;
      const deltaY = move.clientY - dragStartPos.current.y;
      const newLeftPixels = Math.max(0, Math.min(stageRect.width - rect.width, dragStartPos.current.left + deltaX));
      const newTopPixels = Math.max(0, Math.min(usableHeight - rect.height, dragStartPos.current.top + deltaY));
      return { x: newLeftPixels / stageRect.width * 100, y: newTopPixels / stageRect.height * 100 };
    });
  };

  const handlePointerDownResize = (e: React.PointerEvent<HTMLElement>) => {
    if (!e.isPrimary || e.button !== 0 || isMaximized || layoutLocked) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();

    const stageRect = getResizeStageRect();
    const rect = widgetRef.current?.getBoundingClientRect();
    if (!stageRect || !rect || stageRect.width <= 0 || stageRect.height <= 0) return;
    const direction = (e.currentTarget.dataset.widgetResize || 'se') as WidgetResizeDirection;
    const origin = { x: rect.left - stageRect.left, y: rect.top - stageRect.top, w: rect.width, h: rect.height };
    const startX = e.clientX;
    const startY = e.clientY;
    const bounds = { width: stageRect.width, height: getCockpitWidgetUsableHeight(widget.type, stageRect.height) };
    trackGeometryGesture(e, setIsResizing, move => {
      const next = resizeWidgetRect(origin, direction, move.clientX - startX, move.clientY - startY,
        bounds, getCockpitWidgetFrameMinimum(getWidgetMinSizeConfig(widget.type), bounds));
      return { x: next.x / stageRect.width * 100, y: next.y / stageRect.height * 100,
        w: next.w / stageRect.width * 100, h: next.h / stageRect.height * 100 };
    });
  };

  const applyPersistentSize = (targetW: number, targetH: number, moveToBoardInset = false) => {
    const stage = getResizeStageRect();
    if (!stage || stage.width <= 0 || stage.height <= 0) return;
    const content = getWidgetMinSizeConfig(widget.type);
    const bottom = getCockpitWidgetUsableHeight(widget.type, stage.height) / stage.height * 100;
    const w = Math.min(moveToBoardInset ? 96 : 100, Math.max(content.minW / stage.width * 100, targetW));
    const h = Math.min(moveToBoardInset ? Math.max(0, bottom - 4) : bottom,
      Math.max(content.minH / stage.height * 100, targetH));
    const next = fitCockpitWidgetFrame({ x: moveToBoardInset ? 4 : widget.x,
      y: moveToBoardInset ? 4 : widget.y, w, h }, stage, content);
    setIsMaximized(false);
    onFocus();
    onGeometryChange(next);
    setSizeInputWidth(Math.round(next.w).toString());
    setSizeInputHeight(Math.round(next.h).toString());
  };

  const applySizePreset = (preset: "compact" | "fit" | "large" | "board") => {
    if (preset === "compact") {
      const stage = getResizeStageRect();
      if (!stage || stage.width <= 0 || stage.height <= 0) return;
      const next = fitCockpitWidgetFrame({ ...widget, w: 0, h: 0 }, stage, getWidgetMinSizeConfig(widget.type));
      setIsMaximized(false);
      onFocus();
      onGeometryChange(next);
      setSizeInputWidth(Math.round(next.w).toString());
      setSizeInputHeight(Math.round(next.h).toString());
      return;
    }
    const optimal = OPTIMAL_WIDGET_SIZES[widget.type] || { w: 35, h: 45 };
    if (preset === "fit") {
      applyPersistentSize(optimal.w, optimal.h);
      return;
    }
    if (preset === "large") {
      applyPersistentSize(
        Math.min(82, Math.max(55, optimal.w * 1.35)),
        Math.min(86, Math.max(60, optimal.h * 1.25)),
      );
      return;
    }
    applyPersistentSize(92, 90, true);
  };

  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (layoutLocked || isMaximized) return;
    const direction = (event.currentTarget.dataset.widgetResize || 'se') as WidgetResizeDirection;
    const delta = event.shiftKey ? 5 : 2;
    let dx = 0, dy = 0;
    if (event.key === 'ArrowLeft' && /[ew]/.test(direction)) dx = -delta;
    else if (event.key === 'ArrowRight' && /[ew]/.test(direction)) dx = delta;
    else if (event.key === 'ArrowUp' && /[ns]/.test(direction)) dy = -delta;
    else if (event.key === 'ArrowDown' && /[ns]/.test(direction)) dy = delta;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const stage = getResizeStageRect();
    const rect = widgetRef.current?.getBoundingClientRect();
    if (!stage || !rect || stage.width <= 0 || stage.height <= 0) return;
    const bounds = { width: stage.width, height: getCockpitWidgetUsableHeight(widget.type, stage.height) };
    const next = resizeWidgetRect({ x: rect.left - stage.left, y: rect.top - stage.top, w: rect.width, h: rect.height },
      direction, dx / 100 * stage.width, dy / 100 * stage.height, bounds, getCockpitWidgetFrameMinimum(getWidgetMinSizeConfig(widget.type), bounds));
    onFocus();
    onGeometryChange({ x: next.x / stage.width * 100, y: next.y / stage.height * 100,
      w: next.w / stage.width * 100, h: next.h / stage.height * 100 });
  };

  const legacyDisplayLabel = getCockpitWidgetDisplayLabel(widget.type);
  const canonicalEntry = getCockpitWidgetCatalogEntry(widget.type);
  const displayLabel = canonicalEntry?.aliasOf || widget.type === "clockpuzzle"
    ? getCockpitWidgetCanonicalDisplayLabel(widget.type)
    : legacyDisplayLabel;


  const opt = OPTIMAL_WIDGET_SIZES[widget.type] || { w: 35, h: 45 };
  const safeMinSize = getWidgetMinSizeConfig(widget.type);

  // A freestanding mascot uses the board stage, not an oversized widget
  // rectangle elsewhere in the cockpit. x/y stay board-local and persistent.
  const mascot = normalizeClassMascot(app.classMascot);
  const mascotSize = mascot.displaySize || 220;
  const mascotPixels = Math.max(1, Math.min(mascotSize, stageSize.width || mascotSize, stageSize.height || mascotSize));
  const mascotWPercent = stageSize.width > 0 ? (mascotPixels / stageSize.width) * 100 : 25;
  const mascotHPercent = stageSize.height > 0 ? (mascotPixels / stageSize.height) * 100 : 25;
  const geometry = geometryPreview ? { ...widget, ...geometryPreview } : widget;
  const visibleBottom = stageSize.height > 0
    ? getCockpitWidgetUsableHeight(widget.type, stageSize.height) / stageSize.height * 100 : 100;
  const fitted = fitCockpitWidgetFrame(geometry, stageSize, safeMinSize);
  const renderedW = isFreeMascot ? mascotWPercent : isDirect ? 100 : isMaximized ? 96 : fitted.w;
  const renderedH = isFreeMascot ? mascotHPercent : isDirect ? 100 : isMaximized ? Math.max(0, visibleBottom - 2) : fitted.h;
  const renderedX = isFreeMascot ? Math.max(0, Math.min(widget.x, 100 - renderedW)) : isDirect ? 0 : isMaximized ? 2 : fitted.x;
  const renderedY = isFreeMascot ? Math.max(0, Math.min(widget.y, 100 - renderedH)) : isDirect ? 0 : isMaximized ? 2 : fitted.y;
  const scaleX = renderedW / opt.w;
  const scaleY = renderedH / opt.h;
  const contentScale = Math.min(4, Math.min(scaleX, scaleY));

  // The actual INNER viewport, after the shared header, drives every widget's
  // responsive rules. Avoid using the board size: two widgets on the same
  // Smartboard can have completely different available teaching areas.
  useEffect(() => {
    const viewport = contentViewportRef.current;
    if (!viewport) return;
    let frameId: number | null = null;
    const measure = () => {
      const next = { width: Math.round(viewport.clientWidth), height: Math.round(viewport.clientHeight) };
      setContentPixels(prev =>
        prev.width === next.width && prev.height === next.height ? prev : next);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        if (frameId !== null) cancelAnimationFrame(frameId);
        frameId = requestAnimationFrame(measure);
      });
      observer.observe(viewport);
      return () => { observer.disconnect(); if (frameId !== null) cancelAnimationFrame(frameId); };
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [widget.type, isDirect, isFreeMascot]);

  const viewportDensity = getWidgetViewportDensity(contentPixels.width, contentPixels.height);
  // A deliberately compact window scrolls rather than clipping learning controls.
  const contentMinWidth = Math.min(safeMinSize.minW, stageSize.width || safeMinSize.minW);
  const contentMinHeight = Math.max(0, Math.min(safeMinSize.minH, getCockpitWidgetUsableHeight(widget.type, stageSize.height || safeMinSize.minH)) - 44);
  const compactWindow = !isDirect && !isFreeMascot && !isMaximized && Boolean(WIDGET_MIN_SIZES[widget.type]) &&
    stageSize.width > 0 && stageSize.height > 0 &&
    // Opening placement already reserves a 14px margin on either side.
    // Let native responsive widgets handle that small difference normally;
    // scroll a fixed-size learning surface only for genuinely compact frames.
    (renderedW / 100 * stageSize.width + 32 < contentMinWidth || renderedH / 100 * stageSize.height - 44 + 32 < contentMinHeight);
  const isLegacyScaled = !isDirect && !isFreeMascot &&
    !WIDGET_MIN_SIZES[widget.type] && widget.type !== "instruction";
  const legacyPadding = getLegacyWidgetPadding(contentPixels.width, contentPixels.height);

  // Moving a free-standing mascot should feel like picking up the animal, not dragging
  // an invisible widget rectangle. A short tap is distinct from a drag and a double tap.
  const handleMascotPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!isFreeMascot || layoutLocked || isMaximized || !event.isPrimary || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const character = target.closest<HTMLButtonElement>('.class-mascot-character');
    const stage = activeStageRef.current;
    if (!character || !stage) return;

    const pointerId = event.pointerId;
    const stageRect = stage.getBoundingClientRect();
    const originX = (renderedX / 100) * stageRect.width;
    const originY = (renderedY / 100) * stageRect.height;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let lastSnappedPosition: string | null = null;
    character.setPointerCapture(pointerId);

    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      // A finger tap or a tiny pointer tremor must not move the mascot.
      if (!dragging && Math.hypot(dx, dy) < 9) return;
      if (!dragging) {
        dragging = true;
        suppressMascotTap.current = true;
        if (suppressMascotTapTimer.current !== null) clearTimeout(suppressMascotTapTimer.current);
        onFocus();
      }
      const rect = widgetRef.current?.getBoundingClientRect();
      const width = rect?.width || (widget.w / 100) * stageRect.width;
      const height = rect?.height || (widget.h / 100) * stageRect.height;
      const nextX = Math.max(0, Math.min(stageRect.width - width, Math.round((originX + dx) / 10) * 10));
      const nextY = Math.max(0, Math.min(stageRect.height - height, Math.round((originY + dy) / 10) * 10));
      // Do not persist the same snapped coordinates on every touch/mouse
      // event: repeated app updates made the otherwise free character stutter
      // and caused unnecessary encrypted account-sync writes.
      const snappedPosition = nextX + ':' + nextY;
      if (snappedPosition === lastSnappedPosition) return;
      lastSnappedPosition = snappedPosition;
      onUpdate({ x: (nextX / stageRect.width) * 100, y: (nextY / stageRect.height) * 100 });
    };

    const finish = (up: PointerEvent) => {
      if (up.pointerId !== pointerId) return;
      character.removeEventListener('pointermove', onMove);
      character.removeEventListener('pointerup', finish);
      character.removeEventListener('pointercancel', finish);
      if (character.hasPointerCapture(pointerId)) character.releasePointerCapture(pointerId);
      // Some touch browsers dispatch a delayed synthetic click after pointerup.
      // Keep the drag click suppressed briefly, then allow a new deliberate tap.
      if (dragging) {
        lastMascotTap.current = null;
        suppressMascotTapTimer.current = window.setTimeout(() => {
          suppressMascotTap.current = false;
          suppressMascotTapTimer.current = null;
        }, 500);
      } else if (up.type === 'pointercancel') {
        lastMascotTap.current = null;
      } else {
        const tap = { time: performance.now(), x: up.clientX, y: up.clientY, pointerType: up.pointerType };
        const previous = lastMascotTap.current;
        const slop = tap.pointerType === 'mouse' ? 9 : 24;
        if (previous?.pointerType === tap.pointerType && tap.time - previous.time <= 380 &&
          Math.hypot(tap.x - previous.x, tap.y - previous.y) <= slop) {
          lastMascotTap.current = null;
          setShowWidgetMenu(true);
        } else lastMascotTap.current = tap;
      }
    };

    character.addEventListener('pointermove', onMove);
    character.addEventListener('pointerup', finish);
    character.addEventListener('pointercancel', finish);
  };

  // The freestanding character is draggable with a finger or mouse. Give keyboard
  // users the same precise movement without exposing a toolbar or a large hit area.
  const handleMascotKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isFreeMascot) return;
    const target = event.target;
    if (!(target instanceof Element) || !target.closest('.class-mascot-character')) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      setShowWidgetMenu(true);
      return;
    }
    if (layoutLocked || isMaximized) return;
    const delta = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0],
      ArrowUp: [0, -1], ArrowDown: [0, 1],
    }[event.key] as [number, number] | undefined;
    if (!delta) return;
    const stage = activeStageRef.current;
    if (!stage) return;
    const stageRect = stage.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    const widgetRect = widgetRef.current?.getBoundingClientRect();
    const width = widgetRect?.width || (widget.w / 100) * stageRect.width;
    const height = widgetRect?.height || (widget.h / 100) * stageRect.height;
    const step = event.shiftKey ? 1 : 10;
    const x = Math.max(0, Math.min(stageRect.width - width, (renderedX / 100) * stageRect.width + delta[0] * step));
    const y = Math.max(0, Math.min(stageRect.height - height, (renderedY / 100) * stageRect.height + delta[1] * step));
    onFocus();
    onUpdate({ x: (x / stageRect.width) * 100, y: (y / stageRect.height) * 100 });
  };

  const handleMascotClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressMascotTap.current) return;
    const target = event.target;
    if (target instanceof Element && target.closest('.class-mascot-character')) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const handleMascotDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target;
    if (event.button !== 0 || suppressMascotTap.current || !(target instanceof Element) ||
      !target.closest('.class-mascot-character')) return;
    event.preventDefault();
    event.stopPropagation();
    setShowWidgetMenu(true);
  };

  const mascotLeft = stageSize.width * renderedX / 100;
  const mascotTop = stageSize.height * renderedY / 100;
  const mascotRightSpace = stageSize.width - mascotLeft - mascotPixels;
  const mascotBottomSpace = stageSize.height - mascotTop - mascotPixels;
  const mascotMenuWidth = Math.min(224, Math.max(1, stageSize.width - 16));
  const mascotMenuBeside = Math.max(mascotLeft, mascotRightSpace) >= mascotMenuWidth + 8;
  const mascotMenuAbove = mascotTop > mascotBottomSpace;
  const mascotMenuLeft = mascotMenuBeside
    ? mascotRightSpace >= mascotLeft ? mascotPixels + 8 : -mascotMenuWidth - 8
    : Math.max(8, Math.min(mascotLeft, stageSize.width - mascotMenuWidth - 8)) - mascotLeft;
  const mascotMenuSpace = (mascotMenuAbove ? mascotTop : mascotBottomSpace) + (mascotMenuBeside ? mascotPixels : 0);
  const mascotActionClass = "flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm font-semibold hover:bg-slate-100 focus-visible:outline focus-visible:outline-accent disabled:opacity-50 dark:hover:bg-white/10";

  function closeMascotActions() {
    setShowWidgetMenu(false);
    widgetRef.current?.querySelector<HTMLButtonElement>('.class-mascot-character')?.focus();
  }

  function playMascotRitual(action: ClassMascotAction | null) {
    if (action && mascot.quietMode) return;
    if (action) setApp(previous => {
      const current = normalizeClassMascot(previous.classMascot);
      const next = reactToMascotAction(current, action);
      return next === current ? previous : { ...previous, classMascot: next };
    });
    window.dispatchEvent(new CustomEvent(MASCOT_RITUAL_EVENT, { detail: action }));
    closeMascotActions();
  }

  function toggleMascotQuiet() {
    setApp(previous => {
      const current = normalizeClassMascot(previous.classMascot);
      return { ...previous, classMascot: { ...current, quietMode: !current.quietMode } };
    });
    closeMascotActions();
  }

  const widgetNode = (
    <div
      ref={widgetRef}
      role="group"
      aria-label={`${displayLabel} Widget`}
      data-mascot-focused={isFreeMascot && isFocused ? "true" : undefined}
      data-widget-type={widget.type}
      data-widget-title={displayLabel}
      data-widget-density={viewportDensity}
      data-widget-ux="v3"
      data-atlas-widget-frame={!isDirect && !isFreeMascot ? "" : undefined}
      data-widget-focused={isFocused ? "true" : "false"}
      data-widget-minimized={isMinimized ? "true" : "false"}
      data-widget-interacting={isDragging ? "dragging" : isResizing ? "resizing" : undefined}
      className={`cockpit-widget-container absolute flex flex-col transition-[transform,border-color,shadow,background-color,opacity,border-radius,box-shadow,ring-color] duration-300 ease-out select-none group animate-in fade-in zoom-in-95 ${isFreeMascot ? "cockpit-free-mascot rounded-none border-0 bg-transparent shadow-none ring-0 backdrop-blur-none" : ""} ${
        isDirect || isFreeMascot
          ? "rounded-none border-none bg-transparent shadow-none"
          : "rounded-lg ring-offset-transparent " +
            (currentIsLight
              ? isFocused
                ? "bg-white border border-accent text-slate-800"
                : "bg-white border border-slate-300 shadow-sm text-slate-800"
              : isFocused
                ? "bg-zinc-900 border border-accent text-neutral-100"
                : "bg-zinc-950 border border-white/15 shadow-sm text-neutral-100")
      }`}
      style={{
        containerType: "inline-size",
        transition: isDragging || isResizing ? "none" : undefined,
        left: `${renderedX}%`,
        top: `${renderedY}%`,
        width: isFreeMascot ? `${mascotPixels}px` : `${renderedW}%`,
        height: isFreeMascot ? `${mascotPixels}px` : `${renderedH}%`,
        zIndex: isFreeMascot ? 120 : isDirect ? 0 : isMaximized ? 9999 : zIndex,
        // Minimize hides the frame without unmounting its child widget. This preserves
        // local timer, stopwatch, quiz and media state across restore.
        display: isMinimized ? "none" : undefined,
        // Drag is restricted to the toolbar / resize handle. Let pupils scroll
        // overfull widget contents even while the board layout is editable.
        touchAction: "auto",
      }}
      onPointerDownCapture={!isDirect && !isFreeMascot ? onFocus : undefined}
      onClick={onFocus}
      onKeyDown={isFreeMascot ? handleMascotKeyDown : undefined}
    >
      {!isFreeMascot && <div
        onPointerDown={isDirect || isMaximized || layoutLocked ? undefined : handlePointerDownDrag}
        className={`${isDirect ? "absolute top-0 left-0 right-0 h-11 opacity-40 hover:opacity-100 pointer-events-auto border-b-0 bg-black/10 dark:bg-white/10 text-slate-400 backdrop-blur-md rounded-t-xl" : "w-full relative h-11 " + "opacity-100 pointer-events-auto " + (currentIsLight ? "bg-slate-50 border-slate-200 text-slate-700 rounded-t-[7px]" : "bg-zinc-900 border-white/10 text-neutral-200 rounded-t-[7px]")} z-40 ${viewportDensity === "tight" ? "px-1.5 py-0.5" : "px-3 py-1"} flex items-center justify-between select-none shrink-0 border-b transition-all duration-300 ${isDirect || isMaximized || layoutLocked ? "cursor-default" : "cursor-grab active:cursor-grabbing"}`}
        style={{ touchAction: isDirect || layoutLocked ? "auto" : "none" }}
      >
        {/* Left Side: status dot, Title, and Pen icon button placed directly right next to the title label */}
        <div className={`flex items-center gap-2 min-w-0 flex-1 flex-nowrap mr-2 pointer-events-auto ${isMaximized || layoutLocked ? "cursor-default" : "cursor-grab active:cursor-grabbing"}`}>
          {!isDirect && !layoutLocked && viewportDensity !== "tight" && (
            <div className="flex items-center gap-1.5 opacity-70 shrink-0 select-none">
              <svg
                width="6"
                height="12"
                viewBox="0 0 6 12"
                className="text-slate-400 dark:text-zinc-500 fill-current"
              >
                <circle cx="1.5" cy="2" r="1" />
                <circle cx="1.5" cy="6" r="1" />
                <circle cx="1.5" cy="10" r="1" />
                <circle cx="4.5" cy="2" r="1" />
                <circle cx="4.5" cy="6" r="1" />
                <circle cx="4.5" cy="10" r="1" />
              </svg>
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  widget.type === "drawing"
                    ? "bg-rose-500 animate-pulse"
                    : isFocused
                      ? "bg-accent"
                      : "bg-slate-400 dark:bg-zinc-500"
                }`}
              />
            </div>
          )}

          {layoutLocked && !isDirect && (
            <LockKeyhole
              size={11}
              strokeWidth={2.5}
              className="shrink-0 opacity-50"
              aria-hidden="true"
            />
          )}

          <span className={`cockpit-widget-title font-semibold truncate opacity-90 text-inherit select-none min-w-0 ${viewportDensity === "tight" ? "text-[10px]" : "text-xs"}`} title={displayLabel}>
            {displayLabel}
          </span>

          {/* Widget-specific configuration lives behind the gear beside its name,
              not hidden inside the overflow menu or on the lesson surface. */}
          {showSettingsButton && onSettingsToggle && (
            <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onFocus();
                onSettingsToggle();
                setShowWidgetMenu(false);
              }}
              aria-label={`${displayLabel} Einstellungen ${settingsOpen ? "schließen" : "öffnen"}`}
              aria-expanded={settingsOpen}
              title="Widget-Einstellungen"
              className={`cockpit-widget-settings-trigger ml-0.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${settingsOpen
                ? "bg-accent border-accent text-accent-text"
                : currentIsLight
                  ? "bg-white border-slate-200 text-slate-600 hover:bg-accent-soft hover:text-accent"
                  : "bg-zinc-800 border-white/10 text-zinc-200 hover:bg-zinc-700"}`}
            >
              <Settings size={16} aria-hidden="true" />
            </button>
          )}

          {/* Elegant Pen Button shown directly right next to the title (neben Widget) */}
          {widget.type === "drawing" && onSettingsToggle && (
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSettingsToggle();
              }}
              className={`inline-flex min-h-11 items-center gap-1 px-2 rounded-lg text-[9px] font-black uppercase tracking-wider transition-all outline-none cursor-pointer shrink-0 ml-1.5 shadow-xs border ${
                currentIsLight
                  ? "bg-rose-50 border-rose-200 text-rose-500 hover:bg-rose-100 hover:text-rose-700 hover:border-rose-300"
                  : "bg-rose-500/10 border-rose-500/20 text-rose-400 hover:bg-rose-500/20 hover:text-rose-300 hover:border-rose-500/40"
              }`}
              title="Malgröße & Stift-Optionen öffnen"
              aria-label="Stiftoptionen öffnen"
            >
              <PenTool size={9} strokeWidth={3} className="animate-pulse" />
              <span>Stift</span>
            </button>
          )}
        </div>

        {/* Compact widget menu: editing stays inside the widget without a wide button bar. */}
        <div ref={widgetMenuAreaRef} className="relative flex items-center gap-1.5 shrink-0 ml-auto pointer-events-auto">
          {headerExtra}

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onFocus();
              setShowWidgetMenu((value) => !value);
              setShowSizeConfig(false);
              setShowExactSizeInputs(false);
            }}
            className={`cockpit-widget-menu-trigger w-11 h-11 flex items-center justify-center rounded-lg border shadow-sm transition-all outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer ${
              showWidgetMenu
                ? "bg-accent border-accent text-accent-text"
                : currentIsLight
                  ? "bg-white border-slate-200 text-slate-500 hover:bg-accent-soft hover:text-accent"
                  : "bg-zinc-800 border-white/10 text-neutral-300 hover:bg-zinc-700 hover:text-white"
            }`}
            title={showWidgetMenu ? "Widget-Menü schließen" : "Widget-Menü"}
            aria-label={showWidgetMenu ? "Widget-Menü schließen" : "Widget-Menü öffnen"}
            aria-expanded={showWidgetMenu}
          >
            <MoreHorizontal size={16} strokeWidth={2.5} />
          </button>

          <button type="button" title={displayLabel + " schließen"} aria-label={displayLabel + " schließen"}
            onPointerDown={event => event.stopPropagation()}
            onClick={event => { event.stopPropagation(); onClose(); }}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-red-600 hover:bg-red-100 focus-visible:ring-2 dark:text-red-400">
            <X size={20} strokeWidth={3} aria-hidden="true" />
          </button>

          {showWidgetMenu && !isFreeMascot && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              role="menu"
              aria-label="Widget-Aktionen"
              className={`cockpit-widget-action-menu absolute right-0 top-full z-[80] mt-1 w-56 max-w-[calc(100cqw-0.5rem)] rounded-lg border p-1.5 shadow-lg ${
                currentIsLight
                  ? "bg-white border-slate-200 text-slate-800"
                  : "bg-zinc-900 border-white/10 text-zinc-100"
              }`}
            >
              {!layoutLocked && (widget.type === "drawing" || widget.type === "instruction") && (
                <button role="menuitem"
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const nextDirectMode = !widget.settings?.isDirectMode;
                    onUpdate({
                      settings: {
                        ...widget.settings,
                        isDirectMode: nextDirectMode,
                        ...(widget.type === "drawing"
                          ? { surfaceMode: nextDirectMode ? "board" : "window" }
                          : {}),
                      },
                    });
                    setShowWidgetMenu(false);
                  }}
                  className="w-full min-h-11 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-white/10 text-left"
                >
                  <Rocket size={14} />
                  <span>
                    {widget.type === "drawing"
                      ? isDirect
                        ? "In Fenstermodus wechseln"
                        : "In Tafelfläche wechseln"
                      : isDirect
                        ? "Fenstermodus"
                        : "Direktmodus"}
                  </span>
                </button>
              )}

              {!isDirect && onMinimize && (
                <button role="menuitem"
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowWidgetMenu(false);
                    onMinimize();
                  }}
                  className="w-full min-h-11 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-white/10 text-left"
                >
                  <Minus size={14} />
                  <span>Minimieren</span>
                </button>
              )}

              {!isDirect && (
                <button role="menuitem"
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocus();
                    setIsMaximized(!isMaximized);
                    setShowWidgetMenu(false);
                  }}
                  className="w-full min-h-11 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-white/10 text-left"
                >
                  {isMaximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                  <span>{isMaximized ? "Vollbild beenden" : "Maximieren"}</span>
                </button>
              )}

              {!layoutLocked && (
                <button role="menuitem"
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFocus();
                    setShowWidgetMenu(false);
                    setShowExactSizeInputs(false);
                    setShowSizeConfig(true);
                  }}
                  className="w-full min-h-11 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-white/10 text-left"
                >
                  <SlidersHorizontal size={14} />
                  <span>Größe</span>
                </button>
              )}

              {!layoutLocked && (
                <>
                  <div className="h-px bg-slate-100 dark:bg-white/10 my-1" />
                  <button role="menuitem"
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowWidgetMenu(false);
                      onClose();
                    }}
                    className="w-full min-h-11 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center gap-2 text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-500/10 text-left"
                  >
                    <X size={14} />
                    <span>Widget schließen</span>
                  </button>
                </>
              )}
            </div>
          )}

          {showSizeConfig && (
            <form
              onSubmit={handleApplySizeConfig}
              onPointerDown={(e) => e.stopPropagation()}
              aria-label="Größe des Widgets anpassen"
              className={`cockpit-widget-size-popover absolute top-full right-0 mt-1 p-3 rounded-lg shadow-lg border w-72 max-w-[calc(100cqw-0.5rem)] z-[80] flex flex-col gap-3 ${
                currentIsLight
                  ? "bg-white border-slate-200"
                  : "bg-zinc-900 border-white/10"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold">Widget-Größe</h3>
                  <p className="mt-0.5 text-[11px] leading-relaxed opacity-60">Schnell eine passende Größe wählen oder exakt einstellen.</p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowSizeConfig(false);
                    setShowExactSizeInputs(false);
                  }}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg opacity-60 hover:opacity-100"
                  aria-label="Größeneinstellung schließen"
                >
                  <X size={14} />
                </button>
              </div>

              <div className="cockpit-widget-size-presets grid grid-cols-2 gap-1.5" aria-label="Größen-Voreinstellungen">
                <button type="button" onClick={() => applySizePreset("compact")}
                  className="cockpit-widget-size-preset min-h-12 rounded-xl border border-slate-200 bg-white px-2 text-xs font-bold text-slate-700 hover:border-accent hover:bg-accent-soft"
                  title="Kleines Fenster mit scrollbar erreichbarem Inhalt">
                  Kompakt
                </button>
                <button type="button" onClick={() => applySizePreset("fit")}
                  className="cockpit-widget-size-preset min-h-12 rounded-xl border border-slate-200 bg-white px-2 text-xs font-bold text-slate-700 hover:border-accent hover:bg-accent-soft">
                  Passend
                </button>
                <button type="button" onClick={() => applySizePreset("large")}
                  className="cockpit-widget-size-preset min-h-12 rounded-xl border border-slate-200 bg-white px-2 text-xs font-bold text-slate-700 hover:border-accent hover:bg-accent-soft">
                  Groß
                </button>
                <button type="button" onClick={() => applySizePreset("board")}
                  className="cockpit-widget-size-preset min-h-12 rounded-xl border border-accent bg-accent-soft px-2 text-xs font-black text-accent">
                  Tafelfläche
                </button>
              </div>

              <button type="button"
                onClick={() => setShowExactSizeInputs(value => !value)}
                aria-expanded={showExactSizeInputs}
                className="min-h-11 rounded-xl border border-slate-200 bg-slate-50 px-3 text-left text-xs font-bold text-slate-700 hover:bg-slate-100">
                {showExactSizeInputs ? "▴ Genaue Werte ausblenden" : "▾ Genau einstellen"}
              </button>

              {showExactSizeInputs && (
                <>
                  <div className="cockpit-widget-exact-grid grid grid-cols-2 gap-2">
                    <label className="text-[10px] font-bold text-slate-500">
                      Breite · % der Tafel
                      <input
                        type="number"
                        min="1"
                        max="100"
                        value={sizeInputWidth}
                        onChange={(e) => setSizeInputWidth(e.target.value)}
                        className={`mt-1 w-full min-h-11 p-1.5 rounded-lg text-sm font-bold border outline-none text-center ${
                          currentIsLight
                            ? "bg-slate-50 border-slate-200 focus:border-accent"
                            : "bg-zinc-800 border-white/10 focus:border-accent"
                        }`}
                      />
                    </label>
                    <label className="text-[10px] font-bold text-slate-500">
                      Höhe · % der Tafel
                      <input
                        type="number"
                        min="1"
                        max="100"
                        value={sizeInputHeight}
                        onChange={(e) => setSizeInputHeight(e.target.value)}
                        className={`mt-1 w-full min-h-11 p-1.5 rounded-lg text-sm font-bold border outline-none text-center ${
                          currentIsLight
                            ? "bg-slate-50 border-slate-200 focus:border-accent"
                            : "bg-zinc-800 border-white/10 focus:border-accent"
                        }`}
                      />
                    </label>
                  </div>
                  <button
                    type="submit"
                    className="cockpit-widget-size-apply w-full min-h-11 py-2 bg-accent hover:bg-accent-hover text-accent-text rounded-xl text-xs font-black flex items-center justify-center gap-1 transition-colors"
                  >
                    <Check size={14} />
                    Größe anwenden
                  </button>
                </>
              )}
            </form>
          )}
        </div>
      </div>}

      {/* Widget Content Area */}
      <div ref={contentViewportRef} className="flex-grow relative min-h-0 min-w-0"
        data-widget-compact-scroll={compactWindow ? "true" : undefined}
        role={compactWindow ? "region" : undefined}
        aria-label={compactWindow ? `${displayLabel}: Inhalt scrollen` : undefined}
        tabIndex={compactWindow ? 0 : undefined}
        style={{ overflow: compactWindow ? "auto" : "hidden", overscrollBehavior: "contain" }}>
        <div
          data-widget-content={widget.type}
          data-density={viewportDensity}
          className="cockpit-widget-content absolute inset-0 flex min-h-0 min-w-0 flex-col overflow-auto"
          onPointerDown={isFreeMascot ? handleMascotPointerDown : undefined}
          onClickCapture={isFreeMascot ? handleMascotClickCapture : undefined}
          onDoubleClick={isFreeMascot ? handleMascotDoubleClick : undefined}
          style={
            !isLegacyScaled
              ? {
                  width: "100%",
                  height: "100%",
                  padding: "0px",
                  ...(compactWindow ? { minWidth: contentMinWidth, minHeight: contentMinHeight } : {}),
                  overflow: WIDGET_VIEWPORT_OVERFLOW,
                }
              : {
                  transformOrigin: "top left",
                  transform: `scale(${contentScale})`,
                  width: `${100 / contentScale}%`,
                  height: `${100 / contentScale}%`,
                  padding: `${legacyPadding}px`,
                  fontSize: calculateWidgetFontSize(contentScale),
                  overflow: WIDGET_VIEWPORT_OVERFLOW,
                }
          }
        >
          {children}
        </div>
      </div>

      {isFreeMascot && showWidgetMenu && (
        <div ref={widgetMenuAreaRef} role="menu" aria-label="Haustier-Aktionen"
          style={{
            width: stageSize.width > 0 ? mascotMenuWidth : 224,
            left: mascotMenuLeft,
            ...(mascotMenuAbove ? { bottom: mascotMenuBeside ? 0 : 'calc(100% + 8px)' }
              : { top: mascotMenuBeside ? 0 : 'calc(100% + 8px)' }),
            maxHeight: stageSize.height > 0 ? Math.max(44, mascotMenuSpace - 8) : "45dvh",
          }}
          className="mascot-quick-actions pointer-events-auto absolute z-50 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-lg border border-slate-200 bg-white p-1.5 text-slate-800 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100">
          <button type="button" role="menuitem" className={mascotActionClass}
            onClick={event => { event.stopPropagation(); playMascotRitual(null); }}>
            Normal
          </button>
          <button type="button" role="menuitemcheckbox" aria-checked={mascot.quietMode === true}
            className={mascotActionClass}
            onClick={event => { event.stopPropagation(); toggleMascotQuiet(); }}>
            <span aria-hidden="true">🌙</span>
            <span className="flex-1">Tafelruhe</span>
            <span aria-hidden="true" className="text-xs">{mascot.quietMode ? "Ein" : "Aus"}</span>
          </button>
          {MASCOT_RITUALS.map(ritual => (
            <button key={ritual.action} type="button" role="menuitem" title={ritual.title}
              disabled={mascot.quietMode} className={mascotActionClass}
              onClick={event => { event.stopPropagation(); playMascotRitual(ritual.action); }}>
              <span aria-hidden="true">{ritual.icon}</span>
              {ritual.label}
            </button>
          ))}
        </div>
      )}

      {/* All frame edges/corners resize without covering the toolbar controls. */}
      {!layoutLocked && !isDirect && !isMaximized && !isFreeMascot && (
        ([
          ['n', 'oben', '-top-1 left-5 right-5 h-2 cursor-n-resize'],
          ['ne', 'oben rechts', '-top-2 -right-2 w-5 h-5 cursor-ne-resize'],
          ['e', 'rechts', '-right-1 top-5 bottom-11 w-2 cursor-e-resize'],
          ['s', 'unten', '-bottom-1 left-5 right-11 h-2 cursor-s-resize'],
          ['sw', 'unten links', '-bottom-2 -left-2 w-5 h-5 cursor-sw-resize'],
          ['w', 'links', '-left-1 top-5 bottom-5 w-2 cursor-w-resize'],
          ['nw', 'oben links', '-top-2 -left-2 w-5 h-5 cursor-nw-resize'],
        ] as const).map(([direction, label, position]) => <button key={direction} type="button"
          data-widget-resize={direction} aria-label={`Widget-Größe ändern: ${label}`}
          title={`Zum Ändern ${label} ziehen · Pfeiltasten für feine Anpassung`}
          onPointerDown={handlePointerDownResize} onKeyDown={handleResizeKeyDown}
          onClick={event => event.stopPropagation()}
          className={`cockpit-widget-resize-edge absolute z-50 rounded touch-none bg-transparent hover:bg-accent/30 focus-visible:bg-accent/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${position}`}
          style={{ touchAction: 'none' }} />)
      )}
      {/* Touch- and keyboard-safe resize handle bottom right */}
      {!layoutLocked && !isDirect && !isMaximized && !isFreeMascot && (
        <button
          type="button"
          onPointerDown={handlePointerDownResize}
          onKeyDown={handleResizeKeyDown}
          onClick={(event) => event.stopPropagation()}
          data-widget-resize="se"
          aria-label="Widget-Größe ändern"
          title="Ziehen zum Ändern · Pfeiltasten für feine Anpassung"
          className="cockpit-widget-resize-handle absolute bottom-0 right-0 w-11 h-11 cursor-se-resize flex items-end justify-end p-2 group z-50 touch-none rounded-tl-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          style={{ touchAction: "none" }}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 10 10"
            className={`transition-colors ${currentIsLight ? "text-slate-300 group-hover:text-accent" : "text-white/30 group-hover:text-accent"}`}
            aria-hidden="true"
          >
            <path
              d="M10 1 L1 10 M10 5 L5 10"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </div>
  );
  // Only the class mascot is portaled to the board-local stage; no global FAB.
  return isFreeMascot ? (mascotPortalTarget ? createPortal(widgetNode, mascotPortalTarget) : null) : widgetNode;
};
