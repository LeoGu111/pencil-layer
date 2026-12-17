import { VaultInkAdapter, ensureFolder } from "./vaultAdapter";
import {
	App,
	MarkdownView,
	Modal,
	Notice,
	Platform,
	Plugin,
	PluginSettingTab,
	Setting,
	type SettingDefinition,
	type SettingDefinitionItem,
	TAbstractFile,
	TFile,
	TFolder,
	Vault,
	normalizePath,
	setIcon,
	setTooltip,
} from "obsidian";
import { InkStore } from "./store";
import { InkPagesApi, createApi } from "./api";
import { InkHost, InkView, inkExtension } from "./inkView";
import { InkToolbar, ToolbarHost } from "./toolbar";
import type { InkClip } from "./clipboard";
import { ScreenshotModal, ScreenshotSource } from "./screenshot";
import { ReadingInk } from "./readingView"; // Stage D
import { InkKeys } from "./inkKeys"; // [Stage F]
import { PdfExporter } from "./exportPdf"; // [Stage H]
import type { ExportChoice, ExportOptions } from "./exportOnce";
import { PAGE_GUIDE_FORMATS, PAGE_GUIDE_LABELS, nextPageGuide } from "./pageGuides";
import { PAPER_TEMPLATES, PAPER_TEMPLATE_LABELS, nextPaperTemplate } from "./paperTemplate";
import { PENCIL_GESTURE_ACTIONS, PencilGestureAction, PencilGestureDetail, resolvePencilAction, resolvePencilGesture } from "./pencilGestures";
import { AssistantLaunchOptions, GEMINI_MODELS, GEMINI_VIEW_TYPE, GEMINI_WEB_URL, GeminiAssistantModal } from "./aiAssistant";
import { GeminiWebView } from "./geminiView";
import {
	ActiveTool,
	DEFAULT_MATH_AUTO_DELAY_MS,
	DEFAULT_PEN_WIDTHS,
	PenWidths,
	PencilSettings,
	DEFAULT_HOLD_MS,
	HOLD_MS_MAX,
	HOLD_MS_MIN,
	MATH_AUTO_DELAY_MAX,
	MATH_AUTO_DELAY_MIN,
	DEFAULT_INK_FOLDER,
	DEFAULT_SCREENSHOT_FOLDER,
	SETTINGS_VERSION,
	SelectMode,
	sanitizeFolder,
	localOnly,
	needsLocalMigration,
	resolveGeminiApiKey,
	sanitizeHoldMs,
	sanitizeLocal,
	sanitizeMathAutoDelayMs,
	sanitizeSynced,
	sanitizeWidth,
	splitPatch,
	syncedOnly,
	toggleEraser,
} from "./settings";

/** data.json keys from M1 that no longer belong there. */
const LEGACY_KEYS = ["toolbarVisible", "mouseDraws", "penSize", "highlighterSize"];
/** Per-device settings key (Obsidian scopes local storage per vault). */
const LOCAL_KEY = "ink-pages:device";
const PREVIOUS_LOCAL_KEY = "pencil-layer:device";
const NOTE_ENABLED_PROPERTY = "ink-pages";

export default class InkPagesPlugin extends Plugin implements InkHost, ToolbarHost {
	store!: InkStore;
	/** Public API for other plugins: `app.plugins.plugins["ink-pages"].api` (see api.ts). */
	readonly api: InkPagesApi = createApi(this.app, () => this.store);
	settings: PencilSettings = { ...sanitizeSynced(null, { isIosApp: Platform.isIosApp }), ...sanitizeLocal(null, Platform.isMobile) };
	readonly showMouseToggle = !Platform.isMobile;
	/** Lasso Copy/Cut clipboard: plugin-internal, shared by all notes, session only. */
	clipboard: InkClip | null = null;
	/** Tool "Toggle eraser" / Pencil double-tap returns to (session only). */
	private previousTool: ActiveTool | null = null;

	private readonly inkViews = new Set<InkView>();
	/** [Stage D] Reading view / PDF export ink. */
	private reading: ReadingInk | null = null;
	/** [Stage H] One-shot PDF exports. */
	private pdfExport: PdfExporter | null = null;
	private readonly toolbars = new Map<MarkdownView, InkToolbar>();
	/** [Stage H] The file each Markdown view showed last (a rename keeps the TFile: not a switch). */
	private readonly shownFiles = new WeakMap<MarkdownView, TFile>();
	private readonly noteActions = new Map<MarkdownView, HTMLElement>();
	private readonly disabledNotes = new WeakSet<TFile>();
	/** newPath → number of in-flight store renames targeting it. */
	private readonly renaming = new Map<string, number>();

