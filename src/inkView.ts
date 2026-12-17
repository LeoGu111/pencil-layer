/**
 * CM6 ViewPlugin: the ink overlay for one editor view — rendering, pen/mouse input, eraser (whole
 * stroke or precise), draw-and-hold shape snapping, straight highlighter, lasso selection (filtered
 * by tool), Pencil double-tap and scribble-to-erase.
 *
 * Follows the InkStore contract (see store.ts header): subscribe → load → resolve `pos` from anchors
 * → render; map positions on every doc change (position owner only) and refresh anchors in
 * `beforeSave`.
 *
 * Coordinates: the overlay SVG is absolutely positioned inside `view.scrollDOM` so that its (0,0) is
 * the left edge of the `.cm-content` text area at `view.documentTop`. Overlay coordinates are
 * therefore "document coordinates" (same space as `BlockInfo.top`), and the overlay scrolls with the
 * content. Stored stroke points are relative to (content left, anchor line top); a rendered path is
 * the cached local-space path translated by the anchor line's top.
 *
 * Performance (iPad): pointermove only appends points and bookkeeping; drawing happens once per
 * animation frame. The shape recognizer runs once when the pen has been still for the hold delay;
 * the scribble preview is throttled; lasso drags only update SVG transforms until the pen lifts.
 */
import { EditorView, PluginValue, ViewPlugin, ViewUpdate } from "@codemirror/view";
import type { Extension, Text } from "@codemirror/state";
import { Platform, editorInfoField } from "obsidian";
import { BOX_WIDTH, PaperTextLayer, boxHeight } from "./paperText";
import { InkFile, PaperTextBox, PenStyle, Point, Stroke, Tool, canFillShape, hashLine, isEmptyInk, newId, penStyleOf, resolveAnchor } from "./model";
import { BBox, bbox, dashArray, hitTestStrokeSegment, isCenterline, isDashed, strokeToPath } from "./geometry";
import type { AssistantLaunchOptions } from "./aiAssistant";
import { computedStyleOf, docOf, isDomElement, isDomNode, svgEl, winOf } from "./dom";
import { FormulaBarController } from "./formulaBarView";
import { GeometryGuideController } from "./geometryGuideView";
import { CanvasHudController } from "./hudView";
import { fillOpacity, GRAPHITE_FILTER_ID, meanPressure, strokePaintSpec } from "./inkStyle";
import { SelectionMenuController } from "./menuView";
import { type EditorSheets, pageGuideMetrics } from "./pageGuides";
import { PageGuidesController } from "./pageGuidesView";
import { TapToTypeController } from "./tapToTypeView";
import { ZoomController } from "./zoomView";
import {
	CurveBuilder,
	DASH_MIN_DISTANCE,
	SMOOTHING_PARAMS,
	SPoint,
	StrokeSmoother,
	LIFT_SIGMA,
	finishPoints,
	polylinePath,
} from "./smoothing";
import type { InkListener, InkStore } from "./store";
import {
	ActiveTool,
	ERASER_RADII,
	HIGHLIGHTER_WIDTHS,
	PencilSettings,
	STROKE_ERASER_RADIUS,
	erasable,
	lassoSelects,
	strokeParams,
} from "./settings";
import { erasePieces } from "./erase";
import { straightLine } from "./highlight";
import { PressureSmoother, TiltSample, isPenEraser, pointerTilt, resampleTilts, tiltWidthMultiplier, toolForPress } from "./penInput";
import type { PencilGestureAction } from "./pencilGestures";
import { DrawShape, ShapeSpec, XY, adjustShape, closedFreehand, draggedShape, recognizeShape, shapeToPoints } from "./shapes";
import {
	CompassDrag,
	GuideEdge,
	PX_PER_CM,
	compassShape,
	moveCompass,
	nearestGuideEdge,
	projectToInfiniteEdge,
	startCompassDrag,
} from "./geometryGuide";
import {
	RecentInk,
	ScribbleTarget,
	ScribbleTracker,
	Tap,
	canPair,
	isDoubleTap,
	isFirstTap,
	pruneRecentInk,
	TAP,
} from "./gestures";
import {
	IDENTITY,
	ProSelectionHit,
	SelectionCorner,
	SelectionTransform,
	cornerPoint,
	handleRotation,
	handleScale,
	hitSelectionPro,
	isIdentity,
	oppositeCorner,
	rotateHandlePoint,
	scaledSize,
	selectInLasso,
	svgTransform,
	transformBox,
	transformPoints,
} from "./lasso";
import { InkClip, makeClip, pasteOrigin, placeClip } from "./clipboard";
import { embedInsertion, rectFromBox, stageRect } from "./crop";
import { ScreenshotSource, copyPngToClipboard, freeCanvas, rasterizeEditorText, renderInkCanvas } from "./screenshot";
import type { RenderStroke } from "./inkRender";
import { Origin, TextHighlights, elementBoxScale, overlayOrigin, unzoomedLineTop } from "./textHighlightView"; // [Stage C]
import { inkColor } from "./inkColor"; // [Stage L]
import { CharAnchors } from "./charAnchorView"; // [Stage H]
import { CLICK_MOVE, CLICK_TOLERANCE, DeskTarget, InkKeyAction, deskPress, deskRegionRelease, pickTopmost, rectPolygon, strokeNear } from "./select"; // [Stage F/H]
import type { SelectMode } from "./settings"; // [Stage F]
import {
	MarkdownLines,
	VERTICAL_SPACE_MIN_DRAG,
	VerticalSpaceTarget,
	clampVerticalShift,
	planMarkdownSpaceAdjustment,
	shiftStrokePoints,
	verticalSpaceTarget,
} from "./verticalSpace";

export type { ActiveTool } from "./settings";

/** The settings the ink view needs. */
export type InkSettings = PencilSettings;

/** What the plugin provides to every ink view. */
export interface InkHost {
	readonly store: InkStore;
	getSettings(): InkSettings;
	isNoteEnabled?(path: string): boolean;
	/** True while a vault rename to `newPath` is being processed by the store. */
	isRenaming(newPath: string): boolean;
	/** The user started drawing while ink is hidden: make it visible again. */
	showInk(): void;
	/** Pencil double-tap: current tool ↔ eraser. */
	toggleEraser(): void;
	/** Configured Pencil gesture action (double-tap / bridged squeeze). */
	runPencilGestureAction?(action: PencilGestureAction): void;
	registerInkView(v: InkView): void;
	unregisterInkView(v: InkView): void;
	/** Plugin-internal ink clipboard (shared by all notes). */
	clipboard: InkClip | null;
	/** Open the screenshot modal. */
	openScreenshot(src: ScreenshotSource): void;
	// [Stage F] desktop Select tool
	/** The desktop Select tool's mode while it is active (mouse selects ink), else null. */
	deskSelect(): SelectMode | null;
	/** May a selection exist right now (lasso tool, or the desktop Select tool)? */
	selectionToolActive(): boolean;
	/** A desktop selection was made in `v`: other views deselect, its leaf becomes active. */
	deskSelectionMade(v: InkView): void;
	/** [Stage H] Turn the desktop Select tool off (deselects everywhere, toolbars follow). */
	exitDeskSelect(): void;
	/** A selection appeared or went away (keyboard shortcuts follow). */
	inkSelectionChanged(): void;
	/** A pen touched a note (desktop: from now on this device gets the full drawing toolbar). */
	penSeen(): void;
	/** Optional settings patch callback (used by on-canvas ruler/guide handles). */
	updateSettings?(patch: Partial<InkSettings>): void;
	/** Optional Gemini AI assistant opener (launched from lasso menu or toolbar). */
	openAssistant?(opts: AssistantLaunchOptions): void;
}

/** Extra margin (px) around the CM viewport within which strokes are rendered. */
const CULL_MARGIN = 400;
const PAGE_SWIPE_DISTANCE = 64;

function pageSwipeDistance(start: Touch, finger: Touch): number {
	const dy = start.clientY - finger.clientY;
	return start.identifier === finger.identifier && dy > Math.abs(start.clientX - finger.clientX) ? dy : 0;
}
/** How long compat mouse events are swallowed after a pen/mouse ink stroke ends. */
const SUPPRESS_MS = 600;
/** The pen counts as "still" for snap-to-shape while it stays within this radius (px). */
const HOLD_TOLERANCE = 4;
/** Scribble preview (fading candidates) is recomputed at most this often (ms). */
const SCRIBBLE_PREVIEW_MS = 120;
/** Selection box padding, resize-handle hit radius, rotation stem length, and duplicate offset (px). */
const SEL_PAD = 6;
const HANDLE_HIT = 18;
const ROT_STEM_LEN = 26;
const DUPLICATE_OFFSET = 16;
/** A finger tap to select or deselect: max duration (ms) and movement (px). */
const FINGER_TAP_MS = 300;
const FINGER_TAP_MOVE = 10;
/** Multi-finger undo/redo tap thresholds. */
const MULTI_TAP_MS = 240;
const MULTI_TAP_MOVE = 10;
/** Palm-rejection pinch cooldown after pen lift (ms). */
const PEN_PINCH_COOLDOWN_MS = 350;
/** A press on the selection that moves less than this (px) is a tap: it toggles the menu. */
const SEL_TAP_MOVE = 6;
/** Lasso long-press (pen still) that offers Paste: duration (ms) and max movement (px). */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE = 6;
/** Pixels per CSS px of the PNG put on the system clipboard by Copy/Cut. */
const CLIPBOARD_PNG_SCALE = 2;

const SHAPE_LABELS: Readonly<Record<ShapeSpec["kind"], string>> = {
	line: "Line",
	arrow: "Arrow",
	rectangle: "Rectangle",
	triangle: "Triangle",
	polygon: "Polygon",
	ellipse: "Ellipse",
	circle: "Circle",
	polyline: "Shape",
	arc: "Arc",
	parabola: "Parabola",
	curve: "Curve",
};

function shapeLabel(spec: ShapeSpec): string {
	if (spec.kind === "polyline" && spec.rightAngle) return "Right angle";
	return SHAPE_LABELS[spec.kind] ?? "Shape";
}

function ensureGraphiteFilter(svg: SVGSVGElement, doc: Document): void {
	if (typeof doc.createElementNS !== "function") return;
	const defs = svgEl(doc, "defs");
	const filter = svgEl(doc, "filter", "");
	filter.setAttribute("id", GRAPHITE_FILTER_ID);
	filter.setAttribute("x", "-8%");
	filter.setAttribute("y", "-8%");
	filter.setAttribute("width", "116%");
	filter.setAttribute("height", "116%");
	const turb = svgEl(doc, "feTurbulence");
	turb.setAttribute("type", "fractalNoise");
	turb.setAttribute("baseFrequency", "0.9");
	turb.setAttribute("numOctaves", "2");
	turb.setAttribute("result", "noise");
	const disp = svgEl(doc, "feDisplacementMap");
	disp.setAttribute("in", "SourceGraphic");
	disp.setAttribute("in2", "noise");
	disp.setAttribute("scale", "1.35");
	disp.setAttribute("xChannelSelector", "R");
	disp.setAttribute("yChannelSelector", "G");
	filter.append(turb, disp);
	defs.appendChild(filter);
	svg.appendChild(defs);
}

/**
 * Resolve a stroke color to a CSS paint value for the screen. [Stage L] Theme-adaptive (inkColor.ts):
 * "ink" / near-black follow the theme text color in dark mode, near-white in light mode, via CSS
 * variables, so a theme switch recolors live. Also used by the toolbar swatches.
 */
export function cssColor(color: string, tool?: string): string {
	return inkColor(color, "screen", tool);
}

interface CachedShape {
	d: string;
	/** Local-space bbox, padded by the stroke width. */
	box: BBox;
}

interface CachedTransform {
	rect: DOMRect;
	sx: number;
	sy: number;
}

/**
 * Paint an ink path element: ballpoint/dashed pens are stroked centerlines, everything else is a
 * filled outline. `color` is a stroke color value ("ink" or CSS).
 */
function paint(el: SVGPathElement, s: Pick<Stroke, "tool" | "style" | "size" | "color" | "tilts" | "fill" | "fillColor"> & { points?: readonly Point[] }): void {
	const color = cssColor(s.color, s.tool);
	const centerline = isCenterline(s);
	const spec = strokePaintSpec(s.tool, penStyleOf(s), s.points ? meanPressure(s.points) : undefined);
	el.setCssProps({ fill: s.fill ? s.fillColor ?? color : centerline ? "none" : color, stroke: centerline ? color : "" });
	if (s.fill) el.setAttribute("fill-opacity", String(fillOpacity(s.fill)));
	else el.removeAttribute?.("fill-opacity");
	if (spec.opacity < 1) el.setAttribute("opacity", String(spec.opacity));
	else el.removeAttribute?.("opacity");
	if (spec.multiplyLight) el.setAttribute("data-multiply", "1");
	else el.removeAttribute?.("data-multiply");
	if (!Platform.isIosApp && spec.graphiteFilter && s.points && s.points.length > 1) {
		el.setAttribute("filter", `url(#${GRAPHITE_FILTER_ID})`);
	} else {
		el.removeAttribute?.("filter");
	}
	if (centerline) {
		el.setAttribute("stroke-width", String(s.size));
		el.setAttribute("stroke-linecap", "round");
		el.setAttribute("stroke-linejoin", "round");
		const dash = dashArray(s);
		if (dash) el.setAttribute("stroke-dasharray", dash);
		else el.removeAttribute?.("stroke-dasharray");
	} else {
		el.removeAttribute?.("stroke-width");
		el.removeAttribute?.("stroke-linecap");
		el.removeAttribute?.("stroke-linejoin");
		el.removeAttribute?.("stroke-dasharray");
	}
}

/** Shared across views: strokes are immutable apart from `pos`/`anchor`. */
const shapeCache = new WeakMap<Stroke, CachedShape>();

function shapeOf(s: Stroke): CachedShape {
	let c = shapeCache.get(s);
	if (!c) {
		const b = bbox(s.points) ?? { minX: 0, minY: 0, maxX: 0, maxY: 0 };
		const pad = s.size;
		c = {
			d: strokeToPath(s),
			box: { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad },
		};
		shapeCache.set(s, c);
	}
	return c;
}

interface Geometry {
	/** Overlay origin, in scrollDOM content coordinates (CSS px). */
	left: number;
	top: number;
	/** Width of the content text area. */
	width: number;
	/** Height from documentTop to the bottom of `.cm-content`. */
	height: number;
	/** Overlay Y where Page 1 begins (negative when `.inline-title` is visible above `docTop`, else 0). */
	guideStartY: number;
	/** Unzoomed CSS px of scrollable space above `guideStartY` (determines whether top label sits above the border). */
	guideRoomAbove: number;
}



function findInlineTitle(sizerEl: HTMLElement | null): Element | null {
	const children = sizerEl?.children;
	if (!children) return null;
	for (let i = 0; i < children.length; i++) {
		const c = children[i];
		if (c.classList?.contains("inline-title")) return c;
	}
	return null;
}

function hasVisibleInlineTitle(sizerEl: HTMLElement | null, docTop: number): boolean {
	const el = findInlineTitle(sizerEl);
	if (!el || typeof el.getBoundingClientRect !== "function") return false;
	const cs = computedStyleOf(el);
	if (cs.display === "none" || cs.visibility === "hidden") return false;
	const rect = el.getBoundingClientRect();
	return rect.height > 0 && rect.width > 0 && rect.top < docTop;
}

/** Bookkeeping shared by inputs that may turn out to be a Pencil tap. */
interface TapTrack {
	pointerId: number;
	/** Pen (not mouse): eligible for double-tap. */
	pen: boolean;
	downAt: number;
	downX: number;
	downY: number;
	maxMove: number;
	/** A pending first tap this contact may complete into a double tap. */
	pairWith: PendingTap | null;
}

type DrawGeometry =
	| { kind: "shape"; shape: Exclude<DrawShape, "freehand">; start: XY; edge: GuideEdge | null; end: XY | null }
	| { kind: "compass"; drag: CompassDrag };

interface DrawInput extends TapTrack {
	kind: "draw";
	tool: Tool;
	color: string;
	size: number;
	style?: PenStyle;
	/**
	 * Overlay coordinates. While drawing freehand: the smoother's filtered points (shared array);
	 * after a snap: the shape's points; after lift: the final points (`finalized`).
	 */
	points: Point[];
	/** Input filter (One Euro + min distance); its raw tip is drawn as the stroke's end. */
	smoother: StrokeSmoother;
	/** Incremental live path for centerline styles (null: perfect-freehand styles). */
	curve: CurveBuilder | null;
	/** How many filtered points were handed to `curve`; the last point given to it. */
	curveFed: number;
	curveLast: SPoint | null;
	/** `points` hold the final (lift-refined) points. */
	finalized: boolean;
	el: SVGPathElement;
	/** Snap to shape: where the pen last settled and since when. */
	holdX: number;
	holdY: number;
	lastMoveAt: number;
	holdTimer: number | null;
	/** Recognition already ran for the current still period. */
	holdTried: boolean;
	/** Snapped shape being adjusted while the pen stays down. */
	snap: { spec0: ShapeSpec; spec: ShapeSpec; p0: XY; pen: XY | null } | null;
	geometry: DrawGeometry | null;
	fill?: Stroke["fill"];
	fillColor?: string;
	/** Straight-line highlighter: the start point (points = start → pen). */
	straight: XY | null;
	lastScribbleCheck: number;
	/** Scribble-to-erase state for this stroke: the preview shows, and lift erases, its ids. */
	scribble: ScribbleTracker;
	/** Raw `(x, y, tilt)` samples for Apple Pencil tilt shading. */
	tiltSamples: TiltSample[];
	hasTilt: boolean;
	lastPressure: number;
	lastTilt: number;
	/** Pressure EMA smoother and locked pressure-simulation state. */
	pressureSmoother: PressureSmoother;
	hasRealPressure: boolean;
	/** Raw freehand points captured right before draw-and-hold shape snapping (for Undo-Snap). */
	preSnapPoints?: Point[];
	/** Throttling state for live highlighter text-snap. */
	lastTextHlCheck: number;
	lastTextHlPos: XY | null;
	lastTextHlPath: string | null;
	/** Visual hold ring timer before snap triggers. */
	holdVisualTimer: number | null;
}

interface EraseInput extends TapTrack {
	kind: "erase";
	batchId: string;
	lastX: number;
	lastY: number;
	/** Pen double-tap enabled: nothing is erased until the contact is clearly not a tap. */
	deferred: boolean;
	/** Only highlighter strokes are erased. */
	highlighterOnly: boolean;
	/** Precise eraser state (null: whole-stroke eraser). */
	precise: PreciseErase | null;
}

/**
 * Precise eraser drag: the current pieces (overlay coordinates) of every stroke touched so far.
 * Originals are hidden and their pieces drawn live; on lift ONE `replaceStrokes` op swaps them.
 */
interface PreciseErase {
	radius: number;
	pieces: Map<Stroke, Point[][]>;
	els: Map<Stroke, SVGPathElement[]>;
	dirty: Set<Stroke>;
}

interface LassoInput extends TapTrack {
	kind: "lasso";
	points: XY[];
	el: SVGPathElement;
	/** A selection / a menu existed when the pen went down (a tap then only dismisses it). */
	hadSelection: boolean;
	menuWasOpen: boolean;
	/** Long-press → Paste. */
	pressTimer: number | null;
	longPressed: boolean;
	/** [Stage F] Desktop Select tool (mouse): `rect` = rectangle drag (points = [start, current]). */
	desk: boolean;
	rect: boolean;
}

interface DragInput {
	kind: "drag";
	pointerId: number;
	mode: "move" | "scale" | "rotate";
	corner?: SelectionCorner;
	start: XY;
	cur: XY;
	/** Fixed corner (scale) or center (rotate) and handle position at grab time. */
	origin: XY;
	handle: XY;
	rotDeg?: number;
	/** Largest distance from `start` so far (a tap toggles the menu instead of moving). */
	maxMove: number;
}


interface VerticalSpaceInput {
	kind: "vertical-space";
	pointerId: number;
	pen: boolean;
	splitY: number;
	curY: number;
	dy: number;
	minTop: number;
	target: VerticalSpaceTarget<Stroke> | null;
	targetSet: ReadonlySet<Stroke> | null;
	maxMove: number;
}

type ActiveInput = DrawInput | EraseInput | LassoInput | DragInput | VerticalSpaceInput;

interface PendingTap {
	tap: Tap;
	timer: number;
	commit: () => void;
	discard: () => void;
}

/** Event timestamp (ms) for the input filter; falls back to now when the platform gives none. */
function eventTime(e: Event): number {
	const t = e.timeStamp;
	return typeof t === "number" && t > 0 ? t : performance.now();
}

function lineSource(doc: Text) {
	return { count: doc.lines, get: (i: number) => doc.line(i + 1).text };
}

function clampPos(doc: Text, pos: number): number {
	return Math.min(Math.max(pos, 0), doc.length);
}

/** Does this update replace the entire previous document (file reload / switch via transaction)? */
function replacesWholeDoc(u: ViewUpdate): boolean {
	const len = u.startState.doc.length;
	if (len === 0) return false;
	let whole = false;
	u.changes.iterChangedRanges((fromA, toA) => {
		if (fromA === 0 && toA === len) whole = true;
	});
	return whole;
}

