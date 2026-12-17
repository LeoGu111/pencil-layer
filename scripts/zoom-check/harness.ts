/**
 * Browser zoom check: real CodeMirror 6 + real InkView inside an Obsidian-like `.cm-sizer`.
 * Draws pen strokes on specific characters, zooms (steps + a simulated pinch + scrolling while
 * zoomed) and reports how far each stroke moved relative to its character, in unzoomed CSS px.
 *
 *   npx esbuild scripts/zoom-check/harness.ts --bundle --outfile=scripts/zoom-check/harness.js \
 *     --alias:obsidian=./scripts/zoom-check/obsidian-shim.ts --servedir=.
 *   Open /scripts/zoom-check/index.html?pages and ?pages&style=document for the two-page print test.
 *   Append &name to include the filename, &landscape for A4 landscape or &blank for a third sheet.
 *   Run node scripts/zoom-check/check-pdf.cjs to verify the resulting PDF files.
 */
import { EditorState, StateEffect } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { InkView, inkExtension, type InkHost } from "../../src/inkView";
import { InkStore, type InkAdapter } from "../../src/store";
import { DEFAULT_SYNCED, defaultLocal, type PencilSettings } from "../../src/settings";
import { ReadingInk } from "../../src/readingView";
import { pageGuideMetrics } from "../../src/pageGuides";
import { hashLine, type Stroke } from "../../src/model";
import { TFile, editorInfoField } from "obsidian";

// ---- Obsidian DOM helpers ---------------------------------------------------------------------
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const P = HTMLElement.prototype as Any;
const S = SVGElement.prototype as Any;
for (const proto of [P, S]) {
	proto.setCssProps = function (props: Record<string, string>) {
		for (const [k, v] of Object.entries(props)) this.style.setProperty(k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), v);
	};
	proto.addClass = function (...c: string[]) {
		this.classList.add(...c);
	};
	proto.removeClass = function (...c: string[]) {
		this.classList.remove(...c);
	};
	proto.toggleClass = function (c: string, on: boolean) {
		this.classList.toggle(c, on);
	};
	proto.setText = function (t: string) {
		this.textContent = t;
	};
	proto.empty = function () {
		this.replaceChildren();
	};
}
P.createEl = function (tag: string, o: Any = {}) {
	const el = document.createElement(tag);
	if (o.cls) el.className = Array.isArray(o.cls) ? o.cls.join(" ") : o.cls;
	if (o.text) el.textContent = o.text;
	for (const [k, v] of Object.entries(o.attr ?? {})) el.setAttribute(k, String(v));
	this.appendChild(el);
	return el;
};
P.createDiv = function (o?: Any) {
	return this.createEl("div", o);
};
P.createSpan = function (o?: Any) {
	return this.createEl("span", o);
};
(window as Any).activeDocument = document;
(window as Any).activeWindow = window;
Element.prototype.setPointerCapture = function () {};
Element.prototype.releasePointerCapture = function () {};
Element.prototype.hasPointerCapture = () => true;

// ---- Editor -------------------------------------------------------------------------------------
const words = "Spannung Strom Widerstand Leistung Frequenz Kapazität Induktivität Impedanz Phase Amplitude".split(" ");
const lines: string[] = [];
for (let i = 0; i < 260; i++) {
	if (i % 7 === 0) lines.push(`Abschnitt ${i}: U = R · I`);
	else if (i % 5 === 0) lines.push("");
	else {
		const n = 4 + ((i * 7) % 23);
		lines.push(Array.from({ length: n }, (_, k) => words[(i + k) % words.length]).join(" ") + ` (${i})`);
	}
}
const params = new URLSearchParams(location.search);
const checkPages = params.has("pages");
const landscape = params.has("landscape");
const single = params.has("single");
const inkOnly = params.has("inkonly");
const lastLine = single || inkOnly || params.has("short") ? 0 : landscape ? 38 : 54;
const docText = inkOnly ? "" : checkPages ? "Rechnung" + (lastLine ? "\n".repeat(lastLine) + "Ergebnis: 12,5 mA" : "") : lines.join("\n");

