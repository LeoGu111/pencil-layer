// Browser stand-in for the parts of the Obsidian API the ink view touches (zoom check only).
import { StateField } from "@codemirror/state";

export const Platform = { isIosApp: false, isMobile: false, isDesktop: true, isMacOS: false, isPhone: false, isTablet: false };
export class Notice {
	constructor(_msg?: unknown) {}
	hide(): void {}
	setMessage(): this {
		return this;
	}
}
export class Modal {}
export class TFile {}
export class TFolder {}
export class ToggleComponent {}
export class MarkdownView {}
export class ItemView {}
export class Scope {}
export class App {}
export class Plugin {}
export class MarkdownRenderChild {}
export const normalizePath = (p: string): string => p;
export function setIcon(): void {}
export async function loadMathJax(): Promise<void> {}
export async function finishRenderMath(): Promise<void> {}
export function renderMath(tex: string): HTMLElement {
	const el = document.createElement("span");
	el.textContent = tex;
	return el;
}
export function setTooltip(): void {}
export function requestUrl(): Promise<never> {
	return Promise.reject(new Error("offline"));
}
export const editorInfoField = StateField.define({
	create: () => ({ file: { path: "Test.md", extension: "md", basename: "Test" } }),
	update: (v) => v,
});
