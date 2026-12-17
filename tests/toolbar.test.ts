import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { MarkdownView } from "obsidian";
import { defaultLocal, DEFAULT_SYNCED, PencilSettings } from "../src/settings";

vi.mock("obsidian", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	class MockMarkdownView {}
	return {
		...actual,
		MarkdownView: MockMarkdownView,
		setIcon(el: { dataset: Record<string, string> }, icon: string) {
			el.dataset.icon = icon;
		},
		setTooltip(el: { setAttribute: (k: string, v: string) => void }, text: string) {
			el.setAttribute("aria-label", text);
			el.setAttribute("data-tooltip", text);
		},
	};
});

class MockNode {
	parentElement: MockEl | null = null;
	children: MockEl[] = [];
	instanceOf(ctor: unknown): boolean {
		return ctor === MockNode || ctor === MockEl;
	}
}

class MockEl extends MockNode {
	readonly tagName: string;
	readonly attrs = new Map<string, string>();
	readonly classes = new Set<string>();
	readonly dataset: Record<string, string> = {};
	readonly style = { setProperty: vi.fn() } as unknown as CSSStyleDeclaration;
	private readonly listeners = new Map<string, Set<(e: unknown) => void>>();
	private text = "";
	ownerDocument: MockDoc;
	clientWidth = 900;
	clientHeight = 700;
	offsetWidth = 400;
	offsetHeight = 44;
	offsetLeft = 0;
	offsetTop = 0;
	scrollLeft = 0;
	scrollTop = 0;
	scrollWidth = 100;

	constructor(tagName: string, ownerDocument: MockDoc) {
		super();
		this.tagName = tagName;
		this.ownerDocument = ownerDocument;
	}

	get textContent(): string {
		return this.text + this.children.map((c) => c.textContent).join("");
	}

	set textContent(v: string) {
		this.text = v;
	}

	createDiv(opts?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): MockEl {
		return this.createChild("div", opts);
	}

	createSpan(opts?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): MockEl {
		return this.createChild("span", opts);
	}

	private createChild(tag: string, opts?: { cls?: string | string[]; text?: string; attr?: Record<string, string> }): MockEl {
		const el = new MockEl(tag, this.ownerDocument);
		if (opts?.cls) {
			const list = Array.isArray(opts.cls) ? opts.cls : opts.cls.split(/\s+/);
			for (const c of list) if (c) el.classes.add(c);
		}
		if (opts?.text !== undefined) el.text = opts.text;
		if (opts?.attr) {
			for (const [k, v] of Object.entries(opts.attr)) el.setAttribute(k, v);
		}
		this.appendChild(el);
		return el;
	}

	appendChild(child: MockEl): MockEl {
		child.remove();
		child.parentElement = this;
		this.children.push(child);
		return child;
	}

	remove(): void {
		if (!this.parentElement) return;
		const idx = this.parentElement.children.indexOf(this);
		if (idx >= 0) this.parentElement.children.splice(idx, 1);
		this.parentElement = null;
	}

	empty(): void {
		for (const c of this.children) c.parentElement = null;
		this.children = [];
		this.text = "";
	}

	before(...nodes: MockEl[]): void {
		if (!this.parentElement) return;
		const parent = this.parentElement;
		for (const n of nodes) {
			n.remove();
			n.parentElement = parent;
			const idx = parent.children.indexOf(this);
			parent.children.splice(idx, 0, n);
		}
	}

	after(...nodes: MockEl[]): void {
		if (!this.parentElement) return;
		const parent = this.parentElement;
		let idx = parent.children.indexOf(this) + 1;
		for (const n of nodes) {
			n.remove();
			n.parentElement = parent;
			parent.children.splice(idx++, 0, n);
		}
	}

	prepend(...nodes: MockEl[]): void {
		for (let i = nodes.length - 1; i >= 0; i--) {
			const n = nodes[i];
			n.remove();
			n.parentElement = this;
			this.children.unshift(n);
		}
	}

	addClass(cls: string): void {
		for (const c of cls.split(/\s+/)) if (c) this.classes.add(c);
	}

	addClasses(list: string[]): void {
		for (const c of list) this.addClass(c);
	}

	removeClass(cls: string): void {
		this.classes.delete(cls);
	}

	toggleClass(cls: string, force?: boolean): void {
		const on = force !== undefined ? force : !this.classes.has(cls);
		if (on) this.classes.add(cls);
		else this.classes.delete(cls);
	}

	hasClass(cls: string): boolean {
		return this.classes.has(cls);
	}

	setText(text: string): void {
		this.children = [];
		this.text = text;
	}

	setAttribute(k: string, v: string): void {
		this.attrs.set(k, v);
	}

	getAttribute(k: string): string | null {
		return this.attrs.get(k) ?? null;
	}

	addEventListener(type: string, fn: (e: unknown) => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(fn);
	}

	removeEventListener(type: string, fn: (e: unknown) => void): void {
		this.listeners.get(type)?.delete(fn);
	}

