import { describe, expect, it } from "vitest";
import {
	CALLIGRAPHY_NIB_ANGLE,
	bbox,
	hitTestStrokeSegment,
	strokeToPath,
	variableRibbonPath,
} from "../src/geometry";
import { GRAPHITE_FILTER_ID, meanPressure, strokePaintSpec } from "../src/inkStyle";
import type { Point } from "../src/model";
import { PressureSmoother, pointerAzimuthRad, shapePressure } from "../src/penInput";

/** Sample points along an SVG path made of M / L / Q / Z commands. */
function sampleOutlinePath(d: string): [number, number][] {
	const tokens = d.match(/[MLQZ]|-?\d+(\.\d+)?/g) ?? [];
	const out: [number, number][] = [];
	let i = 0;
	let cur: [number, number] = [0, 0];
	while (i < tokens.length) {
		const cmd = tokens[i++];
		if (cmd === "M" || cmd === "L") {
			cur = [Number(tokens[i++]), Number(tokens[i++])];
			out.push(cur);
		} else if (cmd === "Q") {
			// outlineToPath writes `Q` once followed by repeated `cx cy ex ey` pairs.
			while (i < tokens.length && !/^[MLQZ]$/.test(tokens[i])) {
				const cx = Number(tokens[i++]);
				const cy = Number(tokens[i++]);
				const ex = Number(tokens[i++]);
				const ey = Number(tokens[i++]);
				for (let k = 1; k <= 6; k++) {
					const t = k / 6;
					const u = 1 - t;
					out.push([
						u * u * cur[0] + 2 * u * t * cx + t * t * ex,
						u * u * cur[1] + 2 * u * t * cy + t * t * ey,
					]);
				}
				cur = [ex, ey];
			}
		}
	}
	return out;
}

