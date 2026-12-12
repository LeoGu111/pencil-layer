/**
 * Page zoom controller for `InkView`: manages `.cm-sizer` / `.cm-content` CSS zoom, scroll-anchor
 * math, two-finger pinch-to-zoom, Ctrl/Cmd+Wheel zoom, the zoom spacer, and the interactive frosted
 * Zoom HUD (`% · ↺` pill + expandable quick-action mini-bar).
 */
import type { EditorView } from "@codemirror/view";
import { setIcon } from "obsidian";
import { computedStyleOf, winOf } from "./dom";
import { blockStylusTouch, onTap } from "./tap";
import {
	PinchActivation,
	ZOOM_MAX,
	ZOOM_MIN,
	ZOOM_STEP,
	clampZoom,
	distanceBetween,
	fitPageZoom,
	formatZoomPercent,
	midpoint,
	pinchScale,
	scrollForZoomAnchor,
	wheelZoomFactor,
	zoomSpacerSize,
	zoomedSizerMarginLeft,
	zoomedSizerMarginRight,
} from "./zoom";

export interface ZoomSize {
	left?: number;
	top?: number;
	width: number;
	height: number;
}

export interface ZoomHost {
	getOverlayGeo(): ZoomSize | null;
	getPaperEdge?: () => SVGLineElement | null;
	onZoomApplied(): void;
	onZoomNeedsRender(): void;
	hasPageGuide?: () => boolean;
	getSheetWidth?: () => number | null;
	canStartPinch?: (t1: Touch, t2: Touch) => boolean;
}

const HUD_AUTO_COLLAPSE_MS = 3500;
const DOUBLE_TAP_MS = 320;
const PINCH_DEADBAND = 0.02;

export class ZoomController {
	private zoom = 1;
	private paperShift = 0;
	private paperSpacer: HTMLElement | null = null;
	private paperCenterScroll: number | null = null;
	private sizerEl: HTMLElement | null = null;
	private zoomBaseSizerWidth: number | null = null;
	private zoomBaseCentered = false;
	private lastZoomMarginLeft: number | null = null;
	private lastZoomMarginRight: number | null = null;
	private zoomSpacer: HTMLElement | null = null;
	private zoomBadge: HTMLElement | null = null;
	private zoomPctEl: HTMLElement | null = null;
	private zoomBarEl: HTMLElement | null = null;
	private hudExpanded = false;
	private hudTimer: number | null = null;
	private lastPillTapAt = -Infinity;
	private pinch: {
		activation: PinchActivation;
		baseZoom: number;
		docX: number;
		docY: number;
		hasAnchorRect: boolean;
		dirty: boolean;
	} | null = null;

	constructor(
		private readonly view: EditorView,
		private readonly svg: SVGSVGElement,
		private readonly host: ZoomHost,
	) {}

	/**
	 * Mount the overlay SVG inside `.cm-sizer` when available so text, ink, page guides, and rulers
	 * share one rigid CSS zoom transform and never drift during pinch-to-zoom.
	 */
	mountOverlay(): void {
		this.sizerEl = this.zoomTargetEl();
		if (this.sizerEl) {
			this.sizerEl.classList.add("pl-zoom-host");
			this.sizerEl.appendChild(this.svg);
		} else {
			this.view.scrollDOM.appendChild(this.svg);
		}
	}

	get sizer(): HTMLElement | null {
		return this.sizerEl;
	}

	getZoom(): number {
		return this.zoom;
	}

	zoomBy(factor: number): void {
		const sd = this.view.scrollDOM;
		const r = sd.getBoundingClientRect();
		const anchorEl = this.sizerEl ?? this.zoomTargetEl() ?? this.view.contentDOM;
		const aRect = anchorEl.getBoundingClientRect();
		const scrollLeft = sd.scrollLeft || 0;
		const focalY = r.top + (r.height || sd.clientHeight || 0) / 2;
		// Keep the page's left edge visible when zooming in from scrollLeft = 0 (or while the left edge
		// is still inside the viewport) so +/- commands never clip line starts off the left edge.
		const focalX = scrollLeft > 0 && aRect.left <= r.left ? r.left : undefined;
		this.setZoom(this.zoom * factor, { x: focalX, y: focalY });
	}

