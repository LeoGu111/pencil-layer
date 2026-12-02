import { describe, expect, it } from "vitest";
import {
	DEFAULT_GEMINI_MODEL,
	DEFAULT_MATH_AUTO_DELAY_MS,
	DEFAULT_PEN_FAVORITES,
	DEFAULT_PEN_SLOTS,
	DEFAULT_PEN_WIDTHS,
	DEFAULT_SYNCED,
	GEMINI_MODELS,
	HIGHLIGHTER_COLORS,
	HIGHLIGHTER_WIDTHS,
	MATH_AUTO_DELAY_MAX,
	MATH_AUTO_DELAY_MIN,
	PEN_COLORS,
	SETTINGS_VERSION,
	applyPenColorPatch,
	applyPenFavoritePatch,
	defaultLocal,
	effectivePenColor,
	effectivePenStyle,
	erasable,
	lassoSelects,
	localOnly,
	pinPenSlotColorPatch,
	toolTap,
	sanitizeGeminiModel,
	sanitizeHoldMs,
	sanitizeLocal,
	sanitizeMathAutoDelayMs,
	sanitizePenFavorites,
	sanitizePenSlots,
	saveCurrentPenFavoritePatch,
	selectPenPresetPatch,
	setPenSlotStylePatch,
	needsLocalMigration,
	resolveGeminiApiKey,
	sanitizeSynced,
	sanitizeFolder,
	sanitizeWidth,
	splitPatch,
	strokeParams,
	syncedOnly,
	toggleEraser,
} from "../src/settings";

describe("palettes", () => {
	it("pen colors are in the specified order, starting with theme ink", () => {
		expect(PEN_COLORS.map((c) => c.value)).toEqual(["ink", "#FF0000", "#03468F", "#F59A23", "#93419C", "#007355", "#F65353"]);
	});
	it("highlighter colors are the four neons", () => {
		expect(HIGHLIGHTER_COLORS.map((c) => c.value)).toEqual(["#39FF14", "#FFF01F", "#BC13FE", "#1F51FF"]);
	});
});

describe("defaults", () => {
	it("pen widths match GoodNotes on-screen thickness", () => {
		expect(DEFAULT_PEN_WIDTHS).toEqual({ thin: 1.6, dashed: 1.6, thick: 2.7 });
	});
	it("default pen is a thin black ballpoint", () => {
		expect(DEFAULT_SYNCED).toMatchObject({ tool: "pen", penPreset: "thin", penColor: "ink", penFeel: "ball" });
	});
	it("toolbar is shown on desktop (Stage F slim Select bar) and on mobile; mouse draws off", () => {
		expect(defaultLocal(false)).toMatchObject({ toolbarVisible: true, mouseDraws: false, toolbarPos: null, toolbarCollapsed: false });
		expect(defaultLocal(true)).toMatchObject({ toolbarVisible: true, mouseDraws: false, toolbarPos: null, toolbarCollapsed: false });
	});
});