export class InkView implements PluginValue {
	private path: string | null = null;
	/** A path whose note was deleted; never re-subscribe to it from this view. */
	private deadPath: string | null = null;
	private unsub: (() => void) | null = null;
	private attachToken = 0;
	private switchTimer: number | null = null;
	private destroyed = false;

	private readonly svg: SVGSVGElement;
	private readonly gHl: SVGGElement;
	private readonly gHlLive: SVGGElement;
	private readonly gPen: SVGGElement;
	private readonly gPenLive: SVGGElement;
	/** Lasso loop and selection box (above the ink). */
	private readonly gUi: SVGGElement;
	private readonly selRect: SVGRectElement;
	private readonly selCorners: Record<SelectionCorner, SVGCircleElement>;
	private readonly selRotStem: SVGLineElement;
	private readonly selRotHandle: SVGCircleElement;
	private readonly selRotBadge: SVGTextElement;
	private readonly holdRing: SVGCircleElement;
	private readonly hoverReticle: SVGCircleElement;
	private readonly snapNodes: SVGGElement;
	private readonly vsBand: SVGRectElement;
	private readonly vsStartLine: SVGLineElement;
	private readonly vsMoveLine: SVGLineElement;
	private readonly vsBadge: SVGTextElement;
	private geo: Geometry | null = null;

	/** Extracted focused controllers. */
	private readonly pageGuides: PageGuidesController;
	private readonly geometryGuides: GeometryGuideController;
	private readonly zoomCtrl: ZoomController;
	private readonly formulaBar: FormulaBarController;
	private readonly tapToType: TapToTypeController;
	private readonly selMenu: SelectionMenuController;
	private readonly hud: CanvasHudController;

	/** Currently rendered strokes → element, the line top and the transform applied. */
	private readonly rendered = new Map<Stroke, { el: SVGPathElement; top: number; x: number; tf: string }>();
	private renderedHl: Stroke[] = [];
	private renderedPen: Stroke[] = [];
	/** Live paths of finished strokes, removed on the next render (avoids a blank frame). */
	private pendingLive: SVGPathElement[] = [];
	/** Elements faded as scribble-erase candidates. */
	private faded: SVGPathElement[] = [];

	private readonly boxLayer: PaperTextLayer;
	private active: ActiveInput | null = null;
	private strokeTransform: CachedTransform | null = null;
	private raf = 0;
	private suppressUntil = 0;
	private lastPenUpAt = -Infinity;
	private lastActivePenAt = -Infinity;
	private writeDimTimer = 0;
	private penNearTimer = 0;
	private pendingTap: PendingTap | null = null;
	private lastTool: ActiveTool | null = null;
	private lastPaperInput: PencilSettings["paperInput"] | null = null;
	private pageSwipe: Touch | null = null;
	private draggingSelection = false;
	/** Multi-finger tap tracking for 2-finger Undo / 3-finger Redo. */
	private multiTouch: { downAt: number; starts: Map<number, XY>; maxMove: number } | null = null;
	/** Ink finished recently (overlay bbox + time): taps near it are handwriting, not a double tap. */
	private recentInk: RecentInk[] = [];
	/** Eraser position while erasing. */
	private readonly eraserCursor: SVGCircleElement;
	private measuredLineTops: ReadonlyMap<number, number> | null = null;

	/** Lasso selection (strokes on the canvas) and the live drag transform. */
	private selection: Stroke[] | null = null;
	private dragT: SelectionTransform | null = null;
	/** Only a short, single-finger tap may change the selection. */
	private fingerTap: { id: number; x: number; y: number; t: number } | null = null;
	private noteEnabled = true;
	/** [Stage C] Highlighter strokes snapped to typed text (textHighlightView.ts). */
	private readonly textHl: TextHighlights;
	/** [Stage H] Ink anchored to a character of typed text (charAnchorView.ts). */
	private readonly charA: CharAnchors;
	/** [Stage F] Last mouse position over the overlay (paste target) and the pending hover check. */
	private hoverAt: XY | null = null;
	private hoverRaf = 0;
	private hoverCursor = "";

	constructor(
		readonly view: EditorView,
		private readonly host: InkHost,
	) {
		const doc = docOf(view);
		this.svg = svgEl(doc, "svg", "ink-pages-overlay");
		if (!Platform.isIosApp) ensureGraphiteFilter(this.svg, doc);
		this.gHl = svgEl(doc, "g", "pl-hl");
		this.gHlLive = svgEl(doc, "g", "pl-hl pl-live");
		this.gPen = svgEl(doc, "g", "pl-pen");
		this.gPenLive = svgEl(doc, "g", "pl-pen pl-live");
		this.textHl = new TextHighlights(view); // [Stage C]
		this.charA = new CharAnchors(view); // [Stage H]
		this.gUi = svgEl(doc, "g", "pl-ui");
		this.selRect = svgEl(doc, "rect", "pl-sel-box");
		this.selRect.classList.add("pl-hidden");
		const mkCorner = () => {
			const c = svgEl(doc, "circle", "pl-sel-handle");
			c.setAttribute("r", "6");
			c.classList.add("pl-hidden");
			return c;
		};
		this.selCorners = {
			nw: mkCorner(),
			ne: mkCorner(),
			sw: mkCorner(),
			se: mkCorner(),
		};
		this.selRotStem = svgEl(doc, "line", "pl-sel-rot-stem pl-hidden");
		this.selRotHandle = svgEl(doc, "circle", "pl-sel-handle pl-sel-rot-handle pl-hidden");
		this.selRotHandle.setAttribute("r", "6.5");
		this.selRotBadge = svgEl(doc, "text", "pl-sel-rot-badge pl-hidden");
		this.selRotBadge.setAttribute("text-anchor", "middle");
		this.holdRing = svgEl(doc, "circle", "pl-hold-ring pl-hidden");
		this.holdRing.setAttribute("r", "11");
		this.hoverReticle = svgEl(doc, "circle", "pl-hover-reticle pl-hidden");
		this.snapNodes = svgEl(doc, "g", "pl-snap-nodes pl-hidden");
		this.eraserCursor = svgEl(doc, "circle", "pl-eraser-cursor");
		this.eraserCursor.classList.add("pl-hidden");
		this.vsBand = svgEl(doc, "rect", "pl-vs-band pl-hidden");
		this.vsStartLine = svgEl(doc, "line", "pl-vs-line pl-vs-line-origin pl-hidden");
		this.vsMoveLine = svgEl(doc, "line", "pl-vs-line pl-vs-line-active pl-hidden");
		this.vsBadge = svgEl(doc, "text", "pl-vs-badge pl-hidden");
		this.vsBadge.setAttribute("text-anchor", "end");
		this.gUi.append(
			this.selRect,
			this.selRotStem,
			this.selCorners.nw,
			this.selCorners.ne,
			this.selCorners.sw,
			this.selCorners.se,
			this.selRotHandle,
			this.selRotBadge,
			this.snapNodes,
			this.holdRing,
			this.hoverReticle,
			this.eraserCursor,
			this.vsBand,
			this.vsStartLine,
			this.vsMoveLine,
			this.vsBadge,
		);

		this.hud = new CanvasHudController(view);
		this.pageGuides = new PageGuidesController(view);
		this.geometryGuides = new GeometryGuideController(view, {
			getSettings: () => this.host.getSettings(),
			updateSettings: (patch) => this.host.updateSettings?.(patch),
			hasActiveInput: () => !!this.active,
			toOverlay: (e) => {
				const [x, y] = this.toOverlay(e, this.svg.getBoundingClientRect());
				return [x, y];
			},
			getGeo: () => this.geo,
			effectiveScaleY: () => this.effectiveScaleY(),
		});
		this.selMenu = new SelectionMenuController(view, {
			hasClipboard: () => !!this.host.clipboard,
			isInkVisible: () => this.host.getSettings().inkVisible,
			colorTool: () => this.colorTool(),
			canAskAssistant: () => !!this.host.openAssistant,
			onPaste: (at) => this.paste(at),
			onCopy: () => {
				this.copySelection();
			},
			onCut: () => this.cutSelection(),
			onDuplicate: () => this.duplicateSelection(),
			onDelete: () => this.deleteSelection(),
			onRecolor: (c) => this.recolorSelection(c),
			onToLatex: () => void this.convertSelectionToLatex(),
			onAskGemini: () => this.askGeminiOnSelection(),
			onScreenshot: () => this.screenshotSelection(),
			onMenuStateChanged: () => this.renderSelection(),
		});
		this.formulaBar = new FormulaBarController(view, {
			store: this.host.store,
			getPath: () => this.currentFilePath() === this.path ? this.path : null,
			isDestroyed: () => this.destroyed,
			getSettings: () => this.host.getSettings(),
			placeStroke: (s) => this.place(s),
			shapeBoxOf: (s) => shapeOf(s).box,
			refreshGeometry: () => {
				this.applyGeometry(this.readGeometry(this.view));
				return this.geo;
			},
			getSvgRect: () => this.svg.getBoundingClientRect(),
			effectiveScaleX: () => this.effectiveScaleX(),
			effectiveScaleY: () => this.effectiveScaleY(),
			openAssistant: this.host.openAssistant ? (opts) => this.host.openAssistant!(opts) : undefined,
		});
		this.tapToType = new TapToTypeController(view, {
			isDestroyed: () => this.destroyed,
			getSettings: () => this.host.getSettings(),
			hasActiveInput: () => !!this.active,
			hasSelection: () => !!this.selection,
			isDeskSelectActive: () => this.host.deskSelect() !== null,
			isUiTarget: (t) => this.isUiTarget(t),
			isInteractiveEditorTarget: (t) => this.isInteractiveEditorTarget(t),
			usesTextBoxes: () => this.usesTextBoxes(),
			openTextBox: (x, y) => this.openTextBox(x, y),
			refreshGeometry: () => {
				this.applyGeometry(this.readGeometry(this.view));
				return this.geo;
			},
			getSvgRect: () => this.svg.getBoundingClientRect(),
			clientToOverlay: (cx, cy, r) => this.clientToOverlay(cx, cy, r),
			effectiveScaleX: () => this.effectiveScaleX(),
		});

		// Keep ruler/guide BELOW pen ink (`gPen` / `gPenLive`) so lines drawn along the edge stay 100% visible!
		this.boxLayer = new PaperTextLayer(doc, view.scrollDOM,
			(x, y) => this.clientToOverlay(x, y, this.svg.getBoundingClientRect()),
			(x, y) => {
				const { anchor, top } = this.anchorFor([[x, y]]);
				const right = this.geo ? Math.max(0, this.geo.width - BOX_WIDTH) : x;
				return { anchor, x: Math.max(0, Math.min(x, right)), y: y - top };
			},
			box => { if (this.path) this.store.setTextBox(this.path, box); });
		// The text box editor must remain accessible when it takes keyboard focus.
		for (const group of [this.gHl, this.gHlLive, this.gPen, this.gPenLive]) group.setAttribute("aria-hidden", "true");
		this.svg.append(this.pageGuides.group, this.gHl, this.gHlLive, this.geometryGuides.group, this.gPen, this.gPenLive, this.gUi, this.boxLayer.group);
		this.zoomCtrl = new ZoomController(view, this.svg, {
			getOverlayGeo: () => this.geo,
			getPaperEdge: () => this.pageGuides.paperTopEdge,
			onZoomApplied: () => {
				this.strokeTransform = null;
				this.applyGeometry(this.readGeometry(this.view));
				this.renderSelection();
			},
			onZoomNeedsRender: () => this.scheduleRender(),
			hasPageGuide: () => this.host.getSettings().pageGuide !== "off",
			getSheetWidth: () => pageGuideMetrics(this.host.getSettings().pageGuide)?.paperWidth ?? this.geo?.width ?? null,
			canStartPinch: (t1, t2) => this.canStartPinch(t1, t2),
		});
		this.zoomCtrl.mountOverlay();

		const sd = view.scrollDOM;
		const cap = { capture: true };
		const capActive = { capture: true, passive: false };
		sd.addEventListener("pointerdown", this.onPointerDown, cap);
		sd.addEventListener("pointermove", this.onPointerMove, cap);
		sd.addEventListener("pointerup", this.onPointerEnd, cap);
		sd.addEventListener("pointercancel", this.onPointerEnd, cap);
		sd.addEventListener("lostpointercapture", this.onPointerEnd, cap);
		sd.addEventListener("pointerleave", this.onPointerLeave);
		sd.addEventListener("touchstart", this.onTouch, capActive);
		sd.addEventListener("touchmove", this.onTouch, capActive);
		sd.addEventListener("touchend", this.onTouch, capActive);
		sd.addEventListener("touchcancel", this.onTouch, capActive);
		sd.addEventListener("wheel", this.onWheel, capActive);
		sd.addEventListener("scroll", this.onScroll, { passive: true });
		sd.addEventListener("click", this.tapToType.onEditorClick);
		for (const t of SUPPRESSED) sd.addEventListener(t, this.onCompatMouse, capActive);

		host.registerInkView(this);
		this.attach(this.currentFilePath());
	}

	// -------------------------------------------------------------------------------------------
	// Lifecycle / file tracking
	// -------------------------------------------------------------------------------------------

	update(u: ViewUpdate): void {
		this.tapToType.onViewUpdate(u);
		const cur = this.currentFilePath();
		if (cur !== this.path && cur && this.path && this.host.isRenaming(cur)) {
			// Same note mid-rename (the store moves entry + listeners together, so whichever key is
			// loaded is the live one). Edits during a rename (e.g. link updates) must still be mapped.
			if (u.docChanged) {
				const key = this.store.isLoaded(this.path) ? this.path : cur;
				if (this.store.isLoaded(key)) this.onDocChanged(u, key);
			}
			this.scheduleFileCheck();
		} else if (cur !== this.path) {
			if (u.docChanged && this.path) {
				// The editor was switched to another file by replacing its document: detach now,
				// snapshotting anchors against the OLD document, before anything maps positions.
				this.detach(u.startState.doc);
				this.attach(cur);
			} else {
				this.scheduleFileCheck();
			}
		} else if (u.docChanged && this.path && this.store.isLoaded(this.path)) {
			this.onDocChanged(u, this.path);
		}
		// [Stage H] characters may have moved (re-wrap, edits; Live Preview reveals markup on the
		// cursor's line): re-measure character-anchored ink. A pure scroll doesn't move text.
		if (u.docChanged || u.geometryChanged || u.heightChanged || u.selectionSet) this.charA.invalidate();
		if (u.docChanged || u.geometryChanged || u.viewportChanged || u.heightChanged) this.scheduleRender();
		else if (u.selectionSet && this.hasCharInk()) this.scheduleRender();
	}

	/** [Stage H] Does the note have character-anchored ink? */
	private hasCharInk(): boolean {
		const ink = this.path ? this.store.get(this.path) : undefined;
		return !!ink && ink.strokes.some((s) => s.char);
	}

	destroy(): void {
		this.clearPageSwipe();
		// A tap dot waiting for a possible second tap still belongs to this (valid) document.
		this.flushPendingTap();
		this.destroyed = true;
		const win = winOf(this.view);
		const sd = this.view.scrollDOM;
		sd.removeEventListener("pointerdown", this.onPointerDown, true);
		sd.removeEventListener("pointermove", this.onPointerMove, true);
		sd.removeEventListener("pointerup", this.onPointerEnd, true);
		sd.removeEventListener("pointercancel", this.onPointerEnd, true);
		sd.removeEventListener("pointerleave", this.onPointerLeave);
		sd.classList.remove("pl-pen-near");
		sd.removeEventListener("lostpointercapture", this.onPointerEnd, true);
		sd.removeEventListener("touchstart", this.onTouch, true);
		sd.removeEventListener("touchmove", this.onTouch, true);
		sd.removeEventListener("touchend", this.onTouch, true);
		sd.removeEventListener("touchcancel", this.onTouch, true);
		sd.removeEventListener("wheel", this.onWheel, true);
		sd.removeEventListener("scroll", this.onScroll);
		sd.removeEventListener("click", this.tapToType.onEditorClick);
		for (const t of SUPPRESSED) sd.removeEventListener(t, this.onCompatMouse, true);
		this.geometryGuides.destroy();
		this.zoomCtrl.destroy();
		this.pageGuides.destroy();
		this.tapToType.destroy();
		this.selMenu.destroy();
		this.hud.destroy();
		this.setWritingDim(false, true);
		if (this.penNearTimer) win.clearTimeout(this.penNearTimer);
		if (this.raf) win.cancelAnimationFrame(this.raf);
		if (this.switchTimer !== null) win.clearTimeout(this.switchTimer);
		this.cancelActive();
		this.detach();
		this.svg.remove();
		this.view.scrollDOM.classList.remove("pl-mouse-draws", "pl-desk-select", "pl-vertical-space");
		if (this.hoverRaf) win.cancelAnimationFrame(this.hoverRaf);
		this.setHoverCursor("");
		this.host.unregisterInkView(this);
	}

	/** Settings changed (visibility, mouse draws, tool…). */
	refresh(): void {
		const s = this.host.getSettings();
		if (this.pendingTap && this.lastTool !== null && this.lastTool !== s.tool) {
			this.flushPendingTap();
		}
		if (this.lastPaperInput !== s.paperInput || this.lastTool !== s.tool) {
			this.boxLayer.close();
			this.tapToType.clearNavTap();
			this.fingerTap = null;
		}
		this.lastPaperInput = s.paperInput;
		this.lastTool = s.tool;
		const enabled = !this.path || this.host.isNoteEnabled?.(this.path) !== false;
		if (!enabled && this.noteEnabled) {
			this.flushPendingTap();
			this.boxLayer.close();
			this.tapToType.clearNavTap();
			this.clearPageSwipe();
			this.multiTouch = null;
			this.fingerTap = null;
			this.pageGuides.destroy();
			this.pageGuides.resetForNote();
			this.zoomCtrl.resetForNote();
			this.hud.hide();
		}
		this.noteEnabled = enabled;
		const draws = enabled && s.paperInput === "ink";
		if (!draws) {
			if (this.active) this.cancelActive();
			this.hideHoverReticle();
			this.setPenNear(false);
		}
		this.view.scrollDOM.classList.toggle("pl-mouse-draws", s.mouseDraws && draws);
		this.view.scrollDOM.classList.toggle("pl-vertical-space", s.verticalSpace && draws && s.inkVisible);
		if (!s.verticalSpace && this.active?.kind === "vertical-space") this.cancelActive();
		this.svg.classList.toggle("pl-hidden", !enabled || !s.inkVisible);
		if (!s.inkVisible || s.verticalSpace) this.hideHoverReticle();
		// [Stage F] Select tool active: no text cursor / selection under the mouse (CSS).
		const desk = draws && this.host.deskSelect() !== null && s.inkVisible;
		this.view.scrollDOM.classList.toggle("pl-desk-select", desk);
		if (!desk) this.setHoverCursor("");
		// Switching tools (or hiding ink) deselects.
		const selecting = draws && this.host.selectionToolActive();
		if (this.selection && (!selecting || !s.inkVisible)) this.clearSelection();
		if (this.selMenu.isOpen && (!selecting || !s.inkVisible)) this.selMenu.close();
		if (draws) this.formulaBar.refreshForSettings(s);
		else this.formulaBar.reset();
		if (!this.usesTextBoxes() && !this.fingerSelects()) this.boxLayer.close();
		this.scheduleRender();
	}

	/** The note path this view currently shows ink for. */
	get filePath(): string | null {
		return this.path;
	}

	private get store(): InkStore {
		return this.host.store;
	}

	private currentFilePath(): string | null {
		const info = this.view.state.field(editorInfoField, false);
		const file = info?.file;
		if (!file || file.extension !== "md") return null;
		return file.path;
	}

	private scheduleFileCheck(): void {
		if (this.switchTimer !== null || this.destroyed) return;
		this.switchTimer = winOf(this.view).setTimeout(() => {
			this.switchTimer = null;
			if (this.destroyed) return;
			const cur = this.currentFilePath();
			if (cur === this.path) return;
			// A rename in progress will update our path via the store's "rename" event.
			if (cur && this.host.isRenaming(cur)) {
				this.scheduleFileCheck();
				return;
			}
			this.detach();
			this.attach(cur);
		}, 50);
	}

	private attach(path: string | null): void {
		this.path = path;
		this.clearPageSwipe();
		this.pageGuides.resetForNote();
		this.zoomCtrl.resetForNote();
		this.refresh();
		const token = ++this.attachToken;
		if (!path || path === this.deadPath) {
			this.path = null;
			this.clearRendered();
			return;
		}
		this.unsub = this.store.subscribe(path, this.listener, { beforeSave: (ink) => this.refreshAnchors(ink) });
		this.store.load(path).then(
			() => {
				if (token !== this.attachToken || this.destroyed) return;
				this.resolvePositions();
				this.scheduleRender();
			},
			(err) => console.error("[ink-pages] load failed", err),
		);
		this.scheduleRender();
	}

	/** `anchorDoc`: the document the current positions refer to (defaults to the current one). */
	private detach(anchorDoc?: Text): void {
		this.attachToken++;
		this.boxLayer.render([], [], false);
		this.tapToType.onDetach();
		this.recentInk = [];
		this.formulaBar.reset();
		this.clearPageSwipe();
		this.fingerTap = null;
		this.multiTouch = null;
		if (this.active) this.cancelActive();
		// The document may already be another file's: a pending tap dot can't be anchored safely.
		this.discardPendingTap();
		this.clearSelection();
		this.selMenu.close();
		const unsub = this.unsub;
		this.unsub = null;
		if (unsub) {
			this.anchorDoc = anchorDoc ?? null;
			try {
				unsub();
			} finally {
				this.anchorDoc = null;
			}
		}
		this.path = null;
		this.clearRendered();
	}

