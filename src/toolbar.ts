/**
 * One floating toolbar per Markdown leaf. The grip moves, folds or docks the bar.
 * The current axis length determines which controls move into popovers. The user's
 * explicit collapse preference is independent of temporary split-view constraints.
 * Pen taps use onTap to keep the editor cursor in place and avoid duplicate clicks.
 */
import { MarkdownView, setIcon, setTooltip } from "obsidian";
import { cssColor } from "./inkView";
import {
	Bounds,
	Orientation,
	Rect,
	SNAP_PRESETS,
	Size,
	currentSnapPreset,
	nearestEdge,
	orientationOf,
	placeFloating,
	placePopover,
	popoverSide,
	snapPreset,
	statusBarInset,
	stripScrollState,
	stripWheelDelta,
	toFloatPos,
} from "./floating";
import { GRIP_LONG_PRESS_MS, GripPress } from "./grip";
import type { DrawShape } from "./shapes";
import {
	ActiveTool,
	EXTENDED_HIGHLIGHTER_COLORS,
	EXTENDED_PEN_COLORS,
	HOLD_MS_CHOICES,
	HighlighterWidth,
	PaletteColor,
	PenFavorite,
	PenFeel,
	PenPreset,
	PencilSettings,
	ToolbarEdge,
	colorLabel,
	toolTap,
} from "./settings";
import { SMOOTHING_LEVELS } from "./smoothing";
import { blockStylusTouch, onTap } from "./tap";
import type { ExportChoice } from "./exportOnce";
import { EXPORT_STYLES } from "./docStyle";
import { PAGE_GUIDE_FORMATS, PAGE_GUIDE_LABELS } from "./pageGuides";
import { PAPER_TEMPLATES, PAPER_TEMPLATE_LABELS } from "./paperTemplate";
import { formatZoomPercent } from "./zoom";

export interface ToolbarHost {
	getSettings(): PencilSettings;
	updateSettings(patch: Partial<PencilSettings>): void;
	undoInk(view: MarkdownView): void;
	redoInk(view: MarkdownView): void;
	canUndoInk(view: MarkdownView): boolean;
	canRedoInk(view: MarkdownView): boolean;
	/** Show the desktop-only "Mouse draws" toggle. */
	readonly showMouseToggle: boolean;
	// [Stage F] slim desktop toolbar + Select tool
	isSlim(): boolean;
	isDeskSelecting(): boolean;
	setDeskSelect(on: boolean): void;
	// [Stage H] one-shot PDF export from the ⋯ menu
	canExportPdf(view: MarkdownView): boolean;
	exportPdf(view: MarkdownView, choice: ExportChoice): void;
	/** Add extra blank scrollable page space to the current note editor. */
	addBlankPage(view: MarkdownView): void;
	removeBlankPage(view: MarkdownView): void;
	/** Page zoom controls. */
	getZoom(view: MarkdownView): number;
	zoomIn(view: MarkdownView): void;
	zoomOut(view: MarkdownView): void;
	resetZoom(view: MarkdownView): void;
	fitPage?(view: MarkdownView): void;
	/** Open the in-app Gemini AI assistant for this note. */
	openAssistantForView(view: MarkdownView): void;
}

const PRESETS: { key: PenPreset; label: string }[] = [
	{ key: "thin", label: "Thin pen" },
	{ key: "dashed", label: "Dashed pen" },
	{ key: "thick", label: "Thick pen" },
];
const PEN_FEEL_SPRITES: { feel: PenFeel; label: string; icon: string; path: string }[] = [
	{ feel: "ball", label: "Ballpoint", icon: "pen", path: "M2 12 Q9 1 17 8 T34 6" },
	{ feel: "notes", label: "Fountain", icon: "pen-tool", path: "M2 13 Q10 -2 18 6 Q25 15 34 4 Q26 20 16 9 Q11 3 2 13Z" },
	{ feel: "pencil", label: "Pencil", icon: "pencil", path: "M2 11 Q9 3 16 8 T34 6 M4 12 Q11 5 17 10 T30 9" },
	{ feel: "calligraphy", label: "Calligraphy", icon: "feather", path: "M2 12 L13 3 L22 10 L34 3 L23 15 L13 7Z" },
];
const HL_WIDTHS: { key: HighlighterWidth; label: string }[] = [
	{ key: "normal", label: "Normal highlighter" },
	{ key: "wide", label: "Wide highlighter" },
];
const TOOL_ICONS: Record<ActiveTool, string> = {
	pen: "pen-line",
	eraser: "eraser",
	highlighter: "highlighter",
	lasso: "lasso",
};
const TOOL_LABELS: Record<ActiveTool, string> = {
	pen: "Pen (tap again for options)",
	eraser: "Eraser (tap again for options)",
	highlighter: "Highlighter (tap again for options)",
	lasso: "Lasso: select, move, resize (tap again for options)",
};

/** Line-sample widths drawn in the (circular) preset buttons. */
const SAMPLE_WIDTH: Record<PenPreset, number> = { thin: 1.6, dashed: 1.8, thick: 3 };
const HL_SAMPLE_WIDTH: Record<HighlighterWidth, number> = { normal: 4.5, wide: 8 };
const SAMPLE_PATH = "M5 15 C 8 6, 11 6, 13 11 S 17 16, 19 7";
const SVG_NS = "http://www.w3.org/2000/svg";
/** Pen drags on the color strip scroll it after this much movement (px). */
const STRIP_SCROLL_MOVE = 8;

const FEEL_LABELS: Record<PenFeel, string> = {
	ball: "Fine",
	notes: "Fountain",
	pencil: "Pencil",
	marker: "Marker",
	calligraphy: "Calligraphy",
};

type OptionsKind = "pen" | "highlighter" | "eraser" | "lasso" | "verticalSpace";
type PopoverKind = "more" | ActiveTool | "select" | "snap" | "geometry" | "ruler" | "palette" | "color" | "favorite";

/** Tool/style popovers where starting a pen stroke outside should close the popover and draw immediately. */
const TOOL_POPOVERS: ReadonlySet<PopoverKind> = new Set([
	"pen",
	"highlighter",
	"eraser",
	"lasso",
	"favorite",
	"palette",
	"color",
	"ruler",
	"geometry",
]);

const SHAPE_ROWS: [DrawShape, string][][] = [
	[["freehand", "Freehand"], ["line", "Line"], ["arrow", "Arrow"]],
	[["rectangle", "Rectangle"], ["ellipse", "Ellipse"], ["triangle", "Triangle"], ["circle", "Circle"]],
];

interface DragState {
	pointerId: number;
	/** Stage M: tap / drag / long-press classification of this grip press. */
	press: GripPress;
	startX: number;
	startY: number;
	left0: number;
	top0: number;
	moved: boolean;
	edge: ToolbarEdge;
	/** A popover was open at the press (a tap then only closes the snap menu). */
	hadSnapMenu: boolean;
}

const GRIP_LABEL = "Drag to move · tap to collapse or expand · hold or right-click for positions";

const SMOOTHING_LABELS: Record<string, string> = { off: "Off", light: "Light", medium: "Medium", strong: "Strong" };

export class InkToolbar {
	readonly el: HTMLElement;
	private readonly leafEl: HTMLElement;
	private readonly barEl: HTMLElement;
	private readonly grip: HTMLElement;
	private readonly toolBtns = new Map<ActiveTool, HTMLElement>();
	private readonly undoBtn: HTMLElement;
	private readonly redoBtn: HTMLElement;
	private readonly moreBtn: HTMLElement;
	private readonly rulerBtn: HTMLElement;
	private readonly geometryBtn: HTMLElement;
	private readonly mathBtn: HTMLElement;
	private readonly history: HTMLElement;
	private readonly extras: HTMLElement;
	private readonly tools: HTMLElement;
	private compact = false;
	private narrow = false;
	private hideColors = false;
	private section: "Page" | "Tools" | "PDF" = "Page";
	private exportChoice: ExportChoice = {};
	private advancedPen = false;
	/** Stage M: the separator after the options area (where `optionsEl` returns from a popover). */
	private readonly optionsEndSep: HTMLElement;
	/** [Stage F] slim desktop variant: Draw with mouse, Select tool, Show/Hide ink, and desktop Mouse draws toggle. */
	private readonly mouseDrawBtn: HTMLElement;
	private readonly selectBtn: HTMLElement;
	private readonly textBtn: HTMLElement;
	private readonly eyeBtn: HTMLElement;
	private readonly mouseBtn: HTMLElement;
	private shownEye: boolean | null = null;
	private readonly optionsEl: HTMLElement;
	private optionsKind: OptionsKind | null = null;
	private selectedFavIndex = -1;
	/** In the favorite menu, null means choosing a slot to replace. */
	private editingFavIndex: number | null = null;
	private colorSlotBtns: { btn: HTMLElement; dot: HTMLElement; value: string }[] = [];
	private selectedColorSlot: { pen: number | null; highlighter: number | null } = { pen: null, highlighter: null };
	private editingColorSlot: number | null = null;
	private editingColorTool: "pen" | "highlighter" | null = null;
	private colorInputFocused = false;
	private stripWrap: HTMLElement | null = null;
	private strip: HTMLElement | null = null;
	private caption: HTMLElement | null = null;
	private popover: HTMLElement | null = null;
	private popoverKind: PopoverKind | null = null;
	private readonly outsideGuard: OutsideDismissGuard;
	private readonly resizeObs: ResizeObserver | null = null;
	private observedStatusBar: HTMLElement | null = null;
	private drag: DragState | null = null;
	private longPressTimer = 0;
	private layoutRaf = 0;
	private activeSliderId: number | null = null;
	/** Collapsed state / orientation last rendered (re-layout synchronously when they change). */
	private shownCollapsed: boolean | null = null;
	private shownOrientation: Orientation | null = null;

	constructor(
		private readonly view: MarkdownView,
		private readonly host: ToolbarHost,
	) {
		this.leafEl = view.containerEl;
		this.leafEl.addClass("pl-has-float");
		this.el = this.leafEl.createDiv({ cls: "ink-pages-toolbar" });
		this.outsideGuard = new OutsideDismissGuard(this.el.ownerDocument);

		// Keep editor focus/cursor: a press anywhere on the toolbar or its popover never moves focus,
		// except on native inputs (e.g. custom color picker) which need default activation on iPadOS.
		const keepFocus = (e: Event) => {
			const t = e.target as { tagName?: string } | null;
			const tag = t?.tagName?.toUpperCase();
			if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
			e.preventDefault();
		};
		this.el.addEventListener("pointerdown", keepFocus);
		this.el.addEventListener("mousedown", keepFocus);
		// Pencil presses on our buttons: no Scribble / text interaction (buttons fire on pen pointerup).
		blockStylusTouch(this.el);
		// Native strip and popover scrolling stays inside the toolbar.
		for (const type of DRAG_GUARDED) this.el.addEventListener(type, e => e.stopPropagation(), { passive: true });
		// Split view can leave less space than the tools and favorites need.
		this.el.addEventListener(
			"touchmove",
			(e) => {
				const target = e.target as Node | null;
				if (target?.instanceOf(Node) && (this.strip?.contains(target) || this.popover?.contains(target))) return;
				const bar = this.barEl;
				if (this.shownOrientation === "vertical" ? bar.scrollHeight > bar.clientHeight : bar.scrollWidth > bar.clientWidth) return;
				if (e.cancelable) e.preventDefault();
			},
			{ passive: false },
		);

		this.barEl = this.el.createDiv({ cls: "pl-capsule" });
		this.barEl.addEventListener("scroll", () => {
			if (this.popover) this.placePopoverEl(this.popover);
		}, { passive: true });
		this.grip = this.barEl.createDiv({ cls: "pl-grip", attr: { role: "button", "aria-label": GRIP_LABEL } });
		setIcon(this.grip, "grip-vertical");
		setTooltip(this.grip, GRIP_LABEL, { placement: "top" });
		this.grip.addEventListener("pointerdown", (e) => this.startDrag(e));
		// Stage M: right-click (desktop) opens the snap-position menu; never the browser/Obsidian menu.
		this.grip.addEventListener("contextmenu", (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.popoverKind !== "snap") this.togglePopover("snap", this.grip);
		});
		// The drag starts with the grip press: Obsidian must not see this touch (mobile swipe gestures).
		this.grip.addEventListener("touchstart", stopTouch, { passive: false });

