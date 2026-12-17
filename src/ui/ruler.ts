import {
  formatUnitsExact,
  formatUnitsPadded,
  keyboardStepAmount,
  ratioToSnappedValue,
  valueToRatio,
  type RulerScale,
  type VerdictKind,
} from '../decision/units.ts';

export interface RulerCallbacks {
  readonly onInputEdit: (raw: string) => void;
  readonly onInputCommit: () => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (nextAtomic: bigint) => void;
  readonly onDragEnd: () => void;
  readonly onStep: (nextAtomic: bigint) => void;
  readonly onUndo: () => void;
  readonly onReset: () => void;
}

export interface RulerRenderProps {
  readonly buySymbol: string;
  readonly outputM: bigint | null;
  readonly targetAtomic: bigint | null;
  readonly inputText: string;
  readonly isSampleTarget: boolean;
  readonly inputInvalid: boolean;
  readonly comparable: boolean;
  readonly verdict: VerdictKind | null;
  readonly scale: RulerScale | null;
  readonly interactive: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const STRIP_W = 960;
const STRIP_Y = 18;
const STRIP_H = 86;
const STEM_BOTTOM = STRIP_Y + STRIP_H + 26;
const SVG_H = STEM_BOTTOM + 4;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/**
 * Precision horizontal SVG ruler controller.
 * - Uses exact BigInt -> linear ratio -> 0..960 user-space mapping (equivalent to x=240..1200 on 1440×900).
 * - Updates target line/handle via GPU `transform: translateX(...)` and gap/headroom bar via `translateX(...) scaleX(...)`.
 * - Keeps axis fixed while dragging and supports pointer capture, keyboard navigation, Escape undo, and direct 18-decimal editing.
 */
export class RulerController {
  private readonly mount: HTMLElement;
  private readonly callbacks: RulerCallbacks;

  private rootEl: HTMLDivElement | null = null;
  private scaleTitleEl: HTMLSpanElement | null = null;
  private controlAnchorEl: HTMLDivElement | null = null;
  private controlLabelEl: HTMLLabelElement | null = null;
  private inputEl: HTMLInputElement | null = null;
  private resetBtnEl: HTMLButtonElement | null = null;
  private svgWrapEl: HTMLDivElement | null = null;
  private svgEl: SVGSVGElement | null = null;

  private paperFillEl: SVGRectElement | null = null;
  private shortGapEl: SVGRectElement | null = null;
  private shortGapClipRectEl: SVGRectElement | null = null;
  private spareBarEl: SVGRectElement | null = null;
  private cutEdgeLineEl: SVGLineElement | null = null;
  private cutStemLineEl: SVGLineElement | null = null;
  private targetGroupEl: SVGGElement | null = null;
  private handleHitEl: HTMLButtonElement | null = null;

  private tickMinEl: HTMLSpanElement | null = null;
  private tickCenterEl: HTMLSpanElement | null = null;
  private tickMaxEl: HTMLSpanElement | null = null;
  private outputValueEl: HTMLSpanElement | null = null;
  private fallbackBoxEl: HTMLDivElement | null = null;

  private currentScale: RulerScale | null = null;
  private dragFrozenScale: RulerScale | null = null;
  private currentTarget: bigint | null = null;
  private currentBuySymbol = 'SPYB';
  private isDragging = false;
  private isInteractive = false;
  private handlingUserInput = false;

  constructor(mount: HTMLElement, callbacks: RulerCallbacks) {
    this.mount = mount;
    this.callbacks = callbacks;
    this.buildDom();
  }

  focusInput(): void {
    this.inputEl?.focus();
  }