class MemAdapter implements InkAdapter {
	files = new Map<string, string>();
	async exists(p: string) {
		return this.files.has(p);
	}
	async read(p: string) {
		const f = this.files.get(p);
		if (f === undefined) throw new Error("ENOENT");
		return f;
	}
	async write(p: string, d: string) {
		this.files.set(p, d);
	}
	async remove(p: string) {
		this.files.delete(p);
	}
	async rename(p: string, to: string) {
		this.files.set(to, await this.read(p));
		this.files.delete(p);
	}
	async mkdir() {}
}
const store = new InkStore(new MemAdapter());
const settings: PencilSettings = { ...DEFAULT_SYNCED, ...defaultLocal(false), tool: "pen", mouseDraws: true, inkVisible: true } as PencilSettings;
let inkView: InkView | null = null;
const host = {
	store,
	getSettings: () => settings,
	isRenaming: () => false,
	showInk() {},
	toggleEraser() {},
	registerInkView(v: InkView) {
		inkView = v;
	},
	unregisterInkView() {},
	clipboard: null,
	openScreenshot() {},
	deskSelect: () => null,
	selectionToolActive: () => false,
	deskSelectionMade() {},
	exitDeskSelect() {},
	inkSelectionChanged() {},
	penSeen() {},
	updateSettings(patch: Partial<PencilSettings>) {
		Object.assign(settings, patch);
	},
} as unknown as InkHost;

if (checkPages) settings.pageGuide = landscape ? "A4-landscape" : "A4";
if (inkOnly) settings.paperTemplate = "dots";
// ?late=1: Obsidian builds `.cm-sizer` after the editor (and its view plugins) exist.
const lateSizer = params.get("late") === "1";
const headingDeco = EditorView.decorations.compute(["doc"], (state) => {
	const builder: ReturnType<Decoration["range"]>[] = [];
	for (let i = 1; i <= state.doc.lines; i++) {
		const line = state.doc.line(i);
		if (line.text.startsWith("Abschnitt ")) builder.push(Decoration.line({ class: "cm-heading-line" }).range(line.from));
	}
	return Decoration.set(builder);
});
const view = new EditorView({
	state: EditorState.create({ doc: docText, extensions: [EditorView.lineWrapping, headingDeco, editorInfoField, ...(lateSizer ? [inkExtension(host)] : [])] }),
	parent: document.getElementById("host")!,
});
if (params.get("font") === "sans") view.scrollDOM.style.fontFamily = "Segoe UI, system-ui, sans-serif";
// Obsidian layout: .cm-scroller > .cm-sizer > (.inline-title, .cm-contentContainer > .cm-content)
const sizer = document.createElement("div");
sizer.className = "cm-sizer";
const title = sizer.appendChild(document.createElement("div"));
title.className = "inline-title";
if (inkOnly) title.hidden = true;
title.textContent = "Zoom-Test";
const container = sizer.appendChild(document.createElement("div"));
container.className = "cm-contentContainer";
view.scrollDOM.insertBefore(sizer, view.contentDOM);
container.appendChild(view.contentDOM);
if (!lateSizer) view.dispatch({ effects: StateEffect.appendConfig.of(inkExtension(host)) });

// ---- Helpers ------------------------------------------------------------------------------------
const frames = (n = 3) => new Promise<void>((r) => {
	const step = () => (n-- <= 0 ? r() : requestAnimationFrame(step));
	step();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = document.getElementById("out")!;
const log: string[] = [];
const say = (s: string) => {
	log.push(s);
	out.textContent = log.join("\n");
};

function posOf(line: number, word: number): number {
	const l = view.state.doc.line(line);
	const parts = l.text.split(" ");
	let off = 0;
	for (let i = 0; i < word && i < parts.length; i++) off += parts[i].length + 1;
	return l.from + off + 1;
}

async function reveal(pos: number): Promise<void> {
	view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "center" }) });
	await frames(4);
}

function charRect(pos: number): DOMRect | null {
	const c = view.coordsAtPos(pos, 1);
	return c ? new DOMRect(c.left, c.top, c.right - c.left, c.bottom - c.top) : null;
}

let pid = 10;
async function pen(points: [number, number][]): Promise<void> {
	const id = pid++;
	const target = view.contentDOM;
	const ev = (type: string, x: number, y: number, pressure: number) =>
		target.dispatchEvent(
			new PointerEvent(type, { pointerId: id, pointerType: "pen", clientX: x, clientY: y, pressure, buttons: type === "pointerup" ? 0 : 1, bubbles: true, cancelable: true, isPrimary: true }),
		);
	ev("pointerdown", points[0][0], points[0][1], 0.5);
	for (const [x, y] of points.slice(1)) {
		ev("pointermove", x, y, 0.5);
		await sleep(8);
	}
	const last = points[points.length - 1];
	ev("pointerup", last[0], last[1], 0);
	await sleep(30);
}

