/**
 * Pure geometry helpers: stroke → SVG path, bounding boxes and eraser hit-testing.
 *
 * Coordinates: stroke points are in the stroke's LOCAL space (x relative to content left,
 * y relative to the anchor line top). Callers that work in overlay space pass the anchor
 * line's offset (`offsetX`, `offsetY`), which is simply added to every point.
 */
import { getStroke, getStrokeOutlinePoints, getStrokePoints } from "perfect-freehand";
import { penStyleOf } from "./model";
import type { Point, Stroke } from "./model";
import { shapePressure, tiltWidthMultiplier } from "./penInput";
import { DASH_MIN_DISTANCE, curvePath, fmt, polylinePath, thinPoints } from "./smoothing";

/** Broad-edge calligraphy nib angle (38° in radians). */
export const CALLIGRAPHY_NIB_ANGLE = (38 * Math.PI) / 180;

export interface PathOptions {
	/** Added to every x (default 0). */
	offsetX?: number;
	/** Added to every y — typically the anchor line block's top (default 0). */
	offsetY?: number;
	/** Pass `false` while the stroke is still being drawn (in-progress rendering). Default true. */
	last?: boolean;
	/** Override automatic constant-pressure detection so live strokes don't pop mid-stroke. */
	simulatePressure?: boolean;
}

type StrokeShape = Pick<Stroke, "tool" | "size" | "points" | "style" | "fill"> & { shape?: Stroke["shape"]; tilts?: Stroke["tilts"] };

/** Turn a perfect-freehand outline polygon into a smooth closed SVG path (quadratic midpoints). */
export function outlineToPath(outline: number[][]): string {
	const len = outline.length;
	if (len === 0) return "";
	if (len < 3) {
		return "M" + outline.map((p) => `${fmt(p[0])} ${fmt(p[1])}`).join(" L") + " Z";
	}
	let d = `M${fmt(outline[0][0])} ${fmt(outline[0][1])} Q`;
	for (let i = 0; i < len; i++) {
		const a = outline[i];
		const b = outline[(i + 1) % len];
		d += `${fmt(a[0])} ${fmt(a[1])} ${fmt((a[0] + b[0]) / 2)} ${fmt((a[1] + b[1]) / 2)} `;
	}
	return d + "Z";
}

/**
 * Is this stroke drawn as a stroked centerline (ballpoint / dashed pen) rather than a filled
 * perfect-freehand outline (Notes-style pen, highlighter)?
 */
export function isCenterline(stroke: Pick<Stroke, "tool" | "style" | "tilts" | "fill">): boolean {
	// A closed centerline lets SVG and Canvas fill the interior separately from the border.
	if (stroke.fill) return true;
	const style = penStyleOf(stroke);
	if (style === "dashed" || style === "dotted") return true;
	if (style !== "ball") return false;
	return !(stroke.tilts && stroke.tilts.some((t) => tiltWidthMultiplier(t, "ball", stroke.tool) > 1.01));
}

/** Is this a dashed pen stroke? (Legacy "dotted" strokes render dashed too.) */
export function isDashed(stroke: Pick<Stroke, "tool" | "style">): boolean {
	const style = penStyleOf(stroke);
	return style === "dashed" || style === "dotted";
}

/** Visible dash and gap lengths (px) of the dashed pen at its default 1.6 px width (GoodNotes-like). */
export const DASH_LENGTH = 7;
export const DASH_GAP = 5;
const DASH_BASE_WIDTH = 1.6;

/**
 * `stroke-dasharray` of a dashed stroke: fixed screen-space dash/gap (scaled up only for wider pens),
 * with round caps, so the drawn dash is `DASH_LENGTH` and the gap `DASH_GAP`. The pattern starts at
 * the stroke's first point (dashoffset 0) and depends only on the path geometry, never on speed.
 */
export function dashArray(stroke: Pick<Stroke, "tool" | "style" | "size">): string | null {
	if (!isDashed(stroke)) return null;
	const k = Math.max(1, stroke.size / DASH_BASE_WIDTH);
	return `${fmt(Math.max(0.5, DASH_LENGTH * k - stroke.size))} ${fmt(DASH_GAP * k + stroke.size)}`;
}