	zoomIn(): void {
		this.zoomBy(1 + ZOOM_STEP);
	}

	zoomOut(): void {
		this.zoomBy(1 / (1 + ZOOM_STEP));
	}

	resetZoom(): void {
		this.setZoom(1);
	}

	fitPage(sheetWidth?: number): void {
		const viewportW = this.view.scrollDOM.clientWidth || 0;
		const targetW = sheetWidth ?? this.host.getSheetWidth?.() ?? this.host.getOverlayGeo()?.width ?? 0;
		if (viewportW <= 0 || targetW <= 0) return;
		this.setZoom(fitPageZoom(viewportW, targetW));
	}

	resetForNote(): void {
		this.clearPaperPosition();
		this.pinch = null;
		this.clearHudTimer();
		this.hudExpanded = false;
		if (this.zoom !== 1 || this.zoomBaseSizerWidth !== null || this.zoomSpacer || this.zoomBadge) {
			this.resetZoomDom();
			this.updateBadge();
		}
	}

	setZoom(
		nextZoom: number,
		focalClient?: { x?: number; y?: number },
		prevFocalClient?: { x?: number; y?: number },
	): void {
		const target = clampZoom(nextZoom, ZOOM_MIN, ZOOM_MAX);
		const prev = this.zoom;
		const sd = this.view.scrollDOM;
		const sRect = sd.getBoundingClientRect();
		const oldScrollLeft = sd.scrollLeft;
		const oldScrollTop = sd.scrollTop;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		const anchorEl = sizer ?? this.view.contentDOM;
		const beforeRect = anchorEl.getBoundingClientRect();
		const resetHorizontal = !focalClient;
		focalClient ??= { y: sRect.top + (sRect.height || sd.clientHeight || 0) / 2 };
		this.zoom = target;
		this.applyZoomDom();
		const centeredHoriz = this.lastZoomMarginLeft !== null && this.lastZoomMarginLeft > 0.5;
		const ratio = target / prev;
		const afterRect = anchorEl.getBoundingClientRect();
		if ((beforeRect.width ?? 0) > 0 && (afterRect.width ?? 0) > 0) {
			const pf = prevFocalClient ?? focalClient;
			const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
			const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
			if (centeredHoriz) {
				sd.scrollLeft = 0;
			} else if (focalClient.x !== undefined) {
				const pfX = pf.x ?? focalClient.x;
				const curX = afterRect.left + (pfX - beforeRect.left) * ratio;
				sd.scrollLeft = Math.max(0, sd.scrollLeft + (curX - focalClient.x) / sdScaleX);
			}
			if (focalClient.y !== undefined) {
				const pfY = pf.y ?? focalClient.y;
				const curY = afterRect.top + (pfY - beforeRect.top) * ratio;
				sd.scrollTop = Math.max(0, sd.scrollTop + (curY - focalClient.y) / sdScaleY);
			}
		} else {
			if (centeredHoriz) {
				sd.scrollLeft = 0;
			} else if (focalClient.x !== undefined) {
				const fx0 = (prevFocalClient?.x ?? focalClient.x) - sRect.left;
				const fx1 = focalClient.x - sRect.left;
				sd.scrollLeft = scrollForZoomAnchor(oldScrollLeft, fx0, ratio, fx1);
			}
			if (focalClient.y !== undefined) {
				const fy0 = (prevFocalClient?.y ?? focalClient.y) - sRect.top;
				const fy1 = focalClient.y - sRect.top;
				sd.scrollTop = scrollForZoomAnchor(oldScrollTop, fy0, ratio, fy1);
			}
		}
		if (resetHorizontal) sd.scrollLeft = 0;
		this.host.onZoomApplied();
		this.centerPaper(true);
		this.updateBadge();
		if (Math.abs(target - prev) > 1e-4) this.host.onZoomNeedsRender();
	}