	dispatchEvent(ev: Record<string, unknown>): void {
		const list = this.listeners.get(String(ev.type));
		if (!list) return;
		for (const fn of [...list]) fn(ev);
	}

	contains(target: MockNode | null): boolean {
		let cur: MockNode | null = target;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentElement;
		}
		return false;
	}

	querySelector(selector: string): MockEl | null {
		if (selector.startsWith(":scope > .")) {
			const cls = selector.slice(":scope > .".length);
			return this.children.find((c) => c.hasClass(cls)) ?? null;
		}
		if (selector.startsWith(".")) {
			const cls = selector.slice(1);
			return this.findAll((c) => c.hasClass(cls))[0] ?? null;
		}
		return null;
	}

	findAll(pred: (el: MockEl) => boolean): MockEl[] {
		const out: MockEl[] = [];
		for (const c of this.children) {
			if (pred(c)) out.push(c);
			out.push(...c.findAll(pred));
		}
		return out;
	}

	getBoundingClientRect() {
		return { left: 0, top: 0, width: 40, height: 36, right: 40, bottom: 36 };
	}
}

class MockDoc {
	private readonly listeners = new Map<string, Set<(e: unknown) => void>>();
	createElementNS(_ns: string, tag: string): MockEl {
		return new MockEl(tag, this);
	}
	addEventListener(type: string, fn: (e: unknown) => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(fn);
	}
	removeEventListener(type: string, fn: (e: unknown) => void): void {
		this.listeners.get(type)?.delete(fn);
	}
	querySelector(_sel: string): MockEl | null {
		return null;
	}
}

function clickEl(el: MockEl): void {
	el.dispatchEvent({
		type: "click",
		preventDefault() {},
		stopPropagation() {},
	});
}

function tapGrip(grip: MockEl): void {
	grip.dispatchEvent({
		type: "pointerdown",
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		clientX: 10,
		clientY: 10,
		preventDefault() {},
		stopPropagation() {},
	});
	grip.dispatchEvent({
		type: "pointerup",
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		clientX: 10,
		clientY: 10,
		preventDefault() {},
		stopPropagation() {},
	});
}

/** Mirrors the display:none rules in styles.css for .ink-pages-toolbar. */
function isVisibleInBar(toolbarEl: MockEl, el: MockEl): boolean {
	const collapsed = toolbarEl.hasClass("is-collapsed");
	const slim = toolbarEl.hasClass("is-slim");
	let cur: MockEl | null = el;
	while (cur) {
		if (cur.hasClass("is-hidden")) return false;
		if (collapsed && cur.hasClass("pl-exp") && !cur.hasClass("is-hosted")) return false;
		if (slim && cur.hasClass("pl-full-only")) return false;
		if (!slim && cur.hasClass("pl-slim-only")) return false;
		if (cur === toolbarEl) break;
		cur = cur.parentElement;
	}
	return true;
}

import { InkToolbar, ToolbarHost } from "../src/toolbar";

interface HarnessOpts {
	width?: number;
	isMobile?: boolean;
	mouseDraws?: boolean;
	penDevice?: boolean;
	toolbarCollapsed?: boolean;
}

function createHarness(opts: HarnessOpts = {}) {
	const doc = new MockDoc();
	const containerEl = new MockEl("div", doc);
	containerEl.clientWidth = opts.width ?? 900;
	const isMobile = opts.isMobile ?? false;
	let settings: PencilSettings = {
		...DEFAULT_SYNCED,
		...defaultLocal(isMobile),
		mouseDraws: opts.mouseDraws ?? false,
		penDevice: opts.penDevice ?? false,
		toolbarCollapsed: opts.toolbarCollapsed ?? false,
	};
	let deskSelecting = false;
	let zoom = 1;
	const actions: string[] = [];
	const view = { containerEl } as unknown as MarkdownView;

	let toolbar!: InkToolbar;
	const host: ToolbarHost = {
		getSettings: () => settings,
		updateSettings(patch) {
			if (deskSelecting && (patch.mouseDraws !== undefined || patch.penDevice !== undefined || patch.inkVisible === false)) {
				deskSelecting = false;
			}
			settings = { ...settings, ...patch };
			toolbar.refresh();
		},
		undoInk: () => actions.push("undo"),
		redoInk: () => actions.push("redo"),
		canUndoInk: () => false,
		canRedoInk: () => false,
		showMouseToggle: !isMobile,
		isSlim: () => !isMobile && !settings.mouseDraws && !settings.penDevice,
		isDeskSelecting: () => deskSelecting && !isMobile && !settings.mouseDraws && !settings.penDevice,
		setDeskSelect(on) {
			deskSelecting = on;
			toolbar.refresh();
		},
		canExportPdf: () => true,
		exportPdf: (_v, choice) => actions.push(`export:${JSON.stringify(choice)}`),
		addBlankPage: () => actions.push("addBlankPage"),
		removeBlankPage: () => actions.push("removeBlankPage"),
		getZoom: () => zoom,
		zoomIn: () => {
			zoom += 0.25;
			toolbar.refresh();
		},
		zoomOut: () => {
			zoom = Math.max(0.5, zoom - 0.25);
			toolbar.refresh();
		},
		resetZoom: () => {
			zoom = 1;
			toolbar.refresh();
		},
		openAssistantForView: () => actions.push("assistant"),
	};

	toolbar = new InkToolbar(view, host);
	const el = toolbar.el as unknown as MockEl;
	return {
		toolbar,
		el,
		host,
		actions,
		getSettings: () => settings,
		getZoom: () => zoom,
		visibleButtons: () =>
			el
				.querySelector(".pl-capsule")!
				.findAll((b) => b.hasClass("pl-btn") && isVisibleInBar(el, b)),
		moreButton: () =>
			el
				.querySelector(".pl-capsule")!
				.findAll((b) => b.hasClass("pl-btn") && b.dataset.icon === "more-horizontal")[0],
		grip: () => el.querySelector(".pl-capsule")!.findAll((b) => b.hasClass("pl-grip"))[0],
		popover: (): MockEl | null => el.findAll((c) => c.hasClass("pl-popover")).at(0) ?? null,
	};
}

