/**
 * Interactive geometry guides controller (Straight Ruler / Lineal, 45° Set Square / Geodreieck,
 * and Compass / Zirkel): transform-based SVG rendering, differentiated ticks, counter-rotated
 * labels, readout pill with snap feedback, and 2-finger pinch/rotate physics.
 */
import type { EditorView } from "@codemirror/view";
import { docOf, isDomNode, svgEl } from "./dom";
import {
	GuideEdge,
	PX_PER_CM,
	PX_PER_MM,
	RULER_HALF_LENGTH,
	RULER_HALF_THICKNESS,
	normalizeDegrees,
	rulerGeometry,
	setSquareEdges,
	snapGuideAngle,
	twoFingerGuideTransform,
} from "./geometryGuide";
import type { PencilSettings } from "./settings";
import type { XY } from "./shapes";

export interface GeometryGuideHost {
	getSettings(): PencilSettings;
	updateSettings?(patch: Partial<PencilSettings>): void;
	hasActiveInput(): boolean;
	toOverlay(e: PointerEvent): XY;
	getGeo(): { top: number; width: number } | null;
	effectiveScaleY(): number;
}

type GuideKind = "none" | "ruler" | "setSquare" | "compass";

interface LabelItem {
	el: SVGTextElement;
	x: number;
	y: number;
}

const MOVE_ICON_PATH =
	"M 0 -7 L 0 7 M -7 0 L 7 0 M -2.5 -4.5 L 0 -7 L 2.5 -4.5 M -2.5 4.5 L 0 7 L 2.5 4.5 M -4.5 -2.5 L -7 0 L -4.5 2.5 M 4.5 -2.5 L 7 0 L 4.5 2.5";
const ROTATE_ICON_PATH = "M -4.5 -3.5 A 5.5 5.5 0 1 1 -5.5 1.5 M -5.5 -5.5 L -4.5 -2.5 L -1.5 -3.5";
const RADIUS_ICON_PATH = "M -6 0 L 6 0 M -3.5 -2.5 L -6 0 L -3.5 2.5 M 3.5 -2.5 L 6 0 L 3.5 2.5";
const RESET_ICON_PATH = "M -4.5 -2 A 5 5 0 1 1 -5 1.5 M -5 -4.5 L -4.5 -1.5 L -1.5 -2";
const CLOSE_ICON_PATH = "M -4.5 -4.5 L 4.5 4.5 M 4.5 -4.5 L -4.5 4.5";

function isMultipleOf15(deg: number): boolean {
	const norm = normalizeDegrees(deg);
	return Math.abs(norm - Math.round(norm / 15) * 15) < 0.5;
}

export class GeometryGuideController {
	readonly group: SVGGElement;
	private readonly bodyGroup: SVGGElement;
	private readonly outline: SVGPathElement;
	private readonly ticksMinor: SVGPathElement;
	private readonly ticksMid: SVGPathElement;
	private readonly ticksMajor: SVGPathElement;
	private readonly labels: SVGGElement;
	private readonly readoutGroup: SVGGElement;
	private readonly readoutPill: SVGRectElement;
	private readonly readoutText: SVGTextElement;
	private readonly snapBadgeGroup: SVGGElement;
	private readonly snapBadgePill: SVGRectElement;
	private readonly snapBadgeText: SVGTextElement;
	private readonly grip: SVGGElement;
	private readonly rotateGrip: SVGGElement;
	private readonly rotateIcon: SVGPathElement;
	private readonly resetBtn: SVGGElement;
	private readonly closeBtn: SVGGElement;

	private builtKey = "";
	private cmLabels: LabelItem[] = [];
	private readoutPos: XY = [0, 0];
	private snapBadgePos: XY = [0, -40];
	private snapActive = false;
	private snapLengthCm: number | undefined;

	private origin: XY | null = null;
	private drag:
		| { mode: "move"; id: number; offset: XY }
		| { mode: "rotate"; id: number; startAngle: number; startPointerAngle: number }
		| { mode: "radius"; id: number }
		| null = null;
	private readonly touches = new Map<number, XY>();
	private pinchStart: { origin: XY; angle: number; radius: number; a: XY; b: XY; idA: number; idB: number } | null = null;
	/** Transient angle/radius while rotating/resizing a guide; persisted once on pointer end. */
	private draft: { rulerAngle?: number; setSquareAngle?: number; compassRadius?: number } | null = null;