	async onload(): Promise<void> {
		const current: unknown = await this.loadData();
		const raw: unknown = current ?? await this.loadPreviousSettings();
		const rawLocal = this.loadLocal();
		this.settings = { ...sanitizeSynced(raw, { isIosApp: Platform.isIosApp }), ...sanitizeLocal(rawLocal, Platform.isMobile) };
		// Session-only tool mode: never start a session stuck in Adjust vertical space.
		this.settings.verticalSpace = false;
		// [Stage F] pre-F device settings: the desktop toolbar (now the slim Select bar) is shown — persist once.
		if (current == null || needsLocalMigration(rawLocal)) this.saveLocal();
		// M1 kept per-device and size keys in data.json (synced to every device): drop them once.
		// Stage A's "dotted" preset is "dashed" since A2: rewrite once.
		const r = raw as { penPreset?: unknown; penWidths?: Record<string, unknown> } | null;
		const legacyDotted = !!r && typeof r === "object" && (r.penPreset === "dotted" || (!!r.penWidths && "dotted" in r.penWidths));
		// Older settings schemas are migrated once and persisted.
		const oldVersion = !!r && typeof r === "object" && (r as { settingsVersion?: unknown }).settingsVersion !== SETTINGS_VERSION;
		if (current == null || (raw && typeof raw === "object" && (legacyDotted || oldVersion || LEGACY_KEYS.some((k) => k in raw)))) {
			await this.saveData(syncedOnly(this.settings));
		}
		// "Ink folder" setting (default Attachments/Ink): a visible folder, because Obsidian Sync skips hidden ones.
		this.store = new InkStore(new VaultInkAdapter(this.app.vault, this.app.fileManager), { root: normalizePath(this.settings.inkFolder) });

		this.registerEditorExtension(inkExtension(this));
		this.registerView(GEMINI_VIEW_TYPE, (leaf) => new GeminiWebView(leaf));
		// [Stage D] Ink in Reading view + PDF export (post-processor, export commands).
		this.reading = new ReadingInk(this);
		this.reading.install(this);
		// [Stage H] one-shot "Export PDF with / without ink" (commands + ⋯ menu); the toggle is untouched.
		this.pdfExport = new PdfExporter(this.app, () => ({ include: this.settings.includeInkInPdf, style: this.settings.defaultExportStyle }));
		this.register(() => this.pdfExport?.destroy());
		// Keep undo/redo buttons in sync with every file's history.
		this.register(this.store.observeAll(() => this.refreshHistory()));

		const sync = () => this.syncToolbars();
		this.registerEvent(this.app.workspace.on("layout-change", sync));
		this.registerEvent(this.app.workspace.on("active-leaf-change", sync));
		this.registerEvent(this.app.workspace.on("file-open", sync));
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			if (!(file instanceof TFile) || file.extension !== "md") return;
			const enabled = this.isNoteEnabled(file.path);
			menu.addItem((item) => item
				.setTitle("Ink Pages")
				.setChecked(enabled)
				.setIcon("pencil-line")
				.onClick(() => void this.toggleNoteInk(file)));
		}));
		this.registerEvent(this.app.metadataCache.on("changed", (file, _data, cache) => {
			const disabled = cache.frontmatter?.[NOTE_ENABLED_PROPERTY] === false;
			if (disabled === this.disabledNotes.has(file)) return;
			if (disabled) this.disabledNotes.add(file);
			else this.disabledNotes.delete(file);
			this.syncToolbars();
			this.refreshAll();
		}));
		this.app.workspace.onLayoutReady(sync);

		this.addRibbonIcon("pencil-line", "Toggle ink toolbar", () => this.toggleToolbar());
		this.addCommands();
		this.addSettingTab(new InkPagesSettingTab(this.app, this));

		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onRename(file, oldPath)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.onDelete(file)));
		// Live sync: another device's ink (via Obsidian Sync) lands in the sidecar while the note is open.
		this.registerEvent(this.app.vault.on("modify", (file) => this.onInkFileChanged(file)));
		this.registerEvent(this.app.vault.on("create", (file) => this.onInkFileChanged(file)));

		// [Stage F] keyboard shortcuts for an ink selection (desktop, active leaf only; see inkKeys.ts).
		// Not on mobile: there nothing changes (a lingering lasso selection must not eat Backspace).
		if (!Platform.isMobile) {
			this.inkKeys = new InkKeys(this.app, this);
			this.register(() => this.inkKeys?.destroy());
			this.registerDomEvent(window, "keydown", this.inkKeys.onKeyDown, { capture: true });
		}

		// Native iPadOS Pencil gestures if forwarded by the host / a WKWebView bridge.
		const onNativePencil = (ev: Event) => {
			const detail = (ev as CustomEvent<Partial<PencilGestureDetail> & { type?: string }>).detail;
			const kind = detail?.kind ?? (detail?.type === "double-tap" ? "doubleTap" : detail?.type === "squeeze" ? "squeeze" : undefined);
			if (kind !== "doubleTap" && kind !== "squeeze") return;
			const file = this.activeMarkdownView()?.file;
			if (!file || !this.isNoteEnabled(file.path)) return;
			this.applyPencilResolution(
				resolvePencilGesture(
					{ kind, preferredAction: detail?.preferredAction, platform: detail?.platform ?? "ios" },
					this.settings.doubleTapAction,
					this.settings.squeezeAction,
					this.settings.tool,
					this.previousTool,
				),
			);
		};
		for (const name of ["pdf-notes-pencil-gesture", "obsidian-pencil-gesture", "applePencilGesture"] as const) {
			this.registerDomEvent(window, name as keyof WindowEventMap, onNativePencil);
		}
	}

	/** data.json changed on disk (another device's settings arrived through sync). */
	async onExternalSettingsChange(): Promise<void> {
		const synced = sanitizeSynced(await this.loadData(), { isIosApp: Platform.isIosApp });
		const folder = normalizePath(synced.inkFolder);
		const folderChanged = folder !== this.store.rootFolder;
		if (folderChanged) {
			await this.store.flushAll();
			this.store.setRoot(folder);
		}
		this.settings = { ...this.settings, ...synced };
		if (folderChanged) {
			await Promise.all(this.store.loadedPaths().map((note) => this.store.reloadFromDisk(note)));
		}
		this.refreshAll();
	}

	onunload(): void {
		for (const t of this.toolbars.values()) t.destroy();
		this.toolbars.clear();
		for (const action of this.noteActions.values()) action.remove();
		this.noteActions.clear();
		void this.store?.flushAll();
	}

	// -------------------------------------------------------------------------------------------
	// Settings
	// -------------------------------------------------------------------------------------------

	getSettings(): PencilSettings {
		return this.settings;
	}

	updateSettings(patch: Partial<PencilSettings>): void {
		const effectivePatch: Partial<PencilSettings> = { ...patch };
		if (patch.verticalSpace === true) {
			effectivePatch.inkVisible = true;
			effectivePatch.paperInput = "ink";
			effectivePatch.mathMode = false;
			effectivePatch.penShape = "freehand";
			effectivePatch.ruler = false;
			effectivePatch.setSquare = false;
			effectivePatch.compass = false;
			if (this.deskSelecting) this.deskSelecting = false;
			for (const v of this.inkViews) v.clearSelection();
		} else if (
			this.settings.verticalSpace &&
			(patch.tool !== undefined ||
				patch.mathMode === true ||
				(patch.penShape !== undefined && patch.penShape !== "freehand") ||
				patch.ruler === true ||
				patch.setSquare === true ||
				patch.compass === true ||
				patch.paperInput === "text" ||
				patch.paperInput === "off" ||
				patch.inkVisible === false)
		) {
			effectivePatch.verticalSpace = false;
		}
		if (patch.tool && !patch.paperInput && this.settings.paperInput !== "ink") effectivePatch.paperInput = "ink";
		if (effectivePatch.tool !== undefined && effectivePatch.tool !== "pen") {
			if (effectivePatch.mathMode === undefined && this.settings.mathMode) effectivePatch.mathMode = false;
			if (effectivePatch.penShape === undefined && this.settings.penShape !== "freehand") effectivePatch.penShape = "freehand";
		}
		if (effectivePatch.tool !== undefined && effectivePatch.tool !== this.settings.tool) this.previousTool = this.settings.tool;
		// [Stage F/H] Select switches off (and drops its selection) when the full drawing toolbar takes
		// over ("Mouse draws" toggled) or the ink is hidden — it never stays on behind the scenes.
		if (
			this.deskSelecting &&
			(effectivePatch.mouseDraws !== undefined || effectivePatch.penDevice !== undefined || effectivePatch.inkVisible === false)
		) {
			this.deskSelecting = false;
			for (const v of this.inkViews) v.clearSelection();
		}
		this.settings = { ...this.settings, ...effectivePatch };
		const { synced, local } = splitPatch(effectivePatch);
		if (Object.keys(synced).length > 0) void this.saveData(syncedOnly(this.settings));
		if (Object.keys(local).length > 0) this.saveLocal();
		this.refreshAll();
	}

	/** Pencil double-tap / "Toggle eraser" command: current tool ↔ eraser. */
	toggleEraser(): void {
		this.updateSettings({ tool: toggleEraser(this.settings.tool, this.previousTool) });
	}

	/** Run a configured Pencil gesture action (tip double-tap or bridged hardware gesture). */
	runPencilGestureAction(action: PencilGestureAction): void {
		this.applyPencilResolution(resolvePencilAction(action, undefined, this.settings.tool, this.previousTool));
	}

	private applyPencilResolution(res: { tool?: ActiveTool; palette?: boolean; undo?: boolean }): void {
		if (res.tool) this.updateSettings({ tool: res.tool });
		if (res.undo) {
			const v = this.activeMarkdownView();
			if (v) this.undoInk(v);
		}
		if (res.palette) this.togglePalette();
	}

	private togglePalette(): void {
		const v = this.activeMarkdownView();
		if (v) this.toolbars.get(v)?.togglePalette();
	}

	private loadLocal(): unknown {
		try {
			const v: unknown = this.app.loadLocalStorage(LOCAL_KEY) ?? this.app.loadLocalStorage(PREVIOUS_LOCAL_KEY);
			if (v !== null && v !== undefined) return typeof v === "string" ? JSON.parse(v) : v;
		} catch {
			/* fall through */
		}
		return null;
	}

	private async loadPreviousSettings(): Promise<unknown> {
		const vault = this.app.vault;
		const path = normalizePath(`${vault.configDir}/plugins/pencil-layer/data.json`);
		try {
			if (await vault.adapter.exists(path)) return JSON.parse(await vault.adapter.read(path)) as unknown;
		} catch (err) {
			console.warn("[ink-pages] could not read Pencil Layer settings", err);
		}
		return null;
	}

	private saveLocal(): void {
		const data = localOnly(this.settings);
		try {
			this.app.saveLocalStorage(LOCAL_KEY, data);
		} catch (err) {
			console.error("[ink-pages] failed to save device settings", err);
		}
	}

	private refreshHistory(): void {
		for (const t of this.toolbars.values()) t.refreshHistory();
	}

	private refreshAll(): void {
		for (const v of this.inkViews) v.refresh();
		for (const t of this.toolbars.values()) t.refresh();
		this.inkSelectionChanged(); // [Stage F]
		this.reading?.refresh(); // [Stage D]
	}

	// -------------------------------------------------------------------------------------------
	// InkHost
	// -------------------------------------------------------------------------------------------

	isNoteEnabled(path: string): boolean {
		return this.app.metadataCache.getCache(path)?.frontmatter?.[NOTE_ENABLED_PROPERTY] !== false;
	}

	private async toggleNoteInk(file: TFile): Promise<void> {
		try {
			await this.app.fileManager.processFrontMatter(file, (properties: Record<string, unknown>) => {
				if (properties[NOTE_ENABLED_PROPERTY] === false) delete properties[NOTE_ENABLED_PROPERTY];
				else properties[NOTE_ENABLED_PROPERTY] = false;
			});
		} catch (err) {
			console.error("[ink-pages] could not change note properties", err);
			new Notice("Ink Pages could not change this note's settings.");
		}
	}

	isRenaming(newPath: string): boolean {
		return (this.renaming.get(newPath) ?? 0) > 0;
	}

	showInk(): void {
		if (!this.settings.inkVisible) this.updateSettings({ inkVisible: true });
	}

	registerInkView(v: InkView): void {
		this.inkViews.add(v);
	}

	unregisterInkView(v: InkView): void {
		this.inkViews.delete(v);
	}

	openScreenshot(src: ScreenshotSource): void {
		new ScreenshotModal(this.app, src, this.settings.screenshotFolder).open();
	}

	openAssistant(opts: AssistantLaunchOptions = {}): void {
		new GeminiAssistantModal(
			this.app,
			{
				getApiKey: () => resolveGeminiApiKey(this.settings),
				setApiKey: (key) => this.updateSettings({ geminiApiKey: key }),
				getModel: () => this.settings.geminiModel,
				setModel: (model) => this.updateSettings({ geminiModel: model }),
				openSidebar: () => this.openGeminiSidebar(),
			},
			opts,
		).open();
	}

	async openGeminiSidebar(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(GEMINI_VIEW_TYPE)[0];
		if (!leaf) {
			const right = workspace.getRightLeaf(false);
			if (!right) return;
			leaf = right;
			await leaf.setViewState({ type: GEMINI_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
	}

	openAssistantForView(view: MarkdownView): void {
		const noteTitle = view.file?.basename ?? "";
		const noteContext = view.editor?.getValue?.() ?? "";
		this.openAssistant({
			noteTitle,
			noteContext,
			insertAtCursor: (text) => {
				const ed = view.editor;
				if (!ed) return false;
				const cursor = ed.getCursor();
				const lineText = ed.getLine(cursor.line);
				const prefix = cursor.ch > 0 && lineText.trim().length > 0 ? "\n\n" : "";
				ed.replaceRange(`${prefix}${text}\n`, cursor);
				return true;
			},
		});
	}

	addBlankPage(view: MarkdownView): void {
		this.inkViewOf(view)?.addBlankPage();
		new Notice("Added blank page space below note.", 1800);
	}

	removeBlankPage(view: MarkdownView): void {
		const ink = this.inkViewOf(view);
		if (!ink || !this.settings.inkVisible) {
			new Notice("Open the note in editing view with ink visible to remove a page.");
			return;
		}
		new Notice(ink.removeBlankPage() ? "Removed the last blank page." : "No blank page at the end of this note.", 2200);
	}

	getZoom(view: MarkdownView): number {
		return this.inkViewOf(view)?.getZoom() ?? 1;
	}

	zoomIn(view: MarkdownView): void {
		this.inkViewOf(view)?.zoomIn();
	}

	zoomOut(view: MarkdownView): void {
		this.inkViewOf(view)?.zoomOut();
	}

	resetZoom(view: MarkdownView): void {
		this.inkViewOf(view)?.resetZoom();
	}

	fitPage(view: MarkdownView): void {
		this.inkViewOf(view)?.fitPage();
	}

	// -------------------------------------------------------------------------------------------
	// [Stage F] Desktop Select tool (slim toolbar) — session state, not persisted: after a restart
	// the mouse behaves normally until Select is picked again.
	// -------------------------------------------------------------------------------------------

	private deskSelecting = false;
	private inkKeys: InkKeys | null = null;

	/** Some view's ink selection appeared/went away: the keyboard scope follows. */
	inkSelectionChanged(): void {
		let any = false;
		for (const v of this.inkViews) if (v.hasSelection) any = true;
		this.inkKeys?.sync(any);
	}

	/**
	 * Desktop with "Mouse draws" off and no pen seen on this device: the slim toolbar (Undo, Redo,
	 * Text, Draw with mouse, Select, Show/Hide ink, ⋯). With a pen (Surface Pen, Wacom, …) the full drawing toolbar shows.
	 */
	isSlim(): boolean {
		return !Platform.isMobile && !this.settings.mouseDraws && !this.settings.penDevice;
	}

	penSeen(): void {
		if (!Platform.isMobile && !this.settings.penDevice) this.updateSettings({ penDevice: true });
	}

	isDeskSelecting(): boolean {
		return this.deskSelecting && this.isSlim();
	}

	setDeskSelect(on: boolean): void {
		if (on === this.deskSelecting) return;
		this.deskSelecting = on;
		// Leaving Select drops what it selected (the lasso tool may still be the synced tool).
		if (!on) for (const v of this.inkViews) v.clearSelection();
		const patch: Partial<PencilSettings> = {};
		if (on && !this.settings.inkVisible) patch.inkVisible = true;
		if (on && this.settings.verticalSpace) patch.verticalSpace = false;
		if (Object.keys(patch).length > 0) this.updateSettings(patch);
		else this.refreshAll();
	}

	exitDeskSelect(): void {
		this.setDeskSelect(false);
	}

	isVerticalSpaceActive(): boolean {
		return this.settings.verticalSpace;
	}

	exitVerticalSpace(): void {
		if (this.settings.verticalSpace) this.updateSettings({ verticalSpace: false });
	}

	deskSelect(): SelectMode | null {
		return this.isDeskSelecting() ? this.settings.selectMode : null;
	}

	selectionToolActive(): boolean {
		// The lasso (pen; mouse too when it draws) or the desktop Select tool.
		return this.isDeskSelecting() || this.settings.tool === "lasso";
	}

	clipboardFull(): boolean {
		return !!this.clipboard && this.clipboard.strokes.length > 0;
	}

	/** One ink selection at a time: other views deselect; the view's leaf becomes active (no focus). */
	deskSelectionMade(v: InkView): void {
		for (const o of this.inkViews) if (o !== v && o.hasSelection) o.clearSelection();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (view instanceof MarkdownView && (view.editor as { cm?: unknown }).cm === v.view) {
				if (this.app.workspace.getActiveViewOfType(MarkdownView) !== view) this.app.workspace.setActiveLeaf(leaf, { focus: false });
				break;
			}
		}
	}

	/** The ink view of the active Markdown leaf (keyboard routing). */
	activeInkView(): InkView | null {
		const md = this.app.workspace.getActiveViewOfType(MarkdownView);
		return md ? this.inkViewOf(md) : null;
	}

	printSheets(path: string, lines: readonly string[]) {
		// During export the active leaf may be the print window or a reading pane.
		const active = this.activeInkView();
		const current = active?.printSheets(path, lines);
		if (current) return current;
		for (const view of this.inkViews) {
			if (view === active) continue;
			const sheets = view.printSheets(path, lines);
			if (sheets) return sheets;
		}
		return undefined;
	}

	// -------------------------------------------------------------------------------------------
	// Toolbar / actions
	// -------------------------------------------------------------------------------------------

	/** This action stays available even when the note has no drawing toolbar. */
	private syncNoteAction(view: MarkdownView, enabled: boolean): void {
		let action = this.noteActions.get(view);
		if (!action?.isConnected) {
			action?.remove();
			action = view.addAction("pencil-line", "Ink Pages", () => {
				if (view.file) void this.toggleNoteInk(view.file);
			});
			action.classList.add("pl-note-toggle");
			this.noteActions.set(view, action);
		}
		if (action.getAttribute("aria-pressed") === String(enabled)) return;
		action.setAttribute("aria-pressed", String(enabled));
		setIcon(action, enabled ? "pencil-line" : "pencil-off");
		setTooltip(action, enabled ? "Turn off Ink Pages for this note" : "Turn on Ink Pages for this note");
	}

	private syncToolbars(): void {
		const notes = new Set<MarkdownView>();
		const live = new Set<MarkdownView>();
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) continue;
			// [Stage H] Another note opened in a leaf: Select switches off (back to the text cursor).
			const file = view.file;
			const shown = this.shownFiles.get(view);
			if (file) {
				if (shown && shown !== file && this.deskSelecting) this.setDeskSelect(false);
				this.shownFiles.set(view, file);
				const enabled = this.isNoteEnabled(file.path);
				notes.add(view);
				this.syncNoteAction(view, enabled);
				if (!enabled) {
					this.disabledNotes.add(file);
					continue;
				}
			}
			live.add(view);
			const existing = this.toolbars.get(view);
			if (existing && existing.el.isConnected) {
				existing.refreshHistory(); // the leaf may now show another file
				continue;
			}
			existing?.destroy();
			this.toolbars.set(view, new InkToolbar(view, this));
		}
		for (const [view, action] of this.noteActions) {
			if (!notes.has(view)) {
				action.remove();
				this.noteActions.delete(view);
			}
		}
		for (const [view, t] of this.toolbars) {
			if (!live.has(view)) {
				t.destroy();
				this.toolbars.delete(view);
			}
		}
	}

	// [Stage H] one-shot PDF export (toolbar ⋯ menu, commands, print post-processor)
	canExportPdf(view: MarkdownView): boolean {
		return !!this.pdfExport?.canExport(view);
	}

	exportPdf(view: MarkdownView, choice: ExportChoice): void {
		this.pdfExport?.run(choice, view);
	}

	printOptions(path: string): ExportOptions {
		if (this.pdfExport) return this.pdfExport.takeOptions(path);
		return { include: this.settings.includeInkInPdf, style: this.settings.defaultExportStyle };
	}

	private toggleToolbar(): void {
		this.updateSettings({ toolbarVisible: !this.settings.toolbarVisible });
	}

	undoInk(view: MarkdownView): void {
		if (view.file) this.store.undo(view.file.path);
	}

	canUndoInk(view: MarkdownView): boolean {
		return !!view.file && this.store.canUndo(view.file.path);
	}

	canRedoInk(view: MarkdownView): boolean {
		return !!view.file && this.store.canRedo(view.file.path);
	}

	redoInk(view: MarkdownView): void {
		if (view.file) this.store.redo(view.file.path);
	}

	private inkViewOf(view: MarkdownView): InkView | null {
		if (!view.file || !this.isNoteEnabled(view.file.path)) return null;
		const cm = (view.editor as { cm?: unknown }).cm;
		for (const v of this.inkViews) if (v.view === cm) return v;
		return null;
	}

	private activeMarkdownView(): MarkdownView | null {
		const v = this.app.workspace.getActiveViewOfType(MarkdownView);
		return v && v.file ? v : null;
	}

	private addCommands(): void {
		this.addCommand({
			id: "toggle-note-ink",
			name: "Enable or disable for this note",
			checkCallback: (checking) => {
				const file = this.activeMarkdownView()?.file;
				if (!file) return false;
				if (!checking) void this.toggleNoteInk(file);
				return true;
			},
		});
		this.addCommand({ id: "toggle-toolbar", name: "Toggle ink toolbar", callback: () => this.toggleToolbar() });
		this.addCommand({
			id: "toggle-ink-visibility",
			name: "Show/hide ink",
			callback: () => this.updateSettings({ inkVisible: !this.settings.inkVisible }),
		});
		const viewCommand = (id: string, name: string, run: (v: MarkdownView) => void) =>
			this.addCommand({
				id,
				name,
				checkCallback: (checking) => {
					const v = this.activeMarkdownView();
					if (!v?.file || !this.isNoteEnabled(v.file.path)) return false;
					if (!checking) run(v);
					return true;
				},
			});
		viewCommand("undo-ink", "Undo ink", (v) => this.undoInk(v));
		viewCommand("redo-ink", "Redo ink", (v) => this.redoInk(v));
		this.addCommand({ id: "select-pen", name: "Select pen", callback: () => this.updateSettings({ tool: "pen" }) });
		this.addCommand({
			id: "select-highlighter",
			name: "Select highlighter",
			callback: () => this.updateSettings({ tool: "highlighter" }),
		});
		this.addCommand({ id: "select-eraser", name: "Select eraser", callback: () => this.updateSettings({ tool: "eraser" }) });
		this.addCommand({ id: "select-lasso", name: "Select lasso", callback: () => this.updateSettings({ tool: "lasso" }) });
		this.addCommand({
			id: "toggle-eraser",
			name: "Toggle eraser",
			callback: () => this.toggleEraser(),
		});
		this.addCommand({
			id: "switch-previous-tool",
			name: "Switch to previous tool",
			callback: () => this.runPencilGestureAction("previous-tool"),
		});
		this.addCommand({
			id: "toggle-pencil-palette",
			name: "Toggle quick tool palette",
			callback: () => this.togglePalette(),
		});
		this.addCommand({
			id: "toggle-math-mode",
			name: "Toggle formula mode (handwrite to LaTeX)",
			callback: () => {
				const next = !this.settings.mathMode;
				this.updateSettings({
					mathMode: next,
					...(next && this.settings.tool !== "pen" ? { tool: "pen" } : {}),
				});
			},
		});
		this.addCommand({
			id: "convert-selection-to-latex",
			name: "Convert selected ink formula to LaTeX",
			checkCallback: (checking) => {
				const v = this.activeInkView();
				if (!v || !v.hasSelection) return false;
				if (!checking) void v.convertSelectionToLatex();
				return true;
			},
		});
		this.addCommand({
			id: "cycle-page-guide",
			name: "Cycle page boundary guides (A4 / A3 / Off)",
			callback: () => {
				const next = nextPageGuide(this.settings.pageGuide);
				this.updateSettings({ pageGuide: next });
				new Notice(`Page boundary guide: ${PAGE_GUIDE_LABELS[next]}`, 1800);
			},
		});
		this.addCommand({
			id: "cycle-paper-template",
			name: "Cycle paper template (Blank / Dots / Grid / Ruled)",
			callback: () => {
				const next = nextPaperTemplate(this.settings.paperTemplate);
				this.updateSettings({ paperTemplate: next });
				new Notice(`Paper template: ${PAPER_TEMPLATE_LABELS[next]}`, 1800);
			},
		});
		this.addCommand({
			id: "toggle-ruler",
			name: "Toggle straight ruler",
			callback: () => {
				const next = !this.settings.ruler;
				this.updateSettings({
					ruler: next,
					...(next ? { setSquare: false, compass: false, tool: "pen", penShape: "freehand", inkVisible: true } : {}),
				});
			},
		});
		this.addCommand({
			id: "toggle-vertical-space",
			name: "Toggle adjust vertical space",
			callback: () => this.updateSettings({ verticalSpace: !this.settings.verticalSpace }),
		});
		viewCommand("add-blank-page", "Add blank page space below note", (v) => this.addBlankPage(v));
		viewCommand("remove-blank-page", "Remove last blank page", (v) => this.removeBlankPage(v));
		viewCommand("zoom-in-page", "Zoom page in", (v) => this.zoomIn(v));
		viewCommand("zoom-out-page", "Zoom page out", (v) => this.zoomOut(v));
		viewCommand("zoom-reset-page", "Reset page zoom (100%)", (v) => this.resetZoom(v));
		viewCommand("fit-page-width", "Fit page to width", (v) => this.fitPage(v));
		this.addCommand({
			id: "open-gemini-assistant",
			name: "Open Gemini AI assistant",
			callback: () => {
				const v = this.activeMarkdownView();
				if (v) this.openAssistantForView(v);
				else this.openAssistant();
			},
		});
		this.addCommand({
			id: "open-gemini-sidebar",
			name: "Open Gemini account sidebar (Google AI Pro)",
			callback: () => {
				void this.openGeminiSidebar();
			},
		});
		// [Stage H] one-shot: they apply to that export only ("Include ink in PDF export" stays as set).
		const exportCmd = (id: string, name: string, choice: ExportChoice) =>
			this.addCommand({
				id,
				name,
				checkCallback: (checking) => {
					if (!this.pdfExport?.canExport()) return false;
					if (!checking) this.pdfExport.run(choice);
					return true;
				},
			});
		exportCmd("export-pdf-with-ink", "Export to PDF with ink", { include: true });
		exportCmd("export-pdf-without-ink", "Export to PDF without ink", { include: false });
		// Document style: a plain word-processor look for this one export (ink per the toggle).
		exportCmd("export-pdf-document-style", "Export to PDF (document style)", { style: "document" });
		exportCmd("export-pdf-themed-style", "Export to PDF (themed style)", { style: "themed" });
		if (!Platform.isMobile) {
			// [Stage F]
			this.addCommand({
				id: "toggle-select-tool",
				name: "Toggle select tool (mouse selects ink)",
				checkCallback: (checking) => {
					if (!this.isSlim()) return false;
					if (!checking) this.setDeskSelect(!this.deskSelecting);
					return true;
				},
			});
			this.addCommand({
				id: "toggle-mouse-draws",
				name: "Toggle mouse draws",
				callback: () => this.updateSettings({ mouseDraws: !this.settings.mouseDraws }),
			});
		}
	}

	// -------------------------------------------------------------------------------------------
	// Ink folder setting
	// -------------------------------------------------------------------------------------------

	/** Sidecar files under the current ink folder (from the vault index). */
	inkFilesIn(folder: string): TFile[] {
		const root = this.app.vault.getAbstractFileByPath(normalizePath(folder));
		const out: TFile[] = [];
		if (root instanceof TFolder) {
			Vault.recurseChildren(root, (f) => {
				if (f instanceof TFile && f.extension === "json") out.push(f);
			});
		}
		return out;
	}

	/**
	 * Switch the ink folder to `next` and optionally move the existing sidecars there (through the
	 * Vault API, so Sync sees the move). Pending saves are flushed to the old folder first. A sidecar
	 * whose destination already exists is left where it is (counted in `skipped`). Returns null if
	 * `next` is unusable (empty, hidden, or nested in / containing the current folder).
	 */
	async changeInkFolder(next: string, move: boolean): Promise<{ moved: number; skipped: number } | null> {
		const from = this.store.rootFolder;
		const clean = sanitizeFolder(next, "");
		if (!clean) return null;
		const to = normalizePath(clean);
		if (to === from) return { moved: 0, skipped: 0 };
		if (to.startsWith(`${from}/`) || from.startsWith(`${to}/`)) return null;
		await this.store.flushAll();
		const files = move ? this.inkFilesIn(from) : [];
		this.store.setRoot(to);
		this.updateSettings({ inkFolder: to });
		let moved = 0;
		let skipped = 0;
		const vault = this.app.vault;
		for (const f of files) {
			const dest = normalizePath(to + f.path.slice(from.length));
			if (vault.getAbstractFileByPath(dest) || (await vault.adapter.exists(dest))) {
				skipped++;
				continue;
			}
			try {
				const i = dest.lastIndexOf("/");
				if (i > 0) await ensureFolder(vault, dest.slice(0, i));
				await vault.rename(f, dest);
				moved++;
			} catch (err) {
				console.error("[ink-pages] failed to move ink file", f.path, err);
				skipped++;
			}
		}
		// Drop the old folder if the move emptied it (only folders are left).
		const old = vault.getAbstractFileByPath(from);
		if (move && old instanceof TFolder && this.inkFilesIn(from).length === 0) {
			let onlyFolders = true;
			Vault.recurseChildren(old, (c) => {
				if (c instanceof TFile) onlyFolders = false;
			});
			if (onlyFolders) await this.app.fileManager.trashFile(old).catch((err) => console.error("[ink-pages] failed to remove old ink folder", from, err));
		}
		// Open notes re-read their ink from the new folder.
		for (const note of this.store.loadedPaths()) void this.store.reloadFromDisk(note);
		return { moved, skipped };
	}

	// -------------------------------------------------------------------------------------------
	// Vault events
	// -------------------------------------------------------------------------------------------

	private onRename(file: TAbstractFile, oldPath: string): void {
		const pairs: [string, string][] = [];
		if (file instanceof TFile) {
			if (file.extension === "md" || oldPath.toLowerCase().endsWith(".md")) pairs.push([oldPath, file.path]);
		} else if (file instanceof TFolder) {
			Vault.recurseChildren(file, (child) => {
				if (child instanceof TFile && child.extension === "md") {
					pairs.push([oldPath + child.path.slice(file.path.length), child.path]);
				}
			});
		}
		for (const [from, to] of pairs) {
			// Mark synchronously so editor views don't mistake the path change for a file switch.
			this.renaming.set(to, (this.renaming.get(to) ?? 0) + 1);
			void this.store.rename(from, to).finally(() => {
				const n = (this.renaming.get(to) ?? 1) - 1;
				if (n > 0) this.renaming.set(to, n);
				else this.renaming.delete(to);
			});
		}
	}

	/** A sidecar was written/created/deleted: if its note is open, reload (echoes are ignored). */
	private onInkFileChanged(file: TAbstractFile): void {
		if (!(file instanceof TFile) || file.extension !== "json") return;
		const note = this.store.notePathForSidecar(file.path);
		if (note && this.store.isLoaded(note)) void this.store.reloadFromDisk(note);
	}

	private onDelete(file: TAbstractFile): void {
		if (file instanceof TFile) {
			if (file.extension === "md") void this.store.delete(file.path);
			else this.onInkFileChanged(file);
		} else if (file instanceof TFolder) {
			// Remove the folder's ink (files inside may not get individual delete events).
			const dir = this.store.sidecarPath(file.path).replace(/\.json$/, "");
			const inkDir = this.app.vault.getAbstractFileByPath(normalizePath(dir));
			if (inkDir instanceof TFolder) {
				this.app.fileManager.trashFile(inkDir).catch((err) => console.error("[ink-pages] failed to remove ink folder", dir, err));
			}
		}
	}
}

