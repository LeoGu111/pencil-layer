import { svgEl } from "./dom";
import { newId, PaperTextBox } from "./model";

export const BOX_WIDTH = 228;
const COLUMNS = 24;
const ROW_HEIGHT = 22;

function rows(value: string): string[] {
	return value.split("\n").flatMap(line => {
		const chars = Array.from(line);
		const result: string[] = [];
		for (let i = 0; i < chars.length; i += COLUMNS) result.push(chars.slice(i, i + COLUMNS).join(""));
		return result.length ? result : [""];
	});
}

export function boxHeight(value: string): number {
	return rows(value).length * ROW_HEIGHT + 8;
}

export function renderBox(doc: Document, box: PaperTextBox, top: number): SVGGElement {
	const group = svgEl(doc, "g", "pl-paper-text");
	group.setAttribute("data-box-id", box.id);
	group.setAttribute("transform", `translate(${box.x} ${top})`);
	const hit = svgEl(doc, "rect");
	hit.setAttribute("width", String(BOX_WIDTH));
	hit.setAttribute("height", String(boxHeight(box.value)));
	hit.setAttribute("fill", "transparent");
	group.appendChild(hit);
	rows(box.value).forEach((row, i) => {
		const text = svgEl(doc, "text");
		text.setAttribute("font-family", "monospace");
		text.setAttribute("font-size", "15");
		text.setAttribute("xml:space", "preserve");
		text.setAttribute("x", "5");
		text.setAttribute("y", String(20 + i * ROW_HEIGHT));
		text.textContent = row;
		group.appendChild(text);
	});
	return group;
}

/** The writing surface receives ordinary clicks, so scrolling never starts a new box. */
export class PaperTextLayer {
	readonly group: SVGGElement;
	private readonly labels: SVGGElement;
	private editor: SVGForeignObjectElement | null = null;
	private editingId: string | null = null;
	private lastBoxes?: PaperTextBox[];
	private lastTops: number[] = [];

	constructor(private doc: Document, private point: (x: number, y: number) => number[],
		private locate: (x: number, y: number) => Pick<PaperTextBox, "anchor" | "x" | "y">,
		private save: (box: PaperTextBox) => void, private lookup: () => PaperTextBox[]) {
		this.group = svgEl(doc, "g", "pl-box-layer");
		const surface = svgEl(doc, "rect", "pl-box-surface");
		surface.setAttribute("width", "100%");
		surface.setAttribute("height", "100%");
		surface.setAttribute("fill", "transparent");
		this.labels = svgEl(doc, "g");
		this.group.append(surface, this.labels);
		this.group.addEventListener("click", event => {
			if (!this.group.classList.contains("is-editable") || this.editor?.contains(event.target as Node)) return;
			event.preventDefault();
			event.stopPropagation();
			const [x, y] = this.point(event.clientX, event.clientY);
			const id = (event.target as Element).closest("[data-box-id]")?.getAttribute("data-box-id");
			const box = this.lookup().find(item => item.id === id);
			this.edit(box ?? { id: newId(), ...this.locate(x, y), value: "" }, box ? this.lastTops[this.lookup().indexOf(box)] : y);
		});
	}

	render(boxes: PaperTextBox[], tops: number[], editable: boolean): void {
		this.group.classList.toggle("is-editable", editable);
		if (!editable) this.close();
		if (this.lastBoxes === boxes && tops.every((top, index) => top === this.lastTops[index])) return;
		this.lastBoxes = boxes;
		this.lastTops = tops;
		this.labels.replaceChildren(...boxes.map((box, i) => renderBox(this.doc, box, tops[i])));
	}

	close(): void {
		const editor = this.editor;
		this.editor = null;
		this.editingId = null;
		editor?.remove();
	}

	private edit(box: PaperTextBox, top: number): void {
		this.close();
		this.editingId = box.id;
		const editor = this.editor = svgEl(this.doc, "foreignObject", "pl-box-editor");
		const field = this.doc.createElement("textarea");
		field.setAttribute("aria-label", "Page text box");
		field.value = box.value;
		const resize = () => editor.setAttribute("height", String(Math.max(52, boxHeight(field.value) + 26)));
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
		handle.textContent = "↔";
		handle.setAttribute("aria-label", "Drag to move text box");
		handle.onpointerdown = event => {
			event.preventDefault();
			handle.setPointerCapture(event.pointerId);
			const [startX, startY] = this.point(event.clientX, event.clientY);
			const dx = box.x - startX;
			const dy = top - startY;
			handle.onpointermove = move => {
				if (move.pointerId !== event.pointerId) return;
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
		field.onblur = () => { if (this.editingId === box.id) this.close(); };
		editor.append(field, handle);
		this.group.appendChild(editor);
		field.focus();
	}
}
