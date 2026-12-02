/**
 * Plugin settings: defaults, palettes, sanitizing and the mapping from toolbar state to stroke
 * parameters. Pure (no Obsidian / DOM imports) so it can be unit-tested.
 *
 * Settings are split in two:
 *  - `SyncedSettings` live in the plugin's `data.json`, which Obsidian Sync copies to every device.
 *  - `LocalSettings` (toolbar visibility/position/edge/collapsed, mouse draws, and the Stage E tool
 *    options that weren't synced before: eraser mode/size/highlighter-only, straight highlighter,
 *    highlighter snap-to-text, lasso filter) are per device, kept in `app.saveLocalStorage` — e.g.
 *    the toolbar can be shown on the iPad and hidden on the Mac.
 */
import type { PenStyle, Tool } from "./model";
import { SMOOTHING_LEVELS, SmoothingLevel } from "./smoothing";
import { DRAW_SHAPES, DrawShape, SNAP_HOLD_MS } from "./shapes";
import { DOC_FONTS, DocFont, EXPORT_STYLES, ExportStyle } from "./docStyle";
import { PencilGestureAction, sanitizePencilGestureAction } from "./pencilGestures";
import type { MathDelimiters, MathVisionProvider } from "./mathLatex";
import { PAGE_GUIDE_FORMATS, PageGuideFormat } from "./pageGuides";
import { PAPER_TEMPLATES, PAPER_TEMPLATE_LABELS, PaperTemplate, sanitizePaperTemplate } from "./paperTemplate";

export type { MathDelimiters, MathVisionProvider } from "./mathLatex";
export type { PageGuideFormat } from "./pageGuides";
export { PAPER_TEMPLATES, PAPER_TEMPLATE_LABELS };
export type { PaperTemplate };