describe("sanitizeSynced", () => {
	it("returns defaults for nothing / garbage", () => {
		for (const raw of [null, undefined, 42, "x", []]) expect(sanitizeSynced(raw)).toEqual(DEFAULT_SYNCED);
	});

	it("migrates M1 data.json: drops per-device and size keys, resets off-palette colors", () => {
		const m1 = {
			tool: "highlighter",
			penColor: "#2563eb",
			highlighterColor: "#facc15",
			penSize: "L",
			highlighterSize: "S",
			mouseDraws: true,
			inkVisible: false,
			toolbarVisible: true,
		};
		const s = sanitizeSynced(m1);
		expect(s.tool).toBe("highlighter");
		expect(s.penColor).toBe("ink");
		expect(s.highlighterColor).toBe(HIGHLIGHTER_COLORS[0].value);
		expect(s.inkVisible).toBe(false);
		expect(s).not.toHaveProperty("toolbarVisible");
		expect(s).not.toHaveProperty("mouseDraws");
		expect(s).not.toHaveProperty("penSize");
	});

	it("keeps valid values", () => {
		const s = sanitizeSynced({
			tool: "eraser",
			penPreset: "dashed",
			penColor: "#93419C",
			highlighterColor: "#BC13FE",
			highlighterWidth: "wide",
			penFeel: "notes",
			penWidths: { thin: 1.2, dashed: 2, thick: 3.333 },
		});
		expect(s).toMatchObject({
			tool: "eraser",
			penPreset: "dashed",
			penColor: "#93419C",
			highlighterColor: "#BC13FE",
			highlighterWidth: "wide",
			penFeel: "notes",
			penWidths: { thin: 1.2, dashed: 2, thick: 3.3 },
		});
	});

	it("migrates Stage A's dotted preset and width to dashed", () => {
		const s = sanitizeSynced({ penPreset: "dotted", penWidths: { thin: 1.6, dotted: 2.2, thick: 2.7 } });
		expect(s.penPreset).toBe("dashed");
		expect(s.penWidths).toEqual({ thin: 1.6, dashed: 2.2, thick: 2.7 });
		expect(s.penWidths).not.toHaveProperty("dotted");
	});

	it("repairs invalid widths individually", () => {
		const s = sanitizeSynced({ penWidths: { thin: -1, dashed: "abc", thick: 999 } });
		expect(s.penWidths).toEqual({ thin: 1.6, dashed: 1.6, thick: 20 });
	});

	it("applies iOS doubleTapEraser default only on fresh installs or missing keys, preserving explicit user choices across migrations", () => {
		// Fresh install
		expect(sanitizeSynced(null, { isIosApp: true })).toMatchObject({ scribbleErase: true, doubleTapEraser: true, settingsVersion: SETTINGS_VERSION });
		expect(sanitizeSynced(undefined, { isIosApp: true })).toMatchObject({ scribbleErase: true, doubleTapEraser: true, settingsVersion: SETTINGS_VERSION });
		expect(sanitizeSynced(null, { isIosApp: false })).toMatchObject({ scribbleErase: true, doubleTapEraser: false, settingsVersion: SETTINGS_VERSION });

		// Existing v2 / v3 settings with explicit false choices must survive schema upgrades
		for (const version of [2, 3]) {
			expect(
				sanitizeSynced({ settingsVersion: version, scribbleErase: false, doubleTapEraser: false }, { isIosApp: true }),
			).toMatchObject({ scribbleErase: false, doubleTapEraser: false, settingsVersion: SETTINGS_VERSION });
			expect(
				sanitizeSynced({ settingsVersion: version, scribbleErase: false, doubleTapEraser: false }, { isIosApp: false }),
			).toMatchObject({ scribbleErase: false, doubleTapEraser: false, settingsVersion: SETTINGS_VERSION });
		}

		// Legacy v1 data.json still runs Stage E migration for doubleTapEraser/450ms while preserving explicit scribbleErase: false
		expect(
			sanitizeSynced({ doubleTapEraser: true, shapeHoldMs: 450, scribbleErase: false }, { isIosApp: true }),
		).toMatchObject({ doubleTapEraser: false, shapeHoldMs: 500, scribbleErase: false, settingsVersion: SETTINGS_VERSION });
	});
});

describe("sanitizeMathAutoDelayMs", () => {
	it("returns fallback for blank, non-numeric, or non-finite inputs", () => {
		for (const bad of ["", "   ", "abc", null, undefined, NaN, Infinity, -Infinity, false, true]) {
			expect(sanitizeMathAutoDelayMs(bad)).toBe(DEFAULT_MATH_AUTO_DELAY_MS);
			expect(Number.isNaN(sanitizeMathAutoDelayMs(bad, NaN))).toBe(true);
		}
	});

	it("clamps to [MATH_AUTO_DELAY_MIN, MATH_AUTO_DELAY_MAX] and rounds fractional values", () => {
		expect(sanitizeMathAutoDelayMs(-100)).toBe(MATH_AUTO_DELAY_MIN);
		expect(sanitizeMathAutoDelayMs("-100")).toBe(MATH_AUTO_DELAY_MIN);
		expect(sanitizeMathAutoDelayMs(0)).toBe(MATH_AUTO_DELAY_MIN);
		expect(sanitizeMathAutoDelayMs("0")).toBe(MATH_AUTO_DELAY_MIN);
		expect(sanitizeMathAutoDelayMs(1)).toBe(MATH_AUTO_DELAY_MIN);
		expect(sanitizeMathAutoDelayMs("599")).toBe(MATH_AUTO_DELAY_MIN);

		expect(sanitizeMathAutoDelayMs(3501)).toBe(MATH_AUTO_DELAY_MAX);
		expect(sanitizeMathAutoDelayMs("9999")).toBe(MATH_AUTO_DELAY_MAX);

		expect(sanitizeMathAutoDelayMs(1234.6)).toBe(1235);
		expect(sanitizeMathAutoDelayMs("1234.6")).toBe(1235);

		expect(sanitizeMathAutoDelayMs(600)).toBe(600);
		expect(sanitizeMathAutoDelayMs(1200)).toBe(1200);
		expect(sanitizeMathAutoDelayMs(3500)).toBe(3500);
		expect(sanitizeMathAutoDelayMs(" 1800 ")).toBe(1800);
	});
});

describe("sanitizeWidth", () => {
	it("parses strings from the settings text field and clamps", () => {
		expect(sanitizeWidth("2.25", 1)).toBe(2.3);
		expect(sanitizeWidth("0.1", 1)).toBe(0.5);
		expect(sanitizeWidth("", 1)).toBe(1);
		expect(Number.isNaN(sanitizeWidth("x", NaN))).toBe(true);
	});
});