	private anchorDoc: Text | null = null;

	private readonly listener: InkListener = (_path, change) => {
		if (this.destroyed) return;
		if (change.type === "rename") {
			this.path = change.newPath;
			this.scheduleRender();
			return;
		}
		if (change.type === "delete") {
			this.deadPath = this.path;
			this.detach();
			return;
		}
		// Strokes that arrived from another device (or were copied in by the public API as a
		// "layout" step) need positions in this document. Only unresolved ones are touched.
		if (change.type === "sync" || change.type === "layout") this.resolvePositions();
		this.validateSelection();
		this.scheduleRender();
	};

	// -------------------------------------------------------------------------------------------
	// Anchors / positions
	// -------------------------------------------------------------------------------------------

	private onDocChanged(u: ViewUpdate, path: string): void {
		if (!this.store.isPositionOwner(path, this.listener)) return;
		const ink = this.store.get(path);
		if (!ink) return;
		if (ink.textBoxes?.length && !replacesWholeDoc(u)) {
			const source = lineSource(u.startState.doc);
			ink.textBoxes = ink.textBoxes.map(box => {
				const old = u.startState.doc.line(resolveAnchor(source, box.anchor) + 1);
				const line = u.state.doc.lineAt(u.changes.mapPos(old.from, 1));
				return { ...box, anchor: { line: line.number - 1, hash: hashLine(line.text) } };
			});
			this.store.touch(path);
		}
		const strokes = this.store.allStrokes(path);
		if (strokes.length === 0) return;
		if (replacesWholeDoc(u)) {
			// Mapping through a full replacement would collapse every anchor to the top. Snapshot the
			// anchors against the old doc, then re-resolve by line hash against the new one.
			this.refreshAnchorsFor(strokes, u.startState.doc);
			this.store.clearPositions(path);
			this.resolvePositions();
		} else {
			// Resolve any not-yet-resolved strokes against the pre-change doc so they get mapped too.
			this.resolvePositionsIn(strokes, u.startState.doc);
			// [Stage C] assoc: -1 for line starts, +1/-1 for a text highlight's from/to (see store.ts).
			this.store.mapPositions(path, (p, assoc) => u.changes.mapPos(p, assoc), this.listener);
		}
		if (!isEmptyInk(ink)) this.store.touch(path);
	}

	private resolvePositions(): void {
		if (!this.path) return;
		this.resolvePositionsIn(this.store.allStrokes(this.path), this.view.state.doc);
	}

	private resolvePositionsIn(strokes: Stroke[], doc: Text): void {
		let src: ReturnType<typeof lineSource> | null = null;
		for (const s of strokes) {
			this.textHl.resolve(s, doc); // [Stage C] text highlights: pos + textRange together
			if (s.pos === undefined) {
				src ??= lineSource(doc);
				s.pos = doc.line(resolveAnchor(src, s.anchor) + 1).from;
			}
			this.charA.resolve(s, doc); // [Stage H] charPos relative to the resolved line
		}
	}

	/** `beforeSave` hook: anchors from live positions. */
	private refreshAnchors(ink: InkFile): void {
		this.refreshAnchorsFor(ink.strokes, this.anchorDoc ?? this.view.state.doc);
	}

	private refreshAnchorsFor(strokes: Stroke[], doc: Text): void {
		this.textHl.refreshAnchors(strokes, doc); // [Stage C] re-anchor text highlights to their range start
		for (const s of strokes) {
			if (s.pos === undefined) continue;
			const line = doc.lineAt(clampPos(doc, s.pos));
			s.anchor = { line: line.number - 1, hash: hashLine(line.text) };
		}
		this.charA.refreshAnchors(strokes, doc); // [Stage H] after the line anchors
	}

	/**
	 * [Stage H] Overlay position of a stroke's points' origin: (0, anchor line top), shifted for
	 * character-anchored ink to follow its character (as last measured).
	 */
	private place(s: Stroke): XY {
		const top = this.lineTop(s);
		if (!s.char) return [0, top];
		const [x, y] = this.charA.shift(s);
		return [x, top + y];
	}

	/** [Stage H] A stroke with its points in overlay x (for code that only applies a y offset). */
	private shiftedX(s: Stroke, x: number): Stroke {
		return x === 0 ? s : { ...s, points: s.points.map((p): Point => [p[0] + x, p[1], p[2]]) };
	}