		const history = this.history = this.barEl.createDiv({ cls: "pl-group pl-history" });
		this.undoBtn = this.button(history, "undo-2", "Undo ink", () => this.host.undoInk(this.view));
		this.redoBtn = this.button(history, "redo-2", "Redo ink", () => this.host.redoInk(this.view));
		this.barEl.createDiv({ cls: "pl-sep pl-history-sep" });

		const tools = this.tools = this.barEl.createDiv({ cls: "pl-group pl-tools" });
		this.textBtn = this.button(tools, "type", "Place or edit a text box", () => {
			this.closePopover();
			if (this.host.isDeskSelecting()) this.host.setDeskSelect(false);
			const s = this.host.getSettings();
			this.host.updateSettings(
				s.paperInput === "text"
					? { paperInput: "ink", verticalSpace: false }
					: { paperInput: "text", inkVisible: true, verticalSpace: false },
			);
		});
		this.textBtn.addClass("pl-tool");
		this.textBtn.dataset.tool = "text";
		this.mouseDrawBtn = this.button(tools, "pen-line", "Draw with mouse (show pen & drawing tools)", () => {
			this.closePopover();
			this.host.updateSettings({ mouseDraws: true, tool: "pen", paperInput: "ink", verticalSpace: false });
		});
		this.mouseDrawBtn.addClasses(["pl-tool", "pl-slim-only"]);
		this.mouseDrawBtn.dataset.tool = "mouse-draw";
		for (const t of ["pen", "highlighter", "eraser", "lasso"] as const) this.toolButton(tools, t);
		const extras = this.extras = this.barEl.createDiv({ cls: "pl-group pl-extras pl-full-only" });
		this.rulerBtn = this.button(extras, "ruler", "Ruler / Set square / Compass (tap again for options)", () => {
			const s = this.host.getSettings();
			const anyGuide = s.ruler || s.setSquare || s.compass;
			if (!anyGuide || s.verticalSpace || s.paperInput !== "ink") {
				this.closePopover();
				this.host.updateSettings({
					tool: "pen",
					penShape: "freehand",
					mathMode: false,
					verticalSpace: false,
					ruler: true,
					setSquare: false,
					compass: false,
					inkVisible: true,
				});
			} else {
				this.togglePopover("ruler", this.rulerBtn);
			}
		});
		this.rulerBtn.addClasses(["pl-tool", "pl-full-only"]);
		this.rulerBtn.setAttribute("aria-haspopup", "menu");
		this.rulerBtn.setAttribute("aria-expanded", "false");
		this.geometryBtn = this.button(extras, "shapes", "Shapes", () => this.togglePopover("geometry", this.geometryBtn));
		this.geometryBtn.addClasses(["pl-tool", "pl-full-only"]);
		this.geometryBtn.setAttribute("aria-haspopup", "menu");
		this.geometryBtn.setAttribute("aria-expanded", "false");
		this.mathBtn = this.button(extras, null, "Formula mode: handwriting → LaTeX", () => {
			const s = this.host.getSettings();
			const next = s.verticalSpace || s.paperInput !== "ink" || !s.mathMode;
			this.closePopover();
			this.host.updateSettings({
				mathMode: next,
				...(next ? { tool: "pen", penShape: "freehand", verticalSpace: false, ruler: false, setSquare: false, compass: false } : {}),
			});
		});
		this.mathBtn.addClasses(["pl-tool", "pl-full-only"]);
		this.mathBtn.appendChild(createFxSvgIcon(this.mathBtn.ownerDocument, 20));
		// [Stage F] desktop Select tool (slim variant only).
		this.selectBtn = this.button(tools, SELECT_ICON, SELECT_OFF_LABEL, () => {
			if (this.host.isDeskSelecting()) {
				this.togglePopover("select", this.selectBtn);
			} else {
				this.closePopover();
				const s = this.host.getSettings();
				if (s.verticalSpace || s.paperInput !== "ink") this.host.updateSettings({ verticalSpace: false, paperInput: "ink" });
				this.host.setDeskSelect(true);
			}
		});
		this.selectBtn.addClasses(["pl-tool", "pl-slim-only"]);
		this.selectBtn.dataset.tool = "select";
		this.selectBtn.setAttribute("aria-haspopup", "menu");
		this.selectBtn.setAttribute("aria-expanded", "false");

		this.barEl.createDiv({ cls: "pl-sep pl-exp pl-full-only pl-options-sep" });
		this.optionsEl = this.barEl.createDiv({ cls: "pl-options pl-exp pl-full-only" });

		// End group: ⋯ stays visible when collapsed; slim-only Hide ink and full-only Mouse draws collapse into ⋯.
		this.optionsEndSep = this.barEl.createDiv({ cls: "pl-sep" });
		const end = this.barEl.createDiv({ cls: "pl-group" });
		// [Stage F] Show/Hide ink directly on the slim bar.
		this.eyeBtn = this.button(end, "eye", "Hide ink", () => this.host.updateSettings({ inkVisible: !this.host.getSettings().inkVisible }));
		this.eyeBtn.addClasses(["pl-exp", "pl-slim-only"]);
		// Desktop full bar: one-click toggle to switch Mouse draws on/off (back to text cursor).
		this.mouseBtn = this.button(end, "mouse-pointer-2", "Mouse draws", () => {
			this.closePopover();
			this.host.updateSettings({ mouseDraws: !this.host.getSettings().mouseDraws });
		});
		this.mouseBtn.addClasses(["pl-exp", "pl-full-only", "pl-mouse"]);
		this.moreBtn = this.button(end, "more-horizontal", "More", () => this.togglePopover("more", this.moreBtn));
		this.moreBtn.setAttribute("aria-haspopup", "menu");
		this.moreBtn.setAttribute("aria-expanded", "false");
		for (const b of this.toolBtns.values()) b.addClass("pl-full-only");

