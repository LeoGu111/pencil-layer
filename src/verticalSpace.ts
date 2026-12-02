/**
 * Vertical Space ("Adjust vertical space") pure geometry and Markdown line-spacing helpers.
 * No DOM or Obsidian imports so every rule can be unit-tested directly.
 */
import type { BBox } from "./geometry";
import type { Point, Stroke } from "./model";

/** Minimum vertical drag distance (overlay CSS px) before releasing commits a move. */
export const VERTICAL_SPACE_MIN_DRAG = 4;

/** Maximum blank Markdown lines offered in a single HUD quick-action edit. */
const MAX_MARKDOWN_LINES = 100;

export interface VerticalSpaceTarget<S> {
	/** Selected strokes in canvas z-order. */
	strokes: S[];
	/** Topmost overlay Y across all selected strokes. */
	top: number;
	/** Bottommost overlay Y across all selected strokes. */
	bottom: number;
}

/**
 * Select all freehand/shape strokes whose overlay top edge lies at or below `splitY`, preserving
 * canvas z-order. Empty strokes and text-snapped highlights (`stroke.text`) are skipped because
 * text highlights remain bound to their Markdown `TextRange`.
 */
export function verticalSpaceTarget<S extends Pick<Stroke, "points" | "text">>(
	strokes: readonly S[],
	splitY: number,
	boxOf: (s: S) => BBox,
	placeOf: (s: S) => readonly [number, number],
): VerticalSpaceTarget<S> | null {
	if (!Number.isFinite(splitY)) return null;
	const selected: S[] = [];
	let top = Infinity;
	let bottom = -Infinity;
	for (const s of strokes) {
		if (s.points.length === 0 || s.text) continue;
		const [, offsetY] = placeOf(s);
		const box = boxOf(s);
		const strokeTop = box.minY + offsetY;
		const strokeBottom = box.maxY + offsetY;
		if (!Number.isFinite(strokeTop) || !Number.isFinite(strokeBottom)) continue;
		if (strokeTop >= splitY) {
			selected.push(s);
			if (strokeTop < top) top = strokeTop;
			if (strokeBottom > bottom) bottom = strokeBottom;
		}
	}
	if (selected.length === 0) return null;
	return { strokes: selected, top, bottom };
}

/**
 * Clamp a vertical shift `dy`:
 * - Non-finite values clamp to `0`.
 * - Downward drags (`dy > 0`) are unbounded because Ink Pages expands bottom canvas room dynamically.
 * - Upward drags (`dy < 0`) stop once the topmost selected stroke reaches `minTop`.
 */
export function clampVerticalShift(dy: number, target: Pick<VerticalSpaceTarget<unknown>, "top">, minTop = 0): number {
	if (!Number.isFinite(dy)) return 0;
	if (dy >= 0) return dy;
	return Math.min(0, Math.max(minTop - target.top, dy));
}

/** Convert local stroke points to shifted overlay-space points, preserving pressure and horizontal offset. */
export function shiftStrokePoints(points: readonly Point[], offsetX: number, offsetY: number, dy: number): Point[] {
	return points.map((p): Point => [p[0] + offsetX, p[1] + offsetY + dy, p[2]]);
}

export interface MarkdownLineInfo {
	from: number;
	to: number;
	text: string;
}

export interface MarkdownLines {
	/** Total number of lines in the document. */
	count: number;
	/** 0-based line accessor. */
	line(index: number): MarkdownLineInfo;
}

export interface MarkdownSpacePlan {
	kind: "insert" | "trim";
	lineCount: number;
	from: number;
	to: number;
	insert: string;
}

/**
 * Plan a non-destructive Markdown blank-line insertion or trim matching a vertical ink shift `dy`.
 * - Returns `null` when the split is below the document, the document is empty, or `|dy|` is less
 *   than half a line height.
 * - For `dy > 0`, only inserts blank lines at `splitLineIndex` if at least one non-empty line
 *   exists at or below `splitLineIndex`.
 * - For `dy < 0`, only trims contiguous strictly blank lines at or immediately above
 *   `splitLineIndex`, never deleting any non-blank text or removing the document's only line.
 */
export function planMarkdownSpaceAdjustment(
	lines: MarkdownLines,
	splitLineIndex: number,
	dy: number,
	lineHeight: number,
	splitBelowDoc: boolean,
): MarkdownSpacePlan | null {
	if (splitBelowDoc || lines.count <= 0) return null;
	if (!Number.isFinite(dy) || !Number.isFinite(lineHeight) || lineHeight <= 0) return null;
	const rawLines = Math.round(Math.abs(dy) / lineHeight);
	if (rawLines < 1) return null;
	const lineCount = Math.min(rawLines, MAX_MARKDOWN_LINES);
	const idx = Math.max(0, Math.min(lines.count - 1, Math.floor(splitLineIndex)));

	if (dy > 0) {
		let hasTextBelow = false;
		for (let i = idx; i < lines.count; i++) {
			if (lines.line(i).text.trim() !== "") {
				hasTextBelow = true;
				break;
			}
		}
		if (!hasTextBelow) return null;
		const anchor = lines.line(idx);
		return {
			kind: "insert",
			lineCount,
			from: anchor.from,
			to: anchor.from,
			insert: "\n".repeat(lineCount),
		};
	}

	const lastBlank = lines.line(idx).text.trim() === "" ? idx : idx - 1;
	if (lastBlank < 0 || lines.line(lastBlank).text.trim() !== "") return null;
	let firstBlank = lastBlank;
	while (firstBlank > 0 && lines.line(firstBlank - 1).text.trim() === "") {
		firstBlank--;
	}
	const removable = Math.min(lineCount, lastBlank - firstBlank + 1, lines.count - 1);
	if (removable < 1) return null;

	const removeFromLine = lastBlank - removable + 1;
	const removeToLine = lastBlank;
	const from = removeToLine + 1 < lines.count ? lines.line(removeFromLine).from : lines.line(removeFromLine - 1).to;
	const to = removeToLine + 1 < lines.count ? lines.line(removeToLine + 1).from : lines.line(removeToLine).to;
	return {
		kind: "trim",
		lineCount: removable,
		from,
		to,
		insert: "",
	};
}
