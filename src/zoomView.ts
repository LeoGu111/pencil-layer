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
	private zoomSpacer: HTMLElement | null = null;
	private zoomBadge: HTMLElement | null = null;
	private zoomPctEl: HTMLElement | null = null;
	private zoomBarEl: HTMLElement | null = null;
	private hudExpanded = false;
	private hudTimer: number | null = null;
	private lastPillTapAt = 0;
	private pinch: {
		activation: PinchActivation;
		startZoom: number;
		prevMid: { x: number; y: number };
		lastZoom: number;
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
		const focalY = r.top + (sd.clientHeight || 400) / 2;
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
		this.pinch = null;
		this.clearHudTimer();
		this.hudExpanded = false;
		if (this.zoom !== 1 || this.zoomBaseSizerWidth !== null || this.zoomSpacer || this.zoomBadge) {
			this.resetZoomDom();
			this.sizerEl?.classList.add("pl-zoom-host");
			this.updateSpacer(null);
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
		const sdCs = computedStyleOf(sd);
		const padL = parseFloat(sdCs.paddingLeft) || 0;
		const padR = parseFloat(sdCs.paddingRight) || 0;
		const innerWidth = sd.clientWidth - padL - padR;
		if (prev === 1 && target !== 1 && anchorEl && anchorEl.offsetWidth > 0) {
			this.zoomBaseSizerWidth = anchorEl.offsetWidth;
			this.zoomBaseCentered = !!sizer && ((sizer.offsetLeft || 0) > padL + 1 || Math.abs(innerWidth - sizer.offsetWidth) <= 1);
		} else if (target === 1) {
			this.zoomBaseSizerWidth = null;
			this.zoomBaseCentered = false;
		}
		this.zoom = target;
		this.applyZoomDom();
		const centerHorizontally = (target === 1 && prev !== 1) ||
			(this.zoomBaseCentered && this.zoomBaseSizerWidth !== null && this.zoomBaseSizerWidth * target <= innerWidth);
		if (centerHorizontally) {
			sd.scrollLeft = 0;
		}
		if (focalClient && prev > 0) {
			const ratio = target / prev;
			const afterRect = anchorEl.getBoundingClientRect();
			if ((beforeRect.width ?? 0) > 0 && (afterRect.width ?? 0) > 0) {
				const pf = prevFocalClient ?? focalClient;
				const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
				const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
				if (!centerHorizontally && focalClient.x !== undefined) {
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
				if (!centerHorizontally && focalClient.x !== undefined) {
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
		}
		this.host.onZoomApplied();
		this.centerPaper(true);
		this.updateBadge();
		if (Math.abs(target - prev) > 1e-4) this.host.onZoomNeedsRender();
	}

	syncMargin(): void {
		if (this.zoomBadge?.isConnected) this.positionBadge();
		if (this.zoom === 1) {
			this.centerPaper(false);
			return;
		}
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		if (!sizer) return;
		const marginLeft = this.computeZoomMarginLeft(sizer);
		if (this.lastZoomMarginLeft === null || Math.abs(marginLeft - this.lastZoomMarginLeft) >= 0.5) {
			this.lastZoomMarginLeft = marginLeft;
			sizer.setCssProps({ marginLeft: `${marginLeft}px` });
		}
		this.centerPaper(false);
	}

	/** Position text and ink together using the actual rendered outer paper borders. */
	private centerPaper(afterZoom: boolean): void {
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
		const moved = Math.abs(this.paperShift - shift) > 0.1;
		if (moved) {
			this.paperShift = shift;
			sizer.setCssProps({ "--pl-paper-shift": `${shift}px` });
		}
		// When wider than the viewport, start in the middle and allow manual panning to both edges.
		if (afterZoom || moved || scroll === 0 || this.paperCenterScroll !== scroll) sd.scrollLeft = scroll;
		this.paperCenterScroll = scroll;
	}

	private clearPaperPosition(): void {
		this.paperSpacer?.remove();
		this.paperSpacer = null;
		if (this.paperShift !== 0) this.sizerEl?.setCssProps({ "--pl-paper-shift": "" });
		this.paperShift = 0;
		this.paperCenterScroll = null;
	}

	private computeZoomMarginLeft(sizer: HTMLElement): number {
		const sd = this.view.scrollDOM;
		const sdCs = computedStyleOf(sd);
		const padL = parseFloat(sdCs.paddingLeft) || 0;
		const padR = parseFloat(sdCs.paddingRight) || 0;
		const baseWidth = this.zoomBaseSizerWidth ?? sizer.offsetWidth;
		return zoomedSizerMarginLeft({
			containerWidth: sd.clientWidth || 0,
			paddingLeft: padL,
			paddingRight: padR,
			baseWidth,
			zoom: this.zoom,
			centered: this.zoomBaseCentered,
		});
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
			this.zoomSpacer?.remove();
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
		const { width, height } = zoomSpacerSize({
			offsetLeft: target.offsetLeft || 0,
			offsetTop: target.offsetTop || 0,
			targetWidth: target.offsetWidth,
			targetHeight: target.offsetHeight,
			geoRight: geo ? (geo.left ?? 0) + geo.width : 0,
			geoBottom: geo ? (geo.top ?? 0) + geo.height : 0,
			paddingRight: padR,
			rightExtra,
			bottomExtra: 120,
			zoom: this.zoom,
		});
		this.zoomSpacer.style.width = `${width}px`;
		this.zoomSpacer.style.height = `${height}px`;
	}

	handleWheel(e: WheelEvent, isUiTarget: (t: EventTarget | null) => boolean): boolean {
		if (!e.ctrlKey && !e.metaKey) return false;
		if (isUiTarget(e.target)) return false;
		e.preventDefault();
		e.stopPropagation();
		this.setZoom(this.zoom * wheelZoomFactor(e.deltaY), { x: e.clientX, y: e.clientY });
		return true;
	}

	/** Handle two-finger pinch-to-zoom + focal-point pan; returns true if the touch event was consumed. */
	handleTouchPinch(e: TouchEvent, direct: readonly { x: number; y: number }[]): boolean {
		if (direct.length === 2) {
			const dist = distanceBetween(direct[0], direct[1]);
			const mid = midpoint(direct[0], direct[1]);
			if (e.type === "touchstart" || !this.pinch) {
				if (this.host.canStartPinch && e.touches.length >= 2) {
					if (!this.host.canStartPinch(e.touches[0], e.touches[1])) {
						this.pinch = null;
						return false;
					}
				}
				if (e.cancelable) e.preventDefault();
				this.pinch = {
					activation: new PinchActivation(dist, PINCH_DEADBAND),
					startZoom: this.zoom,
					prevMid: mid,
					lastZoom: this.zoom,
				};
			} else if (e.type === "touchmove") {
				if (e.cancelable) e.preventDefault();
				const ratio = this.pinch.activation.ratio(dist);
				const nextZoom = this.pinch.activation.active
					? pinchScale(this.pinch.startZoom, 1, ratio, ZOOM_MIN, ZOOM_MAX)
					: this.pinch.startZoom;
				this.setZoom(nextZoom, mid, this.pinch.prevMid);
				this.pinch.prevMid = mid;
				this.pinch.lastZoom = nextZoom;
			} else if (e.cancelable) {
				e.preventDefault();
			}
			return true;
		}
		if (this.pinch && (e.type === "touchend" || e.type === "touchcancel" || direct.length < 2)) {
			this.pinch = null;
		}
		return false;
	}

	resetPinch(): void {
		this.pinch = null;
	}

	isBadgeTarget(target: Node): boolean {
		return !!this.zoomBadge && this.zoomBadge.contains(target);
	}

	destroy(): void {
		this.clearHudTimer();
		this.hudExpanded = false;
		this.resetZoomDom();
		this.zoomSpacer?.remove();
		this.zoomSpacer = null;
		this.zoomBadge?.remove();
		this.zoomBadge = null;
		this.zoomPctEl = null;
		this.zoomBarEl = null;
		this.pinch = null;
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
		if (open) this.armHudTimer();
		this.positionBadge();
	}

	private applyZoomDom(): void {
		const z = this.zoom;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		const widthLock = z === 1 || !this.zoomBaseSizerWidth ? "" : `${this.zoomBaseSizerWidth}px`;
		if (sizer) {
			sizer.classList.add("pl-zoom-host");
			if (this.svg.parentElement !== sizer) {
				this.sizerEl = sizer;
				sizer.appendChild(this.svg);
			}
			sizer.classList.toggle("pl-zoom-target", z !== 1);
			if (z === 1) {
				this.lastZoomMarginLeft = null;
				sizer.setCssProps({
					"--pl-zoom-scale": "",
					"--pl-zoom-width": "",
					transform: "",
					width: "",
					minWidth: "",
					maxWidth: "",
					marginLeft: "",
				});
			} else {
				const marginLeft = this.computeZoomMarginLeft(sizer);
				this.lastZoomMarginLeft = marginLeft;
				sizer.setCssProps({
					"--pl-zoom-scale": String(z),
					"--pl-zoom-width": widthLock,
					transform: `scale(${z})`,
					width: widthLock,
					minWidth: widthLock,
					maxWidth: widthLock,
					marginLeft: `${marginLeft}px`,
				});
			}
			this.svg.setCssProps({ transform: "" });
		} else {
			this.lastZoomMarginLeft = null;
			const cd = this.view.contentDOM;
			cd.classList?.toggle("pl-zoom-target", z !== 1);
			cd.setCssProps?.({
				"--pl-zoom-scale": z === 1 ? "" : String(z),
				"--pl-zoom-width": widthLock,
				transform: z === 1 ? "" : `scale(${z})`,
				width: widthLock,
				minWidth: widthLock,
				maxWidth: widthLock,
			});
			this.svg.setCssProps({ transform: z === 1 ? "" : `scale(${z})` });
		}
		this.updateSpacer(this.host.getOverlayGeo());
	}

	private resetZoomDom(): void {
		this.clearPaperPosition();
		this.zoom = 1;
		this.zoomBaseSizerWidth = null;
		this.zoomBaseCentered = false;
		this.lastZoomMarginLeft = null;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		if (sizer) {
			sizer.classList.remove("pl-zoom-target", "pl-zoom-host");
			sizer.setCssProps({
				"--pl-zoom-scale": "",
				"--pl-zoom-width": "",
				transform: "",
				width: "",
				minWidth: "",
				maxWidth: "",
				marginLeft: "",
			});
		} else {
			const cd = this.view.contentDOM;
			cd.classList?.remove("pl-zoom-target");
			cd.setCssProps?.({
				"--pl-zoom-scale": "",
				"--pl-zoom-width": "",
				transform: "",
				width: "",
				minWidth: "",
				maxWidth: "",
			});
		}
		this.svg.setCssProps({ transform: "" });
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

	private updateBadge(): void {
		if (Math.abs(this.zoom - 1) < 0.005) {
			this.clearHudTimer();
			this.hudExpanded = false;
			this.zoomBadge?.remove();
			this.zoomBadge = null;
			this.zoomPctEl = null;
			this.zoomBarEl = null;
			return;
		}
		const leaf = this.view.scrollDOM.closest?.<HTMLElement>(".workspace-leaf-content") ?? null;
		if (!leaf || typeof leaf.createDiv !== "function") return;
		if (!this.zoomBadge || !this.zoomBadge.isConnected) {
			const b = leaf.createDiv({ cls: "pl-zoom-badge" });
			b.addEventListener("pointerdown", (e) => {
				e.preventDefault();
				e.stopPropagation();
			});
			blockStylusTouch(b);

			const pill = b.createEl("button", {
				cls: "pl-zoom-pill",
				attr: { type: "button", "aria-label": "Zoom controls (double-tap to reset to 100%)" },
			});
			this.zoomPctEl = pill.createSpan({ cls: "pl-zoom-pct" });
			setIcon(pill.createSpan({ cls: "pl-zoom-reset-icon" }), "rotate-ccw");
			onTap(pill, () => {
				const now = performance.now();
				if (now - this.lastPillTapAt <= DOUBLE_TAP_MS) {
					this.lastPillTapAt = 0;
					this.setHudExpanded(false);
					this.resetZoom();
					return;
				}
				this.lastPillTapAt = now;
				this.setHudExpanded(!this.hudExpanded);
			});

			const bar = b.createDiv({ cls: "pl-zoom-controls pl-hidden" });
			const addHudBtn = (text: string, label: string, run: () => void, autoCollapse = false) => {
				const btn = bar.createEl("button", {
					cls: "pl-zoom-hud-btn",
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
		this.positionBadge();
	}
}