	syncMargin(): void {
		this.updateMargins();
		this.centerPaper();
	}

	/** Position text and ink together using the actual rendered outer paper borders. */
	private centerPaper(recenter = false): void {
		const sizer = this.sizerEl;
		if (!sizer) return;
		const edge = this.host.getPaperEdge?.()?.getBoundingClientRect();
		if (!edge || !(edge.width > 0)) {
			this.clearPaperPosition();
			return;
		}
		const sd = this.view.scrollDOM;
		const viewport = sd.getBoundingClientRect();
		if (!(viewport.width > 0 && sd.offsetWidth > 0 && sd.clientWidth > 0)) return;
		const scale = viewport.width / sd.offsetWidth;
		const width = edge.width / scale;
		const naturalLeft = (edge.left - viewport.left) / scale - sd.clientLeft + sd.scrollLeft - this.paperShift;
		const spare = sd.clientWidth - width;
		const shift = Math.max(0, spare / 2) - naturalLeft;
		const scroll = Math.max(0, -spare / 2);
		// SVG guide lines can extend beyond a short note without adding scrollable layout width.
		if (scroll > 0) {
			this.paperSpacer ??= sd.createDiv({ cls: "pl-zoom-spacer", attr: { "aria-hidden": "true" } });
			const requiredWidth = `${Math.ceil(width)}px`;
			if (this.paperSpacer.style.width !== requiredWidth) this.paperSpacer.style.width = requiredWidth;
		} else if (this.paperSpacer) {
			this.paperSpacer.remove();
			this.paperSpacer = null;
		}
		const previousShift = this.paperShift;
		const moved = Math.abs(this.paperShift - shift) > 0.1;
		if (moved) {
			this.paperShift = shift;
			sizer.setCssProps({ "--pl-paper-shift": `${shift}px` });
		}
		// When wider than the viewport, start in the middle and allow manual panning to both edges.
		if (recenter || scroll === 0 || this.paperCenterScroll === null) sd.scrollLeft = scroll;
		else if (moved) sd.scrollLeft += shift - previousShift;
		this.paperCenterScroll = scroll;
	}

	private clearPaperPosition(): void {
		this.paperSpacer?.remove();
		this.paperSpacer = null;
		if (this.paperShift !== 0) this.sizerEl?.setCssProps({ "--pl-paper-shift": "" });
		this.paperShift = 0;
		this.paperCenterScroll = null;
	}

	private updateMargins(): void {
		if (this.zoomBadge?.isConnected) this.positionBadge();
		if (this.zoom === 1) return;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		if (!sizer) return;
		const marginLeft = this.computeZoomMarginLeft(sizer);
		const marginRight = this.computeZoomMarginRight(sizer);
		const leftChanged = this.lastZoomMarginLeft === null || Math.abs(marginLeft - this.lastZoomMarginLeft) >= 0.5;
		const rightChanged = this.lastZoomMarginRight === null || Math.abs(marginRight - this.lastZoomMarginRight) >= 0.5;
		if (!leftChanged && !rightChanged) return;
		this.lastZoomMarginLeft = marginLeft;
		this.lastZoomMarginRight = marginRight;
		sizer.setCssProps({
			"--pl-zoom-margin-left": `${marginLeft}px`,
			"--pl-zoom-margin-right": marginRight !== 0 ? `${marginRight}px` : "",
		});
		if (marginLeft > 0.5 && this.view.scrollDOM.scrollLeft > 0) {
			this.view.scrollDOM.scrollLeft = 0;
		}
	}

	private computeZoomMarginLeft(sizer: HTMLElement): number {
		const sd = this.view.scrollDOM;
		const sdCs = computedStyleOf(sd);
		const padL = parseFloat(sdCs.paddingLeft) || 0;
		const padR = parseFloat(sdCs.paddingRight) || 0;
		const baseWidth = this.zoomBaseSizerWidth ?? sizer.offsetWidth;
		const centered = this.zoomBaseCentered || this.zoom < 1 || !!this.host.hasPageGuide?.();
		return zoomedSizerMarginLeft({
			containerWidth: sd.clientWidth || 0,
			paddingLeft: padL,
			paddingRight: padR,
			baseWidth,
			zoom: this.zoom,
			centered,
		});
	}

