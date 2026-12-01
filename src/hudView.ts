/**
 * Lightweight frosted-glass transient HUD pill for canvas micro-confirmations:
 * - Tool switches (Pencil double-tap, two-finger undo / three-finger redo)
 * - Tactile shape-snap notifications with one-tap "Keep hand-drawn" revert action
 */
import type { EditorView } from "@codemirror/view";
import { setIcon } from "obsidian";
import { docOf, isDomNode, winOf } from "./dom";
import { blockStylusTouch, onTap } from "./tap";

export interface HudOptions {
	icon?: string;
	label: string;
	actionLabel?: string;
	onAction?: () => void;
	durationMs?: number;
}

export class CanvasHudController {
	private el: HTMLElement | null = null;
	private timer = 0;

	constructor(private readonly view: EditorView) {}

	isUiTarget(target: EventTarget | null): boolean {
		return isDomNode(target, docOf(this.view)) && !!this.el && this.el.contains(target);
	}

	show(opts: HudOptions): void {
		const host = this.mountHost();
		if (!host) return;
		this.clearTimer();
		const doc = docOf(this.view);
		if (!doc || !("createElement" in doc)) return;
		this.el?.remove();

		const pill = doc.createElement("div");
		pill.className = "pl-hud-pill";
		pill.setAttribute("role", "status");
		pill.setAttribute("aria-live", "polite");

		const keepFocus = (e: Event) => {
			e.preventDefault();
			e.stopPropagation();
		};
		pill.addEventListener("pointerdown", keepFocus);
		pill.addEventListener("mousedown", keepFocus);
		blockStylusTouch(pill);

		if (opts.icon) {
			const iconEl = doc.createElement("span");
			iconEl.className = "pl-hud-icon";
			setIcon(iconEl, opts.icon);
			pill.appendChild(iconEl);
		}
		const textEl = doc.createElement("span");
		textEl.className = "pl-hud-label";
		textEl.textContent = opts.label;
		pill.appendChild(textEl);

		if (opts.actionLabel && opts.onAction) {
			const btn = doc.createElement("button");
			btn.type = "button";
			btn.className = "pl-hud-action";
			btn.textContent = opts.actionLabel;
			const action = opts.onAction;
			onTap(btn, () => {
				this.hide();
				action();
			});
			pill.appendChild(btn);
		}

		// Clear .view-header when mounted on .workspace-leaf-content.
		const header = "querySelector" in host ? host.querySelector<HTMLElement>(":scope > .view-header") : null;
		const top = header ? header.offsetTop + header.offsetHeight + 12 : 12;
		pill.style.top = `${Math.round(top)}px`;

		host.appendChild(pill);
		this.el = pill;

		const ms = opts.durationMs ?? (opts.onAction ? 3200 : 1200);
		this.timer = winOf(this.view).setTimeout(() => this.hide(), ms);
	}

	hide(): void {
		this.clearTimer();
		this.el?.remove();
		this.el = null;
	}

	destroy(): void {
		this.hide();
	}

	private clearTimer(): void {
		if (!this.timer) return;
		winOf(this.view).clearTimeout(this.timer);
		this.timer = 0;
	}

	private mountHost(): HTMLElement | null {
		const dom = this.view.dom as HTMLElement | undefined;
		if (dom && typeof dom.closest === "function") {
			const leaf = dom.closest(".workspace-leaf-content");
			if (leaf instanceof (docOf(this.view).defaultView?.HTMLElement ?? HTMLElement)) return leaf;
		}
		return dom ?? this.view.scrollDOM?.parentElement ?? null;
	}
}