/**
 * Centerline path of a ballpoint / dashed stroke: a smooth quadratic-midpoint curve (`curvePath`),
 * or straight segments for snapped shapes (already clean; corners must stay sharp). Dashed strokes
 * first drop points closer than 1.5 px (`thinPoints`) so jitter can't add path length. A single
 * point yields a zero-length segment, which round caps render as a dot.
 */
export function centerlinePath(
	stroke: Pick<Stroke, "tool" | "style" | "points"> & { shape?: Stroke["shape"] },
	offsetX = 0,
	offsetY = 0,
): string {
	const pts = stroke.points;
	if (pts.length === 0) return "";
	if (stroke.shape) return polylinePath(pts, offsetX, offsetY);
	if (pts.length === 1) return polylinePath(pts, offsetX, offsetY);
	return curvePath(isDashed(stroke) ? thinPoints(pts, DASH_MIN_DISTANCE) : pts, offsetX, offsetY);
}

/** True when every point has the same pressure (mouse, or a device without pressure). */
function constantPressure(points: readonly Point[]): boolean {
	for (let i = 1; i < points.length; i++) if (points[i][2] !== points[0][2]) return false;
	return true;
}

/**
 * Subdivide long segments caused by very fast stylus movement so `perfect-freehand` always gets
 * dense samples and never pinches, twists, or breaks into disconnected segments. Uses cubic Hermite
 * interpolation along the stroke with linear pressure/tilt blending.
 */
export function densifyPoints(
	points: readonly Point[],
	maxStep = 6,
	tilts?: readonly number[],
): { points: Point[]; tilts?: number[] } {
	const n = points.length;
	if (n < 2 || maxStep <= 0) {
		return { points: points.slice(), ...(tilts ? { tilts: tilts.slice() } : {}) };
	}
	let needsSplit = false;
	const maxSq = maxStep * maxStep;
	for (let i = 1; i < n; i++) {
		const dx = points[i][0] - points[i - 1][0];
		const dy = points[i][1] - points[i - 1][1];
		if (dx * dx + dy * dy > maxSq) {
			needsSplit = true;
			break;
		}
	}
	if (!needsSplit) {
		return { points: points.slice(), ...(tilts ? { tilts: tilts.slice() } : {}) };
	}
	const outPts: Point[] = [points[0]];
	const outTilts: number[] | undefined = tilts ? [tilts[0] ?? 0] : undefined;
	for (let i = 1; i < n; i++) {
		const p1 = points[i - 1];
		const p2 = points[i];
		const dist = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
		if (dist > maxStep) {
			const steps = Math.min(48, Math.ceil(dist / maxStep));
			const p0 = points[Math.max(0, i - 2)];
			const p3 = points[Math.min(n - 1, i + 1)];
			const t1 = tilts?.[i - 1] ?? 0;
			const t2 = tilts?.[i] ?? 0;
			// Average adjacent unit directions before scaling to this chord. A long
			// neighboring segment must not pull a short one back over itself.
			const dx = p2[0] - p1[0];
			const dy = p2[1] - p1[1];
			const prevLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
			const nextLen = Math.hypot(p3[0] - p2[0], p3[1] - p2[1]);
			const startX = prevLen ? (dx + dist * ((p1[0] - p0[0]) / prevLen)) / 2 : dx;
			const startY = prevLen ? (dy + dist * ((p1[1] - p0[1]) / prevLen)) / 2 : dy;
			const endX = nextLen ? (dx + dist * ((p3[0] - p2[0]) / nextLen)) / 2 : dx;
			const endY = nextLen ? (dy + dist * ((p3[1] - p2[1]) / nextLen)) / 2 : dy;
			for (let k = 1; k < steps; k++) {
				const t = k / steps;
				const u = 1 - t;
				const chord = t * t * (3 - 2 * t);
				const start = t * u * u;
				const end = -t * t * u;
				const x = p1[0] + chord * dx + start * startX + end * endX;
				const y = p1[1] + chord * dy + start * startY + end * endY;
				const p = p1[2] + (p2[2] - p1[2]) * t;
				outPts.push([x, y, p]);
				if (outTilts) outTilts.push(t1 + (t2 - t1) * t);
			}
		}
		outPts.push(p2);
		if (outTilts) outTilts.push(tilts![i] ?? 0);
	}
	return { points: outPts, ...(outTilts ? { tilts: outTilts } : {}) };
}