	private computeZoomMarginRight(sizer: HTMLElement): number {
		const baseWidth = this.zoomBaseSizerWidth ?? sizer.offsetWidth;
		return zoomedSizerMarginRight(baseWidth, this.zoom);
	}

	zoomTargetEl(): HTMLElement | null {
		const sd = this.view.scrollDOM;
		for (let el = this.view.contentDOM?.parentElement ?? null; el && el !== sd; el = el.parentElement) {
			if (el.classList?.contains("cm-sizer")) return el;
		}
		const children = sd.children ? Array.from(sd.children) : [];
		for (const c of children) {
			if (c.classList?.contains("cm-sizer")) return c as HTMLElement;
		}
		return null;
	}

	updateSpacer(geo: ZoomSize | null): void {
		const sd = this.view.scrollDOM;
		if (this.zoom === 1) {
			if (!this.zoomSpacer) return;
			(this.sizerEl ?? this.view.contentDOM).setCssProps({ "--pl-zoom-margin-bottom": "" });
			this.zoomSpacer.remove();
			this.zoomSpacer = null;
			return;
		}
		const target = this.sizerEl ?? this.zoomTargetEl() ?? (this.view.contentDOM.offsetWidth > 0 ? this.view.contentDOM : null);
		if (!target || typeof sd.createDiv !== "function") return;
		if (!this.zoomSpacer || !this.zoomSpacer.isConnected) {
			this.zoomSpacer = sd.createDiv({ cls: "pl-zoom-spacer", attr: { "aria-hidden": "true" } });
		}
		const sdCs = computedStyleOf(sd);
		const padR = parseFloat(sdCs.paddingRight) || 0;
		const rightExtra = this.host.hasPageGuide?.() ? 48 : 24;
		// The unscaled flex item otherwise leaves blank scrollable space below the page.
		const targetHeight = target.offsetHeight;
		target.setCssProps({ "--pl-zoom-margin-bottom": this.zoom < 1 ? `${targetHeight * (this.zoom - 1)}px` : "" });
		const { width, height } = zoomSpacerSize({
			offsetLeft: target.offsetLeft || 0,
			offsetTop: target.offsetTop || 0,
			targetWidth: target.offsetWidth,
			targetHeight,
			geoRight: geo ? (geo.left ?? 0) + geo.width : 0,
			geoBottom: geo ? (geo.top ?? 0) + geo.height : 0,
			paddingRight: padR,
			rightExtra,
			bottomExtra: 120,
			zoom: this.zoom,
		});
		const centeredOut = this.zoom < 1 && this.lastZoomMarginLeft !== null && this.lastZoomMarginLeft > 0.5;
		const finalW = centeredOut && sd.clientWidth > 0 ? Math.min(width, sd.clientWidth) : width;
		this.zoomSpacer.style.width = `${finalW}px`;
		this.zoomSpacer.style.height = `${height}px`;
	}

	handleWheel(e: WheelEvent, isUiTarget: (t: EventTarget | null) => boolean): boolean {
		if (!e.ctrlKey && !e.metaKey) return false;
		if (isUiTarget(e.target)) return false;
		e.preventDefault();
		e.stopPropagation();
		// WheelEvent reports pixels, lines or pages depending on the input device.
		const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.view.scrollDOM.clientHeight : 1;
		this.setZoom(this.zoom * wheelZoomFactor(e.deltaY * unit), { x: e.clientX, y: e.clientY });
		return true;
	}

