import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownView, Platform, TFile, type App, type PluginManifest, normalizePath } from "obsidian";
import InkPagesPlugin, { InkPagesSettingTab } from "../src/main";
import { serializeInkFile, type Stroke } from "../src/model";
import { DEFAULT_MATH_AUTO_DELAY_MS, MATH_AUTO_DELAY_MAX, MATH_AUTO_DELAY_MIN, SETTINGS_VERSION } from "../src/settings";
import type { InkView } from "../src/inkView";

function makeStroke(id: string): Stroke {
	return {
		id,
		tool: "pen",
		color: "ink",
		size: 2,
		style: "ball",
		anchor: { line: 0, hash: "00000000" },
		points: [
			[0, 0, 0.5],
			[10, 10, 0.5],
		],
	};
}

function mockTFile(path: string): TFile {
	return Object.assign(new TFile(), { path });
}

interface HarnessOptions {
	data?: unknown;
	local?: unknown;
	files?: Record<string, string>;
}

function createHarness(opts: HarnessOptions = {}) {
	const files = new Map<string, string>();
	for (const [path, content] of Object.entries(opts.files ?? {})) {
		files.set(normalizePath(path), content);
	}
	const folders = new Set<string>();
	const localStorageMap = new Map<string, unknown>();
	if (opts.local !== undefined) localStorageMap.set("ink-pages:device", opts.local);

	let persistedData: unknown = opts.data ?? null;
	const savedDataCalls: unknown[] = [];

	const adapter = {
		exists: vi.fn((path: string) => Promise.resolve(files.has(normalizePath(path)) || folders.has(normalizePath(path)))),
		read: vi.fn((path: string) => {
			const val = files.get(normalizePath(path));
			if (val === undefined) return Promise.reject(new Error(`ENOENT: ${path}`));
			return Promise.resolve(val);
		}),
		write: vi.fn((path: string, data: string) => {
			files.set(normalizePath(path), data);
			return Promise.resolve();
		}),
		remove: vi.fn((path: string) => {
			files.delete(normalizePath(path));
			return Promise.resolve();
		}),
	};

	const vault = {
		configDir: ".obsidian",
		adapter,
		getAbstractFileByPath: vi.fn((path: string) => {
			const norm = normalizePath(path);
			return files.has(norm) ? mockTFile(norm) : null;
		}),
		read: vi.fn((file: TFile) => adapter.read(file.path)),
		modify: vi.fn((file: TFile, data: string) => adapter.write(file.path, data)),
		create: vi.fn((path: string, data: string) => {
			files.set(normalizePath(path), data);
			return Promise.resolve(mockTFile(normalizePath(path)));
		}),
		createFolder: vi.fn((path: string) => {
			folders.add(normalizePath(path));
			return Promise.resolve();
		}),
		on: vi.fn(() => ({})),
	};

	const fileManager = {
		trashFile: vi.fn((file: TFile) => {
			files.delete(normalizePath(file.path));
			return Promise.resolve();
		}),
	};
	const metadataCache = { on: vi.fn(() => ({})), getCache: vi.fn(() => null) };

	const workspace = {
		on: vi.fn(() => ({})),
		onLayoutReady: vi.fn(() => {}),
		getLeavesOfType: vi.fn(() => []),
		getActiveViewOfType: vi.fn(() => null),
	};

	const app = {
		vault,
		fileManager,
		metadataCache,
		workspace,
		scope: {},
		keymap: { pushScope: vi.fn(), popScope: vi.fn() },
		loadLocalStorage: vi.fn((key: string) => localStorageMap.get(key) ?? null),
		saveLocalStorage: vi.fn((key: string, value: unknown) => {
			localStorageMap.set(key, value);
		}),
	} as unknown as App;

	const manifest = { id: "ink-pages", name: "Ink Pages", version: "1.0.0" } as PluginManifest;
	const plugin = new InkPagesPlugin(app, manifest);
	plugin.loadData = vi.fn(() => Promise.resolve(persistedData));
	plugin.saveData = vi.fn((data: unknown) => {
		persistedData = data;
		savedDataCalls.push(data);
		return Promise.resolve();
	});

	return {
		app,
		plugin,
		files,
		savedDataCalls,
		setPersistedData(next: unknown) {
			persistedData = next;
		},
	};
}