  /**
   * Synchronously wipe ruler DOM and controller state on pagehide / teardown (P0-2).
   */
  resetDom(): void {
    this.isDragging = false;
    this.dragFrozenScale = null;
    this.currentScale = null;
    this.currentTarget = null;
    this.isInteractive = false;
    this.handlingUserInput = false;

    if (this.inputEl) {
      if (document.activeElement === this.inputEl) {
        this.inputEl.blur();
      }
      this.inputEl.value = '';
      this.inputEl.disabled = true;
      this.inputEl.setAttribute('aria-invalid', 'false');
    }
    if (this.controlLabelEl) {
      this.controlLabelEl.textContent = 'Sample target';
    }
    if (this.controlAnchorEl) {
      this.controlAnchorEl.style.transform = '';
    }
    if (this.resetBtnEl) {
      this.resetBtnEl.hidden = true;
    }
    if (this.handleHitEl) {
      this.handleHitEl.setAttribute('aria-valuenow', '0');
      this.handleHitEl.setAttribute('aria-valuetext', '');
      this.handleHitEl.disabled = true;
      this.handleHitEl.hidden = true;
    }
    if (this.shortGapEl) {
      this.shortGapEl.setAttribute('opacity', '0');
    }
    if (this.spareBarEl) {
      this.spareBarEl.setAttribute('opacity', '0');
    }
    if (this.outputValueEl) {
      this.outputValueEl.textContent = '—';
    }
    if (this.svgWrapEl) {
      this.svgWrapEl.hidden = true;
    }
    if (this.tickMinEl?.parentElement) {
      this.tickMinEl.parentElement.hidden = true;
    }
    if (this.fallbackBoxEl) {
      this.fallbackBoxEl.hidden = true;
    }
  }