	/** Handle two-finger pinch-to-zoom + focal-point pan; returns true if the touch event was consumed. */
	handleTouchPinch(e: TouchEvent, direct: readonly { x: number; y: number }[]): boolean {
		if (direct.length === 2 && e.type !== "touchcancel") {
			const dist = distanceBetween(direct[0], direct[1]);
			const mid = midpoint(direct[0], direct[1]);
			if (e.type === "touchstart") {
				if (this.host.canStartPinch && e.touches.length >= 2) {
					if (!this.host.canStartPinch(e.touches[0], e.touches[1])) {
						this.finishPinch();
						return false;
					}
				}
				if (e.cancelable) e.preventDefault();
				const sd = this.view.scrollDOM;
				const sRect = sd.getBoundingClientRect();
				const sizer = this.sizerEl ?? this.zoomTargetEl();
				const anchorEl = sizer ?? this.view.contentDOM;
				const aRect = anchorEl.getBoundingClientRect();
				const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
				const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
				const hasAnchorRect = (aRect.width ?? 0) > 0;
				const docX = hasAnchorRect
					? (mid.x - aRect.left) / (this.zoom * sdScaleX)
					: (sd.scrollLeft + (mid.x - sRect.left)) / this.zoom;
				const docY = hasAnchorRect
					? (mid.y - aRect.top) / (this.zoom * sdScaleY)
					: (sd.scrollTop + (mid.y - sRect.top)) / this.zoom;
				this.pinch = {
					activation: new PinchActivation(dist, PINCH_DEADBAND),
					baseZoom: this.zoom,
					docX,
					docY,
					hasAnchorRect,
					dirty: false,
				};
			} else if (!this.pinch) {
				return false;
			} else if (e.type === "touchmove") {
				if (e.cancelable) e.preventDefault();
				const ratio = this.pinch.activation.ratio(dist);
				const requested = this.pinch.baseZoom * ratio;
				const nextZoom = pinchScale(this.pinch.baseZoom, 1, ratio);
				// At a limit, reversing the fingers should change scale on the very next move.
				if (requested > ZOOM_MAX || requested < ZOOM_MIN) this.pinch.baseZoom = nextZoom / ratio;
				this.applyPinchFrame(nextZoom, mid);
			} else if (e.cancelable) {
				e.preventDefault();
			}
			return true;
		}
		this.finishPinch();
		return false;
	}

	get pinchZooming(): boolean {
		return this.pinch?.activation.active ?? false;
	}

	resetPinch(): void {
		this.finishPinch();
	}

	private applyPinchFrame(nextZoom: number, mid: { x: number; y: number }): void {
		const p = this.pinch;
		if (!p) return;
		const target = clampZoom(nextZoom, ZOOM_MIN, ZOOM_MAX);
		const prev = this.zoom;
		const sd = this.view.scrollDOM;
		const sRect = sd.getBoundingClientRect();
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		const anchorEl = sizer ?? this.view.contentDOM;
		if (target !== prev) {
			this.zoom = target;
			this.applyZoomDom();
			p.dirty = true;
			this.updateBadge(true);
		}
		const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
		const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
		const centeredHoriz = this.lastZoomMarginLeft !== null && this.lastZoomMarginLeft > 0.5;
		const afterRect = anchorEl.getBoundingClientRect();
		if (p.hasAnchorRect && (afterRect.width ?? 0) > 0) {
			const curX = afterRect.left + p.docX * target * sdScaleX;
			const curY = afterRect.top + p.docY * target * sdScaleY;
			sd.scrollLeft = centeredHoriz ? 0 : Math.max(0, sd.scrollLeft + (curX - mid.x) / sdScaleX);
			sd.scrollTop = Math.max(0, sd.scrollTop + (curY - mid.y) / sdScaleY);
		} else {
			sd.scrollLeft = centeredHoriz ? 0 : Math.max(0, p.docX * target - (mid.x - sRect.left));
			sd.scrollTop = Math.max(0, p.docY * target - (mid.y - sRect.top));
		}
	}

	private finishPinch(): void {
		const p = this.pinch;
		this.pinch = null;
		if (!p || !p.dirty) return;
		if (this.zoom === 1) {
			this.zoomBaseSizerWidth = null;
			this.zoomBaseCentered = false;
		}
		this.host.onZoomApplied();
		this.updateBadge();
		this.host.onZoomNeedsRender();
	}