describe("InkToolbar UX (issue #13)", () => {
	const origNode = globalThis.Node;
	const origWindow = globalThis.window;

	beforeEach(() => {
		(globalThis as unknown as { Node: unknown }).Node = MockNode;
		(globalThis as unknown as { window: unknown }).window = {
			requestAnimationFrame: () => 0,
			cancelAnimationFrame: () => {},
			setTimeout: globalThis.setTimeout.bind(globalThis),
			clearTimeout: globalThis.clearTimeout.bind(globalThis),
		};
	});

	afterEach(() => {
		(globalThis as unknown as { Node: unknown }).Node = origNode;
		(globalThis as unknown as { window: unknown }).window = origWindow;
	});

	it("keeps the More (⋯) button visible when collapsed and keeps its popover open across zoom/guide updates", () => {
		const h = createHarness({ isMobile: true });
		expect(isVisibleInBar(h.el, h.moreButton())).toBe(true);

		tapGrip(h.grip());
		expect(h.getSettings().toolbarCollapsed).toBe(true);
		expect(h.el.hasClass("is-collapsed")).toBe(true);
		expect(isVisibleInBar(h.el, h.moreButton())).toBe(true);

		// Opening ⋯ while collapsed gives access to Zoom, Page boundary guides, Hide ink, Export PDF, etc.
		clickEl(h.moreButton());
		let pop = h.popover();
		expect(pop).not.toBeNull();
		if (!pop) throw new Error("expected more popover");
		expect(pop.hasClass("pl-popover-more")).toBe(true);

		const zoomPlus = pop.findAll((c) => c.hasClass("pl-seg-item") && c.textContent === "+")[0];
		expect(zoomPlus).toBeDefined();
		clickEl(zoomPlus);
		expect(h.getZoom()).toBe(1.25);
		// Popover remains open after refresh so users can adjust zoom or page guides repeatedly.
		pop = h.popover();
		expect(pop).not.toBeNull();
		if (!pop) throw new Error("expected more popover after zoom");
		expect(pop.hasClass("pl-popover-more")).toBe(true);

		const a3Guide = pop.findAll((c) => c.hasClass("pl-seg-item") && c.textContent === "A3")[0];
		expect(a3Guide).toBeDefined();
		clickEl(a3Guide);
		expect(h.getSettings().pageGuide).toBe("A3");
		expect(h.popover()).not.toBeNull();
	});

	it("keeps the More (⋯) button visible in collapsed slim desktop mode too and keeps only one way to start mouse drawing", () => {
		const h = createHarness({ isMobile: false, mouseDraws: false, penDevice: false, toolbarCollapsed: true });
		expect(h.el.hasClass("is-collapsed")).toBe(true);
		expect(h.el.hasClass("is-slim")).toBe(true);
		expect(isVisibleInBar(h.el, h.moreButton())).toBe(true);

		clickEl(h.moreButton());
		const pop = h.popover();
		expect(pop).not.toBeNull();
		if (!pop) throw new Error("expected more popover");
		clickEl(pop.findAll(c => c.textContent === "Tools")[0]);
		expect(pop.findAll(c => c.textContent === "Mouse draws")).toHaveLength(0);
		clickEl(h.visibleButtons().find(c => c.dataset.tool === "mouse-draw")!);
		expect(h.getSettings().mouseDraws).toBe(true);
		expect(h.el.hasClass("is-slim")).toBe(false);
		expect(isVisibleInBar(h.el, h.moreButton())).toBe(true);
	});

	it("shows a one-click Pen / Mouse-draws button on the first-run desktop slim bar", () => {
		const h = createHarness({ isMobile: false, mouseDraws: false, penDevice: false });
		expect(h.el.hasClass("is-slim")).toBe(true);

		// Even if Select was active first, clicking the Pen / Draw with mouse button exits Select and enables drawing.
		const selectBtn = h.visibleButtons().find((b) => b.dataset.tool === "select");
		expect(selectBtn).toBeDefined();
		clickEl(selectBtn!);
		expect(h.host.isDeskSelecting()).toBe(true);

		const buttons = h.visibleButtons();
		const penBtn = buttons.find((b) => b.dataset.icon === "pen-line");
		expect(penBtn).toBeDefined();

		// One click enables mouseDraws and reveals the full drawing tools (Pen, Eraser, Highlighter, Lasso).
		clickEl(penBtn!);
		expect(h.getSettings().mouseDraws).toBe(true);
		expect(h.getSettings().tool).toBe("pen");
		expect(h.host.isDeskSelecting()).toBe(false);
		expect(h.el.hasClass("is-slim")).toBe(false);

		const fullIcons = h.visibleButtons().map((b) => b.dataset.icon);
		expect(fullIcons).toContain("pen-line");
		expect(fullIcons).toContain("eraser");
		expect(fullIcons).toContain("highlighter");
		expect(fullIcons).toContain("lasso");

		// Desktop full bar also exposes a one-click Mouse draws toggle to switch back to typing.
		const mouseBtn = h.visibleButtons().find((b) => b.dataset.icon === "mouse-pointer-2");
		expect(mouseBtn).toBeDefined();
		expect(mouseBtn!.hasClass("is-active")).toBe(true);
		clickEl(mouseBtn!);
		expect(h.getSettings().mouseDraws).toBe(false);
		expect(h.el.hasClass("is-slim")).toBe(true);
	});

	it("shows inactive Mouse draws toggle on desktop when penDevice is true and mouseDraws is false", () => {
		const h = createHarness({ isMobile: false, mouseDraws: false, penDevice: true });
		expect(h.el.hasClass("is-slim")).toBe(false);
		const mouseBtn = h.visibleButtons().find((b) => b.dataset.icon === "mouse-pointer-2");
		expect(mouseBtn).toBeDefined();
		expect(mouseBtn!.hasClass("is-active")).toBe(false);
		clickEl(mouseBtn!);
		expect(h.getSettings().mouseDraws).toBe(true);
	});

	it("never shows desktop Mouse draws buttons on mobile/iPad", () => {
		const h = createHarness({ isMobile: true });
		const icons = h.visibleButtons().map((b) => b.dataset.icon);
		expect(icons).not.toContain("mouse-pointer-2");
		expect(h.el.hasClass("is-slim")).toBe(false);
	});

	it("styles.css matches collapsed and slim visibility assumptions", () => {
		const css = readFileSync(resolve(process.cwd(), "styles.css"), "utf8");
		expect(css).toContain(".ink-pages-toolbar.is-collapsed .pl-exp");
		expect(css).toContain(".ink-pages-toolbar:not(.is-slim) .pl-slim-only");
		expect(css).toContain(".ink-pages-toolbar.is-slim .pl-full-only");
		expect(css).toContain(".ink-pages-toolbar .is-hidden");
	});

	it("exits formula and shape modes cleanly when tapping Pen or switching tools", () => {
		const h = createHarness({ isMobile: true });
		const fxBtn = h.visibleButtons().find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Formula mode"))!;
		const penBtn = h.visibleButtons().find((b) => b.dataset.tool === "pen")!;
		const eraserBtn = h.visibleButtons().find((b) => b.dataset.tool === "eraser")!;

		// Turn on fx mode, then tap Pen -> exits fx cleanly instead of opening the Pen popover.
		clickEl(fxBtn);
		expect(h.getSettings().mathMode).toBe(true);
		clickEl(penBtn);
		expect(h.getSettings().mathMode).toBe(false);
		expect(h.popover()).toBeNull();

		// Turn on fx again, switch to Eraser via bar -> exits fx.
		clickEl(fxBtn);
		expect(h.getSettings().mathMode).toBe(true);
		clickEl(eraserBtn);
		expect(h.getSettings().tool).toBe("eraser");
		expect(h.getSettings().mathMode).toBe(false);
	});

	it("keeps the palette in place when toggling text boxes and returns to ink", () => {
		const h = createHarness({ isMobile: true });
		const text = h.visibleButtons().find(b => b.dataset.tool === "text")!;
		const strip = h.el.querySelector(".pl-strip");
		clickEl(text);
		expect(h.getSettings().paperInput).toBe("text");
		expect(h.el.hasClass("is-paused")).toBe(false);
		expect(h.el.querySelector(".pl-strip")).toBe(strip);
		clickEl(text);
		expect(h.getSettings().paperInput).toBe("ink");
	});

	it("keeps fill choices accessible after picking a closed shape", () => {
		const h = createHarness({ isMobile: true });
		clickEl(h.visibleButtons().find(b => b.dataset.icon === "shapes")!);
		const option = (name: string) => h.popover()!.findAll(b => b.hasClass("pl-seg-item") && b.textContent === name)[0];
		expect(option("None").getAttribute("aria-checked")).toBe("true");
		clickEl(option("Rectangle"));
		clickEl(option("Light"));
		expect(h.getSettings()).toMatchObject({ penShape: "rectangle", shapeFill: "light" });
		expect(option("Light").getAttribute("aria-checked")).toBe("true");
		clickEl(option("Solid"));
		expect(h.getSettings().shapeFill).toBe("solid");
		const swatch = (name: string) => h.popover()!.findAll(b => b.getAttribute("aria-label") === name)[0];
		clickEl(swatch("Blue"));
		expect(h.getSettings()).toMatchObject({ penColor: "ink", shapeFill: "solid", shapeFillColor: "#03468F" });
		clickEl(option("Freehand"));
		clickEl(swatch("Use pen color"));
		expect(h.getSettings()).toMatchObject({ penShape: "freehand", shapeFillColor: null });
		clickEl(option("None"));
		clickEl(swatch("Red"));
		expect(h.getSettings()).toMatchObject({ shapeFill: "light", shapeFillColor: "#FF0000" });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		expect(h.getSettings()).toMatchObject({ shapeFill: "none", shapeFillColor: "#FF0000" });
	});

	it("moves the same palette and secondary controls into menus in narrow leaves", () => {
		const h = createHarness({ isMobile: true, width: 390 });
		const bar = h.el.querySelector(".pl-capsule")!;
		const strip = bar.querySelector(".pl-strip");
		const history = bar.querySelector(".pl-history");
		const extras = bar.querySelector(".pl-extras");
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		expect(h.popover()!.querySelector(".pl-strip")).toBe(strip);
		expect(bar.querySelector(".pl-strip")).toBeNull();
		clickEl(h.moreButton());
		expect(h.popover()!.querySelector(".pl-history")).toBe(history);
		expect(h.popover()!.querySelector(".pl-extras")).toBe(extras);
		expect(bar.querySelector(".pl-strip")).toBe(strip);
		clickEl(extras!.findAll(b => b.dataset.icon === "shapes")[0]);
		expect(h.popover()!.hasClass("pl-popover-geometry")).toBe(true);
		expect(bar.querySelector(".pl-history")).toBe(history);
		expect(bar.querySelector(".pl-extras")).toBe(extras);
		expect(h.getSettings().toolbarCollapsed).toBe(false);
	});

	it("keeps the expanded palette out of Pen and reveals stroke settings on demand", () => {
		const h = createHarness({ isMobile: true });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		const panel = h.popover()!;
		expect(panel.querySelector(".pl-color")).toBeNull();
		expect(panel.findAll(c => c.textContent === "Tilt shading")).toHaveLength(0);
		clickEl(panel.querySelector(".pl-disclosure")!);
		expect(panel.findAll(c => c.hasClass("pl-pop-toggle") && c.textContent === "Tilt shading")).toHaveLength(1);
	});

	it("applies both PDF choices to one export and leaves the defaults intact", () => {
		const h = createHarness({ isMobile: true });
		const initial = h.getSettings();
		clickEl(h.moreButton());
		const panel = h.popover()!;
		const tap = (label: string) => clickEl(panel.findAll(c => c.textContent === label)[0]);
		tap("PDF");
		tap("Document");
		tap("Include ink");
		tap("Tools");
		tap("PDF");
		tap("Export PDF");
		expect(h.actions).toEqual(['export:{"style":"document","include":false}']);
		expect(h.getSettings()).toEqual(initial);
		clickEl(h.moreButton());
		clickEl(h.popover()!.findAll(c => c.textContent === "PDF")[0]);
		expect(h.popover()!.querySelector(".pl-pop-toggle")!.getAttribute("aria-checked")).toBe("true");
	});

	it("shows four named pen sprites and selects a feel from its preview", () => {
		const h = createHarness({ isMobile: true });
		clickEl(h.visibleButtons().find((button) => button.dataset.tool === "pen")!);
		const pop = h.popover()!;
		for (const label of ["Ballpoint", "Fountain", "Pencil", "Calligraphy"]) {
			const button = pop.findAll((el) => el.getAttribute("role") === "radio" && el.getAttribute("aria-label") === label)[0];
			expect(button.textContent).toBe("");
			expect(button.findAll((el) => el.tagName === "path")).toHaveLength(1);
			expect(button.getAttribute("aria-checked")).toBe(String(label === "Ballpoint"));
		}
		clickEl(pop.findAll((el) => el.getAttribute("aria-label") === "Calligraphy")[0]);
		expect(h.getSettings().penFeel).toBe("calligraphy");
	});

	it("provides decluttered Pen options, transient width slider drag, configurable selected pens without colorwheel", () => {
		const h = createHarness({ isMobile: true });
		// No rainbow colorwheel button on the toolbar bar.
		expect(h.visibleButtons().find((b) => b.hasClass("pl-color-picker-btn"))).toBeUndefined();

		const penBtn = h.visibleButtons().find((b) => b.dataset.tool === "pen")!;
		clickEl(penBtn); // open Pen popover
		const pop = h.popover();
		expect(pop).not.toBeNull();
		const labels = pop!.findAll(() => true).map((el) => el.textContent);
		expect(labels).not.toContain("Marker");
		expect(labels).not.toContain("Formula mode (auto LaTeX)");
		expect(pop!.findAll((el) => el.hasClass("pl-color-picker-btn"))).toHaveLength(0);

		// Step width with + button and confirm width updates cleanly.
		const plusStep = pop!.findAll((el) => el.getAttribute("aria-label") === "Increase stroke width")[0];
		expect(plusStep).toBeDefined();
		const beforeW = h.getSettings().penWidths.thin;
		clickEl(plusStep);
		expect(h.getSettings().penWidths.thin).toBeCloseTo(beforeW + 0.2, 1);

		// Dragging the width slider keeps changes transient until pointerup.
		const track = pop!.findAll((el) => el.hasClass("pl-slider-track"))[0];
		expect(track).toBeDefined();
		const widthBeforeDrag = h.getSettings().penWidths.thin;
		track.dispatchEvent({
			type: "pointerdown",
			pointerId: 5,
			pointerType: "pen",
			button: 0,
			clientX: 20,
			clientY: 10,
			preventDefault() {},
			stopPropagation() {},
		});
		track.dispatchEvent({
			type: "pointermove",
			pointerId: 5,
			pointerType: "pen",
			button: 0,
			clientX: 30,
			clientY: 10,
			preventDefault() {},
			stopPropagation() {},
		});
		// Still uncommitted while dragging.
		expect(h.getSettings().penWidths.thin).toBeCloseTo(widthBeforeDrag, 1);
		track.dispatchEvent({
			type: "pointerup",
			pointerId: 5,
			pointerType: "pen",
			button: 0,
			clientX: 30,
			clientY: 10,
			preventDefault() {},
			stopPropagation() {},
		});
		expect(h.getSettings().penWidths.thin).not.toBeCloseTo(widthBeforeDrag, 1);

		// Tapping the already-selected Pen preset opens the color menu directly (no colorwheel button needed).
		const activePreset = pop!.findAll((b) => b.hasClass("pl-variant") && b.hasClass("is-active"))[0];
		expect(activePreset).toBeDefined();
		clickEl(activePreset);
		const colorPop = h.popover();
		expect(colorPop).not.toBeNull();
		expect(colorPop!.hasClass("pl-popover-color")).toBe(true);
		const skyBtn = colorPop!.findAll((el) => el.getAttribute("aria-label") === "Sky")[0];
		expect(skyBtn).toBeDefined();
		clickEl(skyBtn);
		expect(h.getSettings().penColor).toBe("#0EA5E9");
		expect(h.popover()).toBeNull();

		// Saved pens belong to the pen menu, separate from the color strip.
		expect(h.visibleButtons().some(b => b.hasClass("pl-fav-slot"))).toBe(false);
		clickEl(penBtn);
		const favSlots = h.popover()!.findAll(b => b.hasClass("pl-fav-slot"));
		expect(favSlots).toHaveLength(4);
		clickEl(favSlots[1]); // select 2nd favorite (Fountain, Blue)
		expect(h.getSettings().penColor).toBe("#03468F");
		expect(h.popover()?.hasClass("pl-popover-pen")).toBe(true);

		// Repeated taps keep the same panel. Only the edit button opens settings.
		clickEl(h.popover()!.findAll(b => b.hasClass("pl-fav-slot"))[1]);
		expect(h.popover()?.hasClass("pl-popover-pen")).toBe(true);
		clickEl(h.popover()!.findAll(b => b.getAttribute("aria-label") === "Edit selected pen")[0]);
		const favPop = h.popover();
		expect(favPop).not.toBeNull();
		expect(favPop!.hasClass("pl-popover-favorite")).toBe(true);
		const emeraldBtn = favPop!.findAll((el) => el.getAttribute("aria-label") === "Emerald")[0];
		expect(emeraldBtn).toBeDefined();
		clickEl(emeraldBtn);
		expect(h.getSettings().penColor).toBe("#10B981");
		expect(h.getSettings().penFavorites[1].color).toBe("#10B981");
		expect(h.popover()).toBeNull();

		// Already saved, so + must not create another copy.
		clickEl(penBtn);
		const addFavBtn = h.popover()!.querySelector(".pl-fav-add");
		expect(addFavBtn!.getAttribute("aria-disabled")).toBe("true");
		clickEl(addFavBtn!);
		expect(h.getSettings().penFavorites.some((f) => f.color === "#10B981")).toBe(true);
	});

	it("switches saved pens without inheriting dashed lines or overwriting another preset's width", () => {
		const h = createHarness({ isMobile: true });
		h.host.updateSettings({ penPreset: "dashed", penWidths: { thin: 1.6, dashed: 3, thick: 5 } });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		const panel = h.popover()!;
		const slots = () => panel.findAll(b => b.hasClass("pl-fav-slot"));
		const favorites = h.getSettings().penFavorites;
		expect(slots().some(b => b.hasClass("is-active"))).toBe(false);
		for (const i of [1, 3, 0, 2, 2, 1]) {
			clickEl(slots()[i]);
			const fav = favorites[i];
			expect(h.getSettings()).toMatchObject({
				penPreset: "thin", penFeel: fav.feel, penColor: fav.color,
				penWidths: { thin: fav.width, dashed: 3, thick: 5 },
			});
			expect(slots().map(b => b.getAttribute("aria-pressed"))).toEqual(favorites.map((_, j) => String(i === j)));
			expect(h.popover()).toBe(panel);
		}
	});

	it("selects just the tapped slot when two favorites are identical", () => {
		const h = createHarness({ isMobile: true });
		const first = h.getSettings().penFavorites[0];
		h.host.updateSettings({ penFavorites: [first, { ...first, id: "duplicate" }] });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		const slots = () => h.popover()!.findAll(b => b.hasClass("pl-fav-slot"));
		expect(slots().map(b => b.hasClass("is-active"))).toEqual([true, false]);
		clickEl(slots()[1]);
		expect(slots().map(b => b.hasClass("is-active"))).toEqual([false, true]);
	});

	it("appends a different width and replaces only the chosen slot when full", () => {
		const h = createHarness({ isMobile: true });
		const firstThree = h.getSettings().penFavorites.slice(0, 3);
		h.host.updateSettings({ penFavorites: firstThree, penWidths: { thin: 2, dashed: 3, thick: 5 } });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		const save = () => clickEl(h.popover()!.querySelector(".pl-fav-add")!);
		save();
		const full = h.getSettings().penFavorites;
		expect(full.slice(0, 3)).toEqual(firstThree);
		expect(full[3]).toMatchObject({ width: 2, preset: "thin" });
		h.host.updateSettings({ penPreset: "dashed" });
		save();
		const choices = () => h.popover()!.findAll(b => b.hasClass("pl-menu-item"));
		clickEl(choices()[4]);
		expect(h.getSettings().penFavorites).toEqual(full);
		save();
		clickEl(choices()[1]);
		expect(h.getSettings().penFavorites).toEqual([full[0], { ...full[0], id: full[1].id, preset: "dashed", width: 3 }, full[2], full[3]]);
		const slots = () => h.popover()!.findAll(b => b.hasClass("pl-fav-slot"));
		clickEl(slots()[0]);
		clickEl(slots()[1]);
		expect(h.getSettings().penPreset).toBe("dashed");
	});

	it.each(["pointercancel", "lostpointercapture"])("rolls back a width preview on %s", (end) => {
		const h = createHarness({ isMobile: true });
		clickEl(h.visibleButtons().find(b => b.dataset.tool === "pen")!);
		const track = h.popover()!.findAll(el => el.hasClass("pl-slider-track"))[0];
		const start = h.getSettings().penWidths.thin;
		const dispatch = (type: string, pointerId: number) => track.dispatchEvent({
			type, pointerId, pointerType: "pen", button: 0, clientX: 30, clientY: 10,
			preventDefault() {}, stopPropagation() {},
		});
		dispatch("pointerdown", 7);
		expect(Number(track.getAttribute("aria-valuenow"))).not.toBe(start);
		dispatch("pointerdown", 8);
		dispatch("pointerup", 8);
		dispatch(end, 7);
		expect(h.getSettings().penWidths.thin).toBe(start);
		expect(Number(track.getAttribute("aria-valuenow"))).toBe(start);
	});

	it("edits a selected color slot with a second tap", () => {
		const h = createHarness({ isMobile: true });
		expect(h.popover()).toBeNull();

		// Color wheel trigger is gone; tapping a color twice opens the color popover and updates that swatch slot.
		expect(h.visibleButtons().find((b) => b.hasClass("pl-color-picker-btn"))).toBeUndefined();
		const colorBtns = h.visibleButtons().filter((b) => b.hasClass("pl-color"));
		expect(colorBtns).toHaveLength(7);

		// First tap on slot 2 (Blue) selects Blue without opening the color popover.
		clickEl(colorBtns[2]);
		expect(h.getSettings().penColor).toBe("#03468F");
		expect(h.popover()).toBeNull();

		// Second tap on active slot 2 opens the color popover anchored to that slot; picking Sky updates slot 2.
		clickEl(colorBtns[2]);
		const colorPop = h.popover();
		expect(colorPop).not.toBeNull();
		expect(colorPop!.hasClass("pl-popover-color")).toBe(true);
		const skyBtn = colorPop!.findAll((el) => el.getAttribute("aria-label") === "Sky")[0];
		expect(skyBtn).toBeDefined();
		clickEl(skyBtn);
		expect(h.getSettings().penColor).toBe("#0EA5E9");
		expect(h.getSettings().penPalette[2]).toBe("#0EA5E9");
		expect(colorBtns[2].hasClass("is-active")).toBe(true);
		expect(h.popover()).toBeNull();
	});

	it("opens highlighter color popover on second tap and updates the tapped highlighter swatch slot", () => {
		const h = createHarness({ isMobile: true });
		const hlBtn = h.visibleButtons().find((b) => b.dataset.tool === "highlighter")!;
		clickEl(hlBtn);
		expect(h.getSettings().tool).toBe("highlighter");
		expect(h.visibleButtons().find((b) => b.hasClass("pl-color-picker-btn"))).toBeUndefined();

		const hlColors = h.visibleButtons().filter((b) => b.hasClass("pl-color"));
		expect(hlColors).toHaveLength(4);
		clickEl(hlColors[1]); // select slot 1 (Neon yellow)
		expect(h.getSettings().highlighterColor).toBe("#FFF01F");
		expect(h.popover()).toBeNull();

		clickEl(hlColors[1]); // tap again to change slot 1
		const colorPop = h.popover();
		expect(colorPop).not.toBeNull();
		expect(colorPop!.hasClass("pl-popover-color")).toBe(true);
		const lavender = colorPop!.findAll((el) => el.getAttribute("aria-label") === "Lavender")[0];
		expect(lavender).toBeDefined();
		clickEl(lavender);
		expect(h.getSettings().highlighterColor).toBe("#A29BFE");
		expect(h.getSettings().highlighterPalette[1]).toBe("#A29BFE");
		expect(hlColors[1].hasClass("is-active")).toBe(true);
		expect(h.popover()).toBeNull();
	});

	it("supports double-tap color editing in Quick palette without a color wheel button", () => {
		const h = createHarness({ isMobile: true });
		h.toolbar.togglePalette();
		const pop = h.popover();
		expect(pop).not.toBeNull();
		expect(pop!.hasClass("pl-popover-palette")).toBe(true);
		expect(pop!.findAll((el) => el.hasClass("pl-color-picker-btn"))).toHaveLength(0);

		const swatches = pop!.findAll((el) => el.hasClass("pl-color"));
		expect(swatches).toHaveLength(7);
		clickEl(swatches[0]); // slot 0 is already active ("ink") -> opens color popover
		const colorPop = h.popover();
		expect(colorPop).not.toBeNull();
		expect(colorPop!.hasClass("pl-popover-color")).toBe(true);
	});

	it("offers removal next to adding a blank page on mobile", () => {
		const h = createHarness({ isMobile: true });
		clickEl(h.moreButton());
		const items = h.popover()!.findAll(el => el.hasClass("pl-menu-item"));
		const add = items.findIndex(el => el.textContent === "Add blank page space");
		expect(add).toBeGreaterThanOrEqual(0);
		expect(items[add + 1].textContent).toBe("Remove last blank page");
		clickEl(items[add + 1]);
		expect(h.actions).toEqual(["removeBlankPage"]);
	});

	it("keeps Adjust vertical space only in Page and exits cleanly via caption or tool taps", () => {
		const h = createHarness({ isMobile: true });
		const geomBtn = h.visibleButtons().find((b) => b.dataset.icon === "shapes")!;
		const penBtn = h.visibleButtons().find((b) => b.dataset.tool === "pen")!;

		clickEl(geomBtn);
		expect(h.popover()!.findAll(el => el.textContent === "Adjust vertical space")).toHaveLength(0);
		clickEl(h.moreButton());
		const vsItem = h.popover()!.findAll(el => el.hasClass("pl-menu-item") && el.textContent === "Adjust vertical space")[0];
		clickEl(vsItem);

		expect(h.getSettings().verticalSpace).toBe(true);
		expect(h.el.hasClass("is-vertical-space")).toBe(true);
		expect(geomBtn.hasClass("is-active")).toBe(false);
		expect(h.moreButton().hasClass("is-active")).toBe(true);
		expect(penBtn.hasClass("is-active")).toBe(false);

		// Options caption lets user tap to exit
		const caption = h.el.findAll((el) => el.hasClass("pl-caption"))[0];
		expect(caption).toBeDefined();
		expect(caption.textContent).toBe("Adjust space · tap to exit");
		clickEl(caption);
		expect(h.getSettings().verticalSpace).toBe(false);
		expect(h.el.hasClass("is-vertical-space")).toBe(false);
		expect(penBtn.hasClass("is-active")).toBe(true);

		// Tapping Pen also exits without opening Pen options.
		clickEl(h.moreButton());
		const morePop = h.popover()!;
		const moreVs = morePop.findAll((el) => el.hasClass("pl-menu-item") && el.textContent === "Adjust vertical space")[0];
		expect(moreVs).toBeDefined();
		clickEl(moreVs);
		expect(h.getSettings().verticalSpace).toBe(true);

		clickEl(penBtn);
		expect(h.getSettings().verticalSpace).toBe(false);
		expect(h.getSettings().tool).toBe("pen");
		expect(h.popover()).toBeNull();
	});
});