		if (typeof ResizeObserver !== "undefined") {
			this.resizeObs = new ResizeObserver(() => this.scheduleLayout());
			this.resizeObs.observe(this.leafEl);
			this.resizeObs.observe(this.el);
		}
		this.refresh();
	}

	refresh(): void {
		const s = this.host.getSettings();
		this.textBtn.toggleClass("is-active", s.paperInput === "text");
		this.textBtn.setAttribute("aria-pressed", String(s.paperInput === "text"));
		this.el.toggleClass("is-paused", s.paperInput === "off");
		this.moreBtn.toggleClass("is-active", s.paperInput === "off" || s.verticalSpace);
		this.el.toggleClass("is-hidden", !s.toolbarVisible);
		if (!s.toolbarVisible) this.closePopover();
		this.el.toggleClass("is-collapsed", s.toolbarCollapsed);
		this.grip.setAttribute("aria-expanded", String(!s.toolbarCollapsed));
		// [Stage F] slim desktop variant (Mouse draws off): Undo, Redo, Text, Draw with mouse, Select, Show/Hide ink, ⋯.
		const slim = this.host.isSlim();
		const selecting = this.host.isDeskSelecting();
		this.el.toggleClass("is-slim", slim);
		this.mouseDrawBtn.toggleClass("is-hidden", !this.host.showMouseToggle);
		this.mouseBtn.toggleClass("is-hidden", !this.host.showMouseToggle);
		this.mouseBtn.toggleClass("is-active", s.mouseDraws);
		const mouseLabel = s.mouseDraws
			? "Mouse draws: on (click to return to text cursor)"
			: "Mouse draws: off (click to draw with mouse)";
		if (this.mouseBtn.getAttribute("aria-label") !== mouseLabel) {
			this.mouseBtn.setAttribute("aria-label", mouseLabel);
			setTooltip(this.mouseBtn, mouseLabel, { placement: "top" });
		}
		if (this.popoverKind === "select" && !selecting) this.closePopover();
		if (slim && this.popoverKind && TOOL_POPOVERS.has(this.popoverKind)) this.closePopover();
		this.selectBtn.toggleClass("is-active", selecting);
		// [Stage H] Select on is obvious: solid accent button + accent ring around the bar; the label says how out.
		this.el.toggleClass("is-selecting", selecting);
		const selectLabel = selecting ? SELECT_ON_LABEL : SELECT_OFF_LABEL;
		if (this.selectBtn.getAttribute("aria-label") !== selectLabel) {
			this.selectBtn.setAttribute("aria-label", selectLabel);
			setTooltip(this.selectBtn, selectLabel, { placement: "top" });
		}
		this.selectBtn.toggleClass("is-open", this.popoverKind === "select");
		if (this.shownEye !== s.inkVisible) {
			this.shownEye = s.inkVisible;
			const label = s.inkVisible ? "Hide ink" : "Show ink";
			setIcon(this.eyeBtn, s.inkVisible ? "eye" : "eye-off");
			this.eyeBtn.setAttribute("aria-label", label);
			setTooltip(this.eyeBtn, label, { placement: "top" });
		}
		this.eyeBtn.toggleClass("is-active", !s.inkVisible);
		// A tool popover belongs to the active tool.
		const k = this.popoverKind;
		if (k === "favorite" && (slim || s.verticalSpace || s.paperInput !== "ink" || s.tool !== "pen" || (this.editingFavIndex !== null && this.editingFavIndex >= s.penFavorites.length))) {
			this.closePopover();
		} else if (k === "color" && (slim || (s.tool !== "pen" && s.tool !== "highlighter"))) {
			this.closePopover();
		} else if (
			k &&
			k !== "more" &&
			k !== "select" &&
			k !== "snap" &&
			k !== "geometry" &&
			k !== "ruler" &&
			k !== "palette" &&
			k !== "favorite" &&
			k !== "color" &&
			(slim || k !== s.tool)
		) {
			this.closePopover();
		}
		this.el.toggleClass("is-vertical-space", s.verticalSpace);
		this.rulerBtn.toggleClass("is-active", s.paperInput === "ink" && !s.verticalSpace && (s.ruler || s.setSquare || s.compass));
		this.rulerBtn.toggleClass("is-open", !this.compact && this.popoverKind === "ruler");
		const shaping = s.paperInput === "ink" && s.tool === "pen" && !s.mathMode && !s.verticalSpace &&
			(s.penShape !== "freehand" || s.shapeFill !== "none");
		this.geometryBtn.toggleClass("is-active", shaping);
		this.mathBtn.toggleClass("is-active", s.paperInput === "ink" && !s.verticalSpace && s.mathMode);
		this.mathBtn.setAttribute("aria-pressed", String(this.mathBtn.hasClass("is-active")));
		for (const [tool, b] of this.toolBtns) {
			const active = s.paperInput === "ink" && !s.verticalSpace && tool === s.tool && !shaping && !s.mathMode;
			b.toggleClass("is-active", active);
			b.setAttribute("aria-pressed", String(active));
			b.toggleClass("is-open", this.popoverAnchor() === b);
		}
		this.applyOrientation(this.drag?.edge ?? s.toolbarEdge);
		this.renderOptions(s);
		this.refreshHistory();
		if (this.popover && this.popoverKind && this.activeSliderId === null && !this.colorInputFocused) {
			this.renderPopover(this.popover, this.popoverKind);
		}
		if (this.shownCollapsed !== s.toolbarCollapsed) {
			this.shownCollapsed = s.toolbarCollapsed;
			this.layout();
		} else {
			this.scheduleLayout();
		}
	}

	/** Undo/redo availability for this leaf's file. */
	refreshHistory(): void {
		this.setDisabled(this.undoBtn, !this.host.canUndoInk(this.view));
		this.setDisabled(this.redoBtn, !this.host.canRedoInk(this.view));
	}

	destroy(): void {
		this.resizeObs?.disconnect();
		if (this.layoutRaf) window.cancelAnimationFrame(this.layoutRaf);
		this.activeSliderId = null;
		this.clearLongPress();
		this.endDragGuards();
		this.closePopover();
		this.outsideGuard.clear();
		this.el.remove();
		if (!this.leafEl.querySelector(":scope > .ink-pages-toolbar")) this.leafEl.removeClass("pl-has-float");
	}

	// -------------------------------------------------------------------------------------------
	// Orientation
	// -------------------------------------------------------------------------------------------

	private applyOrientation(edge: ToolbarEdge): boolean {
		const o = orientationOf(edge);
		if (o === this.shownOrientation) return false;
		this.shownOrientation = o;
		this.el.dataset.orient = o;
		setIcon(this.grip, o === "horizontal" ? "grip-vertical" : "grip-horizontal");
		return true;
	}

	// -------------------------------------------------------------------------------------------
	// Placement (floating, draggable, clamped inside the leaf's content area)
	// -------------------------------------------------------------------------------------------

	/** Bounds of Obsidian's `.status-bar` in this window (or null when absent/hidden). */
	private statusBarBounds(): Bounds | null {
		const sb = this.leafEl.ownerDocument.querySelector<HTMLElement>(".status-bar");
		if (!sb) return null;
		if (sb !== this.observedStatusBar) {
			this.observedStatusBar = sb;
			this.resizeObs?.observe(sb);
		}
		const style = this.leafEl.ownerDocument.defaultView?.getComputedStyle(sb);
		if (style && (style.display === "none" || style.visibility === "hidden")) return null;
		const r = sb.getBoundingClientRect();
		return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
	}

	/** The area the bar may occupy (leaf below its view header and clear of the status bar), relative to the leaf. */
	private area(): { top: number; size: Size } {
		const header = this.leafEl.querySelector<HTMLElement>(":scope > .view-header");
		const top = header ? header.offsetTop + header.offsetHeight : 0;
		const leafRect = this.leafEl.getBoundingClientRect();
		const bottomInset = statusBarInset(
			{ left: leafRect.left, top: leafRect.top, right: leafRect.right, bottom: leafRect.bottom },
			this.statusBarBounds(),
		);
		return { top, size: { w: this.leafEl.clientWidth, h: Math.max(0, this.leafEl.clientHeight - top - bottomInset) } };
	}

	private barSize(): Size {
		return { w: this.el.offsetWidth, h: this.el.offsetHeight };
	}

	private scheduleLayout(): void {
		if (this.layoutRaf || this.drag) return;
		this.layoutRaf = window.requestAnimationFrame(() => {
			this.layoutRaf = 0;
			this.layout();
		});
	}

	/** Keep More reachable. Only the swatches scroll, except in extremely small splits. */
	private applyMaxSize(size: Size): void {
		const vertical = this.shownOrientation === "vertical";
		const length = Math.max(0, (vertical ? size.h : size.w) - 24);
		this.el.toggleClass("is-tiny", length < 316);
		this.el.style.maxWidth = vertical ? "" : `${length}px`;
		this.el.style.maxHeight = vertical ? `${length}px` : "";
		// Budgets include the grip, dividers and touch targets. Desktop uses smaller buttons.
		const desktop = this.host.showMouseToggle;
		const compact = this.host.getSettings().toolbarCollapsed || length < (desktop ? 540 : 564);
		const narrow = length < (desktop ? 410 : 420);
		const hideColors = length < (desktop ? 640 : 680);
		if (compact === this.compact && narrow === this.narrow && hideColors === this.hideColors) return;
		const previous = this.popoverAnchor();
		this.compact = compact;
		this.narrow = narrow;
		this.hideColors = hideColors;
		this.el.toggleClass("is-compact", compact);
		this.el.toggleClass("is-narrow", narrow);
		this.el.toggleClass("no-strip", hideColors);
		if (this.popover && this.popoverKind) {
			const next = this.popoverAnchor();
			if (previous !== next) {
				previous?.removeClass("is-open");
				previous?.setAttribute("aria-expanded", "false");
				next?.addClass("is-open");
				next?.setAttribute("aria-expanded", "true");
			}
			this.renderPopover(this.popover, this.popoverKind);
		}
	}

	/** Position the toolbar from the stored per-device position (clamped). */
	private layout(): void {
		if (this.drag || this.el.hasClass("is-hidden")) return;
		const { top, size } = this.area();
		if (size.w === 0 || this.el.offsetWidth === 0) return; // not rendered (hidden leaf / reading view)
		this.applyMaxSize(size);
		this.updateStripScroll();
		const p = placeFloating(size, this.barSize(), this.host.getSettings().toolbarPos);
		this.setPos(p.left, top + p.top);
		if (this.popover) this.placePopoverEl(this.popover);
	}

	private setPos(left: number, top: number): void {
		this.el.style.left = `${Math.round(left)}px`;
		this.el.style.top = `${Math.round(top)}px`;
	}

	/**
	 * Grip press (Stage M): drag = move (as in A3), tap = collapse/expand, long-press (touch/pen) =
	 * snap-position menu. Gesture guards run from the press until release whatever it turns into.
	 */
	private startDrag(e: PointerEvent): void {
		if (e.pointerType === "mouse" && e.button !== 0) return; // right button: `contextmenu`
		e.preventDefault();
		e.stopPropagation();
		if (this.drag) return;
		const hadSnapMenu = this.popoverKind === "snap";
		this.closePopover();
		const handle = this.grip;
		try {
			handle.setPointerCapture(e.pointerId);
		} catch {
			/* not fatal */
		}
		const press = new GripPress(e.pointerType, e.clientX, e.clientY, performance.now());
		this.drag = {
			pointerId: e.pointerId,
			press,
			startX: e.clientX,
			startY: e.clientY,
			left0: this.el.offsetLeft,
			top0: this.el.offsetTop,
			moved: false,
			edge: this.host.getSettings().toolbarEdge,
			hadSnapMenu,
		};
		this.startDragGuards();
		if (press.canLongPress) {
			this.longPressTimer = window.setTimeout(() => {
				this.longPressTimer = 0;
				if (this.drag?.press === press && press.hold(performance.now())) this.togglePopover("snap", this.grip);
			}, GRIP_LONG_PRESS_MS);
		}
		const move = (ev: PointerEvent) => {
			const d = this.drag;
			if (!d || ev.pointerId !== d.pointerId) return;
			ev.preventDefault();
			ev.stopPropagation();
			if (d.press.phase === "longpress") return; // the menu is open: the rest of the press is inert
			let dx = ev.clientX - d.startX;
			let dy = ev.clientY - d.startY;
			if (!d.moved) {
				if (!d.press.move(ev.clientX, ev.clientY)) return;
				d.moved = true;
				this.clearLongPress();
				this.el.addClass("is-dragging");
			}
			const { top, size } = this.area();
			const leafRect = this.leafEl.getBoundingClientRect();
			const px = ev.clientX - leafRect.left;
			const py = ev.clientY - leafRect.top - top;
			const edge = nearestEdge(size, px, py, d.edge);
			if (edge !== d.edge) {
				d.edge = edge;
				if (this.applyOrientation(edge)) {
					// The bar changed shape: keep the grip under the pointer and continue from there.
					this.applyMaxSize(size);
					this.updateStripScroll();
					const g = this.grip.getBoundingClientRect();
					const r = this.el.getBoundingClientRect();
					const gx = g.left + g.width / 2 - r.left;
					const gy = g.top + g.height / 2 - r.top;
					d.left0 = px - gx;
					d.top0 = top + py - gy;
					d.startX = ev.clientX;
					d.startY = ev.clientY;
					dx = 0;
					dy = 0;
				}
			}
			const bar = this.barSize();
			const p = placeFloating(size, bar, toFloatPos(size, bar, d.left0 + dx, d.top0 - top + dy));
			this.setPos(p.left, top + p.top);
		};
		const end = (ev: PointerEvent) => {
			const d = this.drag;
			if (!d || ev.pointerId !== d.pointerId) return;
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", end);
			handle.removeEventListener("pointercancel", end);
			handle.removeEventListener("lostpointercapture", end);
			this.clearLongPress();
			this.drag = null;
			this.endDragGuards();
			this.el.removeClass("is-dragging");
			const result = ev.type === "pointerup" ? d.press.up(ev.clientX, ev.clientY, performance.now()) : d.press.phase;
			if (d.moved) {
				const { top, size } = this.area();
				const pos = toFloatPos(size, this.barSize(), this.el.offsetLeft, this.el.offsetTop - top);
				this.host.updateSettings({ toolbarPos: pos, toolbarEdge: d.edge });
				return;
			}
			this.applyOrientation(this.host.getSettings().toolbarEdge);
			if (result === "longpress" && this.popoverKind !== "snap") {
				this.togglePopover("snap", this.grip); // a late timer: open on release
			} else if (result === "tap" && !d.hadSnapMenu) {
				this.setCollapsed(!this.host.getSettings().toolbarCollapsed);
			}
		};
		handle.addEventListener("pointermove", move);
		handle.addEventListener("pointerup", end);
		handle.addEventListener("pointercancel", end);
		handle.addEventListener("lostpointercapture", end);
	}

	private clearLongPress(): void {
		if (this.longPressTimer) window.clearTimeout(this.longPressTimer);
		this.longPressTimer = 0;
	}

	/**
	 * While dragging: every touch event is cancelled and stopped in the document's capture phase,
	 * before Obsidian's (bubbling) mobile gesture handlers — sidebars and pull-down never open.
	 */
	private startDragGuards(): void {
		const doc = this.el.ownerDocument;
		for (const t of DRAG_GUARDED) doc.addEventListener(t, stopTouch, { capture: true, passive: false });
	}

	private endDragGuards(): void {
		const doc = this.el.ownerDocument;
		for (const t of DRAG_GUARDED) doc.removeEventListener(t, stopTouch, { capture: true });
	}

	private setCollapsed(collapsed: boolean): void {
		this.closePopover();
		this.host.updateSettings({ toolbarCollapsed: collapsed });
	}

	// -------------------------------------------------------------------------------------------
	// Tool options (fixed-size area)
	// -------------------------------------------------------------------------------------------

	private activeFavorite(s: PencilSettings): number {
		const matches = (fav: PenFavorite) => fav.preset === s.penPreset && fav.feel === s.penFeel
			&& fav.color.toLowerCase() === s.penColor.toLowerCase() && fav.width === s.penWidths[s.penPreset];
		// Editing can produce identical pens. Keep the tapped slot as the only selection.
		const preferred = s.penFavorites[this.selectedFavIndex];
		return preferred && matches(preferred) ? this.selectedFavIndex : s.penFavorites.findIndex(matches);
	}

	private renderFavorites(el: HTMLElement, s: PencilSettings): void {
		this.subtitle(el, "Saved pens");
		const group = el.createDiv({ cls: "pl-favorites" });
		const active = this.activeFavorite(s);
		s.penFavorites.forEach((fav, index) => {
			const icon = PEN_FEEL_SPRITES.find((item) => item.feel === fav.feel)?.icon ?? "pen";
			const btn = this.button(group, null, this.favoriteLabel(fav, index), () => {
				if (index === active) return;
				this.selectedFavIndex = index;
				this.host.updateSettings({
					penPreset: fav.preset, penFeel: fav.feel, penColor: fav.color,
					penWidths: { ...s.penWidths, [fav.preset]: fav.width },
				});
			});
			setIcon(btn.createSpan(), icon);
			btn.addClass("pl-fav-slot");
			btn.toggleClass("is-active", index === active);
			btn.setAttribute("aria-pressed", String(index === active));
			const sample = btn.createSpan({ cls: "pl-fav-ink" });
			const color = cssColor(fav.color, "pen");
			sample.style.background = fav.preset === "dashed"
				? `repeating-linear-gradient(to right, ${color} 0 5px, transparent 5px 8px)` : color;
			sample.style.height = `${Math.min(6, Math.max(2, fav.width))}px`;
		});
		const edit = this.button(group, "sliders-horizontal", "Edit selected pen", () => {
			this.closePopover();
			this.selectedFavIndex = active;
			this.editingFavIndex = active;
			this.togglePopover("favorite", this.toolBtns.get("pen")!);
		});
		this.setDisabled(edit, active < 0);
		const add = this.button(group, "plus", "Save current pen to favorites", () => {
			if (s.penFavorites.length < 4) this.saveCurrentFavorite(s.penFavorites.length);
			else this.togglePopover("favorite", this.toolBtns.get("pen")!);
		});
		add.addClass("pl-fav-add");
		this.setDisabled(add, active >= 0);
	}

	private favoriteLabel(fav: PenFavorite, index: number): string {
		const color = fav.color === "ink" ? "Ink" : colorLabel(fav.color, "pen");
		return `${index + 1}. ${fav.label} · ${color} · ${fav.width} px · ${fav.preset}`;
	}

	private saveCurrentFavorite(index: number): void {
		const s = this.host.getSettings();
		const penFavorites = [...s.penFavorites];
		penFavorites[index] = {
			id: penFavorites[index]?.id ?? `fav-${Date.now().toString(36)}`,
			label: FEEL_LABELS[s.penFeel],
			preset: s.penPreset,
			feel: s.penFeel,
			color: s.penColor,
			width: s.penWidths[s.penPreset],
		};
		this.selectedFavIndex = index;
		this.host.updateSettings({ penFavorites });
	}

	private renderOptions(s: PencilSettings): void {
		const kind: OptionsKind = s.verticalSpace ? "verticalSpace" : s.tool;
		if (kind !== this.optionsKind) {
			// Rebuild only when the tool changes, so the color strip keeps its scroll position.
			this.optionsKind = kind;
			this.optionsEl.empty();
			this.colorSlotBtns = [];
			this.stripWrap = null;
			this.strip = null;
			this.caption = null;
			if (kind === "pen" || kind === "highlighter") {
				this.buildStrip(kind, kind === "pen" ? s.penPalette.length : s.highlighterPalette.length);
			} else if (kind === "verticalSpace") {
				this.caption = this.optionsEl.createDiv({ cls: "pl-caption" });
				onTap(this.caption, () => this.host.updateSettings({ verticalSpace: false }));
			} else {
				// Eraser / lasso: the reserved area shows the current mode (options: tap the tool again).
				this.caption = this.optionsEl.createDiv({ cls: "pl-caption" });
				onTap(this.caption, () => this.togglePopover(kind, this.toolBtns.get(kind)!));
			}
			this.updateOptions(s);
			return;
		}
		this.updateOptions(s);
	}

	private renderVariants(el: HTMLElement, kind: "pen" | "highlighter"): void {
		if (kind === "pen") {
			this.buildVariants(el, PRESETS, (k) => this.host.updateSettings({ penPreset: k }), (k, path) => {
				path.setAttribute("stroke-width", String(SAMPLE_WIDTH[k]));
				if (k === "dashed") {
					path.setAttribute("stroke-dasharray", "3.2 2.6");
					path.setAttribute("stroke-linecap", "butt");
				}
			});
		} else if (kind === "highlighter") {
			this.buildVariants(el, HL_WIDTHS, (k) => this.host.updateSettings({ highlighterWidth: k }), (k, path) => {
				path.setAttribute("stroke-width", String(HL_SAMPLE_WIDTH[k]));
				path.setAttribute("stroke-linecap", "butt");
				path.addClass("is-highlighter");
			});
		}
	}

	private activeColorIndex(tool: "pen" | "highlighter", palette: readonly string[], current: string): number {
		const preferred = this.selectedColorSlot[tool];
		const lower = current.toLowerCase();
		if (preferred !== null && preferred >= 0 && preferred < palette.length && palette[preferred].toLowerCase() === lower) {
			return preferred;
		}
		return palette.findIndex((v) => v.toLowerCase() === lower);
	}

	private updateOptions(s: PencilSettings): void {
		const kind = this.optionsKind;
		if (kind === "verticalSpace") {
			if (!this.caption) return;
			const text = "Adjust space · tap to exit";
			if (this.caption.textContent !== text) this.caption.setText(text);
			return;
		}
		if (kind === "eraser" || kind === "lasso") {
			if (!this.caption) return;
			const text =
				kind === "eraser"
					? `${s.eraserMode === "precise" ? `Precise · ${s.eraserSize.toUpperCase()}` : "Whole stroke"}${s.eraseHighlighterOnly ? " · highlighter only" : ""}`
					: s.lassoFilter === "both"
						? "Selects pen + highlighter"
						: s.lassoFilter === "pen"
							? "Selects pen only"
							: "Selects highlighter only";
			if (this.caption.textContent !== text) this.caption.setText(text);
			return;
		}
		if (kind !== "pen" && kind !== "highlighter") return;
		const pen = kind === "pen";
		const tool: "pen" | "highlighter" = pen ? "pen" : "highlighter";
		const palette = pen ? s.penPalette : s.highlighterPalette;
		const current = pen ? s.penColor : s.highlighterColor;
		const activeIdx = this.activeColorIndex(tool, palette, current);
		const changed = activeIdx >= 0 && !this.colorSlotBtns[activeIdx]?.btn.hasClass("is-active");
		for (let i = 0; i < this.colorSlotBtns.length; i++) {
			const slot = this.colorSlotBtns[i];
			const value = palette[i] ?? current;
			const isOpen = this.popoverKind === "color" && this.editingColorTool === tool && this.editingColorSlot === i && !this.hideColors && !s.toolbarCollapsed;
			slot.btn.toggleClass("is-active", i === activeIdx);
			slot.btn.setAttribute("aria-pressed", String(i === activeIdx));
			slot.btn.toggleClass("is-open", isOpen);
			slot.btn.setAttribute("aria-expanded", String(isOpen));
			if (slot.value !== value) {
				slot.value = value;
				slot.dot.style.background = cssColor(value, tool);
				const tip = `${colorLabel(value, tool)} (tap again to change)`;
				slot.btn.setAttribute("aria-label", tip);
				setTooltip(slot.btn, tip, { placement: "top" });
			}
		}
		if (changed) this.revealActiveColor();
	}

	private buildVariants<K extends string>(
		el: HTMLElement,
		items: { key: K; label: string }[],
		select: (k: K) => void,
		style: (k: K, path: SVGPathElement) => void,
	): void {
		const group = el.createDiv({ cls: "pl-variants" });
		const current = this.host.getSettings();
		const pen = current.tool === "pen";
		for (const it of items) {
			const btn = this.button(group, null, it.label, () => {
				const s = this.host.getSettings();
				const pen = s.tool === "pen";
				if (it.key === (pen ? s.penPreset : s.highlighterWidth)) {
					const tool = pen ? "pen" : "highlighter";
					const index = this.activeColorIndex(tool, pen ? s.penPalette : s.highlighterPalette, pen ? s.penColor : s.highlighterColor);
					if (this.popoverKind === "color") this.closePopover();
					else this.openColorPopover(tool, index);
					return;
				}
				select(it.key);
			});
			btn.addClass("pl-variant");
			const svg = group.ownerDocument.createElementNS(SVG_NS, "svg");
			svg.setAttribute("viewBox", "0 0 24 22");
			svg.setAttribute("class", "pl-sample");
			const path = group.ownerDocument.createElementNS(SVG_NS, "path");
			path.setAttribute("d", SAMPLE_PATH);
			path.setAttribute("fill", "none");
			path.setAttribute("stroke-linecap", "round");
			path.setAttribute("stroke-linejoin", "round");
			style(it.key, path);
			svg.appendChild(path);
			btn.appendChild(svg);
			const selected = it.key === (pen ? current.penPreset : current.highlighterWidth);
			btn.toggleClass("is-active", selected);
			btn.setAttribute("aria-pressed", String(selected));
			path.style.stroke = cssColor(pen ? current.penColor : current.highlighterColor);
			btn.createSpan({ text: it.label.split(" ")[0] });
		}
	}

	private buildStrip(tool: "pen" | "highlighter", slotCount: number): void {
		const wrap = this.optionsEl.createDiv({ cls: "pl-strip-wrap" });
		const prevBtn = this.button(wrap, "chevron-left", "Scroll colors back", () => this.scrollStrip(-1));
		prevBtn.addClasses(["pl-strip-nav", "pl-strip-prev"]);
		const strip = wrap.createDiv({ cls: "pl-strip" });
		const vertical = () => this.shownOrientation === "vertical" && this.optionsEl.parentElement === this.barEl;
		// Desktop convenience: the wheel scrolls the strip along its axis.
		strip.addEventListener(
			"wheel",
			(e) => {
				const isVert = vertical();
				const total = isVert ? strip.scrollHeight : strip.scrollWidth;
				const client = isVert ? strip.clientHeight : strip.clientWidth;
				const delta = stripWheelDelta(e.deltaX, e.deltaY, e.deltaMode, client, isVert);
				if (!delta || total <= client) return;
				if (!isVert) {
					e.preventDefault();
					strip.scrollLeft += delta;
					this.updateStripScroll();
				} else if (e.deltaMode !== 0) {
					e.preventDefault();
					strip.scrollTop += delta;
					this.updateStripScroll();
				}
			},
			{ passive: false },
		);
		strip.addEventListener("scroll", () => this.updateStripScroll(), { passive: true });
		// The Pencil can't pan the strip natively (its touches are cancelled): scroll it by hand.
		let pan: { id: number; x: number; y: number; left: number; top: number; active: boolean } | null = null;
		strip.addEventListener("pointerdown", (e) => {
			pan = e.pointerType === "pen" ? { id: e.pointerId, x: e.clientX, y: e.clientY, left: strip.scrollLeft, top: strip.scrollTop, active: false } : null;
		});
		strip.addEventListener("pointermove", (e) => {
			if (!pan || e.pointerId !== pan.id) return;
			const dx = e.clientX - pan.x;
			const dy = e.clientY - pan.y;
			if (!pan.active && Math.hypot(dx, dy) < STRIP_SCROLL_MOVE) return;
			pan.active = true;
			if (vertical()) strip.scrollTop = pan.top - dy;
			else strip.scrollLeft = pan.left - dx;
		});
		const endPan = (e: PointerEvent) => {
			if (pan && e.pointerId === pan.id) pan = null;
		};
		strip.addEventListener("pointerup", endPan);
		strip.addEventListener("pointercancel", endPan);
		for (let i = 0; i < slotCount; i++) {
			const b = this.button(strip, null, "Color (tap again to change)", () => this.tapColorSlot(tool, i));
			b.addClass("pl-color");
			b.setAttribute("aria-haspopup", "menu");
			b.setAttribute("aria-expanded", "false");
			const dot = b.createSpan({ cls: "pl-color-dot" });
			this.colorSlotBtns.push({ btn: b, dot, value: "" });
		}
		const nextBtn = this.button(wrap, "chevron-right", "Scroll colors forward", () => this.scrollStrip(1));
		nextBtn.addClasses(["pl-strip-nav", "pl-strip-next"]);
		this.stripWrap = wrap;
		this.strip = strip;
	}

	private tapColorSlot(tool: "pen" | "highlighter", index: number): void {
		const s = this.host.getSettings();
		const isHl = tool === "highlighter";
		const palette = isHl ? s.highlighterPalette : s.penPalette;
		const current = isHl ? s.highlighterColor : s.penColor;
		const slotColor = palette[index];
		if (!slotColor) return;
		const activeIdx = this.activeColorIndex(tool, palette, current);
		if (activeIdx === index && slotColor.toLowerCase() === current.toLowerCase()) {
			if (this.popoverKind === "color" && this.editingColorTool === tool && this.editingColorSlot === index) {
				this.closePopover();
				return;
			}
			this.openColorPopover(tool, index);
			return;
		}
		if (this.popoverKind === "color") this.closePopover();
		this.selectedColorSlot[tool] = index;
		this.host.updateSettings(isHl ? { highlighterColor: slotColor } : { penColor: slotColor });
	}

	private openColorPopover(tool: "pen" | "highlighter", index: number): void {
		if (this.popoverKind !== null) this.closePopover();
		this.editingColorTool = tool;
		this.editingColorSlot = index;
		const s = this.host.getSettings();
		const anchor = (!s.toolbarCollapsed && !this.hideColors ? this.colorSlotBtns[index]?.btn : null) ?? this.toolBtns.get(s.tool) ?? this.moreBtn;
		this.togglePopover("color", anchor);
	}

	private applySlotColor(tool: "pen" | "highlighter", index: number | null, color: string): void {
		const s = this.host.getSettings();
		const isHl = tool === "highlighter";
		const nextPalette = [...(isHl ? s.highlighterPalette : s.penPalette)];
		if (index !== null && index >= 0 && index < nextPalette.length) {
			nextPalette[index] = color;
			this.selectedColorSlot[tool] = index;
		}
		this.host.updateSettings(
			isHl ? { highlighterPalette: nextPalette, highlighterColor: color } : { penPalette: nextPalette, penColor: color },
		);
	}

	private scrollStrip(dir: -1 | 1): void {
		const strip = this.strip;
		if (!strip) return;
		const isVert = this.shownOrientation === "vertical";
		const client = isVert ? strip.clientHeight : strip.clientWidth;
		const step = Math.max(32, Math.floor(client * 0.75));
		if (typeof strip.scrollBy === "function") {
			strip.scrollBy({ left: isVert ? 0 : dir * step, top: isVert ? dir * step : 0, behavior: "smooth" });
		} else if (isVert) {
			strip.scrollTop += dir * step;
		} else {
			strip.scrollLeft += dir * step;
		}
		this.updateStripScroll();
	}

	/** Show scroll arrows / edge fades only for sides of `.pl-strip` that currently overflow. */
	private updateStripScroll(): void {
		const strip = this.strip;
		const wrap = this.stripWrap;
		if (!strip || !wrap || this.optionsEl.parentElement !== this.barEl) return;
		const isVert = this.shownOrientation === "vertical";
		const { canPrev, canNext } = stripScrollState(
			isVert ? strip.scrollTop : strip.scrollLeft,
			isVert ? strip.clientHeight : strip.clientWidth,
			isVert ? strip.scrollHeight : strip.scrollWidth,
		);
		wrap.toggleClass("can-scroll-prev", canPrev);
		wrap.toggleClass("can-scroll-next", canNext);
		strip.toggleClass("is-scrollable", canNext);
		strip.toggleClass("is-scrollable-prev", canPrev);
	}

	/** Scroll the strip (not the page) so the selected color is visible. */
	private revealActiveColor(): void {
		const strip = this.strip;
		if (!strip || this.optionsEl.parentElement !== this.barEl) return;
		const active = this.colorSlotBtns.find((s) => s.btn.hasClass("is-active"))?.btn;
		if (!active) return;
		if (this.shownOrientation === "vertical") {
			const top = active.offsetTop - strip.offsetTop;
			if (top + active.offsetHeight > strip.scrollTop + strip.clientHeight || top < strip.scrollTop) strip.scrollTop = top;
			this.updateStripScroll();
			return;
		}
		const left = active.offsetLeft - strip.offsetLeft;
		if (left + active.offsetWidth > strip.scrollLeft + strip.clientWidth || left < strip.scrollLeft) {
			strip.scrollLeft = left;
		}
		this.updateStripScroll();
	}

	// -------------------------------------------------------------------------------------------
	// Popovers: ⋯ and the Stage E tool settings
	// -------------------------------------------------------------------------------------------

	private togglePopover(kind: PopoverKind, anchor: HTMLElement): void {
		if (this.popoverKind === kind) {
			this.closePopover();
			return;
		}
		this.closePopover();
		const el = this.el.createDiv({ cls: `pl-popover pl-popover-${kind}`, attr: { role: "menu" } });
		this.popover = el;
		this.popoverKind = kind;
		el.dataset.anchor = kind;
		this.renderPopover(el, kind);
		anchor = this.popoverAnchor() ?? anchor;
		anchor.addClass("is-open");
		anchor.setAttribute("aria-expanded", "true");
		this.el.ownerDocument.addEventListener("pointerdown", this.onOutside, true);
	}

	/** Toggle the quick Apple Pencil tool palette popover (also triggered by bridged Squeeze). */
	togglePalette(): void {
		if (!this.host.getSettings().toolbarVisible) this.host.updateSettings({ toolbarVisible: true });
		if (this.host.isSlim()) return;
		const anchor = this.toolBtns.get(this.host.getSettings().tool) ?? this.moreBtn;
		this.togglePopover("palette", anchor);
	}

	private popoverAnchor(): HTMLElement | null {
		const k = this.popoverKind;
		if (!k) return null;
		if (k === "select") return this.selectBtn; // [Stage F]
		if (k === "snap") return this.grip; // [Stage M]
		if (this.compact && (k === "ruler" || k === "geometry")) return this.moreBtn;
		if (k === "ruler") return this.rulerBtn;
		if (k === "geometry") return this.geometryBtn;
		if (k === "palette") return this.toolBtns.get(this.host.getSettings().tool) ?? this.moreBtn;
		if (k === "favorite") return this.toolBtns.get("pen") ?? this.moreBtn;
		if (k === "color") {
			const s = this.host.getSettings();
			const slotBtn =
				this.editingColorSlot !== null && !s.toolbarCollapsed && !this.hideColors ? this.colorSlotBtns[this.editingColorSlot]?.btn : null;
			return slotBtn ?? this.toolBtns.get(s.tool) ?? this.moreBtn;
		}
		return k === "more" ? this.moreBtn : (this.toolBtns.get(k) ?? null);
	}

	/** Next to the bar on the side with more room, centered on its button, inside the leaf. */
	private placePopoverEl(el: HTMLElement): void {
		const anchor = this.popoverAnchor();
		if (!anchor) return;
		const { top: areaTop, size } = this.area();
		const leafRect = this.leafEl.getBoundingClientRect();
		const rel = (r: DOMRect): Rect => ({ left: r.left - leafRect.left, top: r.top - leafRect.top - areaTop, w: r.width, h: r.height });
		const bar = rel(this.el.getBoundingClientRect());
		const side = popoverSide(this.shownOrientation ?? "horizontal", bar, size);
		const roomH = side === "above" ? bar.top : side === "below" ? size.h - bar.top - bar.h : size.h;
		const roomW = side === "left" ? bar.left : side === "right" ? size.w - bar.left - bar.w : size.w;
		el.style.maxHeight = `${Math.max(0, roomH - 16)}px`;
		el.style.maxWidth = `${Math.max(0, roomW - 16)}px`;
		const p = placePopover(side, bar, rel(anchor.getBoundingClientRect()), { w: el.offsetWidth, h: el.offsetHeight }, size);
		el.dataset.side = side;
		// The popover lives inside the toolbar element: convert to its coordinates.
		el.style.left = `${Math.round(p.left - bar.left)}px`;
		el.style.top = `${Math.round(p.top - bar.top)}px`;
	}

	private closePopover(): void {
		this.activeSliderId = null;
		this.colorInputFocused = false;
		if (!this.popover) return;
		this.returnOptions();
		this.restoreGroups();
		const anchor = this.popoverAnchor();
		anchor?.removeClass("is-open");
		anchor?.setAttribute("aria-expanded", "false");
		this.popover.remove();
		this.popover = null;
		this.popoverKind = null;
		this.section = "Page";
		this.exportChoice = {};
		this.advancedPen = false;
		this.editingFavIndex = null;
		this.editingColorSlot = null;
		this.editingColorTool = null;
		this.el.ownerDocument.removeEventListener("pointerdown", this.onOutside, true);
	}

	/** Pen, finger or mouse press outside the toolbar closes the popover; tool popovers let pen strokes start immediately. */
	private readonly onOutside = (e: PointerEvent): void => {
		if ((e.target as Node | null)?.instanceOf(Node) && this.el.contains(e.target as Node)) return;
		const kind = this.popoverKind;
		this.closePopover();
		if (e.pointerType === "pen" && kind && TOOL_POPOVERS.has(kind)) return;
		if (kind === "geometry" && e.pointerType === "mouse" && this.host.getSettings().mouseDraws) return;
		this.outsideGuard.consume(e);
	};

	/**
	 * Reparent the existing swatches so each color has one control across all layouts.
	 */
	private hostsOptions(kind: PopoverKind): boolean {
		const s = this.host.getSettings();
		return (s.toolbarCollapsed || this.hideColors) && !this.host.isSlim() && !s.verticalSpace && (kind === "pen" || kind === "highlighter") && kind === s.tool;
	}

	private returnOptions(): void {
		if (this.optionsEl.parentElement === this.barEl) return;
		this.optionsEl.removeClass("is-hosted");
		this.optionsEndSep.before(this.optionsEl);
	}

	private restoreGroups(): void {
		if (this.history.parentElement !== this.barEl) this.grip.after(this.history);
		if (this.extras.parentElement !== this.barEl) this.tools.after(this.extras);
	}

	private renderMore(el: HTMLElement, s: PencilSettings): void {
		const set = (patch: Partial<PencilSettings>) => this.host.updateSettings(patch);
		const redraw = () => this.renderPopover(el, "more");
		const slim = this.host.isSlim();
		this.restoreGroups();
		if (this.narrow || (this.compact && !slim)) {
			const shortcuts = el.createDiv({ cls: "pl-shortcuts" });
			if (this.narrow) shortcuts.appendChild(this.history);
			if (!slim) shortcuts.appendChild(this.extras);
		}
		const tabs = el.createDiv({ cls: "pl-sections" });
		this.segmented(tabs, (["Page", "Tools", "PDF"] as const).map((section) => ({
			label: section,
			active: this.section === section,
			run: () => {
				this.section = section;
				el.scrollTop = 0;
				redraw();
			},
		})));
		if (this.section === "Tools") {
			this.menuItem(el, "sparkles", "Ask Gemini", false, () => this.host.openAssistantForView(this.view));
			if (!slim || s.toolbarCollapsed) {
				this.menuItem(el, s.inkVisible ? "eye-off" : "eye", s.inkVisible ? "Hide ink" : "Show ink", false, () =>
					set({ inkVisible: !s.inkVisible }),
				);
			}
			if (this.host.showMouseToggle && !slim && (this.narrow || s.toolbarCollapsed)) {
				this.menuItem(el, "mouse-pointer-2", "Mouse draws", s.mouseDraws, () => set({ mouseDraws: !s.mouseDraws }));
			}
			this.toggle(el, "Handwriting", s.paperInput === "ink", () =>
				set({ paperInput: s.paperInput === "ink" ? "off" : "ink", verticalSpace: false }),
			);
			if (s.toolbarPos || s.toolbarEdge !== "bottom") {
				this.menuItem(el, "move-down", "Reset toolbar position", false, () => set({ toolbarPos: null, toolbarEdge: "bottom" }));
			}
			return;
		}
		if (this.section === "PDF") {
			if (this.host.canExportPdf(this.view)) {
				const style = this.exportChoice.style ?? s.defaultExportStyle;
				const include = this.exportChoice.include ?? s.includeInkInPdf;
				this.segmented(el, EXPORT_STYLES.map((value) => ({
					label: value === "document" ? "Document" : "Themed",
					active: value === style,
					run: () => { this.exportChoice.style = value; redraw(); },
				})), "Style for this export");
				this.toggle(el, "Include ink", include, () => { this.exportChoice.include = !include; redraw(); });
				this.menuItem(el, "file-down", "Export PDF", false, () => this.host.exportPdf(this.view, { style, include })).addClass("pl-primary");
			} else {
				this.toggle(el, "Include ink by default", s.includeInkInPdf, () => set({ includeInkInPdf: !s.includeInkInPdf }));
			}
			return;
		}
		this.segmented(el, [
			{ label: "−", active: false, run: () => this.host.zoomOut(this.view) },
			{ label: formatZoomPercent(this.host.getZoom(this.view)), active: Math.abs(this.host.getZoom(this.view) - 1) < 0.01, run: () => this.host.resetZoom(this.view) },
			...(this.host.fitPage ? [{ label: "Fit", active: false, run: () => this.host.fitPage!(this.view) }] : []),
			{ label: "+", active: false, run: () => this.host.zoomIn(this.view) },
		], "Zoom");
		const guides = el.createDiv({ cls: "pl-page-sizes" });
		this.segmented(guides, PAGE_GUIDE_FORMATS.map((f) => ({
			label: PAGE_GUIDE_LABELS[f], active: s.pageGuide === f, run: () => set({ pageGuide: f }),
		})), "Page guides", true);
		const paper = el.createDiv({ cls: "pl-paper-choices" });
		this.segmented(paper, PAPER_TEMPLATES.map((tpl) => ({
			label: PAPER_TEMPLATE_LABELS[tpl], active: s.paperTemplate === tpl, run: () => set({ paperTemplate: tpl }),
		})), "Paper");
		this.menuItem(el, "file-plus-2", "Add blank page space", false, () => this.host.addBlankPage(this.view));
		this.menuItem(el, "file-minus-2", "Remove last blank page", false, () => this.host.removeBlankPage(this.view));
		this.menuItem(el, "unfold-vertical", "Adjust vertical space", s.verticalSpace, () => set({ verticalSpace: !s.verticalSpace }));
	}

	private renderPopover(el: HTMLElement, kind: PopoverKind): void {
		const prevScrollTop = el.scrollTop || 0;
		const hosted = this.hostsOptions(kind);
		if (!hosted) this.returnOptions();
		el.empty();
		el.toggleClass("has-options", hosted);
		const s = this.host.getSettings();
		const set = (patch: Partial<PencilSettings>) => this.host.updateSettings(patch);
		switch (kind) {
			case "snap": // [Stage M] preset positions (long-press / right-click the grip)
				{
					this.title(el, "Move toolbar to");
					const current = currentSnapPreset(s.toolbarPos, s.toolbarEdge);
					for (const p of SNAP_PRESETS) {
						this.menuItem(el, p.icon, p.label, p.key === current, () => {
							const { pos, edge } = snapPreset(p.key);
							set({ toolbarPos: pos, toolbarEdge: edge });
						});
					}
				}
				break;
			case "more":
				this.renderMore(el, s);
				break;
			case "ruler":
				this.title(el, "Ruler & drawing guides");
				this.segmented(
					el,
					[
						{
							label: "Off",
							active: !s.ruler && !s.setSquare && !s.compass,
							run: () => {
								this.closePopover();
								set({ ruler: false, setSquare: false, compass: false });
							},
						},
						{
							label: "Ruler",
							active: s.ruler,
							run: () => set({ tool: "pen", penShape: "freehand", mathMode: false, ruler: true, setSquare: false, compass: false, inkVisible: true }),
						},
						{
							label: "Set square",
							active: s.setSquare,
							run: () => set({ tool: "pen", penShape: "freehand", mathMode: false, ruler: false, setSquare: true, compass: false, inkVisible: true }),
						},
						{
							label: "Compass",
							active: s.compass,
							run: () => set({ tool: "pen", penShape: "freehand", mathMode: false, ruler: false, setSquare: false, compass: true, inkVisible: true }),
						},
					],
					undefined,
					true,
				);
				if (s.ruler || s.setSquare) {
					const angle = s.ruler ? s.rulerAngle : s.setSquareAngle;
					const setAngle = (next: number) => set(s.ruler ? { rulerAngle: next } : { setSquareAngle: next });
					this.segmented(
						el,
						[
							{ label: "0°", active: Math.round(angle) === 0, run: () => setAngle(0) },
							{ label: "30°", active: Math.round(angle) === 30, run: () => setAngle(30) },
							{ label: "45°", active: Math.round(angle) === 45, run: () => setAngle(45) },
							{ label: "90°", active: Math.round(angle) === 90, run: () => setAngle(90) },
						],
						`Angle (${Math.round(angle)}°)`,
					);
					this.segmented(el, [
						{ label: "−15°", active: false, run: () => setAngle((angle + 345) % 360) },
						{ label: "−5°", active: false, run: () => setAngle((angle + 355) % 360) },
						{ label: "+5°", active: false, run: () => setAngle((angle + 5) % 360) },
						{ label: "+15°", active: false, run: () => setAngle((angle + 15) % 360) },
					]);
					el.createDiv({
						cls: "pl-pop-hint",
						text: "Drag the guide to move · drag the handle or use 2 fingers to rotate · draw along the edge.",
					});
				} else if (s.compass) {
					this.segmented(
						el,
						[60, 100, 140, 180].map((radius, i) => ({
							label: ["S", "M", "L", "XL"][i],
							active: s.compassRadius === radius,
							run: () => set({ compassRadius: radius }),
						})),
						`Radius (${Math.round((s.compassRadius / (96 / 2.54)) * 10) / 10} cm)`,
					);
					el.createDiv({
						cls: "pl-pop-hint",
						text: "Drag center to move · drag outer handle to adjust radius · draw along the circle.",
					});
				}
				break;
			case "eraser":
				this.title(el, "Eraser");
				this.segmented(el, [
					{ label: "Whole stroke", active: s.eraserMode === "stroke", run: () => set({ eraserMode: "stroke" }) },
					{ label: "Precise", active: s.eraserMode === "precise", run: () => set({ eraserMode: "precise" }) },
				]);
				if (s.eraserMode === "precise") {
					this.segmented(
						el,
						(["s", "m", "l"] as const).map((k) => ({
							label: { s: "Small", m: "Medium", l: "Large" }[k],
							active: s.eraserSize === k,
							run: () => set({ eraserSize: k }),
						})),
						"Size",
					);
				}
				this.toggle(el, "Erase highlighter only", s.eraseHighlighterOnly, () => set({ eraseHighlighterOnly: !s.eraseHighlighterOnly }));
				this.subtitle(el, "Quick erase");
				this.toggle(el, "Pencil tip double-tap", s.doubleTapEraser, () => set({ doubleTapEraser: !s.doubleTapEraser }));
				if (s.doubleTapEraser) {
					this.segmented(
						el,
						[
							{ label: "Eraser", active: s.doubleTapAction === "eraser", run: () => set({ doubleTapAction: "eraser" }) },
							{ label: "Previous", active: s.doubleTapAction === "previous-tool", run: () => set({ doubleTapAction: "previous-tool" }) },
							{ label: "Palette", active: s.doubleTapAction === "palette", run: () => set({ doubleTapAction: "palette" }) },
							{ label: "Undo", active: s.doubleTapAction === "undo", run: () => set({ doubleTapAction: "undo" }) },
						],
						"Double-tap action",
						true,
					);
				}
				this.toggle(el, "Scribble to erase", s.scribbleErase, () => set({ scribbleErase: !s.scribbleErase }));
				break;
			case "geometry": {
				this.title(el, "Shapes");
				for (const row of SHAPE_ROWS) {
					this.segmented(
						el,
						row.map(([shape, label]) => ({
							label,
							active: s.paperInput === "ink" && !s.verticalSpace && s.tool === "pen" && s.penShape === shape,
							run: () => {
								if (shape === "line" || shape === "arrow") this.closePopover();
								set({
									tool: "pen",
									inkVisible: true,
									penShape: shape,
									mathMode: false,
									verticalSpace: false,
									...(shape !== "freehand" ? { ruler: false, setSquare: false, compass: false } : {}),
								});
							},
						})),
						undefined,
						row.length === 4,
					);
				}
				const fill = el.createDiv({ cls: "pl-shape-fill" });
				fill.style.setProperty("--pl-outline-color", cssColor(s.penColor, "pen"));
				fill.style.setProperty("--pl-fill-color", s.shapeFillColor ?? cssColor(s.penColor, "pen"));
				this.segmented(fill, (["none", "light", "solid"] as const).map(value => ({
					label: { none: "None", light: "Light", solid: "Solid" }[value],
					active: s.shapeFill === value,
					run: () => set({ shapeFill: value }),
				})), "Fill");
				const choose = (color: string) => {
					const shapeFillColor = color === "ink" ? null : color;
					fill.style.setProperty("--pl-fill-color", shapeFillColor ?? cssColor(s.penColor, "pen"));
					set({ shapeFillColor, shapeFill: s.shapeFill === "none" ? "light" : s.shapeFill });
				};
				this.subtitle(el, "Fill color");
				this.renderColorGrid(el, [
					{ value: "ink", label: "Use pen color" },
					...EXTENDED_PEN_COLORS.slice(1, 12),
				], s.shapeFillColor ?? "ink", "pen", choose, s.penColor);
				this.renderCustomColorInput(el, s.shapeFillColor ?? s.penColor, "pen", choose);
				el.createDiv({ cls: "pl-pop-hint", text: "The first swatch follows the pen. For a freehand fill, finish where you started." });
				break;
			}
			case "pen":
				this.title(el, "Pen");
				this.renderVariants(el, "pen");
				this.renderWidthSlider(el, {
					label: "Stroke width",
					width: s.penWidths[s.penPreset],
					color: s.penColor,
					dashed: s.penPreset === "dashed",
					onCommit: (v) => set({ penWidths: { ...this.host.getSettings().penWidths, [s.penPreset]: v } }),
				});
				this.renderPenFeel(el, s);
				this.renderFavorites(el, s);
				this.disclosure(el, "Stroke settings", this.advancedPen, () => {
					this.advancedPen = !this.advancedPen;
					this.renderPopover(el, kind);
				});
				if (!this.advancedPen) break;
				this.toggle(el, "Tilt shading", s.tiltShading, () => set({ tiltShading: !s.tiltShading }));
				this.segmented(
					el,
					SMOOTHING_LEVELS.map((l) => ({ label: SMOOTHING_LABELS[l], active: s.smoothing === l, run: () => set({ smoothing: l }) })),
					"Smoothing",
				);
				this.toggle(el, "Snap to shape", s.shapeSnap, () => set({ shapeSnap: !s.shapeSnap }));
				if (s.shapeSnap) {
					this.segmented(
						el,
						HOLD_MS_CHOICES.map((ms) => ({
							label: `${ms / 1000} s`,
							active: s.shapeHoldMs === ms,
							run: () => set({ shapeHoldMs: ms }),
						})),
						"Hold for",
					);
				}
				break;
			case "highlighter":
				this.title(el, "Highlighter");
				this.renderVariants(el, "highlighter");
				this.toggle(el, "Snap to text", s.highlighterSnapText, () => set({ highlighterSnapText: !s.highlighterSnapText }));
				this.toggle(el, "Straight line", s.highlighterStraight, () => set({ highlighterStraight: !s.highlighterStraight }));
				break;
			case "favorite": {
				const idx = this.editingFavIndex;
				if (idx === null) {
					this.title(el, "Choose a pen to replace");
					s.penFavorites.forEach((pen, i) => {
						this.menuItem(el, "replace", this.favoriteLabel(pen, i), false, () => {
							this.saveCurrentFavorite(i);
							this.togglePopover("pen", this.toolBtns.get("pen")!);
						});
					});
					this.menuItem(el, "arrow-left", "Cancel", false, () => this.togglePopover("pen", this.toolBtns.get("pen")!));
					break;
				}
				const fav = s.penFavorites[idx];
				const updateFav = (patch: Partial<typeof fav>, alsoActive: Partial<PencilSettings> = {}) => {
					const cur = this.host.getSettings();
					const nextFavs = cur.penFavorites.map((f, i) => (i === idx ? { ...f, ...patch } : f));
					set({ penFavorites: nextFavs, ...alsoActive });
				};
				this.title(el, `${fav.label} pen`);
				this.renderWidthSlider(el, {
					label: "Stroke width",
					width: fav.width,
					color: fav.color,
					dashed: fav.preset === "dashed",
					onCommit: (v) => {
						const cur = this.host.getSettings();
						updateFav({ width: v }, { penWidths: { ...cur.penWidths, [cur.penPreset]: v } });
					},
				});
				this.renderPenFeel(el, { penFeel: fav.feel }, (feel) => updateFav({ feel, label: FEEL_LABELS[feel] }, { penFeel: feel }));
				this.subtitle(el, "Color");
				this.renderColorGrid(el, EXTENDED_PEN_COLORS, fav.color, "pen", (c) => {
					this.closePopover();
					updateFav({ color: c }, { penColor: c });
				});
				this.renderCustomColorInput(el, fav.color, "pen", (c) => {
					updateFav({ color: c }, { penColor: c });
				});
				break;
			}
			case "color": {
				const tool: "pen" | "highlighter" =
					this.editingColorTool ?? (s.tool === "highlighter" ? "highlighter" : "pen");
				const isHl = tool === "highlighter";
				this.title(el, isHl ? "Highlighter color" : "Pen color");
				const stripPalette = isHl ? s.highlighterPalette : s.penPalette;
				const activeColor = isHl ? s.highlighterColor : s.penColor;
				const slot =
					this.editingColorSlot !== null && this.editingColorSlot >= 0 && this.editingColorSlot < stripPalette.length
						? this.editingColorSlot
						: this.activeColorIndex(tool, stripPalette, activeColor);
				const current = slot >= 0 ? stripPalette[slot] : activeColor;
				const palette = isHl ? EXTENDED_HIGHLIGHTER_COLORS : EXTENDED_PEN_COLORS;
				this.renderColorGrid(el, palette, current, tool, (c) => {
					const targetSlot = slot >= 0 ? slot : null;
					this.closePopover();
					this.applySlotColor(tool, targetSlot, c);
				});
				this.renderCustomColorInput(el, current, tool, (c) => {
					this.applySlotColor(tool, slot >= 0 ? slot : null, c);
				});
				break;
			}
			case "select": // [Stage F] desktop Select tool
				this.title(el, "Select");
				this.segmented(el, [
					{ label: "Rectangle", active: s.selectMode === "rect", run: () => set({ selectMode: "rect" }) },
					{ label: "Freeform", active: s.selectMode === "lasso", run: () => set({ selectMode: "lasso" }) },
				]);
				this.segmented(
					el,
					[
						{ label: "Both", active: s.lassoFilter === "both", run: () => set({ lassoFilter: "both" }) },
						{ label: "Pen", active: s.lassoFilter === "pen", run: () => set({ lassoFilter: "pen" }) },
						{ label: "Highlighter", active: s.lassoFilter === "highlighter", run: () => set({ lassoFilter: "highlighter" }) },
					],
					"Selects",
				);
				el.createDiv({ cls: "pl-pop-hint", text: SELECT_HINT });
				this.menuItem(el, "text-cursor", "Done selecting", false, () => this.host.setDeskSelect(false));
				break;
			case "lasso":
				this.title(el, "Lasso selects");
				this.segmented(el, [
					{ label: "Both", active: s.lassoFilter === "both", run: () => set({ lassoFilter: "both" }) },
					{ label: "Pen", active: s.lassoFilter === "pen", run: () => set({ lassoFilter: "pen" }) },
					{ label: "Highlighter", active: s.lassoFilter === "highlighter", run: () => set({ lassoFilter: "highlighter" }) },
				]);
				break;
			case "palette": {
				this.title(el, "Quick palette");
				this.segmented(
					el,
					[
						{ label: "Pen", active: !s.verticalSpace && s.tool === "pen", run: () => set({ tool: "pen", verticalSpace: false }) },
						{ label: "Eraser", active: !s.verticalSpace && s.tool === "eraser", run: () => set({ tool: "eraser", verticalSpace: false }) },
						{ label: "Highlight", active: !s.verticalSpace && s.tool === "highlighter", run: () => set({ tool: "highlighter", verticalSpace: false }) },
						{ label: "Lasso", active: !s.verticalSpace && s.tool === "lasso", run: () => set({ tool: "lasso", verticalSpace: false }) },
					],
					"Tool",
					true,
				);
				if (s.tool === "pen") {
					this.renderPenFeel(el, s);
					this.renderPaletteSwatches(el, "pen", s.penPalette, s.penColor);
				} else if (s.tool === "highlighter") {
					this.renderPaletteSwatches(el, "highlighter", s.highlighterPalette, s.highlighterColor);
				}
				this.menuItem(el, "undo-2", "Undo ink", false, () => this.host.undoInk(this.view));
				this.toggle(el, "Formula mode (auto LaTeX)", s.mathMode, () =>
					set({ mathMode: !s.mathMode, ...(!s.mathMode ? { verticalSpace: false } : {}) }),
				);
				break;
			}
		}
		if (hosted) {
			// Show the strip first when it's unavailable on the bar.
			this.optionsEl.addClass("is-hosted");
			const title = el.querySelector(":scope > .pl-pop-title");
			if (title) title.after(this.optionsEl);
			else el.prepend(this.optionsEl);
		}
		if (prevScrollTop > 0) el.scrollTop = prevScrollTop;
		if (this.popover === el) this.placePopoverEl(el);
	}

	private disclosure(el: HTMLElement, label: string, open: boolean, run: () => void): void {
		const row = el.createDiv({ cls: "pl-disclosure", attr: { role: "button", "aria-expanded": String(open) } });
		row.createSpan({ text: label });
		setIcon(row.createSpan(), open ? "chevron-up" : "chevron-down");
		onTap(row, run);
	}

	private title(parent: HTMLElement, text: string): void {
		parent.createDiv({ cls: "pl-pop-title", text });
	}

	private subtitle(parent: HTMLElement, text: string): void {
		parent.createDiv({ cls: "pl-pop-subtitle", text });
	}

	private renderWidthSlider(
		parent: HTMLElement,
		opts: { label: string; width: number; color: string; dashed: boolean; onCommit: (next: number) => void },
	): void {
		const doc = parent.ownerDocument;
		let currentWidth = opts.width;
		const row = parent.createDiv({ cls: "pl-pop-row" });
		const head = row.createDiv({ cls: "pl-pop-label-row" });
		head.createSpan({ cls: "pl-pop-label", text: opts.label });
		const valEl = head.createSpan({ cls: "pl-width-val", text: `${currentWidth} px` });

		const box = row.createDiv({ cls: "pl-width-box" });
		const svg = doc.createElementNS(SVG_NS, "svg");
		svg.setAttribute("viewBox", "0 0 120 24");
		svg.setAttribute("class", "pl-width-preview");
		const previewPath = doc.createElementNS(SVG_NS, "path");
		previewPath.setAttribute("d", "M 8 14 C 30 4, 50 4, 62 12 S 92 20, 112 9");
		previewPath.setAttribute("fill", "none");
		previewPath.setAttribute("stroke-linecap", "round");
		previewPath.setAttribute("stroke-linejoin", "round");
		previewPath.setAttribute("stroke-width", String(Math.min(12, currentWidth)));
		previewPath.style.stroke = cssColor(opts.color, "pen");
		if (opts.dashed) previewPath.setAttribute("stroke-dasharray", "7 5");
		svg.appendChild(previewPath);
		box.appendChild(svg);

		const ctrlRow = box.createDiv({ cls: "pl-slider-row" });
		const minW = 0.5;
		const maxW = 12;
		const clampRound = (v: number) => Math.min(maxW, Math.max(minW, Math.round(v * 10) / 10));
		const pctOf = (v: number) => Math.max(0, Math.min(100, ((v - minW) / (maxW - minW)) * 100));

		const minusBtn = ctrlRow.createDiv({
			cls: "pl-slider-step clickable-icon",
			text: "−",
			attr: { role: "button", tabindex: "-1", "aria-label": "Decrease stroke width" },
		});
		const track = ctrlRow.createDiv({
			cls: "pl-slider-track",
			attr: {
				role: "slider",
				tabindex: "-1",
				"aria-label": "Stroke width",
				"aria-valuemin": String(minW),
				"aria-valuemax": String(maxW),
				"aria-valuenow": String(currentWidth),
			},
		});
		const fill = track.createDiv({ cls: "pl-slider-fill" });
		const thumb = track.createDiv({ cls: "pl-slider-thumb" });
		const plusBtn = ctrlRow.createDiv({
			cls: "pl-slider-step clickable-icon",
			text: "+",
			attr: { role: "button", tabindex: "-1", "aria-label": "Increase stroke width" },
		});

		const paintWidth = (next: number): number => {
			const v = clampRound(next);
			currentWidth = v;
			const pct = pctOf(v);
			valEl.textContent = `${v} px`;
			previewPath.setAttribute("stroke-width", String(v));
			fill.style.width = `${pct.toFixed(1)}%`;
			thumb.style.left = `${pct.toFixed(1)}%`;
			track.setAttribute("aria-valuenow", String(v));
			return v;
		};

		const initPct = pctOf(currentWidth);
		fill.style.width = `${initPct.toFixed(1)}%`;
		thumb.style.left = `${initPct.toFixed(1)}%`;

		onTap(minusBtn, () => opts.onCommit(paintWidth(currentWidth - 0.2)));
		onTap(plusBtn, () => opts.onCommit(paintWidth(currentWidth + 0.2)));

		const valueFromClientX = (clientX: number): number | null => {
			const r = track.getBoundingClientRect();
			if (!r || r.width <= 0) return null;
			const t = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
			return minW + t * (maxW - minW);
		};

		let dirtyDrag = false;
		track.addEventListener("pointerdown", (e) => {
			if (this.activeSliderId !== null) return;
			if (e.pointerType === "mouse" && e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			this.activeSliderId = e.pointerId;
			try {
				track.setPointerCapture?.(e.pointerId);
			} catch {
				/* not fatal */
			}
			const v = valueFromClientX(e.clientX);
			if (v !== null) {
				paintWidth(v);
				dirtyDrag = true;
			}
		});
		track.addEventListener("pointermove", (e) => {
			if (this.activeSliderId !== e.pointerId) return;
			e.preventDefault();
			e.stopPropagation();
			const v = valueFromClientX(e.clientX);
			if (v !== null) {
				paintWidth(v);
				dirtyDrag = true;
			}
		});
		const endSlide = (e: PointerEvent) => {
			if (this.activeSliderId !== e.pointerId) return;
			this.activeSliderId = null;
			try {
				if (track.hasPointerCapture?.(e.pointerId)) track.releasePointerCapture(e.pointerId);
			} catch {
				/* ignore */
			}
			if (dirtyDrag) {
				dirtyDrag = false;
				if (e.type === "pointerup") opts.onCommit(currentWidth);
				else paintWidth(opts.width);
			}
		};
		track.addEventListener("pointerup", endSlide);
		track.addEventListener("pointercancel", endSlide);
		track.addEventListener("lostpointercapture", endSlide);
	}

	private renderColorGrid(
		parent: HTMLElement,
		colors: readonly PaletteColor[],
		current: string,
		tool: "pen" | "highlighter",
		select: (c: string) => void,
		outline?: string,
	): void {
		const grid = parent.createDiv({ cls: "pl-color-grid" });
		for (const c of colors) {
			const b = this.button(grid, null, c.label, () => select(c.value));
			b.addClass("pl-color");
			b.toggleClass("is-active", c.value.toLowerCase() === current.toLowerCase());
			if (outline && c.value === "ink") {
				setIcon(b, "pen-line");
				b.style.color = cssColor(outline, "pen");
			} else {
				b.createSpan({ cls: "pl-color-dot" }).style.background = cssColor(c.value, tool);
			}
		}
	}

	private renderCustomColorInput(
		parent: HTMLElement,
		current: string,
		tool: "pen" | "highlighter",
		select: (c: string) => void,
	): void {
		const doc = parent.ownerDocument;
		const row = parent.createDiv({ cls: "pl-pop-row" });
		const head = row.createDiv({ cls: "pl-custom-color-row" });
		head.createSpan({ cls: "pl-pop-label", text: "Custom color" });
		const hexText = head.createSpan({ cls: "pl-width-val", text: current === "ink" ? "Theme" : current.toUpperCase() });
		if ("createElement" in doc) {
			const wrap = head;
			const input = doc.createElement("input");
			input.type = "color";
			input.className = "pl-custom-color-input";
			input.value = /^#[0-9a-fA-F]{6}$/.test(current) ? current : tool === "highlighter" ? "#FFF01F" : "#000000";
			input.setAttribute("aria-label", "Pick custom color");
			const onFocus = () => {
				this.colorInputFocused = true;
			};
			const onBlur = () => {
				this.colorInputFocused = false;
			};
			const onPick = () => {
				const hex = input.value.toUpperCase();
				hexText.textContent = hex;
				select(hex);
			};
			input.addEventListener("pointerdown", onFocus);
			input.addEventListener("focus", onFocus);
			input.addEventListener("blur", onBlur);
			input.addEventListener("input", onPick);
			input.addEventListener("change", () => {
				this.colorInputFocused = false;
				onPick();
			});
			wrap.appendChild(input);
		}
	}

	private renderPaletteSwatches(
		parent: HTMLElement,
		tool: "pen" | "highlighter",
		colors: readonly string[],
		current: string,
	): void {
		const row = parent.createDiv({ cls: "pl-pop-row" });
		row.createDiv({ cls: "pl-pop-label", text: "Color" });
		const grid = row.createDiv({ cls: "pl-palette-colors" });
		const activeIdx = this.activeColorIndex(tool, colors, current);
		for (let i = 0; i < colors.length; i++) {
			const value = colors[i];
			const b = this.button(grid, null, `${colorLabel(value, tool)} (tap again to change)`, () => {
				if (i === activeIdx && value.toLowerCase() === current.toLowerCase()) {
					this.openColorPopover(tool, i);
					return;
				}
				this.selectedColorSlot[tool] = i;
				this.host.updateSettings(tool === "highlighter" ? { highlighterColor: value } : { penColor: value });
			});
			b.addClass("pl-color");
			b.toggleClass("is-active", i === activeIdx);
			b.createSpan({ cls: "pl-color-dot" }).style.background = cssColor(value, tool);
		}
	}

	private renderPenFeel(parent: HTMLElement, settings: Pick<PencilSettings, "penFeel">, select = (penFeel: PenFeel) => this.host.updateSettings({ penFeel })): void {
		const items = PEN_FEEL_SPRITES.map((sprite) => ({
			label: sprite.label,
			sprite,
			active: settings.penFeel === sprite.feel,
			run: () => select(sprite.feel),
		}));
		this.segmented(parent, items, "Pen feel");
	}

	/** A row of mutually exclusive choices (GoodNotes-style segmented control). */
	private segmented(
		parent: HTMLElement,
		items: { label: string; active: boolean; run: () => void; sprite?: (typeof PEN_FEEL_SPRITES)[number] }[],
		label?: string,
		grid = false,
	): void {
		const row = parent.createDiv({ cls: "pl-pop-row" });
		if (label) row.createDiv({ cls: "pl-pop-label", text: label });
		const seg = row.createDiv({ cls: grid ? "pl-seg pl-seg-grid" : "pl-seg", attr: { role: "radiogroup" } });
		if (label) seg.setAttribute("aria-label", label);
		for (const it of items) {
			const b = seg.createDiv({
				cls: "pl-seg-item",
				text: it.sprite ? undefined : it.label,
				attr: { role: "radio", tabindex: "-1", "aria-checked": String(it.active) },
			});
			if (it.sprite) {
				const sprite = it.sprite;
				b.setAttribute("aria-label", it.label);
				setTooltip(b, it.label);
				setIcon(b.createSpan({ attr: { "aria-hidden": "true" } }), sprite.icon);
				const svg = b.ownerDocument.createElementNS(SVG_NS, "svg");
				svg.setAttribute("class", `pl-feel-stroke pl-feel-${sprite.feel}`);
				svg.setAttribute("viewBox", "0 0 36 18");
				svg.setAttribute("aria-hidden", "true");
				const path = b.ownerDocument.createElementNS(SVG_NS, "path");
				path.setAttribute("d", sprite.path);
				svg.appendChild(path);
				b.appendChild(svg);
			}
			if (it.active) b.addClass("is-active");
			onTap(b, () => {
				if (!it.active) it.run();
			});
		}
	}

	/** A labeled on/off switch; the whole row toggles. */
	private toggle(parent: HTMLElement, label: string, on: boolean, run: () => void): void {
		const row = parent.createDiv({
			cls: "pl-pop-toggle",
			attr: { role: "switch", tabindex: "-1", "aria-checked": String(on) },
		});
		row.createSpan({ cls: "pl-pop-toggle-label", text: label });
		row.createDiv({ cls: `pl-switch${on ? " is-on" : ""}` });
		onTap(row, run);
	}

	private menuItem(parent: HTMLElement, icon: string, label: string, checked: boolean, run: () => void): HTMLElement {
		const item = parent.createDiv({ cls: "pl-menu-item", attr: { role: "menuitem", tabindex: "-1" } });
		setIcon(item.createSpan({ cls: "pl-menu-icon" }), icon);
		item.createSpan({ text: label });
		if (checked) {
			item.addClass("is-active");
			setIcon(item.createSpan({ cls: "pl-menu-check" }), "check");
		}
		onTap(item, () => {
			this.closePopover();
			run();
		});
		return item;
	}

	// -------------------------------------------------------------------------------------------
	// Buttons
	// -------------------------------------------------------------------------------------------

	private toolButton(parent: HTMLElement, tool: ActiveTool): void {
		const b = this.button(parent, TOOL_ICONS[tool], TOOL_LABELS[tool], () => {
			const s = this.host.getSettings();
			if (s.verticalSpace || s.paperInput !== "ink" || (tool === "pen" && (s.mathMode || s.penShape !== "freehand" || s.shapeFill !== "none"))) {
				this.closePopover();
				this.host.updateSettings({
					tool, paperInput: "ink", verticalSpace: false, mathMode: false, penShape: "freehand",
					...(tool === "pen" ? { shapeFill: "none" } : {}),
				});
				return;
			}
			const r = toolTap(s.tool, tool);
			if ("popover" in r) {
				this.togglePopover(r.popover, b);
			} else {
				this.closePopover();
				this.host.updateSettings({ tool: r.select, mathMode: false, penShape: "freehand" });
			}
		});
		b.addClass("pl-tool");
		b.dataset.tool = tool;
		b.setAttribute("aria-haspopup", "menu");
		b.setAttribute("aria-expanded", "false");
		this.toolBtns.set(tool, b);
	}

	private setDisabled(el: HTMLElement, disabled: boolean): void {
		el.toggleClass("is-disabled", disabled);
		el.setAttribute("aria-disabled", String(disabled));
	}

	private button(parent: HTMLElement, icon: string | null, label: string, onClick: () => void): HTMLElement {
		const b = parent.createDiv({ cls: "pl-btn clickable-icon", attr: { role: "button", tabindex: "-1" } });
		if (icon) setIcon(b, icon);
		b.setAttribute("aria-label", label);
		setTooltip(b, label, { placement: "top" });
		onTap(b, () => {
			if (!b.hasClass("is-disabled")) onClick();
		});
		return b;
	}
}