function pointTangent(points: readonly Point[], index: number): [number, number] {
	const n = points.length;
	const p = points[index];
	let dx = 0;
	let dy = 0;
	if (index > 0 && index < n - 1) {
		dx = points[index + 1][0] - points[index - 1][0];
		dy = points[index + 1][1] - points[index - 1][1];
	}
	if (dx * dx + dy * dy <= 1e-12) {
		for (let j = index + 1; j < n; j++) {
			const tx = points[j][0] - p[0];
			const ty = points[j][1] - p[1];
			if (tx * tx + ty * ty > 1e-12) {
				dx = tx;
				dy = ty;
				break;
			}
		}
	}
	if (dx * dx + dy * dy <= 1e-12) {
		for (let j = index - 1; j >= 0; j--) {
			const tx = p[0] - points[j][0];
			const ty = p[1] - points[j][1];
			if (tx * tx + ty * ty > 1e-12) {
				dx = tx;
				dy = ty;
				break;
			}
		}
	}
	const len = Math.hypot(dx, dy);
	return len > 1e-6 ? [dx / len, dy / len] : [1, 0];
}

function chiselShift(tangent: [number, number], hw: number, nibX: number, nibY: number, totalLen: number): number {
	const [tx, ty] = tangent;
	const nx = -ty;
	const ny = tx;
	const sign = nibX * nx + nibY * ny >= 0 ? 1 : -1;
	const projT = sign * (nibX * tx + nibY * ty);
	const maxShift = Math.min(hw * 0.85, totalLen * 0.35);
	return Math.max(-maxShift, Math.min(maxShift, projT * hw * 0.85));
}

/**
 * Construct a smooth closed SVG outline (`outlineToPath`) directly from `(points, halfWidths)`
 * by offsetting perpendicular normals (with rounded endcaps, or angled chisel endcaps when
 * `nibAngleRad` is provided for broad-edge calligraphy).
 */