export type GeminiModel = "gemini-2.5-flash" | "gemini-2.5-pro" | "gemini-2.5-flash-lite";
export const DEFAULT_GEMINI_MODEL: GeminiModel = "gemini-2.5-flash";
export const GEMINI_MODELS: readonly { value: GeminiModel; label: string }[] = [
	{ value: "gemini-2.5-flash", label: "Gemini 2.5 Flash (Default · fast)" },
	{ value: "gemini-2.5-pro", label: "Gemini 2.5 Pro (Deep thinking · Math & STEM)" },
	{ value: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (Ultra-fast)" },
];

export type ActiveTool = Tool | "eraser" | "lasso";
/** Pen presets. "dashed" was "dotted" before Stage A2 (migrated on load). */
export type PenPreset = "thin" | "dashed" | "thick";
export type HighlighterWidth = "normal" | "wide";
export type PenFeel = "ball" | "notes" | "pencil" | "marker" | "calligraphy";
/** Style bound to one of the 3 toolbar pen preset slots or a favorite (`PenFeel` or `"dashed"`). */
export type PenSlotStyle = PenFeel | "dashed";
/** Stage E eraser: "stroke" removes whole strokes, "precise" erases only the part touched. */
export type EraserMode = "stroke" | "precise";
export type EraserSize = "s" | "m" | "l";
/** Stage E lasso filter: which ink a lasso selects. */
export type LassoFilter = "both" | "pen" | "highlighter";
/** The leaf edge the floating toolbar is docked nearest to (horizontal bar at top/bottom). */
export type ToolbarEdge = "top" | "bottom" | "left" | "right";
/** Stage F desktop Select tool: rectangle drag (default) or freeform lasso. */
export type SelectMode = "rect" | "lasso";

export interface PenWidths {
	thin: number;
	dashed: number;
	thick: number;
}

export interface PenSlotConfig {
	/** Optional style override for this preset slot; `null` inherits `penFeel` (or `"dashed"` for `dashed`). */
	style: PenSlotStyle | null;
	/** Optional bound color (`"ink"` or `#RRGGBB`); `null` uses the shared `penColor`. */
	color: string | null;
}

export type PenSlots = Record<PenPreset, PenSlotConfig>;

export interface PenFavorite {
	id: string;
	label: string;
	feel: PenSlotStyle;
	color: string;
	width: number;
}

export interface SyncedSettings {
	tool: ActiveTool;
	penPreset: PenPreset;
	penColor: string;
	highlighterColor: string;
	/** Customizable color swatch slots shown on the toolbar strip for pen and highlighter. */
	penPalette: string[];
	highlighterPalette: string[];
	highlighterWidth: HighlighterWidth;
	/** "ball" = ballpoint (constant width), "notes" = Apple Notes-style pressure/velocity outline. */
	penFeel: PenFeel;
	/** On-screen widths in px of the three pen presets. */
	penWidths: PenWidths;
	/** Optional per-preset style and pinned color bindings for the 3 toolbar pen slots. */
	penSlots: PenSlots;
	/** Quick-access pen favorite slots (1..4 presets of feel/style, color, and width). */
	penFavorites: PenFavorite[];
	inkVisible: boolean;
	/** Draw and hold to snap to a shape (pen only). */
	shapeSnap: boolean;
	/** How long the pen must stay still before snapping (ms). */
	shapeHoldMs: number;
	/** Stylus tilt expands stroke width for shading (Apple Pencil Neigung). */
	tiltShading: boolean;
	/** Two quick Pencil-tip taps trigger `doubleTapAction`. */
	doubleTapEraser: boolean;
	/** Action triggered by double-tapping with the Pencil (tip or bridged barrel double-tap). */
	doubleTapAction: PencilGestureAction;
	/** Action triggered by bridged Apple Pencil Pro squeeze (when host supports UIPencilInteraction). */
	squeezeAction: PencilGestureAction;
	/** Scribble over strokes to erase them (opt-in; conservative coverage rule). */
	scribbleErase: boolean;
	/** Input smoothing of freehand ink (One Euro filter strength; curves are always smooth). */
	smoothing: SmoothingLevel;
	/** Vault folder holding the ink sidecars (`<inkFolder>/<note path>.json`). */
	inkFolder: string;
	/** Vault folder where "Save to vault" puts lasso screenshots. */
	screenshotFolder: string;
	/** PDF export style used by Obsidian's own export and "Export PDF with / without ink". */
	defaultExportStyle: ExportStyle;
	/** Font of the document-style PDF export. */
	docExportFont: DocFont;
	/**
	 * Settings schema version. 2 (Stage E): double-tap became opt-in and the hold delay default
	 * 0.5 s — older data.json files are migrated once (see `sanitizeSynced`).
	 */
	settingsVersion: number;
}

/** Floating toolbar position: fractions (0..1) of the free horizontal / vertical range in the leaf. */
export interface ToolbarPos {
	x: number;
	y: number;
}

export interface LocalSettings {
	toolbarVisible: boolean;
	paperInput: "ink" | "text" | "off";
	mouseDraws: boolean;
	/** Stage D: draw ink in Obsidian's PDF export (per device, default on). */
	includeInkInPdf: boolean;
	/** Where the floating toolbar was dragged to (null = bottom-center). */
	toolbarPos: ToolbarPos | null;
	/** Floating toolbar collapsed to undo/redo + tools. */
	toolbarCollapsed: boolean;
	/** Edge the bar is docked nearest to: horizontal at top/bottom, vertical at left/right. */
	toolbarEdge: ToolbarEdge;
	/** Stage E tool options (per device). */
	eraserMode: EraserMode;
	eraserSize: EraserSize;
	/** The eraser only erases highlighter strokes. */
	eraseHighlighterOnly: boolean;
	/** Highlighter draws straight lines (start → pen, snapped to horizontal within a few degrees). */
	highlighterStraight: boolean;
	/** Highlighter strokes over typed text snap to the text (Stage C, word boundaries). */
	highlighterSnapText: boolean;
	lassoFilter: LassoFilter;
	/** Stage F: the desktop Select tool drags a rectangle or a freeform lasso. */
	selectMode: SelectMode;
	/**
	 * Desktop: a pen (Surface Pen, Wacom, …) is used on this device — the full drawing toolbar is
	 * shown even when the mouse doesn't draw. Set automatically the first time a pen touches a note.
	 */
	penDevice: boolean;
	penShape: DrawShape;
	/** Straight ruler (Lineal) guide active on canvas. */
	ruler: boolean;
	/** Straight ruler rotation angle in degrees [0, 360). */
	rulerAngle: number;
	setSquare: boolean;
	setSquareAngle: number;
	compass: boolean;
	compassRadius: number;
	/** Formula mode: handwrite math equations and automatically convert them to LaTeX after a short pause. */
	mathMode: boolean;
	/** Pause after last formula stroke before auto-converting to LaTeX (ms). */
	mathAutoDelayMs: number;
	/** Delimiters for generated formulas (`auto` uses `$$` for fractions/roots/integrals, `$` inline). */
	mathDelimiters: MathDelimiters;
	/** Recognizer backend (`offline` built-in, or optional `gemini` / `openai` Vision API). */
	mathProvider: MathVisionProvider;
	/** Optional per-device API key for Vision-LLM math recognition (never synced to vault). */
	mathApiKey: string;
	/** Unified per-device Google Gemini API key for the in-app AI Assistant and Gemini Vision LaTeX. */
	geminiApiKey: string;
	/** Selected Google Gemini model for the in-app AI Assistant. */
	geminiModel: GeminiModel;
	/** Visual sheet boundary guides in editor (A4, A3, Letter, or off) matching PDF print dimensions. */
	pageGuide: PageGuideFormat;
	/** Calibrated paper background pattern (blank, dots, grid, ruled). */
	paperTemplate: PaperTemplate;
	/** Whether the active paper template is rendered into exported PDFs. */
	includePaperInPdf: boolean;
	/** Tap empty space in the note to pad newlines/NBSP so the cursor lands there (auto-cleaned if unused). */
	tapToType: boolean;
	/**
	 * Per-device settings schema version. 2 (Stage F): the desktop toolbar (now the slim Select
	 * variant) is shown by default — see `sanitizeLocal`.
	 */
	localVersion: number;
}

export type PencilSettings = SyncedSettings & LocalSettings;

export const LOCAL_KEYS: readonly (keyof LocalSettings)[] = [
	"toolbarVisible",
	"paperInput",
	"mouseDraws",
	"includeInkInPdf",
	"toolbarPos",
	"toolbarCollapsed",
	"toolbarEdge",
	"penShape",
	"ruler",
	"rulerAngle",
	"setSquare",
	"setSquareAngle",
	"compass",
	"compassRadius",
	"mathMode",
	"mathAutoDelayMs",
	"mathDelimiters",
	"mathProvider",
	"mathApiKey",
	"geminiApiKey",
	"geminiModel",
	"pageGuide",
	"paperTemplate",
	"includePaperInPdf",
	"tapToType",
	"eraserMode",
	"eraserSize",
	"eraseHighlighterOnly",
	"highlighterStraight",
	"highlighterSnapText",
	"lassoFilter",
	"selectMode",
	"penDevice",
	"localVersion",
];

export interface PaletteColor {
	value: string;
	label: string;
}

/** Pen colors in toolbar order ("ink" = theme text color: black in light theme, white in dark). */
export const PEN_COLORS: readonly PaletteColor[] = [
	{ value: "ink", label: "Black (theme text color)" },
	{ value: "#FF0000", label: "Red" },
	{ value: "#03468F", label: "Blue" },
	{ value: "#F59A23", label: "Orange" },
	{ value: "#93419C", label: "Purple" },
	{ value: "#007355", label: "Green" },
	{ value: "#F65353", label: "Coral" },
];

export const HIGHLIGHTER_COLORS: readonly PaletteColor[] = [
	{ value: "#39FF14", label: "Neon green" },
	{ value: "#FFF01F", label: "Neon yellow" },
	{ value: "#BC13FE", label: "Neon purple" },
	{ value: "#1F51FF", label: "Neon blue" },
];

export const EXTENDED_PEN_COLORS: readonly PaletteColor[] = [
	...PEN_COLORS,
	{ value: "#64748B", label: "Slate" },
	{ value: "#334155", label: "Charcoal" },
	{ value: "#B91C1C", label: "Crimson" },
	{ value: "#D97706", label: "Amber" },
	{ value: "#EAB308", label: "Gold" },
	{ value: "#15803D", label: "Forest" },
	{ value: "#10B981", label: "Emerald" },
	{ value: "#0D9488", label: "Teal" },
	{ value: "#0EA5E9", label: "Sky" },
	{ value: "#1E3A8A", label: "Navy" },
	{ value: "#6366F1", label: "Indigo" },
	{ value: "#DB2777", label: "Magenta" },
];

export const EXTENDED_HIGHLIGHTER_COLORS: readonly PaletteColor[] = [
	...HIGHLIGHTER_COLORS,
	{ value: "#FFE066", label: "Warm yellow" },
	{ value: "#FF9F43", label: "Highlighter orange" },
	{ value: "#FF6B81", label: "Rose pink" },
	{ value: "#2ED573", label: "Mint green" },
	{ value: "#00D2D3", label: "Aqua cyan" },
	{ value: "#54A0FF", label: "Sky highlight" },
	{ value: "#A29BFE", label: "Lavender" },
	{ value: "#D1D5DB", label: "Soft gray" },
];

export function isValidHexColor(v: unknown): v is string {
	return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}

export function colorLabel(value: string, tool: "pen" | "highlighter"): string {
	const list = tool === "highlighter" ? EXTENDED_HIGHLIGHTER_COLORS : EXTENDED_PEN_COLORS;
	const match = list.find((c) => c.value.toLowerCase() === value.toLowerCase());
	if (match) return match.label;
	return value === "ink" ? "Black (theme text color)" : value.toUpperCase();
}

/**
 * GoodNotes letter page (216 mm) fills the iPad width (~1180 pt) ⇒ ~5.5 px/mm:
 * 0.3 mm ≈ 1.6 px, 0.5 mm ≈ 2.7 px.
 */
export const DEFAULT_PEN_WIDTHS: Readonly<PenWidths> = { thin: 1.6, dashed: 1.6, thick: 2.7 };
export const PEN_WIDTH_MIN = 0.5;
export const PEN_WIDTH_MAX = 20;

export const DEFAULT_PEN_SLOTS: Readonly<PenSlots> = {
	thin: { style: null, color: null },
	dashed: { style: null, color: null },
	thick: { style: null, color: null },
};

export function clonePenSlots(slots: Readonly<PenSlots> = DEFAULT_PEN_SLOTS): PenSlots {
	return {
		thin: { ...slots.thin },
		dashed: { ...slots.dashed },
		thick: { ...slots.thick },
	};
}

export const DEFAULT_PEN_FAVORITES: readonly PenFavorite[] = [
	{ id: "fav-1", label: "Fine", feel: "ball", color: "ink", width: 1.6 },
	{ id: "fav-2", label: "Fountain", feel: "notes", color: "#03468F", width: 2.0 },
	{ id: "fav-3", label: "Accent", feel: "ball", color: "#FF0000", width: 1.4 },
	{ id: "fav-4", label: "Sketch", feel: "pencil", color: "ink", width: 2.4 },
];

/** Hold delay bounds/default for snap to shape (ms). */
export const DEFAULT_HOLD_MS = SNAP_HOLD_MS;
/** Hold-delay choices offered in the pen popover (ms). */
export const HOLD_MS_CHOICES: readonly number[] = [300, 500, 800, 1200];
/** Current settings schema version (see `SyncedSettings.settingsVersion`). */
export const SETTINGS_VERSION = 4;

/** Precise-eraser radius (px) per size. The stroke eraser always uses `STROKE_ERASER_RADIUS`. */
export const ERASER_RADII: Readonly<Record<EraserSize, number>> = { s: 5, m: 10, l: 20 };
export const STROKE_ERASER_RADIUS = 10;
export const HOLD_MS_MIN = 200;
export const HOLD_MS_MAX = 1500;

/** Auto-convert pause bounds/default for Formula mode (ms). */
export const DEFAULT_MATH_AUTO_DELAY_MS = 1200;
export const MATH_AUTO_DELAY_MIN = 600;
export const MATH_AUTO_DELAY_MAX = 3500;

/** Highlighter widths in px (normal ≈ half a text line, wide ≈ a full text line). */
export const HIGHLIGHTER_WIDTHS: Readonly<Record<HighlighterWidth, number>> = { normal: 12, wide: 22 };

/** Default sidecar folder (visible: Obsidian Sync skips hidden folders). */
export const DEFAULT_INK_FOLDER = "Attachments/Ink";
export const DEFAULT_SCREENSHOT_FOLDER = "Attachments/Screenshots";

/**
 * A vault folder path as typed by the user: trimmed, `\` → `/`, no empty / `.` segments, no leading
 * or trailing slash. Returns `fallback` when nothing usable is left, the path climbs out of the vault
 * (`..`), or a segment is hidden (starts with `.`: Obsidian doesn't index or sync hidden folders).
 */
export function sanitizeFolder(v: unknown, fallback: string): string {
	if (typeof v !== "string") return fallback;
	const parts = v
		.replace(/\\/g, "/")
		.split("/")
		.map((s) => s.trim())
		.filter((s) => s !== "" && s !== ".");
	if (parts.length === 0 || parts.some((s) => s.startsWith("."))) return fallback;
	return parts.join("/");
}

export const DEFAULT_SYNCED: Readonly<SyncedSettings> = {
	tool: "pen",
	penPreset: "thin",
	penColor: "ink",
	highlighterColor: HIGHLIGHTER_COLORS[0].value,
	penPalette: PEN_COLORS.map((c) => c.value),
	highlighterPalette: HIGHLIGHTER_COLORS.map((c) => c.value),
	highlighterWidth: "normal",
	penFeel: "ball",
	penWidths: DEFAULT_PEN_WIDTHS,
	penSlots: clonePenSlots(),
	penFavorites: DEFAULT_PEN_FAVORITES.map((f) => ({ ...f })),
	inkVisible: true,
	shapeSnap: true,
	shapeHoldMs: DEFAULT_HOLD_MS,
	tiltShading: true,
	doubleTapEraser: false,
	doubleTapAction: "eraser",
	squeezeAction: "palette",
	scribbleErase: true,
	smoothing: "medium",
	inkFolder: DEFAULT_INK_FOLDER,
	screenshotFolder: DEFAULT_SCREENSHOT_FOLDER,
	defaultExportStyle: "themed",
	docExportFont: "serif",
	settingsVersion: SETTINGS_VERSION,
};

/** Current per-device settings schema version (see `LocalSettings.localVersion`). */
export const LOCAL_VERSION = 2;

/**
 * Per-device defaults: the toolbar is shown everywhere — the full toolbar on mobile (drawing), the
 * slim Select toolbar on desktop (Stage F; before it, the desktop default was hidden).
 */
export function defaultLocal(_isMobile: boolean): LocalSettings {
	return {
		toolbarVisible: true,
		paperInput: "ink",
		mouseDraws: false,
		includeInkInPdf: true,
		toolbarPos: null,
		toolbarCollapsed: false,
		toolbarEdge: "bottom",
		penShape: "freehand",
		ruler: false,
		rulerAngle: 0,
		setSquare: false,
		setSquareAngle: 0,
		compass: false,
		compassRadius: 100,
		mathMode: false,
		mathAutoDelayMs: DEFAULT_MATH_AUTO_DELAY_MS,
		mathDelimiters: "auto",
		mathProvider: "offline",
		mathApiKey: "",
		geminiApiKey: "",
		geminiModel: DEFAULT_GEMINI_MODEL,
		pageGuide: "A4",
		paperTemplate: "none",
		includePaperInPdf: true,
		tapToType: true,
		eraserMode: "stroke",
		eraserSize: "m",
		eraseHighlighterOnly: false,
		highlighterStraight: false,
		highlighterSnapText: true,
		lassoFilter: "both",
		selectMode: "rect",
		penDevice: false,
		localVersion: LOCAL_VERSION,
	};
}

const TOOLS: readonly ActiveTool[] = ["pen", "highlighter", "eraser", "lasso"];
const PRESETS: readonly PenPreset[] = ["thin", "dashed", "thick"];
const HL_WIDTHS: readonly HighlighterWidth[] = ["normal", "wide"];
const FEELS: readonly PenFeel[] = ["ball", "notes", "pencil", "marker", "calligraphy"];
const SLOT_STYLES: readonly PenSlotStyle[] = [...FEELS, "dashed"];
const EDGES: readonly ToolbarEdge[] = ["top", "bottom", "left", "right"];
const ERASER_MODES: readonly EraserMode[] = ["stroke", "precise"];
const ERASER_SIZES: readonly EraserSize[] = ["s", "m", "l"];
const MATH_DELIMITERS: readonly MathDelimiters[] = ["auto", "inline", "block"];
const MATH_PROVIDERS: readonly MathVisionProvider[] = ["offline", "gemini", "openai"];
const GEMINI_MODEL_VALUES: readonly GeminiModel[] = GEMINI_MODELS.map((m) => m.value);

export function sanitizeGeminiModel(v: unknown, fallback: GeminiModel = DEFAULT_GEMINI_MODEL): GeminiModel {
	if (v === "gemini-4-hydrogen") return "gemini-2.5-flash";
	if (v === "gemini-4-argon" || v === "gemini-4-neon" || v === "gemini-4-carbon") return "gemini-2.5-pro";
	if (v === "gemini-3.8-flash") return "gemini-2.5-flash-lite";
	return oneOf(GEMINI_MODEL_VALUES, v, fallback);
}
const LASSO_FILTERS: readonly LassoFilter[] = ["both", "pen", "highlighter"];
const SELECT_MODES: readonly SelectMode[] = ["rect", "lasso"];

function oneOf<T>(list: readonly T[], v: unknown, fallback: T): T {
	return list.includes(v as T) ? (v as T) : fallback;
}

function bool(v: unknown, fallback: boolean): boolean {
	return typeof v === "boolean" ? v : fallback;
}

function asObject(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function inPalette(palette: readonly PaletteColor[], v: unknown): v is string {
	return typeof v === "string" && palette.some((c) => c.value === v);
}

function isValidToolColor(palette: readonly PaletteColor[], v: unknown, legacy: boolean): v is string {
	if (inPalette(palette, v)) return true;
	return !legacy && isValidHexColor(v);
}

function sanitizePalette(raw: unknown, defaults: readonly PaletteColor[], legacy: boolean): string[] {
	const fallback = defaults.map((c) => c.value);
	if (!Array.isArray(raw) || raw.length !== fallback.length) return fallback;
	return raw.map((v, i) => (isValidToolColor(defaults, v, legacy) ? v : fallback[i]));
}

/** Clamp a pen width; returns `fallback` for anything that isn't a positive finite number. */
export function sanitizeWidth(v: unknown, fallback: number): number {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return fallback;
	return Math.min(Math.max(Math.round(n * 10) / 10, PEN_WIDTH_MIN), PEN_WIDTH_MAX);
}

/** Hold delay in ms, clamped; `fallback` for anything that isn't a finite number. */
export function sanitizeHoldMs(v: unknown, fallback = DEFAULT_HOLD_MS): number {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.round(n), HOLD_MS_MIN), HOLD_MS_MAX);
}