describe("sanitizeLocal", () => {
	it("uses platform defaults when nothing is stored", () => {
		expect(sanitizeLocal(null, false).toolbarVisible).toBe(true);
		expect(sanitizeLocal(null, true).toolbarVisible).toBe(true);
	});
	it("keeps stored values; mouse draws is forced off on mobile", () => {
		expect(sanitizeLocal({ toolbarVisible: true, mouseDraws: true }, false)).toMatchObject({ toolbarVisible: true, mouseDraws: true });
		expect(sanitizeLocal({ toolbarVisible: false, mouseDraws: true }, true)).toMatchObject({ toolbarVisible: false, mouseDraws: false });
		expect(sanitizeLocal({ toolbarVisible: false, localVersion: 2 }, false).toolbarVisible).toBe(false);
	});
	it("keeps the floating toolbar position/collapsed state (per device), repairing garbage", () => {
		expect(sanitizeLocal({ toolbarPos: { x: 0.25, y: 0.9 }, toolbarCollapsed: true }, true)).toMatchObject({
			toolbarPos: { x: 0.25, y: 0.9 },
			toolbarCollapsed: true,
		});
		expect(sanitizeLocal({ toolbarPos: { x: 5, y: -1 } }, true).toolbarPos).toEqual({ x: 1, y: 0 });
		expect(sanitizeLocal({ toolbarPos: { x: "a", y: 1 }, toolbarCollapsed: "yes" }, true)).toMatchObject({
			toolbarPos: null,
			toolbarCollapsed: false,
		});
		const { local, synced } = splitPatch({ toolbarPos: null, toolbarCollapsed: true, smoothing: "strong" });
		expect(Object.keys(local).sort()).toEqual(["toolbarCollapsed", "toolbarPos"]);
		expect(synced).toEqual({ smoothing: "strong" });
	});
	it("Stage D: include ink in PDF export is per device, default on", () => {
		expect(sanitizeLocal(null, false).includeInkInPdf).toBe(true);
		expect(sanitizeLocal(null, true).includeInkInPdf).toBe(true);
		expect(sanitizeLocal({ includeInkInPdf: false }, true).includeInkInPdf).toBe(false);
		expect(sanitizeLocal({ includeInkInPdf: "no" }, false).includeInkInPdf).toBe(true);
		expect(splitPatch({ includeInkInPdf: false }).local).toEqual({ includeInkInPdf: false });
	});
	it("Stage K: page view is gone (a stored value is ignored)", () => {
		expect("pageView" in sanitizeLocal({ pageView: true }, true)).toBe(false);
	});
	it("document-style export: font and default style are synced, sanitized, default themed/serif", () => {
		expect(sanitizeSynced(null)).toMatchObject({ defaultExportStyle: "themed", docExportFont: "serif" });
		expect(sanitizeSynced({ defaultExportStyle: "document", docExportFont: "sans" })).toMatchObject({ defaultExportStyle: "document", docExportFont: "sans" });
		expect(sanitizeSynced({ defaultExportStyle: "word", docExportFont: "comic" })).toMatchObject({ defaultExportStyle: "themed", docExportFont: "serif" });
		expect(splitPatch({ docExportFont: "sans", defaultExportStyle: "document" }).synced).toEqual({ docExportFont: "sans", defaultExportStyle: "document" });
	});
	it("smoothing defaults to medium and rejects unknown levels", () => {
		expect(sanitizeSynced(null).smoothing).toBe("medium");
		expect(sanitizeSynced({ smoothing: "light" }).smoothing).toBe("light");
		expect(sanitizeSynced({ smoothing: "max" }).smoothing).toBe("medium");
	});
});

describe("splitPatch / syncedOnly", () => {
	it("routes per-device keys to local storage and the rest to data.json", () => {
		const { synced, local } = splitPatch({ toolbarVisible: true, tool: "pen", mouseDraws: false, penColor: "ink" });
		expect(local).toEqual({ toolbarVisible: true, mouseDraws: false });
		expect(synced).toEqual({ tool: "pen", penColor: "ink" });
	});
	it("syncedOnly never contains device keys", () => {
		const s = syncedOnly({ ...DEFAULT_SYNCED, ...defaultLocal(true), toolbarPos: { x: 0.2, y: 1 }, toolbarCollapsed: true });
		expect(s).toEqual(DEFAULT_SYNCED);
		expect(localOnly({ ...DEFAULT_SYNCED, ...defaultLocal(false) })).toEqual(defaultLocal(false));
	});
});