	isBadgeTarget(target: Node): boolean {
		return !!this.zoomBadge && this.zoomBadge.contains(target);
	}

	destroy(): void {
		this.clearHudTimer();
		this.hudExpanded = false;
		this.pinch = null;
		this.resetZoomDom();
		this.sizerEl?.classList.remove("pl-zoom-host");
		this.zoomBadge?.remove();
		this.zoomBadge = null;
		this.zoomPctEl = null;
		this.zoomBarEl = null;
	}

	private clearHudTimer(): void {
		if (this.hudTimer !== null) {
			winOf(this.view).clearTimeout(this.hudTimer);
			this.hudTimer = null;
		}
	}

	private armHudTimer(): void {
		this.clearHudTimer();
		this.hudTimer = winOf(this.view).setTimeout(() => {
			this.hudTimer = null;
			this.setHudExpanded(false);
		}, HUD_AUTO_COLLAPSE_MS);
	}

	private setHudExpanded(open: boolean): void {
		this.hudExpanded = open;
		this.clearHudTimer();
		this.zoomBadge?.classList.toggle("is-expanded", open);
		this.zoomBarEl?.classList.toggle("pl-hidden", !open);
		this.zoomPctEl?.parentElement?.setAttribute("aria-expanded", String(open));
		if (open) this.armHudTimer();
		this.positionBadge();
	}

	private applyZoomDom(): void {
		const z = this.zoom;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		const target = sizer ?? this.view.contentDOM;
		if (z !== 1 && this.zoomBaseSizerWidth === null && target.offsetWidth > 0) {
			const sd = this.view.scrollDOM;
			const cs = computedStyleOf(sd);
			const padL = parseFloat(cs.paddingLeft) || 0;
			const innerWidth = sd.clientWidth - padL - (parseFloat(cs.paddingRight) || 0);
			this.zoomBaseSizerWidth = target.offsetWidth;
			this.zoomBaseCentered = !!sizer && (sizer.offsetLeft > padL + 1 || sizer.offsetWidth >= innerWidth - 2);
		} else if (z === 1 && !this.pinch) {
			this.zoomBaseSizerWidth = null;
			this.zoomBaseCentered = false;
		}
		if (sizer && this.svg.parentElement !== sizer) {
			this.sizerEl = sizer;
			sizer.classList.add("pl-zoom-host");
			sizer.appendChild(this.svg);
		}
		this.lastZoomMarginLeft = sizer && z !== 1 ? this.computeZoomMarginLeft(sizer) : null;
		this.lastZoomMarginRight = sizer && z !== 1 ? this.computeZoomMarginRight(sizer) : null;
		target.classList.toggle("pl-zoom-target", z !== 1);
		target.setCssProps({
			"--pl-zoom-scale": z === 1 ? "" : String(z),
			"--pl-zoom-width": z !== 1 && this.zoomBaseSizerWidth ? `${this.zoomBaseSizerWidth}px` : "",
			"--pl-zoom-margin-left": this.lastZoomMarginLeft === null ? "" : `${this.lastZoomMarginLeft}px`,
			"--pl-zoom-margin-right": this.lastZoomMarginRight ? `${this.lastZoomMarginRight}px` : "",
		});
		if (!sizer) this.svg.setCssProps({ transform: z === 1 ? "" : `scale(${z})` });
		this.updateSpacer(this.host.getOverlayGeo());
	}

	private resetZoomDom(): void {
		this.clearPaperPosition();
		this.zoom = 1;
		this.applyZoomDom();
	}