/** [Stage F] Select tool icon and the keyboard hint in its popover. */
const SELECT_ICON = "square-dashed-mouse-pointer";
const SELECT_HINT =
	"Click a stroke or drag around ink. Click empty space (or Esc twice) to go back to typing · Delete removes · ⌘/Ctrl C, X, V, D copy, cut, paste, duplicate";
const SELECT_OFF_LABEL = "Select ink: drag a rectangle or click a stroke (tap again for options)";
const SELECT_ON_LABEL = "Selection mode active — click empty space to type";

function createFxSvgIcon(doc: Document, size: number): SVGSVGElement {
	const svg = doc.createElementNS(SVG_NS, "svg");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("width", String(size));
	svg.setAttribute("height", String(size));
	svg.setAttribute("fill", "none");
	svg.setAttribute("stroke", "currentColor");
	svg.setAttribute("stroke-width", "1.8");
	svg.setAttribute("stroke-linecap", "round");
	svg.setAttribute("stroke-linejoin", "round");
	svg.setAttribute("class", "svg-icon pl-fx-svg");
	for (const d of [
		"M10 6.5c-.6-1-2.1-1-2.7.2L4.6 18.5",
		"M4 11.5h5",
		"M13 11l6 7",
		"M19 11l-6 7",
	]) {
		const p = doc.createElementNS(SVG_NS, "path");
		p.setAttribute("d", d);
		svg.appendChild(p);
	}
	return svg;
}

