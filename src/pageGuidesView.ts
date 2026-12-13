/**
 * Editor page boundary guides (A4/A3/Letter), calibrated paper pattern templates, and dynamic
 * bottom canvas room controller.
 */
import type { EditorView } from "@codemirror/view";
import { docOf, svgEl } from "./dom";
import type { BBox } from "./geometry";
import type { InkFile, Stroke } from "./model";
import { buildPageGuideLayout, computeCanvasLayout, pageGuideMetrics, PageGuideFormat } from "./pageGuides";
import { PaperTemplate, paperPatternSpec } from "./paperTemplate";
import type { PencilSettings } from "./settings";

export interface PageGuideGeometry {
	left: number;
	width: number;
	height: number;
	guideStartY: number;
	guideRoomAbove: number;
}

const GUIDE_TOP_LABEL_CLEARANCE = 16;

function appendPaperPattern(
	doc: Document,
	group: SVGGElement,
	template: Exclude<PaperTemplate, "none">,
	x: number,
	y: number,
	width: number,
	height: number,
): void {
	if (width <= 0 || height <= 0) return;
	const spec = paperPatternSpec(template);
	const patId = `pl-paper-ed-${template}`;
	const defs = svgEl(doc, "defs");
	const pat = svgEl(doc, "pattern");
	pat.setAttribute("id", patId);
	pat.setAttribute("width", String(spec.width));
	pat.setAttribute("height", String(spec.height));
	pat.setAttribute("patternUnits", "userSpaceOnUse");

	if (spec.kind === "dots") {
		const dot = svgEl(doc, "circle", "pl-paper-dot");
		dot.setAttribute("cx", String(spec.width / 2));
		dot.setAttribute("cy", String(spec.height / 2));
		dot.setAttribute("r", String(spec.dotRadius ?? 1));
		pat.appendChild(dot);
	} else if (spec.kind === "grid") {
		const path = svgEl(doc, "path", "pl-paper-line");
		path.setAttribute("d", `M ${spec.width} 0 L 0 0 0 ${spec.height}`);
		path.setAttribute("fill", "none");
		pat.appendChild(path);
	} else {
		const path = svgEl(doc, "path", "pl-paper-line");
		path.setAttribute("d", `M 0 ${spec.height} H ${spec.width}`);
		path.setAttribute("fill", "none");
		pat.appendChild(path);
	}

	defs.appendChild(pat);
	group.appendChild(defs);

	const rect = svgEl(doc, "rect", "pl-paper-pattern");
	rect.setAttribute("x", String(x));
	rect.setAttribute("y", String(y));
	rect.setAttribute("width", String(width));
	rect.setAttribute("height", String(height));
	rect.setAttribute("fill", `url(#${patId})`);
	group.appendChild(rect);
}

export class PageGuidesController {
	readonly group: SVGGElement;
	paperTopEdge: SVGLineElement | null = null;
	private pageGuideKey = "";
	pageCount = 1;
	private lastBottomPad = -1;

	constructor(private readonly view: EditorView) {
		this.group = svgEl(docOf(view), "g", "pl-guides");
	}

	resetForNote(): void {
		this.pageCount = 1;
		this.lastBottomPad = -1;
		this.pageGuideKey = "";
	}

	/**
	 * Ensure `.cm-content` has scrollable room below the document when ink is active without
	 * imposing an unconditional `120vh !important` height on all Markdown notes. Return the
	 * minimum sheet count for the current text, drawing spaces, strokes and text boxes.
	 */
	syncCanvasRoom(
		ink: InkFile | undefined,
		settings: PencilSettings,
		hasPath: boolean,
		placeY: (s: Stroke) => number,
		boxOf: (s: Stroke) => BBox,
		guideStartY = 0,
		textBottom = 0,
	): number | undefined {
		const cd = this.view.contentDOM;
		if (!cd || !cd.style) return;
		if (!hasPath || !settings.inkVisible) {
			if (this.lastBottomPad !== -1 || cd.classList?.contains("pl-canvas-room")) {
				this.lastBottomPad = -1;
				this.clearCanvasRoomDom(cd);
			}
			return;
		}
		const sd = this.view.scrollDOM;
		let lowestInkY = textBottom;
		if (ink && ink.strokes.length > 0) {
			for (const st of ink.strokes) {
				if (st.text) continue;
				const top = placeY(st);
				const b = boxOf(st);
				if (top + b.maxY > lowestInkY) lowestInkY = top + b.maxY;
			}
		}
		const padding = this.view.documentPadding;
		const docH = Math.max(0, ((this.view.contentHeight ?? 0) - (padding?.top ?? 0) - (padding?.bottom ?? 0)) / (this.view.scaleY || 1) - guideStartY);
		const viewportHeight = sd.clientHeight || 900;
		const { pad, pageCount, contentPages } = computeCanvasLayout({
			format: settings.pageGuide,
			docHeight: docH,
			viewportHeight,
			lowestInkY: lowestInkY - guideStartY,
			extraPages: ink?.pageCount ?? 1,
		});
		this.pageCount = pageCount;
		if (pad !== this.lastBottomPad) {
			this.lastBottomPad = pad;
			cd.classList?.add("pl-canvas-room");
			if (typeof cd.setCssProps === "function") {
				cd.setCssProps({ "--pl-canvas-pad-bottom": `${pad}px` });
			} else {
				cd.style.paddingBottom = `${pad}px`;
			}
		}
		return contentPages;
	}