interface Target {
	name: string;
	pos: number;
	stroke?: Stroke;
}

/** Stroke bbox center relative to its character's top-left, in unzoomed px. */
function offsetOf(t: Target, zoom: number): [number, number] | null {
	const r = (inkView as Any).rendered.get(t.stroke);
	const c = charRect(t.pos);
	if (!r || !c) return null;
	const b = (r.el as SVGPathElement).getBoundingClientRect();
	return [(b.left + b.width / 2 - c.left) / zoom, (b.top + b.height / 2 - c.top) / zoom];
}

async function run(): Promise<void> {
	await sleep(300);
	if (!inkView) throw new Error("no ink view");
	const iv = inkView as Any;
	say(`ink parent: ${iv.svg.parentElement?.className}, path: ${iv.path}, loaded: ${store.isLoaded("Test.md")}`);
	const targets: Target[] = [
		{ name: "L3 small x", pos: posOf(3, 2) },
		{ name: "L40 small x", pos: posOf(40, 5) },
		{ name: "L120 small x", pos: posOf(120, 3) },
		{ name: "L200 small x", pos: posOf(200, 8) },
		{ name: "L250 small x", pos: posOf(250, 1) },
	];
	const underline: Target[] = [];
	for (const t of targets) {
		await reveal(t.pos);
		const c = charRect(t.pos)!;
		const before = new Set(store.get("Test.md")!.strokes);
		// Small "x" over the character (character-sized → character anchored).
		await pen([
			[c.left, c.top + 2],
			[c.left + 4, c.top + 8],
			[c.right, c.bottom - 2],
		]);
		let added = store.get("Test.md")!.strokes.filter((s) => !before.has(s));
		t.stroke = added[added.length - 1];
		// Long underline below the line (not character sized → line anchored).
		const before2 = new Set(store.get("Test.md")!.strokes);
		const u: [number, number][] = [];
		for (let k = 0; k <= 20; k++) u.push([c.left - 40 + k * 12, c.bottom + 3]);
		await pen(u);
		added = store.get("Test.md")!.strokes.filter((s) => !before2.has(s));
		underline.push({ name: t.name.replace("small x", "underline"), pos: t.pos, stroke: added[added.length - 1] });
	}
	const all = [...targets, ...underline];
	say(`strokes: ${store.get("Test.md")!.strokes.length}, char-anchored: ${store.get("Test.md")!.strokes.filter((s) => s.char).length}`);

	const base = new Map<Target, [number, number]>();
	for (const t of all) {
		await reveal(t.pos);
		const o = offsetOf(t, 1);
		if (o) base.set(t, o);
	}

	let worst = 0;
	const check = async (label: string, settle = true) => {
		const z = iv.getZoom();
		const rows: string[] = [];
		for (const t of all) {
			if (settle) await reveal(t.pos);
			const o = offsetOf(t, z);
			const b = base.get(t);
			if (!o || !b) {
				rows.push(`  ${t.name}: n/a`);
				continue;
			}
			const dx = o[0] - b[0];
			const dy = o[1] - b[1];
			worst = Math.max(worst, Math.abs(dx), Math.abs(dy));
			if (Math.abs(dx) > 0.3 || Math.abs(dy) > 0.3) {
				const r = (inkView as Any).rendered.get(t.stroke);
				const c = charRect(t.pos);
				const cd = view.contentDOM;
				const cdRect = cd.getBoundingClientRect();
				const cs = getComputedStyle(cd);
				rows.push(
					`  ${t.name}: dx=${dx.toFixed(2)} dy=${dy.toFixed(2)} (r.top=${r?.top?.toFixed(2)} cTop=${c?.top?.toFixed(2)} sy=${(cdRect.height / parseFloat(cs.height)).toFixed(6)} cmSy=${view.scaleY.toFixed(6)} sdTop=${view.scrollDOM.scrollTop.toFixed(2)})`,
				);
			}
		}
		say(`${label} (zoom ${z.toFixed(3)}): ${rows.length ? "\n" + rows.join("\n") : "ok"}`);
	};

	const sd = view.scrollDOM;
	const center = () => {
		const r = sd.getBoundingClientRect();
		return { x: r.left + sd.clientWidth / 2, y: r.top + sd.clientHeight / 2 };
	};
	for (const z of [1.003, 1.5, 1.503, 2, 2.75, 0.6, 1.2, 1]) {
		iv.setZoom(z, center());
		await frames(6);
		await check(`step ${z}`);
	}
	// Draw NEW strokes while zoomed at 2.0, then inspect across 0.6 and 1.0.
	iv.setZoom(2, center());
	await frames(6);
	const zoomedTarget: Target = { name: "L80 drawn@2x small x", pos: posOf(80, 4) };
	await reveal(zoomedTarget.pos);
	const zc = charRect(zoomedTarget.pos)!;
	const beforeZ = new Set(store.get("Test.md")!.strokes);
	await pen([
		[zc.left, zc.top + 4],
		[zc.left + 8, zc.top + 16],
		[zc.right, zc.bottom - 4],
	]);
	let addedZ = store.get("Test.md")!.strokes.filter((s) => !beforeZ.has(s));
	zoomedTarget.stroke = addedZ[addedZ.length - 1];
	const beforeZu = new Set(store.get("Test.md")!.strokes);
	const zu: [number, number][] = [];
	for (let k = 0; k <= 20; k++) zu.push([zc.left - 60 + k * 20, zc.bottom + 6]);
	await pen(zu);
	addedZ = store.get("Test.md")!.strokes.filter((s) => !beforeZu.has(s));
	const zoomedUnderline: Target = { name: "L80 drawn@2x underline", pos: zoomedTarget.pos, stroke: addedZ[addedZ.length - 1] };
	all.push(zoomedTarget, zoomedUnderline);
	for (const t of [zoomedTarget, zoomedUnderline]) {
		const o = offsetOf(t, 2);
		if (o) base.set(t, o);
	}
	for (const z of [0.6, 2.75, 1]) {
		iv.setZoom(z, center());
		await frames(6);
		await check(`after draw@2x -> ${z}`);
	}
	// Simulated pinch: many small steps with only one frame between them, measuring the visible target.
	await reveal(targets[1].pos);
	let zz = 1;
	for (let i = 0; i < 40; i++) {
		zz *= 1.03;
		iv.setZoom(zz, center());
		await frames(1);
	}
	await check("after pinch-in (visible only)", false);
	await frames(6);
	await check("after pinch-in settled");
	for (let i = 0; i < 30; i++) {
		zz /= 1.025;
		iv.setZoom(zz, center());
		await frames(1);
	}
	await frames(6);
	await check("after pinch-out settled");
	iv.setZoom(2.2, center());
	await frames(4);
	// Scroll through the whole doc while zoomed, then check again.
	for (let y = 0; y < sd.scrollHeight; y += 300) {
		sd.scrollTop = y;
		await frames(1);
	}
	await check("zoom 2.2 after scrolling through");
	iv.setZoom(1, center());
	await frames(4);
	await check("back to 1");

	// Immediately after a zoom step (same frame, before CodeMirror measures): what the user sees mid-pinch.
	await reveal(targets[1].pos);
	const t1 = [targets[1], underline[1]];
	for (const z of [1.1, 1.6, 2.4]) {
		iv.setZoom(z, center());
		const rows: string[] = [];
		for (const t of t1) {
			const o = offsetOf(t, z);
			const b = base.get(t);
			if (!o || !b) continue;
			const dx = o[0] - b[0];
			const dy = o[1] - b[1];
			worst = Math.max(worst, Math.abs(dx), Math.abs(dy));
			if (Math.abs(dx) > 0.3 || Math.abs(dy) > 0.3) {
				const r = (inkView as Any).rendered.get(t.stroke);
				const c = charRect(t.pos);
				const cd = view.contentDOM;
				const cdRect = cd.getBoundingClientRect();
				const cs = getComputedStyle(cd);
				rows.push(
					`  ${t.name}: dx=${dx.toFixed(2)} dy=${dy.toFixed(2)} (r.top=${r?.top?.toFixed(2)} cTop=${c?.top?.toFixed(2)} sy=${(cdRect.height / parseFloat(cs.height)).toFixed(6)} cmSy=${view.scaleY.toFixed(6)} sdTop=${view.scrollDOM.scrollTop.toFixed(2)})`,
				);
			}
		}
		say(`same-frame ${z}: ${rows.length ? "\n" + rows.join("\n") : "ok"}`);
		await frames(2);
	}

	// Draw while zoomed, then tap text (selection change) while zoomed, then unzoom.
	iv.setZoom(2, center());
	await frames(4);
	const zt: Target = { name: "L60 drawn at 2x", pos: posOf(60, 4) };
	await reveal(zt.pos);
	{
		const c = charRect(zt.pos)!;
		const before = new Set(store.get("Test.md")!.strokes);
		await pen([
			[c.left, c.top + 3],
			[c.left + 8, c.top + 16],
			[c.right, c.bottom - 3],
		]);
		const added = store.get("Test.md")!.strokes.filter((s) => !before.has(s));
		zt.stroke = added[added.length - 1];
		await frames(3);
		const o = offsetOf(zt, 2);
		if (o) base.set(zt, o);
		all.push(zt);
	}
	view.dispatch({ selection: { anchor: posOf(61, 1) } });
	await frames(4);
	await check("zoom 2 after drawing + selection change");
	iv.setZoom(1, center());
	await frames(4);
	await check("back to 1 after zoomed drawing");

	// Text reflows while zoomed (Obsidian's own pinch → font size, a widget/image finishing layout…).
	iv.setZoom(1.8, center());
	await frames(4);
	view.scrollDOM.style.fontSize = "17px";
	view.requestMeasure();
	await frames(6);
	for (const t of all) {
		// Characters moved for real: compare against a fresh 1x measurement afterwards instead.
		base.delete(t);
	}
	iv.setZoom(1, center());
	await frames(4);
	for (const t of all) {
		await reveal(t.pos);
		const o = offsetOf(t, 1);
		if (o) base.set(t, o);
	}
	view.scrollDOM.style.fontSize = "16px";
	iv.setZoom(1.8, center());
	await frames(6);
	await reveal(targets[2].pos);
	const g0 = iv.charA.gen;
	const r0 = charRect(targets[2].pos);
	view.scrollDOM.style.fontSize = "17px";
	view.requestMeasure();
	await frames(6);
	const r1 = charRect(targets[2].pos);
	say(`reflow: gen ${g0} -> ${iv.charA.gen}, char moved ${r0 && r1 ? `${(r1.left - r0.left).toFixed(1)},${(r1.top - r0.top).toFixed(1)}` : "?"}`);
	const o2 = offsetOf(targets[2], 1.8);
	const b2 = base.get(targets[2]);
	say(`  no-reveal L120 offset delta: ${o2 && b2 ? `${(o2[0] - b2[0]).toFixed(2)},${(o2[1] - b2[1]).toFixed(2)}` : "?"}`);
	view.scrollDOM.style.fontSize = "16px";
	view.requestMeasure();
	await frames(6);
	await check("zoom 1.8 after font-size reflow");
	view.scrollDOM.style.fontSize = "17px";
	view.requestMeasure();
	await frames(6);
	await check("zoom 1.8 after font-size reflow back");
	say(`WORST ${worst.toFixed(2)}px`);
	(window as Any).zoomCheckDone = { worst, log };
}