	/** [Stage H] Character anchor for a unit of new strokes (group commit, paste, duplicate). */
	private anchorGroup(strokes: readonly Stroke[]): void {
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const s of strokes) {
			const top = this.lineTop(s);
			const b = bbox(s.points);
			if (!b) continue;
			minX = Math.min(minX, b.minX);
			maxX = Math.max(maxX, b.maxX);
			minY = Math.min(minY, b.minY + top);
			maxY = Math.max(maxY, b.maxY + top);
		}
		if (Number.isFinite(minX)) this.charA.anchorUnit(strokes, { minX, minY, maxX, maxY });
	}

	/** Overlay-space top of a stroke's anchor line (unzoomed CSS px). */
	private lineTop(s: Stroke): number {
		const doc = this.view.state.doc;
		if (s.pos === undefined) {
			s.pos = doc.line(resolveAnchor(lineSource(doc), s.anchor) + 1).from;
		}
		const lineFrom = doc.lineAt(clampPos(doc, s.pos)).from;
		const cached = this.measuredLineTops?.get(lineFrom);
		if (cached !== undefined) return cached;
		return unzoomedLineTop(this.view, lineFrom);
	}

	/**
	 * Anchor for overlay-space points: the document line under the topmost point (last line if
	 * below the document). Returns the anchor, the line start position and the line's top.
	 */
	private anchorFor(points: readonly (readonly number[])[]): { anchor: Stroke["anchor"]; pos: number; top: number } {
		const view = this.view;
		const doc = view.state.doc;
		let minY = Infinity;
		for (const p of points) if (p[1] < minY) minY = p[1];
		const sy = view.scaleY || 1;
		const lastBlock = view.lineBlockAt(doc.length);
		const scaledMinY = Math.max(minY, 0) * sy;
		const line =
			scaledMinY >= lastBlock.bottom ? doc.line(doc.lines) : doc.lineAt(view.lineBlockAtHeight(scaledMinY).from);
		return {
			anchor: { line: line.number - 1, hash: hashLine(line.text) },
			pos: line.from,
			top: unzoomedLineTop(view, line.from),
		};
	}

	private scheduleRender(): void {
		if (this.destroyed || !this.noteEnabled) return;
		this.view.requestMeasure({
			key: this,
			read: (view) => {
				// [Stage C] text highlight rects are measured here (layout reads), drawn in render().
				const ink = this.path && this.host.getSettings().inkVisible ? this.store.get(this.path) : undefined;
				this.textHl.measure(ink?.strokes);
				this.charA.measure(ink?.strokes); // [Stage H] characters of char-anchored ink (stale ones only)
				const lineTops = new Map<number, number>();
				if (ink && ink.strokes.length > 0) {
					const doc = view.state.doc;
					let src: ReturnType<typeof lineSource> | null = null;
					let origin: Origin | null = null;
					for (const s of ink.strokes) {
						if (s.text) continue;
						if (s.pos === undefined) {
							src ??= lineSource(doc);
							s.pos = doc.line(resolveAnchor(src, s.anchor) + 1).from;
						}
						const lineFrom = doc.lineAt(clampPos(doc, s.pos)).from;
						if (lineTops.has(lineFrom)) continue;
						origin ??= overlayOrigin(view);
						lineTops.set(lineFrom, unzoomedLineTop(view, lineFrom, origin));
					}
				}
				const geo = this.readGeometry(view);
				this.geometryGuides.syncOriginForSettings(geo, this.effectiveScaleY());
				return { geo, lineTops };
			},
			write: ({ geo, lineTops }: { geo: Geometry; lineTops: Map<number, number> }) => {
				if (this.destroyed || !this.noteEnabled) return;
				// Obsidian may insert the sizer after the view plugin is constructed.
				if (!this.zoomCtrl.sizer && this.zoomCtrl.zoomTargetEl()) {
					this.zoomCtrl.mountOverlay();
					this.scheduleRender();
					return;
				}
				this.measuredLineTops = lineTops;
				try {
					this.syncCanvasRoom(geo.guideStartY);
					this.render(geo);
					this.geometryGuides.render(!!this.path);
					this.zoomCtrl.syncMargin();
					this.zoomCtrl.updateSpacer(this.geo);
				} finally {
					this.measuredLineTops = null;
				}
			},
		});
	}

	/** Add one more blank page height at the bottom of the editor canvas so you can keep scrolling. */
	addBlankPage(): void {
		if (!this.noteEnabled || !this.path || !this.store.isLoaded(this.path)) return;
		this.store.setPageCount(this.path, Math.max(this.pageGuides.pageCount, this.store.get(this.path)?.pageCount ?? 1) + 1);
		this.scheduleRender();
	}

	/** Only shrink the explicit page minimum. Never move or delete note content. */
	removeBlankPage(): boolean {
		if (!this.noteEnabled || !this.path || !this.store.isLoaded(this.path)) return false;
		const count = this.store.get(this.path)?.pageCount ?? 1;
		if (count <= 1) return false;
		// A stroke or text box may have changed since the last scheduled render.
		const contentPages = this.syncCanvasRoom(this.readGeometry(this.view).guideStartY);
		if (contentPages === undefined || count <= contentPages) return false;
		this.store.setPageCount(this.path, count - 1);
		this.scheduleRender();
		return true;
	}

	/** Unzoomed source line positions measured from the first sheet, including the inline title. */
	printSheets(path: string, lines: readonly string[]): EditorSheets | undefined {
		const { view, geo } = this;
		if (!geo || this.path !== path || !view.contentDOM.getClientRects().length) return;
		const doc = view.state.doc;
		if (doc.lines !== lines.length || doc.toString() !== lines.join("\n")) return;
		const origin = overlayOrigin(view);
		const tops = new Map<number, number>();
		const lineTop = (line: number) => {
			let top = tops.get(line);
			if (top === undefined) {
				top = unzoomedLineTop(view, doc.line(line + 1).from, origin) - geo.guideStartY;
				tops.set(line, top);
			}
			return top;
		};
		return { pageCount: this.pageGuides.pageCount, lineTop };
	}

	/** Ensure `.cm-content` has scrollable bottom room when ink is visible. */
	private syncCanvasRoom(guideStartY: number): number | undefined {
		const ink = this.path ? this.store.get(this.path) : undefined;
		return this.pageGuides.syncCanvasRoom(
			ink,
			this.host.getSettings(),
			!!this.path,
			(st) => this.place(st)[1],
			(st) => shapeOf(st).box,
			guideStartY,
			(ink?.textBoxes ?? []).reduce((bottom, box) => Math.max(bottom, this.boxTop(box) + boxHeight(this.svg.ownerDocument, box)), 0),
		);
	}

	private effectiveScaleX(): number {
		const cd = this.view.contentDOM;
		const z = this.zoomCtrl.getZoom();
		const fallback = z !== 1 ? z : this.view.scaleX || 1;
		return elementBoxScale(cd, cd.getBoundingClientRect(), fallback, fallback).sx;
	}

	private effectiveScaleY(): number {
		const cd = this.view.contentDOM;
		const z = this.zoomCtrl.getZoom();
		const fallback = z !== 1 ? z : this.view.scaleY || 1;
		return elementBoxScale(cd, cd.getBoundingClientRect(), fallback, fallback).sy;
	}

	private readGeometry(view: EditorView): Geometry {
		const sd = view.scrollDOM;
		const cd = view.contentDOM;
		const z = this.zoomCtrl.getZoom();
		const cRect = cd.getBoundingClientRect();
		const cs = computedStyleOf(cd);
		const fallbackX = z !== 1 ? z : view.scaleX || 1;
		const fallbackY = z !== 1 ? z : view.scaleY || 1;
		const { sx, sy } = elementBoxScale(cd, cRect, fallbackX, fallbackY, cs);
		const padL = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.borderLeftWidth) || 0);
		const padT = parseInt(cs.paddingTop) || 0;
		const borderT = parseFloat(cs.borderTopWidth) || 0;
		const hasLiveHeight = (cd.offsetHeight > 0 || parseFloat(cs.height) > 0) && cRect.height > 0;
		const docTop = hasLiveHeight || z !== 1 ? cRect.top + (borderT + padT) * sy : view.documentTop;
		const sRect = sd.getBoundingClientRect();
		const sdCs = computedStyleOf(sd);
		const sdBorderT = parseFloat(sdCs.borderTopWidth) || 0;
		const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
		const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
		const scrollOriginTop = sRect.top + sdBorderT * sdScaleY - (sd.scrollTop || 0) * sdScaleY;
		const sizer = this.zoomCtrl.sizer;
		if (sizer && this.svg.parentElement === sizer) {
			const hRect = sizer.getBoundingClientRect();
			const hCs = computedStyleOf(sizer);
			const hBorderL = parseFloat(hCs.borderLeftWidth) || 0;
			const hBorderT = parseFloat(hCs.borderTopWidth) || 0;
			const hPadT = parseFloat(hCs.paddingTop) || 0;
			const top = (docTop - hRect.top) / sy - hBorderT;
			const guideStartY = hasVisibleInlineTitle(sizer, docTop) ? Math.min(0, -top + hPadT) : 0;
			const page1ScreenTop = docTop + guideStartY * sy;
			const guideRoomAbove = Number.isFinite(page1ScreenTop - scrollOriginTop)
				? Math.max(0, (page1ScreenTop - scrollOriginTop) / sy)
				: 0;
			return {
				left: (cRect.left - hRect.left) / sx - hBorderL + padL,
				top,
				width: Math.max(0, cd.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)),
				height: Math.max(0, (cRect.bottom - docTop) / sy),
				guideStartY,
				guideRoomAbove,
			};
		}
		const baseLeft = sRect.left - sd.scrollLeft * sdScaleX;
		const baseTop = sRect.top - sd.scrollTop * sdScaleY;
		const guideRoomAbove = Number.isFinite(docTop - scrollOriginTop)
			? Math.max(0, (docTop - scrollOriginTop) / sdScaleY)
			: 0;
		return {
			left: (cRect.left - baseLeft) / sdScaleX + padL * (sx / sdScaleX),
			top: (docTop - baseTop) / sdScaleY,
			width: Math.max(0, cd.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)),
			height: Math.max(0, (cRect.bottom - docTop) / sy),
			guideStartY: 0,
			guideRoomAbove,
		};
	}

	private applyGeometry(geo: Geometry): void {
		const old = this.geo;
		this.geo = geo;
		if (old && old.left === geo.left && old.top === geo.top && old.width === geo.width && old.height === geo.height) {
			return;
		}
		const st = this.svg.style;
		st.left = `${geo.left}px`;
		st.top = `${geo.top}px`;
		st.width = `${geo.width}px`;
		st.height = `${geo.height}px`;
	}

	private clearRendered(): void {
		this.rendered.clear();
		this.renderedHl = [];
		this.renderedPen = [];
		this.faded = [];
		this.gHl.replaceChildren();
		this.gPen.replaceChildren();
		this.gHlLive.replaceChildren();
		this.gPenLive.replaceChildren();
		this.pendingLive = [];
	}

	/** Transform attribute for a rendered stroke (selection or vertical-space drag prefix + its line offset). */
	private transformFor(s: Stroke, x: number, top: number, selected: ReadonlySet<Stroke> | null): string {
		if (this.active?.kind === "vertical-space" && this.active.targetSet?.has(s) && this.active.dy !== 0) {
			return `translate(0 ${this.active.dy}) translate(${x} ${top})`;
		}
		const prefix = this.dragT && selected?.has(s) ? svgTransform(this.dragT) : "";
		return `${prefix}translate(${x} ${top})`;
	}

	private boxTop(box: PaperTextBox): number {
		const doc = this.view.state.doc;
		const from = doc.line(resolveAnchor(lineSource(doc), box.anchor) + 1).from;
		return unzoomedLineTop(this.view, from) + box.y;
	}

	private render(geo: Geometry): void {
		if (this.destroyed) return;
		this.applyGeometry(geo);
		const settings = this.host.getSettings();
		this.pageGuides.render(settings.pageGuide, geo, this.effectiveScaleX(), settings.paperTemplate);
		for (const el of this.pendingLive) el.remove();
		this.pendingLive = [];

		const ink = this.path ? this.store.get(this.path) : undefined;
		const boxes = ink?.textBoxes ?? [];
		this.boxLayer.render(boxes, boxes.map(box => this.boxTop(box)), this.usesTextBoxes() || this.fingerSelects());
		if (!ink || !settings.inkVisible) {
			if (this.rendered.size) {
				this.rendered.clear();
				this.renderedHl = [];
				this.renderedPen = [];
				this.gHl.replaceChildren();
				this.gPen.replaceChildren();
			}
			this.renderSelection();
			return;
		}

		const view = this.view;
		const doc = view.state.doc;
		const vp = view.viewport;
		const sy = view.scaleY || 1;
		const vpTop = vp.from <= 0 ? -Infinity : view.lineBlockAt(vp.from).top / sy - CULL_MARGIN;
		const vpBottom = vp.to >= doc.length ? Infinity : view.lineBlockAt(vp.to).bottom / sy + CULL_MARGIN;

		const hl: Stroke[] = [];
		const pen: Stroke[] = [];
		const tops = new Map<Stroke, XY>();
		for (const s of ink.strokes) {
			const at = this.place(s); // [Stage H] (0, line top), or following its character
			const top = at[1];
			if (s.text) {
				// [Stage C] text highlights: drawn only where their text was measured (in the viewport).
				if (!this.textHl.rowsOf(s)) continue;
			} else {
				const { box } = shapeOf(s);
				if (top + box.maxY < vpTop || top + box.minY > vpBottom) continue;
			}
			tops.set(s, at);
			(s.tool === "highlighter" ? hl : pen).push(s);
		}

		// Drop elements that are no longer visible.
		for (const [s, r] of this.rendered) {
			if (!tops.has(s)) {
				r.el.remove();
				this.rendered.delete(s);
			}
		}
		// Create / position.
		const selected = this.selection ? new Set(this.selection) : null;
		const svgDoc = docOf(this.view);
		for (const [s, [x, top]] of tops) {
			let r = this.rendered.get(s);
			if (!r) {
				const el = svgEl(svgDoc, "path");
				if (!s.text) el.setAttribute("d", shapeOf(s).d);
				paint(el, s);
				if (this.isErasingPrecisely(s)) el.classList.add("pl-hidden");
				r = { el, top: NaN, x: 0, tf: "" };
				this.rendered.set(s, r);
			}
			if (s.text) this.textHl.applyPath(r.el, s, top); // [Stage C] rects reflow with the text
			r.top = top;
			r.x = x;
			const tf = this.transformFor(s, x, top, selected);
			if (r.tf !== tf) {
				r.tf = tf;
				r.el.setAttribute("transform", tf);
			}
		}
		// Z-order: fast-path single append at the end; otherwise rebuild only when order changed.
		if (!sameList(hl, this.renderedHl)) {
			if (isSingleAppend(this.renderedHl, hl)) {
				this.gHl.appendChild(this.rendered.get(hl[hl.length - 1])!.el);
			} else {
				this.gHl.replaceChildren(...hl.map((s) => this.rendered.get(s)!.el));
			}
			this.renderedHl = hl;
		}
		if (!sameList(pen, this.renderedPen)) {
			if (isSingleAppend(this.renderedPen, pen)) {
				this.gPen.appendChild(this.rendered.get(pen[pen.length - 1])!.el);
			} else {
				this.gPen.replaceChildren(...pen.map((s) => this.rendered.get(s)!.el));
			}
			this.renderedPen = pen;
		}
		this.renderSelection();
	}

	// -------------------------------------------------------------------------------------------
	// Input
	// -------------------------------------------------------------------------------------------

	private isInkPointer(e: PointerEvent): boolean {
		if (e.pointerType === "pen") return true;
		return e.pointerType === "mouse" && e.button === 0 && this.host.getSettings().mouseDraws;
	}

	/** Stylus (non-eraser) or primary mouse drag inside scroll content while Vertical Space mode is active. */
	private isVerticalSpacePointer(e: PointerEvent): boolean {
		const s = this.host.getSettings();
		if (!s.verticalSpace || s.paperInput !== "ink") return false;
		if (e.pointerType === "pen") return !isPenEraser(e);
		if (e.pointerType !== "mouse" || e.button !== 0) return false;
		const sd = this.view.scrollDOM;
		const r = sd.getBoundingClientRect();
		return e.clientX - r.left < sd.clientWidth && e.clientY - r.top < sd.clientHeight;
	}

	private usesTextBoxes(): boolean {
		if (!this.noteEnabled || !this.path || !this.store.isLoaded(this.path)) return false;
		const s = this.host.getSettings();
		return s.inkVisible && s.paperInput === "text";
	}

	private fingerSelects(): boolean {
		const s = this.host.getSettings();
		return (Platform.isIosApp || Platform.isMobile) && s.paperInput === "ink" && s.inkVisible && !s.verticalSpace;
	}

	private selectAtFinger(clientX: number, clientY: number): void {
		this.clearSelection();
		this.selMenu.close();
		if (!this.path || !this.store.isLoaded(this.path)) return;
		this.applyGeometry(this.readGeometry(this.view));
		const [x, y] = this.clientToOverlay(clientX, clientY, this.svg.getBoundingClientRect());
		if (this.boxLayer.selectAt(x, y)) return;
		const stroke = this.strokeAt(x, y);
		if (stroke) {
			this.setSelection([stroke]);
			this.selMenu.showSelection();
			this.host.deskSelectionMade(this);
		}
	}

	private openTextBox(clientX: number, clientY: number): boolean {
		this.tapToType.cleanupUnusedPadding();
		this.applyGeometry(this.readGeometry(this.view));
		const [x, y] = this.clientToOverlay(clientX, clientY, this.svg.getBoundingClientRect());
		if (!this.geo || x < 0 || x > this.geo.width || y < 0 || y > this.geo.height) return false;
		this.boxLayer.openAt(x, y);
		return true;
	}

	/** Events on the context menu, math bar, zoom badge, HUD pill, or ruler/guide controls are left to their own handlers. */
	private isUiTarget(target: EventTarget | null, pointerType?: string): boolean {
		if (isDomNode(target, docOf(this.view)) && this.boxLayer?.group.contains(target)) return true;
		if (this.geometryGuides.isUiTarget(target, pointerType)) return true;
		if (this.selMenu.isUiTarget(target)) return true;
		if (this.formulaBar.isUiTarget(target)) return true;
		if (this.hud.isUiTarget(target)) return true;
		if (isDomNode(target, docOf(this.view)) && this.zoomCtrl.isBadgeTarget(target)) return true;
		return false;
	}

	// -------------------------------------------------------------------------------------------
	// Page zoom delegation
	// -------------------------------------------------------------------------------------------

	getZoom(): number {
		return this.zoomCtrl.getZoom();
	}

	zoomBy(factor: number): void {
		this.zoomCtrl.zoomBy(factor);
	}

	zoomIn(): void {
		this.zoomCtrl.zoomIn();
	}

	zoomOut(): void {
		this.zoomCtrl.zoomOut();
	}

	resetZoom(): void {
		this.zoomCtrl.resetZoom();
	}

	fitPage(): void {
		this.zoomCtrl.fitPage();
		this.hud.show({ icon: "maximize-2", label: `Fit page · ${Math.round(this.zoomCtrl.getZoom() * 100)}%` });
	}

	setZoom(nextZoom: number, focalClient?: { x?: number; y?: number }, prevFocalClient?: { x?: number; y?: number }): void {
		this.zoomCtrl.setZoom(nextZoom, focalClient, prevFocalClient);
	}

	private readonly onWheel = (e: WheelEvent): void => {
		if (!this.noteEnabled) return;
		this.zoomCtrl.handleWheel(e, (t) => this.isUiTarget(t));
	};

	private readonly onScroll = (): void => {
		this.strokeTransform = null;
		this.formulaBar.onScroll();
	};

	private captureTransform(): CachedTransform {
		return {
			rect: this.svg.getBoundingClientRect(),
			sx: this.effectiveScaleX(),
			sy: this.effectiveScaleY(),
		};
	}

	/** Client coordinates → overlay coordinates using a cached stroke transform. */
	private toOverlayFast(clientX: number, clientY: number, pressure: number, t: CachedTransform): Point {
		const p = pressure > 0 ? pressure : 0.5;
		return [(clientX - t.rect.left) / t.sx, (clientY - t.rect.top) / t.sy, Math.min(p, 1)];
	}

	/** Client coordinates → overlay coordinates. */
	private clientToOverlay(clientX: number, clientY: number, rect: DOMRect): XY {
		const sx = this.effectiveScaleX();
		const sy = this.effectiveScaleY();
		return [(clientX - rect.left) / sx, (clientY - rect.top) / sy];
	}

	/** Pointer position in overlay coordinates. */
	private toOverlay(e: PointerEvent, rect: DOMRect): [number, number, number] {
		const [x, y] = this.clientToOverlay(e.clientX, e.clientY, rect);
		const p = e.pressure > 0 ? e.pressure : 0.5;
		return [x, y, Math.min(p, 1)];
	}

	private clearPageSwipe(): void {
		if (!this.pageSwipe) return;
		this.pageSwipe = null;
		this.view.dom.removeAttribute("data-pl-page-swipe");
		this.view.dom.style.removeProperty("--pl-page-progress");
	}

	private readonly onTouch = (e: TouchEvent): void => {
		if (!this.noteEnabled) return;
		if (e.touches.length > 1 || e.type === "touchcancel") {
			this.fingerTap = null;
			this.tapToType.clearNavTap();
		}
		let stylus = false;
		const direct: { x: number; y: number }[] = [];
		for (let i = 0; i < e.changedTouches.length; i++) {
			if ((e.changedTouches[i] as Touch & { touchType?: string }).touchType === "stylus") stylus = true;
		}
		for (let i = 0; i < e.touches.length; i++) {
			const t = e.touches[i] as Touch & { touchType?: string };
			if (t.touchType === "stylus") stylus = true;
			else if (typeof t.clientX === "number" && typeof t.clientY === "number") direct.push({ x: t.clientX, y: t.clientY });
		}
		// Never let stylus touch events trigger iPadOS Scribble over ruler/guide controls.
		const uiHit = this.isUiTarget(e.target, stylus ? "pen" : "touch");
		// Obsidian also listens to TouchEvents for the side drawers. Pointer capture
		// alone does not isolate a drag, and pointerup can precede touchend.
		if (e.type === "touchstart") this.draggingSelection = this.active?.kind === "drag";
		const handle = uiHit && isDomElement(e.target, docOf(this.view)) && e.target.closest(".pl-box-editor button");
		// Native one-finger panning of a zoomed sheet may scroll in both directions.
		if (!uiHit && this.getZoom() > 1 && this.host.getSettings().inkVisible) e.stopPropagation();
		if (this.draggingSelection || handle || (uiHit && this.geometryGuides.isUiTarget(e.target, "touch"))) {
			e.stopPropagation();
			if (e.cancelable) e.preventDefault();
		}
		if (!e.touches.length || e.type === "touchcancel") this.draggingSelection = false;
		if (uiHit || stylus || this.active || this.geometryGuides.isManipulating() || e.touches.length > 1 || e.type === "touchcancel") {
			this.clearPageSwipe();
		} else if (e.type === "touchstart") {
			const sd = this.view.scrollDOM;
			const atBottom = sd.scrollTop + sd.clientHeight >= sd.scrollHeight - 4;
			const settings = this.host.getSettings();
			this.clearPageSwipe();
			this.pageSwipe = atBottom && this.path && this.store.isLoaded(this.path) && settings.inkVisible && settings.pageGuide !== "off" ? e.touches[0] : null;
		} else if (e.type === "touchmove" && this.pageSwipe && e.touches[0]) {
			const distance = pageSwipeDistance(this.pageSwipe, e.touches[0]);
			const editor = this.view.dom;
			if (distance < 4) editor.removeAttribute("data-pl-page-swipe");
			else {
				editor.setAttribute("data-pl-page-swipe", distance >= PAGE_SWIPE_DISTANCE ? "ready" : "pull");
				editor.style.setProperty("--pl-page-progress", Math.min(100, 100 * distance / PAGE_SWIPE_DISTANCE) + "%");
			}
		} else if (e.type === "touchend") {
			const start = this.pageSwipe;
			this.clearPageSwipe();
			const end = e.changedTouches[0];
			if (start && end) {
				const distance = pageSwipeDistance(start, end);
				if (distance >= PAGE_SWIPE_DISTANCE) {
					this.addBlankPage();
					const sd = this.view.scrollDOM;
					const path = this.path;
					winOf(this.view).requestAnimationFrame(() => {
						if (!this.destroyed && this.path === path) sd.scrollTop += Math.min(distance, sd.clientHeight);
					});
				}
			}
		}
		if (uiHit && !(stylus && this.geometryGuides.isUiTarget(e.target, "pen"))) {
			this.multiTouch = null;
			this.zoomCtrl.resetPinch();
			return;
		}
		if (stylus && this.host.getSettings().paperInput !== "ink") return;
		if (stylus) {
			this.multiTouch = null;
			this.zoomCtrl.resetPinch();
			// Blocks scrolling, selection/caret moves, compat mouse events and iPadOS Scribble.
			if (e.cancelable) e.preventDefault();
			e.stopPropagation();
			return;
		}
		if (e.type === "touchstart") {
			this.setWritingDim(false, true);
			if (this.active && this.active.kind !== "drag" && this.active.pen && performance.now() - this.lastActivePenAt > 250) {
				this.cancelActive();
			}
		}
		if (this.active && e.type === "touchmove" && e.cancelable) {
			// A resting palm/finger must not scroll the page out from under an active pen stroke,
			// and a finger dragging the selection must not scroll either.
			e.preventDefault();
			return;
		}
		// Track strict 2-finger tap (Undo) / 3-finger tap (Redo) on the canvas when idle.
		if (!this.active && !this.geometryGuides.isManipulating()) {
			if (e.touches.length > 1) {
				// touches spans the whole window, including other notes in a split pane.
				for (let i = 0; i < e.touches.length; i++) {
					const target = e.touches[i].target;
					if (isDomNode(target, docOf(this.view)) &&
						(!this.view.scrollDOM.contains(target) || this.isUiTarget(target, "touch"))) {
						this.multiTouch = null;
						this.zoomCtrl.resetPinch();
						return;
					}
				}
			}
			this.trackMultiFingerTap(e);
			if (this.zoomCtrl.handleTouchPinch(e, direct)) {
				e.stopPropagation();
				if (this.zoomCtrl.pinchZooming) this.multiTouch = null;
				return;
			}
		} else {
			this.multiTouch = null;
		}
		if (e.type === "touchstart" && this.selection && e.cancelable && e.touches.length === 1) {
			// A finger starting on the selection drags it instead of scrolling.
			const t = e.changedTouches[0];
			const [x, y] = this.clientToOverlay(t.clientX, t.clientY, this.svg.getBoundingClientRect());
			if (this.hitSel(x, y)) {
				this.draggingSelection = true;
				this.clearPageSwipe();
				e.stopPropagation();
				e.preventDefault();
			}
		}
	};

	private trackMultiFingerTap(e: TouchEvent): void {
		const now = performance.now();
		if (e.type === "touchcancel") {
			this.multiTouch = null;
			return;
		}
		if (e.type === "touchstart") {
			if (e.touches.length === e.changedTouches.length) {
				this.multiTouch = { downAt: now, starts: new Map(), maxMove: 0 };
			}
			const mt = this.multiTouch;
			if (!mt) return;
			// All fingers must overlap. A replacement contact cannot start another tap mid-gesture.
			if (mt.starts.size + e.changedTouches.length !== e.touches.length || e.touches.length > 3 ||
				now - this.lastPenUpAt < PEN_PINCH_COOLDOWN_MS) {
				this.multiTouch = null;
				return;
			}
			for (let i = 0; i < e.changedTouches.length; i++) {
				const t = e.changedTouches[i];
				if (t.radiusX > 80 || t.radiusY > 80) {
					this.multiTouch = null;
					return;
				}
				mt.starts.set(t.identifier, [t.clientX, t.clientY]);
			}
			return;
		}
		const mt = this.multiTouch;
		if (!mt) return;
		if (e.type === "touchmove") {
			for (let i = 0; i < e.touches.length; i++) {
				const t = e.touches[i];
				const st = mt.starts.get(t.identifier);
				if (st) mt.maxMove = Math.max(mt.maxMove, Math.hypot(t.clientX - st[0], t.clientY - st[1]));
			}
			if (mt.maxMove >= MULTI_TAP_MOVE || now - mt.downAt > MULTI_TAP_MS) this.multiTouch = null;
			return;
		}
		if (e.type === "touchend") {
			for (let i = 0; i < e.changedTouches.length; i++) {
				const t = e.changedTouches[i];
				const st = mt.starts.get(t.identifier);
				if (st) mt.maxMove = Math.max(mt.maxMove, Math.hypot(t.clientX - st[0], t.clientY - st[1]));
			}
			if (e.touches.length === 0) {
				this.multiTouch = null;
				if (mt.maxMove < MULTI_TAP_MOVE && now - mt.downAt <= MULTI_TAP_MS && this.path) {
					if (mt.starts.size === 2 && this.store.canUndo(this.path)) {
						this.store.undo(this.path);
						this.hud.show({ icon: "undo-2", label: "Undo" });
					} else if (mt.starts.size === 3 && this.store.canRedo(this.path)) {
						this.store.redo(this.path);
						this.hud.show({ icon: "redo-2", label: "Redo" });
					}
				}
			}
		}
	}

	private canStartPinch(t1: Touch, t2: Touch): boolean {
		const now = performance.now();
		const r1 = t1 as Touch & { radiusX?: number; radiusY?: number };
		const r2 = t2 as Touch & { radiusX?: number; radiusY?: number };
		if ((r1.radiusX && r1.radiusX > 80) || (r1.radiusY && r1.radiusY > 80)) return false;
		if ((r2.radiusX && r2.radiusX > 80) || (r2.radiusY && r2.radiusY > 80)) return false;
		if (now - this.lastPenUpAt < 180) {
			const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
			if (dist < 32) return false;
		}
		return true;
	}

	private readonly onCompatMouse = (e: Event): void => {
		if (!this.noteEnabled || this.isUiTarget(e.target)) return;
		if (this.active || performance.now() < this.suppressUntil || this.tapToType.handleTextBoxMouse(e as MouseEvent)) {
			e.preventDefault();
			e.stopPropagation();
		}
	};

	/**
	 * Windows / Android: browsers pan the page on a pen drag unless `touch-action` forbids it, and
	 * `touch-action` can't tell a pen from a finger. A hovering pen (Surface Pen, Wacom: pointermove
	 * with no contact) therefore sets `touch-action: none` on the scroller (`.pl-pen-near`) before it
	 * touches; a finger touch, pen leaving, or brief hover idle clears it so fingers scroll cleanly.
	 * Not on iOS, where stylus touches are cancelled in `onTouch` and Pencil hover must not block scrolling.
	 */
	private penNear = false;
	private setPenNear(on: boolean): void {
		const win = winOf(this.view);
		if (this.penNearTimer) {
			win.clearTimeout(this.penNearTimer);
			this.penNearTimer = 0;
		}
		if (on && !Platform.isIosApp) {
			this.penNearTimer = win.setTimeout(() => {
				this.penNearTimer = 0;
				if (!this.active) this.setPenNear(false);
			}, 350);
		}
		if (on === this.penNear || Platform.isIosApp) return;
		this.penNear = on;
		this.view.scrollDOM.classList.toggle("pl-pen-near", on);
	}

	private readonly onPointerLeave = (e: PointerEvent): void => {
		if (e.pointerType === "pen" && !this.active) {
			this.setPenNear(false);
			this.hideHoverReticle();
			this.geometryGuides.setSnapPreview(false);
		}
	};

	private setWritingDim(on: boolean, immediate = false): void {
		const win = winOf(this.view);
		if (this.writeDimTimer) {
			win.clearTimeout(this.writeDimTimer);
			this.writeDimTimer = 0;
		}
		const dom = this.view.dom as HTMLElement | undefined;
		const leaf = dom && typeof dom.closest === "function" ? dom.closest(".workspace-leaf-content") : null;
		const tb = leaf && "querySelector" in leaf ? leaf.querySelector(".ink-pages-toolbar") : null;
		if (!tb) return;
		if (on) {
			tb.classList.add("is-writing");
		} else if (immediate) {
			tb.classList.remove("is-writing");
		} else {
			this.writeDimTimer = win.setTimeout(() => {
				this.writeDimTimer = 0;
				tb.classList.remove("is-writing");
			}, 180);
		}
	}

	private showHoverReticle(e: PointerEvent): void {
		const settings = this.host.getSettings();
		if (!settings.inkVisible || !this.path || settings.verticalSpace) {
			this.hideHoverReticle();
			return;
		}
		const [x, y] = this.clientToOverlay(e.clientX, e.clientY, this.svg.getBoundingClientRect());
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		const tool = toolForPress(e, settings.tool);
		const rEl = this.hoverReticle;
		rEl.classList.remove("pl-hidden", "is-eraser", "is-highlighter", "is-lasso");
		rEl.setAttribute("cx", String(x));
		rEl.setAttribute("cy", String(y));
		if (tool === "eraser") {
			const rad = settings.eraserMode === "precise" ? ERASER_RADII[settings.eraserSize] : STROKE_ERASER_RADIUS;
			rEl.setAttribute("r", String(rad));
			rEl.classList.add("is-eraser");
			rEl.setCssProps({ stroke: "", fill: "" });
			this.geometryGuides.setSnapPreview(false);
		} else if (tool === "highlighter") {
			const hw = HIGHLIGHTER_WIDTHS[settings.highlighterWidth];
			rEl.setAttribute("r", String(Math.max(4, hw * 0.45)));
			rEl.classList.add("is-highlighter");
			const hc = cssColor(settings.highlighterColor, "highlighter");
			rEl.setCssProps({ stroke: hc, fill: hc });
			this.geometryGuides.setSnapPreview(false);
		} else if (tool === "lasso") {
			rEl.setAttribute("r", "5");
			rEl.classList.add("is-lasso");
			rEl.setCssProps({ stroke: "", fill: "" });
			this.geometryGuides.setSnapPreview(false);
		} else {
			const params = strokeParams(settings, "pen");
			const tilt = settings.tiltShading ? pointerTilt(e) : 0;
			const mult = tiltWidthMultiplier(tilt, params.style, "pen");
			const rad = Math.max(2.2, params.size * 0.65 * mult);
			rEl.setAttribute("r", String(rad));
			const pc = cssColor(settings.penColor, "pen");
			rEl.setCssProps({ stroke: pc, fill: pc });
			// Check proximity to active geometry guides for immediate visual snap feedback.
			const nearEdge =
				settings.penShape === "freehand" || settings.penShape === "line"
					? nearestGuideEdge([x, y], this.geometryGuides.guideEdges(), 24)
					: null;
			const guideOrigin = this.geometryGuides.getOrigin();
			const nearCompass =
				!nearEdge && settings.penShape === "freehand" && settings.compass && guideOrigin
					? startCompassDrag([x, y], guideOrigin, this.geometryGuides.compassRadius(settings), 22)
					: null;
			this.geometryGuides.setSnapPreview(Boolean(nearEdge || nearCompass));
		}
	}

	private hideHoverReticle(): void {
		this.hoverReticle.classList.add("pl-hidden");
	}

	private readonly onPointerDown = (e: PointerEvent): void => {
		this.fingerTap = null;
		if (!this.noteEnabled || this.isUiTarget(e.target, e.pointerType)) return;
		if (e.pointerType === "touch") {
			this.setPenNear(false);
			// Legitimate finger taps right after Pencil lift should immediately work for links & tap-to-type.
			if (!this.active) this.suppressUntil = 0;
		}
		if (this.host.getSettings().paperInput !== "ink") {
			if (this.usesTextBoxes()) this.tapToType.trackPointerDown(e);
			return;
		}
		if (this.isVerticalSpacePointer(e)) {
			this.onVerticalSpaceDown(e);
			return;
		}
		if (this.isDeskSelectPointer(e)) {
			this.tapToType.cleanupUnusedPadding();
			this.onDeskSelectDown(e); // [Stage F]
			return;
		}
		if (!this.isInkPointer(e)) {
			this.onOtherPointerDown(e);
			return;
		}
		// Never let the editor see it: no caret move, no focus change, no selection.
		e.preventDefault();
		e.stopPropagation();
		// Recover gracefully if iPadOS/WKWebView dropped pointerup on a previous pen contact (pointerId is often reused).
		if (this.active) {
			if (e.pointerType === "pen") this.cancelActive();
			else return;
		}
		if (!this.path || !this.store.isLoaded(this.path)) return;
		this.boxLayer.close();
		if (this.selection && this.host.getSettings().tool !== "lasso") this.clearSelection();
		if (e.pointerType === "pen") this.lastActivePenAt = performance.now();
		this.hideHoverReticle();
		// Clean up any unused tap-to-type padding before starting a stroke.
		this.tapToType.cleanupUnusedPadding();
		// Never auto-convert a formula mid-stroke while the user puts the pen down to keep writing.
		this.formulaBar.cancelTimer();

		const settings = this.host.getSettings();
		if (!settings.inkVisible) this.host.showInk();
		this.capture(e.pointerId);
		// Make sure the overlay is positioned before converting coordinates, then cache transform for the stroke.
		this.applyGeometry(this.readGeometry(this.view));
		this.strokeTransform = this.captureTransform();
		const [x, y, p] = this.toOverlayFast(e.clientX, e.clientY, e.pressure, this.strokeTransform);
		const now = performance.now();
		const pen = e.pointerType === "pen";
		const svgDoc = docOf(this.view);
		const win = winOf(this.view);

		// Pen eraser end (Surface Pen etc.: button 5 / buttons & 32) erases regardless of the selected
		// tool, and never counts as a double-tap tap.
		const eraserEnd = isPenEraser(e);
		if (pen) this.host.penSeen();

		// A quick second pen contact near a pending tap may complete a double tap.
		let pairWith: PendingTap | null = null;
		if (this.pendingTap) {
			if (pen && !eraserEnd && canPair(this.pendingTap.tap, x, y, now, this.recentInk)) pairWith = this.pendingTap;
			else this.flushPendingTap();
		}
		const tool: ActiveTool = toolForPress(e, settings.tool);
		const track: TapTrack = { pointerId: e.pointerId, pen: pen && !eraserEnd, downAt: now, downX: x, downY: y, maxMove: 0, pairWith };
		if (tool === "lasso") {
			const hadSelection = !!this.selection;
			const menuWasOpen = this.selMenu.isOpen;
			if (this.selection) {
				const hit = this.hitSel(x, y);
				if (hit) {
					this.flushPendingTap();
					this.startDrag(e.pointerId, hit, x, y);
					return;
				}
				this.clearSelection();
			}
			this.selMenu.close();
			const el = svgEl(svgDoc, "path", "pl-lasso-path");
			this.gUi.appendChild(el);
			const lasso: LassoInput = {
				kind: "lasso",
				...track,
				points: [[x, y]],
				el,
				hadSelection,
				menuWasOpen,
				pressTimer: null,
				longPressed: false,
				desk: false,
				rect: false,
			};
			// Long-press (pen still) on empty space offers Paste.
			if (this.host.clipboard && !hadSelection) {
				lasso.pressTimer = win.setTimeout(() => this.onLongPress(lasso), LONG_PRESS_MS);
			}
			this.active = lasso;
			return;
		}
		if (tool === "eraser") {
			const deferred = pen && !eraserEnd && settings.doubleTapEraser;
			const precise: PreciseErase | null =
				settings.eraserMode === "precise" ? { radius: ERASER_RADII[settings.eraserSize], pieces: new Map(), els: new Map(), dirty: new Set() } : null;
			const erase: EraseInput = {
				kind: "erase",
				...track,
				batchId: newId(),
				lastX: x,
				lastY: y,
				deferred,
				highlighterOnly: settings.eraseHighlighterOnly,
				precise,
			};
			this.active = erase;
			this.setWritingDim(true);
			this.showEraserCursor(erase, x, y);
			if (!deferred) this.eraseAlong(erase, x, y, x, y);
			return;
		}
		const params = strokeParams(settings, tool);
		const edge = tool === "pen" && (settings.penShape === "freehand" || settings.penShape === "line")
			? nearestGuideEdge([x, y], this.geometryGuides.guideEdges(), 24) : null;
		const guideOrigin = this.geometryGuides.getOrigin();
		const compass = tool === "pen" && settings.penShape === "freehand" && settings.compass && guideOrigin
			? startCompassDrag([x, y], guideOrigin, this.geometryGuides.compassRadius(settings), 22) : null;
		const shape = edge ? "line" : tool === "pen" ? settings.penShape : "freehand";
		const geometry: DrawGeometry | null = compass ? { kind: "compass", drag: compass } : shape === "freehand" ? null : {
			kind: "shape", shape, start: edge ? projectToInfiniteEdge([x, y], edge) : [x, y], edge, end: null,
		};
		const el = svgEl(svgDoc, "path");
		const tilt = settings.tiltShading ? pointerTilt(e) : 0;
		// Geometry/ruler strokes render snapped shapes without tilt outlines; never strip their live stroke!
		const hasTilt = !geometry && tiltWidthMultiplier(tilt, params.style, params.tool) > 1.01;
		const pressureSmoother = new PressureSmoother();
		const smoothedP = pressureSmoother.push(p);
		const hasRealPressure = pen && e.pressure > 0 && e.pressure !== 0.5;
		paint(el, hasTilt ? { ...params, tilts: [tilt], points: [[x, y, smoothedP]] } : { ...params, points: [[x, y, smoothedP]] });
		(tool === "highlighter" ? this.gHlLive : this.gPenLive).appendChild(el);
		const smoother = new StrokeSmoother(SMOOTHING_PARAMS[settings.smoothing]);
		smoother.push(x, y, smoothedP, eventTime(e));
		const straight: XY | null = tool === "highlighter" && settings.highlighterStraight ? [x, y] : null;
		const draw: DrawInput = {
			kind: "draw",
			...track,
			...params,
			points: smoother.points,
			smoother,
			curve: !hasTilt && isCenterline(params) ? new CurveBuilder() : null,
			curveFed: 0,
			curveLast: null,
			finalized: false,
			el,
			holdX: x,
			holdY: y,
			lastMoveAt: now,
			holdTimer: null,
			holdTried: false,
			snap: null,
			geometry,
			straight,
			lastScribbleCheck: now,
			scribble: new ScribbleTracker(),
			tiltSamples: [{ x, y, tilt }],
			hasTilt,
			lastPressure: smoothedP,
			lastTilt: tilt,
			pressureSmoother,
			hasRealPressure,
			lastTextHlCheck: 0,
			lastTextHlPos: null,
			lastTextHlPath: null,
			holdVisualTimer: null,
		};
		if (straight) draw.points = straightLine(straight, straight);
		this.active = draw;
		this.setWritingDim(true);
		this.armHold(draw);
		this.scheduleLive();
	};

	private onOtherPointerDown(e: PointerEvent): void {
		if (this.active) return;
		if (e.pointerType === "mouse" && e.button !== 0) return;
		const finger = e.pointerType === "touch" && this.fingerSelects();
		if (finger && (!e.isPrimary || this.isInteractiveEditorTarget(e.target))) return;
		if (!this.selection && !finger) {
			this.tapToType.trackPointerDown(e);
			return;
		}
		this.tapToType.clearNavTap();
		if (this.selection) {
			this.applyGeometry(this.readGeometry(this.view));
			const [x, y] = this.toOverlay(e, this.svg.getBoundingClientRect());
			const hit = this.hitSel(x, y);
			if (hit) {
				e.preventDefault();
				e.stopPropagation();
				this.capture(e.pointerId);
				this.startDrag(e.pointerId, hit, x, y);
				return;
			}
		}
		if (e.pointerType === "touch") {
			this.fingerTap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() };
		} else {
			this.clearSelection();
		}
	}

	/** Do not intercept clicks on links, checkboxes, fold icons, widgets, or embeds. */
	private isInteractiveEditorTarget(target: EventTarget | null): boolean {
		if (!isDomElement(target, docOf(this.view))) return false;
		return !!target.closest(
			"a, button, input, textarea, select, label, .clickable-icon, .internal-link, .external-link, .task-list-item-checkbox, .cm-foldGutter, .callout-fold, .inline-title, .metadata-container, .pl-menu, .ink-pages-toolbar",
		);
	}

	private capture(pointerId: number): void {
		try {
			this.view.scrollDOM.setPointerCapture(pointerId);
		} catch {
			/* not fatal */
		}
	}

	private readonly onPointerMove = (e: PointerEvent): void => {
		if (!this.noteEnabled) return;
		this.tapToType.trackPointerMove(e);
		const ft = this.fingerTap;
		if (ft && ft.id === e.pointerId && Math.hypot(e.clientX - ft.x, e.clientY - ft.y) >= FINGER_TAP_MOVE) {
			this.fingerTap = null;
		}
		if (this.host.getSettings().paperInput !== "ink") return;
		const a = this.active;
		if (!a && e.pointerType === "mouse") this.onDeskHover(e); // [Stage F] cursor feedback
		if (!a && e.pointerType === "pen") {
			this.setPenNear(true);
			if (e.buttons === 0) this.showHoverReticle(e);
		}
		if (!a || e.pointerId !== a.pointerId) return;
		e.preventDefault();
		e.stopPropagation();
		const tf = this.strokeTransform ?? (this.strokeTransform = this.captureTransform());
		let rawCoalesced: PointerEvent[] = [];
		if (typeof e.getCoalescedEvents === "function") {
			try {
				rawCoalesced = e.getCoalescedEvents();
			} catch {
				rawCoalesced = [];
			}
		}
		const list: PointerEvent[] = [];
		for (const ev of rawCoalesced) {
			if (!Number.isFinite(ev.clientX) || !Number.isFinite(ev.clientY)) continue;
			// Guard against WebKit uninitialized (0, 0) coalesced frames far away from the parent event.
			if (ev.clientX === 0 && ev.clientY === 0 && (Math.abs(e.clientX) > 20 || Math.abs(e.clientY) > 20)) continue;
			list.push(ev);
		}
		if (list.length === 0) {
			list.push(e);
		} else {
			const tail = list[list.length - 1];
			if (Math.hypot(tail.clientX - e.clientX, tail.clientY - e.clientY) > 0.5 && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
				list.push(e);
			}
		}
		const now = performance.now();
		if (e.pointerType === "pen") this.lastActivePenAt = now;
		const settings = this.host.getSettings();
		for (const ev of list) {
			const [x, y, rawP] = this.toOverlayFast(ev.clientX, ev.clientY, ev.pressure, tf);
			if (a.kind === "vertical-space") {
				a.curY = y;
				const rawDy = y - a.splitY;
				a.maxMove = Math.max(a.maxMove, Math.abs(rawDy));
				a.dy = a.target ? clampVerticalShift(rawDy, a.target, a.minTop) : rawDy;
				continue;
			}
			if (a.kind === "drag") {
				a.cur = [x, y];
				a.maxMove = Math.max(a.maxMove, Math.hypot(x - a.start[0], y - a.start[1]));
				continue;
			}
			a.maxMove = Math.max(a.maxMove, Math.hypot(x - a.downX, y - a.downY));
			if (a.kind === "draw") {
				if (ev.pointerType !== "pen" || ev.pressure > 0) {
					if (ev.pointerType === "pen" && !a.hasRealPressure && ev.pressure > 0 && ev.pressure !== 0.5 && a.smoother.points.length <= 3) {
						a.hasRealPressure = true;
					}
					a.lastPressure = a.pressureSmoother.push(rawP);
				}
				const tilt = settings.tiltShading ? pointerTilt(ev) : 0;
				a.lastTilt = tilt;
				if (!a.geometry && !a.snap && !a.hasTilt && tiltWidthMultiplier(tilt, a.style, a.tool) > 1.01) {
					a.hasTilt = true;
					a.curve = null;
					paint(a.el, { ...a, tilts: [tilt], points: a.points });
				}
				if (a.geometry) {
					this.moveGeometry(a.geometry, [x, y]);
					continue;
				}
				if (a.snap) {
					a.snap.pen = [x, y];
					continue;
				}
				if (a.straight) {
					a.points = straightLine(a.straight, [x, y]);
					continue;
				}
				const tip = a.smoother.tip;
				if (tip && tip[0] === x && tip[1] === y && tilt === a.tiltSamples[a.tiltSamples.length - 1]?.tilt) continue;
				a.tiltSamples.push({ x, y, tilt });
				a.smoother.push(x, y, a.lastPressure, eventTime(ev));
				if (Math.hypot(x - a.holdX, y - a.holdY) > HOLD_TOLERANCE) {
					a.holdX = x;
					a.holdY = y;
					a.lastMoveAt = now;
					a.holdTried = false;
					this.hideHoldRing();
				}
			} else if (a.kind === "lasso") {
				if (a.rect) {
					a.points[1] = [x, y]; // [Stage F] rectangle: start + current corner
					continue;
				}
				if (a.longPressed) continue;
				if (a.pressTimer !== null && a.maxMove >= LONG_PRESS_MOVE) this.clearPress(a);
				const last = a.points[a.points.length - 1];
				if (Math.hypot(x - last[0], y - last[1]) >= 1.5) a.points.push([x, y]);
			} else {
				if (a.deferred) {
					if (a.maxMove < TAP.maxMove && now - a.downAt < TAP.maxMs) continue;
					// Clearly not a tap: start erasing from where the pen went down.
					a.deferred = false;
					this.flushPendingTap();
					a.lastX = a.downX;
					a.lastY = a.downY;
				}
				this.eraseAlong(a, a.lastX, a.lastY, x, y);
				a.lastX = x;
				a.lastY = y;
			}
		}
		if (a.kind === "draw") {
			this.armHold(a);
		}
		if (a.kind === "erase") this.showEraserCursor(a, a.lastX, a.lastY);
		this.scheduleLive();
	};

	private readonly onPointerEnd = (e: PointerEvent): void => {
		if (!this.noteEnabled) return;
		const completed = e.type === "pointerup";
		this.tapToType.trackPointerEnd(e, completed);
		const ft = this.fingerTap;
		if (ft && e.pointerId === ft.id) {
			this.fingerTap = null;
			if (
				completed &&
				performance.now() - ft.t < FINGER_TAP_MS &&
				Math.hypot(e.clientX - ft.x, e.clientY - ft.y) < FINGER_TAP_MOVE
			) {
				if (this.fingerSelects() && !this.active) {
					this.suppressUntil = performance.now() + SUPPRESS_MS;
					this.selectAtFinger(e.clientX, e.clientY);
				} else {
					this.clearSelection();
				}
			}
		}
		const a = this.active;
		if (!a || e.pointerId !== a.pointerId) return;
		// Moving the implicit (touch/pen) capture from the hit element to scrollDOM fires a
		// lostpointercapture on that element which bubbles here — that is not the end of the stroke.
		if (e.type === "lostpointercapture" && e.target !== this.view.scrollDOM) return;
		if (completed) e.preventDefault();
		if (e.type !== "lostpointercapture") e.stopPropagation();
		// A cancellation discards the preview and leaves any earlier tap pending.
		if (completed) this.active = null;
		else this.cancelActive();
		const tf = this.strokeTransform;
		this.strokeTransform = null;
		this.setWritingDim(false);
		this.geometryGuides.setSnapPreview(false);
		this.suppressUntil = performance.now() + SUPPRESS_MS;
		if (e.pointerType === "pen") this.lastPenUpAt = performance.now();
		try {
			if (this.view.scrollDOM.hasPointerCapture(e.pointerId)) this.view.scrollDOM.releasePointerCapture(e.pointerId);
		} catch {
			/* ignore */
		}
		const win = winOf(this.view);
		if (this.raf) {
			win.cancelAnimationFrame(this.raf);
			this.raf = 0;
		}
		if (!completed) return;
		if (a.kind === "vertical-space") {
			const [, y] = tf
				? this.toOverlayFast(e.clientX, e.clientY, e.pressure, tf)
				: this.toOverlay(e, this.svg.getBoundingClientRect());
			if (Number.isFinite(y)) {
				a.curY = y;
				const rawDy = y - a.splitY;
				a.maxMove = Math.max(a.maxMove, Math.abs(rawDy));
				a.dy = a.target ? clampVerticalShift(rawDy, a.target, a.minTop) : rawDy;
			}
			this.commitVerticalSpace(a);
			return;
		}
		if (a.kind === "drag") {
			this.commitDrag(a);
			return;
		}
		if (a.kind === "draw") {
			this.clearHold(a);
			this.hideSnapNodes();
			const [x, y, rawP] = tf ? this.toOverlayFast(e.clientX, e.clientY, e.pressure, tf) : this.toOverlay(e, this.svg.getBoundingClientRect());
			if (a.geometry) {
				a.maxMove = Math.max(a.maxMove, Math.hypot(x - a.downX, y - a.downY));
				this.moveGeometry(a.geometry, [x, y]);
				this.updateDrawGeometry(a);
			} else if (a.straight) {
				a.points = straightLine(a.straight, [x, y]);
			} else if (!a.snap && Number.isFinite(x) && Number.isFinite(y)) {
				// Capture the lift coordinate so fast strokes never lose their final segment between
				// the last pointermove and pointerup, reusing last contact pressure when pressure === 0.
				const finalP = e.pointerType === "pen" && e.pressure === 0 ? a.lastPressure : a.pressureSmoother.push(rawP);
				const tip = a.smoother.tip;
				if (!tip || Math.hypot(x - tip[0], y - tip[1]) > 0.5) {
					a.maxMove = Math.max(a.maxMove, Math.hypot(x - a.downX, y - a.downY));
					a.tiltSamples.push({ x, y, tilt: a.lastTilt });
					a.smoother.push(x, y, finalP, eventTime(e));
				} else if (e.pointerType === "pen" && e.pressure === 0) {
					tip[2] = a.lastPressure;
				}
			}
		}
		if (a.kind === "lasso") {
			this.clearPress(a);
			// The long-press already showed Paste; the lift itself does nothing.
			if (a.longPressed) return;
		}

		if (a.kind === "erase") this.eraserCursor.classList.add("pl-hidden");
		const now = performance.now();
		const tap: Tap = { x: a.downX, y: a.downY, downAt: a.downAt, upAt: now, maxMove: a.maxMove };
		const settings = this.host.getSettings();
		const doubleTapOn = a.pen && settings.doubleTapEraser && !(a.kind === "draw" && a.snap);
		if (doubleTapOn) this.recentInk = pruneRecentInk(this.recentInk, now);
		const pending = this.pendingTap;
		if (doubleTapOn && pending && a.pairWith === pending && isDoubleTap(pending.tap, tap, this.recentInk)) {
			// Double tap: neither tap leaves anything behind (no dots, no undo entries).
			this.pendingTap = null;
			win.clearTimeout(pending.timer);
			pending.discard();
			this.discardInput(a);
			if (settings.doubleTapAction === "eraser" || !this.host.runPencilGestureAction) {
				this.host.toggleEraser();
				const nextTool = this.host.getSettings().tool;
				this.hud.show({ icon: nextTool === "eraser" ? "eraser" : "pen-line", label: nextTool === "eraser" ? "Eraser" : "Pen" });
			} else {
				this.host.runPencilGestureAction(settings.doubleTapAction);
				if (settings.doubleTapAction === "undo") this.hud.show({ icon: "undo-2", label: "Undo" });
			}
			return;
		}
		// Stage E: a tap next to ink written in the last moments is handwriting (i-dot, full stop):
		// it is committed right away and can't start a double tap.
		if (doubleTapOn && isFirstTap(tap, this.recentInk)) {
			this.flushPendingTap();
			// Might be the first tap of a double tap: keep it on screen, commit it only if no second tap follows.
			if (a.kind === "draw") {
				this.finalizePoints(a);
				this.paintFinalStroke(a, settings);
			}
			this.pendingTap = {
				tap,
				timer: win.setTimeout(() => this.flushPendingTap(), TAP.maxGapMs + 30),
				commit: () => this.completeInput(a),
				discard: () => this.discardInput(a),
			};
			return;
		}
		this.flushPendingTap();
		this.completeInput(a);
	};

	/** Finish a (non-drag) input normally. */
	private completeInput(a: DrawInput | EraseInput | LassoInput): void {
		if (a.kind === "draw") this.finishStroke(a);
		else if (a.kind === "lasso") this.finishLasso(a);
		else {
			if (a.deferred) this.eraseAlong(a, a.downX, a.downY, a.downX, a.downY);
			if (a.precise) {
				this.flushPrecisePreview(a.precise);
				this.commitPrecise(a.precise);
			}
		}
	}

	/** Drop an input without any effect (double-tap). */
	private discardInput(a: DrawInput | EraseInput | LassoInput): void {
		if (a.kind === "draw") {
			this.clearHold(a);
			this.hideSnapNodes();
			this.clearFade();
			a.el.remove();
		} else if (a.kind === "lasso") {
			a.el.remove();
		} else if (a.precise) {
			this.cancelPrecise(a.precise);
		}
	}

	private flushPendingTap(): void {
		const p = this.pendingTap;
		if (!p) return;
		this.pendingTap = null;
		winOf(this.view).clearTimeout(p.timer);
		p.commit();
	}

	private discardPendingTap(): void {
		const p = this.pendingTap;
		if (!p) return;
		this.pendingTap = null;
		winOf(this.view).clearTimeout(p.timer);
		p.discard();
	}

	private cancelActive(): void {
		const a = this.active;
		this.active = null;
		this.strokeTransform = null;
		this.setWritingDim(false);
		this.geometryGuides.setSnapPreview(false);
		if (!a) return;
		if (a.kind === "draw") {
			this.clearHold(a);
			this.hideSnapNodes();
			this.clearFade();
			a.el.remove();
		} else if (a.kind === "lasso") {
			this.clearPress(a);
			a.el.remove();
		} else if (a.kind === "drag") {
			this.dragT = null;
			this.scheduleRender();
		} else if (a.kind === "vertical-space") {
			this.hideVerticalSpaceGuide();
			this.resetVerticalSpaceTransforms(a);
			this.scheduleRender();
		} else if (a.kind === "erase") {
			this.eraserCursor.classList.add("pl-hidden");
			if (a.precise) this.cancelPrecise(a.precise);
		}
	}

	private scheduleLive(): void {
		if (this.raf) return;
		this.raf = winOf(this.view).requestAnimationFrame(() => {
			this.raf = 0;
			const a = this.active;
			if (!a) return;
			if (a.kind === "draw") {
				if (a.geometry) this.updateDrawGeometry(a);
				if (a.snap) this.updateSnap(a);
				// [Stage C] live preview: throttle DOM layout reads for highlighter text snapping.
				let snapped: string | null = null;
				if (a.tool === "highlighter" && this.host.getSettings().highlighterSnapText !== false) {
					const now = performance.now();
					const tip = a.smoother.tip;
					const moved =
						!a.lastTextHlPos ||
						!tip ||
						Math.hypot(tip[0] - a.lastTextHlPos[0], tip[1] - a.lastTextHlPos[1]) >= 4;
					if (now - a.lastTextHlCheck >= 60 || moved) {
						a.lastTextHlCheck = now;
						a.lastTextHlPos = tip ? [tip[0], tip[1]] : null;
						a.lastTextHlPath = this.textHl.livePath(a.smoother.livePoints());
					}
					snapped = a.lastTextHlPath;
				}
				a.el.setAttribute("d", snapped ?? this.livePath(a));
				this.previewScribble(a);
			} else if (a.kind === "erase" && a.precise) {
				this.flushPrecisePreview(a.precise);
			} else if (a.kind === "lasso") {
				a.el.setAttribute("d", a.rect ? `${polylinePath(rectPolygon(a.points[0], a.points[a.points.length - 1]))} Z` : polylinePath(a.points));
			} else if (a.kind === "drag") {
				this.updateDrag(a);
			} else if (a.kind === "vertical-space") {
				this.updateVerticalSpacePreview(a);
			}
		});
	}

	/** The stroke being drawn as path input (snapped shapes keep straight segments). */
	private drawShape(a: DrawInput, tilts?: number[]): Pick<Stroke, "tool" | "size" | "style" | "points" | "shape" | "fill" | "fillColor" | "tilts"> {
		return {
			tool: a.tool,
			size: a.size,
			style: a.style,
			points: a.points,
			...(a.snap ? { shape: a.snap.spec.kind } : {}),
			...(a.fill ? { fill: a.fill } : {}),
			...(a.fillColor ? { fillColor: a.fillColor } : {}),
			...(tilts ? { tilts } : {}),
		};
	}

	/**
	 * Path of the in-progress stroke. Freehand centerlines extend a cached curve (only new filtered
	 * points are appended; the raw pen position is drawn so ink never lags)
	 * and produce exactly what `strokeToPath` will draw for the committed stroke. Other styles redraw
	 * from the filtered points + tip.
	 */
	private livePath(a: DrawInput): string {
		if (a.geometry && !a.snap) return "";
		if (a.snap || a.straight || a.finalized) return strokeToPath(this.drawShape(a), { last: true });
		const sm = a.smoother;
		if (!a.curve) {
			const pts = sm.livePoints();
			const tilts = a.hasTilt ? resampleTilts(a.tiltSamples, pts, a.style, a.tool) : undefined;
			return strokeToPath(
				{ ...this.drawShape(a, tilts), points: pts },
				{ last: false, simulatePressure: !a.hasRealPressure },
			);
		}
		// Dashed strokes thin their centerline (same rule as `centerlinePath`) so the pattern stays put.
		const minDist = isDashed(a) ? DASH_MIN_DISTANCE : 0;
		for (; a.curveFed < sm.points.length; a.curveFed++) {
			const p = sm.points[a.curveFed];
			const q = a.curveLast;
			if (q && a.curveFed > 0 && Math.hypot(p[0] - q[0], p[1] - q[1]) < minDist) continue;
			a.curve.push(p);
			a.curveLast = p;
		}
		return a.curve.path(sm.tip);
	}

	/** On lift: the final freehand points (filtered + lift point, lightly simplified). Idempotent. */
	private finalizePoints(a: DrawInput): void {
		if (a.finalized || a.snap) return;
		a.finalized = true;
		if (a.straight) return; // already the final straight line
		const off = this.host.getSettings().smoothing === "off";
		a.points = finishPoints(a.smoother.points, a.smoother.tip, isDashed(a), off ? 0 : LIFT_SIGMA);
	}

	// -------------------------------------------------------------------------------------------
	// Finishing strokes, scribble erase
	// -------------------------------------------------------------------------------------------

	/** Use the same nib and paint during the double-tap delay and after commit. */
	private paintFinalStroke(a: DrawInput, settings: PencilSettings): number[] | undefined {
		const tilts = settings.tiltShading && !a.snap ? resampleTilts(a.tiltSamples, a.points, a.style, a.tool) : undefined;
		const shape = this.drawShape(a, tilts);
		paint(a.el, { ...shape, color: a.color });
		a.el.setAttribute("d", strokeToPath(shape));
		return tilts;
	}

	private finishStroke(a: DrawInput): void {
		const path = this.path;
		if (a.geometry && !a.snap) {
			this.discardInput(a);
			return;
		}
		this.finalizePoints(a);
		if (!path || !this.store.isLoaded(path) || a.points.length === 0) {
			this.clearFade();
			a.el.remove();
			return;
		}
		if (a.snap) this.updateSnap(a);
		const settings = this.host.getSettings();
		if (a.tool === "pen" && !a.snap && settings.scribbleErase) {
			// Same tracker and same input points as the live preview (not the lift-smoothed ones):
			// erases exactly the faded strokes plus any the last few points added.
			const pts = a.smoother.points;
			const ids = a.scribble.update(pts, performance.now() - a.downAt, (box) => this.scribbleCandidates(box));
			if (ids.size > 0) {
				// The scribble itself is not kept; one undo restores everything it erased.
				this.clearFade();
				a.el.remove();
				this.store.removeStrokes(path, ids, newId());
				return;
			}
		}
		this.clearFade();
		// [Stage C] a highlighter stroke over typed text becomes a text highlight.
		const snapped =
			a.tool === "highlighter" && settings.highlighterSnapText !== false
				? this.textHl.snapStroke(a.points, { color: a.color, size: a.size })
				: null;
		if (snapped) {
			a.el.setAttribute("d", snapped.d);
			this.pendingLive.push(a.el);
			if (this.geo) this.store.setContentWidth(path, Math.round(this.geo.width));
			this.store.addStroke(path, snapped.stroke);
			this.scheduleRender();
			return;
		}
		if (!a.snap && a.tool === "pen" && !settings.mathMode && settings.shapeFill !== "none") {
			const loop = closedFreehand(a.points);
			if (loop) {
				a.points = loop;
				a.fill = settings.shapeFill;
				a.fillColor = settings.shapeFillColor ?? undefined;
			}
		}
		// Show the final shape until the next render replaces it with the stored stroke.
		const tilts = this.paintFinalStroke(a, settings);
		const box = bbox(a.points);
		this.pendingLive.push(a.el);
		const { anchor, pos, top } = this.anchorFor(a.points);
		const stroke: Stroke = {
			id: newId(),
			tool: a.tool,
			color: a.color,
			size: a.size,
			...(a.style ? { style: a.style } : {}),
			anchor,
			points: a.points.map((p): Point => [p[0], p[1] - top, p[2]]),
			...(tilts ? { tilts } : {}),
			...(a.snap ? { shape: a.snap.spec.kind } : {}),
			...(a.fill ? { fill: a.fill } : {}),
			...(a.fillColor ? { fillColor: a.fillColor } : {}),
			pos,
		};
		// [Stage H] over typed text: follow the character under it (or the stroke just drawn).
		if (box) {
			this.charA.anchorUnit([stroke], box, true);
			this.charA.drawn(stroke, box);
		}
		if (this.geo) this.store.setContentWidth(path, Math.round(this.geo.width));
		this.store.addStroke(path, stroke);
		if (a.snap && a.preSnapPoints && a.preSnapPoints.length > 0 && !a.geometry) {
			const rawPts = a.preSnapPoints;
			const loop = a.fill ? closedFreehand(rawPts) : null;
			const original = loop ?? rawPts;
			const rawTilts = settings.tiltShading ? resampleTilts(a.tiltSamples, original, a.style, a.tool) : undefined;
			const snapKind = a.snap.spec;
			const strokeId = stroke.id;
			this.hud.show({
				icon: "shapes",
				label: shapeLabel(snapKind),
				actionLabel: "Keep hand-drawn",
				durationMs: 3200,
				onAction: () => {
					if (this.destroyed || this.path !== path || !this.store.isLoaded(path)) return;
					const rawStroke = this.anchoredStroke(
						{
							tool: a.tool, color: a.color, size: a.size, style: a.style, tilts: rawTilts,
							...(loop ? { fill: a.fill, fillColor: a.fillColor } : {}),
						},
						original,
					);
					this.store.replaceStrokes(path, [strokeId], [rawStroke]);
				},
			});
		}
		if (a.tool === "pen" && !a.snap && settings.mathMode) {
			this.formulaBar.recordPenStroke(stroke.id);
		}
		if (box) {
			const now = performance.now();
			this.recentInk = pruneRecentInk(this.recentInk, now);
			this.recentInk.push({ box, at: now });
		}
		this.scheduleRender();
	}

	/** Rendered strokes near a scribble, in overlay coordinates. */
	private scribbleCandidates(box: BBox): (ScribbleTarget & { el: SVGPathElement })[] {
		const out: (ScribbleTarget & { el: SVGPathElement })[] = [];
		for (const [s, r] of this.rendered) {
			const b = shapeOf(s).box;
			if (b.maxX + r.x < box.minX || b.minX + r.x > box.maxX || b.maxY + r.top < box.minY || b.minY + r.top > box.maxY) continue;
			out.push({ id: s.id, size: s.size, el: r.el, points: s.points.map((p) => [p[0] + r.x, p[1] + r.top]) });
		}
		return out;
	}

	/** While scribbling: fade the strokes that would be erased (throttled; commit happens on lift). */
	private previewScribble(a: DrawInput): void {
		const s = this.host.getSettings();
		if (a.tool !== "pen" || a.snap || !s.scribbleErase) return;
		const now = performance.now();
		if (now - a.lastScribbleCheck < SCRIBBLE_PREVIEW_MS) return;
		a.lastScribbleCheck = now;
		const ids = a.scribble.update(a.points, now - a.downAt, (box) => this.scribbleCandidates(box));
		a.el.classList.toggle("pl-scribble-live", ids.size > 0 || a.scribble.engaged);
		this.clearFade();
		if (ids.size === 0) return;
		for (const [s, r] of this.rendered) {
			if (!ids.has(s.id)) continue;
			r.el.classList.add("pl-fade");
			this.faded.push(r.el);
		}
	}

	private clearFade(): void {
		for (const el of this.faded) el.classList.remove("pl-fade");
		this.faded = [];
	}

	/**
	 * Eraser segment (x1, y1) → (x2, y2). Whole-stroke mode removes every rendered stroke it touches
	 * (one undo step per drag via the batch id); precise mode cuts the touched strokes (committed on lift).
	 */
	private eraseAlong(a: EraseInput, x1: number, y1: number, x2: number, y2: number): void {
		if (!this.path) return;
		if (a.precise) {
			this.erasePrecise(a, x1, y1, x2, y2);
			return;
		}
		const ids: string[] = [];
		for (const [s, r] of this.rendered) {
			if (!erasable(s.tool, a.highlighterOnly)) continue;
			const hit = s.text
				? this.textHl.hitSegment(s, x1, y1, x2, y2, STROKE_ERASER_RADIUS) // [Stage C] against its rects
				: hitTestStrokeSegment(s, x1, y1, x2, y2, STROKE_ERASER_RADIUS, r.x, r.top, shapeOf(s).box);
			if (hit) ids.push(s.id);
		}
		if (ids.length > 0) this.store.removeStrokes(this.path, ids, a.batchId);
	}

	private isErasingPrecisely(s: Stroke): boolean {
		const a = this.active;
		return a?.kind === "erase" && !!a.precise?.pieces.has(s);
	}

	/** Precise eraser: split the touched strokes' current pieces; batch DOM updates per rAF. */
	private erasePrecise(a: EraseInput, x1: number, y1: number, x2: number, y2: number): void {
		const pe = a.precise!;
		const seg = [x1, y1, x2, y2] as const;
		for (const [s, r] of this.rendered) {
			if (!erasable(s.tool, a.highlighterOnly)) continue;
			const reach = pe.radius + s.size / 2;
			let cur = pe.pieces.get(s);
			if (s.text) {
				// [Stage C] text highlights aren't cut: touching their rects erases the whole highlight.
				if (!cur && this.textHl.hitSegment(s, x1, y1, x2, y2, pe.radius)) {
					pe.pieces.set(s, []);
					r.el.classList.add("pl-hidden");
				}
				continue;
			}
			if (!cur) {
				const b = shapeOf(s).box;
				if (
					Math.max(x1, x2) < b.minX + r.x - reach ||
					Math.min(x1, x2) > b.maxX + r.x + reach ||
					Math.max(y1, y2) < b.minY + r.top - reach ||
					Math.min(y1, y2) > b.maxY + r.top + reach
				) {
					continue;
				}
				cur = [s.points.map((q): Point => [q[0] + r.x, q[1] + r.top, q[2]])];
			}
			const next = erasePieces(cur, seg, reach);
			if (!next) continue;
			pe.pieces.set(s, next);
			r.el.classList.add("pl-hidden");
			pe.dirty.add(s);
		}
	}

	private flushPrecisePreview(pe: PreciseErase): void {
		if (pe.dirty.size === 0) return;
		const svgDoc = docOf(this.view);
		for (const s of pe.dirty) {
			const next = pe.pieces.get(s) ?? [];
			for (const el of pe.els.get(s) ?? []) el.remove();
			const group = s.tool === "highlighter" ? this.gHlLive : this.gPenLive;
			const els = next.map((pts) => {
				const el = svgEl(svgDoc, "path");
				paint(el, { ...s, fill: undefined, points: pts });
				el.setAttribute("d", strokeToPath({ tool: s.tool, size: s.size, style: s.style, points: pts, ...(s.shape ? { shape: "polyline" as const } : {}) }));
				group.appendChild(el);
				return el;
			});
			pe.els.set(s, els);
		}
		pe.dirty.clear();
	}

	/** Lift: replace every cut stroke by its pieces (new ids, re-anchored) as ONE undoable op. */
	private commitPrecise(pe: PreciseErase): void {
		const path = this.path;
		const live = [...pe.els.values()].flat();
		if (pe.pieces.size === 0 || !path || !this.store.isLoaded(path)) {
			this.cancelPrecise(pe);
			return;
		}
		const ink = this.store.get(path);
		const order = new Map((ink?.strokes ?? []).map((s, i) => [s, i] as const));
		const cut = [...pe.pieces.keys()].filter((s) => order.has(s)).sort((p, q) => order.get(p)! - order.get(q)!);
		const next: Stroke[] = [];
		for (const s of cut) {
			const from = this.place(s);
			const origSamples = s.tilts
				? s.points.map((p, i) => ({ x: p[0] + from[0], y: p[1] + from[1], tilt: s.tilts![i] ?? 0 }))
				: null;
			for (const pts of pe.pieces.get(s)!) {
				const tilts = origSamples ? resampleTilts(origSamples, pts, s.style, s.tool) : undefined;
				const piece = this.anchoredStroke(
					// Pieces of a snapped shape keep straight segments (rendered as a polyline).
					{ tool: s.tool, color: s.color, size: s.size, style: s.style, shape: s.shape ? "polyline" : undefined, tilts },
					pts,
				);
				this.charA.inherit(s, from, piece, [0, this.lineTop(piece)]); // [Stage H] pieces follow its character
				next.push(piece);
			}
		}
		// Originals reappear if they're still on the canvas (e.g. a sync removed them meanwhile, then nothing changes).
		for (const s of pe.pieces.keys()) {
			const r = this.rendered.get(s);
			if (r) r.el.classList.remove("pl-hidden");
		}
		pe.pieces.clear();
		pe.els.clear();
		pe.dirty.clear();
		if (cut.length > 0) {
			this.store.replaceStrokes(
				path,
				cut.map((s) => s.id),
				next,
			);
		}
		// Swap the live pieces for the stored strokes on the next render (no blank frame).
		this.pendingLive.push(...live);
		this.scheduleRender();
	}

	/** Abort a precise erase: originals back, live pieces gone. */
	private cancelPrecise(pe: PreciseErase): void {
		for (const s of pe.pieces.keys()) {
			const r = this.rendered.get(s);
			if (r) r.el.classList.remove("pl-hidden");
		}
		for (const els of pe.els.values()) for (const el of els) el.remove();
		pe.pieces.clear();
		pe.els.clear();
		pe.dirty.clear();
	}

	private showEraserCursor(a: EraseInput, x: number, y: number): void {
		const c = this.eraserCursor;
		c.setAttribute("cx", String(x));
		c.setAttribute("cy", String(y));
		c.setAttribute("r", String(a.precise ? a.precise.radius : STROKE_ERASER_RADIUS));
		c.classList.remove("pl-hidden");
	}

	// -------------------------------------------------------------------------------------------
	// Snap to shape (draw and hold)
	// -------------------------------------------------------------------------------------------

	/** (Re)start the hold timer for a pen stroke unless one is running or the stroke snapped. */
	private armHold(a: DrawInput): void {
		const s = this.host.getSettings();
		if (a.tool !== "pen" || !s.shapeSnap || a.geometry || a.snap || a.holdTimer !== null || a.holdTried) return;
		const win = winOf(this.view);
		const elapsed = performance.now() - a.lastMoveAt;
		const wait = Math.max(10, s.shapeHoldMs - elapsed);
		a.holdTimer = win.setTimeout(() => this.onHold(a), wait);
		if (a.holdVisualTimer === null && a.points.length >= 2 && a.maxMove >= 8) {
			const visualWait = Math.max(20, Math.round(s.shapeHoldMs * 0.35) - elapsed);
			a.holdVisualTimer = win.setTimeout(() => {
				a.holdVisualTimer = null;
				if (this.active !== a || a.snap || a.holdTried) return;
				if (performance.now() - a.lastMoveAt < s.shapeHoldMs * 0.3) return;
				this.showHoldRing(a.holdX, a.holdY);
			}, visualWait);
		}
	}

	private showHoldRing(x: number, y: number): void {
		const sx = this.strokeTransform?.sx ?? this.effectiveScaleX();
		this.holdRing.setAttribute("cx", String(x));
		this.holdRing.setAttribute("cy", String(y));
		this.holdRing.setAttribute("r", String(11 / Math.max(0.5, sx)));
		this.holdRing.classList.remove("pl-hidden");
	}

	private hideHoldRing(): void {
		this.holdRing.classList.add("pl-hidden");
	}

	private showSnapNodes(spec: ShapeSpec): void {
		const doc = docOf(this.view);
		if (typeof doc.createElementNS !== "function") return;
		const sx = Math.max(0.5, this.strokeTransform?.sx ?? this.effectiveScaleX());
		const r = 4 / sx;
		const pts: XY[] = [];
		if (spec.kind === "line" || spec.kind === "arrow") pts.push(spec.a, spec.b);
		else if ("vertices" in spec) pts.push(...spec.vertices);
		else if ("cx" in spec && "cy" in spec) pts.push([spec.cx, spec.cy]);
		this.snapNodes.replaceChildren(
			...pts.map(([x, y]) => {
				const c = svgEl(doc, "circle", "pl-snap-node");
				c.setAttribute("cx", String(x));
				c.setAttribute("cy", String(y));
				c.setAttribute("r", String(r));
				return c;
			}),
		);
		this.snapNodes.classList.remove("pl-hidden");
	}

	private hideSnapNodes(): void {
		this.snapNodes.classList.add("pl-hidden");
		this.snapNodes.replaceChildren();
	}

	private moveGeometry(geometry: DrawGeometry, point: XY): void {
		if (geometry.kind === "compass") moveCompass(geometry.drag, point);
		else geometry.end = point;
	}

	private paintShape(a: DrawInput, spec: ShapeSpec): void {
		const settings = this.host.getSettings();
		a.fill = canFillShape(spec.kind) && settings.shapeFill !== "none" ? settings.shapeFill : undefined;
		a.fillColor = a.fill ? settings.shapeFillColor ?? undefined : undefined;
		a.hasTilt = false;
		paint(a.el, { ...this.drawShape(a), color: a.color });
	}

	private updateDrawGeometry(a: DrawInput): void {
		const geometry = a.geometry;
		const minDrag = 2;
		if (!geometry || a.maxMove < minDrag) return;
		let spec: ShapeSpec | null = null;
		let lenPx = 0;
		if (geometry.kind === "compass") {
			spec = compassShape(geometry.drag, minDrag);
			if (spec && spec.kind === "arc") lenPx = Math.abs(spec.sweep) * spec.r;
		} else if (geometry.end) {
			const end = geometry.edge ? projectToInfiniteEdge(geometry.end, geometry.edge) : geometry.end;
			lenPx = Math.hypot(end[0] - geometry.start[0], end[1] - geometry.start[1]);
			if (lenPx >= minDrag) spec = draggedShape(geometry.shape, geometry.start, end);
		}
		if (!spec) {
			a.snap = null;
			return;
		}
		if ((geometry.kind === "compass" || (geometry.kind === "shape" && geometry.edge)) && lenPx >= minDrag) {
			this.geometryGuides.setSnapPreview(true, lenPx / PX_PER_CM);
		}
		const previous = a.snap?.spec.kind;
		a.snap = { spec0: spec, spec, p0: [a.downX, a.downY], pen: null };
		a.points = shapeToPoints(spec).map(([px, py]): Point => [px, py, 0.5]);
		if (previous !== spec.kind) this.paintShape(a, spec);
	}

	private clearHold(a: DrawInput): void {
		const win = winOf(this.view);
		if (a.holdTimer !== null) win.clearTimeout(a.holdTimer);
		a.holdTimer = null;
		if (a.holdVisualTimer !== null) win.clearTimeout(a.holdVisualTimer);
		a.holdVisualTimer = null;
		this.hideHoldRing();
	}

	private onHold(a: DrawInput): void {
		a.holdTimer = null;
		this.hideHoldRing();
		if (this.active !== a || a.snap) return;
		const holdMs = this.host.getSettings().shapeHoldMs;
		if (performance.now() - a.lastMoveAt < holdMs - 15) {
			this.armHold(a); // moved meanwhile: wait for the remainder
			return;
		}
		a.holdTried = true;
		// Runs once per still period, not per pointermove.
		const spec = recognizeShape(a.points);
		if (!spec) return;
		this.clearFade();
		a.preSnapPoints = a.points.map((p): Point => [p[0], p[1], p[2]]);
		a.snap = { spec0: spec, spec, p0: [a.holdX, a.holdY], pen: null };
		a.points = shapeToPoints(spec).map((p): Point => [p[0], p[1], 0.5]);
		this.paintShape(a, spec);
		a.el.classList.add("pl-snap-flash");
		winOf(this.view).setTimeout(() => a.el.classList.remove("pl-snap-flash"), 360);
		this.showSnapNodes(spec);
		this.scheduleLive();
	}

	/** Pen moved after the snap: reshape (line end follows; shapes scale from the opposite corner). */
	private updateSnap(a: DrawInput): void {
		const snap = a.snap;
		if (!snap || !snap.pen) return;
		snap.spec = adjustShape(snap.spec0, snap.p0, snap.pen);
		snap.pen = null;
		a.points = shapeToPoints(snap.spec).map((p): Point => [p[0], p[1], 0.5]);
		this.showSnapNodes(snap.spec);
	}

	// -------------------------------------------------------------------------------------------
	// Lasso selection
	// -------------------------------------------------------------------------------------------

	private finishLasso(a: LassoInput): void {
		a.el.remove();
		const ink = this.path ? this.store.get(this.path) : undefined;
		// [Stage H] Select tool: a click on empty space leaves Select and puts the text cursor there.
		if (a.desk && deskRegionRelease(a.maxMove) === "exit-to-text") {
			this.exitSelectToText(a.downX, a.downY);
			return;
		}
		const tap = a.desk ? a.maxMove < CLICK_MOVE : a.points.length < 3 || a.maxMove < 8;
		if (!ink || tap) {
			// A tap: dismisses a selection or an open menu; on empty space it offers Paste.
			this.clearSelection();
			// [Stage F] a mouse click only deselects (Paste: right-click or Cmd+V).
			if (!a.desk && !a.hadSelection && !a.menuWasOpen && this.host.clipboard) this.selMenu.showPaste([a.downX, a.downY]);
			return;
		}
		// [Stage F] rectangle drag: the rectangle is the loop (same touch rule).
		const loop = a.rect ? rectPolygon(a.points[0], a.points[a.points.length - 1]) : a.points;
		// Stage E filter (pen / highlighter / both), applied before the selection rule.
		const filter = this.host.getSettings().lassoFilter;
		const candidates = filter === "both" ? ink.strokes : ink.strokes.filter((s) => lassoSelects(s.tool, filter));
		// [Stage C] text highlights take part through proxies whose points sample their rects.
		const topOf = (s: Stroke) => this.place(s)[1];
		const leftOf = (s: Stroke) => (s.char ? this.place(s)[0] : 0); // [Stage H]
		const sel = this.textHl.originals(selectInLasso(this.textHl.lassoProxies(candidates, topOf), loop, topOf, leftOf));
		if (sel.length === 0) {
			this.clearSelection();
			return;
		}
		this.setSelection(sel);
		this.selMenu.showSelection();
		if (a.desk) this.host.deskSelectionMade(this);
	}

	/** Pen held still at the start of a lasso: cancel the loop and offer Paste. */
	private onLongPress(a: LassoInput): void {
		a.pressTimer = null;
		if (this.active !== a || a.maxMove >= LONG_PRESS_MOVE || !this.host.clipboard) return;
		a.longPressed = true;
		a.el.remove();
		this.selMenu.showPaste([a.downX, a.downY]);
	}

	private clearPress(a: LassoInput): void {
		if (a.pressTimer !== null) winOf(this.view).clearTimeout(a.pressTimer);
		a.pressTimer = null;
	}

	private setSelection(strokes: Stroke[]): void {
		this.selection = strokes;
		this.dragT = null;
		this.scheduleRender();
		this.host.inkSelectionChanged(); // [Stage F]
	}

	clearSelection(): void {
		if (this.selMenu.kind === "selection") this.selMenu.close();
		if (!this.selection && !this.dragT) return;
		this.selection = null;
		this.dragT = null;
		if (this.active?.kind === "drag") this.active = null;
		this.scheduleRender();
		this.host.inkSelectionChanged(); // [Stage F]
	}

	/** After any store change: keep only selected strokes that are still on the canvas. */
	private validateSelection(): void {
		if (!this.selection) return;
		const ink = this.path ? this.store.get(this.path) : undefined;
		const onCanvas = new Set(ink?.strokes ?? []);
		const kept = this.selection.filter((s) => onCanvas.has(s));
		if (kept.length === 0) this.clearSelection();
		else if (kept.length !== this.selection.length) this.selection = kept;
	}

	/** Selected strokes in z-order (as on the canvas). */
	private orderedSelection(): Stroke[] {
		const sel = this.selection ?? [];
		const ink = this.path ? this.store.get(this.path) : undefined;
		if (!ink) return [...sel];
		const order = new Map(ink.strokes.map((s, i) => [s, i] as const));
		return [...sel].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
	}

	/** Untransformed overlay bbox of the selection (strokes padded by their width). */
	private selectionBox(): BBox | null {
		if (!this.selection || this.selection.length === 0) return null;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const s of this.selection) {
			const r = this.rendered.get(s);
			const [x, top] = r ? [r.x, r.top] : this.place(s); // [Stage H] x: character-anchored shift
			const b = this.textHl.localBox(s, top) ?? shapeOf(s).box; // [Stage C]
			minX = Math.min(minX, b.minX + x);
			maxX = Math.max(maxX, b.maxX + x);
			minY = Math.min(minY, b.minY + top);
			maxY = Math.max(maxY, b.maxY + top);
		}
		return { minX: minX - SEL_PAD, minY: minY - SEL_PAD, maxX: maxX + SEL_PAD, maxY: maxY + SEL_PAD };
	}

	private hitSel(x: number, y: number): ProSelectionHit {
		const b = this.selectionBox();
		if (!b) return null;
		const sx = Math.max(0.5, this.effectiveScaleX());
		return hitSelectionPro(b, x, y, HANDLE_HIT / sx, ROT_STEM_LEN / sx, 4 / sx);
	}

	private startDrag(pointerId: number, hit: Exclude<ProSelectionHit, null>, x: number, y: number): void {
		const b = this.selectionBox();
		if (!b) return;
		const sx = Math.max(0.5, this.effectiveScaleX());
		if (hit === "rotate") {
			const cx = (b.minX + b.maxX) / 2;
			const cy = (b.minY + b.maxY) / 2;
			this.active = {
				kind: "drag",
				pointerId,
				mode: "rotate",
				start: [x, y],
				cur: [x, y],
				origin: [cx, cy],
				handle: rotateHandlePoint(b, ROT_STEM_LEN / sx),
				rotDeg: 0,
				maxMove: 0,
			};
		} else if (hit === "inside") {
			this.active = {
				kind: "drag",
				pointerId,
				mode: "move",
				start: [x, y],
				cur: [x, y],
				origin: [b.minX, b.minY],
				handle: [b.maxX, b.maxY],
				maxMove: 0,
			};
		} else {
			this.active = {
				kind: "drag",
				pointerId,
				mode: "scale",
				corner: hit,
				start: [x, y],
				cur: [x, y],
				origin: oppositeCorner(b, hit),
				handle: cornerPoint(b, hit),
				maxMove: 0,
			};
		}
		this.dragT = { ...IDENTITY };
		this.renderSelection();
	}

	private dragTransform(a: DragInput): SelectionTransform {
		if (a.mode === "move") return { dx: a.cur[0] - a.start[0], dy: a.cur[1] - a.start[1], scale: 1, ox: 0, oy: 0 };
		if (a.mode === "rotate") {
			const rot = handleRotation(a.origin, a.start, a.cur);
			a.rotDeg = rot.deg;
			return { dx: 0, dy: 0, scale: 1, ox: a.origin[0], oy: a.origin[1], rot: rot.angle };
		}
		// The corner handle follows the pointer (keeping the grab offset).
		const target: XY = [a.cur[0] + a.handle[0] - a.start[0], a.cur[1] + a.handle[1] - a.start[1]];
		return { dx: 0, dy: 0, scale: handleScale(a.origin, a.handle, target), ox: a.origin[0], oy: a.origin[1] };
	}

	/** Per frame while dragging: only transforms of the selected elements + the selection box. */
	private updateDrag(a: DragInput): void {
		if (!this.selection) return;
		this.dragT = a.maxMove < SEL_TAP_MOVE ? { ...IDENTITY } : this.dragTransform(a);
		const prefix = svgTransform(this.dragT);
		for (const s of this.selection) {
			const r = this.rendered.get(s);
			if (!r) continue;
			const tf = `${prefix}translate(${r.x} ${r.top})`;
			if (r.tf !== tf) {
				r.tf = tf;
				r.el.setAttribute("transform", tf);
			}
		}
		this.renderSelection();
	}

	private commitDrag(a: DragInput): void {
		if (a.maxMove < SEL_TAP_MOVE) {
			// A tap on the selection (pen or finger) just keeps the menu (it is always shown).
			this.dragT = null;
			this.scheduleRender();
			return;
		}
		// The menu was hidden while dragging; the next render shows it again, re-placed.
		const t = this.selection ? this.dragTransform(a) : null;
		this.dragT = null;
		if (!t || isIdentity(t) || !this.selection || !this.path) {
			this.scheduleRender();
			return;
		}
		// [Stage C] a moved/scaled text highlight detaches from the text: freehand capsules per row.
		const parts = this.textHl.asFreehand(this.selection, (s) => this.lineTop(s));
		const moved = this.groupCopies(parts, t);
		this.anchorGroup(moved); // [Stage H] the moved group follows ONE character if it qualifies
		this.replaceSelection(moved);
	}

	/** Overlay points of `s` transformed by `t` (or as shown, when `t` is null). */
	private overlayPoints(s: Stroke, t: SelectionTransform | null): Point[] {
		const [x, top] = this.place(s); // [Stage H] x ≠ 0 for shifted character-anchored ink
		return t ? transformPoints(s.points, top, t, x) : s.points.map((p): Point => [p[0] + x, p[1] + top, p[2]]);
	}

	private copyProps(s: Stroke, t: SelectionTransform | null, patch: Partial<Stroke> = {}): Pick<Stroke, "tool" | "color" | "size" | "style" | "shape" | "fill" | "fillColor" | "tilts"> {
		return {
			tool: s.tool,
			color: s.color,
			size: t ? scaledSize(s.size, t) : s.size,
			...(s.style ? { style: s.style } : {}),
			...(s.shape ? { shape: s.shape } : {}),
			...(s.fill ? { fill: s.fill } : {}),
			...(s.fillColor ? { fillColor: s.fillColor } : {}),
			...(s.tilts ? { tilts: s.tilts.slice() } : {}),
			...patch,
		};
	}

	/**
	 * A copy of `s` with a new id, transformed in overlay space (or not, when `t` is null), with
	 * `patch` applied, re-anchored to the line under its new top.
	 */
	private transformedCopy(s: Stroke, t: SelectionTransform | null, patch: Partial<Stroke> = {}): Stroke {
		return this.anchoredStroke(this.copyProps(s, t, patch), this.overlayPoints(s, t));
	}

	/** Transformed copies of a group (lasso move/scale, duplicate). */
	private groupCopies(strokes: readonly Stroke[], t: SelectionTransform): Stroke[] {
		return strokes.map((s) => this.transformedCopy(s, t));
	}

	/** A new stroke (new id) from overlay-space points, anchored to the line under its top. */
	private anchoredStroke(props: Pick<Stroke, "tool" | "color" | "size" | "style" | "shape" | "fill" | "fillColor" | "tilts">, pts: readonly Point[]): Stroke {
		const { anchor, pos, top } = this.anchorFor(pts);
		return {
			id: newId(),
			tool: props.tool,
			color: props.color,
			size: props.size,
			...(props.style ? { style: props.style } : {}),
			...(props.shape ? { shape: props.shape } : {}),
			...(props.fill ? { fill: props.fill } : {}),
			...(props.fillColor ? { fillColor: props.fillColor } : {}),
			...(props.tilts ? { tilts: props.tilts } : {}),
			anchor,
			points: pts.map((p): Point => [p[0], p[1] - top, p[2]]),
			pos,
		};
	}

	/**
	 * Replace the selected strokes (all, or those in `only`) with `next` as ONE undoable op; the
	 * selection becomes the new strokes (plus untouched selected ones).
	 */
	private replaceSelection(next: Stroke[], only?: Stroke[]): void {
		const path = this.path;
		const sel = this.selection;
		if (!path || !sel) return;
		const replaced = only ?? sel;
		const keep = sel.filter((s) => !replaced.includes(s));
		// Set first: the store's change event validates the selection against the canvas.
		this.selection = [...keep, ...next];
		this.store.replaceStrokes(
			path,
			replaced.map((s) => s.id),
			next,
		);
		this.scheduleRender();
	}

	// -------------------------------------------------------------------------------------------
	// Selection actions (context menu)
	// -------------------------------------------------------------------------------------------

	private deleteSelection(): void {
		const sel = this.selection;
		if (!sel || !this.path) return;
		this.clearSelection();
		this.store.removeStrokes(
			this.path,
			sel.map((s) => s.id),
		);
	}

	private duplicateSelection(): void {
		const path = this.path;
		if (!this.selection || !path || !this.store.isLoaded(path)) return;
		const t: SelectionTransform = { dx: DUPLICATE_OFFSET, dy: DUPLICATE_OFFSET, scale: 1, ox: 0, oy: 0 };
		const topOf = (s: Stroke) => this.lineTop(s);
		const copies = this.groupCopies(this.textHl.asFreehand(this.orderedSelection(), topOf), t); // [Stage C]
		this.anchorGroup(copies); // [Stage H]
		this.selection = copies;
		this.store.replaceStrokes(path, [], copies);
		this.scheduleRender();
		this.host.inkSelectionChanged(); // [Stage F]
	}

	/**
	 * Copy the selection to the plugin clipboard (works across notes) and, best effort, a PNG of
	 * it to the system clipboard. Must run inside the tap (Safari's clipboard gesture rule).
	 */
	private copySelection(): boolean {
		const box = this.selectionBox();
		const topOf = (s: Stroke) => this.lineTop(s);
		const items = this.textHl
			.asFreehand(this.orderedSelection(), topOf) // [Stage C]
			.map((s): RenderStroke => {
				const [x, top] = this.place(s); // [Stage H]
				return { stroke: this.shiftedX(s, x), top };
			});
		const clip = makeClip(items);
		if (!clip || !box) return false;
		this.host.clipboard = clip;
		try {
			const region = rectFromBox(box);
			const look = this.lookAndFeel();
			const canvas = renderInkCanvas({ strokes: () => items, background: look.background, paint: look.paint }, region, CLIPBOARD_PNG_SCALE);
			const png = new Promise<Blob>((resolve, reject) =>
				canvas.toBlob((b) => {
					freeCanvas(canvas);
					if (b) resolve(b);
					else reject(new Error("toBlob failed"));
				}, "image/png"),
			);
			void copyPngToClipboard(png);
		} catch (err) {
			console.warn("[ink-pages] PNG for the system clipboard failed", err);
		}
		return true;
	}

	private cutSelection(): void {
		if (this.copySelection()) this.deleteSelection();
	}

	/** Paste the plugin clipboard centered at `at` (overlay space) as one undoable op; selects it. */
	private paste(at: XY): void {
		const clip = this.host.clipboard;
		const path = this.path;
		this.selMenu.close();
		if (!clip || !path || !this.store.isLoaded(path) || clip.strokes.length === 0) return;
		const origin = pasteOrigin(clip, at, this.geo?.width ?? 0);
		const placed = placeClip(clip, origin);
		const strokes = placed.map(({ stroke, points }) => this.anchoredStroke(stroke, points));
		this.anchorGroup(strokes); // [Stage H]
		if (this.geo) this.store.setContentWidth(path, Math.round(this.geo.width));
		this.selection = strokes;
		this.store.replaceStrokes(path, [], strokes);
		this.scheduleRender();
		this.host.inkSelectionChanged(); // [Stage F]
	}

	/** Recolor: pens get pen colors; a highlighter-only selection gets highlighter colors. */
	private recolorSelection(color: string): void {
		const sel = this.selection;
		if (!sel) return;
		const tool = this.colorTool();
		const targets = sel.filter((s) => s.tool === tool && s.color !== color);
		if (targets.length === 0) return;
		this.replaceSelection(
			// [Stage C] recolored text highlights stay text highlights.
			targets.map((s) => this.textHl.recolor(s, color) ?? this.recolored(s, color)),
			targets,
		);
	}

	/** A recolored copy (new id) in place; [Stage H] it keeps following its character. */
	private recolored(s: Stroke, color: string): Stroke {
		const copy = this.transformedCopy(s, null, { color });
		this.charA.inherit(s, this.place(s), copy, [0, this.lineTop(copy)]);
		return copy;
	}

	private colorTool(): Tool {
		return this.selection?.some((s) => s.tool === "pen") ? "pen" : "highlighter";
	}

	/** Theme colors for rasterizing ink (resolved now, from the editor's CSS variables). */
	private lookAndFeel(): { background: string; paint: { ink: string; multiplyHighlighter: boolean; dark: boolean } } {
		const doc = docOf(this.view);
		const probe = this.view.scrollDOM.createDiv({ cls: "pl-color-probe" });
		const cs = computedStyleOf(probe, doc);
		const ink = cs.color || "#000";
		let background = cs.backgroundColor;
		probe.remove();
		const dark = doc.body.classList.contains("theme-dark");
		if (!background || background === "transparent" || background === "rgba(0, 0, 0, 0)") {
			background = dark ? "#1e1e1e" : "#ffffff";
		}
		return { background, paint: { ink, multiplyHighlighter: doc.body.classList.contains("theme-light"), dark } };
	}

	/** Open the screenshot modal for the current selection. */
	private screenshotSelection(): void {
		const box = this.selectionBox();
		const path = this.path;
		const geo = this.geo;
		if (!box || !path || !geo) return;
		const sd = this.view.scrollDOM;
		const sel = rectFromBox(box);
		const limits = { x: -geo.left, y: 0, w: Math.max(sd.scrollWidth, geo.left + geo.width), h: Math.max(geo.height, box.maxY) };
		const stage = stageRect(sel, { x: 0, w: geo.width }, limits);
		const look = this.lookAndFeel();
		const view = this.view;
		const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
		this.host.openScreenshot({
			notePath: path,
			noteBasename: name,
			selection: sel,
			stage,
			background: look.background,
			paint: look.paint,
			strokes: (r) => {
				const ink = this.path === path ? this.store.get(path) : undefined;
				const out: RenderStroke[] = [];
				const topOf = (s: Stroke) => this.lineTop(s);
				for (const s of this.textHl.asFreehand(ink?.strokes ?? [], topOf)) { // [Stage C]
					const [x, top] = this.place(s); // [Stage H]
					const b = shapeOf(s).box;
					if (b.maxX + x < r.x || b.minX + x > r.x + r.w || b.maxY + top < r.y || b.minY + top > r.y + r.h) continue;
					out.push({ stroke: this.shiftedX(s, x), top });
				}
				return out;
			},
			rasterizeText: (r, scale) => rasterizeEditorText(view, r, scale),
			insertAtCursor: (text) => {
				if (this.destroyed || this.path !== path) return false;
				const st = view.state;
				const head = st.selection.main.head;
				const line = st.doc.lineAt(head);
				const ins = embedInsertion(st.doc.sliceString(line.from, head), st.doc.sliceString(head, line.to), text);
				// No focus() and no scrollIntoView: the caret just ends up after the embed.
				view.dispatch({ changes: { from: head, insert: ins }, selection: { anchor: head + ins.length }, userEvent: "input" });
				return true;
			},
		});
	}

	// -------------------------------------------------------------------------------------------
	// [Stage F] Desktop Select tool (mouse) + keyboard actions
	// -------------------------------------------------------------------------------------------

	/** A mouse press handled by the desktop Select tool (active, ink shown, primary/secondary button). */
	private isDeskSelectPointer(e: PointerEvent): boolean {
		if (e.pointerType !== "mouse" || (e.button !== 0 && e.button !== 2)) return false;
		if (this.host.deskSelect() === null || !this.host.getSettings().inkVisible) return false;
		// The scroller's own scrollbar keeps working.
		const sd = this.view.scrollDOM;
		const r = sd.getBoundingClientRect();
		return e.clientX - r.left < sd.clientWidth && e.clientY - r.top < sd.clientHeight;
	}

	/**
	 * Select tool press: on the selection → move/scale it; on a stroke → select it (and drag it if
	 * the mouse moves); elsewhere → rectangle / freeform lasso. Never reaches the editor: no caret
	 * move, no text selection. Right-click on empty space offers Paste (ink clipboard non-empty).
	 */
	private onDeskSelectDown(e: PointerEvent): void {
		if (this.active || !this.path || !this.store.isLoaded(this.path)) return;
		this.applyGeometry(this.readGeometry(this.view));
		const [x, y] = this.toOverlay(e, this.svg.getBoundingClientRect());
		const hit = this.selection ? this.hitSel(x, y) : null;
		// Right-click only distinguishes the selection from everything else (no stroke hit-test).
		const stroke = !hit && e.button === 0 ? this.strokeAt(x, y) : null;
		const target: DeskTarget = hit && hit !== "inside" ? "handle" : hit ? "selection" : stroke ? "stroke" : "empty";
		const action = deskPress(target, e.button, !!this.host.clipboard);
		if (action === "pass") return;
		if (action === "paste-menu") {
			e.preventDefault();
			e.stopPropagation();
			this.suppressUntil = performance.now() + SUPPRESS_MS; // swallows the contextmenu event
			this.clearSelection();
			this.selMenu.showPaste([x, y]);
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		this.releaseOutsideFocus();
		this.capture(e.pointerId);
		if (hit) {
			this.startDrag(e.pointerId, hit, x, y);
			return;
		}
		if (stroke) {
			// Click selects the stroke; pressing and dragging moves it right away (desktop convention).
			this.selMenu.close();
			this.setSelection([stroke]);
			this.selMenu.showSelection();
			this.host.deskSelectionMade(this);
			this.startDrag(e.pointerId, "inside", x, y);
			return;
		}
		const hadSelection = !!this.selection;
		const menuWasOpen = this.selMenu.isOpen;
		this.clearSelection();
		this.selMenu.close();
		const rect = this.host.deskSelect() === "rect";
		const el = svgEl(docOf(this.view), "path", "pl-lasso-path");
		this.gUi.appendChild(el);
		this.active = {
			kind: "lasso",
			pointerId: e.pointerId,
			pen: false,
			downAt: performance.now(),
			downX: x,
			downY: y,
			maxMove: 0,
			pairWith: null,
			points: rect ? [[x, y], [x, y]] : [[x, y]],
			el,
			hadSelection,
			menuWasOpen,
			pressTimer: null,
			longPressed: false,
			desk: true,
			rect,
		};
	}

	/**
	 * [Stage H] A click on empty space with Select on: deselect, turn Select off and put the text
	 * cursor at the clicked spot (overlay x, y) with the editor focused, so the user can type at once.
	 */
	private exitSelectToText(x: number, y: number): void {
		this.clearSelection();
		this.selMenu.close();
		this.host.exitDeskSelect();
		const r = this.svg.getBoundingClientRect();
		const pos = this.view.posAtCoords({ x: r.left + x * this.effectiveScaleX(), y: r.top + y * this.effectiveScaleY() }, false);
		this.host.deskSelectionMade(this); // makes this leaf the active one
		this.view.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
		this.view.focus();
	}

	/**
	 * Focus in another pane (a sidebar search box, another editor) would keep receiving keys after
	 * this press — which is preventDefault'ed, so the browser doesn't move focus itself. Blur it, as
	 * a normal click in the note would, so Delete / Cmd+C reach the ink selection.
	 */
	private releaseOutsideFocus(): void {
		const el = docOf(this.view).activeElement;
		if (el?.instanceOf(HTMLElement) && el !== el.ownerDocument.body && !this.view.dom.contains(el)) el.blur();
	}

	/** The topmost (rendered, selectable) stroke within a few px of (x, y), overlay space. */
	private strokeAt(x: number, y: number): Stroke | null {
		const ink = this.path ? this.store.get(this.path) : undefined;
		if (!ink) return null;
		const filter = this.host.getSettings().lassoFilter;
		const cands = ink.strokes.filter((s) => this.rendered.has(s) && lassoSelects(s.tool, filter));
		return pickTopmost(cands, (s) => {
			const { top, x: ox } = this.rendered.get(s)!; // [Stage H] ox: character-anchored shift
			if (s.text) return this.textHl.hitSegment(s, x, y, x, y, CLICK_TOLERANCE); // [Stage C]
			const b = shapeOf(s).box;
			const r = CLICK_TOLERANCE;
			if (x - ox < b.minX - r || x - ox > b.maxX + r || y < b.minY + top - r || y > b.maxY + top + r) return false;
			return strokeNear(s, top, x - ox, y);
		});
	}

	/** Mouse moving with no input in progress: remember it (paste target) and update the cursor. */
	private onDeskHover(e: PointerEvent): void {
		if (this.host.deskSelect() === null) {
			this.hoverAt = null;
			return;
		}
		const [x, y] = this.clientToOverlay(e.clientX, e.clientY, this.svg.getBoundingClientRect());
		this.hoverAt = [x, y];
		if (this.hoverRaf) return;
		this.hoverRaf = winOf(this.view).requestAnimationFrame(() => {
			this.hoverRaf = 0;
			const at = this.hoverAt;
			if (!at || this.active || this.host.deskSelect() === null) return;
			const hit = this.selection ? this.hitSel(at[0], at[1]) : null;
			this.setHoverCursor(
				hit === "rotate" ? "grab" : hit && hit !== "inside" ? "resize" : hit === "inside" ? "move" : this.strokeAt(at[0], at[1]) ? "pointer" : "",
			);
		});
	}

	/** Cursor feedback over the note: "pointer" (a stroke), "move" (the selection), "resize" (handle). */
	private setHoverCursor(c: string): void {
		if (c === this.hoverCursor) return;
		const cl = this.view.scrollDOM.classList;
		if (this.hoverCursor) cl.remove(`pl-cur-${this.hoverCursor}`);
		if (c) cl.add(`pl-cur-${c}`);
		this.hoverCursor = c;
	}

	/** An ink selection exists in this view. */
	get hasSelection(): boolean {
		return !!this.selection && this.selection.length > 0;
	}

	/** Keyboard action (routed by the plugin, see select.ts `routeInkKey`). */
	runKeyAction(action: InkKeyAction): void {
		switch (action) {
			case "deselect":
				this.clearSelection();
				this.selMenu.close();
				break;
			case "delete":
				this.deleteSelection();
				break;
			case "copy":
				this.copySelection();
				break;
			case "cut":
				this.cutSelection();
				break;
			case "duplicate":
				this.duplicateSelection();
				break;
			case "paste":
				this.paste(this.pasteTarget());
				if (this.selection) this.host.deskSelectionMade(this);
				break;
			case "exit-select":
			case "exit-vertical-space":
				break; // handled by the plugin
		}
	}

	/** Where Cmd+V pastes: at the mouse if it is over the visible note, else the middle of the view. */
	private pasteTarget(): XY {
		const sd = this.view.scrollDOM;
		const geo = this.geo ?? this.readGeometry(this.view);
		const sx = this.effectiveScaleX();
		const sy = this.effectiveScaleY();
		const sRect = sd.getBoundingClientRect();
		const sdScaleX = sd.offsetWidth > 0 && sRect.width > 0 ? sRect.width / sd.offsetWidth : 1;
		const sdScaleY = sd.offsetHeight > 0 && sRect.height > 0 ? sRect.height / sd.offsetHeight : 1;
		const svgRect = this.svg.getBoundingClientRect();
		const ox = (svgRect.left - sRect.left) / sdScaleX + sd.scrollLeft;
		const oy = (svgRect.top - sRect.top) / sdScaleY + sd.scrollTop;
		const vis = {
			minX: (sd.scrollLeft - ox) * (sdScaleX / sx),
			minY: (sd.scrollTop - oy) * (sdScaleY / sy),
			maxX: (sd.scrollLeft + sd.clientWidth - ox) * (sdScaleX / sx),
			maxY: (sd.scrollTop + sd.clientHeight - oy) * (sdScaleY / sy),
		};
		const h = this.hoverAt;
		if (h && h[0] >= vis.minX && h[0] <= vis.maxX && h[1] >= vis.minY && h[1] <= vis.maxY) return h;
		return [geo.width / 2, (vis.minY + vis.maxY) / 2];
	}

	/** Draw the dashed selection box, its 4 corner + rotation handles, and the context menu (or hide them). */
	private renderSelection(): void {
		const box = this.selection && this.host.getSettings().inkVisible ? this.selectionBox() : null;
		const corners = [this.selCorners.nw, this.selCorners.ne, this.selCorners.sw, this.selCorners.se];
		if (!box) {
			this.selRect.classList.add("pl-hidden");
			for (const c of corners) c.classList.add("pl-hidden");
			this.selRotStem.classList.add("pl-hidden");
			this.selRotHandle.classList.add("pl-hidden");
			this.selRotBadge.classList.add("pl-hidden");
		} else {
			const sx = Math.max(0.5, this.effectiveScaleX());
			const rCorner = 6 / sx;
			const rRot = 6.5 / sx;
			const stemLen = ROT_STEM_LEN / sx;
			const hasRot = !!(this.dragT?.rot && Math.abs(this.dragT.rot) > 1e-6);
			const b = this.dragT && !hasRot ? transformBox(box, this.dragT) : box;
			const tf = hasRot && this.dragT ? svgTransform(this.dragT).trim() : "";

			const setTf = (el: SVGElement) => {
				if (tf) el.setAttribute("transform", tf);
				else el.removeAttribute?.("transform");
			};

			const r = this.selRect;
			r.classList.remove("pl-hidden");
			r.setAttribute("x", String(b.minX));
			r.setAttribute("y", String(b.minY));
			r.setAttribute("width", String(Math.max(1, b.maxX - b.minX)));
			r.setAttribute("height", String(Math.max(1, b.maxY - b.minY)));
			setTf(r);

			const pts: Record<SelectionCorner, XY> = {
				nw: [b.minX, b.minY],
				ne: [b.maxX, b.minY],
				sw: [b.minX, b.maxY],
				se: [b.maxX, b.maxY],
			};
			for (const k of ["nw", "ne", "sw", "se"] as const) {
				const c = this.selCorners[k];
				c.classList.remove("pl-hidden");
				c.setAttribute("cx", String(pts[k][0]));
				c.setAttribute("cy", String(pts[k][1]));
				c.setAttribute("r", String(rCorner));
				setTf(c);
			}

			const midX = (b.minX + b.maxX) / 2;
			const rotY = b.minY - stemLen;
			this.selRotStem.classList.remove("pl-hidden");
			this.selRotStem.setAttribute("x1", String(midX));
			this.selRotStem.setAttribute("y1", String(b.minY));
			this.selRotStem.setAttribute("x2", String(midX));
			this.selRotStem.setAttribute("y2", String(rotY));
			setTf(this.selRotStem);

			this.selRotHandle.classList.remove("pl-hidden");
			this.selRotHandle.setAttribute("cx", String(midX));
			this.selRotHandle.setAttribute("cy", String(rotY));
			this.selRotHandle.setAttribute("r", String(rRot));
			setTf(this.selRotHandle);

			if (this.active?.kind === "drag" && this.active.mode === "rotate" && this.active.maxMove >= SEL_TAP_MOVE) {
				const deg = this.active.rotDeg ?? 0;
				const [rx, ry] = rotateHandlePoint(b, stemLen + 14 / sx);
				this.selRotBadge.classList.remove("pl-hidden");
				this.selRotBadge.setAttribute("x", String(rx));
				this.selRotBadge.setAttribute("y", String(ry));
				this.selRotBadge.textContent = `${deg}°`;
			} else {
				this.selRotBadge.classList.add("pl-hidden");
			}
		}
		const dragging = this.active?.kind === "drag" && this.active.maxMove >= SEL_TAP_MOVE;
		this.selMenu.render(box, !!this.geo, dragging, this.svg.getBoundingClientRect(), this.effectiveScaleX(), this.effectiveScaleY());
	}

	async convertSelectionToLatex(): Promise<void> {
		const sel = this.selection;
		if (!sel || sel.length === 0) return;
		const ok = await this.formulaBar.convertStrokesToLatex(sel);
		if (ok) this.clearSelection();
	}

	private askGeminiOnSelection(): void {
		const sel = this.selection;
		if (!sel || sel.length === 0) return;
		this.formulaBar.openGeminiForStrokes(sel);
	}

	// -------------------------------------------------------------------------------------------
	// Vertical Space ("Adjust vertical space")
	// -------------------------------------------------------------------------------------------

	private onVerticalSpaceDown(e: PointerEvent): void {
		e.preventDefault();
		e.stopPropagation();
		if (this.active) {
			if (e.pointerType === "pen") this.cancelActive();
			else return;
		}
		if (!this.path || !this.store.isLoaded(this.path)) return;
		const pen = e.pointerType === "pen";
		if (pen) {
			this.lastActivePenAt = performance.now();
			this.host.penSeen();
		}
		this.hideHoverReticle();
		this.tapToType.cleanupUnusedPadding();
		this.formulaBar.cancelTimer();
		this.flushPendingTap();
		this.clearSelection();
		this.selMenu.close();
		const settings = this.host.getSettings();
		if (!settings.inkVisible) this.host.showInk();
		this.capture(e.pointerId);
		this.applyGeometry(this.readGeometry(this.view));
		this.strokeTransform = this.captureTransform();
		const [, y] = this.toOverlayFast(e.clientX, e.clientY, e.pressure, this.strokeTransform);
		const ink = this.store.get(this.path);
		const target = ink
			? verticalSpaceTarget(
					ink.strokes,
					y,
					(s) => shapeOf(s).box,
					(s) => this.place(s),
				)
			: null;
		const minTop = Math.min(0, this.geo?.guideStartY ?? 0);
		const vs: VerticalSpaceInput = {
			kind: "vertical-space",
			pointerId: e.pointerId,
			pen,
			splitY: y,
			curY: y,
			dy: 0,
			minTop,
			target,
			targetSet: target ? new Set(target.strokes) : null,
			maxMove: 0,
		};
		this.active = vs;
		this.setWritingDim(true);
		this.renderVerticalSpaceGuide(vs);
	}

	private updateVerticalSpacePreview(a: VerticalSpaceInput): void {
		if (a.target) {
			const prefix = a.dy !== 0 ? `translate(0 ${a.dy}) ` : "";
			for (const s of a.target.strokes) {
				const r = this.rendered.get(s);
				if (!r) continue;
				const tf = `${prefix}translate(${r.x} ${r.top})`;
				if (r.tf !== tf) {
					r.tf = tf;
					r.el.setAttribute("transform", tf);
				}
			}
		}
		this.renderVerticalSpaceGuide(a);
	}

	private renderVerticalSpaceGuide(a: VerticalSpaceInput): void {
		const w = Math.max(120, this.geo?.width ?? 0);
		const activeY = a.splitY + a.dy;
		this.vsStartLine.setAttribute("x1", "0");
		this.vsStartLine.setAttribute("x2", String(w));
		this.vsStartLine.setAttribute("y1", String(a.splitY));
		this.vsStartLine.setAttribute("y2", String(a.splitY));
		this.vsStartLine.classList.remove("pl-hidden");

		this.vsMoveLine.setAttribute("x1", "0");
		this.vsMoveLine.setAttribute("x2", String(w));
		this.vsMoveLine.setAttribute("y1", String(activeY));
		this.vsMoveLine.setAttribute("y2", String(activeY));
		this.vsMoveLine.classList.remove("pl-hidden");

		const dist = Math.abs(a.dy);
		if (dist >= 1) {
			this.vsBand.setAttribute("x", "0");
			this.vsBand.setAttribute("y", String(Math.min(a.splitY, activeY)));
			this.vsBand.setAttribute("width", String(w));
			this.vsBand.setAttribute("height", String(dist));
			this.vsBand.classList.remove("pl-hidden");
			this.vsBand.classList.toggle("is-closing", a.dy < 0);
		} else {
			this.vsBand.classList.add("pl-hidden");
			this.vsBand.classList.remove("is-closing");
		}

		if (dist >= VERTICAL_SPACE_MIN_DRAG) {
			const sx = Math.max(0.5, this.strokeTransform?.sx ?? this.effectiveScaleX());
			const sign = a.dy >= 0 ? "+" : "−";
			this.vsBadge.textContent = `${sign}${Math.round(dist)} px`;
			this.vsBadge.setAttribute("x", String(w - 8 / sx));
			this.vsBadge.setAttribute("y", String(activeY - 6 / sx));
			this.vsBadge.classList.remove("pl-hidden");
			this.vsBadge.classList.toggle("is-closing", a.dy < 0);
		} else {
			this.vsBadge.classList.add("pl-hidden");
			this.vsBadge.classList.remove("is-closing");
		}
	}

	private hideVerticalSpaceGuide(): void {
		this.vsBand.classList.add("pl-hidden");
		this.vsBand.classList.remove("is-closing");
		this.vsStartLine.classList.add("pl-hidden");
		this.vsMoveLine.classList.add("pl-hidden");
		this.vsBadge.classList.add("pl-hidden");
		this.vsBadge.classList.remove("is-closing");
	}

	private resetVerticalSpaceTransforms(a: VerticalSpaceInput): void {
		if (!a.target) return;
		for (const s of a.target.strokes) {
			const r = this.rendered.get(s);
			if (!r) continue;
			const tf = `translate(${r.x} ${r.top})`;
			if (r.tf !== tf) {
				r.tf = tf;
				r.el.setAttribute("transform", tf);
			}
		}
	}

	private commitVerticalSpace(a: VerticalSpaceInput): void {
		this.hideVerticalSpaceGuide();
		const path = this.path;
		if (!a.target || Math.abs(a.dy) < VERTICAL_SPACE_MIN_DRAG || !path || !this.store.isLoaded(path)) {
			this.resetVerticalSpaceTransforms(a);
			this.scheduleRender();
			if (!a.target && a.maxMove >= VERTICAL_SPACE_MIN_DRAG) {
				this.hud.show({ icon: "unfold-vertical", label: "No strokes below line" });
			}
			return;
		}
		const ink = this.store.get(path);
		if (!ink) {
			this.resetVerticalSpaceTransforms(a);
			this.scheduleRender();
			return;
		}
		const order = new Map(ink.strokes.map((s, i) => [s, i] as const));
		const moving = a.target.strokes
			.filter((s) => order.has(s))
			.sort((p, q) => order.get(p)! - order.get(q)!);
		if (moving.length === 0) {
			this.resetVerticalSpaceTransforms(a);
			this.scheduleRender();
			return;
		}
		const savedPts = new Map<string, Point[]>();
		const shifted: Stroke[] = [];
		for (const s of moving) {
			const [ox, oy] = this.place(s);
			const pts = shiftStrokePoints(s.points, ox, oy, a.dy);
			const copy = this.anchoredStroke(this.copyProps(s, null), pts);
			savedPts.set(copy.id, pts);
			shifted.push(copy);
		}
		this.store.replaceStrokes(
			path,
			moving.map((s) => s.id),
			shifted,
		);
		this.scheduleRender();

		const view = this.view;
		const doc = view.state.doc;
		const sy = view.scaleY || 1;
		const lastBlock = view.lineBlockAt(doc.length);
		const scaledSplitY = Math.max(a.splitY, 0) * sy;
		const splitBelowDoc = scaledSplitY >= lastBlock.bottom;
		const splitLineIndex = splitBelowDoc
			? doc.lines - 1
			: doc.lineAt(view.lineBlockAtHeight(scaledSplitY).from).number - 1;
		const lineHeight = (view.defaultLineHeight || 24) / sy;
		const lines: MarkdownLines = {
			count: doc.lines,
			line: (i: number) => {
				const l = doc.line(i + 1);
				return { from: l.from, to: l.to, text: l.text };
			},
		};
		const plan = planMarkdownSpaceAdjustment(lines, splitLineIndex, a.dy, lineHeight, splitBelowDoc);
		if (!plan) return;
		const docSnapshot = doc;
		const n = plan.lineCount;
		const lineWord = n === 1 ? "line" : "lines";
		const actionLabel =
			plan.kind === "insert" ? `Insert ${n} blank ${lineWord}` : `Trim ${n} blank ${lineWord}`;
		const movedLabel = `${a.dy >= 0 ? "+" : "−"}${Math.round(Math.abs(a.dy))} px`;
		this.hud.show({
			icon: "unfold-vertical",
			label: movedLabel,
			actionLabel,
			durationMs: 4500,
			onAction: () => {
				if (this.destroyed || this.path !== path || !this.store.isLoaded(path)) return;
				if (this.view.state.doc !== docSnapshot) return;
				const beforeInk = this.store.get(path);
				if (!beforeInk || !beforeInk.strokes.some((s) => savedPts.has(s.id))) return;
				this.view.dispatch({
					changes: { from: plan.from, to: plan.to, insert: plan.insert },
					userEvent: plan.kind === "insert" ? "input" : "delete",
				});
				const afterInk = this.store.get(path);
				if (!afterInk) return;
				const toReanchor = afterInk.strokes.filter((s) => savedPts.has(s.id));
				if (toReanchor.length === 0) return;
				const reanchored = toReanchor.map((s) => this.anchoredStroke(this.copyProps(s, null), savedPts.get(s.id)!));
				this.store.replaceStrokes(
					path,
					toReanchor.map((s) => s.id),
					reanchored,
				);
				this.scheduleRender();
			},
		});
	}
}

const SUPPRESSED = ["mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"] as const;

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

function isSingleAppend<T>(prev: readonly T[], next: readonly T[]): boolean {
	if (next.length !== prev.length + 1) return false;
	for (let i = 0; i < prev.length; i++) if (prev[i] !== next[i]) return false;
	return true;
}

/** The editor extension: ink overlay plugin + room to draw past the end of the note. */
export function inkExtension(host: InkHost): Extension {
	const plugin = ViewPlugin.define((view) => new InkView(view, host));
	return [
		plugin,
		EditorView.contentAttributes.of({ class: "ink-pages-content" }),
	];
}