/** Formula auto-convert pause in ms, clamped; `fallback` for anything that isn't a finite number. */
export function sanitizeMathAutoDelayMs(v: unknown, fallback = DEFAULT_MATH_AUTO_DELAY_MS): number {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.round(n), MATH_AUTO_DELAY_MIN), MATH_AUTO_DELAY_MAX);
}

/** Sanitize per-slot preset bindings (`thin`, `dashed`, `thick`). */
export function sanitizePenSlots(raw: unknown, legacy = false): PenSlots {
	const r = asObject(raw);
	const clean = (preset: PenPreset): PenSlotConfig => {
		const slot = asObject(r[preset]);
		const style = SLOT_STYLES.includes(slot.style as PenSlotStyle) ? (slot.style as PenSlotStyle) : null;
		const color = isValidToolColor(PEN_COLORS, slot.color, legacy) ? slot.color : null;
		return { style, color };
	};
	return {
		thin: clean("thin"),
		dashed: clean("dashed"),
		thick: clean("thick"),
	};
}

/** Sanitize quick-access pen favorites (1..4 items), falling back to `DEFAULT_PEN_FAVORITES` on invalid input. */
export function sanitizePenFavorites(raw: unknown): PenFavorite[] {
	if (
		!Array.isArray(raw) ||
		raw.length === 0 ||
		raw.length > 4 ||
		raw.some((item) => !item || typeof item !== "object" || Array.isArray(item))
	) {
		return DEFAULT_PEN_FAVORITES.map((f) => ({ ...f }));
	}
	return raw.map((item, i) => {
		const def = DEFAULT_PEN_FAVORITES[i];
		const obj = item as Record<string, unknown>;
		return {
			id: typeof obj.id === "string" && obj.id.trim() !== "" ? obj.id.trim() : def.id,
			label: typeof obj.label === "string" && obj.label.trim() !== "" ? obj.label.trim() : def.label,
			feel: SLOT_STYLES.includes(obj.feel as PenSlotStyle) ? (obj.feel as PenSlotStyle) : def.feel,
			color: isValidToolColor(PEN_COLORS, obj.color, false) ? obj.color : def.color,
			width: sanitizeWidth(obj.width, def.width),
		};
	});
}

