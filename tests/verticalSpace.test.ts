import { EditorState } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bbox } from "../src/geometry";
import { InkView, type InkHost } from "../src/inkView";
import { emptyInk, hashLine, type InkFile, type Point, type Stroke } from "../src/model";
import { DEFAULT_SYNCED, defaultLocal, type PencilSettings } from "../src/settings";
import { InkStore, type InkAdapter } from "../src/store";
import {
	VERTICAL_SPACE_MIN_DRAG,
	clampVerticalShift,
	planMarkdownSpaceAdjustment,
	shiftStrokePoints,
	verticalSpaceTarget,
	type MarkdownLines,
} from "../src/verticalSpace";

function makeStroke(
	id: string,
	pts: [number, number][],
	opts: Partial<Stroke> = {},
): Stroke {
	return {
		id,
		tool: opts.tool ?? "pen",
		color: opts.color ?? "ink",
		size: opts.size ?? 2,
		style: opts.style ?? "ball",
		anchor: opts.anchor ?? { line: 0, hash: hashLine("") },
		points: pts.map((p): Point => [p[0], p[1], 0.5]),
		...opts,
	};
}

function linesFromString(text: string): MarkdownLines {
	const raw = text.split("\n");
	const starts: number[] = [];
	let pos = 0;
	for (const line of raw) {
		starts.push(pos);
		pos += line.length + 1;
	}
	return {
		count: raw.length,
		line(index: number) {
			const t = raw[index];
			const from = starts[index];
			return { from, to: from + t.length, text: t };
		},
	};
}

function applyPlan(doc: string, plan: { from: number; to: number; insert: string }): string {
	return doc.slice(0, plan.from) + plan.insert + doc.slice(plan.to);
}

function memoryAdapter(): InkAdapter {
	const files = new Map<string, string>();
	return {
		exists: (p) => Promise.resolve(files.has(p)),
		read: (p) => {
			const v = files.get(p);
			return v === undefined ? Promise.reject(new Error(`ENOENT: ${p}`)) : Promise.resolve(v);
		},
		write: (p, data) => {
			files.set(p, data);
			return Promise.resolve();
		},
		rename: async (p, to) => {
			const data = files.get(p);
			if (data === undefined) throw new Error(`ENOENT: ${p}`);
			files.delete(p);
			files.set(to, data);
		},
		remove: (p) => {
			files.delete(p);
			return Promise.resolve();
		},
		mkdir: () => Promise.resolve(),
	};
}

describe("verticalSpaceTarget", () => {
	const boxOf = (s: Stroke) => {
		const b = bbox(s.points) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
		return { minX: b.minX - s.size, minY: b.minY - s.size, maxX: b.maxX + s.size, maxY: b.maxY + s.size };
	};

	it("selects strokes whose overlay top is at or below splitY and preserves z-order", () => {
		const above = makeStroke("above", [[10, 10], [40, 20]], { size: 2 }); // top = 8
		const spanning = makeStroke("spanning", [[10, 40], [40, 120]], { size: 2 }); // top = 38 < 50
		const exact = makeStroke("exact", [[10, 52], [40, 70]], { size: 2 }); // top = 50 === splitY
		const belowHl = makeStroke("below-hl", [[10, 90], [60, 90]], { tool: "highlighter", size: 12 }); // top = 78
		const belowPen = makeStroke("below-pen", [[10, 140], [40, 160]], { size: 2 }); // top = 138

		const target = verticalSpaceTarget([above, spanning, exact, belowHl, belowPen], 50, boxOf, () => [0, 0]);
		expect(target).not.toBeNull();
		expect(target!.strokes.map((s) => s.id)).toEqual(["exact", "below-hl", "below-pen"]);
		expect(target!.top).toBe(50);
		expect(target!.bottom).toBe(162);
	});

	it("accounts for placeOf anchor & char-anchor offsets", () => {
		const s1 = makeStroke("s1", [[10, 10], [30, 20]], { size: 2 }); // local top 8 + offsetY 100 = 108
		const s2 = makeStroke("s2", [[10, 10], [30, 20]], { size: 2 }); // local top 8 + offsetY 40 = 48
		const offsets = new Map<Stroke, [number, number]>([
			[s1, [15, 100]],
			[s2, [0, 40]],
		]);
		const target = verticalSpaceTarget([s1, s2], 80, boxOf, (s) => offsets.get(s)!);
		expect(target?.strokes.map((s) => s.id)).toEqual(["s1"]);
		expect(target?.top).toBe(108);
		expect(target?.bottom).toBe(122);
	});

	it("skips text-snapped highlights and empty strokes", () => {
		const empty = makeStroke("empty", []);
		const textHl = makeStroke("text-hl", [[10, 100], [80, 100]], {
			tool: "highlighter",
			text: { ch: 0, endLine: 2, endCh: 10 },
		});
		const free = makeStroke("free", [[10, 120], [50, 130]], { size: 2 });

		const target = verticalSpaceTarget([empty, textHl, free], 80, boxOf, () => [0, 0]);
		expect(target?.strokes.map((s) => s.id)).toEqual(["free"]);
		expect(verticalSpaceTarget([empty, textHl], 80, boxOf, () => [0, 0])).toBeNull();
	});

	it("returns null when no strokes match or splitY is non-finite", () => {
		const s = makeStroke("s", [[10, 10], [20, 20]], { size: 2 });
		expect(verticalSpaceTarget([s], 100, boxOf, () => [0, 0])).toBeNull();
		expect(verticalSpaceTarget([s], Number.NaN, boxOf, () => [0, 0])).toBeNull();
	});
});

