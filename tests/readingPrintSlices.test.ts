import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyInk, hashLine, type InkFile, type Stroke } from "../src/model";
import { BOX_WIDTH, boxHeight, renderBox } from "../src/paperText";
import { pageGuideMetrics } from "../src/pageGuides";
import { PRINT_PAGE_CLEARANCE, printAreaHeight } from "../src/readingMap";
import { DEFAULT_SYNCED, defaultLocal } from "../src/settings";

vi.mock("obsidian", () => {
	class TFile {
		path: string;
		extension = "md";
		constructor(path: string) {
			this.path = path;
		}
	}
	class MarkdownView {}
	class MarkdownRenderChild {
		constructor(public containerEl: unknown) {}
		onload() {}
		onunload() {}
	}
	return { TFile, MarkdownView, MarkdownRenderChild, Platform: { isIosApp: false } };
});

import { TFile, type MarkdownPostProcessorContext, type Plugin } from "obsidian";
import { ReadingInk, type ReadingHost } from "../src/readingView";

class FakeClassList {
	private readonly set = new Set<string>();
	constructor(initial: string[] = []) {
		for (const c of initial) this.set.add(c);
	}
	add(...tokens: string[]) {
		for (const t of tokens) {
			for (const part of t.split(/\s+/)) if (part) this.set.add(part);
		}
	}
	remove(...tokens: string[]) {
		for (const t of tokens) this.set.delete(t);
	}
	contains(token: string) {
		return this.set.has(token);
	}
	toggle(token: string, force?: boolean) {
		if (force === undefined) {
			if (this.set.has(token)) this.set.delete(token);
			else this.set.add(token);
		} else if (force) this.set.add(token);
		else this.set.delete(token);
	}
	[Symbol.iterator]() {
		return this.set.values();
	}
}

class FakeStyle {
	[key: string]: unknown;
	position = "";
	left = "";
	top = "";
	width = "";
	height = "";
	overflow = "";
	pointerEvents = "";
	zIndex = "";
	mixBlendMode = "";
	marginBottom = "";
	removeProperty(name: string) {
		if (name === "margin-bottom") this.marginBottom = "";
		if (name === "position") this.position = "";
	}
	setProperty(name: string, val: string) {
		this[name] = val;
	}
}

