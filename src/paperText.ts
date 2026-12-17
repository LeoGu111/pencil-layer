import { svgEl } from "./dom";
import { newId, PaperTextBox } from "./model";

export const BOX_WIDTH = 228;
const FONT = "15px monospace";
const INSET = 5;
const ROW_HEIGHT = 22;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

interface TextLayout {
	rows: string[];
	height: number;
}

const textLayouts = new WeakMap<Document, {
	measure: (text: string) => number;
	boxes: WeakMap<Pick<PaperTextBox, "value">, TextLayout>;
}>();

function layoutBox(doc: Document, box: Pick<PaperTextBox, "value">): TextLayout {
	let layout = textLayouts.get(doc);
	if (!layout) {
		const ctx = doc.createElement?.("canvas").getContext("2d");
		if (ctx) ctx.font = FONT;
		layout = {
			measure: ctx ? text => ctx.measureText(text).width : text => Array.from(text).length * 9,
			boxes: new WeakMap(),
		};
		textLayouts.set(doc, layout);
	}
	const cached = layout.boxes.get(box);
	if (cached) return cached;

	const rows: string[] = [];
	for (const line of box.value.split("\n")) {
		const text = line.replace(/\t/g, "    ");
		const glyphs = segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text);
		let row = "";
		for (const glyph of glyphs) {
			const next = row + glyph;
			if (row && layout.measure(next) > BOX_WIDTH - 2 * INSET) {
				rows.push(row);
				row = glyph;
			} else {
				row = next;
			}
		}
		rows.push(row);
	}
	const result = { rows, height: rows.length * ROW_HEIGHT + 8 };
	layout.boxes.set(box, result);
	return result;
}

export function boxHeight(doc: Document, box: PaperTextBox): number {
	return layoutBox(doc, box).height;
}

export function renderBox(doc: Document, box: PaperTextBox, top: number): SVGGElement {
	const group = svgEl(doc, "g", "pl-paper-text");
	group.setAttribute("data-box-id", box.id);
	group.setAttribute("transform", `translate(${box.x} ${top})`);
	const hit = svgEl(doc, "rect");
	hit.setAttribute("width", String(BOX_WIDTH));
	const { height, rows } = layoutBox(doc, box);
	hit.setAttribute("height", String(height));
	hit.setAttribute("fill", "transparent");
	group.appendChild(hit);
	rows.forEach((row, i) => {
		const text = svgEl(doc, "text");
		text.setAttribute("font-family", "monospace");
		text.setAttribute("font-size", "15");
		text.setAttribute("xml:space", "preserve");
		text.setAttribute("x", String(INSET));
		text.setAttribute("y", String(20 + i * ROW_HEIGHT));
		text.textContent = row;
		group.appendChild(text);
	});
	return group;
}

/** Keep the editing row above the software keyboard without moving the saved box or paper. */
function followKeyboard(field: HTMLTextAreaElement, scroller: HTMLElement): () => void {
	const doc = field.ownerDocument;
	const win = doc.defaultView!;
	const viewport = win.visualViewport;
	// At the end of the last sheet, supply scroll range outside the scaled page.
	const spacer = doc.createElement("div");
	spacer.className = "pl-zoom-spacer pl-keyboard-spacer";
	spacer.setAttribute("aria-hidden", "true");
	scroller.appendChild(spacer);
	let frame = 0;
	const reveal = () => {
		frame = 0;
		if (doc.activeElement !== field) return;
		const pane = scroller.getBoundingClientRect();
		const top = Math.max(pane.top, viewport?.offsetTop ?? 0) + 12;
		const bottom = Math.min(pane.bottom, viewport ? viewport.offsetTop + viewport.height : win.innerHeight) - 24;
		if (bottom <= top || !pane.height) return;
		const rect = field.getBoundingClientRect();
		let start = rect.top;
		let end = rect.bottom;
		if (rect.height > bottom - top) {
			const prefix = field.value.slice(0, field.selectionEnd);
			const row = layoutBox(doc, { value: prefix }).rows.length - 1;
			const scale = rect.height / field.offsetHeight;
			start += (4 + row * ROW_HEIGHT - field.scrollTop) * scale;
			end = start + ROW_HEIGHT * scale;
		}
		const delta = end > bottom ? end - bottom : Math.min(0, start - top);
		const target = scroller.scrollTop + delta * scroller.offsetHeight / pane.height;
		spacer.style.height = Math.ceil(target + scroller.clientHeight) + "px";
		if (Math.abs(delta) > 0.5) scroller.scrollTop = target;
	};
	const schedule = () => { if (!frame) frame = win.requestAnimationFrame(reveal); };
	const observer = new win.ResizeObserver(schedule);
	observer.observe(scroller);
	observer.observe(field);
	viewport?.addEventListener("resize", schedule);
	viewport?.addEventListener("scroll", schedule);
	field.addEventListener("input", schedule);
	field.addEventListener("selectionchange", schedule);
	schedule();
	return () => {
		observer.disconnect();
		viewport?.removeEventListener("resize", schedule);
		viewport?.removeEventListener("scroll", schedule);
		field.removeEventListener("input", schedule);
		field.removeEventListener("selectionchange", schedule);
		win.cancelAnimationFrame(frame);
		spacer.remove();
	};
}