describe("clampVerticalShift", () => {
	it("allows unbounded downward shifts", () => {
		expect(clampVerticalShift(0, { top: 80 })).toBe(0);
		expect(clampVerticalShift(250, { top: 80 })).toBe(250);
		expect(clampVerticalShift(5000, { top: 80 })).toBe(5000);
	});

	it("clamps upward shifts so target.top never goes above minTop", () => {
		expect(clampVerticalShift(-30, { top: 80 }, 0)).toBe(-30);
		expect(clampVerticalShift(-120, { top: 80 }, 0)).toBe(-80);
		// Negative minTop when .inline-title is visible above docTop
		expect(clampVerticalShift(-120, { top: 80 }, -45)).toBe(-120);
		expect(clampVerticalShift(-200, { top: 80 }, -45)).toBe(-125);
		// Stroke already above minTop cannot move further up (never pushed downward)
		expect(clampVerticalShift(-20, { top: -10 }, 0)).toBe(0);
	});

	it("returns 0 for non-finite dy", () => {
		expect(clampVerticalShift(Number.NaN, { top: 80 })).toBe(0);
		expect(clampVerticalShift(Number.POSITIVE_INFINITY, { top: 80 })).toBe(0);
		expect(clampVerticalShift(Number.NEGATIVE_INFINITY, { top: 80 })).toBe(0);
	});
});

describe("shiftStrokePoints", () => {
	it("converts local points to shifted overlay points while preserving pressure and horizontal offset", () => {
		const pts: Point[] = [
			[10, 5, 0.35],
			[25, 18, 0.85],
		];
		expect(shiftStrokePoints(pts, 12, 100, 40)).toEqual([
			[22, 145, 0.35],
			[37, 158, 0.85],
		]);
		expect(shiftStrokePoints(pts, -4, 60, -25)).toEqual([
			[6, 40, 0.35],
			[21, 53, 0.85],
		]);
	});
});