/**
 * Synced settings from `data.json` (any shape, incl. M1's). Unknown/invalid values fall back to
 * defaults; M1-only keys (penSize, highlighterSize, toolbarVisible, mouseDraws) are dropped;
 * colors outside the current palettes reset to the palette default. Stage A's "dotted" preset (and its
 * width) become "dashed".
 *
 * Migration to version 2 (Stage E), for files written before it (no/older `settingsVersion`):
 * double-tap → eraser is switched OFF (it used to default on and misfired on dotted i's; the user
 * asked for it to be opt-in) and the old 450 ms default hold delay becomes the new 500 ms default.
 */
export function sanitizeSynced(raw: unknown, opts?: { isIosApp?: boolean }): SyncedSettings {
	const isFresh = raw == null;
	const r = asObject(raw);
	const version = typeof r.settingsVersion === "number" && Number.isFinite(r.settingsVersion) ? r.settingsVersion : 1;
	const legacy = !isFresh && version < 2;
	const defaultDoubleTap = opts?.isIosApp ? true : DEFAULT_SYNCED.doubleTapEraser;
	const w = asObject(r.penWidths);
	const preset = r.penPreset === "dotted" ? "dashed" : r.penPreset;
	return {
		tool: TOOLS.includes(r.tool as ActiveTool) ? (r.tool as ActiveTool) : DEFAULT_SYNCED.tool,
		penPreset: PRESETS.includes(preset as PenPreset) ? (preset as PenPreset) : DEFAULT_SYNCED.penPreset,
		penColor: isValidToolColor(PEN_COLORS, r.penColor, legacy) ? r.penColor : DEFAULT_SYNCED.penColor,
		highlighterColor: isValidToolColor(HIGHLIGHTER_COLORS, r.highlighterColor, legacy)
			? r.highlighterColor
			: DEFAULT_SYNCED.highlighterColor,
		penPalette: sanitizePalette(r.penPalette, PEN_COLORS, legacy),
		highlighterPalette: sanitizePalette(r.highlighterPalette, HIGHLIGHTER_COLORS, legacy),
		highlighterWidth: HL_WIDTHS.includes(r.highlighterWidth as HighlighterWidth)
			? (r.highlighterWidth as HighlighterWidth)
			: DEFAULT_SYNCED.highlighterWidth,
		penFeel: FEELS.includes(r.penFeel as PenFeel) ? (r.penFeel as PenFeel) : DEFAULT_SYNCED.penFeel,
		penWidths: {
			thin: sanitizeWidth(w.thin, DEFAULT_PEN_WIDTHS.thin),
			dashed: sanitizeWidth(w.dashed ?? w.dotted, DEFAULT_PEN_WIDTHS.dashed),
			thick: sanitizeWidth(w.thick, DEFAULT_PEN_WIDTHS.thick),
		},
		penSlots: sanitizePenSlots(r.penSlots, legacy),
		penFavorites: sanitizePenFavorites(r.penFavorites),
		inkVisible: typeof r.inkVisible === "boolean" ? r.inkVisible : DEFAULT_SYNCED.inkVisible,
		shapeSnap: typeof r.shapeSnap === "boolean" ? r.shapeSnap : DEFAULT_SYNCED.shapeSnap,
		shapeHoldMs: legacy && r.shapeHoldMs === 450 ? DEFAULT_HOLD_MS : sanitizeHoldMs(r.shapeHoldMs),
		tiltShading: bool(r.tiltShading, DEFAULT_SYNCED.tiltShading),
		doubleTapEraser: legacy ? false : bool(r.doubleTapEraser, defaultDoubleTap),
		doubleTapAction: sanitizePencilGestureAction(r.doubleTapAction, DEFAULT_SYNCED.doubleTapAction),
		squeezeAction: sanitizePencilGestureAction(r.squeezeAction, DEFAULT_SYNCED.squeezeAction),
		scribbleErase: typeof r.scribbleErase === "boolean" ? r.scribbleErase : DEFAULT_SYNCED.scribbleErase,
		smoothing: SMOOTHING_LEVELS.includes(r.smoothing as SmoothingLevel)
			? (r.smoothing as SmoothingLevel)
			: DEFAULT_SYNCED.smoothing,
		inkFolder: sanitizeFolder(r.inkFolder, DEFAULT_INK_FOLDER),
		screenshotFolder: sanitizeFolder(r.screenshotFolder, DEFAULT_SCREENSHOT_FOLDER),
		defaultExportStyle: oneOf(EXPORT_STYLES, r.defaultExportStyle, DEFAULT_SYNCED.defaultExportStyle),
		docExportFont: oneOf(DOC_FONTS, r.docExportFont, DEFAULT_SYNCED.docExportFont),
		settingsVersion: SETTINGS_VERSION,
	};
}

