/**
 * Pure stroke paint metadata (opacity, blend mode, SVG filter) shared by DOM and canvas renderers.
 * No DOM / Obsidian imports.
 */
import type { PenStyle, Point, ShapeFill, Tool } from "./model";
import { shapePressure } from "./penInput";

export function fillOpacity(fill: ShapeFill): number {
	return fill === "light" ? 0.25 : 1;
}

/** SVG filter id for subtle graphite paper grain on pencil strokes. */
export const GRAPHITE_FILTER_ID = "pl-graphite-grain";

export interface StrokePaintSpec {
	opacity: number;
	multiplyLight: boolean;
	graphiteFilter: boolean;
}

/** Mean raw pressure across a stroke's points, defaulting to `0.5` when empty. */
export function meanPressure(points: readonly Point[]): number {
	if (points.length === 0) return 0.5;
	let sum = 0;
	for (const p of points) sum += p[2];
	return sum / points.length;
}

/** Paint metadata (opacity, light-theme multiply blend, graphite filter) for a stroke's tool/style. */
export function strokePaintSpec(tool: Tool, style: PenStyle | undefined, avgPressure?: number): StrokePaintSpec {
	if (tool === "highlighter") {
		return { opacity: 0.35, multiplyLight: true, graphiteFilter: false };
	}
	if (style === "pencil") {
		const p = shapePressure(avgPressure ?? 0.5);
		return {
			opacity: Math.round(Math.max(0.5, Math.min(0.84, 0.5 + 0.34 * p)) * 100) / 100,
			multiplyLight: false,
			graphiteFilter: true,
		};
	}
	if (style === "marker") {
		return { opacity: 0.84, multiplyLight: true, graphiteFilter: false };
	}
	return { opacity: 1, multiplyLight: false, graphiteFilter: false };
}