describe("planMarkdownSpaceAdjustment", () => {
	it("plans blank line insertion across text blocks on downward shifts", () => {
		const doc = "Header\nParagraph one\nParagraph two";
		const plan = planMarkdownSpaceAdjustment(linesFromString(doc), 1, 50, 24, false);
		expect(plan).toEqual({
			kind: "insert",
			lineCount: 2,
			from: 7,
			to: 7,
			insert: "\n\n",
		});
		expect(applyPlan(doc, plan!)).toBe("Header\n\n\nParagraph one\nParagraph two");
	});

	it("skips insertion when split is below document, shift < 0.5 line, or no non-empty text below", () => {
		const doc = "Header\n\n   \n";
		expect(planMarkdownSpaceAdjustment(linesFromString("A\nB"), 1, 48, 24, true)).toBeNull();
		expect(planMarkdownSpaceAdjustment(linesFromString("A\nB"), 1, 11, 24, false)).toBeNull();
		expect(planMarkdownSpaceAdjustment(linesFromString(doc), 1, 48, 24, false)).toBeNull();
		expect(planMarkdownSpaceAdjustment({ count: 0, line: () => ({ from: 0, to: 0, text: "" }) }, 0, 48, 24, false)).toBeNull();
	});

	it("caps lineCount at 100 for very large downward drags", () => {
		const doc = "Top\nBottom";
		const plan = planMarkdownSpaceAdjustment(linesFromString(doc), 1, 10000, 20, false);
		expect(plan?.kind).toBe("insert");
		expect(plan?.lineCount).toBe(100);
		expect(plan?.insert.length).toBe(100);
	});

	it("trims only contiguous strictly blank lines above/at splitLineIndex without touching text", () => {
		const doc = "Line A\n\n   \n\t\nLine B";
		// split on "Line B" (index 4): 3 blank lines above (1, 2, 3), shift up by 2 lines -> trims 2
		const trim2 = planMarkdownSpaceAdjustment(linesFromString(doc), 4, -48, 24, false);
		expect(trim2?.kind).toBe("trim");
		expect(trim2?.lineCount).toBe(2);
		expect(applyPlan(doc, trim2!)).toBe("Line A\n\nLine B");

		// shift up by 10 lines -> trims at most the 3 available blank lines, never "Line A"
		const trimAll = planMarkdownSpaceAdjustment(linesFromString(doc), 4, -240, 24, false);
		expect(trimAll?.lineCount).toBe(3);
		expect(applyPlan(doc, trimAll!)).toBe("Line A\nLine B");
	});

	it("handles trim at EOF boundary and never deletes the document's only line", () => {
		const eofDoc = "Line A\n\n";
		const trimEof = planMarkdownSpaceAdjustment(linesFromString(eofDoc), 2, -48, 24, false);
		expect(trimEof?.kind).toBe("trim");
		expect(trimEof?.lineCount).toBe(2);
		expect(applyPlan(eofDoc, trimEof!)).toBe("Line A");

		const allBlank = "\n\n"; // 3 blank lines
		const trimAlmostAll = planMarkdownSpaceAdjustment(linesFromString(allBlank), 2, -120, 24, false);
		expect(trimAlmostAll?.kind).toBe("trim");
		expect(trimAlmostAll?.lineCount).toBe(2);
		expect(applyPlan(allBlank, trimAlmostAll!)).toBe("");

		expect(planMarkdownSpaceAdjustment(linesFromString(""), 0, -48, 24, false)).toBeNull();
		expect(planMarkdownSpaceAdjustment(linesFromString("A\nB"), 1, -48, 24, false)).toBeNull();
	});
});

describe("InkStore.replaceStrokes single-step undo/redo for vertical space", () => {
	it("undoes and redoes a vertical shift atomically while preserving strokes above splitY", async () => {
		const store = new InkStore(memoryAdapter(), {
			debounceMs: 50,
			timers: {
				setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
				clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
			},
		});
		await store.load("note.md");
		const sAbove = makeStroke("above", [[10, 10], [30, 15]]);
		const sBelow1 = makeStroke("below-1", [[10, 80], [30, 90]]);
		const sBelow2 = makeStroke("below-2", [[10, 120], [30, 130]]);
		store.addStroke("note.md", sAbove);
		store.addStroke("note.md", sBelow1);
		store.addStroke("note.md", sBelow2);

		const shifted1 = makeStroke("below-1-shifted", [[10, 140], [30, 150]]);
		const shifted2 = makeStroke("below-2-shifted", [[10, 180], [30, 190]]);
		store.replaceStrokes("note.md", ["below-1", "below-2"], [shifted1, shifted2]);

		expect(store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["above", "below-1-shifted", "below-2-shifted"]);

		// One undo restores both original strokes in their original z-order
		expect(store.undo("note.md")).toBe(true);
		expect(store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["above", "below-1", "below-2"]);
		expect(store.get("note.md")?.strokes[1].points[0][1]).toBe(80);

		// One redo re-applies the shifted strokes
		expect(store.redo("note.md")).toBe(true);
		expect(store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["above", "below-1-shifted", "below-2-shifted"]);
		expect(store.get("note.md")?.strokes[1].points[0][1]).toBe(140);
	});
});