describe("InkPagesPlugin settings lifecycle", () => {
	const originalIsIos = Platform.isIosApp;
	const originalIsMobile = Platform.isMobile;
	const hadWindow = "window" in globalThis;
	const originalWindow = (globalThis as { window?: unknown }).window;

	beforeEach(() => {
		(globalThis as { window?: unknown }).window = {
			setTimeout: globalThis.setTimeout.bind(globalThis),
			clearTimeout: globalThis.clearTimeout.bind(globalThis),
		};
	});

	afterEach(() => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = originalIsIos;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = originalIsMobile;
		if (hadWindow) (globalThis as { window?: unknown }).window = originalWindow;
		else delete (globalThis as { window?: unknown }).window;
	});

	it("preserves explicit scribbleErase: false and doubleTapEraser: false across v2/v3 -> v4 schema upgrades on iOS", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = true;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = true;

		for (const oldVersion of [2, 3]) {
			const h = createHarness({
				data: { settingsVersion: oldVersion, scribbleErase: false, doubleTapEraser: false },
			});
			await h.plugin.onload();

			expect(h.plugin.settings.scribbleErase).toBe(false);
			expect(h.plugin.settings.doubleTapEraser).toBe(false);
			expect(h.plugin.settings.settingsVersion).toBe(SETTINGS_VERSION);
			expect(h.savedDataCalls).toHaveLength(1);
			expect(h.savedDataCalls[0]).toMatchObject({
				settingsVersion: SETTINGS_VERSION,
				scribbleErase: false,
				doubleTapEraser: false,
			});
		}
	});

	it("sets iOS fresh-install defaults (doubleTapEraser: true on iOS, false on desktop; scribbleErase: true)", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = true;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = true;
		const ios = createHarness({ data: null });
		await ios.plugin.onload();
		expect(ios.plugin.settings.scribbleErase).toBe(true);
		expect(ios.plugin.settings.doubleTapEraser).toBe(true);

		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = false;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = false;
		const desktop = createHarness({ data: null });
		await desktop.plugin.onload();
		expect(desktop.plugin.settings.scribbleErase).toBe(true);
		expect(desktop.plugin.settings.doubleTapEraser).toBe(false);
	});

	it("keeps one header switch for a disabled note and follows the file shown in its tab", async () => {
		const h = createHarness();
		const a = mockTFile("Notes/A.md");
		const b = mockTFile("Notes/B.md");
		const attributes = new Map<string, string>();
		const button = { isConnected: true, classList: { add: vi.fn() }, remove: vi.fn(),
			getAttribute: (key: string) => attributes.get(key),
			setAttribute: (key: string, value: string) => attributes.set(key, value) };
		const addAction = vi.fn((_icon: string, _title: string, _run: () => void) => button);
		const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, { file: a, addAction });
		const processFrontMatter = vi.fn(async () => {});
		Object.assign(h.app.fileManager, { processFrontMatter });
		vi.spyOn(h.app.metadataCache, "getCache").mockReturnValue({ frontmatter: { "ink-pages": false } });
		vi.spyOn(h.app.workspace, "getLeavesOfType").mockReturnValue([{ view } as never]);
		await h.plugin.onload();
		h.plugin["syncToolbars"]();
		expect(attributes.get("aria-pressed")).toBe("false");
		expect(h.plugin["toolbars"].size).toBe(0);
		view.file = b;
		h.plugin["syncToolbars"]();
		h.plugin["syncNoteAction"](view, true);
		expect(attributes.get("aria-pressed")).toBe("true");
		expect(addAction).toHaveBeenCalledOnce();
		addAction.mock.calls[0][2]();
		expect(processFrontMatter).toHaveBeenCalledWith(b, expect.any(Function));
		h.plugin.onunload();
		expect(button.remove).toHaveBeenCalledOnce();
	});

	it("toggles the note property through the command without changing another note", async () => {
		const h = createHarness();
		const file = Object.assign(new TFile(), { path: "Notes/A.md", extension: "md" });
		const properties = { title: "Test note" };
		const processFrontMatter = vi.fn(async (_file: TFile, edit: (data: object) => void) => edit(properties));
		Object.assign(h.app.fileManager, { processFrontMatter });
		vi.spyOn(h.app.workspace, "getActiveViewOfType").mockReturnValue({ file } as never);
		vi.spyOn(h.app.metadataCache, "getCache").mockImplementation((path) => path === file.path
			? { frontmatter: properties }
			: null);
		const commands = vi.spyOn(h.plugin, "addCommand");
		await h.plugin.onload();
		const command = commands.mock.calls.map(([cmd]) => cmd).find(cmd => cmd.id === "toggle-note-ink");
		expect(h.plugin.isNoteEnabled(file.path)).toBe(true);
		expect(command?.checkCallback?.(false)).toBe(true);
		expect(processFrontMatter).toHaveBeenCalledExactlyOnceWith(file, expect.any(Function));
		expect(properties).toEqual({ title: "Test note", "ink-pages": false });
		expect(h.plugin.isNoteEnabled(file.path)).toBe(false);
		expect(h.plugin.isNoteEnabled("Notes/B.md")).toBe(true);
		expect(command?.checkCallback?.(false)).toBe(true);
		expect(h.plugin.isNoteEnabled(file.path)).toBe(true);
		expect(properties).toEqual({ title: "Test note" });
	});

	it("preserves explicit false values when migrating from legacy pencil-layer/data.json on iOS", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = true;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = true;
		const h = createHarness({
			data: null,
			files: {
				".obsidian/plugins/pencil-layer/data.json": JSON.stringify({
					settingsVersion: 3,
					scribbleErase: false,
					doubleTapEraser: false,
				}),
			},
		});
		await h.plugin.onload();

		expect(h.plugin.settings.scribbleErase).toBe(false);
		expect(h.plugin.settings.doubleTapEraser).toBe(false);
		expect(h.savedDataCalls[0]).toMatchObject({
			settingsVersion: SETTINGS_VERSION,
			scribbleErase: false,
			doubleTapEraser: false,
		});
	});

	it("flushes dirty strokes to old folder, updates root, reloads loaded notes, and refreshes views on external inkFolder change", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = false;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = false;

		const oldStroke = makeStroke("old-1");
		const dirtyStroke = makeStroke("dirty-2");
		const newStroke = makeStroke("synced-3");

		const h = createHarness({
			data: { settingsVersion: SETTINGS_VERSION, inkFolder: "Attachments/Ink" },
			files: {
				"Attachments/Ink/note.md.json": serializeInkFile({ version: 1, contentWidth: 700, strokes: [oldStroke] }),
				"SyncedInk/note.md.json": serializeInkFile({ version: 1, contentWidth: 700, strokes: [newStroke] }),
			},
		});
		await h.plugin.onload();

		const refreshSpy = vi.fn();
		h.plugin.registerInkView({ refresh: refreshSpy, hasSelection: false } as unknown as InkView);

		const syncEvents: string[] = [];
		h.plugin.store.subscribe("note.md", (_path, change) => {
			syncEvents.push(change.type);
		});

		await h.plugin.store.load("note.md");
		h.plugin.store.addStroke("note.md", dirtyStroke);
		expect(h.plugin.store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["old-1", "dirty-2"]);

		// Simulate Obsidian Sync delivering data.json with a new inkFolder
		h.setPersistedData({ settingsVersion: SETTINGS_VERSION, inkFolder: "SyncedInk" });
		await h.plugin.onExternalSettingsChange();

		// Dirty stroke was flushed to the old folder before switching roots
		const flushedOld = h.files.get("Attachments/Ink/note.md.json");
		expect(flushedOld).toBeDefined();
		expect(flushedOld).toContain("dirty-2");

		// Store root and settings switched to new folder, and loaded note reloaded from new folder
		expect(h.plugin.store.rootFolder).toBe("SyncedInk");
		expect(h.plugin.settings.inkFolder).toBe("SyncedInk");
		expect(h.plugin.store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["synced-3"]);
		expect(syncEvents).toContain("sync");
		expect(refreshSpy).toHaveBeenCalled();
	});

	it("clears stale in-memory strokes when external inkFolder change points to a folder without a sidecar", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = false;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = false;

		const h = createHarness({
			data: { settingsVersion: SETTINGS_VERSION, inkFolder: "Attachments/Ink" },
			files: {
				"Attachments/Ink/note.md.json": serializeInkFile({ version: 1, contentWidth: 700, strokes: [makeStroke("old-1")] }),
			},
		});
		await h.plugin.onload();

		await h.plugin.store.load("note.md");
		expect(h.plugin.store.get("note.md")?.strokes.map((s) => s.id)).toEqual(["old-1"]);

		h.setPersistedData({ settingsVersion: SETTINGS_VERSION, inkFolder: "EmptyInk" });
		await h.plugin.onExternalSettingsChange();

		expect(h.plugin.store.rootFolder).toBe("EmptyInk");
		expect(h.plugin.store.get("note.md")?.strokes).toEqual([]);
	});

	it("does not flush, change root, or reload when external settings change keeps the same inkFolder", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = false;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = false;

		const h = createHarness({
			data: { settingsVersion: SETTINGS_VERSION, inkFolder: "Attachments/Ink", penColor: "ink" },
		});
		await h.plugin.onload();
		await h.plugin.store.load("note.md");

		const flushSpy = vi.spyOn(h.plugin.store, "flushAll");
		const setRootSpy = vi.spyOn(h.plugin.store, "setRoot");
		const reloadSpy = vi.spyOn(h.plugin.store, "reloadFromDisk");
		const refreshSpy = vi.fn();
		h.plugin.registerInkView({ refresh: refreshSpy, hasSelection: false } as unknown as InkView);

		h.setPersistedData({ settingsVersion: SETTINGS_VERSION, inkFolder: "Attachments/Ink", penColor: "#FF0000" });
		await h.plugin.onExternalSettingsChange();

		expect(flushSpy).not.toHaveBeenCalled();
		expect(setRootSpy).not.toHaveBeenCalled();
		expect(reloadSpy).not.toHaveBeenCalled();
		expect(h.plugin.settings.penColor).toBe("#FF0000");
		expect(refreshSpy).toHaveBeenCalledTimes(1);
	});

	it("resets verticalSpace to false on onload and coordinates mode transitions in updateSettings / setDeskSelect", async () => {
		(Platform as { isIosApp: boolean; isMobile: boolean }).isIosApp = false;
		(Platform as { isIosApp: boolean; isMobile: boolean }).isMobile = false;

		const h = createHarness({
			local: { verticalSpace: true, localVersion: 2 },
		});
		await h.plugin.onload();
		expect(h.plugin.settings.verticalSpace).toBe(false);
		expect(h.plugin.isVerticalSpaceActive()).toBe(false);

		const clearSelection = vi.fn();
		const refresh = vi.fn();
		h.plugin.registerInkView({ refresh, clearSelection, hasSelection: false } as unknown as InkView);

		// Enabling verticalSpace ensures ink visibility, ink paperInput, and clears conflicting modes + selections
		h.plugin.updateSettings({ inkVisible: false, paperInput: "text", mathMode: true, ruler: true, penShape: "line" });
		h.plugin.setDeskSelect(true);
		h.plugin.updateSettings({ verticalSpace: true });
		expect(h.plugin.settings).toMatchObject({
			verticalSpace: true,
			inkVisible: true,
			paperInput: "ink",
			mathMode: false,
			penShape: "freehand",
			ruler: false,
			setSquare: false,
			compass: false,
		});
		expect(h.plugin.isDeskSelecting()).toBe(false);
		expect(clearSelection).toHaveBeenCalled();
		expect(h.plugin.isVerticalSpaceActive()).toBe(true);

		// Switching tool exits verticalSpace
		h.plugin.updateSettings({ tool: "eraser" });
		expect(h.plugin.settings.verticalSpace).toBe(false);

		// Activating Select exits verticalSpace
		h.plugin.updateSettings({ verticalSpace: true });
		h.plugin.setDeskSelect(true);
		expect(h.plugin.settings.verticalSpace).toBe(false);
		expect(h.plugin.isDeskSelecting()).toBe(true);

		// exitVerticalSpace turns it off cleanly
		h.plugin.updateSettings({ verticalSpace: true });
		h.plugin.exitVerticalSpace();
		expect(h.plugin.settings.verticalSpace).toBe(false);
	});
});