describe("strokeParams", () => {
	const base = { ...DEFAULT_SYNCED };
	it("pen presets map to widths and styles", () => {
		expect(strokeParams({ ...base, penPreset: "thin" }, "pen")).toEqual({ tool: "pen", color: "ink", size: 1.6, style: "ball" });
		expect(strokeParams({ ...base, penPreset: "thick" }, "pen")).toMatchObject({ size: 2.7, style: "ball" });
		expect(strokeParams({ ...base, penPreset: "dashed" }, "pen")).toMatchObject({ size: 1.6, style: "dashed" });
	});
	it("Notes feel applies to thin/thick but dashed stays ballpoint", () => {
		const notes = { ...base, penFeel: "notes" as const };
		expect(strokeParams({ ...notes, penPreset: "thin" }, "pen").style).toBe("notes");
		expect(strokeParams({ ...notes, penPreset: "thick" }, "pen").style).toBe("notes");
		expect(strokeParams({ ...notes, penPreset: "dashed" }, "pen").style).toBe("dashed");
	});
	it("uses custom widths", () => {
		expect(strokeParams({ ...base, penWidths: { thin: 1, dashed: 2, thick: 3 }, penPreset: "dashed" }, "pen").size).toBe(2);
	});
	it("highlighter has no style and uses its own width/color", () => {
		const p = strokeParams({ ...base, highlighterWidth: "wide", highlighterColor: "#FFF01F" }, "highlighter");
		expect(p).toEqual({ tool: "highlighter", color: "#FFF01F", size: HIGHLIGHTER_WIDTHS.wide });
	});
});

describe("toolTap (Stage E)", () => {
	it("first tap on an inactive tool selects it", () => {
		expect(toolTap("pen", "eraser")).toEqual({ select: "eraser" });
		expect(toolTap("eraser", "pen")).toEqual({ select: "pen" });
	});
	it("tap on the active tool opens its popover (no more eraser → previous tool)", () => {
		expect(toolTap("eraser", "eraser")).toEqual({ popover: "eraser" });
		expect(toolTap("lasso", "lasso")).toEqual({ popover: "lasso" });
	});
});

describe("Stage E tool options", () => {
	it("defaults: stroke eraser M, erases everything, freehand highlighter, lasso selects both", () => {
		expect(defaultLocal(true)).toMatchObject({
			toolbarEdge: "bottom",
			eraserMode: "stroke",
			eraserSize: "m",
			eraseHighlighterOnly: false,
			highlighterStraight: false,
			highlighterSnapText: true,
			lassoFilter: "both",
		});
	});
	it("are per device and sanitized", () => {
		const { local, synced } = splitPatch({ eraserMode: "precise", lassoFilter: "pen", toolbarEdge: "left", penFeel: "notes" });
		expect(Object.keys(local).sort()).toEqual(["eraserMode", "lassoFilter", "toolbarEdge"]);
		expect(synced).toEqual({ penFeel: "notes" });
		expect(
			sanitizeLocal({ eraserMode: "precise", eraserSize: "l", eraseHighlighterOnly: true, highlighterStraight: true, lassoFilter: "highlighter", toolbarEdge: "right" }, true),
		).toMatchObject({ eraserMode: "precise", eraserSize: "l", eraseHighlighterOnly: true, highlighterStraight: true, lassoFilter: "highlighter", toolbarEdge: "right" });
		expect(sanitizeLocal({ eraserMode: "x", eraserSize: 3, lassoFilter: "all", toolbarEdge: "middle", highlighterSnapText: "no" }, true)).toMatchObject({
			eraserMode: "stroke",
			eraserSize: "m",
			lassoFilter: "both",
			toolbarEdge: "bottom",
			highlighterSnapText: true,
		});
	});
	it("eraser and lasso filters", () => {
		expect(erasable("pen", false)).toBe(true);
		expect(erasable("pen", true)).toBe(false);
		expect(erasable("highlighter", true)).toBe(true);
		expect(lassoSelects("pen", "both")).toBe(true);
		expect(lassoSelects("highlighter", "pen")).toBe(false);
		expect(lassoSelects("highlighter", "highlighter")).toBe(true);
	});
});

describe("Stage B settings", () => {
	it("defaults: shape snap on (500 ms), double-tap eraser OFF, scribble erase ON", () => {
		const d = sanitizeSynced(null);
		expect(d.shapeSnap).toBe(true);
		expect(d.shapeHoldMs).toBe(500);
		expect(d.doubleTapEraser).toBe(false);
		expect(d.scribbleErase).toBe(true);
	});

	it("migrates pre-Stage-E data.json once: double-tap off, 450 ms default → 500 ms", () => {
		const old = sanitizeSynced({ doubleTapEraser: true, shapeHoldMs: 450 });
		expect(old).toMatchObject({ doubleTapEraser: false, shapeHoldMs: 500, settingsVersion: 4 });
		// A custom hold delay is kept.
		expect(sanitizeSynced({ shapeHoldMs: 700 }).shapeHoldMs).toBe(700);
		// Version 2 files keep what the user chose.
		expect(sanitizeSynced({ settingsVersion: 2, doubleTapEraser: true, shapeHoldMs: 450 })).toMatchObject({ doubleTapEraser: true, shapeHoldMs: 450 });
	});

	it("keeps valid values and repairs invalid ones", () => {
		const s = sanitizeSynced({ settingsVersion: 2, shapeSnap: false, shapeHoldMs: 700, doubleTapEraser: true, scribbleErase: true, tool: "lasso" });
		expect(s).toMatchObject({ shapeSnap: false, shapeHoldMs: 700, doubleTapEraser: true, scribbleErase: true, tool: "lasso" });
		const bad = sanitizeSynced({ shapeSnap: "yes", shapeHoldMs: "abc", scribbleErase: 1 });
		expect(bad).toMatchObject({ shapeSnap: true, shapeHoldMs: 500, scribbleErase: true });
	});

	it("hold delay is clamped and parsed from text", () => {
		expect(sanitizeHoldMs("600")).toBe(600);
		expect(sanitizeHoldMs(10)).toBe(200);
		expect(sanitizeHoldMs(99999)).toBe(1500);
		expect(sanitizeHoldMs(NaN, 333)).toBe(333);
	});

	it("new keys are synced (data.json), not per device", () => {
		const { synced, local } = splitPatch({ shapeSnap: false, scribbleErase: true });
		expect(Object.keys(local)).toEqual([]);
		expect(Object.keys(synced).sort()).toEqual(["scribbleErase", "shapeSnap"]);
	});

	it("toggleEraser: tool ↔ eraser", () => {
		expect(toggleEraser("pen", null)).toBe("eraser");
		expect(toggleEraser("lasso", "pen")).toBe("eraser");
		expect(toggleEraser("eraser", "highlighter")).toBe("highlighter");
		expect(toggleEraser("eraser", "lasso")).toBe("lasso");
		expect(toggleEraser("eraser", null)).toBe("pen");
	});
});