class MockSvgEl extends EventTarget {
	readonly classList: {
		set: Set<string>;
		add: (...cls: string[]) => void;
		remove: (...cls: string[]) => void;
		toggle: (cls: string, force?: boolean) => boolean;
		contains: (cls: string) => boolean;
	};
	readonly style: Record<string, string> = {};
	readonly attrs: Record<string, string> = {};
	readonly children: MockSvgEl[] = [];
	parentElement: MockSvgEl | null = null;
	private text = "";
	className = "";
	type = "";
	readonly tagName: string;

	get textContent(): string {
		return this.text + this.children.map((c) => c.textContent).join("");
	}

	set textContent(v: string | null) {
		this.text = v ?? "";
	}

	constructor(tagName = "div") {
		super();
		this.tagName = tagName;
		const set = new Set<string>();
		this.classList = {
			set,
			add: (...cls: string[]) => {
				for (const c of cls) if (c) set.add(c);
			},
			remove: (...cls: string[]) => {
				for (const c of cls) set.delete(c);
			},
			toggle: (cls: string, force?: boolean) => {
				const on = force !== undefined ? force : !set.has(cls);
				if (on) set.add(cls);
				else set.delete(cls);
				return on;
			},
			contains: (cls: string) => set.has(cls),
		};
	}

	append(...nodes: MockSvgEl[]): void {
		for (const n of nodes) this.appendChild(n);
	}

	appendChild(node: MockSvgEl): MockSvgEl {
		node.remove();
		node.parentElement = this;
		this.children.push(node);
		return node;
	}

	replaceChildren(...nodes: MockSvgEl[]): void {
		for (const c of this.children) c.parentElement = null;
		this.children.length = 0;
		for (const n of nodes) this.appendChild(n);
	}

	setAttribute(name: string, value: string): void {
		this.attrs[name] = value;
		if (name === "class") {
			this.classList.set.clear();
			for (const c of value.split(/\s+/)) if (c) this.classList.set.add(c);
		}
	}

	removeAttribute(name: string): void {
		delete this.attrs[name];
	}

	setCssProps = vi.fn();

	remove(): void {
		if (!this.parentElement) return;
		const i = this.parentElement.children.indexOf(this);
		if (i >= 0) this.parentElement.children.splice(i, 1);
		this.parentElement = null;
	}

	contains(target: unknown): boolean {
		let cur = target as MockSvgEl | null;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentElement ?? null;
		}
		return false;
	}

	querySelector(selector: string): MockSvgEl | null {
		if (selector.startsWith(".")) {
			const cls = selector.slice(1);
			return this.findAll((el) => el.classList.contains(cls) || el.className.split(/\s+/).includes(cls))[0] ?? null;
		}
		return null;
	}

	findAll(pred: (el: MockSvgEl) => boolean): MockSvgEl[] {
		const out: MockSvgEl[] = [];
		for (const c of this.children) {
			if (pred(c)) out.push(c);
			out.push(...c.findAll(pred));
		}
		return out;
	}

	getBoundingClientRect() {
		return { left: 0, top: 0, width: 600, height: 800, right: 600, bottom: 800 };
	}
}

