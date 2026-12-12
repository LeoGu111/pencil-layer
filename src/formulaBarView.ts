/**
 * Formula mode & LaTeX conversion bar controller: buffers handwritten math strokes, runs offline
 * or Vision-LLM LaTeX recognition, shows the preview/edit/confirm bar, and hands off strokes to
 * the Gemini AI assistant.
 */
import type { EditorView } from "@codemirror/view";
import { Notice, finishRenderMath, loadMathJax, renderMath, setIcon } from "obsidian";
import type { AssistantLaunchOptions } from "./aiAssistant";
import { computedStyleOf, docOf, isDomNode, winOf } from "./dom";
import { BBox, bbox } from "./geometry";
import { VerticalBand, planMathBarTop, planMathInsertion } from "./mathBar";
import { formatLatexFormula, isBlockLatex, stripLatexDelimiters } from "./mathLatex";
import { recognizeMathStrokes, strokesToPngBase64 } from "./mathVision";
import { Point, Stroke, newId } from "./model";
import type { PencilSettings } from "./settings";
import type { XY } from "./shapes";
import type { InkStore } from "./store";
import { blockStylusTouch, onTap } from "./tap";
import { readMathInsertionLine } from "./tapToTypeView";

export interface PendingMath {
	path: string;
	strokeIds: string[];
	rawTex: string;
	midY: number;
	box: BBox;
}

export interface FormulaBarHost {
	readonly store: InkStore;
	getPath(): string | null;
	isDestroyed(): boolean;
	getSettings(): PencilSettings;
	placeStroke(s: Stroke): XY;
	shapeBoxOf(s: Stroke): BBox;
	refreshGeometry(): { width: number } | null;
	getSvgRect(): DOMRect;
	effectiveScaleX(): number;
	effectiveScaleY(): number;
	openAssistant?: (opts: AssistantLaunchOptions) => void;
}

export class FormulaBarController {
	private barEl: HTMLElement | null = null;
	private previewSeq = 0;
	private recognitionSeq = 0;
	private pendingMath: PendingMath | null = null;
	private buffer: string[] = [];
	private timer: number | null = null;

	constructor(
		private readonly view: EditorView,
		private readonly host: FormulaBarHost,
	) {}

	isUiTarget(target: EventTarget | null): boolean {
		return isDomNode(target, docOf(this.view)) && !!this.barEl && this.barEl.contains(target);
	}

	onScroll(): void {
		if (this.barEl?.isConnected) this.positionBar();
	}

	cancelTimer(): void {
		if (this.timer !== null) {
			winOf(this.view).clearTimeout(this.timer);
			this.timer = null;
		}
	}

	clearBuffer(): void {
		this.cancelTimer();
		this.buffer = [];
		if (!this.pendingMath) this.clearBar();
	}

	clearBar(): void {
		this.recognitionSeq++;
		this.previewSeq++;
		this.pendingMath = null;
		this.barEl?.remove();
		this.barEl = null;
	}

	refreshForSettings(settings: PencilSettings): void {
		if (this.buffer.length && (!settings.mathMode || settings.tool !== "pen")) this.clearBuffer();
	}

	recordPenStroke(strokeId: string): void {
		this.recognitionSeq++;
		this.pendingMath = null;
		this.buffer.push(strokeId);
		this.showBufferBar();
		this.armTimer();
	}

	reset(): void {
		this.cancelTimer();
		this.buffer = [];
		this.clearBar();
	}