  private buildDom(): void {
    this.mount.textContent = '';

    const root = document.createElement('div');
    root.className = 'ruler-widget';

    const topBar = document.createElement('div');
    topBar.className = 'ruler-top-bar';

    const scaleTitle = document.createElement('span');
    scaleTitle.className = 'scale-title';
    scaleTitle.textContent = 'SPYB · zoomed scale';

    const anchor = document.createElement('div');
    anchor.className = 'target-control-anchor';

    const label = document.createElement('label');
    label.className = 'target-control-label';
    label.htmlFor = 'cutline-target-input';
    label.textContent = 'Sample target';

    const input = document.createElement('input');
    input.id = 'cutline-target-input';
    input.type = 'text';
    input.className = 'target-input';
    input.setAttribute('inputmode', 'decimal');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Target amount');
    input.title = 'Click or tap to type an exact target amount';

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'text-action-btn';
    resetBtn.textContent = 'Reset';
    resetBtn.hidden = true;

    anchor.append(label, input, resetBtn);
    topBar.append(scaleTitle, anchor);

    // SVG Ruler
    const svgWrap = document.createElement('div');
    svgWrap.className = 'ruler-svg-wrap';

    const svg = svgEl('svg', {
      class: 'ruler-svg',
      viewBox: `0 0 ${STRIP_W} ${SVG_H}`,
      preserveAspectRatio: 'xMidYMid meet',
      role: 'img',
      'aria-label': 'Horizontal target and shielded output ruler',
    });

    const defs = svgEl('defs', {});
    const hatchPattern = svgEl('pattern', {
      id: 'cutline-short-hatch',
      width: 8,
      height: 8,
      patternUnits: 'userSpaceOnUse',
      patternTransform: 'rotate(45)',
    });
    hatchPattern.appendChild(
      svgEl('line', {
        x1: 0,
        y1: 0,
        x2: 0,
        y2: 8,
        stroke: '#A72027',
        'stroke-width': 1.5,
        'stroke-opacity': 0.55,
      }),
    );
    defs.appendChild(hatchPattern);
    const shortClip = svgEl('clipPath', { id: 'cutline-short-clip' });
    const shortGapClipRect = svgEl('rect', {
      class: 'ruler-gap-short-clip',
      x: 0,
      y: STRIP_Y,
      width: 1,
      height: STRIP_H,
    });
    shortClip.appendChild(shortGapClipRect);
    defs.appendChild(shortClip);
    svg.appendChild(defs);

    // Matte white track background
    svg.appendChild(
      svgEl('rect', {
        x: 0,
        y: STRIP_Y,
        width: STRIP_W,
        height: STRIP_H,
        fill: '#FFFFFF',
      }),
    );

    // Matte paper fill up to fixed output cut edge M
    const paperFill = svgEl('rect', {
      x: 0,
      y: STRIP_Y,
      width: 0,
      height: STRIP_H,
      fill: '#E8EBE6',
    });
    svg.appendChild(paperFill);

    // Shortfall crisp 45-deg crimson hatch gap clipped by GPU-transformed clip rect (no pattern distortion!)
    const shortGap = svgEl('rect', {
      class: 'ruler-gap-short',
      x: 0,
      y: STRIP_Y,
      width: STRIP_W,
      height: STRIP_H,
      fill: 'url(#cutline-short-hatch)',
      'clip-path': 'url(#cutline-short-clip)',
      opacity: 0,
    });
    svg.appendChild(shortGap);

    // Surplus slim dark green bracket/bar between T and M (GPU transform: translateX + scaleX)
    const spareBar = svgEl('rect', {
      class: 'ruler-gap-spare',
      x: 0,
      y: STRIP_Y,
      width: 1,
      height: 8,
      fill: '#054D28',
      opacity: 0,
    });
    svg.appendChild(spareBar);

    // Precision tick marks: 8 major intervals (120px each, 4/side) + 5 minor ticks per major (40 total)
    const ticksGroup = svgEl('g', { stroke: '#6B6F69', 'stroke-width': 1 });
    for (let i = 1; i < 40; i++) {
      const x = (i * STRIP_W) / 40;
      const isMajor = i % 5 === 0;
      const tickH = isMajor ? 14 : 7;
      ticksGroup.appendChild(
        svgEl('line', {
          x1: x,
          y1: STRIP_Y + STRIP_H - tickH,
          x2: x,
          y2: STRIP_Y + STRIP_H,
          stroke: isMajor ? '#454745' : '#9AA097',
        }),
      );
    }
    svg.appendChild(ticksGroup);

    // Crisp 1px outer frame
    svg.appendChild(
      svgEl('rect', {
        x: 0.5,
        y: STRIP_Y + 0.5,
        width: STRIP_W - 1,
        height: STRIP_H - 1,
        fill: 'none',
        stroke: '#0E0F0C',
        'stroke-width': 1,
      }),
    );

    // Fixed output cut edge M + downward stem
    const cutEdgeLine = svgEl('line', {
      x1: 480,
      y1: STRIP_Y,
      x2: 480,
      y2: STRIP_Y + STRIP_H,
      stroke: '#0E0F0C',
      'stroke-width': 1.5,
    });
    const cutStemLine = svgEl('line', {
      x1: 480,
      y1: STRIP_Y + STRIP_H,
      x2: 480,
      y2: STEM_BOTTOM,
      stroke: '#0E0F0C',
      'stroke-width': 1.25,
    });
    svg.append(cutEdgeLine, cutStemLine);

    // Movable black target vertical line (GPU translateX via CSSOM)
    const targetGroup = svgEl('g', {
      class: 'ruler-target-group',
    });
    targetGroup.style.transform = 'translateX(600px)';

    targetGroup.appendChild(
      svgEl('line', {
        x1: 0,
        y1: STRIP_Y,
        x2: 0,
        y2: STRIP_Y + STRIP_H,
        stroke: '#0E0F0C',
        'stroke-width': 2,
      }),
    );

    svg.appendChild(targetGroup);

    // Fixed >=44x44 CSS px HTML handle button (never shrunk by SVG viewBox on mobile, P2-1)
    const handleHit = document.createElement('button');
    handleHit.type = 'button';
    handleHit.className = 'ruler-handle-hit';
    handleHit.setAttribute('role', 'slider');
    handleHit.setAttribute('aria-label', 'Target line on zoomed scale');
    handleHit.setAttribute('aria-valuemin', '0');
    handleHit.setAttribute('aria-valuemax', '40');
    handleHit.setAttribute('aria-valuenow', '0');
    handleHit.setAttribute('aria-valuetext', '');
    handleHit.hidden = true;

    const handleKnob = document.createElement('span');
    handleKnob.className = 'ruler-handle-knob';
    handleKnob.setAttribute('aria-hidden', 'true');
    const handleDot = document.createElement('span');
    handleDot.className = 'ruler-handle-dot';
    handleKnob.appendChild(handleDot);
    handleHit.appendChild(handleKnob);

    svgWrap.append(svg, handleHit);

    // Bottom tick labels (left, center C, right)
    const ticksRow = document.createElement('div');
    ticksRow.className = 'ruler-ticks-row';
    const tickMin = document.createElement('span');
    const tickCenter = document.createElement('span');
    tickCenter.className = 'tick-center';
    const tickMax = document.createElement('span');
    ticksRow.append(tickMin, tickCenter, tickMax);

    // Fixed output readout ("Would wrap <exact M> SPYB")
    const outputRow = document.createElement('div');
    outputRow.className = 'output-readout-row';
    const outputLabel = document.createElement('span');
    outputLabel.className = 'output-readout-label';
    outputLabel.textContent = 'Would wrap';
    const outputValue = document.createElement('span');
    outputValue.className = 'output-readout-value';
    outputValue.textContent = '—';
    outputRow.append(outputLabel, outputValue);

    const fallbackBox = document.createElement('div');
    fallbackBox.className = 'input-only-fallback';
    fallbackBox.hidden = true;
    const fallbackHint = document.createElement('p');
    fallbackHint.className = 'boundary-note';
    fallbackHint.textContent = 'Scale hidden for extreme amount. Exact atomic comparison remains active.';
    fallbackBox.appendChild(fallbackHint);

    root.append(topBar, svgWrap, ticksRow, fallbackBox, outputRow);
    this.mount.appendChild(root);

    this.rootEl = root;
    this.scaleTitleEl = scaleTitle;
    this.controlAnchorEl = anchor;
    this.controlLabelEl = label;
    this.inputEl = input;
    this.resetBtnEl = resetBtn;
    this.svgWrapEl = svgWrap;
    this.svgEl = svg;
    this.paperFillEl = paperFill;
    this.shortGapEl = shortGap;
    this.shortGapClipRectEl = shortGapClipRect;
    this.spareBarEl = spareBar;
    this.cutEdgeLineEl = cutEdgeLine;
    this.cutStemLineEl = cutStemLine;
    this.targetGroupEl = targetGroup;
    this.handleHitEl = handleHit;
    this.tickMinEl = tickMin;
    this.tickCenterEl = tickCenter;
    this.tickMaxEl = tickMax;
    this.outputValueEl = outputValue;
    this.fallbackBoxEl = fallbackBox;

    this.wireEvents();
  }