export function variableRibbonPath(
	points: readonly Point[],
	halfWidths: readonly number[],
	offsetX = 0,
	offsetY = 0,
	nibAngleRad?: number,
): string {
	const n = points.length;
	if (n === 0) return "";
	let totalLen = 0;
	for (let i = 1; i < n; i++) {
		totalLen += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
	}
	if (n === 1 || totalLen <= 1e-6) {
		let maxHw = 0.5;
		if (halfWidths.length > 0) {
			maxHw = 0.15;
			for (const w of halfWidths) {
				if (Number.isFinite(w) && w > maxHw) maxHw = w;
			}
		}
		const cx = points[0][0] + offsetX;
		const cy = points[0][1] + offsetY;
		// Two half arcs keep the footprint centered and at the full nib width.
		const angle = nibAngleRad ?? 0;
		const minor = nibAngleRad === undefined ? maxHw : maxHw * 0.35;
		const dx = maxHw * Math.cos(angle);
		const dy = maxHw * Math.sin(angle);
		const start = `${fmt(cx - dx)} ${fmt(cy - dy)}`;
		const end = `${fmt(cx + dx)} ${fmt(cy + dy)}`;
		const arc = `A${fmt(maxHw)} ${fmt(minor)} ${fmt(angle * 180 / Math.PI)} 0 1`;
		return `M${start} ${arc} ${end} ${arc} ${start} Z`;
	}

	const left: number[][] = [];
	const right: number[][] = [];
	const tangents: [number, number][] = [];
	const hws: number[] = [];

	for (let i = 0; i < n; i++) {
		const [tx, ty] = pointTangent(points, i);
		const nx = -ty;
		const ny = tx;
		const rawHw = halfWidths[i] ?? halfWidths[halfWidths.length - 1] ?? 0.5;
		const hw = Math.max(0.15, Number.isFinite(rawHw) ? rawHw : 0.5);
		const px = points[i][0] + offsetX;
		const py = points[i][1] + offsetY;
		tangents.push([tx, ty]);
		hws.push(hw);
		left.push([px + nx * hw, py + ny * hw]);
		right.push([px - nx * hw, py - ny * hw]);
	}

	const outline: number[][] = [];
	for (let i = 0; i < n; i++) outline.push(left[i]);

	if (nibAngleRad !== undefined) {
		const nibX = Math.cos(nibAngleRad);
		const nibY = Math.sin(nibAngleRad);
		const eT = tangents[n - 1];
		const shiftEnd = chiselShift(eT, hws[n - 1], nibX, nibY, totalLen);
		// Extend only outward (+eT) on the leading corner so dense segments never fold backward.
		if (shiftEnd >= 0) {
			outline.push([left[n - 1][0] + eT[0] * shiftEnd, left[n - 1][1] + eT[1] * shiftEnd]);
		} else {
			outline.push([right[n - 1][0] - eT[0] * shiftEnd, right[n - 1][1] - eT[1] * shiftEnd]);
		}
		for (let i = n - 1; i >= 0; i--) outline.push(right[i]);
		const sT = tangents[0];
		const shiftStart = chiselShift(sT, hws[0], nibX, nibY, totalLen);
		// Extend only outward (-sT) on the trailing corner at stroke start.
		if (shiftStart >= 0) {
			outline.push([right[0][0] - sT[0] * shiftStart, right[0][1] - sT[1] * shiftStart]);
		} else {
			outline.push([left[0][0] + sT[0] * shiftStart, left[0][1] + sT[1] * shiftStart]);
		}
	} else {
		const [ex, ey] = tangents[n - 1];
		const eNx = -ey;
		const eNy = ex;
		const eCx = points[n - 1][0] + offsetX;
		const eCy = points[n - 1][1] + offsetY;
		const eHw = hws[n - 1];
		for (let k = 1; k <= 3; k++) {
			const theta = (k * Math.PI) / 4;
			const c = Math.cos(theta);
			const s = Math.sin(theta);
			outline.push([eCx + (c * eNx + s * ex) * eHw, eCy + (c * eNy + s * ey) * eHw]);
		}
		for (let i = n - 1; i >= 0; i--) outline.push(right[i]);
		const [sx, sy] = tangents[0];
		const sNx = -sy;
		const sNy = sx;
		const sCx = points[0][0] + offsetX;
		const sCy = points[0][1] + offsetY;
		const sHw = hws[0];
		for (let k = 1; k <= 3; k++) {
			const theta = (k * Math.PI) / 4;
			const c = Math.cos(theta);
			const s = Math.sin(theta);
			outline.push([sCx - (c * sNx + s * sx) * sHw, sCy - (c * sNy + s * sy) * sHw]);
		}
	}

	return outlineToPath(outline);
}

/**
 * Stroke → SVG path `d`.
 * - Ballpoint / dashed pen (`isCenterline`): a smooth centerline (`centerlinePath`), to be rendered
 *   STROKED with `stroke-width = size`, round caps/joins (and `dashArray` for dashed), `fill: none`.
 * - Notes-style pen: perfect-freehand outline with pressure/velocity thinning and soft taper,
 *   simulating pressure when the input has none. Rendered FILLED.
 * - Calligraphy: broad-edge nib (`CALLIGRAPHY_NIB_ANGLE`) ribbon outline. Rendered FILLED.
 * - Tilted strokes: direct per-sample variable-width ribbon outline (no upright-prefix swelling).
 * - Highlighter: constant-width perfect-freehand outline, rendered FILLED.
 * Returns "" for a stroke with no points.
 */