/** A stored toolbar position, or null when missing/invalid (fractions are clamped to 0..1). */
export function sanitizeToolbarPos(raw: unknown): ToolbarPos | null {
	const r = asObject(raw);
	const ok = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
	if (!ok(r.x) || !ok(r.y)) return null;
	const c = (v: number) => Math.min(Math.max(v, 0), 1);
	return { x: c(r.x), y: c(r.y) };
}

/**
 * Per-device settings from local storage (`null`/garbage ⇒ platform defaults).
 *
 * Migration to version 2 (Stage F), desktop only: a stored `toolbarVisible: false` from before is
 * dropped (→ shown). Every local save wrote all keys, so `false` there is almost always the old
 * "hidden on desktop" default rather than a choice — and it hid the old drawing toolbar, not the
 * new slim Select toolbar. Hiding it again (ribbon, command, settings) is stored with version 2 and
 * sticks. Mobile values are kept as they are.
 */
export function needsLocalMigration(raw: unknown): boolean {
	const r = asObject(raw);
	return Object.keys(r).length > 0 && !(typeof r.localVersion === "number" && r.localVersion >= LOCAL_VERSION);
}

export function sanitizeLocal(raw: unknown, isMobile: boolean): LocalSettings {
	const r = asObject(raw);
	const d = defaultLocal(isMobile);
	const preStageF = needsLocalMigration(raw);
	return {
		toolbarVisible:
			typeof r.toolbarVisible === "boolean" && !(preStageF && !isMobile && !r.toolbarVisible) ? r.toolbarVisible : d.toolbarVisible,
		// Mouse drawing is a desktop-only option.
		paperInput: r.paperInput === "text" || r.paperInput === "off" ? r.paperInput : "ink",
		mouseDraws: !isMobile && typeof r.mouseDraws === "boolean" ? r.mouseDraws : false,
		includeInkInPdf: bool(r.includeInkInPdf, d.includeInkInPdf),
		toolbarPos: sanitizeToolbarPos(r.toolbarPos),
		toolbarCollapsed: bool(r.toolbarCollapsed, d.toolbarCollapsed),
		toolbarEdge: oneOf(EDGES, r.toolbarEdge, d.toolbarEdge),
		penShape: oneOf(DRAW_SHAPES, r.penShape, d.penShape),
		ruler: r.compass !== true && r.setSquare !== true && bool(r.ruler, d.ruler),
		rulerAngle: typeof r.rulerAngle === "number" && Number.isFinite(r.rulerAngle)
			? ((Math.round(r.rulerAngle * 2) / 2 % 360) + 360) % 360 : d.rulerAngle,
		setSquare: r.compass !== true && r.ruler !== true && bool(r.setSquare, d.setSquare),
		setSquareAngle: typeof r.setSquareAngle === "number" && Number.isFinite(r.setSquareAngle)
			? ((Math.round(r.setSquareAngle * 2) / 2 % 360) + 360) % 360 : d.setSquareAngle,
		compass: bool(r.compass, d.compass),
		compassRadius: typeof r.compassRadius === "number" && Number.isFinite(r.compassRadius)
			? Math.max(40, Math.min(200, Math.round(r.compassRadius))) : d.compassRadius,
		mathMode: bool(r.mathMode, d.mathMode),
		mathAutoDelayMs: sanitizeMathAutoDelayMs(r.mathAutoDelayMs, d.mathAutoDelayMs),
		mathDelimiters: oneOf(MATH_DELIMITERS, r.mathDelimiters, d.mathDelimiters),
		mathProvider: oneOf(MATH_PROVIDERS, r.mathProvider, d.mathProvider),
		mathApiKey: typeof r.mathApiKey === "string" ? r.mathApiKey : d.mathApiKey,
		geminiApiKey: typeof r.geminiApiKey === "string" ? r.geminiApiKey : d.geminiApiKey,
		geminiModel: sanitizeGeminiModel(r.geminiModel, d.geminiModel),
		pageGuide: oneOf(PAGE_GUIDE_FORMATS, r.pageGuide, d.pageGuide),
		paperTemplate: sanitizePaperTemplate(r.paperTemplate, d.paperTemplate),
		includePaperInPdf: bool(r.includePaperInPdf, d.includePaperInPdf),
		tapToType: bool(r.tapToType, d.tapToType),
		eraserMode: oneOf(ERASER_MODES, r.eraserMode, d.eraserMode),
		eraserSize: oneOf(ERASER_SIZES, r.eraserSize, d.eraserSize),
		eraseHighlighterOnly: bool(r.eraseHighlighterOnly, d.eraseHighlighterOnly),
		highlighterStraight: bool(r.highlighterStraight, d.highlighterStraight),
		highlighterSnapText: bool(r.highlighterSnapText, d.highlighterSnapText),
		lassoFilter: oneOf(LASSO_FILTERS, r.lassoFilter, d.lassoFilter),
		selectMode: oneOf(SELECT_MODES, r.selectMode, d.selectMode),
		penDevice: !isMobile && bool(r.penDevice, d.penDevice),
		localVersion: LOCAL_VERSION,
	};
}