  private wireEvents(): void {
    const input = this.inputEl!;
    const resetBtn = this.resetBtnEl!;
    const svgWrap = this.svgWrapEl!;
    const svg = this.svgEl!;
    const handleHit = this.handleHitEl!;

    input.addEventListener('input', () => {
      this.handlingUserInput = true;
      try {
        this.callbacks.onInputEdit(input.value);
      } finally {
        this.handlingUserInput = false;
      }
    });

    input.addEventListener('blur', () => {
      this.callbacks.onInputCommit();
    });

    input.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.callbacks.onInputCommit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        this.callbacks.onUndo();
      }
    });

    resetBtn.addEventListener('click', () => {
      this.callbacks.onReset();
    });

    const pointerToValue = (clientX: number): bigint | null => {
      const scale = this.dragFrozenScale ?? this.currentScale;
      if (!scale || !scale.rulerEnabled) return null;
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0) return null;
      const ratio = (clientX - rect.left) / rect.width;
      return ratioToSnappedValue(ratio, scale);
    };

    const startPointerDrag = (event: PointerEvent) => {
      if (!this.isInteractive || !this.currentScale?.rulerEnabled) return;
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.preventDefault();
      this.isDragging = true;
      this.dragFrozenScale = this.currentScale;
      try {
        svgWrap.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failure in synthetic test environments
      }
      this.callbacks.onDragStart();
      const val = pointerToValue(event.clientX);
      if (val !== null) {
        this.callbacks.onDragMove(val);
      }
    };

    svgWrap.addEventListener('pointerdown', startPointerDrag);

    svgWrap.addEventListener('pointermove', (event: PointerEvent) => {
      if (!this.isDragging) return;
      const val = pointerToValue(event.clientX);
      if (val !== null) {
        this.callbacks.onDragMove(val);
      }
    });

    const finishDrag = (event: PointerEvent) => {
      if (!this.isDragging) return;
      this.isDragging = false;
      this.dragFrozenScale = null;
      try {
        if (svgWrap.hasPointerCapture(event.pointerId)) {
          svgWrap.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore
      }
      this.callbacks.onDragEnd();
    };

    svgWrap.addEventListener('pointerup', finishDrag);
    svgWrap.addEventListener('pointercancel', finishDrag);

    handleHit.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!this.isInteractive || !this.currentScale || this.currentTarget === null) return;
      const scale = this.currentScale;
      if (event.key === 'Escape') {
        event.preventDefault();
        this.callbacks.onUndo();
        return;
      }
      if (event.key === 'Home') {
        event.preventDefault();
        this.callbacks.onStep(scale.min);
        return;
      }
      if (event.key === 'End') {
        event.preventDefault();
        this.callbacks.onStep(scale.max);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        event.preventDefault();
        const delta = keyboardStepAmount(scale, event.shiftKey);
        const next = this.currentTarget > delta ? this.currentTarget - delta : 1n;
        this.callbacks.onStep(next);
        return;
      }
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = keyboardStepAmount(scale, event.shiftKey);
        this.callbacks.onStep(this.currentTarget + delta);
      }
    });
  }

  render(props: RulerRenderProps): void {
    if (!props.interactive && this.isDragging) {
      this.isDragging = false;
      this.dragFrozenScale = null;
    }

    const scale = this.isDragging && this.dragFrozenScale ? this.dragFrozenScale : props.scale;
    this.currentScale = scale;
    this.currentTarget = props.targetAtomic;
    this.currentBuySymbol = props.buySymbol;
    this.isInteractive = props.interactive;

    this.scaleTitleEl!.textContent = `${props.buySymbol} · zoomed scale`;
    this.controlLabelEl!.textContent = props.isSampleTarget ? 'Sample target' : 'Your target';

    // Always keep DOM input.value synchronized with authoritative state (including Escape/Reset/drag while focused, P0-1).
    // During live typing, editTargetText stores rawText so input.value === props.inputText and cursor position is preserved.
    const input = this.inputEl!;
    if (input.value !== props.inputText && !this.handlingUserInput) {
      input.value = props.inputText;
      if (document.activeElement === input) {
        try {
          input.setSelectionRange(props.inputText.length, props.inputText.length);
        } catch {
          // Ignore selection range error on disabled/unsupported inputs
        }
      }
    }
    const desiredCh = Math.max(8, Math.min(22, (props.inputText.length || 8) + 1));
    input.style.width = `${desiredCh}ch`;
    input.disabled = !props.interactive;
    input.setAttribute('aria-invalid', props.inputInvalid ? 'true' : 'false');
    input.setAttribute('aria-label', `Target ${props.buySymbol} amount`);

    this.resetBtnEl!.hidden = !props.interactive || props.isSampleTarget;

    if (props.outputM !== null) {
      this.outputValueEl!.textContent = `${formatUnitsExact(props.outputM)} ${props.buySymbol}`;
    } else {
      this.outputValueEl!.textContent = '—';
    }

    const showRuler = Boolean(scale && scale.rulerEnabled && props.outputM !== null);
    this.svgWrapEl!.hidden = !showRuler;
    const ticksRow = this.tickMinEl!.parentElement!;
    ticksRow.hidden = !showRuler;
    this.fallbackBoxEl!.hidden = props.outputM === null || showRuler;

    if (!showRuler || !scale || props.outputM === null) {
      this.controlAnchorEl!.style.transform = '';
      this.shortGapEl!.setAttribute('opacity', '0');
      this.spareBarEl!.setAttribute('opacity', '0');
      this.handleHitEl!.hidden = true;
      this.handleHitEl!.disabled = true;
      this.handleHitEl!.setAttribute('aria-valuenow', '0');
      this.handleHitEl!.setAttribute('aria-valuetext', '');
      return;
    }

    // Exact BigInt coordinates on 0..960 SVG strip (= x=240..1200 on 1440×900)
    const mRatio = valueToRatio(props.outputM, scale.min, scale.max);
    const mX = mRatio * STRIP_W;

    this.paperFillEl!.setAttribute('width', mX.toFixed(2));
    this.cutEdgeLineEl!.setAttribute('x1', mX.toFixed(2));
    this.cutEdgeLineEl!.setAttribute('x2', mX.toFixed(2));
    this.cutStemLineEl!.setAttribute('x1', mX.toFixed(2));
    this.cutStemLineEl!.setAttribute('x2', mX.toFixed(2));

    // Tick labels
    this.tickMinEl!.textContent = formatUnitsPadded(scale.min, 18, scale.tickFracDigits);
    this.tickCenterEl!.textContent = formatUnitsPadded(scale.centerC, 18, scale.tickFracDigits);
    this.tickMaxEl!.textContent = formatUnitsPadded(scale.max, 18, scale.tickFracDigits);

    // Ensure >=18px clearance between center tick label and true M stem
    const distFromCenterPx = Math.abs(mX - STRIP_W / 2);
    if (distFromCenterPx < 36) {
      this.tickCenterEl!.style.transform = mX >= STRIP_W / 2 ? 'translateX(-115%)' : 'translateX(15%)';
    } else {
      this.tickCenterEl!.style.transform = 'translateX(-50%)';
    }

    if (props.targetAtomic === null) {
      this.targetGroupEl!.style.opacity = '0.35';
      this.shortGapEl!.setAttribute('opacity', '0');
      this.spareBarEl!.setAttribute('opacity', '0');
      this.handleHitEl!.hidden = true;
      this.handleHitEl!.disabled = true;
      this.handleHitEl!.setAttribute('aria-valuenow', '0');
      this.handleHitEl!.setAttribute('aria-valuetext', '');
      return;
    }

    const tRatio = valueToRatio(props.targetAtomic, scale.min, scale.max);
    const tX = tRatio * STRIP_W;

    this.targetGroupEl!.style.opacity = props.interactive ? '1' : '0.45';
    this.targetGroupEl!.style.transform = `translateX(${tX.toFixed(2)}px)`;

    // Position fixed 48x48 CSS px HTML handle button exactly at the top of the target line
    const handle = this.handleHitEl!;
    handle.hidden = false;
    handle.disabled = !props.interactive;
    handle.style.left = `${(tRatio * 100).toFixed(4)}%`;
    handle.style.top = `${((STRIP_Y / SVG_H) * 100).toFixed(3)}%`;

    // Update slider accessibility attributes using tick index + human unit description
    const tickIndex = Math.round(tRatio * 40);
    handle.setAttribute('aria-valuenow', String(tickIndex));
    handle.setAttribute(
      'aria-valuetext',
      `${formatUnitsExact(props.targetAtomic)} ${this.currentBuySymbol}`,
    );

    // Position top editable target label cleanly over handle without colliding with "SPYB · zoomed scale"
    const topBarWidth = this.rootEl?.clientWidth ?? STRIP_W;
    const scaleTitleWidth = (this.scaleTitleEl?.offsetWidth ?? 135) + 18;
    const anchorWidth = this.controlAnchorEl?.offsetWidth ?? 210;
    const targetScreenX = tRatio * topBarWidth;
    const desiredLeft = Math.max(
      scaleTitleWidth,
      Math.min(topBarWidth - anchorWidth, targetScreenX - anchorWidth / 2),
    );
    const naturalLeft = topBarWidth - anchorWidth;
    const shiftX = desiredLeft - naturalLeft;
    this.controlAnchorEl!.style.transform = `translateX(${shiftX.toFixed(1)}px)`;

    // Gap / Headroom semantic highlights (cleared immediately when non-comparable / expired / invalid!)
    if (!props.comparable || props.verdict === null || props.verdict === 'exact') {
      this.shortGapEl!.setAttribute('opacity', '0');
      this.spareBarEl!.setAttribute('opacity', '0');
      return;
    }

    if (props.verdict === 'below' && tX > mX) {
      const gapW = Math.max(1, tX - mX);
      this.shortGapClipRectEl!.style.transform = `translateX(${mX.toFixed(2)}px) scaleX(${gapW.toFixed(2)})`;
      this.shortGapEl!.setAttribute('opacity', '1');
      this.spareBarEl!.setAttribute('opacity', '0');
    } else if (props.verdict === 'above' && mX > tX) {
      const spareW = Math.max(1, mX - tX);
      this.spareBarEl!.style.transform = `translateX(${tX.toFixed(2)}px) scaleX(${spareW.toFixed(2)})`;
      this.spareBarEl!.setAttribute('opacity', '1');
      this.shortGapEl!.setAttribute('opacity', '0');
    } else {
      this.shortGapEl!.setAttribute('opacity', '0');
      this.spareBarEl!.setAttribute('opacity', '0');
    }
  }
}