	render(
		fmt: PageGuideFormat,
		geo: PageGuideGeometry,
		effectiveScaleX = 1,
		paperTemplate: PaperTemplate = "none",
	): void {
		const sd = this.view.scrollDOM;
		const doc = docOf(this.view);
		const sRect = typeof sd.getBoundingClientRect === "function" ? sd.getBoundingClientRect() : null;
		const sdScaleX = sd.offsetWidth > 0 && sRect && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
		const sx = effectiveScaleX || 1;
		const visW = Math.round(sd.clientWidth > 0 ? (sd.clientWidth * sdScaleX) / sx : geo.width);
		const leftMargin = Math.max(0, Math.round(geo.left));
		const startKey = Math.round(geo.guideStartY);
		const labelAbove = geo.guideRoomAbove >= GUIDE_TOP_LABEL_CLEARANCE;
		const key = `${this.pageCount}:${fmt}:${paperTemplate}:${Math.round(geo.width)}x${Math.round(geo.height)}:${visW}:${leftMargin}:${startKey}:${labelAbove ? 1 : 0}`;
		if (key === this.pageGuideKey) return;
		this.pageGuideKey = key;
		this.group.replaceChildren();
		this.paperTopEdge = null;
		const layout = buildPageGuideLayout(fmt, geo.width, geo.guideStartY + this.pageCount * (pageGuideMetrics(fmt)?.height ?? 0), Math.max(200, visW - leftMargin), geo.guideStartY);

		if (paperTemplate !== "none") {
			const patX = layout ? layout.paperLeftX : 0;
			const patY = layout ? layout.startY : Math.min(0, geo.guideStartY);
			const patW = layout ? layout.paperRightX - layout.paperLeftX : geo.width;
			const patH = layout ? layout.totalHeight : Math.max(0, geo.height - patY);
			appendPaperPattern(doc, this.group, paperTemplate, patX, patY, patW, patH);
		}

		if (!layout) return;
		const startY = layout.startY;
		const endY = layout.endY;
		const totalH = layout.totalHeight;
		const sheetW = layout.sheetWidth;
		const paperLeft = layout.paperLeftX;
		const paperRight = layout.paperRightX;

		// Subtle shading OUTSIDE the physical paper (beyond the 1 cm print margins).
		const leftOuterW = leftMargin + paperLeft;
		if (leftOuterW > 4) {
			const leftShade = svgEl(doc, "rect", "pl-guide-overflow");
			leftShade.setAttribute("x", String(-leftMargin));
			leftShade.setAttribute("y", String(startY));
			leftShade.setAttribute("width", String(leftOuterW));
			leftShade.setAttribute("height", String(totalH));
			this.group.appendChild(leftShade);
		}
		const rightShadeW = Math.max(geo.width - paperRight, visW - leftMargin - paperRight);
		if (rightShadeW > 2) {
			const shade = svgEl(doc, "rect", "pl-guide-overflow");
			shade.setAttribute("x", String(paperRight));
			shade.setAttribute("y", String(startY));
			shade.setAttribute("width", String(rightShadeW));
			shade.setAttribute("height", String(totalH));
			this.group.appendChild(shade);
		}

		const addLine = (cls: string, x1: number, y1: number, x2: number, y2: number) => {
			const l = svgEl(doc, "line", cls);
			l.setAttribute("x1", String(x1));
			l.setAttribute("y1", String(y1));
			l.setAttribute("x2", String(x2));
			l.setAttribute("y2", String(y2));
			this.group.appendChild(l);
			return l;
		};
		// Outer paper borders (exact DIN A4 = 21 cm, A3 = 29.7 cm, etc.)
		addLine("pl-guide-line pl-guide-paper", paperLeft, startY, paperLeft, endY);
		addLine("pl-guide-line pl-guide-paper", paperRight, startY, paperRight, endY);
		this.paperTopEdge = addLine("pl-guide-line pl-guide-paper", paperLeft, startY, paperRight, startY);
		addLine("pl-guide-line pl-guide-paper", paperLeft, endY, paperRight, endY);
		// Subtle inner print margin lines (1 cm inside left & right edges)
		addLine("pl-guide-line pl-guide-print-margin", 0, startY, 0, endY);
		addLine("pl-guide-line pl-guide-print-margin", sheetW, startY, sheetW, endY);

		const topLabel = svgEl(doc, "text", "pl-guide-label");
		if (labelAbove) {
			topLabel.setAttribute("x", "8");
			topLabel.setAttribute("y", String(startY - 6));
		} else {
			topLabel.setAttribute("x", String(layout.labelRightX));
			topLabel.setAttribute("y", String(startY + 14));
			topLabel.setAttribute("text-anchor", "end");
		}
		topLabel.textContent = `${layout.metrics.label} · Page 1`;
		this.group.appendChild(topLabel);

		layout.horizontalBreaks.forEach((y, idx) => {
			addLine("pl-guide-line pl-guide-break", paperLeft, y, paperRight, y);

			const nextLabel = svgEl(doc, "text", "pl-guide-label");
			nextLabel.setAttribute("x", "8");
			nextLabel.setAttribute("y", String(y + 15));
			nextLabel.textContent = `${layout.metrics.label} · Page ${idx + 2}`;
			this.group.appendChild(nextLabel);
		});
	}

	destroy(): void {
		const cd = this.view.contentDOM;
		if (cd) this.clearCanvasRoomDom(cd);
	}

	private clearCanvasRoomDom(cd: HTMLElement): void {
		cd.classList?.remove("pl-canvas-room");
		if (typeof cd.setCssProps === "function") {
			cd.setCssProps({ "--pl-canvas-pad-bottom": "" });
		}
		if (cd.style) cd.style.paddingBottom = "";
	}
}