	constructor(
		private readonly view: EditorView,
		private readonly host: GeometryGuideHost,
	) {
		const doc = docOf(view);
		this.group = svgEl(doc, "g", "pl-guide-tool pl-hidden");
		this.bodyGroup = svgEl(doc, "g", "pl-guide-body");
		this.outline = svgEl(doc, "path", "pl-set-square");
		this.ticksMinor = svgEl(doc, "path", "pl-guide-ticks pl-guide-ticks-minor");
		this.ticksMid = svgEl(doc, "path", "pl-guide-ticks pl-guide-ticks-mid");
		this.ticksMajor = svgEl(doc, "path", "pl-guide-ticks pl-guide-ticks-major");
		this.labels = svgEl(doc, "g", "pl-guide-labels");

		this.readoutGroup = svgEl(doc, "g", "pl-guide-readout-group");
		this.readoutPill = svgEl(doc, "rect", "pl-guide-readout-pill");
		this.readoutPill.setAttribute("height", "22");
		this.readoutPill.setAttribute("rx", "11");
		this.readoutPill.setAttribute("y", "-11");
		this.readoutText = svgEl(doc, "text", "pl-guide-readout");
		this.readoutText.setAttribute("x", "0");
		this.readoutText.setAttribute("y", "0");
		this.readoutText.setAttribute("text-anchor", "middle");
		this.readoutText.setAttribute("dominant-baseline", "central");
		this.readoutGroup.append(this.readoutPill, this.readoutText);

		this.snapBadgeGroup = svgEl(doc, "g", "pl-guide-snap-badge pl-hidden");
		this.snapBadgePill = svgEl(doc, "rect", "pl-guide-readout-pill pl-guide-snap-pill");
		this.snapBadgePill.setAttribute("height", "22");
		this.snapBadgePill.setAttribute("rx", "11");
		this.snapBadgePill.setAttribute("x", "-32");
		this.snapBadgePill.setAttribute("y", "-11");
		this.snapBadgePill.setAttribute("width", "64");
		this.snapBadgeText = svgEl(doc, "text", "pl-guide-readout pl-guide-snap-text");
		this.snapBadgeText.setAttribute("x", "0");
		this.snapBadgeText.setAttribute("y", "0");
		this.snapBadgeText.setAttribute("text-anchor", "middle");
		this.snapBadgeText.setAttribute("dominant-baseline", "central");
		this.snapBadgeGroup.append(this.snapBadgePill, this.snapBadgeText);

		this.grip = svgEl(doc, "g", "pl-guide-grip");
		this.grip.setAttribute("aria-label", "Move guide");
		const gripHit = svgEl(doc, "circle", "pl-guide-hit");
		gripHit.setAttribute("r", "22");
		const gripCircle = svgEl(doc, "circle", "pl-set-square-grip");
		gripCircle.setAttribute("r", "14");
		const gripIcon = svgEl(doc, "path", "pl-guide-grip-icon");
		gripIcon.setAttribute("d", MOVE_ICON_PATH);
		this.grip.append(gripHit, gripCircle, gripIcon);

		this.rotateGrip = svgEl(doc, "g", "pl-guide-rotate-grip-wrap");
		this.rotateGrip.setAttribute("aria-label", "Rotate or resize guide");
		const rotHit = svgEl(doc, "circle", "pl-guide-hit");
		rotHit.setAttribute("r", "22");
		const rotCircle = svgEl(doc, "circle", "pl-guide-rotate-grip");
		rotCircle.setAttribute("r", "14");
		this.rotateIcon = svgEl(doc, "path", "pl-guide-rotate-icon");
		this.rotateIcon.setAttribute("d", ROTATE_ICON_PATH);
		this.rotateGrip.append(rotHit, rotCircle, this.rotateIcon);

		this.resetBtn = this.buildActionGroup(doc, "pl-guide-action pl-guide-reset", RESET_ICON_PATH);
		this.closeBtn = this.buildActionGroup(doc, "pl-guide-action pl-guide-close", CLOSE_ICON_PATH);

		for (const el of [this.outline, this.grip]) {
			el.addEventListener("pointerdown", this.onDown);
			el.addEventListener("pointermove", this.onMove);
			for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
				el.addEventListener(event, this.onEnd);
			}
		}
		this.rotateGrip.addEventListener("pointerdown", this.onRotateDown);
		this.rotateGrip.addEventListener("pointermove", this.onMove);
		for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
			this.rotateGrip.addEventListener(event, this.onEnd);
		}
		this.resetBtn.addEventListener("pointerdown", this.onResetDown);
		this.closeBtn.addEventListener("pointerdown", this.onCloseDown);

		this.bodyGroup.append(
			this.outline,
			this.ticksMinor,
			this.ticksMid,
			this.ticksMajor,
			this.labels,
			this.readoutGroup,
			this.snapBadgeGroup,
			this.grip,
			this.rotateGrip,
			this.resetBtn,
			this.closeBtn,
		);
		this.group.appendChild(this.bodyGroup);
	}

	private buildActionGroup(doc: Document, cls: string, iconPath: string): SVGGElement {
		const g = svgEl(doc, "g", cls);
		const hit = svgEl(doc, "circle", "pl-guide-hit");
		hit.setAttribute("r", "22");
		const bg = svgEl(doc, "circle", "pl-guide-action-bg");
		bg.setAttribute("r", "14");
		const icon = svgEl(doc, "path", "pl-guide-action-icon");
		icon.setAttribute("d", iconPath);
		g.append(hit, bg, icon);
		return g;
	}

	destroy(): void {
		this.draft = null;
		this.drag = null;
		this.pinchStart = null;
		this.touches.clear();
		this.setSnapPreview(false);
		for (const el of [this.outline, this.grip]) {
			el.removeEventListener("pointerdown", this.onDown);
			el.removeEventListener("pointermove", this.onMove);
			for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
				el.removeEventListener(event, this.onEnd);
			}
		}
		this.rotateGrip.removeEventListener("pointerdown", this.onRotateDown);
		this.rotateGrip.removeEventListener("pointermove", this.onMove);
		for (const event of ["pointerup", "pointercancel", "lostpointercapture"] as const) {
			this.rotateGrip.removeEventListener(event, this.onEnd);
		}
		this.resetBtn.removeEventListener("pointerdown", this.onResetDown);
		this.closeBtn.removeEventListener("pointerdown", this.onCloseDown);
	}

	getOrigin(): XY | null {
		return this.origin;
	}

	isManipulating(): boolean {
		return !!this.drag || !!this.pinchStart;
	}

	rulerAngle(settings: PencilSettings): number {
		return this.draft?.rulerAngle ?? settings.rulerAngle;
	}

	setSquareAngle(settings: PencilSettings): number {
		return this.draft?.setSquareAngle ?? settings.setSquareAngle;
	}

	compassRadius(settings: PencilSettings): number {
		return this.draft?.compassRadius ?? settings.compassRadius;
	}

	setSnapPreview(active: boolean, lengthCm?: number): void {
		this.snapActive = active;
		this.snapLengthCm = lengthCm;
		this.group.classList.toggle("is-snapping", active);
		this.outline.classList.toggle("is-snapping", active);
		this.syncSnapBadge();
	}

	private commitDraft(): void {
		const draft = this.draft;
		if (!draft) return;
		this.draft = null;
		this.host.updateSettings?.(draft);
	}

	syncOriginForSettings(geo: { top: number; width: number }, sy: number): void {
		const { ruler, setSquare, compass } = this.host.getSettings();
		if (!ruler && !setSquare && !compass) {
			this.origin = null;
			this.draft = null;
			this.drag = null;
			this.pinchStart = null;
			this.touches.clear();
			this.setSnapPreview(false);
			return;
		}
		if (!this.origin) {
			const scroller = this.view.scrollDOM;
			const visTop = Math.max(0, scroller.scrollTop / sy - geo.top);
			const visH = (scroller.clientHeight || 600) / sy;
			this.origin = [Math.max(120, geo.width / 2), visTop + Math.min(180, visH / 3)];
		}
	}

	guideEdges(): GuideEdge[] {
		const settings = this.host.getSettings();
		if (!this.origin) return [];
		if (settings.ruler) return rulerGeometry(this.origin, this.rulerAngle(settings), RULER_HALF_LENGTH, RULER_HALF_THICKNESS).edges;
		if (settings.setSquare) return setSquareEdges(this.origin, this.setSquareAngle(settings), this.halfSize());
		return [];
	}

	isUiTarget(target: EventTarget | null, pointerType?: string): boolean {
		if (
			target === this.grip ||
			target === this.rotateGrip ||
			target === this.resetBtn ||
			target === this.closeBtn
		) {
			return true;
		}
		if (target === this.outline) {
			return pointerType !== "pen";
		}
		if (isDomNode(target, docOf(this.view))) {
			if (
				this.grip.contains?.(target) ||
				this.rotateGrip.contains?.(target) ||
				this.resetBtn.contains?.(target) ||
				this.closeBtn.contains?.(target)
			) {
				return true;
			}
			if (this.group.contains?.(target)) return pointerType !== "pen";
		}
		return false;
	}

	render(hasPath: boolean): void {
		const origin = this.origin;
		const settings = this.host.getSettings();
		const activeKind: GuideKind = settings.compass ? "compass" : settings.ruler ? "ruler" : settings.setSquare ? "setSquare" : "none";
		const shown = hasPath && !!origin && activeKind !== "none";
		this.group.classList.toggle("pl-hidden", !shown);
		if (!shown || !origin) return;

		const radius = activeKind === "compass" ? this.compassRadius(settings) : 0;
		const half = activeKind === "setSquare" ? this.halfSize() : 0;
		const buildKey =
			activeKind === "compass"
				? `compass:${radius}`
				: activeKind === "setSquare"
					? `setSquare:${half}`
					: activeKind;
		if (buildKey !== this.builtKey) {
			this.builtKey = buildKey;
			this.buildGeometry(activeKind, radius, half);
		}

		const angle =
			activeKind === "ruler" ? this.rulerAngle(settings) : activeKind === "setSquare" ? this.setSquareAngle(settings) : 0;
		const norm = normalizeDegrees(angle);
		const flipped = activeKind !== "compass" && norm > 90 && norm < 270;

		this.bodyGroup.setAttribute(
			"transform",
			angle === 0 ? `translate(${origin[0].toFixed(1)} ${origin[1].toFixed(1)})` : `translate(${origin[0].toFixed(1)} ${origin[1].toFixed(1)}) rotate(${angle})`,
		);

		for (const item of this.cmLabels) {
			if (flipped) item.el.setAttribute("transform", `rotate(180 ${item.x.toFixed(1)} ${item.y.toFixed(1)})`);
			else item.el.removeAttribute("transform");
		}

		const readoutLabel = activeKind === "compass" ? `r = ${(radius / PX_PER_CM).toFixed(1)} cm` : `${Math.round(angle)}°`;
		this.readoutText.textContent = readoutLabel;
		const pillW = activeKind === "compass" ? 76 : 50;
		this.readoutPill.setAttribute("x", String(-pillW / 2));
		this.readoutPill.setAttribute("width", String(pillW));
		const snapped = activeKind !== "compass" && isMultipleOf15(angle);
		this.readoutGroup.classList.toggle("is-snapped", snapped);
		this.readoutPill.classList.toggle("is-snapped", snapped);
		this.readoutGroup.setAttribute(
			"transform",
			flipped
				? `translate(${this.readoutPos[0].toFixed(1)} ${this.readoutPos[1].toFixed(1)}) rotate(180)`
				: `translate(${this.readoutPos[0].toFixed(1)} ${this.readoutPos[1].toFixed(1)})`,
		);

		this.syncSnapBadge(flipped);
	}

	private syncSnapBadge(flipped = false): void {
		const show = this.snapActive && this.snapLengthCm !== undefined && Number.isFinite(this.snapLengthCm) && this.snapLengthCm > 0;
		this.snapBadgeGroup.classList.toggle("pl-hidden", !show);
		if (!show) return;
		this.snapBadgeText.textContent = `${this.snapLengthCm!.toFixed(1)} cm`;
		this.snapBadgeGroup.setAttribute(
			"transform",
			flipped
				? `translate(${this.snapBadgePos[0].toFixed(1)} ${this.snapBadgePos[1].toFixed(1)}) rotate(180)`
				: `translate(${this.snapBadgePos[0].toFixed(1)} ${this.snapBadgePos[1].toFixed(1)})`,
		);
	}

	private buildGeometry(kind: Exclude<GuideKind, "none">, compassR: number, setSquareHalf: number): void {
		const doc = docOf(this.view);
		this.labels.replaceChildren();
		this.cmLabels = [];

		if (kind === "compass") {
			this.outline.setAttribute(
				"d",
				`M ${-compassR} 0 a ${compassR} ${compassR} 0 0 1 ${2 * compassR} 0 a ${compassR} ${compassR} 0 0 1 ${-2 * compassR} 0 Z M 0 0 h ${compassR}`,
			);
			let minor = "";
			let mid = "";
			let major = "";
			for (let i = 0; i < 24; i++) {
				const a = (i * Math.PI) / 12;
				const len = i % 6 === 0 ? 10 : i % 3 === 0 ? 7 : 5;
				const seg = ` M ${(Math.cos(a) * (compassR - len)).toFixed(1)} ${(Math.sin(a) * (compassR - len)).toFixed(1)} L ${(Math.cos(a) * compassR).toFixed(1)} ${(Math.sin(a) * compassR).toFixed(1)}`;
				if (i % 6 === 0) major += seg;
				else if (i % 3 === 0) mid += seg;
				else minor += seg;
			}
			this.ticksMinor.setAttribute("d", minor);
			this.ticksMid.setAttribute("d", mid);
			this.ticksMajor.setAttribute("d", major);
			this.grip.setAttribute("transform", "translate(0 0)");
			this.rotateGrip.setAttribute("transform", `translate(${compassR} 0)`);
			this.rotateIcon.setAttribute("d", RADIUS_ICON_PATH);
			this.readoutPos = [0, -24];
			this.snapBadgePos = [0, -compassR - 22];
			this.resetBtn.setAttribute("aria-label", "Reset radius");
			this.resetBtn.setAttribute("transform", `translate(-26 ${-compassR - 20})`);
			this.closeBtn.setAttribute("aria-label", "Close compass");
			this.closeBtn.setAttribute("transform", `translate(26 ${-compassR - 20})`);
			return;
		}

		this.rotateIcon.setAttribute("d", ROTATE_ICON_PATH);

		if (kind === "ruler") {
			this.outline.setAttribute(
				"d",
				`M ${-RULER_HALF_LENGTH} ${-RULER_HALF_THICKNESS} H ${RULER_HALF_LENGTH} V ${RULER_HALF_THICKNESS} H ${-RULER_HALF_LENGTH} Z`,
			);
			const totalPx = RULER_HALF_LENGTH * 2 - 28;
			const totalMm = Math.floor(totalPx / PX_PER_MM);
			let minor = "";
			let mid = "";
			let major = "";
			for (let mm = 0; mm <= totalMm; mm++) {
				const lx = -RULER_HALF_LENGTH + 14 + mm * PX_PER_MM;
				const len = mm % 10 === 0 ? 13 : mm % 5 === 0 ? 9 : 5;
				const topSeg = ` M ${lx.toFixed(1)} ${-RULER_HALF_THICKNESS} L ${lx.toFixed(1)} ${(-RULER_HALF_THICKNESS + len).toFixed(1)}`;
				if (mm % 10 === 0) {
					major += topSeg;
					major += ` M ${lx.toFixed(1)} ${RULER_HALF_THICKNESS} L ${lx.toFixed(1)} ${RULER_HALF_THICKNESS - 8}`;
					const ly = -RULER_HALF_THICKNESS + 20;
					const num = svgEl(doc, "text", "pl-guide-cm");
					num.setAttribute("x", lx.toFixed(1));
					num.setAttribute("y", ly.toFixed(1));
					num.setAttribute("text-anchor", "middle");
					num.setAttribute("dominant-baseline", "central");
					num.textContent = String(mm / 10);
					this.labels.appendChild(num);
					this.cmLabels.push({ el: num, x: lx, y: ly });
				} else if (mm % 5 === 0) {
					mid += topSeg;
					mid += ` M ${lx.toFixed(1)} ${RULER_HALF_THICKNESS} L ${lx.toFixed(1)} ${RULER_HALF_THICKNESS - 4}`;
				} else {
					minor += topSeg;
				}
			}
			this.ticksMinor.setAttribute("d", minor);
			this.ticksMid.setAttribute("d", mid);
			this.ticksMajor.setAttribute("d", major);
			this.grip.setAttribute("transform", `translate(${-RULER_HALF_LENGTH + 26} 0)`);
			this.rotateGrip.setAttribute("transform", `translate(${RULER_HALF_LENGTH - 22} 0)`);
			this.readoutPos = [0, 6];
			this.snapBadgePos = [0, -RULER_HALF_THICKNESS - 18];
			this.resetBtn.setAttribute("aria-label", "Reset angle to 0°");
			this.resetBtn.setAttribute("transform", `translate(-52 ${RULER_HALF_THICKNESS + 20})`);
			this.closeBtn.setAttribute("aria-label", "Close ruler");
			this.closeBtn.setAttribute("transform", `translate(52 ${RULER_HALF_THICKNESS + 20})`);
			return;
		}

		// Set square (Geodreieck) in local coordinates: (-half, 0) -> (half, 0) -> (0, half)
		this.outline.setAttribute("d", `M ${-setSquareHalf} 0 L ${setSquareHalf} 0 L 0 ${setSquareHalf} Z`);
		const length = setSquareHalf * 2;
		const totalMm = Math.floor(length / PX_PER_MM);
		let minor = "";
		let mid = "";
		let major = "";
		for (let mm = 1; mm < totalMm; mm++) {
			const x = -setSquareHalf + mm * PX_PER_MM;
			const size = mm % 10 === 0 ? 12 : mm % 5 === 0 ? 8 : 4;
			const seg = ` M ${x.toFixed(1)} 0 v ${size}`;
			if (mm % 10 === 0) {
				major += seg;
				if (mm < totalMm - 3) {
					const ly = 20;
					const num = svgEl(doc, "text", "pl-guide-cm");
					num.setAttribute("x", x.toFixed(1));
					num.setAttribute("y", String(ly));
					num.setAttribute("text-anchor", "middle");
					num.setAttribute("dominant-baseline", "central");
					num.textContent = String(mm / 10);
					this.labels.appendChild(num);
					this.cmLabels.push({ el: num, x, y: ly });
				}
			} else if (mm % 5 === 0) {
				mid += seg;
			} else {
				minor += seg;
			}
		}
		this.ticksMinor.setAttribute("d", minor);
		this.ticksMid.setAttribute("d", mid);
		this.ticksMajor.setAttribute("d", major);
		const cy = setSquareHalf / 3;
		this.grip.setAttribute("transform", `translate(0 ${cy.toFixed(1)})`);
		this.rotateGrip.setAttribute("transform", `translate(${(setSquareHalf - 22).toFixed(1)} 12)`);
		this.readoutPos = [0, cy - 22];
		this.snapBadgePos = [0, -18];
		this.resetBtn.setAttribute("aria-label", "Reset set square to 0°");
		this.resetBtn.setAttribute("transform", `translate(-24 ${(setSquareHalf + 20).toFixed(1)})`);
		this.closeBtn.setAttribute("aria-label", "Close set square");
		this.closeBtn.setAttribute("transform", `translate(24 ${(setSquareHalf + 20).toFixed(1)})`);
	}

	private halfSize(): number {
		return Math.max(90, Math.min(180, (this.host.getGeo()?.width ?? 480) * 0.36));
	}

	private readonly onDown = (event: PointerEvent): void => {
		if (!this.origin || this.host.hasActiveInput() || (event.pointerType === "mouse" && event.button !== 0)) return;
		if (event.pointerType === "pen" && event.currentTarget === this.outline) return;
		event.preventDefault();
		event.stopPropagation();
		const [x, y] = this.host.toOverlay(event);
		const target = event.currentTarget as Element;
		try {
			target.setPointerCapture(event.pointerId);
		} catch {
			/* ignore */
		}
		this.touches.set(event.pointerId, [x, y]);
		if (this.touches.size === 2) {
			const entries = [...this.touches.entries()];
			const s = this.host.getSettings();
			const angle = s.ruler ? this.rulerAngle(s) : this.setSquareAngle(s);
			this.pinchStart = {
				origin: [...this.origin] as XY,
				angle,
				radius: this.compassRadius(s),
				idA: entries[0][0],
				a: entries[0][1],
				idB: entries[1][0],
				b: entries[1][1],
			};
			this.drag = null;
			return;
		}
		this.drag = { mode: "move", id: event.pointerId, offset: [this.origin[0] - x, this.origin[1] - y] };
	};

	private readonly onRotateDown = (event: PointerEvent): void => {
		if (!this.origin || this.host.hasActiveInput() || (event.pointerType === "mouse" && event.button !== 0)) return;
		event.preventDefault();
		event.stopPropagation();
		const [x, y] = this.host.toOverlay(event);
		try {
			this.rotateGrip.setPointerCapture(event.pointerId);
		} catch {
			/* ignore */
		}
		const s = this.host.getSettings();
		if (s.compass) {
			this.drag = { mode: "radius", id: event.pointerId };
			return;
		}
		const startPointerAngle = (Math.atan2(y - this.origin[1], x - this.origin[0]) * 180) / Math.PI;
		const startAngle = s.ruler ? this.rulerAngle(s) : this.setSquareAngle(s);
		this.drag = { mode: "rotate", id: event.pointerId, startAngle, startPointerAngle };
	};

	private readonly onMove = (event: PointerEvent): void => {
		if (!this.origin) return;
		const [x, y] = this.host.toOverlay(event);
		if (this.touches.has(event.pointerId)) {
			this.touches.set(event.pointerId, [x, y]);
		}
		if (this.pinchStart && this.touches.size >= 2) {
			const p = this.pinchStart;
			const curA = this.touches.get(p.idA);
			const curB = this.touches.get(p.idB);
			if (curA && curB) {
				event.preventDefault();
				event.stopPropagation();
				const tf = twoFingerGuideTransform(p.origin, p.angle, p.a, p.b, curA, curB, 3);
				this.origin = tf.origin;
				const s = this.host.getSettings();
				if (s.ruler) this.draft = { rulerAngle: tf.angle };
				else if (s.setSquare) this.draft = { setSquareAngle: tf.angle };
				else if (s.compass) {
					const nextR = Math.max(40, Math.min(200, Math.round(p.radius * tf.scaleRatio)));
					this.draft = { compassRadius: nextR };
				}
				this.render(true);
			}
			return;
		}
		const drag = this.drag;
		if (!drag || event.pointerId !== drag.id) return;
		event.preventDefault();
		event.stopPropagation();
		const s = this.host.getSettings();
		if (drag.mode === "move") {
			this.origin = [x + drag.offset[0], y + drag.offset[1]];
			this.render(true);
		} else if (drag.mode === "rotate") {
			const curAng = (Math.atan2(y - this.origin[1], x - this.origin[0]) * 180) / Math.PI;
			const nextAng = snapGuideAngle(drag.startAngle + (curAng - drag.startPointerAngle), 3);
			if (s.ruler) this.draft = { rulerAngle: nextAng };
			else if (s.setSquare) this.draft = { setSquareAngle: nextAng };
			this.render(true);
		} else if (drag.mode === "radius") {
			const nextR = Math.max(40, Math.min(200, Math.round(Math.hypot(x - this.origin[0], y - this.origin[1]))));
			this.draft = { compassRadius: nextR };
			this.render(true);
		}
	};

	private readonly onEnd = (event: PointerEvent): void => {
		const wasPinching = this.pinchStart !== null;
		const wasDragging = this.drag?.id === event.pointerId;
		this.touches.delete(event.pointerId);
		if (this.touches.size < 2) this.pinchStart = null;
		if (wasDragging) this.drag = null;
		if ((wasPinching && !this.pinchStart) || (wasDragging && !this.drag)) {
			this.commitDraft();
		}
	};

	private readonly onResetDown = (event: PointerEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		this.draft = null;
		const s = this.host.getSettings();
		if (s.ruler) this.host.updateSettings?.({ rulerAngle: 0 });
		else if (s.setSquare) this.host.updateSettings?.({ setSquareAngle: 0 });
		else if (s.compass) this.host.updateSettings?.({ compassRadius: 100 });
	};

	private readonly onCloseDown = (event: PointerEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		this.draft = null;
		this.drag = null;
		this.pinchStart = null;
		this.touches.clear();
		this.setSnapPreview(false);
		this.host.updateSettings?.({ ruler: false, setSquare: false, compass: false });
	};
}