class FakeDomNode {
	textContent = "";
	readonly children: FakeDomNode[] = [];
	readonly classList: FakeClassList;
	readonly style = new FakeStyle();
	readonly attrs = new Map<string, string>();
	parentElement: FakeDomNode | null = null;
	offsetWidth = 0;
	offsetHeight = 0;
	private rectFn: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };

	constructor(
		readonly tagName: string,
		readonly ownerDocument: FakeDocument,
		classes: string[] = [],
		rect: { left?: number; top?: number; width?: number; height?: number } | (() => { left: number; top: number; right: number; bottom: number; width: number; height: number }) = {},
	) {
		this.classList = new FakeClassList(classes);
		if (typeof rect === "function") {
			this.rectFn = rect;
		} else {
			const l = rect.left ?? 0;
			const t = rect.top ?? 0;
			const w = rect.width ?? 700;
			const h = rect.height ?? 0;
			this.offsetWidth = w;
			this.offsetHeight = h;
			this.rectFn = () => ({ left: l, top: t, right: l + w, bottom: t + h, width: w, height: h });
		}
	}

	get firstElementChild(): FakeDomNode | null {
		return this.children[0] ?? null;
	}

	get isConnected(): boolean {
		return this === this.ownerDocument.body || (this.parentElement?.isConnected ?? false);
	}

	appendChild<T extends FakeDomNode>(child: T): T {
		child.remove();
		child.parentElement = this;
		this.children.push(child);
		return child;
	}

	append(...nodes: FakeDomNode[]) {
		for (const n of nodes) this.appendChild(n);
	}

	createDiv(opts: { cls?: string; attr?: Record<string, string> } = {}): FakeDomNode {
		const classes = (opts.cls ?? "").split(/\s+/).filter(Boolean);
		let div!: FakeDomNode;
		div = new FakeDomNode("DIV", this.ownerDocument, classes, () => {
			const parentRect = this.getBoundingClientRect();
			const previous = this.children.slice(0, this.children.indexOf(div));
			const ownTop = parentRect.top + previous.reduce((acc, c) => acc + c.getBoundingClientRect().height, 0);
			const h = Number.parseFloat(div.style.height || "0") || 0;
			return { left: parentRect.left, top: ownTop, right: parentRect.left + parentRect.width, bottom: ownTop + h, width: parentRect.width, height: h };
		});
		if (opts.attr) {
			for (const [k, v] of Object.entries(opts.attr)) div.setAttribute(k, v);
		}
		return this.appendChild(div);
	}

	setAttribute(k: string, v: string) {
		if (k === "class") {
			for (const c of v.split(/\s+/).filter(Boolean)) this.classList.add(c);
		}
		this.attrs.set(k, v);
	}

	getAttribute(k: string): string | null {
		return this.attrs.get(k) ?? null;
	}

	removeAttribute(k: string) {
		this.attrs.delete(k);
	}

	remove() {
		if (!this.parentElement) return;
		const idx = this.parentElement.children.indexOf(this);
		if (idx >= 0) this.parentElement.children.splice(idx, 1);
		this.parentElement = null;
	}

	getBoundingClientRect() {
		return this.rectFn();
	}

	getClientRects() {
		return this.isConnected ? [this.getBoundingClientRect()] : [];
	}

	querySelectorAll(sel: string): FakeDomNode[] {
		const cls = sel.startsWith(".") ? sel.slice(1) : null;
		const out: FakeDomNode[] = [];
		const walk = (node: FakeDomNode) => {
			for (const c of node.children) {
				if (cls ? c.classList.contains(cls) : c.tagName === sel.toUpperCase()) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}

	querySelector(sel: string): FakeDomNode | null {
		return this.querySelectorAll(sel)[0] ?? null;
	}

	closest(sel: string): FakeDomNode | null {
		const cls = sel.startsWith(".") ? sel.slice(1) : null;
		const matches = (node: FakeDomNode) => (cls ? node.classList.contains(cls) : node.tagName === sel.toUpperCase());
		if (matches(this)) return this;
		let cur: FakeDomNode | null = this.parentElement;
		while (cur) {
			if (matches(cur)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}
}

class FakeDocument {
	readonly body: FakeDomNode;
	readonly defaultView = {
		getComputedStyle: () => ({ lineHeight: "24px", fontSize: "16px", paddingTop: "0", paddingBottom: "0" }),
	};
	constructor(lightTheme = true) {
		this.body = new FakeDomNode("BODY", this, lightTheme ? ["theme-light"] : ["theme-dark"]);
	}
	createElementNS(_ns: string, tag: string): FakeDomNode {
		return new FakeDomNode(tag.toUpperCase(), this, [], { width: 700, height: 0 });
	}
	createTreeWalker() {
		return { nextNode: () => null };
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
});

async function runPrintExport(opts: {
	noteText: string;
	sections: { type: string; startLine: number; endLine: number }[];
	blocks: { tag: string; innerTag: string; top: number; height: number }[];
	strokes: Stroke[];
	textBoxes?: InkFile["textBoxes"];
	lightTheme?: boolean;
	pageSize?: string;
	exportSettings?: Record<string, unknown>;
	pageCount?: number;
	editorPages?: number;
	guidesOff?: boolean;
	editorTop?: (line: number) => number;
}) {
	vi.stubGlobal("window", { setTimeout, clearTimeout });
	const doc = new FakeDocument(opts.lightTheme ?? true);
	const printRoot = new FakeDomNode("DIV", doc, ["print"], { left: 0, top: 0, width: 718, height: 2000 });
	const container = new FakeDomNode("DIV", doc, ["markdown-preview-view", "markdown-rendered"], { left: 0, top: 0, width: 718, height: 2000 });
	printRoot.appendChild(container);
	for (const b of opts.blocks) {
		const hostDiv = new FakeDomNode(b.tag, doc, [], { left: 0, top: b.top, width: 718, height: b.height });
		hostDiv.offsetHeight = Math.round(b.height);
		const inner = new FakeDomNode(b.innerTag, doc, [], { left: 0, top: b.top, width: 718, height: b.height });
		hostDiv.appendChild(inner);
		container.appendChild(hostDiv);
	}

	const file = Object.assign(new TFile(), { path: "TestNote.md", extension: "md" });
	const ink: InkFile = { ...emptyInk(), strokes: opts.strokes, textBoxes: opts.textBoxes, pageCount: opts.pageCount };
	let postProcessor: ((el: HTMLElement, ctx: MarkdownPostProcessorContext) => Promise<void> | void) | null = null;

	const host: ReadingHost = {
		app: {
			vault: {
				getAbstractFileByPath: (p: string) => (p === "TestNote.md" ? file : null),
				cachedRead: async () => opts.noteText,
				getConfig: () => opts.exportSettings ?? ({ pageSize: opts.pageSize ?? "A4", landscape: false, margin: "0", downscalePercent: 100 }),
			},
			metadataCache: {
				getFileCache: () => ({
					sections: opts.sections.map((s) => ({
						type: s.type,
						position: { start: { line: s.startLine, col: 0, offset: 0 }, end: { line: s.endLine, col: 0, offset: 0 } },
					})),
				}),
			},
			workspace: {
				on: () => ({}),
				onLayoutReady: () => {},
				getLeavesOfType: () => [],
			},
		} as unknown as ReadingHost["app"],
		store: {
			load: async () => ink,
			get: () => ink,
			isLoaded: () => true,
			observeAll: () => () => {},
		} as unknown as ReadingHost["store"],
		getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), pageGuide: opts.guidesOff ? "off" : "A4" }),
		updateSettings: () => {},
		printOptions: () => ({ include: true, style: "themed" }),
		printSheets: () => opts.editorTop ? { lineTop: opts.editorTop, pageCount: opts.editorPages ?? 1 } : undefined,
	};

	const plugin = {
		registerMarkdownPostProcessor: (cb: typeof postProcessor) => {
			postProcessor = cb;
		},
		register: () => {},
		registerEvent: () => {},
	} as unknown as Plugin;

	const reading = new ReadingInk(host);
	reading.install(plugin);

	const ctx = {
		sourcePath: "TestNote.md",
		getSectionInfo: () => null,
		promises: [] as Promise<unknown>[],
	} as unknown as MarkdownPostProcessorContext;

	await postProcessor!(container as unknown as HTMLElement, ctx);
	return { container, hostDivs: container.children, postProcessor: postProcessor! };
}