/** Only the per-device keys (what goes into local storage). */
export function localOnly(s: PencilSettings): LocalSettings {
	return splitPatch(s).local as LocalSettings;
}

/** Split a settings patch into its synced and per-device parts. */
export function splitPatch(patch: Partial<PencilSettings>): {
	synced: Partial<SyncedSettings>;
	local: Partial<LocalSettings>;
} {
	const synced: Record<string, unknown> = {};
	const local: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(patch)) {
		if ((LOCAL_KEYS as readonly string[]).includes(k)) local[k] = v;
		else synced[k] = v;
	}
	return { synced: synced, local: local };
}

/** Only the synced keys (what goes into data.json). */
export function syncedOnly(s: PencilSettings): SyncedSettings {
	return splitPatch(s).synced as SyncedSettings;
}

export interface StrokeParams {
	tool: Tool;
	color: string;
	size: number;
	/** Pens only. */
	style?: PenStyle;
}

export const PEN_SLOT_STYLE_LABELS: Readonly<Record<PenSlotStyle, string>> = {
	ball: "Ballpoint",
	notes: "Fountain",
	pencil: "Pencil",
	marker: "Marker",
	calligraphy: "Calligraphy",
	dashed: "Dashed",
};

/** Resolved stroke style for a preset slot, falling back to `penFeel` (or `"dashed"` for `dashed`). */
export function effectivePenStyle(s: Pick<SyncedSettings, "penFeel" | "penSlots">, preset: PenPreset): PenSlotStyle {
	const custom = s.penSlots?.[preset]?.style;
	if (custom) return custom;
	return preset === "dashed" ? "dashed" : s.penFeel;
}