	private positionBadge(): void {
		const b = this.zoomBadge;
		if (!b || !b.isConnected) return;
		const leaf = b.parentElement;
		if (!leaf || !leaf.children) return;
		const children = Array.from(leaf.children);
		const findDirectChild = (cls: string): HTMLElement | null => {
			for (const c of children) {
				if (c.classList?.contains(cls)) return c as HTMLElement;
			}
			return null;
		};
		const header = findDirectChild("view-header");
		const headerBottom = header && header.offsetHeight > 0 ? header.offsetTop + header.offsetHeight : 0;
		let top = headerBottom > 0 ? headerBottom + 8 : 12;
		const mathBar = findDirectChild("pl-math-bar");
		if (mathBar && mathBar.isConnected && !mathBar.classList.contains("pl-hidden")) {
			const mTop = parseFloat(mathBar.style.top) || mathBar.offsetTop || 0;
			const mBottom = mTop + (mathBar.offsetHeight || 48);
			const leafW = leaf.clientWidth || 0;
			const mWidth = mathBar.offsetWidth || 320;
			const bWidth = b.offsetWidth || 104;
			const mathRight = leafW > 0 ? (leafW + mWidth) / 2 : Infinity;
			const badgeLeft = leafW > 0 ? leafW - 14 - bWidth : 0;
			if (leafW <= 0 || badgeLeft < mathRight + 8) {
				const bHeight = b.offsetHeight || 32;
				if (top < mBottom + 8 && top + bHeight + 8 > mTop) {
					top = mBottom + 8;
				}
			}
		}
		b.style.top = `${Math.round(top)}px`;
	}

	private updateBadge(skipPosition = false): void {
		if (Math.abs(this.zoom - 1) < 0.005) {
			this.clearHudTimer();
			this.lastPillTapAt = -Infinity;
			this.hudExpanded = false;
			this.zoomBadge?.remove();
			this.zoomBadge = null;
			this.zoomPctEl = null;
			this.zoomBarEl = null;
			return;
		}
		const leaf = this.view.scrollDOM.closest?.<HTMLElement>(".workspace-leaf-content") ?? null;
		if (!leaf || typeof leaf.createDiv !== "function") return;
		const created = !this.zoomBadge || !this.zoomBadge.isConnected;
		if (created) {
			const b = leaf.createDiv({ cls: "pl-zoom-badge" });
			b.addEventListener("pointerdown", (e) => {
				e.preventDefault();
				e.stopPropagation();
			});
			blockStylusTouch(b);

			const pill = b.createEl("button", {
				cls: "pl-zoom-pill",
				attr: { type: "button", "aria-expanded": "false", "aria-label": "Zoom controls (double-tap to reset to 100%)" },
			});
			this.zoomPctEl = pill.createSpan({ cls: "pl-zoom-pct" });
			setIcon(pill.createSpan({ cls: "pl-zoom-pill-icon" }), "rotate-ccw");
			onTap(pill, () => {
				const now = performance.now();
				if (now - this.lastPillTapAt <= DOUBLE_TAP_MS) {
					this.lastPillTapAt = -Infinity;
					this.setHudExpanded(false);
					this.resetZoom();
					return;
				}
				this.lastPillTapAt = now;
				this.setHudExpanded(!this.hudExpanded);
			});

			const bar = b.createDiv({ cls: "pl-zoom-bar pl-hidden" });
			const addHudBtn = (text: string, label: string, run: () => void, autoCollapse = false) => {
				const btn = bar.createEl("button", {
					cls: "pl-zoom-btn",
					text,
					attr: { type: "button", "aria-label": label },
				});
				onTap(btn, () => {
					run();
					if (autoCollapse) this.setHudExpanded(false);
					else if (this.hudExpanded) this.armHudTimer();
				});
			};
			addHudBtn("−", "Zoom out", () => this.zoomOut());
			addHudBtn("Fit", "Fit page width", () => this.fitPage());
			addHudBtn("100%", "Reset zoom to 100%", () => this.resetZoom(), true);
			addHudBtn("150%", "Zoom to 150%", () => this.setZoom(1.5));
			addHudBtn("+", "Zoom in", () => this.zoomIn());

			this.zoomBadge = b;
			this.zoomBarEl = bar;
		}
		this.zoomPctEl?.setText(formatZoomPercent(this.zoom));
		if (created || !skipPosition) this.positionBadge();
	}
}