it("renders the same note's ink once in each open reading pane", async () => {
	const noteText = "Rechnung";
	const { container, postProcessor } = await runPrintExport({
		noteText, sections: [], blocks: [], strokes: [],
		textBoxes: [{ id: "result", anchor: { line: 0, hash: hashLine(noteText) }, x: 80, y: 0, value: "12 mA" }],
	});
	const doc = container.ownerDocument;
	const panes = await Promise.all([1, 2].map(async () => {
		const pane = doc.body.appendChild(new FakeDomNode("DIV", doc, ["markdown-preview-view"]));
		const section = pane.appendChild(new FakeDomNode("DIV", doc, [], { height: 24 }));
		await postProcessor(section as unknown as HTMLElement, {
			sourcePath: "TestNote.md",
			getSectionInfo: () => ({ text: noteText, lineStart: 0, lineEnd: 0 }),
			addChild: () => {},
		} as unknown as MarkdownPostProcessorContext);
		return pane;
	}));
	await new Promise<void>(resolve => setTimeout(resolve, 0));
	expect(panes.map(pane => pane.querySelectorAll(".pl-paper-text").length)).toEqual([1, 1]);
});

it.each([{}, { includeName: true }, { pageSize: "bogus" }, { pageSize: "constructor" }])(
	"uses the A4 guide for incomplete PDF settings %j and splits ink before the following paragraph",
	async (exportSettings) => {
		const top = pageGuideMetrics("A4")!.height - 80;
		const { hostDivs } = await runPrintExport({
			noteText: "Rechnung" + "\n".repeat(12) + "Ergebnis",
			exportSettings,
			sections: [0, 12].map(line => ({ type: "paragraph", startLine: line, endLine: line })),
			blocks: [top, top + 240].map(y => ({ tag: "DIV", innerTag: "P", top: y, height: 24 })),
			strokes: [{
				id: "cross", tool: "pen", color: "ink", size: 2,
				anchor: { line: 0, hash: hashLine("Rechnung") },
				points: [[10, 40, 0.5], [10, 190, 0.5]],
			}],
		});
		const main = hostDivs[0].children.find(c => c.tagName === "SVG")!;
		expect(main.getAttribute("height")).toBe("80");
		const slices = hostDivs[0].querySelectorAll(".pl-reading-room-slice");
		expect(slices).toHaveLength(1);
		expect(slices[0].querySelector("PATH")?.getAttribute("transform")).toBe("translate(0 -80)");
		expect(hostDivs[1].querySelector("PATH")).toBeNull();
	},
);