describe("Stage F per-device settings", () => {
	it("select mode defaults to rectangle and is per device", () => {
		expect(defaultLocal(false).selectMode).toBe("rect");
		expect(sanitizeLocal({ selectMode: "lasso" }, false).selectMode).toBe("lasso");
		expect(sanitizeLocal({ selectMode: "circle" }, false).selectMode).toBe("rect");
		expect(Object.keys(splitPatch({ selectMode: "lasso" }).local)).toEqual(["selectMode"]);
	});
	it("migrates pre-Stage-F desktop storage: the old hidden default becomes shown", () => {
		// Every local save wrote all keys, so false here was (almost always) the old desktop default.
		expect(needsLocalMigration({ toolbarVisible: false, mouseDraws: false })).toBe(true);
		expect(sanitizeLocal({ toolbarVisible: false, mouseDraws: false }, false).toolbarVisible).toBe(true);
		expect(sanitizeLocal({ toolbarVisible: true }, false).toolbarVisible).toBe(true);
		// Mobile values are kept.
		expect(sanitizeLocal({ toolbarVisible: false }, true).toolbarVisible).toBe(false);
		// Once migrated (version 2 written), hiding sticks.
		expect(needsLocalMigration({ toolbarVisible: false, localVersion: 2 })).toBe(false);
		expect(sanitizeLocal({ toolbarVisible: false, localVersion: 2 }, false).toolbarVisible).toBe(false);
		// Nothing stored: nothing to migrate; output always carries the current version.
		expect(needsLocalMigration(null)).toBe(false);
		expect(sanitizeLocal({ toolbarVisible: false }, false).localVersion).toBe(2);
	});
});

describe("folder settings", () => {
	it("default to the folders used before they were configurable", () => {
		expect(sanitizeSynced(null).inkFolder).toBe("Attachments/Ink");
		expect(sanitizeSynced({}).screenshotFolder).toBe("Attachments/Screenshots");
	});
	it("are kept (normalized) when valid", () => {
		const s = sanitizeSynced({ inkFolder: " /Ink data//sub/ ", screenshotFolder: "Pics\\Shots" });
		expect(s.inkFolder).toBe("Ink data/sub");
		expect(s.screenshotFolder).toBe("Pics/Shots");
	});
	it("fall back for empty, hidden, out-of-vault or non-string values", () => {
		for (const v of ["", "  ", "/", ".pencil", "a/.hidden", "../x", 5, null]) expect(sanitizeFolder(v, "D")).toBe("D");
		expect(sanitizeFolder("./a/./b", "D")).toBe("a/b");
	});
	it("are synced, not per device", () => {
		expect(Object.keys(splitPatch({ inkFolder: "X", screenshotFolder: "Y" }).synced)).toEqual(["inkFolder", "screenshotFolder"]);
	});
});

describe("penDevice (desktop pen detected)", () => {
	it("defaults off, is per device, and never applies on mobile", () => {
		expect(sanitizeLocal(null, false).penDevice).toBe(false);
		expect(sanitizeLocal({ penDevice: true }, false).penDevice).toBe(true);
		expect(sanitizeLocal({ penDevice: true }, true).penDevice).toBe(false);
		expect(Object.keys(splitPatch({ penDevice: true }).local)).toEqual(["penDevice"]);
	});
});

