/**
 * Pure calibrated paper template definitions (blank, 5mm dots, 5mm grid, 7mm ruled).
 * Zero DOM / Obsidian imports so all millimeter calibration and sanitization are deterministic and unit-tested.
 */
import { PX_PER_CM } from "./geometryGuide";

export type PaperTemplate = "none" | "dots" | "grid" | "ruled";

export const PAPER_TEMPLATES: readonly PaperTemplate[] = ["none", "dots", "grid", "ruled"];

export const PAPER_TEMPLATE_LABELS: Readonly<Record<PaperTemplate, string>> = {
	none: "Blank",
	dots: "Dots",
	grid: "Grid",
	ruled: "Ruled",
};

/** Cycle to the next paper template (`none` → `dots` → `grid` → `ruled` → `none`). */
export function nextPaperTemplate(current: PaperTemplate): PaperTemplate {
	const idx = PAPER_TEMPLATES.indexOf(current);
	return PAPER_TEMPLATES[(idx + 1) % PAPER_TEMPLATES.length];
}

/** Validate a stored paper template value, falling back to `fallback` if invalid. */
export function sanitizePaperTemplate(v: unknown, fallback: PaperTemplate = "none"): PaperTemplate {
	return PAPER_TEMPLATES.includes(v as PaperTemplate) ? (v as PaperTemplate) : fallback;
}

export interface PaperPatternSpec {
	id: string;
	width: number;
	height: number;
	kind: "dots" | "grid" | "ruled";
	dotRadius?: number;
}

/**
 * Calibrated SVG/PDF repeating pattern tile geometry at CSS 96 dpi (`PX_PER_CM`):
 * - `dots`: 5 mm × 5 mm tile with 0.9 px dot radius
 * - `grid`: 5 mm × 5 mm tile
 * - `ruled`: 10 mm × 7 mm tile (7 mm line spacing)
 */
export function paperPatternSpec(template: Exclude<PaperTemplate, "none">): PaperPatternSpec {
	switch (template) {
		case "dots": {
			const size = PX_PER_CM * 0.5;
			return { id: "pl-paper-dots", width: size, height: size, kind: "dots", dotRadius: 0.9 };
		}
		case "grid": {
			const size = PX_PER_CM * 0.5;
			return { id: "pl-paper-grid", width: size, height: size, kind: "grid" };
		}
		case "ruled":
			return { id: "pl-paper-ruled", width: PX_PER_CM * 1.0, height: PX_PER_CM * 0.7, kind: "ruled" };
	}
}