/** Resolved color for a preset slot (`"ink"` or hex), falling back to the shared `penColor`. */
export function effectivePenColor(s: Pick<SyncedSettings, "penColor" | "penSlots">, preset: PenPreset): string {
	return s.penSlots?.[preset]?.color ?? s.penColor;
}

/** Patch to switch the active pen preset slot and sync `penFeel` if the target slot binds a feel. */
export function selectPenPresetPatch(s: SyncedSettings, preset: PenPreset): Partial<SyncedSettings> {
	const slotStyle = s.penSlots?.[preset]?.style;
	if (slotStyle && slotStyle !== "dashed") {
		return { penPreset: preset, penFeel: slotStyle };
	}
	return { penPreset: preset };
}

/**
 * Bind `style` to `preset`, preserving the previous `penFeel` on any other uncustomized non-dashed
 * slot so changing one slot's feel doesn't silently alter the others.
 */
export function setPenSlotStylePatch(
	s: SyncedSettings,
	preset: PenPreset,
	style: PenSlotStyle,
): Partial<SyncedSettings> {
	const slots = clonePenSlots(s.penSlots ?? DEFAULT_PEN_SLOTS);
	for (const k of PRESETS) {
		if (k !== preset && k !== "dashed" && slots[k].style === null) {
			slots[k].style = s.penFeel;
		}
	}
	slots[preset].style = style;
	return style === "dashed" ? { penSlots: slots } : { penSlots: slots, penFeel: style };
}