/** Touch events swallowed while the toolbar is being dragged. */
const DRAG_GUARDED = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;

function stopTouch(e: Event): void {
	if (e.cancelable) e.preventDefault();
	e.stopPropagation();
}

const DISMISS_COMPAT_EVENTS = ["mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"] as const;
const DISMISS_SUPPRESS_MS = 400;

/**
 * Consumes the remainder of a pointer interaction that dismissed a toolbar popover so it cannot
 * draw an ink dot, move the editor caret, or fire a stray click underneath. Finger touch events
 * remain unblocked so native scrolling still works immediately.
 */
class OutsideDismissGuard {
	private activePointerId: number | null = null;
	private armedEvent: PointerEvent | null = null;
	private armed = false;
	private timer = 0;

	constructor(private readonly doc: Document) {}

	consume(e: PointerEvent): void {
		this.clear();
		if (e.cancelable) e.preventDefault();
		e.stopPropagation();
		this.activePointerId = e.pointerId;
		this.armedEvent = e;
		this.armed = true;
		this.doc.addEventListener("pointerdown", this.onPointerDown, true);
		this.doc.addEventListener("pointermove", this.onPointerMove, true);
		this.doc.addEventListener("pointerup", this.onPointerEnd, true);
		this.doc.addEventListener("pointercancel", this.onPointerEnd, true);
		for (const t of DISMISS_COMPAT_EVENTS) {
			this.doc.addEventListener(t, this.onCompat, { capture: true, passive: false });
		}
	}