/** Positioned text boxes rendered with the rest of the ink. */
export class PaperTextLayer {
	readonly group: SVGGElement;
	private readonly labels: SVGGElement;
	private stopFollowing?: () => void;
	private editor: SVGForeignObjectElement | null = null;
	private selectedId: string | null = null;
	private lastBoxes?: PaperTextBox[];
	private lastTops: number[] = [];

	constructor(private doc: Document, private scroller: HTMLElement, private point: (x: number, y: number) => number[],
		private locate: (x: number, y: number) => Pick<PaperTextBox, "anchor" | "x" | "y">,
		private save: (box: PaperTextBox) => void) {
		this.group = svgEl(doc, "g", "pl-box-layer");
		this.labels = svgEl(doc, "g");
		this.group.appendChild(this.labels);
	}

	openAt(x: number, y: number): void {
		if (!this.selectAt(x, y, true)) this.edit({ id: newId(), ...this.locate(x, y), value: "" }, y);
	}

	/** Selection shows the move handle without opening the keyboard or creating a new box. */
	selectAt(x: number, y: number, focus = false): boolean {
		const previous = this.selectedId;
		this.close();
		const boxes = this.lastBoxes ?? [];
		for (let i = boxes.length - 1; i >= 0; i--) {
			const box = boxes[i];
			const top = this.lastTops[i];
			if (x >= box.x && x <= box.x + BOX_WIDTH && y >= top && y <= top + boxHeight(this.doc, box)) {
				this.edit(box, top, focus || previous === box.id);
				return true;
			}
		}
		return false;
	}

	render(boxes: PaperTextBox[], tops: number[], editable: boolean): void {
		this.group.classList.toggle("is-editable", editable);
		if (!editable) this.close();
		if (this.lastBoxes === boxes && tops.length === this.lastTops.length && tops.every((top, index) => top === this.lastTops[index])) return;
		this.lastBoxes = boxes;
		this.lastTops = tops;
		this.labels.replaceChildren(...boxes.map((box, i) => renderBox(this.doc, box, tops[i])));
	}

	close(): void {
		this.stopFollowing?.();
		this.stopFollowing = undefined;
		const editor = this.editor;
		this.editor = null;
		this.selectedId = null;
		editor?.remove();
	}

	private edit(box: PaperTextBox, top: number, focus = true): void {
		const editor = this.editor = svgEl(this.doc, "foreignObject", "pl-box-editor");
		const field = this.doc.createElement("textarea");
		field.setAttribute("aria-label", "Page text box");
		field.value = box.value;
		const resize = () => editor.setAttribute("height", String(Math.max(52, boxHeight(this.doc, box) + 26)));
		editor.setAttribute("width", String(BOX_WIDTH));
		const position = () => {
			editor.setAttribute("x", String(box.x));
			editor.setAttribute("y", String(top));
		};
		resize();
		position();
		field.oninput = () => {
			box = { ...box, value: field.value };
			this.save(box);
			resize();
		};
		field.onkeydown = event => {
			event.stopPropagation();
			if (event.key === "Escape") this.close();
		};
		const handle = this.doc.createElement("button");
		handle.onpointerup = event => event.stopPropagation();
		handle.textContent = "↔";
		handle.setAttribute("aria-label", "Drag to move text box");
		handle.onpointerdown = event => {
			event.stopPropagation();
			event.preventDefault();
			handle.setPointerCapture(event.pointerId);
			const [startX, startY] = this.point(event.clientX, event.clientY);
			const dx = box.x - startX;
			const dy = top - startY;
			handle.onpointermove = move => {
				if (move.pointerId !== event.pointerId) return;
				move.stopPropagation();
				const [x, y] = this.point(move.clientX, move.clientY);
				top = y + dy;
				box = { ...box, ...this.locate(x + dx, top) };
				position();
			};
			handle.onlostpointercapture = () => {
				handle.onpointermove = null;
				if (this.editor === editor) this.save(box);
			};
		};
		field.onblur = () => { if (this.editor === editor) this.close(); };
		editor.append(field, handle);
		this.group.appendChild(editor);
		if (focus) {
			field.focus({ preventScroll: true });
			this.stopFollowing = followKeyboard(field, this.scroller);
		} else {
			// A synthetic click may target the newly inserted field after touchend.
			// Keep taps on the canvas until a second complete tap on this box.
			this.selectedId = box.id;
			editor.classList.add("is-selected");
			field.readOnly = true;
			field.tabIndex = -1;
		}
	}
}