	openGeminiForStrokes(strokes: readonly Stroke[], initialPrompt?: string): void {
		const path = this.host.getPath();
		if (!path || !this.host.openAssistant || strokes.length === 0) return;
		const overlayStrokes: Stroke[] = [];
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const s of strokes) {
			const [ox, top] = this.host.placeStroke(s);
			const pts = s.points.map((p): Point => [p[0] + ox, p[1] + top, p[2]]);
			const b = bbox(pts);
			if (!b) continue;
			minX = Math.min(minX, b.minX);
			minY = Math.min(minY, b.minY);
			maxX = Math.max(maxX, b.maxX);
			maxY = Math.max(maxY, b.maxY);
			overlayStrokes.push({ ...s, points: pts });
		}
		if (overlayStrokes.length === 0 || !Number.isFinite(minX)) return;
		const png = strokesToPngBase64(overlayStrokes, { minX, minY, maxX, maxY });
		const noteTitle = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
		const noteContext = this.view.state.doc.toString();
		this.host.openAssistant({
			noteTitle,
			noteContext,
			imageBase64Png: png,
			initialPrompt,
			insertAtCursor: (text) => {
				if (this.host.isDestroyed() || this.host.getPath() !== path) return false;
				const st = this.view.state;
				const head = st.selection.main.head;
				const prefix = head > 0 && st.doc.sliceString(head - 1, head) !== "\n" ? "\n\n" : "";
				const ins = `${prefix}${text}\n`;
				this.view.dispatch({
					changes: { from: head, insert: ins },
					selection: { anchor: head + ins.length },
					userEvent: "input",
				});
				return true;
			},
		});
	}

	async convertStrokesToLatex(strokes: readonly Stroke[]): Promise<boolean> {
		const path = this.host.getPath();
		if (!path || !this.host.store.isLoaded(path) || this.host.isDestroyed() || strokes.length === 0) return false;
		const overlayStrokes: Stroke[] = [];
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const s of strokes) {
			if (s.tool === "highlighter") continue;
			const [ox, top] = this.host.placeStroke(s);
			const pts = s.points.map((p): Point => [p[0] + ox, p[1] + top, p[2]]);
			const b = bbox(pts);
			if (!b) continue;
			minX = Math.min(minX, b.minX);
			minY = Math.min(minY, b.minY);
			maxX = Math.max(maxX, b.maxX);
			maxY = Math.max(maxY, b.maxY);
			overlayStrokes.push({ ...s, points: pts });
		}
		if (overlayStrokes.length === 0 || !Number.isFinite(minX)) return false;

		const settings = this.host.getSettings();
		const box: BBox = { minX, minY, maxX, maxY };
		const bar = this.ensureBar();
		if (bar) {
			bar.empty();
			const controls = bar.createDiv({ cls: "pl-math-controls" });
			controls.createSpan({ cls: "pl-math-pulse", attr: { "aria-hidden": "true" } });
			controls.createSpan({ cls: "pl-math-status", text: "Recognizing formula…" });
			this.positionBar();
		}
		const request = ++this.recognitionSeq;
		const { tex: rawTex, usedVision } = await recognizeMathStrokes(overlayStrokes, box, {
			provider: settings.mathProvider,
			apiKey: settings.mathApiKey,
			geminiApiKey: settings.geminiApiKey,
			geminiModel: settings.geminiModel,
		});
		if (request !== this.recognitionSeq || this.host.isDestroyed() || this.host.getPath() !== path || !this.host.store.isLoaded(path)) return false;
		if (!rawTex.trim()) {
			this.clearBar();
			new Notice("No formula recognized — use the lasso menu or set a Gemini API key for handwritten formulas.");
			return false;
		}
		this.showConfirmBar(
			{
				path,
				strokeIds: strokes.map((s) => s.id),
				rawTex,
				midY: (minY + maxY) / 2,
				box,
			},
			usedVision,
		);
		return true;
	}

	private ensureBar(): HTMLElement | null {
		const leaf = this.view.scrollDOM.closest?.<HTMLElement>(".workspace-leaf-content") ?? null;
		if (!leaf || typeof leaf.createDiv !== "function") return null;
		if (!this.barEl || !this.barEl.isConnected) {
			const bar = leaf.createDiv({ cls: "pl-math-bar" });
			bar.addEventListener("pointerdown", (e) => e.stopPropagation());
			blockStylusTouch(bar);
			this.barEl = bar;
		}
		return this.barEl;
	}

	private activeFormulaBox(): BBox | null {
		if (this.pendingMath) return this.pendingMath.box;
		const path = this.host.getPath();
		if (this.buffer.length === 0 || !path || !this.host.store.isLoaded(path)) return null;
		const ink = this.host.store.get(path);
		if (!ink) return null;
		const ids = new Set(this.buffer);
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const s of ink.strokes) {
			if (!ids.has(s.id)) continue;
			const [ox, top] = this.host.placeStroke(s);
			const b = this.host.shapeBoxOf(s);
			minX = Math.min(minX, b.minX + ox);
			minY = Math.min(minY, b.minY + top);
			maxX = Math.max(maxX, b.maxX + ox);
			maxY = Math.max(maxY, b.maxY + top);
		}
		return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
	}

	private positionBar(): void {
		const bar = this.barEl;
		if (!bar || !bar.isConnected) return;
		const leaf = bar.parentElement;
		if (!leaf) return;
		const header = leaf.querySelector<HTMLElement>(":scope > .view-header");
		const headerBottom = header && header.offsetHeight > 0 ? header.offsetTop + header.offsetHeight : 0;
		const leafRect = typeof leaf.getBoundingClientRect === "function" ? leaf.getBoundingClientRect() : null;
		let inlineTitle: VerticalBand | null = null;
		const titleEl = leaf.querySelector<HTMLElement>(".inline-title");
		if (titleEl && leafRect && typeof titleEl.getBoundingClientRect === "function") {
			const cs = computedStyleOf(titleEl);
			if (cs.display !== "none" && cs.visibility !== "hidden") {
				const tRect = titleEl.getBoundingClientRect();
				if (tRect.height > 0) {
					inlineTitle = { top: tRect.top - leafRect.top, bottom: tRect.bottom - leafRect.top };
				}
			}
		}
		let formulaRect: VerticalBand | null = null;
		const box = this.activeFormulaBox();
		if (box && leafRect) {
			const svgRect = this.host.getSvgRect();
			const sy = this.host.effectiveScaleY();
			if (svgRect.height > 0 || svgRect.top !== 0) {
				formulaRect = {
					top: svgRect.top + box.minY * sy - leafRect.top,
					bottom: svgRect.top + box.maxY * sy - leafRect.top,
				};
			}
		}
		const top = planMathBarTop({
			leafHeight: leaf.clientHeight || 0,
			barHeight: bar.offsetHeight || 48,
			headerBottom,
			inlineTitle,
			formulaRect,
		});
		bar.style.top = `${Math.round(top)}px`;
	}

	private showBufferBar(): void {
		const bar = this.ensureBar();
		if (!bar) return;
		bar.empty();
		const controls = bar.createDiv({ cls: "pl-math-controls" });
		const count = this.buffer.length;
		controls.createSpan({ cls: "pl-math-status", text: `Formula (${count} ${count === 1 ? "stroke" : "strokes"})` });
		const go = controls.createEl("button", { cls: "mod-cta pl-math-btn", attr: { "aria-label": "Convert to LaTeX" } });
		setIcon(go.createSpan({ cls: "pl-math-btn-icon" }), "sparkles");
		go.createSpan({ text: "Convert" });
		onTap(go, () => {
			this.cancelTimer();
			void this.flushBuffer();
		});
		const cancel = controls.createEl("button", { cls: "pl-math-btn pl-math-close", attr: { "aria-label": "Dismiss formula bar" } });
		setIcon(cancel.createSpan({ cls: "pl-math-btn-icon" }), "x");
		onTap(cancel, () => {
			this.clearBuffer();
			this.clearBar();
		});
		this.positionBar();
	}

	private updatePreview(previewEl: HTMLElement, rawTex: string): void {
		const tex = stripLatexDelimiters(rawTex);
		const seq = ++this.previewSeq;
		if (!tex) {
			previewEl.replaceChildren();
			previewEl.classList.add("is-empty");
			this.positionBar();
			return;
		}
		previewEl.classList.remove("is-empty");
		const display = isBlockLatex(tex, this.host.getSettings().mathDelimiters);
		const renderNow = () => {
			if (this.host.isDestroyed() || seq !== this.previewSeq || !previewEl.isConnected) return;
			try {
				if (typeof renderMath === "function") {
					const mathEl = renderMath(tex, display);
					previewEl.replaceChildren(mathEl);
					if (typeof finishRenderMath === "function") void finishRenderMath();
					this.positionBar();
					return;
				}
			} catch {
				/* Fall back to raw TeX while editing incomplete expressions. */
			}
			previewEl.setText(tex);
			this.positionBar();
		};
		if (typeof loadMathJax === "function") {
			void loadMathJax().then(renderNow, () => {
				if (!this.host.isDestroyed() && seq === this.previewSeq && previewEl.isConnected) {
					previewEl.setText(tex);
					this.positionBar();
				}
			});
		} else {
			renderNow();
		}
	}

	private showConfirmBar(pending: PendingMath, usedVision: boolean): void {
		const bar = this.ensureBar();
		if (!bar) {
			// Headless / test environment fallback: commit immediately.
			this.pendingMath = pending;
			this.commitPendingMath(pending.rawTex);
			return;
		}
		this.pendingMath = pending;
		bar.empty();
		const preview = bar.createDiv({ cls: "pl-math-preview", attr: { "aria-live": "polite" } });
		const controls = bar.createDiv({ cls: "pl-math-controls" });
		controls.createSpan({ cls: "pl-math-badge", text: usedVision ? "Gemini LaTeX" : "LaTeX" });
		const input = controls.createEl("input", {
			cls: "pl-math-input",
			type: "text",
			value: pending.rawTex,
			attr: { "aria-label": "Edit recognized LaTeX formula" },
		});
		this.updatePreview(preview, input.value);
		input.addEventListener("input", () => this.updatePreview(preview, input.value));
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				this.commitPendingMath(input.value);
			} else if (e.key === "Escape") {
				e.preventDefault();
				this.clearBar();
			}
		});
		const insertBtn = controls.createEl("button", { cls: "mod-cta pl-math-btn", text: "Insert" });
		onTap(insertBtn, () => this.commitPendingMath(input.value));
		if (this.host.openAssistant) {
			const geminiBtn = controls.createEl("button", { cls: "pl-math-btn", text: "Gemini" });
			onTap(geminiBtn, () => {
				if (this.pendingMath !== pending || this.host.getPath() !== pending.path || this.host.isDestroyed()) return;
				const ink = this.host.store.get(pending.path);
				const ids = new Set(pending.strokeIds);
				const src = (ink?.strokes ?? []).filter((s) => ids.has(s.id));
				if (src.length > 0) this.openGeminiForStrokes(src, "Convert this handwritten formula into clean Obsidian LaTeX ($...$ / $$...$$).");
			});
		}
		const cancelBtn = controls.createEl("button", { cls: "pl-math-btn", text: "Keep ink" });
		onTap(cancelBtn, () => this.clearBar());
		this.positionBar();
	}

	private commitPendingMath(rawTex: string): boolean {
		const pending = this.pendingMath;
		this.clearBar();
		const path = this.host.getPath();
		if (!pending || this.host.isDestroyed() || path !== pending.path || !this.host.store.isLoaded(pending.path)) return false;
		const settings = this.host.getSettings();
		const formatted = formatLatexFormula(rawTex, settings.mathDelimiters);
		if (!formatted) {
			new Notice("Empty formula — handwriting kept.");
			return false;
		}
		const ink = this.host.store.get(pending.path);
		const onCanvas = new Set((ink?.strokes ?? []).map((s) => s.id));
		const removeIds = pending.strokeIds.filter((id) => onCanvas.has(id));
		if (removeIds.length > 0) this.host.store.removeStrokes(pending.path, removeIds, newId());

		this.host.refreshGeometry();
		const doc = this.view.state.doc;
		const sy = this.view.scaleY || 1;
		const lineH = (this.view.defaultLineHeight || 24) / sy;
		const lastLine = readMathInsertionLine(this.view, doc.lines);
		const midY = pending.midY;
		const targetLineNum =
			midY <= lastLine.bottom + lineH * 0.4
				? doc.lineAt(this.view.lineBlockAtHeight(Math.max(0, midY) * sy).from).number
				: doc.lines;
		const lineAtY = targetLineNum === doc.lines ? lastLine : readMathInsertionLine(this.view, targetLineNum);
		const head = this.view.state.selection.main.head;
		const cursorLineNum = doc.lineAt(head).number;
		const cursorLine =
			cursorLineNum === lastLine.number
				? lastLine
				: cursorLineNum === lineAtY.number
					? lineAtY
					: readMathInsertionLine(this.view, cursorLineNum);
		const plan = planMathInsertion({
			formatted,
			docLength: doc.length,
			lineHeight: lineH,
			box: pending.box,
			lastLine,
			lineAtY,
			cursor: { head, line: cursorLine, hasFocus: !!this.view.hasFocus },
		});
		this.view.dispatch({
			changes: { from: plan.from, to: plan.from, insert: plan.insert },
			selection: { anchor: plan.anchor },
			userEvent: "input",
		});
		new Notice(`LaTeX inserted: ${formatted}`, 2500);
		return true;
	}

	private armTimer(): void {
		this.cancelTimer();
		const delay = this.host.getSettings().mathAutoDelayMs || 1600;
		this.timer = winOf(this.view).setTimeout(() => {
			this.timer = null;
			void this.flushBuffer();
		}, delay);
	}

	private async flushBuffer(): Promise<void> {
		const path = this.host.getPath();
		const ids = new Set(this.buffer);
		this.buffer = [];
		if (ids.size === 0 || !path || !this.host.store.isLoaded(path) || this.host.isDestroyed()) return;
		const ink = this.host.store.get(path);
		if (!ink) return;
		const strokes = ink.strokes.filter((s) => ids.has(s.id));
		if (strokes.length === 0) return;
		await this.convertStrokesToLatex(strokes);
	}
}