/** Pin (`color !== null`) or unpin (`color === null`) a color on a pen preset slot. */
export function pinPenSlotColorPatch(
	s: SyncedSettings,
	preset: PenPreset,
	color: string | null,
): Partial<SyncedSettings> {
	const slots = clonePenSlots(s.penSlots ?? DEFAULT_PEN_SLOTS);
	slots[preset].color = color;
	return { penSlots: slots };
}

/** Apply a chosen pen color to the active preset's pinned color (if pinned) or shared `penColor`. */
export function applyPenColorPatch(s: SyncedSettings, color: string): Partial<SyncedSettings> {
	const activeSlot = s.penSlots?.[s.penPreset];
	if (activeSlot && activeSlot.color !== null) {
		const slots = clonePenSlots(s.penSlots);
		slots[s.penPreset].color = color;
		return { penSlots: slots };
	}
	return { penColor: color };
}

/** Apply a saved favorite onto the active pen preset slot (width, feel/style, and color). */
export function applyPenFavoritePatch(s: SyncedSettings, fav: PenFavorite): Partial<SyncedSettings> {
	const stylePatch = setPenSlotStylePatch(s, s.penPreset, fav.feel);
	const slots = clonePenSlots(stylePatch.penSlots ?? s.penSlots);
	const colorPinned = slots[s.penPreset].color !== null;
	if (colorPinned) slots[s.penPreset].color = fav.color;
	return {
		...stylePatch,
		penSlots: slots,
		tool: "pen",
		penWidths: { ...s.penWidths, [s.penPreset]: fav.width },
		...(colorPinned ? {} : { penColor: fav.color }),
	};
}

/** Save the current pen slot's `{ feel, color, width }` into `penFavorites` (up to 4 entries). */
export function saveCurrentPenFavoritePatch(s: SyncedSettings): Partial<SyncedSettings> {
	const feel = effectivePenStyle(s, s.penPreset);
	const color = effectivePenColor(s, s.penPreset);
	const width = s.penWidths[s.penPreset];
	const label = PEN_SLOT_STYLE_LABELS[feel];
	const matchIdx = s.penFavorites.findIndex(
		(f) => f.feel === feel && f.color.toLowerCase() === color.toLowerCase(),
	);
	let next: PenFavorite[];
	if (matchIdx >= 0) {
		next = s.penFavorites.map((f, i) => (i === matchIdx ? { ...f, label, width } : f));
	} else if (s.penFavorites.length < 4) {
		next = [...s.penFavorites, { id: `fav-${s.penFavorites.length + 1}`, label, feel, color, width }];
	} else {
		const lastIdx = s.penFavorites.length - 1;
		next = s.penFavorites.map((f, i) => (i === lastIdx ? { ...f, label, feel, color, width } : f));
	}
	return { penFavorites: next };
}

/** Parameters for a new stroke drawn with `tool` under the current settings. */
export function strokeParams(s: SyncedSettings, tool: Tool): StrokeParams {
	if (tool === "highlighter") {
		return { tool, color: s.highlighterColor, size: HIGHLIGHTER_WIDTHS[s.highlighterWidth] };
	}
	const size = s.penWidths[s.penPreset];
	const style: PenStyle = effectivePenStyle(s, s.penPreset);
	const color = effectivePenColor(s, s.penPreset);
	return { tool, color, size, style };
}

/**
 * A toolbar tool button was tapped (Stage E): the first tap on an inactive tool selects it; a tap on
 * the already-active tool opens (or closes) that tool's settings popover. (Replaces A2's "re-tap the
 * eraser to return to the previous tool".)
 */
export function toolTap(current: ActiveTool, tapped: ActiveTool): { select: ActiveTool } | { popover: ActiveTool } {
	return tapped === current ? { popover: tapped } : { select: tapped };
}

/** "Toggle eraser" (command, Pencil double-tap): current tool ↔ eraser. */
export function toggleEraser(current: ActiveTool, previous: ActiveTool | null): ActiveTool {
	if (current !== "eraser") return "eraser";
	return previous && previous !== "eraser" ? previous : "pen";
}

/** Can the eraser (under the current options) erase a stroke of this tool? */
export function erasable(tool: Tool, highlighterOnly: boolean): boolean {
	return !highlighterOnly || tool === "highlighter";
}

/** Does the lasso (under the current filter) select a stroke of this tool? */
export function lassoSelects(tool: Tool, filter: LassoFilter): boolean {
	return filter === "both" || filter === tool;
}

/** Return true when `key` uses the OpenAI secret key prefix (`sk-...`). */
export function isOpenAiApiKey(key: string): boolean {
	return key.trim().startsWith("sk-");
}

/**
 * Resolve the API key to use for Gemini requests (AI Assistant or Gemini Vision LaTeX).
 * Strictly separates OpenAI keys from Gemini endpoints: `mathApiKey` is only used as a fallback
 * when `mathProvider === "gemini"` and it does not look like an OpenAI key (`sk-...`).
 */
export function resolveGeminiApiKey(opts: {
	geminiApiKey?: string;
	mathProvider?: MathVisionProvider;
	mathApiKey?: string;
}): string {
	const geminiKey = (opts.geminiApiKey ?? "").trim();
	if (geminiKey) return geminiKey;
	if (opts.mathProvider === "gemini") {
		const mathKey = (opts.mathApiKey ?? "").trim();
		if (mathKey && !isOpenAiApiKey(mathKey)) return mathKey;
	}
	return "";
}