/** Measure outline vertical span `[minY, maxY]` near `targetX` within `band`. */
function ySpanNearX(d: string, targetX: number, band = 2): number {
	const pts = sampleOutlinePath(d).filter(([x]) => Math.abs(x - targetX) <= band);
	let minY = Infinity;
	let maxY = -Infinity;
	for (const [, y] of pts) {
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	return maxY - minY;
}

/** Measure average perpendicular thickness across the middle 50% of a straight stroke along `(dx, dy)`. */
function midCrossThickness(d: string, x0: number, y0: number, x1: number, y1: number): number {
	const len = Math.hypot(x1 - x0, y1 - y0);
	const tx = (x1 - x0) / len;
	const ty = (y1 - y0) / len;
	const nx = -ty;
	const ny = tx;
	const pts = sampleOutlinePath(d).filter(([x, y]) => {
		const along = (x - x0) * tx + (y - y0) * ty;
		return along >= len * 0.25 && along <= len * 0.75;
	});
	let minN = Infinity;
	let maxN = -Infinity;
	for (const [x, y] of pts) {
		const perp = (x - x0) * nx + (y - y0) * ny;
		if (perp < minN) minN = perp;
		if (perp > maxN) maxN = perp;
	}
	return maxN - minN;
}

describe("inkPhysics: pressure & azimuth helpers", () => {
	it("shapePressure and PressureSmoother respond smoothly across the full [0, 1] range", () => {
		expect(shapePressure(0.1)).toBeLessThan(0.3);
		expect(shapePressure(0.9)).toBeGreaterThan(0.9);
		const smoother = new PressureSmoother();
		const a = smoother.push(0.1);
		const b = smoother.push(0.9);
		expect(a).toBeCloseTo(0.1, 6);
		expect(b).toBeCloseTo(0.1 + 0.35 * 0.8, 6);
	});

	it("pointerAzimuthRad isolates pen events with finite azimuth", () => {
		expect(pointerAzimuthRad({ pointerType: "pen", azimuthAngle: 0.7 })).toBeCloseTo(0.7, 6);
		expect(pointerAzimuthRad({ pointerType: "mouse", azimuthAngle: 0.7 })).toBeNull();
	});
});

describe("inkStyle: shared paint metadata", () => {
	it("exports GRAPHITE_FILTER_ID and computes meanPressure", () => {
		expect(GRAPHITE_FILTER_ID).toBe("pl-graphite-grain");
		expect(meanPressure([])).toBe(0.5);
		expect(meanPressure([[0, 0, 0.2], [10, 0, 0.8]])).toBeCloseTo(0.5, 6);
	});

	it("returns expected StrokePaintSpec for highlighter, pencil, marker, and others", () => {
		expect(strokePaintSpec("highlighter", undefined)).toEqual({
			opacity: 0.35,
			multiplyLight: true,
			graphiteFilter: false,
		});
		expect(strokePaintSpec("pen", "marker")).toEqual({
			opacity: 0.84,
			multiplyLight: true,
			graphiteFilter: false,
		});
		expect(strokePaintSpec("pen", "notes")).toEqual({
			opacity: 1,
			multiplyLight: false,
			graphiteFilter: false,
		});

		const lightPencil = strokePaintSpec("pen", "pencil", 0.05);
		const heavyPencil = strokePaintSpec("pen", "pencil", 0.95);
		expect(lightPencil.graphiteFilter).toBe(true);
		expect(lightPencil.multiplyLight).toBe(false);
		expect(lightPencil.opacity).toBeGreaterThanOrEqual(0.5);
		expect(heavyPencil.opacity).toBeLessThanOrEqual(0.84);
		expect(heavyPencil.opacity).toBeGreaterThan(lightPencil.opacity);
	});
});

describe("variableRibbonPath & tilt upright-prefix invariance", () => {
	it("builds a single closed path from explicit halfWidths and offsets", () => {
		const pts: Point[] = [[0, 0, 0.5], [15, 0, 0.5], [30, 0, 0.5], [45, 0, 0.5], [60, 0, 0.5]];
		const d = variableRibbonPath(pts, [2, 5, 5, 5, 2], 10, 20);
		expect(d.match(/M/g)?.length).toBe(1);
		expect(d.endsWith("Z")).toBe(true);
		expect(ySpanNearX(d, 40, 3)).toBeCloseTo(10, 0);
	});

	it("handles single-point ribbons without NaN", () => {
		const d = variableRibbonPath([[5, 5, 0.5]], [3], 0, 0);
		expect(d.startsWith("M")).toBe(true);
		expect(d.endsWith("Z")).toBe(true);
		expect(d).not.toContain("NaN");
	});

	it("upright prefix width stays unchanged when tilted points are appended to the tail", () => {
		const uprightPts: Point[] = Array.from({ length: 11 }, (_, i) => [i * 10, 50, 0.5] as Point);
		const uprightTilts = uprightPts.map(() => 0.1);
		// Compare upright baseline against a stroke whose first half is upright (0.1) and whose tail tilts flat (0.85).
		const mixedPts: Point[] = Array.from({ length: 21 }, (_, i) => [i * 10, 50, 0.5] as Point);
		const mixedTilts = mixedPts.map((_, i) => (i < 10 ? 0.1 : 0.85));

		for (const style of ["notes", "pencil", "ball", "marker"] as const) {
			const uprightStroke = { tool: "pen" as const, style, size: 4, points: uprightPts, tilts: uprightTilts };
			const mixedStroke = { tool: "pen" as const, style, size: 4, points: mixedPts, tilts: mixedTilts };

			const dUpright = strokeToPath(uprightStroke, { simulatePressure: true });
			const dMixed = strokeToPath(mixedStroke, { simulatePressure: true });

			expect(dMixed.match(/M/g)?.length).toBe(1);
			expect(dMixed.endsWith("Z")).toBe(true);

			// Measure thickness at x = 30 (well inside the upright prefix) vs x = 160 (tilted tail).
			const expectedUprightWidth = style === "marker" ? 4 * 1.9 : 4;
			const mixedPrefixSpan = ySpanNearX(dMixed, 30, 3);
			const mixedTailSpan = ySpanNearX(dMixed, 160, 3);

			expect(mixedPrefixSpan).toBeCloseTo(expectedUprightWidth, 0);
			expect(mixedTailSpan).toBeGreaterThan(mixedPrefixSpan * 1.8);
			// Ensure the upright stroke path didn't swell either (marker has +0.14 thinning at shaped 0.5 pressure).
			expect(ySpanNearX(dUpright, 30, 3)).toBeLessThanOrEqual(expectedUprightWidth + 0.5);
		}
	});
});

describe("broad-edge calligraphy nib", () => {
	it("produces strong directional contrast between parallel (38°) and perpendicular (128°) strokes", () => {
		const len = 120;
		const mkLine = (angle: number): Point[] =>
			Array.from({ length: 13 }, (_, i) => {
				const r = (i / 12) * len;
				return [r * Math.cos(angle), r * Math.sin(angle), 0.5] as Point;
			});

		const parallelPts = mkLine(CALLIGRAPHY_NIB_ANGLE);
		const perpPts = mkLine(CALLIGRAPHY_NIB_ANGLE + Math.PI / 2);

		const dParallel = strokeToPath({ tool: "pen", style: "calligraphy", size: 4, points: parallelPts });
		const dPerp = strokeToPath({ tool: "pen", style: "calligraphy", size: 4, points: perpPts });

		expect(dParallel.match(/M/g)?.length).toBe(1);
		expect(dParallel.endsWith("Z")).toBe(true);
		expect(dPerp.match(/M/g)?.length).toBe(1);
		expect(dPerp.endsWith("Z")).toBe(true);

		const thinWidth = midCrossThickness(
			dParallel,
			parallelPts[0][0],
			parallelPts[0][1],
			parallelPts[12][0],
			parallelPts[12][1],
		);
		const thickWidth = midCrossThickness(
			dPerp,
			perpPts[0][0],
			perpPts[0][1],
			perpPts[12][0],
			perpPts[12][1],
		);

		// Parallel modulation is 0.26; perpendicular modulation is 1.0 (~3.85x contrast).
		expect(thickWidth / thinWidth).toBeGreaterThan(3);
	});

	it("respects PathOptions.simulatePressure lock without popping mid-stroke", () => {
		const pts: Point[] = [[0, 0, 0.5], [20, 0, 0.5], [40, 0, 0.5]];
		const lockedFalse = strokeToPath({ tool: "pen", style: "notes", size: 4, points: pts }, { simulatePressure: false });
		const lockedTrue = strokeToPath({ tool: "pen", style: "notes", size: 4, points: pts }, { simulatePressure: true });
		expect(lockedFalse).not.toBe(lockedTrue);
	});
});

describe("hitTestStrokeSegment with cachedBox", () => {
	it("matches uncached results when cachedBox is supplied", () => {
		const pts: Point[] = [[10, 20, 0.5], [50, 20, 0.5], [90, 40, 0.5]];
		const stroke = { tool: "pen" as const, style: "notes" as const, size: 4, points: pts };
		const box = bbox(pts)!;

		expect(hitTestStrokeSegment(stroke, 50, 0, 50, 40, 5, 0, 0, box)).toBe(true);
		expect(hitTestStrokeSegment(stroke, 200, 0, 200, 40, 5, 0, 0, box)).toBe(false);

		// Fast-reject respects cachedBox bounds when provided.
		const offsetBox = { minX: box.minX - 4, minY: box.minY - 4, maxX: box.maxX + 4, maxY: box.maxY + 4 };
		expect(hitTestStrokeSegment(stroke, 30, 100, 30, 150, 4, 0, 100, offsetBox)).toBe(true);
	});
});