describe("PDF end-of-note slicing (Issue #5)", () => {
	it("keeps both halves of a character-anchored mark at the bottom of a sheet", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const { hostDivs } = await runPrintExport({
			noteText: "Rechnung", editorPages: 2, editorTop: () => height - 24,
			sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: 24 }],
			strokes: [{ id: "mark", tool: "pen", color: "ink", size: 2,
				anchor: { line: 0, hash: hashLine("Rechnung") }, char: { line: 0, ch: 1, dx: 0, dy: 0 },
				points: [[10, 12, 0.5], [10, 36, 0.5]] }],
		});
		expect(hostDivs.map(sheet => sheet.querySelectorAll("PATH").length)).toEqual([1, 1]);
		expect(hostDivs[1].querySelector("PATH")?.getAttribute("transform")).toBe("translate(0 -24)");
	});

	it("positions Markdown, a crossing stroke and a box from the same sheet origin despite print margins", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const anchor = { line: 0, hash: hashLine("Rechnung") };
		const { container, hostDivs } = await runPrintExport({
			noteText: "Rechnung\n\nErgebnis", pageCount: 2, editorPages: 2,
			editorTop: line => line === 0 ? 75 : height + 80,
			sections: [0, 2].map(line => ({ type: "paragraph", startLine: line, endLine: line })),
			blocks: [120, 166].map(top => ({ tag: "DIV", innerTag: "P", top, height: 24 })),
			strokes: [{ id: "cross", anchor, tool: "pen", color: "ink", size: 2,
				points: [[10, height - 90, 0.5], [10, height - 50, 0.5]] }],
			textBoxes: [{ id: "box", anchor, x: 40, y: height - 65, value: "12 mA" }],
		});
		expect(hostDivs).toHaveLength(2);
		expect(hostDivs.map(sheet => sheet.querySelector(".pl-print-block")?.style.top)).toEqual(["75px", "80px"]);
		expect(hostDivs.map(sheet => sheet.querySelector("PATH")?.getAttribute("transform")))
			.toEqual(["translate(0 75)", `translate(0 ${75 - height})`]);
		expect(hostDivs[0].querySelector(".pl-paper-text")).toBeNull();
		expect(hostDivs[1].querySelector(".pl-paper-text")?.getAttribute("transform")).toBe("translate(40 10)");
		expect(container.querySelectorAll(".pl-reading-room")).toHaveLength(0);
	});

	it("keeps a box ending exactly at the guide on one sheet, including a note without Markdown blocks", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const { hostDivs } = await runPrintExport({
			noteText: "", sections: [], blocks: [], editorTop: () => 64, strokes: [],
			textBoxes: [{ id: "edge", anchor: { line: 0, hash: hashLine("") }, x: 0, y: height - 64 - 30, value: "Ende" }],
		});
		expect(hostDivs).toHaveLength(1);
		expect(hostDivs[0].querySelector(".pl-paper-text")).not.toBeNull();
	});

	it("leaves a block spanning several sheets in normal print flow", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const { container, hostDivs } = await runPrintExport({
			noteText: "Rechnung", sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: height + 20 }],
			editorTop: () => 0, editorPages: 2, strokes: [],
			textBoxes: [{ id: "box", anchor: { line: 0, hash: hashLine("Rechnung") }, x: 10, y: 30, value: "12 mA" }],
		});
		expect(container.querySelector(".pl-print-sheet")).toBeNull();
		expect(hostDivs[0].querySelector("P")).not.toBeNull();
		expect(hostDivs[0].querySelector(".pl-paper-text")).not.toBeNull();
	});

	it("keeps a box and free ink on the third A4 sheet at their editor offsets", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const anchor = { line: 1, hash: hashLine("") };
		const y = 2 * height - 90;
		const { hostDivs } = await runPrintExport({
			noteText: "Skizze\n",
			sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 75.25, height: 18.4 }],
			editorTop: line => 75.25 + 24 * line,
			strokes: [{ id: "pen", anchor, tool: "pen", color: "ink", size: 2, points: [[10, y, 0.5], [40, y, 0.5]] }],
			textBoxes: [{ id: "label", anchor, x: 60, y, value: "Seite 3" }],
		});
		const sheets = hostDivs.filter(node => node.classList.contains("pl-print-sheet"));
		expect(sheets).toHaveLength(3);
		expect(sheets[1].querySelector("PATH")).toBeNull();
		expect(sheets[2].querySelector("PATH")?.getAttribute("transform")).toBe(`translate(0 ${99.25 - 2 * height})`);
		expect(sheets[2].querySelector(".pl-paper-text")?.getAttribute("transform")).toBe("translate(60 9.25)");
	});

	it("reserves a complete stroke across a cut even when print collapses blank lines", async () => {
		const height = pageGuideMetrics("A4")!.height;
		const { hostDivs } = await runPrintExport({
			noteText: "Rechnung\n\nErgebnis",
			sections: [0, 2].map(line => ({ type: "paragraph", startLine: line, endLine: line })),
			blocks: [height - 100, height + 40].map(top => ({ tag: "DIV", innerTag: "P", top, height: 18.4 })),
			strokes: [{ id: "cross", anchor: { line: 0, hash: hashLine("Rechnung") }, tool: "pen",
				color: "ink", size: 2, points: [[10, 30, 0.5], [10, 135, 0.5]] }],
		});
		const slice = hostDivs[0].querySelector(".pl-reading-room-slice");
		expect(slice?.querySelector("PATH")?.getAttribute("transform")).toBe("translate(0 -100)");
		expect(slice?.style.height).toBe("36px");
	});

	it.each([{ pageSize: "Letter" }, { pageSize: "A4", downscalePercent: 80 }, { pageSize: "A4", margin: "1" }])(
		"uses the requested print layout when it differs from the editor guide %j", async exportSettings => {
			const editorTop = vi.fn(() => 300);
			const { hostDivs } = await runPrintExport({
				noteText: "Rechnung", sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
				blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: 24 }], exportSettings, editorTop,
				strokes: [], textBoxes: [{ id: "box", anchor: { line: 0, hash: hashLine("Rechnung") }, x: 8, y: 80, value: "12 mA" }],
			});
			expect(editorTop).not.toHaveBeenCalled();
			expect(hostDivs[0].querySelector(".pl-paper-text")?.getAttribute("transform")).toBe("translate(8 80)");
		},
	);

	it("reserves the complete continuation for a box anchored before a later paragraph", async () => {
		const pageHeight = Math.floor(printAreaHeight({ pageSize: "A4", margin: "0" }) - PRINT_PAGE_CLEARANCE);
		const start = pageHeight - 70;
		const noteText = "Rechnung\n\nErgebnis";
		const { hostDivs } = await runPrintExport({
			noteText,
			sections: [
				{ type: "paragraph", startLine: 0, endLine: 0 },
				{ type: "paragraph", startLine: 2, endLine: 2 },
			],
			blocks: [
				{ tag: "DIV", innerTag: "P", top: start, height: 24 },
				{ tag: "DIV", innerTag: "P", top: start + 24, height: 24 },
			],
			strokes: [],
			textBoxes: [{ id: "result", anchor: { line: 0, hash: hashLine("Rechnung") }, x: 80, y: 58, value: "12 mA\n24 mA" }],
		});
		const slice = hostDivs[0].querySelector(".pl-reading-room-slice");
		expect(slice?.style.height).toBe("40px");
		expect(slice?.querySelector(".pl-paper-text")?.getAttribute("transform")).toBe("translate(80 -12)");
		expect(hostDivs[1].querySelector(".pl-paper-text")).toBeNull();
	});

	it("places the cut before a text box when automatic pagination would split a row", async () => {
		const pageHeight = Math.floor(printAreaHeight({ pageSize: "A4", margin: "0" }) - PRINT_PAGE_CLEARANCE);
		const y = pageHeight - 14;
		const { hostDivs } = await runPrintExport({
			noteText: "Rechnung", sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: 24 }],
			strokes: [], guidesOff: true,
			textBoxes: [{ id: "result", anchor: { line: 0, hash: hashLine("Rechnung") }, x: 80, y, value: "12 mA" }],
		});
		const main = hostDivs[0].children.find(node => node.tagName === "SVG");
		expect(Number(main?.getAttribute("height"))).toBeLessThanOrEqual(y);
		const slice = hostDivs[0].querySelector(".pl-reading-room-slice");
		expect(slice?.querySelector(".pl-paper-text")?.getAttribute("transform")).toBe("translate(80 2)");
	});

	it("prints a text-only box on the second sheet", async () => {
		const { hostDivs } = await runPrintExport({
			noteText: "Rechnung", sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: 24 }],
			strokes: [], pageCount: 2,
			textBoxes: [{ id: "result", anchor: { line: 0, hash: hashLine("Rechnung") }, x: 80, y: 1200, value: "12 mA" }],
		});
		const slice = hostDivs[0].querySelector(".pl-reading-room-slice");
		expect(slice?.querySelector(".pl-paper-text")?.getAttribute("data-box-id")).toBe("result");
	});

	it("accounts for the last section's vertical page offset when computing firstRoom and breaks onto page 2 when too little room remains", async () => {
		// A4 printable height = floor(27.7*96/2.54 - 2) = 1044 px.
		// Section 0 fills 900px, Section 1 is 40px tall at top=960 -> content ends at y=1000 on page 1 (only 44px left!).
		// Stroke below the note extends 600px below the last line (well under pageHeight=1044, but > firstRoom=44).
		const noteText = ["First paragraph", "", "Last line"].join("\n");
		const strokes: Stroke[] = [
			{
				id: "s1",
				tool: "pen",
				color: "ink",
				size: 3,
				anchor: { line: 2, hash: hashLine("Last line") },
				points: [[20, 60, 0.5], [120, 600, 0.5]],
			},
		];
		const { hostDivs } = await runPrintExport({
			guidesOff: true,
			noteText,
			sections: [
				{ type: "paragraph", startLine: 0, endLine: 0 },
				{ type: "paragraph", startLine: 2, endLine: 2 },
			],
			blocks: [
				{ tag: "DIV", innerTag: "P", top: 0, height: 900 },
				{ tag: "DIV", innerTag: "P", top: 960, height: 40 },
			],
			strokes,
		});

		const lastHost = hostDivs[1];
		const sliceDivs = lastHost.querySelectorAll(".pl-reading-room-slice");
		// Because only 44px remain on page 1 (< minFirst), the drawing must break to page 2 in a slice block!
		expect(sliceDivs.length).toBeGreaterThanOrEqual(1);
		const sliceSvg = sliceDivs[0].querySelector(".pl-reading-slice-svg")!;
		expect(sliceSvg).toBeTruthy();
		// Continuation slice SVGs must have inline absolute positioning for the hidden desktop print window.
		expect(sliceSvg.style.position).toBe("absolute");
		expect(sliceSvg.style.left).toBe("0");
		expect(sliceSvg.style.top).toBe("0");
	});

	it("cuts slice 0 at the remaining page room when last section starts mid-page with a multi-page drawing", async () => {
		// A4 printable height = 1044 px. Last section starts at y=600, height=44 -> content ends at y=644 (400px left on page 1).
		// Stroke spans 1800px below the last line -> slice 0 must be <= 400px (not ~1000px!), followed by full page slices.
		const noteText = ["Top", "", "Bottom"].join("\n");
		const strokes: Stroke[] = [
			{
				id: "s1",
				tool: "pen",
				color: "ink",
				size: 3,
				anchor: { line: 2, hash: hashLine("Bottom") },
				points: [[20, 60, 0.5], [80, 1800, 0.5]],
			},
		];
		const { hostDivs } = await runPrintExport({
			noteText,
			sections: [
				{ type: "paragraph", startLine: 0, endLine: 0 },
				{ type: "paragraph", startLine: 2, endLine: 2 },
			],
			blocks: [
				{ tag: "DIV", innerTag: "P", top: 0, height: 550 },
				{ tag: "DIV", innerTag: "P", top: 600, height: 44 },
			],
			strokes,
		});

		const lastHost = hostDivs[1];
		const mainSvg = lastHost.children.find((c) => c.tagName === "SVG")!;
		// Main SVG height must be clamped to height (44) + slice0 (<= 400) = <= 444, NOT 44 + 1000!
		expect(Number(mainSvg.getAttribute("height"))).toBeLessThanOrEqual(444);
		const sliceDivs = lastHost.querySelectorAll(".pl-reading-room-slice");
		expect(sliceDivs.length).toBeGreaterThanOrEqual(2);
		for (const div of sliceDivs) {
			const s = div.querySelector(".pl-reading-slice-svg")!;
			expect(s.style.position).toBe("absolute");
			expect(s.style.left).toBe("0");
			expect(s.style.top).toBe("0");
		}
	});

	it("clips a stroke at the editor guide even when only a few pixels remain on page one", async () => {
		const pageHeight = pageGuideMetrics("A4")!.height;
		const { hostDivs } = await runPrintExport({
			noteText: "Skizze",
			sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: pageHeight - 80, height: 40 }],
			strokes: [{
				id: "crossing", tool: "pen", color: "ink", size: 2,
				anchor: { line: 0, hash: hashLine("Skizze") },
				points: [[20, 70, 0.5], [20, 100, 0.5]],
			}],
		});
		const main = hostDivs[0].children.find(c => c.tagName === "SVG")!;
		expect(main.getAttribute("height")).toBe("80");
		expect(main.style.overflow).toBe("hidden");
		const slices = hostDivs[0].querySelectorAll(".pl-reading-room-slice");
		expect(slices).toHaveLength(1);
		expect(slices[0].querySelector("PATH")?.getAttribute("transform")).toBe("translate(0 -80)");
	});

	it("includes explicitly added blank sheets after the last text block", async () => {
		const { hostDivs } = await runPrintExport({
			noteText: "Skizze", pageCount: 3, strokes: [],
			sections: [{ type: "paragraph", startLine: 0, endLine: 0 }],
			blocks: [{ tag: "DIV", innerTag: "P", top: 0, height: 24 }],
		});
		const slices = hostDivs[0].querySelectorAll(".pl-reading-room-slice");
		expect(slices).toHaveLength(2);
		expect(slices[1].style.height).toBe("1px");
	});

	it("does not unconditionally apply mix-blend-mode: multiply to .pl-reading-slice-svg in styles.css", () => {
		const css = readFileSync(resolve(__dirname, "../styles.css"), "utf8");
		const match = /\.pl-reading-slice-svg\s*\{([^}]*)\}/.exec(css);
		expect(match).not.toBeNull();
		expect(match![1]).not.toMatch(/mix-blend-mode\s*:\s*multiply/i);
	});
});

it("wraps wide graphemes within the same box height used by ink layout and print", () => {
	const doc = Object.assign(new FakeDocument(), {
		createElement: () => ({ getContext: () => ({
			measureText: (text: string) => ({ width: [...text].length * 20 }),
		}) }),
	}) as unknown as Document;
	const grapheme = "\u{1f469}\u200d\u{1f4bb}";
	const box = { id: "unicode", anchor: { line: 0, hash: "" }, x: 0, y: 0, value: grapheme.repeat(8) };
	const rendered = renderBox(doc, box, 0);
	const rows = Array.from(rendered.querySelectorAll("text"), row => row.textContent);
	expect(rows).toEqual([grapheme.repeat(3), grapheme.repeat(3), grapheme.repeat(2)]);
	expect(rendered.querySelector("rect")?.getAttribute("height")).toBe(String(boxHeight(doc, box)));
	expect(rendered.querySelector("rect")?.getAttribute("width")).toBe(String(BOX_WIDTH));
});
