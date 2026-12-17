import { EditorState } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InkView, type InkHost } from "../src/inkView";
import { emptyInk, type Stroke } from "../src/model";
import { DEFAULT_SYNCED, defaultLocal, type PencilSettings } from "../src/settings";
import { elementBoxScale, overlayOrigin, unzoomedLineTop } from "../src/textHighlightView";
import { pageGuideMetrics } from "../src/pageGuides";
import { CharAnchors } from "../src/charAnchorView";

class TestElement extends EventTarget {
	readonly classList = { add: vi.fn(), remove: vi.fn(), toggle: vi.fn(), contains: vi.fn(() => false) };
	readonly style: Record<string, string> = {};
	readonly attrs: Record<string, string> = {};
	readonly children: TestElement[] = [];
	textContent: string | null = null;
	readonly append = vi.fn((...nodes: TestElement[]) => {
		this.children.push(...nodes);
	});
	readonly appendChild = vi.fn((node: TestElement) => {
		this.children.push(node);
		return node;
	});
	readonly replaceChildren = vi.fn((...nodes: TestElement[]) => {
		this.children.length = 0;
		this.children.push(...nodes);
	});
	readonly setAttribute = vi.fn((name: string, value: string) => {
		this.attrs[name] = value;
	});
	readonly removeAttribute = vi.fn((name: string) => {
		delete this.attrs[name];
	});
	readonly setCssProps = vi.fn();
	readonly remove = vi.fn();
	readonly getBoundingClientRect = () => ({ left: 0, top: 0, bottom: 100 });
}

function makeGuideEditor(initialSettings: Partial<PencilSettings> = {}) {
	let currentSettings: PencilSettings = { ...DEFAULT_SYNCED, ...defaultLocal(true), tool: "pen", doubleTapEraser: false, ...initialSettings };
	const updateSettings = vi.fn((patch: Partial<PencilSettings>) => {
		currentSettings = { ...currentSettings, ...patch };
	});
	const elements: TestElement[] = [];
	let pendingMeasure: { read: (v: EditorView) => unknown; write: (v: unknown) => void } | null = null;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
	vi.stubGlobal("getComputedStyle", () => ({
		paddingLeft: "0",
		paddingRight: "0",
		paddingTop: "0",
		borderLeftWidth: "0",
		borderTopWidth: "0",
		borderRightWidth: "0",
	}));
	vi.stubGlobal("activeDocument", {
		createElementNS: () => {
			const el = new TestElement();
			elements.push(el);
			return el;
		},
	});
	const state = EditorState.create({ doc: "Geometry notes" });
	const scrollDOM = Object.assign(new TestElement(), {
		scrollLeft: 0,
		scrollTop: 0,
		clientWidth: 600,
		clientHeight: 800,
		setPointerCapture: vi.fn(),
		hasPointerCapture: vi.fn(() => true),
		releasePointerCapture: vi.fn(),
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 800, bottom: 800 }),
	});
	const contentDOM = Object.assign(new TestElement(), {
		clientWidth: 500,
		offsetWidth: 500,
		offsetHeight: 800,
		getBoundingClientRect: () => ({ left: 0, top: 0, width: 500, height: 800, bottom: 800 }),
	});
	const view = {
		scrollDOM,
		contentDOM,
		state: {
			doc: state.doc,
			selection: state.selection,
			field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "Guide.md" } } : undefined),
		},
		scaleX: 1,
		scaleY: 1,
		documentTop: 0,
		contentHeight: 800,
		viewport: { from: 0, to: state.doc.length },
		lineBlockAt: () => ({ top: 0, bottom: 20 }),
		lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 20 }),
		requestMeasure: vi.fn((spec: { read: (v: EditorView) => unknown; write: (v: unknown) => void }) => {
			pendingMeasure = spec;
		}),
	};
	const host = {
		store: { subscribe: vi.fn(), load: () => new Promise(() => {}), isLoaded: () => true, get: emptyInk, allStrokes: () => [], setContentWidth: vi.fn(), addStroke: vi.fn() },
		getSettings: () => currentSettings,
		registerInkView: vi.fn(),
		unregisterInkView: vi.fn(),
		isRenaming: () => false,
		showInk: vi.fn(),
		toggleEraser: vi.fn(),
		deskSelect: () => null,
		selectionToolActive: () => false,
		deskSelectionMade: vi.fn(),
		exitDeskSelect: vi.fn(),
		inkSelectionChanged: vi.fn(),
		penSeen: vi.fn(),
		updateSettings,
	};
	const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
	const flushMeasure = () => {
		if (!pendingMeasure) return;
		const m = pendingMeasure;
		pendingMeasure = null;
		m.write(m.read(view as unknown as EditorView));
	};
	flushMeasure();
	const findByAttr = (name: string, value: string) => elements.find((el) => el.attrs[name] === value)!;
	const findByClass = (cls: string) => elements.find((el) => (el.attrs["class"] ?? "").split(/\s+/).includes(cls))!;
	const dispatchOn = (el: TestElement, type: string, pointerId: number, clientX: number, clientY: number, pointerType = "touch") =>
		el.dispatchEvent(
			Object.assign(new Event(type, { cancelable: type !== "pointercancel" && type !== "lostpointercapture" }), {
				pointerId,
				pointerType,
				button: 0,
				buttons: type === "pointerup" || type === "pointercancel" || type === "lostpointercapture" ? 0 : 1,
				clientX,
				clientY,
				pressure: 0.5,
			}),
		);
	return {
		ink,
		elements,
		updateSettings,
		getSettings: () => currentSettings,
		flushMeasure,
		dispatchOn,
		guideOutline: findByClass("pl-set-square"),
		guideLabels: findByClass("pl-guide-readout-group"),
		guideGrip: findByAttr("aria-label", "Move guide"),
		guideRotateGrip: findByAttr("aria-label", "Rotate or resize guide"),
		guideResetBtn: findByClass("pl-guide-reset"),
	};
}

function makeEditor(settings: Partial<PencilSettings> = {}) {
	const scrollDOM = Object.assign(new TestElement(), {
		scrollLeft: 0,
		scrollTop: 0,
		setPointerCapture: vi.fn(),
		hasPointerCapture: vi.fn(() => true),
		releasePointerCapture: vi.fn(),
	});
	const toggleEraser = vi.fn();
	const runPencilGestureAction = vi.fn();
	const addStroke = vi.fn<(path: string, stroke: Stroke) => void>();
	const history = { canUndo: () => true, canRedo: () => true, undo: vi.fn(), redo: vi.fn() };
	const elements: TestElement[] = [];
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
	vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingRight: "0" }));
	vi.stubGlobal("activeDocument", {
		createElementNS: () => {
			const element = new TestElement();
			elements.push(element);
			return element;
		},
	});
	const state = EditorState.create({ doc: "Result: 12.5 mA" });
	let path = "Test.md";
	const view = {
		scrollDOM,
		contentDOM: Object.assign(new TestElement(), { clientWidth: 100 }),
		state: {
			doc: state.doc,
			selection: state.selection,
			field: (field: unknown) => (field === undefined ? { file: { extension: "md", path } } : undefined),
		},
		documentTop: 0,
		lineBlockAt: () => ({ top: 0, bottom: 20 }),
		lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 20 }),
		requestMeasure: vi.fn(),
	};
	const host = {
		isRenaming: () => false,
		store: { ...history, subscribe: vi.fn(), load: () => new Promise(() => {}), isLoaded: () => true, get: emptyInk, setContentWidth: vi.fn(), addStroke },
		getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), tool: "lasso", doubleTapEraser: true, ...settings }),
		registerInkView: vi.fn(),
		penSeen: vi.fn(),
		deskSelect: () => null,
		selectionToolActive: () => true,
		toggleEraser,
		runPencilGestureAction,
	};
	const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
	const pointer = (
		type: string,
		pointerId = 1,
		clientX = 20,
		clientY = 20,
		extra: Partial<PointerEvent> = {},
	) => {
		const event = Object.assign(new Event(type, { cancelable: type !== "pointercancel" }), {
			pointerId,
			pointerType: "pen",
			button: 0,
			buttons: type === "pointerdown" ? 1 : 0,
			clientX,
			clientY,
			pressure: 0.5,
			tiltX: 0,
			tiltY: 0,
			...extra,
		});
		scrollDOM.dispatchEvent(event);
	};
	const touch = (type: string, contacts: number[], changed: number[], xOffset = 0) => {
		const finger = (id: number) => ({ identifier: id, clientX: id * 100 + (id === 2 ? xOffset : 0), clientY: 200 });
		return scrollDOM.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
			touches: contacts.map(finger), changedTouches: changed.map(finger),
		}));
	};
	const switchTo = (file: string) => {
		path = file;
		ink.update({ docChanged: true, startState: state } as ViewUpdate);
	};
	return { switchTo, pointer, touch, history, toggleEraser, runPencilGestureAction, elements, scrollDOM, ink, addStroke };
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("ignores recognition that finishes after switching away and back to the same file", async () => {
	const { ink, switchTo } = makeEditor({ tool: "pen", mathMode: true, mathProvider: "offline" });
	const bar = ink["formulaBar"];
	const pending = bar.convertStrokesToLatex([{
		id: "minus", anchor: { line: 0, hash: "" }, pos: 0, tool: "pen", color: "ink", size: 2,
		points: [[0, 10, 0.5], [30, 10, 0.5]],
	}]);
	switchTo("Other.md");
	switchTo("Test.md");
	expect(await pending).toBe(false);
	expect(bar["pendingMath"]).toBeNull();
});