export class InkPagesSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: InkPagesPlugin,
	) {
		super(app, plugin);
	}

	private refreshTab(): void {
		if (typeof this.update === "function") this.update();
		else this.display();
	}

	override getControlValue(key: string): unknown {
		const s = this.plugin.getSettings();
		if (key.startsWith("penWidths.")) {
			const sub = key.slice("penWidths.".length) as keyof PenWidths;
			return s.penWidths[sub];
		}
		return s[key as keyof PencilSettings];
	}

	override setControlValue(key: string, value: unknown): void {
		const s = this.plugin.getSettings();
		if (key.startsWith("penWidths.")) {
			const sub = key.slice("penWidths.".length) as keyof PenWidths;
			const n = sanitizeWidth(value, NaN);
			if (!Number.isNaN(n)) this.plugin.updateSettings({ penWidths: { ...s.penWidths, [sub]: n } });
			return;
		}
		if (key === "shapeHoldMs") {
			const n = sanitizeHoldMs(value, NaN);
			if (!Number.isNaN(n)) this.plugin.updateSettings({ shapeHoldMs: n });
			return;
		}
		if (key === "mathAutoDelayMs") {
			const n = sanitizeMathAutoDelayMs(value, NaN);
			if (!Number.isNaN(n)) this.plugin.updateSettings({ mathAutoDelayMs: n });
			return;
		}
		if (key === "screenshotFolder") {
			this.plugin.updateSettings({ screenshotFolder: sanitizeFolder(value, DEFAULT_SCREENSHOT_FOLDER) });
			return;
		}
		this.plugin.updateSettings({ [key]: value });
		if (
			key === "shapeSnap" ||
			key === "doubleTapEraser" ||
			key === "eraserMode" ||
			key === "mathProvider" ||
			key === "paperTemplate"
		) {
			this.refreshTab();
		}
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		const pageGuideOptions = Object.fromEntries(PAGE_GUIDE_FORMATS.map((f) => [f, PAGE_GUIDE_LABELS[f]]));
		const paperTemplateOptions = Object.fromEntries(PAPER_TEMPLATES.map((t) => [t, PAPER_TEMPLATE_LABELS[t]]));
		const doubleTapOptions = Object.fromEntries(
			PENCIL_GESTURE_ACTIONS.filter((a) => a.value !== "system" && a.value !== "none").map((a) => [a.value, a.label]),
		);
		const squeezeOptions = Object.fromEntries(PENCIL_GESTURE_ACTIONS.map((a) => [a.value, a.label]));
		const geminiModelOptions = Object.fromEntries(GEMINI_MODELS.map((m) => [m.value, m.label]));

		return [
			{
				type: "group",
				heading: "Workspace",
				items: [
					{
						name: "Show ink toolbar on this device",
						desc: "Drag the grip to move the toolbar. Tap to collapse or hold to dock.",
						control: { type: "toggle", key: "toolbarVisible" },
					},
					{
						name: "Show ink",
						control: { type: "toggle", key: "inkVisible" },
					},
					{
						name: "Tap empty space to type (this device)",
						desc: "In Markdown editing mode, tapping open space inserts temporary padding. On iPad, taps on an Ink Pages note open a text box.",
						control: { type: "toggle", key: "tapToType" },
					},
					{
						name: "Mouse draws (this device)",
						desc: "Draw with the primary mouse button. Off: the mouse reads, and the Select tool rearranges ink. Pens always draw; fingers always scroll.",
						visible: !Platform.isMobile,
						control: { type: "toggle", key: "mouseDraws" },
					},
					{
						name: "Pen on this device",
						desc: "Show the full drawing toolbar for a pen even when the mouse doesn't draw. Turns on automatically on first pen contact.",
						visible: !Platform.isMobile,
						control: { type: "toggle", key: "penDevice" },
					},
				],
			},
			{
				type: "group",
				heading: "Paper",
				items: [
					{
						name: "Page boundary guides",
						desc: "Show page breaks and print margins in the editor.",
						control: { type: "dropdown", key: "pageGuide", options: pageGuideOptions },
					},
					{
						name: "Paper template (this device)",
						desc: "Calibrated 5 mm dot/square grid or 7 mm ruled lines inside your sheet bounds.",
						control: { type: "dropdown", key: "paperTemplate", options: paperTemplateOptions },
					},
				],
			},
			{
				type: "group",
				heading: "PDF export",
				items: [
					{
						name: "Include ink in PDF export (this device)",
						desc: "Draw ink in Obsidian's \"Export to PDF\". One-off export actions in the toolbar leave this toggle unchanged.",
						control: { type: "toggle", key: "includeInkInPdf" },
					},
					{
						name: "Include paper template in PDF (this device)",
						desc: "Render the selected dot, grid, or ruled template onto exported PDF pages.",
						visible: () => this.plugin.getSettings().paperTemplate !== "none",
						control: { type: "toggle", key: "includePaperInPdf" },
					},
					{
						name: "Default export style",
						desc: "Themed uses your Obsidian theme. Document uses white paper and 12 pt text. Choose ⋯ → PDF to override this once.",
						control: { type: "dropdown", key: "defaultExportStyle", options: { themed: "Themed", document: "Document" } },
					},
					{
						name: "Document style font",
						desc: "Font of the document-style PDF export (12 pt).",
						control: { type: "dropdown", key: "docExportFont", options: { serif: "Serif (Times New Roman)", sans: "Sans (Calibri)" } },
					},
				],
			},
			{
				type: "group",
				heading: "Pen",
				items: [
					{
						name: "Pen feel",
						desc: "Ballpoint: constant width. Fountain pen: pressure and velocity taper. Pencil: textured graphite shading. Marker: translucent felt-tip. Calligraphy: directional broad nib.",
						control: {
							type: "dropdown",
							key: "penFeel",
							options: {
								ball: "Ballpoint",
								notes: "Fountain pen",
								pencil: "Pencil",
								marker: "Marker",
								calligraphy: "Calligraphy",
							},
						},
					},
					{
						name: "Tilt shading",
						desc: "Tilting the stylus widens strokes for shading (works with Ballpoint, Fountain pen, Pencil, Calligraphy, Marker, and Highlighter).",
						control: { type: "toggle", key: "tiltShading" },
					},
					{
						name: "Smoothing",
						desc: "Filters jitter while you write without delaying the pen tip. Snapped shapes keep crisp geometry.",
						control: {
							type: "dropdown",
							key: "smoothing",
							options: { off: "Off", light: "Light", medium: "Medium (default)", strong: "Strong" },
						},
					},
					{
						name: "Thin width (px)",
						desc: `Default ${DEFAULT_PEN_WIDTHS.thin}. Also adjustable live from the Pen toolbar popover.`,
						control: { type: "number", key: "penWidths.thin", min: 0.5, step: 0.1 },
					},
					{
						name: "Dashed width (px)",
						desc: `Default ${DEFAULT_PEN_WIDTHS.dashed}. Also adjustable live from the Pen toolbar popover.`,
						control: { type: "number", key: "penWidths.dashed", min: 0.5, step: 0.1 },
					},
					{
						name: "Thick width (px)",
						desc: `Default ${DEFAULT_PEN_WIDTHS.thick}. Also adjustable live from the Pen toolbar popover.`,
						control: { type: "number", key: "penWidths.thick", min: 0.5, step: 0.1 },
					},
				],
			},
			{
				type: "group",
				heading: "Gestures",
				items: [
					{
						name: "Snap to shape",
						desc: "Draw a shape and hold the pen still to snap cleanly. Keep the pen down to adjust size or angle.",
						control: { type: "toggle", key: "shapeSnap" },
					},
					{
						name: "Hold delay (ms)",
						desc: `How long the pen stays still before snapping. Default ${DEFAULT_HOLD_MS} (${HOLD_MS_MIN}–${HOLD_MS_MAX}).`,
						visible: () => this.plugin.getSettings().shapeSnap,
						control: { type: "number", key: "shapeHoldMs", min: HOLD_MS_MIN, max: HOLD_MS_MAX, step: 50 },
					},
					{
						name: "Scribble to erase",
						desc: "Scribble quickly back and forth over strokes to erase them without leaving marks.",
						control: { type: "toggle", key: "scribbleErase" },
					},
					{
						name: "Double-tap with the Pencil tip",
						desc: "Tap twice quickly with the Pencil tip to trigger the action below. Taps beside recent handwriting are ignored.",
						control: { type: "toggle", key: "doubleTapEraser" },
					},
					{
						name: "Double-tap action",
						desc: "Action triggered by Pencil tip double-tap.",
						visible: () => this.plugin.getSettings().doubleTapEraser,
						control: { type: "dropdown", key: "doubleTapAction", options: doubleTapOptions },
					},
					{
						name: "Apple Pencil Pro squeeze action",
						desc: "Action when a squeeze gesture is forwarded by a compatible host bridge. On iPad without a bridge, use tip double-tap or toolbar buttons.",
						control: { type: "dropdown", key: "squeezeAction", options: squeezeOptions },
					},
				],
			},
			{
				type: "group",
				heading: "Google Gemini & AI assistant (this device)",
				items: [
					{
						name: "Gemini API key (this device)",
						desc: "Optional Google AI Studio API key (aistudio.google.com/apikey) for direct in-app replies and Gemini Vision LaTeX. Without a key, use the Gemini web handoff or sidebar.",
						render: (setting) => {
							setting
								.addText((t) => {
									t.inputEl.type = "password";
									t.setPlaceholder("AIza...");
									t.setValue(this.plugin.getSettings().geminiApiKey);
									t.onChange((v) => this.plugin.updateSettings({ geminiApiKey: v }));
								})
								.addButton((b) =>
									b.setButtonText("Google AI Pro ↗").onClick(() => {
										window.open(GEMINI_WEB_URL, "_blank", "noopener");
									}),
								);
						},
					},
					{
						name: "Gemini model",
						desc: "Model for the in-app Gemini AI assistant.",
						control: { type: "dropdown", key: "geminiModel", options: geminiModelOptions },
					},
				],
			},
			{
				type: "group",
				heading: "Formulas (LaTeX)",
				items: [
					{
						name: "Formula mode (auto LaTeX)",
						desc: "When enabled (or via the fx button), pausing after writing an equation converts it into LaTeX ($...$ / $$...$$).",
						control: { type: "toggle", key: "mathMode" },
					},
					{
						name: "Auto-convert pause (ms)",
						desc: `Delay after the last stroke before converting (${MATH_AUTO_DELAY_MIN}–${MATH_AUTO_DELAY_MAX} ms, default ${DEFAULT_MATH_AUTO_DELAY_MS}).`,
						control: { type: "number", key: "mathAutoDelayMs", min: MATH_AUTO_DELAY_MIN, max: MATH_AUTO_DELAY_MAX, step: 100 },
					},
					{
						name: "LaTeX delimiters",
						control: {
							type: "dropdown",
							key: "mathDelimiters",
							options: {
								auto: "Auto ($$ for fractions/roots, $ inline)",
								inline: "Inline ($...$)",
								block: "Block ($$...$$)",
							},
						},
					},
					{
						name: "Formula recognizer (this device)",
						desc: "Built-in offline recognizer works with no API key. Optional Gemini or OpenAI Vision improves complex handwritten equations.",
						control: {
							type: "dropdown",
							key: "mathProvider",
							options: {
								offline: "Built-in offline recognizer",
								gemini: "Gemini Vision API",
								openai: "OpenAI Vision API",
							},
						},
					},
					{
						name: "Vision API key (this device)",
						desc: "Stored locally on this device only (never synced to your vault).",
						visible: () => this.plugin.getSettings().mathProvider !== "offline",
						render: (setting) => {
							setting.addText((t) => {
								t.inputEl.type = "password";
								t.setPlaceholder("Paste API key");
								t.setValue(this.plugin.getSettings().mathApiKey);
								t.onChange((v) => this.plugin.updateSettings({ mathApiKey: v }));
							});
						},
					},
				],
			},
			{
				type: "group",
				heading: "Drawing tools",
				items: [
					{
						name: "Eraser",
						desc: "Whole stroke, or precise: erase only the part you touch.",
						control: { type: "dropdown", key: "eraserMode", options: { stroke: "Whole stroke", precise: "Precise" } },
					},
					{
						name: "Precise eraser size",
						visible: () => this.plugin.getSettings().eraserMode === "precise",
						control: { type: "dropdown", key: "eraserSize", options: { s: "Small", m: "Medium", l: "Large" } },
					},
					{
						name: "Erase highlighter only",
						control: { type: "toggle", key: "eraseHighlighterOnly" },
					},
					{
						name: "Straight-line highlighter",
						desc: "The highlighter draws a straight line from where you start (snapped to horizontal within a few degrees).",
						control: { type: "toggle", key: "highlighterStraight" },
					},
					{
						name: "Select tool (mouse)",
						desc: "Drag a rectangle, or draw a freeform lasso. A click on a stroke selects it.",
						visible: !Platform.isMobile,
						control: { type: "dropdown", key: "selectMode", options: { rect: "Rectangle", lasso: "Freeform lasso" } },
					},
					{
						name: "Lasso selects",
						control: {
							type: "dropdown",
							key: "lassoFilter",
							options: { both: "Pen and highlighter", pen: "Pen only", highlighter: "Highlighter only" },
						},
					},
				],
			},
			{
				type: "group",
				heading: "Files",
				items: [
					{
						name: "Ink folder",
						desc: `Ink is stored as one JSON file per note: <folder>/<note path>.json. Use a visible folder so sync includes it. Current folder: ${this.plugin.getSettings().inkFolder}`,
						render: (setting) => {
							let pending = this.plugin.getSettings().inkFolder;
							setting
								.addText((t) =>
									t
										.setPlaceholder(DEFAULT_INK_FOLDER)
										.setValue(this.plugin.getSettings().inkFolder)
										.onChange((v) => (pending = v)),
								)
								.addButton((b) =>
									b.setButtonText("Change").onClick(() => {
										const to = sanitizeFolder(pending, "");
										const from = this.plugin.store.rootFolder;
										if (!to || to.startsWith(`${from}/`) || from.startsWith(`${to}/`)) {
											new Notice("Choose a visible vault folder that is not inside (or around) the current ink folder.");
											return;
										}
										if (to === from) return;
										new InkFolderModal(this.app, this.plugin, from, to, () => this.refreshTab()).open();
									}),
								);
						},
					},
					{
						name: "Screenshot folder",
						desc: "Where lasso screenshots go (\"Save to vault\" and \"Insert into note\").",
						control: { type: "text", key: "screenshotFolder", placeholder: DEFAULT_SCREENSHOT_FOLDER },
					},
					{
						name: "Layout alignment",
						desc: "Tip: keep \"Readable line length\" on so drawings line up across devices.",
						searchable: false,
					},
				],
			},
		];
	}

	/** Fallback imperative renderer for Obsidian < 1.13.0 (newer versions use `getSettingDefinitions`). */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const panel = containerEl.createDiv({ cls: "pl-settings" });
		this.renderDefinitions(panel, this.getSettingDefinitions());
	}

	private renderDefinitions(containerEl: HTMLElement, items: readonly SettingDefinitionItem[]): void {
		for (const item of items) {
			const visible = typeof item.visible === "function" ? item.visible() : item.visible !== false;
			if (!visible) continue;
			if ("type" in item && item.type === "group") {
				if (item.heading) new Setting(containerEl).setName(item.heading).setHeading();
				this.renderDefinitions(containerEl, item.items ?? []);
				continue;
			}
			const def = item as SettingDefinition;
			const setting = new Setting(containerEl).setName(def.name);
			if (def.desc) setting.setDesc(def.desc);
			if ("render" in def && def.render) {
				def.render(setting, undefined as never);
				continue;
			}
			if (!("control" in def) || !def.control) continue;
			const ctl = def.control;
			const val = this.getControlValue(ctl.key);
			const strVal = typeof val === "string" || typeof val === "number" ? String(val) : "";
			if (ctl.type === "toggle") {
				setting.addToggle((t) => t.setValue(Boolean(val)).onChange((v) => this.setControlValue(ctl.key, v)));
			} else if (ctl.type === "dropdown") {
				setting.addDropdown((d) => {
					for (const [k, label] of Object.entries(ctl.options)) d.addOption(k, label);
					return d.setValue(strVal).onChange((v) => this.setControlValue(ctl.key, v));
				});
			} else if (ctl.type === "text") {
				setting.addText((t) => {
					if (ctl.placeholder) t.setPlaceholder(ctl.placeholder);
					t.setValue(strVal).onChange((v) => this.setControlValue(ctl.key, v));
				});
			} else if (ctl.type === "number") {
				setting.addText((t) => {
					t.inputEl.type = "number";
					if (ctl.step !== undefined) t.inputEl.step = String(ctl.step);
					if (ctl.min !== undefined) t.inputEl.min = String(ctl.min);
					if (ctl.max !== undefined) t.inputEl.max = String(ctl.max);
					t.setValue(strVal).onChange((v) => this.setControlValue(ctl.key, v));
				});
			}
		}
	}
}