describe("Apple Pencil feel, tilt & gestures settings", () => {
	it("supports pencil/marker/calligraphy feel, tiltShading, doubleTapAction, and squeezeAction", () => {
		const d = sanitizeSynced(null);
		expect(d.settingsVersion).toBe(4);
		expect(d.tiltShading).toBe(true);
		expect(d.doubleTapAction).toBe("eraser");
		expect(d.squeezeAction).toBe("palette");

		const custom = sanitizeSynced({
			settingsVersion: 4,
			penFeel: "pencil",
			tiltShading: false,
			doubleTapAction: "previous-tool",
			squeezeAction: "undo",
		});
		expect(custom).toMatchObject({
			settingsVersion: 4,
			penFeel: "pencil",
			tiltShading: false,
			doubleTapAction: "previous-tool",
			squeezeAction: "undo",
		});
		expect(sanitizeSynced({ penFeel: "marker" }).penFeel).toBe("marker");
		expect(sanitizeSynced({ penFeel: "calligraphy" }).penFeel).toBe("calligraphy");

		const invalid = sanitizeSynced({
			penFeel: "crayon",
			tiltShading: "yes",
			doubleTapAction: "fly",
			squeezeAction: 42,
		});
		expect(invalid).toMatchObject({
			penFeel: "ball",
			tiltShading: true,
			doubleTapAction: "eraser",
			squeezeAction: "palette",
		});
	});

	it("stores per-device Formula (LaTeX) and pageGuide settings cleanly in local storage", () => {
		const def = defaultLocal(true);
		expect(def).toMatchObject({
			mathMode: false,
			mathAutoDelayMs: 1200,
			mathDelimiters: "auto",
			mathProvider: "offline",
			mathApiKey: "",
			pageGuide: "A4",
		});
		const loc = sanitizeLocal(
			{ mathMode: true, mathAutoDelayMs: 5000, mathDelimiters: "block", mathProvider: "gemini", mathApiKey: "secret", pageGuide: "A3-landscape" },
			true,
		);
		expect(loc).toMatchObject({
			mathMode: true,
			mathAutoDelayMs: 3500,
			mathDelimiters: "block",
			mathProvider: "gemini",
			mathApiKey: "secret",
			pageGuide: "A3-landscape",
		});
		expect(sanitizeLocal({ pageGuide: "A5" }, true).pageGuide).toBe("A4");
		expect(Object.keys(splitPatch({ mathApiKey: "k", mathMode: true, pageGuide: "A3" }).synced)).toEqual([]);
	});

	it("supports per-device tapToType opt-out toggle (defaults true)", () => {
		expect(defaultLocal(true).tapToType).toBe(true);
		expect(defaultLocal(false).tapToType).toBe(true);
		expect(sanitizeLocal({ tapToType: false }, false).tapToType).toBe(false);
		expect(sanitizeLocal({ tapToType: "no" }, true).tapToType).toBe(true);
		expect(Object.keys(splitPatch({ tapToType: false }).local)).toEqual(["tapToType"]);
	});

	it("uses valid Gemini 2.5 Developer API models by default and migrates broken legacy IDs", () => {
		expect(DEFAULT_GEMINI_MODEL).toBe("gemini-2.5-flash");
		expect(defaultLocal(true).geminiModel).toBe("gemini-2.5-flash");
		expect(defaultLocal(false).geminiModel).toBe("gemini-2.5-flash");

		// Valid API model IDs are preserved
		expect(sanitizeLocal({ geminiModel: "gemini-2.5-flash" }, true).geminiModel).toBe("gemini-2.5-flash");
		expect(sanitizeLocal({ geminiModel: "gemini-2.5-pro" }, true).geminiModel).toBe("gemini-2.5-pro");
		expect(sanitizeLocal({ geminiModel: "gemini-2.5-flash-lite" }, true).geminiModel).toBe("gemini-2.5-flash-lite");

		// Broken IDs saved by 1.1.3-beta.9/10 are migrated to valid Gemini 2.5 API IDs
		expect(sanitizeLocal({ geminiModel: "gemini-4-hydrogen" }, true).geminiModel).toBe("gemini-2.5-flash");
		expect(sanitizeLocal({ geminiModel: "gemini-4-argon" }, true).geminiModel).toBe("gemini-2.5-pro");
		expect(sanitizeLocal({ geminiModel: "gemini-4-neon" }, true).geminiModel).toBe("gemini-2.5-pro");
		expect(sanitizeLocal({ geminiModel: "gemini-4-carbon" }, true).geminiModel).toBe("gemini-2.5-pro");
		expect(sanitizeLocal({ geminiModel: "gemini-3.8-flash" }, true).geminiModel).toBe("gemini-2.5-flash-lite");

		// Unknown or non-string inputs fall back to default
		expect(sanitizeLocal({ geminiModel: "unknown-old-model" }, true).geminiModel).toBe("gemini-2.5-flash");
		expect(sanitizeGeminiModel(null)).toBe("gemini-2.5-flash");
		expect(sanitizeGeminiModel(undefined)).toBe("gemini-2.5-flash");
		expect(sanitizeGeminiModel(42)).toBe("gemini-2.5-flash");

		// Every exposed model option is a valid gemini-2.5-* API ID
		expect(GEMINI_MODELS.length).toBeGreaterThan(0);
		for (const m of GEMINI_MODELS) {
			expect(m.value).toMatch(/^gemini-2\.5-/);
			expect(sanitizeGeminiModel(m.value)).toBe(m.value);
		}
	});

	it("keeps Gemini and OpenAI API keys strictly separated when resolving Gemini assistant key", () => {
		expect(
			resolveGeminiApiKey({
				geminiApiKey: "",
				mathProvider: "openai",
				mathApiKey: "sk-openai-secret",
			}),
		).toBe("");
		expect(
			resolveGeminiApiKey({
				geminiApiKey: "",
				mathProvider: "offline",
				mathApiKey: "sk-openai-secret",
			}),
		).toBe("");
		expect(
			resolveGeminiApiKey({
				geminiApiKey: "",
				mathProvider: "gemini",
				mathApiKey: "sk-openai-leftover",
			}),
		).toBe("");
		expect(
			resolveGeminiApiKey({
				geminiApiKey: "  AIza-gemini  ",
				mathProvider: "openai",
				mathApiKey: "sk-openai-secret",
			}),
		).toBe("AIza-gemini");
		expect(
			resolveGeminiApiKey({
				geminiApiKey: "",
				mathProvider: "gemini",
				mathApiKey: "  AIza-math-gemini  ",
			}),
		).toBe("AIza-math-gemini");
	});

	it("sanitizes synced penFavorites (1..4 presets) and defaults cleanly", () => {
		expect(DEFAULT_SYNCED.penFavorites).toEqual(DEFAULT_PEN_FAVORITES);
		expect(sanitizeSynced(null).penFavorites).toEqual(DEFAULT_PEN_FAVORITES);

		// Empty or >4 arrays fall back to defaults
		expect(sanitizePenFavorites([])).toEqual(DEFAULT_PEN_FAVORITES);
		expect(
			sanitizePenFavorites([
				DEFAULT_PEN_FAVORITES[0],
				DEFAULT_PEN_FAVORITES[1],
				DEFAULT_PEN_FAVORITES[2],
				DEFAULT_PEN_FAVORITES[3],
				{ id: "fav-5", label: "Extra", feel: "ball", color: "ink", width: 1 },
			]),
		).toEqual(DEFAULT_PEN_FAVORITES);

		// Valid 2-item array sanitizes individual invalid fields safely
		const custom = sanitizeSynced({
			penFavorites: [
				{ id: "c1", label: "  My Note  ", feel: "calligraphy", color: "#007355", width: 3.24 },
				{ id: "", label: "   ", feel: "crayon", color: "not-a-color", width: -5 },
			],
		}).penFavorites;
		expect(custom).toEqual([
			{ id: "c1", label: "My Note", feel: "calligraphy", color: "#007355", width: 3.2 },
			{
				id: DEFAULT_PEN_FAVORITES[1].id,
				label: DEFAULT_PEN_FAVORITES[1].label,
				feel: DEFAULT_PEN_FAVORITES[1].feel,
				color: DEFAULT_PEN_FAVORITES[1].color,
				width: DEFAULT_PEN_FAVORITES[1].width,
			},
		]);
		expect(Object.keys(splitPatch({ penFavorites: [...DEFAULT_PEN_FAVORITES] }).local)).toEqual([]);
	});

	it("stores per-device paperTemplate and includePaperInPdf cleanly in local storage", () => {
		expect(defaultLocal(false)).toMatchObject({ paperTemplate: "none", includePaperInPdf: true });
		expect(defaultLocal(true)).toMatchObject({ paperTemplate: "none", includePaperInPdf: true });

		expect(sanitizeLocal({ paperTemplate: "grid", includePaperInPdf: false }, true)).toMatchObject({
			paperTemplate: "grid",
			includePaperInPdf: false,
		});
		expect(sanitizeLocal({ paperTemplate: "invalid", includePaperInPdf: "yes" }, false)).toMatchObject({
			paperTemplate: "none",
			includePaperInPdf: true,
		});

		const { local, synced } = splitPatch({ paperTemplate: "ruled", includePaperInPdf: false });
		expect(local).toEqual({ paperTemplate: "ruled", includePaperInPdf: false });
		expect(synced).toEqual({});
	});

	it("preserves custom #RRGGBB hex colors in v2+ settings while legacy M1 still drops off-palette colors", () => {
		const modern = sanitizeSynced({
			settingsVersion: 4,
			penColor: "#2563EB",
			highlighterColor: "#A29BFE",
			penPalette: ["ink", "#FF0000", "#2563EB", "#F59A23", "#93419C", "#007355", "#F65353"],
			highlighterPalette: ["#39FF14", "#A29BFE", "#BC13FE", "#1F51FF"],
			penFavorites: [{ id: "f1", label: "Sky", feel: "ball", color: "#0EA5E9", width: 1.8 }],
		});
		expect(modern.penColor).toBe("#2563EB");
		expect(modern.highlighterColor).toBe("#A29BFE");
		expect(modern.penPalette[2]).toBe("#2563EB");
		expect(modern.highlighterPalette[1]).toBe("#A29BFE");
		expect(modern.penFavorites[0].color).toBe("#0EA5E9");

		const legacy = sanitizeSynced({
			penColor: "#2563EB",
			highlighterColor: "#A29BFE",
			penPalette: ["ink", "#FF0000", "#2563EB", "#F59A23", "#93419C", "#007355", "#F65353"],
		});
		expect(legacy.penColor).toBe("ink");
		expect(legacy.highlighterColor).toBe(HIGHLIGHTER_COLORS[0].value);
		expect(legacy.penPalette).toEqual(PEN_COLORS.map((c) => c.value));
	});

	it("sanitizes per-slot pen bindings (penSlots) and resolves independent STEM presets", () => {
		expect(DEFAULT_SYNCED.penSlots).toEqual(DEFAULT_PEN_SLOTS);
		expect(sanitizePenSlots(null)).toEqual(DEFAULT_PEN_SLOTS);

		const customSlots = sanitizeSynced({
			settingsVersion: 4,
			penSlots: {
				thin: { style: "ball", color: "ink" },
				dashed: { style: "dashed", color: "#FF0000" },
				thick: { style: "notes", color: "#0EA5E9" },
			},
			penWidths: { thin: 1.4, dashed: 1.6, thick: 3.2 },
		});
		expect(customSlots.penSlots).toEqual({
			thin: { style: "ball", color: "ink" },
			dashed: { style: "dashed", color: "#FF0000" },
			thick: { style: "notes", color: "#0EA5E9" },
		});
		expect(strokeParams({ ...customSlots, penPreset: "thin" }, "pen")).toEqual({
			tool: "pen",
			color: "ink",
			size: 1.4,
			style: "ball",
		});
		expect(strokeParams({ ...customSlots, penPreset: "dashed" }, "pen")).toEqual({
			tool: "pen",
			color: "#FF0000",
			size: 1.6,
			style: "dashed",
		});
		expect(strokeParams({ ...customSlots, penPreset: "thick" }, "pen")).toEqual({
			tool: "pen",
			color: "#0EA5E9",
			size: 3.2,
			style: "notes",
		});

		// Invalid styles or legacy custom hex colors are rejected safely.
		const invalid = sanitizePenSlots({
			thin: { style: "crayon", color: "not-a-hex" },
			dashed: { style: "pencil", color: "#2563EB" },
		}, true);
		expect(invalid).toEqual({
			thin: { style: null, color: null },
			dashed: { style: "pencil", color: null },
			thick: { style: null, color: null },
		});
	});

	it("preserves uncustomized slot feels and pinned colors across preset switches and favorite save/apply", () => {
		let s = { ...DEFAULT_SYNCED };
		// Customize thick slot to Fountain without clobbering thin slot's Ballpoint feel.
		s = { ...s, ...selectPenPresetPatch(s, "thick") };
		s = { ...s, ...setPenSlotStylePatch(s, "thick", "notes") };
		expect(s.penSlots.thin.style).toBe("ball");
		expect(s.penSlots.thick.style).toBe("notes");
		expect(effectivePenStyle(s, "thin")).toBe("ball");
		expect(effectivePenStyle(s, "thick")).toBe("notes");

		// Pin Blue to thick and Red to dashed, leaving thin unpinned ("ink").
		s = { ...s, ...pinPenSlotColorPatch(s, "thick", "#03468F") };
		s = { ...s, ...pinPenSlotColorPatch(s, "dashed", "#FF0000") };
		expect(effectivePenColor(s, "thin")).toBe("ink");
		expect(effectivePenColor(s, "thick")).toBe("#03468F");
		expect(effectivePenColor(s, "dashed")).toBe("#FF0000");

		// Changing color while pinned slot is active updates only that slot, not unpinned slots.
		s = { ...s, ...applyPenColorPatch(s, "#0EA5E9") };
		expect(effectivePenColor(s, "thick")).toBe("#0EA5E9");
		expect(effectivePenColor(s, "thin")).toBe("ink");

		// Switching back to thin restores thin's feel ("ball") and unpinned color ("ink").
		s = { ...s, ...selectPenPresetPatch(s, "thin") };
		expect(s.penFeel).toBe("ball");
		expect(strokeParams(s, "pen")).toEqual({ tool: "pen", color: "ink", size: 1.6, style: "ball" });

		// Save dashed red as a favorite and apply a fountain favorite onto thick.
		s = { ...s, ...selectPenPresetPatch(s, "dashed") };
		s = { ...s, ...saveCurrentPenFavoritePatch(s) };
		expect(s.penFavorites.some((f) => f.feel === "dashed" && f.color === "#FF0000")).toBe(true);
		s = { ...s, ...applyPenFavoritePatch(s, DEFAULT_PEN_FAVORITES[1]) };
		expect(strokeParams(s, "pen")).toEqual({ tool: "pen", color: "#03468F", size: 2.0, style: "notes" });
	});
});