it("clears the pending formula, stroke timer and leaf overlay on a same-tab note switch", () => {
	const { ink, switchTo } = makeEditor({ tool: "pen", mathMode: true });
	const bar = ink["formulaBar"];
	bar.recordPenStroke("current");
	const overlay = new TestElement();
	Object.assign(bar, { barEl: overlay, pendingMath: { path: "Test.md" } });
	switchTo("Other.md");
	expect(overlay.remove).toHaveBeenCalledOnce();
	expect(bar["buffer"]).toEqual([]);
	expect(bar["timer"]).toBeNull();
	expect(bar["pendingMath"]).toBeNull();
});

describe("interrupted Pencil contact in the editor", () => {
	it.each(["pointercancel", "lostpointercapture"])("%s discards the active lasso and cannot complete a double tap", (type) => {
		const { pointer, toggleEraser, elements } = makeEditor();
		pointer("pointerdown");
		pointer("pointerup");
		vi.advanceTimersByTime(50);
		pointer("pointerdown");
		const interrupted = elements[elements.length - 1];
		pointer(type);
		expect(interrupted.remove).toHaveBeenCalledOnce();
		expect(toggleEraser).not.toHaveBeenCalled();

		pointer("pointerdown");
		pointer("pointerup");
		expect(toggleEraser).toHaveBeenCalledOnce();
	});

	it("ignores cancellation from a different pointer", () => {
		const { pointer, toggleEraser, scrollDOM } = makeEditor();
		pointer("pointerdown");
		pointer("pointerup");
		vi.advanceTimersByTime(50);
		pointer("pointerdown");
		pointer("pointercancel", 2);
		expect(scrollDOM.releasePointerCapture).toHaveBeenCalledTimes(1);
		pointer("pointerup");
		expect(toggleEraser).toHaveBeenCalledOnce();
	});

	it("allows a finger to scroll immediately after a Pencil contact is canceled", () => {
		const { pointer, scrollDOM } = makeEditor();
		const finger = { touchType: "direct" };
		const fingerMove = () => Object.assign(new Event("touchmove", { cancelable: true }), { changedTouches: [finger], touches: [finger] });
		pointer("pointerdown");
		expect(scrollDOM.dispatchEvent(fingerMove())).toBe(false);
		pointer("pointercancel");
		pointer("lostpointercapture");
		expect(scrollDOM.dispatchEvent(fingerMove())).toBe(true);
		expect(scrollDOM.releasePointerCapture).toHaveBeenCalledOnce();
	});
});