/** Open index.html?pages for the editor → reading → PDF regression check. */
/** Simulate a docked keyboard at the scroll limit of the last sheet. */
async function checkTextInput(): Promise<void> {
	const sd = view.scrollDOM;
	const viewport = window.visualViewport!;
	settings.paperInput = "text";
	inkView!.refresh();
	await frames(6);
	sd.scrollTop = sd.scrollHeight;
	await frames();
	const pane = sd.getBoundingClientRect();
	const tap = { clientX: view.contentDOM.getBoundingClientRect().left + 60, clientY: pane.bottom - 90, bubbles: true, cancelable: true };
	for (const type of ["pointerdown", "pointerup"]) {
		view.contentDOM.dispatchEvent(new PointerEvent(type, { ...tap, pointerType: "touch", isPrimary: true, pointerId: 99 }));
	}
	view.contentDOM.dispatchEvent(new MouseEvent("click", tap));
	const field = sd.querySelector<HTMLTextAreaElement>(".pl-box-editor textarea");
	if (!field || field !== document.activeElement) throw Error("Text box did not receive focus");
	const handle = sd.querySelector(".pl-box-editor button")!;
	let leaked = false;
	const drawer = () => { leaked = true; };
	for (const type of ["touchstart", "touchmove", "touchend"]) {
		document.addEventListener(type, drawer);
		const finger = new Touch({ identifier: 5, target: handle });
		handle.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
			touches: type === "touchend" ? [] : [finger], changedTouches: [finger] }));
		document.removeEventListener(type, drawer);
	}
	if (leaked) throw Error("Text handle touch reached the drawer");
	if (!sd.scrollTop) throw Error("Expected the last sheet to be scrolled");
	const y = field.parentElement!.getAttribute("y");
	Object.defineProperty(viewport, "height", { configurable: true, value: pane.bottom - 330 });
	viewport.dispatchEvent(new Event("resize"));
	await frames();
	const rect = field.getBoundingClientRect();
	if (rect.top < pane.top || rect.bottom > viewport.height || field.parentElement!.getAttribute("y") !== y) {
		throw Error("Keyboard covers text or moved the saved position");
	}
	field.blur();
	Reflect.deleteProperty(viewport, "height");
	settings.paperInput = "ink";
	inkView!.refresh();
	sd.scrollTop = 0;
	await frames();
}