	clear(): void {
		if (this.timer) {
			window.clearTimeout(this.timer);
			this.timer = 0;
		}
		if (!this.armed) return;
		this.armed = false;
		this.activePointerId = null;
		this.armedEvent = null;
		this.doc.removeEventListener("pointerdown", this.onPointerDown, true);
		this.doc.removeEventListener("pointermove", this.onPointerMove, true);
		this.doc.removeEventListener("pointerup", this.onPointerEnd, true);
		this.doc.removeEventListener("pointercancel", this.onPointerEnd, true);
		for (const t of DISMISS_COMPAT_EVENTS) {
			this.doc.removeEventListener(t, this.onCompat, true);
		}
	}

	private readonly onPointerDown = (e: PointerEvent): void => {
		if (e === this.armedEvent) return;
		this.clear();
	};

	private readonly onPointerMove = (e: PointerEvent): void => {
		if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;
		if (e.cancelable) e.preventDefault();
		e.stopPropagation();
	};

	private readonly onPointerEnd = (e: PointerEvent): void => {
		if (this.activePointerId === null || e.pointerId !== this.activePointerId) return;
		if (e.cancelable) e.preventDefault();
		e.stopPropagation();
		if (e.type === "pointercancel") {
			this.clear();
			return;
		}
		this.activePointerId = null;
		if (this.timer) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => this.clear(), DISMISS_SUPPRESS_MS);
	};

	private readonly onCompat = (e: Event): void => {
		if (e.cancelable) e.preventDefault();
		e.stopPropagation();
		if (this.activePointerId === null && (e.type === "click" || e.type === "auxclick" || e.type === "contextmenu")) {
			this.clear();
		}
	};
}