async function makeVerticalSpaceEditor(opts: {
	docText: string;
	strokes: Stroke[];
	settings?: Partial<PencilSettings>;
	lineHeight?: number;
}) {
	const lineHeight = opts.lineHeight ?? 24;
	let currentSettings: PencilSettings = {
		...DEFAULT_SYNCED,
		...defaultLocal(true),
		verticalSpace: true,
		mouseDraws: false,
		doubleTapEraser: true,
		...opts.settings,
	};
	const created: MockSvgEl[] = [];
	const rafQueue: FrameRequestCallback[] = [];
	let pendingMeasure: { read: (v: EditorView) => unknown; write: (v: unknown) => void } | null = null;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	vi.stubGlobal("window", {
		setTimeout,
		clearTimeout,
		requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
			rafQueue.push(cb);
			return rafQueue.length;
		}),
		cancelAnimationFrame: vi.fn(),
	});
	vi.stubGlobal("getComputedStyle", () => ({
		paddingLeft: "0",
		paddingRight: "0",
		paddingTop: "0",
		borderLeftWidth: "0",
		borderTopWidth: "0",
		borderRightWidth: "0",
		width: "500px",
		height: "800px",
	}));
	const mockDoc = {
		createElementNS: (_ns: string, tag: string) => {
			const el = new MockSvgEl(tag);
			created.push(el);
			return el;
		},
		createElement: (tag: string) => {
			const el = new MockSvgEl(tag);
			created.push(el);
			return el;
		},
	};
	vi.stubGlobal("activeDocument", mockDoc);
	vi.stubGlobal("Node", MockSvgEl);

	const store = new InkStore(memoryAdapter(), { debounceMs: 500 });
	await store.load("Note.md");
	for (const s of opts.strokes) store.addStroke("Note.md", s);
	const replaceSpy = vi.spyOn(store, "replaceStrokes");

	let state = EditorState.create({ doc: opts.docText });
	const dom = new MockSvgEl("div");
	const scrollDOM = Object.assign(new MockSvgEl("div"), {
		scrollLeft: 0,
		scrollTop: 0,
		clientWidth: 600,
		clientHeight: 800,
		offsetWidth: 600,
		offsetHeight: 800,
		setPointerCapture: vi.fn(),
		hasPointerCapture: vi.fn(() => true),
		releasePointerCapture: vi.fn(),
	});
	const contentDOM = Object.assign(new MockSvgEl("div"), {
		clientWidth: 500,
		offsetWidth: 500,
		offsetHeight: 800,
	});
	dom.appendChild(scrollDOM);
	scrollDOM.appendChild(contentDOM);

	const lineBlockAt = (pos: number) => {
		const line = state.doc.lineAt(Math.min(Math.max(pos, 0), state.doc.length));
		const top = (line.number - 1) * lineHeight;
		return { from: line.from, to: line.to, top, bottom: top + lineHeight };
	};
	const lineBlockAtHeight = (height: number) => {
		const idx = Math.max(0, Math.min(state.doc.lines - 1, Math.floor(height / lineHeight)));
		const line = state.doc.line(idx + 1);
		const top = idx * lineHeight;
		return { from: line.from, to: line.to, top, bottom: top + lineHeight };
	};

	let ink!: InkView;
	const view = {
		dom,
		scrollDOM,
		contentDOM,
		get state() {
			return {
				doc: state.doc,
				selection: state.selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "Note.md" } } : undefined),
			};
		},
		scaleX: 1,
		scaleY: 1,
		defaultLineHeight: lineHeight,
		documentTop: 0,
		contentHeight: 800,
		get viewport() {
			return { from: 0, to: state.doc.length };
		},
		lineBlockAt,
		lineBlockAtHeight,
		dispatch: vi.fn((spec: { changes: { from: number; to?: number; insert?: string } }) => {
			const prev = state;
			const tr = state.update({ changes: spec.changes });
			state = tr.state;
			ink.update({
				startState: prev,
				state,
				changes: tr.changes,
				docChanged: true,
				geometryChanged: true,
				heightChanged: true,
				viewportChanged: false,
				selectionSet: false,
			} as unknown as ViewUpdate);
		}),
		requestMeasure: vi.fn((spec: { read: (v: EditorView) => unknown; write: (v: unknown) => void }) => {
			pendingMeasure = spec;
		}),
	};

	const toggleEraser = vi.fn();
	const host: InkHost = {
		store,
		getSettings: () => currentSettings,
		registerInkView: vi.fn(),
		unregisterInkView: vi.fn(),
		isRenaming: () => false,
		showInk: vi.fn(),
		toggleEraser,
		deskSelect: () => null,
		selectionToolActive: () => false,
		deskSelectionMade: vi.fn(),
		exitDeskSelect: vi.fn(),
		inkSelectionChanged: vi.fn(),
		penSeen: vi.fn(),
		clipboard: null,
		openScreenshot: vi.fn(),
	};

	ink = new InkView(view as unknown as EditorView, host);
	const flushMeasure = () => {
		if (!pendingMeasure) return;
		const m = pendingMeasure;
		pendingMeasure = null;
		m.write(m.read(view as unknown as EditorView));
	};
	const flushRaf = () => {
		while (rafQueue.length > 0) {
			const cb = rafQueue.shift()!;
			cb(16);
		}
	};
	flushMeasure();

	const pointer = (
		type: string,
		clientX: number,
		clientY: number,
		extra: Partial<PointerEvent> = {},
	) => {
		const ev = Object.assign(new Event(type, { cancelable: type !== "pointercancel" && type !== "lostpointercapture" }), {
			pointerId: 1,
			pointerType: "pen",
			button: 0,
			buttons: type === "pointerup" || type === "pointercancel" || type === "lostpointercapture" ? 0 : 1,
			clientX,
			clientY,
			pressure: 0.5,
			...extra,
		});
		scrollDOM.dispatchEvent(ev);
	};

	const findByClass = (cls: string) => created.find((el) => el.classList.contains(cls))!;
	const getDocText = () => state.doc.toString();
	const getInk = (): InkFile => store.get("Note.md") ?? emptyInk();

	return {
		ink,
		view,
		store,
		dom,
		scrollDOM,
		created,
		replaceSpy,
		toggleEraser,
		pointer,
		flushMeasure,
		flushRaf,
		findByClass,
		getDocText,
		getInk,
		setSettings(patch: Partial<PencilSettings>) {
			currentSettings = { ...currentSettings, ...patch };
			ink.refresh();
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("InkView vertical space integration", () => {
	it("shows live split guide & transform preview on pen drag down, commits once on pointerup, and ignores tiny taps", async () => {
		const sTop = makeStroke("top", [[20, 10], [80, 12]], { anchor: { line: 0, hash: hashLine("Title") } });
		const sBottom = makeStroke("bottom", [[20, 10], [80, 16]], { anchor: { line: 2, hash: hashLine("Notes") } });
		const h = await makeVerticalSpaceEditor({
			docText: "Title\n\nNotes",
			strokes: [sTop, sBottom],
		});

		expect(h.scrollDOM.classList.contains("pl-vertical-space")).toBe(true);
		const vsOrigin = h.findByClass("pl-vs-line-origin");
		const vsActive = h.findByClass("pl-vs-line-active");
		const vsBand = h.findByClass("pl-vs-band");
		const vsBadge = h.findByClass("pl-vs-badge");
		expect(vsOrigin.classList.contains("pl-hidden")).toBe(true);

		// Tiny tap (< VERTICAL_SPACE_MIN_DRAG): no-op, no store replaceStrokes, no double-tap eraser trigger
		h.pointer("pointerdown", 50, 40);
		expect(vsOrigin.classList.contains("pl-hidden")).toBe(false);
		h.pointer("pointermove", 50, 40 + VERTICAL_SPACE_MIN_DRAG - 2);
		h.flushRaf();
		h.pointer("pointerup", 50, 40 + VERTICAL_SPACE_MIN_DRAG - 2);
		expect(h.replaceSpy).not.toHaveBeenCalled();
		expect(h.toggleEraser).not.toHaveBeenCalled();
		expect(vsOrigin.classList.contains("pl-hidden")).toBe(true);

		// Drag down by +48px from splitY = 40 (between sTop at y=10 and sBottom at y=48+10=58)
		h.pointer("pointerdown", 50, 40);
		h.pointer("pointermove", 50, 88);
		h.flushRaf();

		expect(vsOrigin.attrs.y1).toBe("40");
		expect(vsActive.attrs.y1).toBe("88");
		expect(vsBand.classList.contains("pl-hidden")).toBe(false);
		expect(vsBand.classList.contains("is-closing")).toBe(false);
		expect(vsBadge.textContent).toBe("+48 px");

		// Live SVG preview shifts only sBottom, leaving sTop untransformed
		const gPen = h.findByClass("pl-pen");
		expect(gPen.children).toHaveLength(2);
		expect(gPen.children[0].attrs.transform).toBe("translate(0 0)");
		expect(gPen.children[1].attrs.transform).toBe("translate(0 48) translate(0 48)");

		h.pointer("pointerup", 50, 88);
		expect(vsOrigin.classList.contains("pl-hidden")).toBe(true);
		expect(vsBand.classList.contains("pl-hidden")).toBe(true);
		expect(h.replaceSpy).toHaveBeenCalledTimes(1);
		expect(h.replaceSpy.mock.calls[0][1]).toEqual(["bottom"]);

		// New shifted stroke is at overlay Y = 58 + 48 = 106 (anchored to last line at top=48 -> local y=58)
		const strokes = h.getInk().strokes;
		expect(strokes).toHaveLength(2);
		expect(strokes[0].id).toBe("top");
		expect(strokes[1].id).not.toBe("bottom");
		expect(strokes[1].points[0][1]).toBe(58);
		expect(strokes[1].anchor.line).toBe(2);
	});

	it("aborts cleanly on pointercancel / lostpointercapture and lets finger touch scroll immediately", async () => {
		const sBottom = makeStroke("bottom", [[20, 60], [80, 66]], { anchor: { line: 0, hash: hashLine("Line 1") } });
		const h = await makeVerticalSpaceEditor({
			docText: "Line 1",
			strokes: [sBottom],
		});

		const finger = { touchType: "direct" };
		const fingerMove = () =>
			Object.assign(new Event("touchmove", { cancelable: true }), {
				changedTouches: [finger],
				touches: [finger],
			});

		for (const cancelType of ["pointercancel", "lostpointercapture"] as const) {
			h.pointer("pointerdown", 50, 40);
			h.pointer("pointermove", 50, 100);
			h.flushRaf();
			expect(h.scrollDOM.dispatchEvent(fingerMove())).toBe(false);

			h.pointer(cancelType, 50, 100);
			expect(h.replaceSpy).not.toHaveBeenCalled();
			expect(h.findByClass("pl-vs-line-origin").classList.contains("pl-hidden")).toBe(true);
			expect(h.findByClass("pl-pen").children[0].attrs.transform).toBe("translate(0 0)");
			// Finger scrolls freely immediately after cancel
			expect(h.scrollDOM.dispatchEvent(fingerMove())).toBe(true);
		}
	});

	it("supports primary mouse drag even when mouseDraws is false, and never intercepts finger touch", async () => {
		const sBottom = makeStroke("bottom", [[20, 60], [80, 66]], { anchor: { line: 0, hash: hashLine("Hello") } });
		const h = await makeVerticalSpaceEditor({
			docText: "Hello",
			strokes: [sBottom],
			settings: { verticalSpace: true, mouseDraws: false },
		});

		// Touch pointerdown is ignored by vertical space
		h.pointer("pointerdown", 50, 40, { pointerType: "touch" });
		expect(h.findByClass("pl-vs-line-origin").classList.contains("pl-hidden")).toBe(true);

		// Primary mouse drag works when verticalSpace is on even with mouseDraws: false
		h.pointer("pointerdown", 50, 40, { pointerType: "mouse", button: 0 });
		h.pointer("pointermove", 50, 90, { pointerType: "mouse", button: 0 });
		h.flushRaf();
		h.pointer("pointerup", 50, 90, { pointerType: "mouse", button: 0 });
		expect(h.replaceSpy).toHaveBeenCalledTimes(1);
		expect(h.getInk().strokes[0].points[0][1]).toBe(110);
	});

	it("shows 'No strokes below line' HUD when dragging below all strokes and marks closing upward drags", async () => {
		const s = makeStroke("s", [[20, 40], [80, 44]], { anchor: { line: 0, hash: hashLine("A") } });
		const h = await makeVerticalSpaceEditor({
			docText: "A\n\n\nB",
			strokes: [s],
		});

		// Drag starting below s (y=200): no target strokes
		h.pointer("pointerdown", 50, 200);
		h.pointer("pointermove", 50, 240);
		h.flushRaf();
		h.pointer("pointerup", 50, 240);
		expect(h.replaceSpy).not.toHaveBeenCalled();
		const hud = h.dom.querySelector(".pl-hud-pill");
		expect(hud).not.toBeNull();
		expect(hud!.textContent).toContain("No strokes below line");

		// Upward drag from y=30 clamps at minTop=0 (stroke top is 38, so max upward shift is -38)
		h.pointer("pointerdown", 50, 30);
		h.pointer("pointermove", 50, -50);
		h.flushRaf();
		expect(h.findByClass("pl-vs-band").classList.contains("is-closing")).toBe(true);
		expect(h.findByClass("pl-vs-badge").textContent).toBe("−38 px");
		h.pointer("pointerup", 50, -50);
		expect(h.replaceSpy).toHaveBeenCalledTimes(1);
		// Original y=40 shifted by -38 => y=2 (stroke top = 2 - size 2 = 0)
		expect(h.getInk().strokes[0].points[0][1]).toBe(2);
	});

	it("offers HUD quick action to insert/trim blank Markdown lines without double-shifting moved ink", async () => {
		const sTop = makeStroke("top", [[20, 10], [80, 12]], { anchor: { line: 0, hash: hashLine("Header") } });
		const sBelow = makeStroke("below", [[20, 10], [80, 16]], { anchor: { line: 1, hash: hashLine("Body") } });
		const h = await makeVerticalSpaceEditor({
			docText: "Header\nBody",
			strokes: [sTop, sBelow],
			lineHeight: 24,
		});

		// sBelow sits at line 1 (top=24), local y=10 => overlay y=34.
		// Drag down by +48px (2 lines) starting at splitY=24 => overlay y becomes 82!
		h.pointer("pointerdown", 50, 24);
		h.pointer("pointermove", 50, 72);
		h.flushRaf();
		h.pointer("pointerup", 50, 72);
		h.flushMeasure();

		expect(h.getDocText()).toBe("Header\nBody");
		const actionBtn = h.dom.querySelector(".pl-hud-action");
		expect(actionBtn).not.toBeNull();
		expect(actionBtn!.textContent).toBe("Insert 2 blank lines");

		// Click the HUD action -> inserts 2 blank lines AND re-anchors sBelow so overlay Y stays 82 (not 130!)
		actionBtn!.dispatchEvent(Object.assign(new Event("click"), { preventDefault() {}, stopPropagation() {} }));
		expect(h.getDocText()).toBe("Header\n\n\nBody");

		const afterInsert = h.getInk().strokes;
		const movedStroke = afterInsert[1];
		// Line 3 ("Body") is at top = 3 * 24 = 72; local y = 82 - 72 = 10 => overlay Y = 72 + 10 = 82!
		expect(movedStroke.anchor.line).toBe(3);
		expect(movedStroke.points[0][1]).toBe(10);
		// Untouched stroke above splitY stayed anchored to line 0
		expect(afterInsert[0].anchor.line).toBe(0);
		expect(afterInsert[0].points[0][1]).toBe(10);

		// Now drag UP by -48px from line 3 (y=72 -> y=24): overlay Y of movedStroke becomes 82 - 48 = 34
		h.flushMeasure();
		h.pointer("pointerdown", 50, 72);
		h.pointer("pointermove", 50, 24);
		h.flushRaf();
		h.pointer("pointerup", 50, 24);
		h.flushMeasure();

		const trimBtn = h.dom.querySelector(".pl-hud-action");
		expect(trimBtn).not.toBeNull();
		expect(trimBtn!.textContent).toBe("Trim 2 blank lines");

		trimBtn!.dispatchEvent(Object.assign(new Event("click"), { preventDefault() {}, stopPropagation() {} }));
		expect(h.getDocText()).toBe("Header\nBody");
		const afterTrim = h.getInk().strokes;
		// Line 1 ("Body") is at top = 24; local y = 34 - 24 = 10 => overlay Y = 34 (no double shift!)
		expect(afterTrim[1].anchor.line).toBe(1);
		expect(afterTrim[1].points[0][1]).toBe(10);
	});
});
