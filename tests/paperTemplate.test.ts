import { describe, expect, it } from "vitest";
import { PX_PER_CM } from "../src/geometryGuide";
import {
	PAPER_TEMPLATES,
	PAPER_TEMPLATE_LABELS,
	nextPaperTemplate,
	paperPatternSpec,
	sanitizePaperTemplate,
} from "../src/paperTemplate";

describe("paperTemplate", () => {
	it("cycles cleanly through all paper templates", () => {
		expect(PAPER_TEMPLATES).toEqual(["none", "dots", "grid", "ruled"]);
		expect(PAPER_TEMPLATE_LABELS).toEqual({
			none: "Blank",
			dots: "Dots",
			grid: "Grid",
			ruled: "Ruled",
		});
		expect(nextPaperTemplate("none")).toBe("dots");
		expect(nextPaperTemplate("dots")).toBe("grid");
		expect(nextPaperTemplate("grid")).toBe("ruled");
		expect(nextPaperTemplate("ruled")).toBe("none");
	});

	it("sanitizes stored paper templates with fallback", () => {
		for (const tpl of PAPER_TEMPLATES) {
			expect(sanitizePaperTemplate(tpl)).toBe(tpl);
		}
		expect(sanitizePaperTemplate("hex")).toBe("none");
		expect(sanitizePaperTemplate(null, "grid")).toBe("grid");
		expect(sanitizePaperTemplate(123, "ruled")).toBe("ruled");
	});

	it("calibrates pattern dimensions in millimeters at CSS 96 dpi", () => {
		const dots = paperPatternSpec("dots");
		expect(dots.kind).toBe("dots");
		expect(dots.width).toBeCloseTo(PX_PER_CM * 0.5, 6);
		expect(dots.height).toBeCloseTo(PX_PER_CM * 0.5, 6);
		expect(dots.dotRadius).toBe(0.9);

		const grid = paperPatternSpec("grid");
		expect(grid.kind).toBe("grid");
		expect(grid.width).toBeCloseTo(PX_PER_CM * 0.5, 6);
		expect(grid.height).toBeCloseTo(PX_PER_CM * 0.5, 6);

		const ruled = paperPatternSpec("ruled");
		expect(ruled.kind).toBe("ruled");
		expect(ruled.width).toBeCloseTo(PX_PER_CM * 1.0, 6);
		expect(ruled.height).toBeCloseTo(PX_PER_CM * 0.7, 6);
	});
});