async function runPages(): Promise<void> {
	await sleep(300);
	const path = "Test.md";
	await store.load(path);
	const metrics = pageGuideMetrics(settings.pageGuide)!;
	const sheets = single ? 1 : params.has("blank") ? 3 : 2;
	if (!params.has("auto") && !single) store.setPageCount(path, sheets);
	const anchor = { line: 0, hash: hashLine(inkOnly ? "" : "Rechnung") };
	const add = (stroke: Stroke) => store.addStroke(path, stroke);
	const y = metrics.height + (inkOnly ? 20 : single ? -110 : -42);
	if (!inkOnly) store.setTextBox(path, { id: "after-cut", anchor, x: 230, y, value: single ? "Seite 1" : "Seite 2" });
	add({ id: "after", anchor, tool: "pen", size: 5, color: "#008844", points: [[145, y + 6, 0.5], [210, y + 6, 0.5]] });
	add({ id: "cross", anchor, tool: "pen", size: 4, color: "#cc0000", points: [[90, 80, 0.5], [90, y + (single ? 25 : 150), 0.5]] });
	if (!inkOnly) add({ id: "mark", anchor, tool: "highlighter", size: 12, color: "#FFF01F", points: [],
		text: { ch: 0, endLine: lastLine, endCh: 8 } });
	if (single) await checkTextInput();
	const r = view.contentDOM.getBoundingClientRect();
	if (single) {
		settings.shapeFill = "solid";
		settings.shapeFillColor = "#FF0099";
		await pen([[r.left + 120, r.top + 100], [r.left + 180, r.top + 85], [r.left + 210, r.top + 160],
			[r.left + 125, r.top + 175], [r.left + 120, r.top + 100]]);
	} else {
		await pen([[r.left + 120, r.top + 55], [r.left + 140, r.top + 70], [r.left + 180, r.top + 43]]);
	}
	const finger = new Touch({ identifier: 1, target: view.contentDOM, clientX: 120, clientY: 210 });
	const free = ["touchstart", "touchmove", "touchend"].every(type =>
		view.contentDOM.dispatchEvent(new TouchEvent(type, {
			touches: type === "touchend" ? [] : [finger], changedTouches: [finger], bubbles: true, cancelable: true,
		})));
	view.scrollDOM.scrollTop = 90;
	await sleep(120);
	const file = Object.assign(new TFile(), { path, extension: "md" });
	const sections = (lastLine ? [0, lastLine] : [0]).map(line => ({ type: "paragraph", position: { start: { line }, end: { line } } }));
	const reading = new ReadingInk({
		...host,
		app: {
			vault: { getAbstractFileByPath: () => file, cachedRead: () => docText, getConfig: () => ({ includeName: params.has("name"), landscape }) },
			metadataCache: { getFileCache: () => ({ sections: inkOnly ? [] : sections }) },
			workspace: { on: () => {}, onLayoutReady: () => {}, getLeavesOfType: () => [] },
		},
		printSheets: () => params.has("noeditor") ? undefined : inkView?.printSheets(path, docText.split("\n")),
		printOptions: () => ({ include: true, style: params.get("style") ?? "themed" }),
	} as Any);
	let processSection!: (el: HTMLElement, ctx: Any) => Promise<void> | void;
	reading.install({ registerMarkdownPostProcessor: (fn: typeof processSection) => { processSection = fn; },
		register: () => {}, registerEvent: () => {} } as Any);
	const style = document.head.appendChild(document.createElement("style"));
	style.textContent = `@page{size:A4 ${landscape ? "landscape" : "portrait"};margin:1cm}
		.markdown-preview-view{width:${metrics.width}px;line-height:24px} p{margin:0}
		@media print{body > :not(.print){display:none!important} body{print-color-adjust:exact;margin:8px}
		.print .markdown-preview-view{padding:16px 0 24px}}`;
	// Reproduce the extra 32 CSS pixels on each side of the iPad continuation.
	if (inkOnly) style.textContent += `@media print {
		body .print > .markdown-preview-view.markdown-rendered {box-sizing:border-box;padding:32px!important}
	}`;
	const makePane = (cls: string) => {
		const root = document.body.appendChild(document.createElement("div"));
		root.className = cls;
		if (cls === "print" && params.has("name")) root.appendChild(document.createElement("h1")).textContent = "Test";
		const pane = root.appendChild(document.createElement("div"));
		pane.className = "markdown-preview-view markdown-rendered";
		if (inkOnly && cls === "print") return pane;
		for (const section of sections) {
			const block = pane.appendChild(document.createElement("div"));
			block.appendChild(document.createElement("p")).textContent = view.state.doc.line(section.position.start.line + 1).text;
		}
		return pane;
	};
	const pane = makePane("reading");
	const paper = makePane("print");
	for (const [i, el] of Array.from(pane.children).entries()) {
		const line = sections[i].position.start.line;
		await processSection(el as HTMLElement, { sourcePath: path, addChild: () => {},
			getSectionInfo: () => ({ text: docText, lineStart: line, lineEnd: line }) });
	}
	await processSection(paper, { sourcePath: path, getSectionInfo: () => null, promises: [] });
	await sleep(120);
	const counts = [view.dom, pane, paper].map(el => el.querySelectorAll(".pl-pen path").length);
	const marks = [pane, paper].map(el => el.querySelectorAll(".pl-hl path").length);
	if (inkOnly) {
		const ok = counts.join() === `3,3,${params.has("noeditor") ? 5 : 4}`
			&& view.dom.querySelectorAll(".pl-guide-label").length === sheets
			&& paper.querySelectorAll(".pl-reading-slice-svg").length === sheets;
		say([ok ? "PASS" : "FAIL", "paths", counts, "sheets", paper.children.length].join(" "));
		return;
	}
	const slice = paper.querySelector(single ? ".pl-print-sheet" : ".pl-print-sheet:nth-child(2)");
	const cut = slice?.querySelector("path")?.getAttribute("transform");
	const expected = view.dom.querySelector(".pl-paper-text")!.getBoundingClientRect().top
		- view.dom.querySelector(single ? ".pl-guide-paper" : ".pl-guide-break")!.getBoundingClientRect().top;
	const label = slice?.querySelector(".pl-paper-text");
	const actual = slice && label ? label.getBoundingClientRect().top - slice.getBoundingClientRect().top : NaN;
	const layoutOk = params.has("noeditor")
		? paper.querySelectorAll(".pl-reading-room-slice").length === sheets - 1
		: paper.querySelectorAll(".pl-print-sheet").length === sheets && expected > 0 && Math.abs(actual - expected) < 1
			&& slice && slice.getBoundingClientRect().height === metrics.height;
	// The fallback keeps the complete original SVG clipped on page one.
	const expectedPaths = single ? 3 : params.has("noeditor") ? 5 : 4;
	const readingY = pane.querySelector(".pl-paper-text")!.getBoundingClientRect().top - pane.getBoundingClientRect().top;
	const colored = !single || [view.dom, pane, paper].every(root =>
		Array.from(root.querySelectorAll(".pl-pen path")).some(p => getComputedStyle(p).fill === "rgb(255, 0, 153)"));
	const ok = colored && free && view.scrollDOM.scrollTop > 0 && counts.join() === `3,3,${expectedPaths}`
		&& Math.abs(readingY - y) < 1 && marks.every(n => n === sections.length)
		&& view.dom.querySelectorAll(".pl-guide-label").length === sheets && layoutOk;
	say([ok ? "PASS" : "FAIL", "fill", colored, "finger", free, "scroll", view.scrollDOM.scrollTop, "paths", counts, "highlights", marks, "cut", cut].join(" "));
}

(checkPages ? runPages() : run()).catch((e) => say("ERROR " + (e?.stack ?? e)));