it("lists Scribble to erase only under Gestures", () => {
	const h = createHarness();
	const tab = new InkPagesSettingTab(h.app, h.plugin);
	const groups = tab.getSettingDefinitions().flatMap(group =>
		"type" in group && group.type === "group" && group.items?.some(item => "name" in item && item.name === "Scribble to erase")
			? [group.heading] : [],
	);
	expect(groups).toEqual(["Gestures"]);
});

describe("InkPagesSettingTab mathAutoDelayMs clamping", () => {
	it("ignores blank/invalid inputs and clamps/rounds numeric values", () => {
		const h = createHarness();
		const updateSpy = vi.spyOn(h.plugin, "updateSettings");
		const tab = new InkPagesSettingTab(h.app, h.plugin);

		expect(h.plugin.settings.mathAutoDelayMs).toBe(DEFAULT_MATH_AUTO_DELAY_MS);

		for (const invalid of ["", "   ", "abc", null, undefined, false, NaN, Infinity]) {
			tab.setControlValue("mathAutoDelayMs", invalid);
		}
		expect(updateSpy).not.toHaveBeenCalled();
		expect(h.plugin.settings.mathAutoDelayMs).toBe(DEFAULT_MATH_AUTO_DELAY_MS);

		tab.setControlValue("mathAutoDelayMs", "-50");
		expect(h.plugin.settings.mathAutoDelayMs).toBe(MATH_AUTO_DELAY_MIN);

		tab.setControlValue("mathAutoDelayMs", "0");
		expect(h.plugin.settings.mathAutoDelayMs).toBe(MATH_AUTO_DELAY_MIN);

		tab.setControlValue("mathAutoDelayMs", "1");
		expect(h.plugin.settings.mathAutoDelayMs).toBe(MATH_AUTO_DELAY_MIN);

		tab.setControlValue("mathAutoDelayMs", "5000");
		expect(h.plugin.settings.mathAutoDelayMs).toBe(MATH_AUTO_DELAY_MAX);

		tab.setControlValue("mathAutoDelayMs", "1450.4");
		expect(h.plugin.settings.mathAutoDelayMs).toBe(1450);

		tab.setControlValue("mathAutoDelayMs", 1450.6);
		expect(h.plugin.settings.mathAutoDelayMs).toBe(1451);
	});
});