/** Confirm an ink folder change: move the existing ink files, or switch without moving them. */
class InkFolderModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: InkPagesPlugin,
		private readonly from: string,
		private readonly to: string,
		private readonly done: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const count = this.plugin.inkFilesIn(this.from).length;
		this.titleEl.setText("Change ink folder");
		const { contentEl } = this;
		contentEl.createEl("p", { text: `New ink folder: ${this.to}` });
		contentEl.createEl("p", {
			text:
				count > 0
					? `${count} ink file${count === 1 ? " is" : "s are"} in ${this.from}. Move them to the new folder? If you switch without moving, existing ink stays in ${this.from} and does not show until it is moved.`
					: `There is no ink in ${this.from} yet.`,
		});
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: "The setting syncs to your other devices. Let sync finish on every device before drawing there.",
		});
		const row = contentEl.createDiv({ cls: "modal-button-container" });
		const run = (move: boolean) => {
			this.close();
			void this.plugin.changeInkFolder(this.to, move).then((r) => {
				if (!r) new Notice("The ink folder was not changed.");
				else if (move) new Notice(`Moved ${r.moved} ink file${r.moved === 1 ? "" : "s"} to ${this.to}.${r.skipped ? ` ${r.skipped} skipped (already there or failed; still in ${this.from}).` : ""}`);
				this.done();
			});
		};
		if (count > 0) {
			row.createEl("button", { text: "Move ink and switch", cls: "mod-cta" }).addEventListener("click", () => run(true));
			row.createEl("button", { text: "Switch without moving" }).addEventListener("click", () => run(false));
		} else {
			row.createEl("button", { text: "Switch", cls: "mod-cta" }).addEventListener("click", () => run(false));
		}
		row.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