export function strokeToPath(stroke: StrokeShape, opts: PathOptions = {}): string {
	const { offsetX = 0, offsetY = 0, last = true } = opts;
	if (stroke.points.length === 0) return "";
	if (isCenterline(stroke)) return centerlinePath(stroke, offsetX, offsetY);
	const style = penStyleOf(stroke);
	const rawTilts = stroke.tilts;
	const hasTilt =
		!stroke.shape &&
		!!rawTilts &&
		rawTilts.length > 0 &&
		rawTilts.some((t) => tiltWidthMultiplier(t, style, stroke.tool) > 1.01);

	const width = stroke.size * (style === "marker" ? 1.9 : style === "calligraphy" ? 1.45 : 1);
	// A tap has no direction or speed. Keep the nib at first contact instead of letting
	// perfect-freehand invent a diagonal segment or lift jitter rotate a chisel nib.
	const first = stroke.points[0];
	const jitter = Math.min(1, width / 2);
	if (!stroke.shape && stroke.points.every(([x, y]) => Math.hypot(x - first[0], y - first[1]) <= jitter)) {
		const tilt = hasTilt ? tiltWidthMultiplier(rawTilts[0], style, stroke.tool) : 1;
		return variableRibbonPath(
			[first], [width * tilt / 2], offsetX, offsetY,
			style === "calligraphy" ? CALLIGRAPHY_NIB_ANGLE : undefined,
		);
	}

	const dense = stroke.shape
		? { points: stroke.points, tilts: rawTilts }
		: densifyPoints(stroke.points, Math.max(4, Math.min(8, stroke.size * 2.5)), hasTilt ? rawTilts : undefined);
	const dPts = dense.points;
	const tilts = dense.tilts;
	const simPressure = opts.simulatePressure ?? constantPressure(stroke.points);

	if ((hasTilt && tilts) || style === "calligraphy") {
		const usePressure = stroke.tool === "pen" && (style === "notes" || style === "pencil" || style === "calligraphy");
		const baseHalfWidth = width / 2;
		const halfWidths = dPts.map((p, i) => {
			const pFactor =
				usePressure && !simPressure
					? 1 + (style === "calligraphy" ? 0.55 : 0.45) * (2 * shapePressure(p[2]) - 1)
					: 1;
			const tFactor = hasTilt && tilts ? tiltWidthMultiplier(tilts[i] ?? 0, style, stroke.tool) : 1;
			let nibFactor = 1;
			if (style === "calligraphy") {
				const [tx, ty] = pointTangent(dPts, i);
				const tangentAngle = Math.atan2(ty, tx);
				nibFactor = 0.26 + 0.74 * Math.abs(Math.sin(tangentAngle - CALLIGRAPHY_NIB_ANGLE));
			}
			return Math.max(0.15, baseHalfWidth * pFactor * tFactor * nibFactor);
		});
		return variableRibbonPath(
			dPts,
			halfWidths,
			offsetX,
			offsetY,
			style === "calligraphy" ? CALLIGRAPHY_NIB_ANGLE : undefined,
		);
	}

	const pts = dPts.map((p) => [p[0] + offsetX, p[1] + offsetY, shapePressure(p[2])]);
	if (stroke.tool === "highlighter") {
		return outlineToPath(
			getStroke(pts, {
				size: stroke.size,
				thinning: 0,
				smoothing: 0.5,
				streamline: 0.12,
				simulatePressure: false,
				last,
				start: { cap: true },
				end: { cap: true },
			}),
		);
	}
	const taper = stroke.size * (style === "marker" ? 1.2 : style === "pencil" ? 1.8 : 3);
	const options = {
		size: width,
		thinning: style === "marker" ? 0.14 : style === "pencil" ? 0.5 : 0.55,
		smoothing: style === "marker" ? 0.6 : 0.5,
		streamline: 0.12,
		simulatePressure: style === "marker" ? false : simPressure,
		last,
		start: { cap: true, taper },
		end: { cap: true, taper },
	};
	const samples = getStrokePoints(pts, options);
	// perfect-freehand skips interior samples within 3 px of the end. If none
	// survive, both remaining endpoints taper to zero. Retain the short mark's path.
	if (samples.length < 3 || samples[samples.length - 1].runningLength - samples[1].runningLength < 3) {
		return variableRibbonPath(dPts, [width / 2], offsetX, offsetY);
	}
	return outlineToPath(getStrokeOutlinePoints(samples, options));
}

