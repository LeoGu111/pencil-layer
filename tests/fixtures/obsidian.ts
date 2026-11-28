// Obsidian supplies these at runtime. Its npm package ships only type declarations.
export const Platform = { isIosApp: true, isMobile: false, isDesktopApp: false };
export const editorInfoField = undefined;
export class Modal {
	constructor(public app?: unknown) {}
	open(): void {}
	close(): void {}
}
export class Plugin {
	app: unknown;
	manifest: unknown;
	constructor(app?: unknown, manifest?: unknown) {
		this.app = app;
		this.manifest = manifest;
	}
	loadData(): Promise<unknown> {
		return Promise.resolve(null);
	}
	saveData(_data: unknown): Promise<void> {
		return Promise.resolve();
	}
	register(_cb: () => void): void {}
	registerEvent(_ref: unknown): void {}
	registerDomEvent(_el: unknown, _type: string, _cb: unknown, _opts?: unknown): void {}
	registerEditorExtension(_ext: unknown): void {}
	registerView(_type: string, _creator: unknown): void {}
	registerMarkdownPostProcessor(_cb: unknown): void {}
	addRibbonIcon(_icon: string, _title: string, _cb: () => void): unknown {
		return null;
	}
	addCommand(_cmd: unknown): unknown {
		return _cmd;
	}
	addSettingTab(_tab: unknown): void {}
}
export class PluginSettingTab {
	app: unknown;
	plugin: unknown;
	containerEl: unknown;
	constructor(app?: unknown, plugin?: unknown) {
		this.app = app;
		this.plugin = plugin;
	}
	display(): void {}
	getControlValue(_key: string): unknown {
		return undefined;
	}
	setControlValue(_key: string, _value: unknown): void {}
	getSettingDefinitions(): unknown[] {
		return [];
	}
}
export class ItemView {
	constructor(public leaf?: unknown) {}
}
export class MarkdownView {}
export class MarkdownRenderChild {
	constructor(public containerEl?: unknown) {}
}
export class Setting {
	constructor(_containerEl?: unknown) {}
}
export class Vault {
	static recurseChildren(_folder: unknown, _cb: (file: unknown) => void): void {}
}
export class Scope {
	constructor(_parent?: unknown) {}
	register(_modifiers: unknown, _key: unknown, _cb: unknown): void {}
}
export class Menu {}
export class ToggleComponent {}
export async function requestUrl(): Promise<unknown> {
	return { status: 200, json: {} };
}
export class TFile {
	constructor(public path = "") {}
}
export class TFolder {
	constructor(public path = "") {}
}
export function normalizePath(path: string): string {
	return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}
export class Notice {
	constructor(_message: string, _timeout?: number) {}
}
export function setIcon(): void {}
export function setTooltip(): void {}
export async function loadMathJax(): Promise<void> {}
export function renderMath(source: string, _display: boolean): HTMLElement {
	const doc = (globalThis as unknown as { activeDocument?: { createElement?(tag: string): HTMLElement } }).activeDocument;
	const el = doc?.createElement?.("span");
	if (el) el.textContent = source;
	return el ?? ({ textContent: source } as unknown as HTMLElement);
}
export async function finishRenderMath(): Promise<void> {}