describe("free drawing without Ink spaces", () => {
	it.each(["rectangle", "triangle", "circle", "ellipse", "arrow", "line"] as const)("applies fill only to closed shapes (%s)", penShape => {
		const { pointer, addStroke } = makeEditor({ tool: "pen", penFeel: "notes", penShape, shapeFill: "light" });
		pointer("pointerdown", 1, 20, 60);
		pointer("pointermove", 1, 60, 100);
		pointer("pointerup", 1, 80, 110);
		expect(addStroke.mock.calls[0][1].fill).toBe(["arrow", "line"].includes(penShape) ? undefined : "light");
	});

	it("fills a freehand loop without snapping, leaving open curves and retraced lines alone", () => {
		const { pointer, addStroke } = makeEditor({ tool: "pen", shapeFill: "solid", shapeFillColor: "#FF8800",
			shapeSnap: false, smoothing: "off", doubleTapEraser: false });
		for (const [id, endX] of [[1, 23], [2, 60]]) {
			pointer("pointerdown", id, 20, 20);
			pointer("pointermove", id, 80, 30);
			pointer("pointermove", id, 60, 85);
			pointer("pointermove", id, 21, 60);
			pointer("pointerup", id, endX, 20);
		}
		pointer("pointerdown", 3, 10, 10);
		pointer("pointermove", 3, 70, 70);
		pointer("pointermove", 3, 40, 40);
		pointer("pointerup", 3, 10, 10);
		const [loop, open, line] = addStroke.mock.calls.map(([, stroke]) => stroke);
		expect(loop).toMatchObject({ color: "ink", fill: "solid", fillColor: "#FF8800" });
		expect(loop.shape).toBeUndefined();
		expect(loop.points.at(-1)).toEqual(loop.points[0]);
		expect(open.fill).toBeUndefined();
		expect(line.fill).toBeUndefined();
	});

	it("saves a stroke drawn below the note directly as line-anchored ink without creating a space", () => {
		const { pointer, addStroke } = makeEditor({ tool: "pen", penShape: "rectangle" });
		pointer("pointerdown", 1, 20, 60);
		pointer("pointermove", 1, 60, 100);
		pointer("pointerup", 1, 80, 110);
		expect(addStroke).toHaveBeenCalledOnce();
		const [, stroke] = addStroke.mock.calls[0];
		expect(stroke.space).toBeUndefined();
		expect(stroke.shape).toBe("rectangle");
		expect(stroke.points).toContainEqual([20, 60, 0.5]);
		expect(stroke.points).toContainEqual([80, 110, 0.5]);
	});

	it("records stylus tilt on tilted pen strokes and omits it when upright", () => {
		const { pointer, addStroke } = makeEditor({ tool: "pen", doubleTapEraser: false, tiltShading: true });
		// Upright stroke (< 38°): no tilts stored.
		pointer("pointerdown", 1, 10, 20, { tiltX: 15, tiltY: 0 });
		pointer("pointermove", 1, 50, 20, { tiltX: 15, tiltY: 0 });
		pointer("pointerup", 1, 70, 20, { tiltX: 15, tiltY: 0, pressure: 0 });
		expect(addStroke).toHaveBeenCalledTimes(1);
		expect(addStroke.mock.calls[0][1].tilts).toBeUndefined();

		// Tilted Apple Pencil (~60°): tilts recorded and persisted.
		pointer("pointerdown", 1, 10, 40, { tiltX: 60, tiltY: 0, pressure: 0.7 });
		pointer("pointermove", 1, 50, 40, { tiltX: 65, tiltY: 0, pressure: 0.8 });
		pointer("pointerup", 1, 70, 40, { tiltX: 65, tiltY: 0, pressure: 0 });
		expect(addStroke).toHaveBeenCalledTimes(2);
		const tilted = addStroke.mock.calls[1][1];
		expect(tilted.tilts).toBeDefined();
		expect(tilted.tilts!.length).toBe(tilted.points.length);
		expect(Math.max(...tilted.tilts!)).toBeGreaterThan(0.6);
		// Final point preserves last contact pressure rather than dropping to 0.5 on pointerup (smoothed from 0.7 toward 0.8 -> 0.735).
		expect(tilted.points[tilted.points.length - 1][2]).toBeCloseTo(0.735, 3);
	});

	it("keeps a tilted tap visible while waiting for a double tap and allows immediate finger scrolling", () => {
		const { pointer, touch, elements, addStroke } = makeEditor({ tool: "pen", penFeel: "notes", tiltShading: true });
		let frame: FrameRequestCallback | undefined;
		window.requestAnimationFrame = (cb) => { frame = cb; return 1; };
		pointer("pointerdown", 1, 20, 40, { tiltX: 65, pressure: 0.1 });
		frame!(16);
		const path = elements[elements.length - 1];
		const live = path.attrs.d;
		expect(live).toMatch(/^M.*Z$/);
		pointer("pointerup", 1, 20, 40, { pressure: 0 });
		expect(path.attrs.d).toBe(live);
		expect(addStroke).not.toHaveBeenCalled();
		expect(touch("touchstart", [1], [1])).toBe(true);
		expect(touch("touchmove", [1], [1], 40)).toBe(true);
		touch("touchend", [], [1], 40);
		vi.advanceTimersByTime(500);
		expect(addStroke).toHaveBeenCalledOnce();
		expect(path.attrs.d).toBe(live);
	});

	it("routes double-tap to custom doubleTapAction when configured", () => {
		const { pointer, runPencilGestureAction, toggleEraser } = makeEditor({ tool: "pen", doubleTapAction: "palette" });
		pointer("pointerdown");
		pointer("pointerup");
		vi.advanceTimersByTime(50);
		pointer("pointerdown");
		pointer("pointerup");
		expect(runPencilGestureAction).toHaveBeenCalledWith("palette");
		expect(toggleEraser).not.toHaveBeenCalled();
	});

	it("draws a fast turn up to the measured tip even with a long predicted tail", () => {
		const { pointer, elements, addStroke } = makeEditor({ tool: "pen", penFeel: "ball", doubleTapEraser: false });
		let frame: FrameRequestCallback | undefined;
		window.requestAnimationFrame = (cb) => { frame = cb; return 1; };
		pointer("pointerdown", 1, 10, 40);
		const path = elements[elements.length - 1];
		pointer("pointermove", 1, 80, 40, {
			getPredictedEvents: () => [{ clientX: 120, clientY: 40 } as PointerEvent],
		});
		frame!(16);
		expect(path.attrs.d).toMatch(/L80 40$/);
		pointer("pointermove", 1, 80, 70);
		pointer("pointerup", 1, 80, 70);
		expect(addStroke).toHaveBeenCalledOnce();
		expect(addStroke.mock.calls[0][1].points.at(-1)?.slice(0, 2)).toEqual([80, 70]);
	});

	it("keeps ruler/shape live stroke visibly stroked even when Apple Pencil is tilted", () => {
		let rafCb: FrameRequestCallback | null = null;
		const { pointer, elements, addStroke } = makeEditor({ tool: "pen", penShape: "line", doubleTapEraser: false, tiltShading: true });
		vi.stubGlobal("window", {
			setTimeout,
			clearTimeout,
			requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
				rafCb = cb;
				return 1;
			}),
			cancelAnimationFrame: vi.fn(),
		});
		// Tilted Apple Pencil (~60°): geometry line must stay a stroked centerline live, not fill-only.
		pointer("pointerdown", 1, 20, 40, { tiltX: 60, tiltY: 0, pressure: 0.7 });
		const liveEl = elements[elements.length - 1];
		pointer("pointermove", 1, 80, 40, { tiltX: 62, tiltY: 0, pressure: 0.7 });
		expect(rafCb).not.toBeNull();
		rafCb!(16);
		// Must have a non-empty SVG path AND visible stroke styling BEFORE pointerup.
		const dCalls = liveEl.setAttribute.mock.calls.filter(([k]) => k === "d");
		expect(dCalls.length).toBeGreaterThan(0);
		expect(dCalls[dCalls.length - 1][1]).toMatch(/^M20 40 .*L80 40$/);
		const cssCalls = liveEl.setCssProps.mock.calls;
		const lastCss = cssCalls[cssCalls.length - 1][0] as Record<string, string>;
		expect(lastCss.stroke).not.toBe("");
		expect(liveEl.setAttribute).toHaveBeenCalledWith("stroke-width", expect.any(String));

		pointer("pointerup", 1, 100, 40, { tiltX: 62, tiltY: 0, pressure: 0 });
		expect(addStroke).toHaveBeenCalledOnce();
		expect(addStroke.mock.calls[0][1].shape).toBe("line");
	});

	it("computes live zoomed scale in overlayOrigin when CSS zoom differs from cached CM6 scale", () => {
		vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "10", paddingTop: "20" }));
		const fakeView = {
			scaleX: 1,
			scaleY: 1,
			documentTop: 20,
			contentDOM: {
				offsetWidth: 500,
				offsetHeight: 1000,
				getBoundingClientRect: () => ({ left: 40, top: 10, width: 1000, height: 2000 }),
			},
		};
		const o = overlayOrigin(fakeView as unknown as EditorView);
		expect(o.sx).toBeCloseTo(2, 5);
		expect(o.sy).toBeCloseTo(2, 5);
		expect(o.x).toBeCloseTo(60, 5);
		expect(o.y).toBeCloseTo(50, 5);

		// Subpixel computed CSS height avoids integer offsetHeight drift on tall documents.
		const fakeEl = {
			offsetWidth: 500,
			offsetHeight: 15000, // rounded from 15000.45
		} as unknown as HTMLElement;
		const sub = elementBoxScale(
			fakeEl,
			{ width: 300, height: 15000.45 * 0.6 },
			1,
			1,
			{ width: "500px", height: "15000.45px", boxSizing: "border-box" } as unknown as CSSStyleDeclaration,
		);
		expect(sub.sx).toBeCloseTo(0.6, 7);
		expect(sub.sy).toBeCloseTo(0.6, 7);
	});

	it("returns unzoomed line top when CM6 scaleY is zoomed or stale", () => {
		vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingTop: "10" }));
		const lineEl = {
			classList: { contains: (c: string) => c === "cm-line" },
			closest: function (sel: string) {
				return sel === ".cm-line" ? this : null;
			},
			getBoundingClientRect: () => ({ left: 0, top: 100, width: 400, height: 48 }),
		};
		const fakeView = {
			scaleX: 1,
			scaleY: 1, // stale relative to 2x CSS zoom on contentDOM
			documentTop: 10,
			viewport: { from: 0, to: 100 },
			contentDOM: {
				offsetWidth: 500,
				offsetHeight: 1000,
				contains: (el: unknown) => el === lineEl,
				getBoundingClientRect: () => ({ left: 0, top: 20, width: 1000, height: 2000 }),
			},
			domAtPos: () => ({ node: { nodeType: 1, closest: (s: string) => lineEl.closest(s) }, offset: 0 }),
			lineBlockAt: () => ({ top: 480, bottom: 528 }),
		};
		// (100 - (20 + 10 * 2)) / 2 = 30 even though CM6 scaleY is stale and lineBlockAt is 480.
		expect(unzoomedLineTop(fakeView as unknown as EditorView, 20)).toBeCloseTo(30, 5);
		// Outside viewport falls back to dividing scaled heightMap by view.scaleY.
		const scaledFallbackView = { ...fakeView, scaleY: 2, viewport: { from: 50, to: 100 } };
		expect(unzoomedLineTop(scaledFallbackView as unknown as EditorView, 20)).toBeCloseTo(240, 5);
	});

	it("anchors and re-measures CharAnchors in unzoomed coordinates when view.scaleY is 2", () => {
		vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingTop: "0" }));
		const doc = EditorState.create({ doc: "First line\nSecond line" }).doc;
		const lineTopUnzoomed = [0, 24];
		const lineEl = {
			closest: () => lineEl,
			getBoundingClientRect: () => ({ left: 0, top: 48, width: 200, height: 48 }),
		};
		const fakeView = {
			state: { doc },
			scaleX: 2,
			scaleY: 2,
			documentTop: 0,
			defaultLineHeight: 48, // 2x zoomed CM6 heightOracle
			viewport: { from: 0, to: doc.length },
			contentDOM: {
				offsetWidth: 400,
				offsetHeight: 200,
				contains: () => true,
				getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 400 }),
			},
			domAtPos: (pos: number) => ({
				node: {
					nodeType: 3,
					parentElement: {
						closest: (sel: string) => (pos >= 11 && sel === ".cm-line" ? lineEl : null),
					},
				},
				offset: 0,
			}),
			lineBlockAt: (pos: number) => {
				const idx = doc.lineAt(pos).number - 1;
				const t = lineTopUnzoomed[idx] * 2;
				return { from: doc.line(idx + 1).from, top: t, bottom: t + 48 };
			},
			posAtCoords: () => 11,
			coordsAtPos: () => ({ left: 20, right: 36, top: 48, bottom: 96 }), // unzoomed: x=10, y=24, h=24
		};
		const charA = new CharAnchors(fakeView as unknown as EditorView);
		const stroke: Stroke = {
			id: "s1",
			tool: "pen",
			color: "ink",
			size: 2,
			anchor: { line: 1, hash: "" },
			points: [[12, 4, 0.5], [18, 12, 0.5]],
			pos: 11,
		};
		expect(charA.anchorUnit([stroke], { minX: 12, minY: 28, maxX: 18, maxY: 36 })).toBe(true);
		expect(stroke.char).toBeDefined();
		expect(stroke.char!.dy).toBeCloseTo(0, 5);
		expect(charA.shift(stroke)).toEqual([0, 0]);
		charA.invalidate();
		charA.measure([stroke]);
		expect(charA.shift(stroke)).toEqual([0, 0]);
	});

	it("renders and draws strokes in unzoomed coordinates when zoomed at 2x with scaleY=2", () => {
		const lines = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} content`);
		const state = EditorState.create({ doc: lines.join("\n") });
		const doc = state.doc;
		const elements: TestElement[] = [];
		const addStroke = vi.fn<(path: string, stroke: Stroke) => void>();
		const storedStroke: Stroke = {
			id: "existing",
			tool: "pen",
			color: "ink",
			size: 2,
			anchor: { line: 10, hash: "" },
			points: [[10, 5, 0.5], [30, 10, 0.5]],
			pos: doc.line(11).from,
		};
		let pendingMeasure: { read: (v: EditorView) => unknown; write: (v: unknown) => void } | null = null;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
		vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingRight: "0", paddingTop: "0", borderLeftWidth: "0", borderTopWidth: "0", borderRightWidth: "0" }));
		vi.stubGlobal("activeDocument", {
			createElementNS: () => {
				const el = new TestElement();
				elements.push(el);
				return el;
			},
			createRange: () => ({ setStart: vi.fn(), setEnd: vi.fn(), getClientRects: () => [] }),
		});
		const scrollDOM = Object.assign(new TestElement(), {
			scrollLeft: 0,
			scrollTop: 0,
			clientWidth: 400,
			clientHeight: 400,
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => true),
			releasePointerCapture: vi.fn(),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400, bottom: 400 }),
		});
		const contentDOM = Object.assign(new TestElement(), {
			clientWidth: 300,
			offsetWidth: 300,
			offsetHeight: 600,
			contains: () => false,
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 1200, bottom: 1200 }),
		});
		const view = {
			scrollDOM,
			contentDOM,
			state: {
				doc,
				selection: state.selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "Test.md" } } : undefined),
			},
			scaleX: 2,
			scaleY: 2,
			documentTop: 0,
			contentHeight: 1200,
			defaultLineHeight: 48,
			viewport: { from: doc.line(5).from, to: doc.length },
			posAtCoords: () => doc.line(11).from,
			coordsAtPos: () => ({ left: 20, right: 36, top: 480, bottom: 528 }),
			domAtPos: () => ({ node: { nodeType: 3, parentElement: { closest: () => null } }, offset: 0 }),
			lineBlockAt: (pos: number) => {
				const idx = doc.lineAt(pos).number - 1;
				const top = idx * 48; // 2x zoomed CM6 heightMap (unzoomed 24px/line)
				return { from: doc.line(idx + 1).from, top, bottom: top + 48 };
			},
			lineBlockAtHeight: (h: number) => {
				const idx = Math.max(0, Math.min(doc.lines - 1, Math.floor(h / 48)));
				const line = doc.line(idx + 1);
				return { from: line.from, top: idx * 48, bottom: (idx + 1) * 48 };
			},
			requestMeasure: vi.fn((spec: { read: (v: EditorView) => unknown; write: (v: unknown) => void }) => {
				pendingMeasure = spec;
			}),
		};
		const host = {
			store: {
				subscribe: vi.fn(),
				load: () => new Promise(() => {}),
				isLoaded: () => true,
				get: () => ({ version: 2, strokes: [storedStroke] }),
				allStrokes: () => [storedStroke],
				setContentWidth: vi.fn(),
				addStroke,
			},
			getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), tool: "pen", doubleTapEraser: false }),
			registerInkView: vi.fn(),
			penSeen: vi.fn(),
			deskSelect: () => null,
			selectionToolActive: () => false,
		};
		const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
		ink.setZoom(2);
		expect(pendingMeasure).not.toBeNull();
		pendingMeasure!.write(pendingMeasure!.read(view as unknown as EditorView));

		// Existing stroke on line 11 (unzoomed top = 240, scaled lineBlockAt = 480) must render at translate(0 240).
		const pathTransforms = elements
			.flatMap((el) => el.setAttribute.mock.calls.filter(([k]) => k === "transform").map(([, v]) => String(v)));
		expect(pathTransforms).toContain("translate(0 240)");
		expect(pathTransforms).not.toContain("translate(0 480)");

		// Drawing while zoomed at 2x: clientY=490 maps to overlayY=245 -> anchored to line 11 (top=240), point y=5.
		const svgEl = elements[0];
		Object.defineProperty(svgEl, "getBoundingClientRect", {
			value: () => ({ left: 0, top: 0, width: 600, height: 1200, bottom: 1200 }),
		});
		const dispatch = (type: string, clientX: number, clientY: number) =>
			scrollDOM.dispatchEvent(
				Object.assign(new Event(type, { cancelable: true }), {
					pointerId: 7,
					pointerType: "pen",
					button: 0,
					buttons: type === "pointerup" ? 0 : 1,
					clientX,
					clientY,
					pressure: 0.5,
					tiltX: 0,
					tiltY: 0,
				}),
			);
		dispatch("pointerdown", 60, 490);
		dispatch("pointermove", 360, 500);
		dispatch("pointerup", 360, 500);
		expect(addStroke).toHaveBeenCalledOnce();
		const created = addStroke.mock.calls[0][1];
		expect(created.pos).toBe(doc.line(11).from);
		expect(created.points[0][0]).toBeCloseTo(30, 5);
		expect(created.points[0][1]).toBeCloseTo(5, 5);
	});

	it("scales page guide visible width into unzoomed layout coordinates under zoom and resets zoom when switching notes", () => {
		const docA = EditorState.create({ doc: "Note A" }).doc;
		const docB = EditorState.create({ doc: "Note B" }).doc;
		let currentPath = "NoteA.md";
		let currentDoc = docA;
		const elements: TestElement[] = [];
		let pendingMeasure: { read: (v: EditorView) => unknown; write: (v: unknown) => void } | null = null;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
		vi.stubGlobal("getComputedStyle", () => ({
			paddingLeft: "0",
			paddingRight: "0",
			paddingTop: "0",
			borderLeftWidth: "0",
			borderTopWidth: "0",
			borderRightWidth: "0",
		}));
		vi.stubGlobal("activeDocument", {
			createElementNS: () => {
				const el = Object.assign(new TestElement(), { textContent: "" });
				elements.push(el);
				return el;
			},
		});
		const scrollDOM = Object.assign(new TestElement(), {
			scrollLeft: 0,
			scrollTop: 0,
			clientWidth: 800,
			clientHeight: 900,
			offsetWidth: 800,
			offsetHeight: 900,
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => true),
			releasePointerCapture: vi.fn(),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 900, bottom: 900 }),
		});
		let currentZoom = 1;
		const contentDOM = Object.assign(new TestElement(), {
			clientWidth: 700,
			offsetWidth: 700,
			offsetHeight: 1200,
			contains: () => false,
			getBoundingClientRect: () => ({
				left: 40 * currentZoom,
				top: 0,
				width: 700 * currentZoom,
				height: 1200 * currentZoom,
				bottom: 1200 * currentZoom,
			}),
		});
		const sizer = Object.assign(new TestElement(), {
			offsetLeft: 0,
			offsetTop: 0,
			offsetWidth: 780,
			offsetHeight: 1200,
			classList: Object.assign(new Set<string>(["cm-sizer"]), {
				add: vi.fn(),
				remove: vi.fn(),
				toggle: vi.fn(),
				contains: (c: string) => c === "cm-sizer",
			}),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 780 * currentZoom, height: 1200 * currentZoom }),
		});
		Object.assign(scrollDOM, { children: [sizer] });
		const view = {
			scrollDOM,
			contentDOM,
			state: {
				get doc() {
					return currentDoc;
				},
				selection: EditorState.create({ doc: "Note A" }).selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: currentPath } } : undefined),
			},
			scaleX: 1,
			scaleY: 1,
			documentTop: 0,
			contentHeight: 1200,
			defaultLineHeight: 24,
			viewport: { from: 0, to: 6 },
			lineBlockAt: () => ({ from: 0, top: 0, bottom: 24 }),
			lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 24 }),
			requestMeasure: vi.fn((spec: { read: (v: EditorView) => unknown; write: (v: unknown) => void }) => {
				pendingMeasure = spec;
			}),
		};
		const host = {
			store: {
				subscribe: vi.fn(() => () => {}),
				load: () => new Promise(() => {}),
				isLoaded: () => true,
				get: emptyInk,
				allStrokes: () => [],
				setContentWidth: vi.fn(),
			},
			getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), pageGuide: "A4" as const }),
			registerInkView: vi.fn(),
			isRenaming: () => false,
			penSeen: vi.fn(),
			deskSelect: () => null,
			selectionToolActive: () => false,
		};
		const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
		const gGuides = elements.find((e) => e.setAttribute.mock.calls.some(([k, v]) => k === "class" && v === "pl-guides"))!;
		const guideChildren: TestElement[] = [];
		gGuides.appendChild.mockImplementation((el: TestElement) => {
			guideChildren.push(el);
			return el;
		});
		gGuides.replaceChildren.mockImplementation(() => {
			guideChildren.length = 0;
		});

		// Zoom to 2x: viewport is 800 screen px = 400 unzoomed sizer px; geo.left = 40 -> visible sheet width = 360.
		currentZoom = 2;
		ink.setZoom(2);
		pendingMeasure!.write(pendingMeasure!.read(view as unknown as EditorView));
		const endLabelAt2x = guideChildren.find((c) => (c as unknown as { textContent?: string }).textContent?.includes("Page 2"));
		expect(endLabelAt2x).toBeDefined();
		const labelXCalls2x = endLabelAt2x!.setAttribute.mock.calls.filter(([k]) => k === "x").map(([, v]) => Number(v));
		// Must be placed inside the 360px visible unzoomed width (~352), NOT at 710 (which assumed 800 unzoomed px).
		expect(labelXCalls2x[labelXCalls2x.length - 1]).toBeLessThan(360);

		// Zoom out to 0.5x: viewport is 800 screen px = 1600 unzoomed sizer px -> right shade must extend past paperRight (~756) to 1560.
		currentZoom = 0.5;
		ink.setZoom(0.5);
		pendingMeasure!.write(pendingMeasure!.read(view as unknown as EditorView));
		const rightShade = guideChildren.find((c) =>
			c.setAttribute.mock.calls.some(([k, v]) => k === "x" && Number(v) > 700),
		);
		expect(rightShade).toBeDefined();
		const shadeWidth = Number(rightShade!.setAttribute.mock.calls.find(([k]) => k === "width")![1]);
		expect(shadeWidth).toBeGreaterThan(700);

		// Switching to another note inside the same InkView must reset zoom back to 100%.
		currentPath = "NoteB.md";
		currentDoc = docB;
		currentZoom = 1;
		ink.update({
			docChanged: true,
			geometryChanged: false,
			viewportChanged: false,
			heightChanged: false,
			selectionSet: false,
			startState: { doc: docA },
			changes: { iterChangedRanges: (fn: (a: number, b: number) => void) => fn(0, docA.length) },
		} as unknown as ViewUpdate);
		expect(ink.getZoom()).toBe(1);
	});

	it("keeps .cm-sizer left edge >= .cm-scroller left when zooming in 3 steps to ~152% (issue #11)", () => {
		const doc = EditorState.create({ doc: "Zeile 1: Dies ist ein längerer Absatz\nZeile 2: Noch eine Zeile" }).doc;
		const createdDivs: TestElement[] = [];
		const scrollerLeft = 344;
		const scrollerClientW = 924;
		const padL = 32;
		const padR = 32;
		const baseSizerW = 700;

		let sizerCss: Record<string, string> = {};
		const sizer = Object.assign(new TestElement(), {
			classList: {
				add: vi.fn(),
				remove: vi.fn(),
				toggle: vi.fn(),
				contains: (c: string) => c === "cm-sizer",
			},
			offsetWidth: baseSizerW,
			offsetHeight: 800,
			offsetTop: 0,
			setCssProps: vi.fn((props: Record<string, string>) => {
				sizerCss = { ...sizerCss, ...props };
			}),
		});

		const scrollDOM = Object.assign(new TestElement(), {
			scrollLeft: 0,
			scrollTop: 0,
			clientWidth: scrollerClientW,
			clientHeight: 800,
			offsetWidth: 936,
			offsetHeight: 800,
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => true),
			releasePointerCapture: vi.fn(),
			getBoundingClientRect: () => ({ left: scrollerLeft, top: 0, width: 936, height: 800, bottom: 800 }),
			createDiv: vi.fn(() => {
				const div = Object.assign(new TestElement(), { isConnected: true });
				createdDivs.push(div);
				return div;
			}),
		});

		const currentZoom = () => {
			return Number(sizerCss["--pl-zoom-scale"]) || 1;
		};
		const sizerOffsetLeft = () => {
			if (sizerCss["--pl-zoom-margin-left"] !== undefined && sizerCss["--pl-zoom-margin-left"] !== "") {
				return padL + parseFloat(sizerCss["--pl-zoom-margin-left"]);
			}
			return (scrollDOM.clientWidth - baseSizerW) / 2;
		};
		Object.defineProperty(sizer, "offsetLeft", {
			get: () => sizerOffsetLeft(),
		});
		Object.defineProperty(sizer, "getBoundingClientRect", {
			value: () => {
				const z = currentZoom();
				const left = scrollerLeft + sizerOffsetLeft() - scrollDOM.scrollLeft;
				return { left, top: -scrollDOM.scrollTop, width: baseSizerW * z, height: 800 * z, bottom: 800 * z - scrollDOM.scrollTop };
			},
		});

		const contentDOM = Object.assign(new TestElement(), {
			parentElement: sizer,
			clientWidth: baseSizerW,
			offsetWidth: baseSizerW,
			offsetHeight: 800,
			contains: () => false,
			getBoundingClientRect: () => sizer.getBoundingClientRect(),
		});

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
		vi.stubGlobal("getComputedStyle", (el: unknown) => {
			if (el === scrollDOM) return { paddingLeft: String(padL), paddingRight: String(padR), paddingTop: "0" };
			return { paddingLeft: "0", paddingRight: "0", paddingTop: "0", borderLeftWidth: "0", borderTopWidth: "0", borderRightWidth: "0" };
		});
		vi.stubGlobal("activeDocument", {
			createElementNS: () => new TestElement(),
		});

		const view = {
			scrollDOM,
			contentDOM,
			state: {
				doc,
				selection: EditorState.create({ doc: doc.toString() }).selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "Lang-Notiz.md" } } : undefined),
			},
			scaleX: 1,
			scaleY: 1,
			documentTop: 0,
			contentHeight: 800,
			defaultLineHeight: 24,
			viewport: { from: 0, to: doc.length },
			lineBlockAt: () => ({ from: 0, top: 0, bottom: 24 }),
			lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 24 }),
			requestMeasure: vi.fn(),
		};
		const host = {
			store: {
				subscribe: vi.fn(),
				load: () => new Promise(() => {}),
				isLoaded: () => true,
				get: emptyInk,
				allStrokes: () => [],
				setContentWidth: vi.fn(),
			},
			getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), pageGuide: "A4" as const, tool: "pen" as const }),
			registerInkView: vi.fn(),
			penSeen: vi.fn(),
			deskSelect: () => null,
			selectionToolActive: () => false,
		};

		const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
		// Step 1 (115%): still fits inside inner width (805 <= 860), centered without horizontal scroll.
		ink.zoomIn();
		expect(scrollDOM.scrollLeft).toBe(0);
		expect(sizer.getBoundingClientRect().left).toBeGreaterThanOrEqual(scrollerLeft);

		// Steps 2 & 3 (~132% and ~152%): wider than viewport, margin collapses to 0 and left edge stays >= scroller.left.
		ink.zoomIn();
		ink.zoomIn();
		expect(ink.getZoom()).toBeCloseTo(1.52, 3);
		expect(scrollDOM.scrollLeft).toBe(0);
		const rect152 = sizer.getBoundingClientRect() as { left: number; top: number; width: number; height: number; bottom: number };
		expect(rect152.left).toBe(scrollerLeft + padL);
		expect(rect152.left).toBeGreaterThanOrEqual(scrollerLeft);
		expect(rect152.width).toBeCloseTo(baseSizerW * 1.52, 1);
		expect(sizer.classList.toggle).toHaveBeenCalledWith("pl-zoom-target", true);
		expect(sizerCss["--pl-zoom-margin-left"]).toBe("0px");

		// Spacer allows scrolling across the entire zoomed width (including right print margin).
		const spacer = createdDivs[0];
		expect(parseFloat(spacer.style.width)).toBeGreaterThanOrEqual(Math.ceil(padL + baseSizerW * 1.52 + padR));

		// When the user has panned horizontally right, zoomIn/zoomOut anchors the left edge cleanly.
		scrollDOM.scrollLeft = 150;
		ink.zoomIn();
		expect(scrollDOM.scrollLeft).toBeGreaterThan(150);
		ink.zoomOut();
		expect(scrollDOM.scrollLeft).toBeCloseTo(150, 1);

		// Ctrl+Wheel zooming around viewport center keeps marginLeft=0 so scrolling back to scrollLeft=0 reaches the left edge.
		ink.resetZoom();
		scrollDOM.dispatchEvent(
			Object.assign(new Event("wheel", { cancelable: true }), {
				ctrlKey: true,
				deltaY: -120,
				clientX: scrollerLeft + scrollerClientW / 2,
				clientY: 400,
			}),
		);
		expect(ink.getZoom()).toBeGreaterThan(1);
		scrollDOM.scrollLeft = 0;
		expect(sizer.getBoundingClientRect().left).toBeGreaterThanOrEqual(scrollerLeft);

		// Resetting to 100% clears zoom styles and restores scrollLeft=0.
		ink.resetZoom();
		expect(ink.getZoom()).toBe(1);
		expect(scrollDOM.scrollLeft).toBe(0);
		expect(sizerCss["--pl-zoom-margin-left"]).toBe("");
		expect(sizer.classList.toggle).toHaveBeenLastCalledWith("pl-zoom-target", false);
		expect(spacer.remove).toHaveBeenCalledOnce();

		// In portrait the sizer fills the available width at 100%, with no initial auto-margin.
		scrollDOM.clientWidth = baseSizerW + padL + padR;
		ink.setZoom(2);
		scrollDOM.scrollLeft = 250;
		scrollDOM.scrollTop = 500;
		const focal = { x: scrollerLeft + 100, y: 200 };
		ink.setZoom(1, focal);
		expect(scrollDOM.scrollTop).toBe(150);
		ink.setZoom(2);
		scrollDOM.scrollLeft = 250;
		ink.setZoom(0.9, focal);
		expect(scrollDOM.scrollLeft).toBe(0);
		expect(sizer.getBoundingClientRect().left).toBeCloseTo(scrollerLeft + padL + 35);
	});
});

describe("geometry guide transient drag and reset", () => {
	it("keeps ruler rotation transient during pointermove and persists once on pointerup", () => {
		const { guideRotateGrip, guideLabels, updateSettings, getSettings, dispatchOn } = makeGuideEditor({
			ruler: true,
			rulerAngle: 0,
		});
		// Guide origin defaults to [250, 180] in a 500x800 view.
		dispatchOn(guideRotateGrip, "pointerdown", 1, 458, 180, "mouse");
		dispatchOn(guideRotateGrip, "pointermove", 1, 397, 327, "mouse"); // ~45°
		dispatchOn(guideRotateGrip, "pointermove", 1, 250, 388, "mouse"); // 90°
		expect(updateSettings).not.toHaveBeenCalled();
		expect(getSettings().rulerAngle).toBe(0);
		expect(guideLabels.children.some((el) => el.textContent === "90°")).toBe(true);

		dispatchOn(guideRotateGrip, "pointerup", 1, 250, 388, "mouse");
		dispatchOn(guideRotateGrip, "lostpointercapture", 1, 250, 388, "mouse");
		expect(updateSettings).toHaveBeenCalledTimes(1);
		expect(updateSettings).toHaveBeenCalledWith({ rulerAngle: 90 });
		expect(getSettings().rulerAngle).toBe(90);
	});

	it("persists set square rotation once on pointercancel and ignores subsequent lostpointercapture", () => {
		const { guideRotateGrip, guideLabels, updateSettings, dispatchOn } = makeGuideEditor({
			setSquare: true,
			setSquareAngle: 0,
		});
		dispatchOn(guideRotateGrip, "pointerdown", 2, 430, 180, "touch");
		dispatchOn(guideRotateGrip, "pointermove", 2, 377, 307, "touch"); // ~45°
		expect(updateSettings).not.toHaveBeenCalled();
		expect(guideLabels.children.some((el) => el.textContent === "45°")).toBe(true);

		dispatchOn(guideRotateGrip, "pointercancel", 2, 377, 307, "touch");
		dispatchOn(guideRotateGrip, "lostpointercapture", 2, 377, 307, "touch");
		expect(updateSettings).toHaveBeenCalledTimes(1);
		expect(updateSettings).toHaveBeenCalledWith({ setSquareAngle: 45 });
	});

	it("keeps compass radius transient during pointermove and persists once on pointerup", () => {
		const { guideRotateGrip, guideLabels, updateSettings, getSettings, dispatchOn } = makeGuideEditor({
			compass: true,
			compassRadius: 100,
		});
		dispatchOn(guideRotateGrip, "pointerdown", 3, 350, 180, "mouse");
		dispatchOn(guideRotateGrip, "pointermove", 3, 390, 180, "mouse"); // r = 140
		dispatchOn(guideRotateGrip, "pointermove", 3, 410, 180, "mouse"); // r = 160
		expect(updateSettings).not.toHaveBeenCalled();
		expect(getSettings().compassRadius).toBe(100);
		expect(guideLabels.children.some((el) => el.textContent === "r = 4.2 cm")).toBe(true);

		dispatchOn(guideRotateGrip, "pointerup", 3, 410, 180, "mouse");
		expect(updateSettings).toHaveBeenCalledTimes(1);
		expect(updateSettings).toHaveBeenCalledWith({ compassRadius: 160 });
	});

	it("keeps two-finger pinch rotation transient during pointermove and persists once when pinch ends", () => {
		const { guideOutline, guideLabels, updateSettings, dispatchOn } = makeGuideEditor({
			ruler: true,
			rulerAngle: 0,
		});
		dispatchOn(guideOutline, "pointerdown", 10, 210, 180, "touch");
		dispatchOn(guideOutline, "pointerdown", 11, 290, 180, "touch");
		dispatchOn(guideOutline, "pointermove", 10, 250, 140, "touch");
		dispatchOn(guideOutline, "pointermove", 11, 250, 220, "touch"); // rotated +90°
		expect(updateSettings).not.toHaveBeenCalled();
		expect(guideLabels.children.some((el) => el.textContent === "90°")).toBe(true);

		dispatchOn(guideOutline, "pointerup", 10, 250, 140, "touch");
		dispatchOn(guideOutline, "pointerup", 11, 250, 220, "touch");
		expect(updateSettings).toHaveBeenCalledTimes(1);
		expect(updateSettings).toHaveBeenCalledWith({ rulerAngle: 90 });
	});

	it("keeps two-finger compass pinch-resize transient during pointermove and persists once on pointercancel", () => {
		const { guideOutline, guideLabels, updateSettings, dispatchOn } = makeGuideEditor({
			compass: true,
			compassRadius: 100,
		});
		dispatchOn(guideOutline, "pointerdown", 10, 200, 180, "touch");
		dispatchOn(guideOutline, "pointerdown", 11, 300, 180, "touch"); // dist = 100
		dispatchOn(guideOutline, "pointermove", 10, 175, 180, "touch");
		dispatchOn(guideOutline, "pointermove", 11, 325, 180, "touch"); // dist = 150 -> r = 150
		expect(updateSettings).not.toHaveBeenCalled();
		expect(guideLabels.children.some((el) => el.textContent === "r = 4.0 cm")).toBe(true);

		dispatchOn(guideOutline, "pointercancel", 10, 175, 180, "touch");
		dispatchOn(guideOutline, "pointerup", 11, 325, 180, "touch");
		expect(updateSettings).toHaveBeenCalledTimes(1);
		expect(updateSettings).toHaveBeenCalledWith({ compassRadius: 150 });
	});

	it("resets the ruler angle to 0° when clicking the 0° button even if already at 0°", () => {
		const { guideResetBtn, updateSettings, getSettings, dispatchOn } = makeGuideEditor({
			ruler: true,
			rulerAngle: 0,
		});
		dispatchOn(guideResetBtn, "pointerdown", 1, 200, 226, "touch");
		expect(updateSettings).toHaveBeenCalledWith({ rulerAngle: 0 });
		expect(getSettings().rulerAngle).toBe(0);
	});

	it("resets a rotated ruler angle back to 0° when clicking the 0° button", () => {
		const { guideResetBtn, updateSettings, getSettings, dispatchOn } = makeGuideEditor({
			ruler: true,
			rulerAngle: 45,
		});
		dispatchOn(guideResetBtn, "pointerdown", 1, 200, 226, "touch");
		expect(updateSettings).toHaveBeenCalledWith({ rulerAngle: 0 });
		expect(getSettings().rulerAngle).toBe(0);
	});
});

describe("iPad touch and Pencil event sequences", () => {
	it("keeps selection touches out of the side drawers through touchend, then allows scrolling", () => {
		const { ink, pointer, scrollDOM, touch } = makeEditor({ tool: "pen" });
		vi.spyOn(ink["selMenu"], "render").mockImplementation(() => {});
		ink["selection"] = [{ id: "shape", tool: "pen", color: "ink", size: 2,
			anchor: { line: 0, hash: "" }, points: [[10, 10, 0.5], [90, 90, 0.5]] }];
		const finger = { pointerType: "touch", isPrimary: true };
		pointer("pointerdown", 1, 50, 50, finger);
		const drag = (type: string) => {
			const contact = { identifier: 1, clientX: 50, clientY: 50 };
			const event = Object.assign(new Event(type, { cancelable: true }), {
				touches: type === "touchend" ? [] : [contact], changedTouches: [contact],
			});
			const stop = vi.spyOn(event, "stopPropagation");
			scrollDOM.dispatchEvent(event);
			expect(stop).toHaveBeenCalled();
			expect(event.defaultPrevented).toBe(true);
		};
		drag("touchstart");
		drag("touchmove");
		pointer("pointercancel", 1, 65, 50, finger);
		drag("touchend");
		expect(touch("touchstart", [2], [2])).toBe(true);
		expect(touch("touchmove", [2], [2], 80)).toBe(true);
	});

	it("routes single taps to selection in ink mode and creates boxes only with Text", () => {
		const settings: Partial<PencilSettings> = { tool: "pen", paperInput: "ink" };
		const { pointer, ink } = makeEditor(settings);
		const select = vi.spyOn(ink["boxLayer"], "selectAt");
		const open = vi.spyOn(ink["boxLayer"], "openAt").mockImplementation(() => {});
		const tap = () => {
			const finger = { pointerType: "touch", isPrimary: true };
			pointer("pointerdown", 1, 25, 30, finger);
			pointer("pointerup", 1, 25, 30, finger);
			// Node's EventTarget runs listeners in registration order, without a DOM capture phase.
			ink["onCompatMouse"](Object.assign(new Event("click", { cancelable: true }), { button: 0, clientX: 25, clientY: 30 }));
		};
		tap();
		expect(select).toHaveBeenCalledOnce();
		expect(open).not.toHaveBeenCalled();
		settings.paperInput = "text";
		ink.refresh();
		tap();
		expect(open).toHaveBeenCalledOnce();
	});

	it("ignores drags, cancelled taps and second fingers during selection", () => {
		const { pointer, ink } = makeEditor({ tool: "pen" });
		const select = vi.spyOn(ink["boxLayer"], "selectAt");
		const finger = { pointerType: "touch", isPrimary: true };
		pointer("pointerdown", 1, 25, 30, finger);
		pointer("pointermove", 1, 25, 68, finger);
		pointer("pointerup", 1, 25, 30, finger);
		pointer("pointerdown", 2, 25, 30, finger);
		pointer("pointercancel", 2, 25, 30, finger);
		pointer("pointerdown", 3, 25, 30, finger);
		pointer("pointerdown", 4, 55, 30, { ...finger, isPrimary: false });
		pointer("pointerup", 4, 55, 30, { ...finger, isPrimary: false });
		pointer("pointerup", 3, 25, 30, finger);
		expect(select).not.toHaveBeenCalled();
	});

	it("allows one-finger scrolling immediately between two Pencil strokes while zoomed", () => {
		const { pointer, touch, ink, addStroke } = makeEditor({ tool: "pen", doubleTapEraser: false });
		ink.setZoom(1.5);
		pointer("pointerdown", 1, 10, 20);
		pointer("pointermove", 1, 35, 40);
		pointer("pointerup", 1, 60, 55);
		expect(touch("touchstart", [2], [2])).toBe(true);
		expect(touch("touchmove", [2], [2], 90)).toBe(true);
		touch("touchend", [], [2], 90);
		pointer("pointerdown", 1, 20, 40);
		pointer("pointerup", 1, 70, 80);
		expect(addStroke).toHaveBeenCalledTimes(2);
		expect(ink.getZoom()).toBe(1.5);
	});

	it("recognizes stationary two- and three-finger taps on the final lift", () => {
		const { touch, history, ink } = makeEditor();
		for (const count of [2, 3]) {
			const down: number[] = [];
			for (let id = 1; id <= count; id++) {
				down.push(id);
				touch("touchstart", down, [id]);
			}
			while (down.length) {
				const lifted = down.shift()!;
				touch("touchend", down, [lifted]);
			}
		}
		expect(history.undo).toHaveBeenCalledExactlyOnceWith("Test.md");
		expect(history.redo).toHaveBeenCalledExactlyOnceWith("Test.md");
		expect(ink.getZoom()).toBe(1);
	});

	it("zooms on a fast first move and ignores a replacement pair until a fresh gesture", () => {
		const { touch, history, ink } = makeEditor();
		touch("touchstart", [1, 2], [1, 2]);
		touch("touchmove", [1, 2], [2], 100);
		const zoom = ink.getZoom();
		expect(zoom).toBeCloseTo(2 / 1.02, 3);
		touch("touchstart", [1, 2, 3], [3], 100);
		touch("touchend", [1, 3], [2], 100);
		touch("touchmove", [1, 3], [3]);
		expect(ink.getZoom()).toBe(zoom);
		touch("touchend", [], [1, 3]);
		expect(history.undo).not.toHaveBeenCalled();
		expect(history.redo).not.toHaveBeenCalled();
		expect(touch("touchstart", [4], [4])).toBe(true);
		expect(touch("touchmove", [4], [4])).toBe(true);
	});

	it("responds immediately when the pinch reverses at either zoom limit", () => {
		const { touch, ink } = makeEditor();
		touch("touchstart", [1, 2], [1, 2]);
		touch("touchmove", [1, 2], [2], 400);
		expect(ink.getZoom()).toBe(3);
		touch("touchmove", [1, 2], [2], 350);
		expect(ink.getZoom()).toBeCloseTo(2.7, 3);
		touch("touchmove", [1, 2], [2], -50);
		expect(ink.getZoom()).toBe(0.5);
		touch("touchmove", [1, 2], [2], -40);
		expect(ink.getZoom()).toBeCloseTo(0.6, 3);
	});

	it("does not undo a canceled tap or a small pinch whose fingers moved less than the tap tolerance", () => {
		const { touch, history, ink } = makeEditor();
		touch("touchstart", [1, 2], [1, 2]);
		touch("touchcancel", [1], [2]);
		touch("touchend", [], [1]);
		touch("touchstart", [1, 2], [1, 2]);
		touch("touchmove", [1, 2], [2], 6);
		touch("touchend", [], [1, 2], 6);
		expect(ink.getZoom()).toBeGreaterThan(1);
		expect(history.undo).not.toHaveBeenCalled();
	});

	it("pinch-to-zoom works with realistic iPad finger radii (35-45 px) and does not get blocked as palm", () => {
		const { scrollDOM, ink } = makeEditor({ tool: "pen", doubleTapEraser: false });
		const touchStart = Object.assign(new Event("touchstart", { cancelable: true }), {
			touches: [
				{ touchType: "direct", identifier: 1, clientX: 100, clientY: 200, radiusX: 38, radiusY: 40 },
				{ touchType: "direct", identifier: 2, clientX: 200, clientY: 200, radiusX: 36, radiusY: 39 },
			],
			changedTouches: [
				{ touchType: "direct", identifier: 2, clientX: 200, clientY: 200, radiusX: 36, radiusY: 39 },
			],
		});
		scrollDOM.dispatchEvent(touchStart);
		const touchMoveActivate = Object.assign(new Event("touchmove", { cancelable: true }), {
			touches: [
				{ touchType: "direct", identifier: 1, clientX: 95, clientY: 200, radiusX: 38, radiusY: 40 },
				{ touchType: "direct", identifier: 2, clientX: 205, clientY: 200, radiusX: 36, radiusY: 39 },
			],
			changedTouches: [
				{ touchType: "direct", identifier: 2, clientX: 205, clientY: 200, radiusX: 36, radiusY: 39 },
			],
		});
		scrollDOM.dispatchEvent(touchMoveActivate);
		const touchMoveZoom = Object.assign(new Event("touchmove", { cancelable: true }), {
			touches: [
				{ touchType: "direct", identifier: 1, clientX: 40, clientY: 200, radiusX: 38, radiusY: 40 },
				{ touchType: "direct", identifier: 2, clientX: 260, clientY: 200, radiusX: 36, radiusY: 39 },
			],
			changedTouches: [
				{ touchType: "direct", identifier: 2, clientX: 260, clientY: 200, radiusX: 36, radiusY: 39 },
			],
		});
		scrollDOM.dispatchEvent(touchMoveZoom);
		expect(ink.getZoom()).toBeGreaterThan(1.5);
	});

	it("recovers from a dropped pointerup on consecutive pen strokes reusing the same pointerId and unlocks finger scrolling", () => {
		const { pointer, scrollDOM, addStroke } = makeEditor({ tool: "pen", doubleTapEraser: false });
		// First stroke with pointerId=1 drops pointerup.
		pointer("pointerdown", 1, 20, 20);
		pointer("pointermove", 1, 60, 20);

		// Second stroke reuses pointerId=1 on iPadOS -> must recover cleanly and commit.
		pointer("pointerdown", 1, 25, 40);
		pointer("pointermove", 1, 80, 40);
		pointer("pointerup", 1, 80, 40);
		expect(addStroke).toHaveBeenCalledTimes(1);

		// Another dropped pointerup followed by idle >250ms then finger touch must allow scrolling.
		pointer("pointerdown", 1, 30, 60);
		pointer("pointermove", 1, 70, 60);
		vi.advanceTimersByTime(300);
		const finger = { touchType: "direct", identifier: 9, clientX: 150, clientY: 300, radiusX: 35, radiusY: 35 };
		scrollDOM.dispatchEvent(
			Object.assign(new Event("touchstart", { cancelable: true }), {
				touches: [finger],
				changedTouches: [finger],
			}),
		);
		const tm = Object.assign(new Event("touchmove", { cancelable: true }), {
			touches: [{ ...finger, clientY: 220 }],
			changedTouches: [{ ...finger, clientY: 220 }],
		});
		expect(scrollDOM.dispatchEvent(tm)).toBe(true);
	});

	it("keeps canvas bottom padding stable (no feedback oscillation) and expands downward as strokes are drawn", () => {
		const doc = EditorState.create({ doc: "Short note" }).doc;
		let appliedPadBottom = 0;
		const strokes: Stroke[] = [];
		let pendingMeasure: { read: (v: EditorView) => unknown; write: (v: unknown) => void } | null = null;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
		vi.stubGlobal("getComputedStyle", () => ({
			paddingLeft: "0",
			paddingRight: "0",
			paddingTop: "0",
			borderLeftWidth: "0",
			borderTopWidth: "0",
			borderRightWidth: "0",
		}));
		vi.stubGlobal("activeDocument", { createElementNS: () => new TestElement() });
		const scrollDOM = Object.assign(new TestElement(), {
			scrollLeft: 0,
			scrollTop: 0,
			clientWidth: 800,
			clientHeight: 900,
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => true),
			releasePointerCapture: vi.fn(),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 900, bottom: 900 }),
		});
		const contentDOM = Object.assign(new TestElement(), {
			clientWidth: 700,
			offsetWidth: 700,
			get offsetHeight() {
				return 40 + appliedPadBottom;
			},
			setCssProps: vi.fn((props: Record<string, string>) => {
				if (props["--pl-canvas-pad-bottom"]) appliedPadBottom = parseFloat(props["--pl-canvas-pad-bottom"]) || 0;
			}),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 700, height: 40 + appliedPadBottom, bottom: 40 + appliedPadBottom }),
		});
		const view = {
			scrollDOM,
			contentDOM,
			state: {
				doc,
				selection: EditorState.create({ doc: doc.toString() }).selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "Scroll.md" } } : undefined),
			},
			scaleX: 1,
			scaleY: 1,
			documentTop: 0,
			// Mirror real CM6: contentHeight = docHeight + paddingTop + paddingBottom
			get contentHeight() {
				return 40 + appliedPadBottom;
			},
			get documentPadding() {
				return { top: 0, bottom: appliedPadBottom };
			},
			viewport: { from: 0, to: doc.length },
			lineBlockAt: () => ({ from: 0, top: 0, bottom: 40 }),
			lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 40 }),
			requestMeasure: vi.fn((spec: { read: (v: EditorView) => unknown; write: (v: unknown) => void }) => {
				pendingMeasure = spec;
			}),
		};
		const host = {
			store: {
				subscribe: vi.fn(),
				load: () => new Promise(() => {}),
				isLoaded: () => true,
				get: () => ({ version: 2, strokes }),
				allStrokes: () => strokes,
				setContentWidth: vi.fn(),
				addStroke: vi.fn((_p: string, s: Stroke) => strokes.push(s)),
			},
			getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), pageGuide: "A4" as const, tool: "pen" as const, doubleTapEraser: false }),
			registerInkView: vi.fn(),
			penSeen: vi.fn(),
			deskSelect: () => null,
			selectionToolActive: () => false,
		};
		const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);
		const flush = () => {
			if (!pendingMeasure) return;
			const m = pendingMeasure;
			pendingMeasure = null;
			m.write(m.read(view as unknown as EditorView));
		};
		flush();
		const initialPad = appliedPadBottom;
		// One sheet initially. Additional blank sheets are now appended explicitly.
		expect(initialPad).toBe(pageGuideMetrics("A4")!.height - 40);

		// Subsequent measure cycles must NOT oscillate or shrink appliedPadBottom!
		contentDOM.setCssProps.mockClear();
		ink.refresh();
		flush();
		expect(appliedPadBottom).toBe(initialPad);
		expect(contentDOM.setCssProps).not.toHaveBeenCalled();

		// A stroke extending onto page 2 expands the canvas to exactly two sheets.
		strokes.push({
			id: "low-1",
			tool: "pen",
			color: "ink",
			size: 2,
			anchor: { line: 0, hash: "" },
			points: [[40, 1950, 0.5], [120, 2000, 0.5]],
			pos: 0,
		});
		ink.refresh();
		flush();
		expect(appliedPadBottom).toBe(initialPad + pageGuideMetrics("A4")!.height);
		const expandedPad = appliedPadBottom;
		contentDOM.setCssProps.mockClear();
		ink.refresh();
		flush();
		expect(appliedPadBottom).toBe(expandedPad);
		expect(contentDOM.setCssProps).not.toHaveBeenCalled();
	});

	it("keeps paper centered when zooming out even when 100% page filled full viewport width, and anchors pinch without drift across 100%", () => {
		const doc = EditorState.create({ doc: "Centered paper test" }).doc;
		const scrollerW = 820;
		const padL = 20;
		const padR = 20;
		const baseSizerW = 780; // fills inner width (820 - 40 = 780) so offsetLeft === padL at 100%
		let sizerCss: Record<string, string> = {};
		const sizer = Object.assign(new TestElement(), {
			classList: {
				add: vi.fn(),
				remove: vi.fn(),
				toggle: vi.fn(),
				contains: (c: string) => c === "cm-sizer",
			},
			offsetWidth: baseSizerW,
			offsetHeight: 2000,
			offsetTop: 0,
			setCssProps: vi.fn((props: Record<string, string>) => {
				sizerCss = { ...sizerCss, ...props };
			}),
		});
		const scrollDOM = Object.assign(new TestElement(), {
			scrollLeft: 0,
			scrollTop: 0,
			clientWidth: scrollerW,
			clientHeight: 900,
			offsetWidth: scrollerW,
			offsetHeight: 900,
			setPointerCapture: vi.fn(),
			hasPointerCapture: vi.fn(() => true),
			releasePointerCapture: vi.fn(),
			getBoundingClientRect: () => ({ left: 0, top: 0, width: scrollerW, height: 900, bottom: 900 }),
			createDiv: vi.fn(() => Object.assign(new TestElement(), { isConnected: true })),
		});
		const currentZoom = () => {
			return Number(sizerCss["--pl-zoom-scale"]) || 1;
		};
		const sizerOffsetLeft = () => (sizerCss["--pl-zoom-margin-left"] ? padL + parseFloat(sizerCss["--pl-zoom-margin-left"]) : padL);
		Object.defineProperty(sizer, "offsetLeft", { get: () => sizerOffsetLeft() });
		Object.defineProperty(sizer, "getBoundingClientRect", {
			value: () => {
				const z = currentZoom();
				return {
					left: sizerOffsetLeft() - scrollDOM.scrollLeft,
					top: -scrollDOM.scrollTop,
					width: baseSizerW * z,
					height: 2000 * z,
					bottom: 2000 * z - scrollDOM.scrollTop,
				};
			},
		});
		const contentDOM = Object.assign(new TestElement(), {
			parentElement: sizer,
			clientWidth: baseSizerW,
			offsetWidth: baseSizerW,
			offsetHeight: 2000,
			contains: () => false,
			getBoundingClientRect: () => sizer.getBoundingClientRect(),
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		vi.stubGlobal("window", { setTimeout, clearTimeout, requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
		vi.stubGlobal("getComputedStyle", (el: unknown) =>
			el === scrollDOM
				? { paddingLeft: String(padL), paddingRight: String(padR), paddingTop: "0" }
				: { paddingLeft: "0", paddingRight: "0", paddingTop: "0", borderLeftWidth: "0", borderTopWidth: "0", borderRightWidth: "0" },
		);
		vi.stubGlobal("activeDocument", { createElementNS: () => new TestElement() });
		const requestMeasure = vi.fn();
		const view = {
			scrollDOM,
			contentDOM,
			state: {
				doc,
				selection: EditorState.create({ doc: doc.toString() }).selection,
				field: (field: unknown) => (field === undefined ? { file: { extension: "md", path: "ZoomCenter.md" } } : undefined),
			},
			scaleX: 1,
			scaleY: 1,
			documentTop: 0,
			contentHeight: 2000,
			viewport: { from: 0, to: doc.length },
			lineBlockAt: () => ({ from: 0, top: 0, bottom: 24 }),
			lineBlockAtHeight: () => ({ from: 0, top: 0, bottom: 24 }),
			requestMeasure,
		};
		const host = {
			store: {
				subscribe: vi.fn(),
				load: () => new Promise(() => {}),
				isLoaded: () => true,
				get: emptyInk,
				allStrokes: () => [],
				setContentWidth: vi.fn(),
			},
			getSettings: () => ({ ...DEFAULT_SYNCED, ...defaultLocal(true), pageGuide: "A4" as const }),
			registerInkView: vi.fn(),
			penSeen: vi.fn(),
			deskSelect: () => null,
			selectionToolActive: () => false,
		};
		const ink = new InkView(view as unknown as EditorView, host as unknown as InkHost);

		// Zoom out to 50% -> paper must be dead-centered (marginLeft = 195, negative marginRight = -390, scrollLeft = 0).
		ink.setZoom(0.5);
		expect(parseFloat(sizerCss["--pl-zoom-margin-left"])).toBeCloseTo(195, 1);
		expect(parseFloat(sizerCss["--pl-zoom-margin-right"])).toBeCloseTo(-390, 1);
		expect(sizerCss["--pl-zoom-margin-bottom"]).toBe("-1000px");
		expect(scrollDOM.scrollLeft).toBe(0);

		// Pinch from 50% across 100% up to ~150% around focal Y=300: document point under Y=300 stays locked,
		// and heavy requestMeasure is deferred until pinch ends!
		scrollDOM.scrollTop = 100;
		const startDocY = (300 - sizer.getBoundingClientRect().top) / 0.5; // (300 + 100) / 0.5 = 800
		requestMeasure.mockClear();
		const dispatchTouch = (type: string, pts: [number, number][]) => {
			const touches = pts.map(([x, y], i) => ({ touchType: "direct", identifier: i + 1, clientX: x, clientY: y, radiusX: 35, radiusY: 35 }));
			scrollDOM.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { touches, changedTouches: touches }));
		};
		dispatchTouch("touchstart", [[310, 300], [510, 300]]); // dist 200, mid (410, 300)
		dispatchTouch("touchmove", [[300, 300], [520, 300]]); // dist 220 -> activates deadband
		dispatchTouch("touchmove", [[206, 300], [614, 300]]); // dist 408 -> ratio 2.0 -> zoom = 1.0!
		expect(ink.getZoom()).toBeCloseTo(1.0, 2);
		// Crossing 1.0 mid-pinch must keep startDocY anchored at clientY=300 (scrollTop = 800 * 1.0 - 300 = 500)!
		expect(scrollDOM.scrollTop).toBeCloseTo(startDocY * 1.0 - 300, 1);
		dispatchTouch("touchmove", [[104, 300], [716, 300]]); // dist 612 -> ratio 3.0 -> zoom = 1.5
		expect(ink.getZoom()).toBeCloseTo(1.5, 2);
		expect(scrollDOM.scrollTop).toBeCloseTo(startDocY * 1.5 - 300, 1);
		// Heavy CM6 requestMeasure was NOT spammed during pinch frames!
		expect(requestMeasure).not.toHaveBeenCalled();

		// Lifting fingers triggers a single clean settle render.
		dispatchTouch("touchend", []);
		expect(requestMeasure).toHaveBeenCalledTimes(1);

		// Presets keep the reading position at the vertical center of the viewport.
		const centerDocY = (450 + scrollDOM.scrollTop) / ink.getZoom();
		ink.resetZoom();
		expect(scrollDOM.scrollTop + 450).toBeCloseTo(centerDocY, 1);
	});
});
