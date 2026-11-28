/**
 * Page zoom controller for `InkView`: manages `.cm-sizer` / `.cm-content` CSS zoom, scroll-anchor
 * math, two-finger pinch-to-zoom, Ctrl/Cmd+Wheel zoom, the zoom spacer, and the floating `% · ↺`
 * reset badge.
 */
import type { EditorView } from "@codemirror/view";
import { computedStyleOf } from "./dom";
import { blockStylusTouch, onTap } from "./tap";
import {
	PinchActivation,
	ZOOM_MAX,
	ZOOM_MIN,
	ZOOM_STEP,
	clampZoom,
	distanceBetween,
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
	onZoomApplied(): void;
	onZoomNeedsRender(): void;
	hasPageGuide?: () => boolean;
}

export class ZoomController {
	private zoom = 1;
	private sizerEl: HTMLElement | null = null;
	private zoomBaseSizerWidth: number | null = null;
	private zoomBaseCentered = false;
	private lastZoomMarginLeft: number | null = null;
	private zoomSpacer: HTMLElement | null = null;
	private zoomBadge: HTMLElement | null = null;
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

	resetForNote(): void {
		this.pinch = null;
		if (this.zoom !== 1 || this.zoomBaseSizerWidth !== null || this.zoomSpacer || this.zoomBadge) {
			this.resetZoomDom();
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
		if (prev === 1 && target !== 1 && anchorEl && anchorEl.offsetWidth > 0) {
			this.zoomBaseSizerWidth = anchorEl.offsetWidth;
			this.zoomBaseCentered = sizer ? (sizer.offsetLeft || 0) > padL + 1 : false;
		} else if (target === 1) {
			this.zoomBaseSizerWidth = null;
			this.zoomBaseCentered = false;
		}
		this.zoom = target;
		this.applyZoomDom();
		if (target === 1 && prev !== 1) {
			sd.scrollLeft = 0;
		} else if (focalClient && prev > 0) {
			const ratio = target / prev;
			const afterRect = anchorEl.getBoundingClientRect();
			if ((beforeRect.width ?? 0) > 0 && (afterRect.width ?? 0) > 0) {
				const pf = prevFocalClient ?? focalClient;
				const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
				const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
				if (focalClient.x !== undefined) {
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
				if (focalClient.x !== undefined) {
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
		this.updateBadge();
		if (Math.abs(target - prev) > 1e-4) this.host.onZoomNeedsRender();
	}

	syncMargin(): void {
		if (this.zoom === 1) return;
		const sizer = this.sizerEl ?? this.zoomTargetEl();
		if (!sizer) return;
		const marginLeft = this.computeZoomMarginLeft(sizer);
		if (this.lastZoomMarginLeft !== null && Math.abs(marginLeft - this.lastZoomMarginLeft) < 0.5) return;
		this.lastZoomMarginLeft = marginLeft;
		sizer.setCssProps({ marginLeft: `${marginLeft}px` });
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
			if (e.cancelable) e.preventDefault();
			const dist = distanceBetween(direct[0], direct[1]);
			const mid = midpoint(direct[0], direct[1]);
			if (e.type === "touchstart" || !this.pinch) {
				this.pinch = {
					activation: new PinchActivation(dist, 0.03),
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
		this.resetZoomDom();
		this.zoomSpacer?.remove();
		this.zoomSpacer = null;
		this.zoomBadge?.remove();
		this.zoomBadge = null;
		this.pinch = null;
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

	private updateBadge(): void {
		if (Math.abs(this.zoom - 1) < 0.005) {
			this.zoomBadge?.remove();
			this.zoomBadge = null;
			return;
		}
		const leaf = this.view.scrollDOM.closest?.<HTMLElement>(".workspace-leaf-content") ?? null;
		if (!leaf || typeof leaf.createDiv !== "function") return;
		if (!this.zoomBadge || !this.zoomBadge.isConnected) {
			const b = leaf.createDiv({ cls: "pl-zoom-badge", attr: { role: "button", "aria-label": "Reset zoom to 100%" } });
			b.addEventListener("pointerdown", (e) => {
				e.preventDefault();
				e.stopPropagation();
			});
			blockStylusTouch(b);
			onTap(b, () => this.resetZoom());
			this.zoomBadge = b;
		}
		this.zoomBadge.setText(`${formatZoomPercent(this.zoom)} · ↺`);
	}
}