export interface BBox {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

/** Bounding box of points (pressure ignored). `null` for an empty list. */
export function bbox(points: readonly Point[] | readonly number[][]): BBox | null {
	if (points.length === 0) return null;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const p of points) {
		if (p[0] < minX) minX = p[0];
		if (p[0] > maxX) maxX = p[0];
		if (p[1] < minY) minY = p[1];
		if (p[1] > maxY) maxY = p[1];
	}
	return { minX, minY, maxX, maxY };
}

/** Squared distance from point (px,py) to segment (ax,ay)-(bx,by). */
export function distSqPointSegment(
	px: number,
	py: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
): number {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	let t = lenSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lenSq;
	t = Math.max(0, Math.min(1, t));
	const cx = ax + t * dx - px;
	const cy = ay + t * dy - py;
	return cx * cx + cy * cy;
}

function segmentsIntersect(
	ax: number, ay: number, bx: number, by: number,
	cx: number, cy: number, dx: number, dy: number,
): boolean {
	const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
		(px - ox) * (qy - oy) - (py - oy) * (qx - ox);
	const d1 = cross(cx, cy, dx, dy, ax, ay);
	const d2 = cross(cx, cy, dx, dy, bx, by);
	const d3 = cross(ax, ay, bx, by, cx, cy);
	const d4 = cross(ax, ay, bx, by, dx, dy);
	return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** Squared distance between segments AB and CD. */
export function distSqSegmentSegment(
	ax: number, ay: number, bx: number, by: number,
	cx: number, cy: number, dx: number, dy: number,
): number {
	if (segmentsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
	return Math.min(
		distSqPointSegment(ax, ay, cx, cy, dx, dy),
		distSqPointSegment(bx, by, cx, cy, dx, dy),
		distSqPointSegment(cx, cy, ax, ay, bx, by),
		distSqPointSegment(dx, dy, ax, ay, bx, by),
	);
}

/**
 * Eraser hit test: is (x, y) — in overlay space — within `radius` of any segment of the stroke
 * (half the stroke width is added to the radius)? `offsetX/offsetY` translate the stroke's local
 * points into overlay space (usually the anchor line's top for Y).
 */
export function hitTestStroke(
	stroke: StrokeShape,
	x: number,
	y: number,
	radius: number,
	offsetX = 0,
	offsetY = 0,
): boolean {
	return hitTestStrokeSegment(stroke, x, y, x, y, radius, offsetX, offsetY);
}

/**
 * Like `hitTestStroke` but for the eraser path segment (x1,y1)-(x2,y2), so fast eraser drags
 * between two pointermove events don't skip strokes. All coordinates in overlay space.
 */
export function hitTestStrokeSegment(
	stroke: StrokeShape,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	radius: number,
	offsetX = 0,
	offsetY = 0,
	cachedBox?: BBox,
): boolean {
	const pts = stroke.points;
	if (pts.length === 0) return false;
	const r = radius + stroke.size / 2;
	const rSq = r * r;
	// Work in local stroke space.
	const ax = x1 - offsetX;
	const ay = y1 - offsetY;
	const bx = x2 - offsetX;
	const by = y2 - offsetY;

	const box = cachedBox ?? bbox(pts)!;
	if (
		Math.max(ax, bx) < box.minX - r ||
		Math.min(ax, bx) > box.maxX + r ||
		Math.max(ay, by) < box.minY - r ||
		Math.min(ay, by) > box.maxY + r
	) {
		return false;
	}

	if (pts.length === 1) {
		return distSqPointSegment(pts[0][0], pts[0][1], ax, ay, bx, by) <= rSq;
	}
	for (let i = 1; i < pts.length; i++) {
		const p = pts[i - 1];
		const q = pts[i];
		if (distSqSegmentSegment(p[0], p[1], q[0], q[1], ax, ay, bx, by) <= rSq) return true;
	}
	return false;
}
