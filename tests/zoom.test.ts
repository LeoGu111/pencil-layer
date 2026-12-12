import { describe, expect, it } from "vitest";
import {
	PinchActivation,
	ZOOM_MAX,
	ZOOM_MIN,
	clampZoom,
	distanceBetween,
	fitPageZoom,
	formatZoomPercent,
	midpoint,
	pinchScale,
	scrollForZoomAnchor,
	wheelZoomFactor,
	zoomSpacerSize,
	zoomedSizerMarginLeft,
	zoomedSizerMarginRight,
} from "../src/zoom";

describe("zoom helpers", () => {
	it("clamps zoom values cleanly inside bounds", () => {
		expect(clampZoom(0.1)).toBe(ZOOM_MIN);
		expect(clampZoom(10)).toBe(ZOOM_MAX);
		expect(clampZoom(1.5)).toBe(1.5);
		expect(clampZoom(NaN)).toBe(1);
	});

	it("scales proportionally during a pinch gesture", () => {
		expect(pinchScale(1, 100, 150)).toBe(1.5);
		expect(pinchScale(1, 100, 20)).toBe(ZOOM_MIN);
		expect(pinchScale(2, 100, 300)).toBe(ZOOM_MAX);
	});

	it("anchors the scroll offset to the pinch midpoint", () => {
		// Document point at scroll=100 + focal=200 = 300 -> after 2x zoom is at 600 -> scroll = 600 - 200 = 400.
		expect(scrollForZoomAnchor(100, 200, 2)).toBe(400);
		// Midpoint also panned right by 20px -> scroll shifts left by 20px to 380.
		expect(scrollForZoomAnchor(100, 200, 2, 220)).toBe(380);
		expect(scrollForZoomAnchor(0, 0, 0.5, 50)).toBe(0);
	});

	it("deadbands tiny finger spacing jitter before activating pinch zoom", () => {
		const act = new PinchActivation(200, 0.03);
		expect(act.ratio(204)).toBe(1);
		expect(act.active).toBe(false);
		// The same finger spacing gives the same zoom even if the first move is coalesced.
		expect(act.ratio(210)).toBeCloseTo(210 / 206, 5);
		expect(act.active).toBe(true);
		expect(act.ratio(315)).toBeCloseTo(new PinchActivation(200, 0.03).ratio(315), 5);
	});

	it("computes geometry and wheel factors cleanly", () => {
		expect(distanceBetween({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
		expect(midpoint({ x: 10, y: 20 }, { x: 30, y: 60 })).toEqual({ x: 20, y: 40 });
		expect(wheelZoomFactor(-50)).toBeGreaterThan(1);
		expect(wheelZoomFactor(50)).toBeLessThan(1);
		expect(formatZoomPercent(1.246)).toBe("125%");
	});

	it("keeps centered sizer centered when it fits and collapses left margin to 0 when wider", () => {
		// 924px scroller with 32px left/right padding -> 860px inner width; 700px sizer.
		expect(
			zoomedSizerMarginLeft({
				containerWidth: 924,
				paddingLeft: 32,
				paddingRight: 32,
				baseWidth: 700,
				zoom: 1.15,
				centered: true,
			}),
		).toBeCloseTo(27.5, 5);
		// At 152% (1064px > 860px), auto-margin collapses to 0 so left edge is reachable at scrollLeft=0.
		expect(
			zoomedSizerMarginLeft({
				containerWidth: 924,
				paddingLeft: 32,
				paddingRight: 32,
				baseWidth: 700,
				zoom: 1.52,
				centered: true,
			}),
		).toBe(0);
		// Non-centered theme keeps 0 margin even when zoomed out.
		expect(
			zoomedSizerMarginLeft({
				containerWidth: 924,
				paddingLeft: 32,
				paddingRight: 32,
				baseWidth: 700,
				zoom: 0.5,
				centered: false,
			}),
		).toBe(0);
	});

	it("computes negative margin-right when zoomed out so layout box never overflows centered paper", () => {
		expect(zoomedSizerMarginRight(780, 0.5)).toBe(-390);
		expect(zoomedSizerMarginRight(700, 0.75)).toBe(-175);
		expect(zoomedSizerMarginRight(700, 1)).toBe(0);
		expect(zoomedSizerMarginRight(700, 1.5)).toBe(0);
		expect(zoomedSizerMarginRight(0, 0.5)).toBe(0);
	});

	it("computes zoom spacer dimensions covering the full zoomed page width", () => {
		const spacer = zoomSpacerSize({
			offsetLeft: 32,
			offsetTop: 0,
			targetWidth: 700,
			targetHeight: 1000,
			geoRight: 700,
			geoBottom: 1000,
			paddingRight: 32,
			rightExtra: 48,
			bottomExtra: 120,
			zoom: 1.52,
		});
		expect(spacer.width).toBeGreaterThanOrEqual(Math.ceil(32 + 748 * 1.52 + 32));
		expect(spacer.height).toBe(Math.ceil(1120 * 1.52));
	});

	it("computes fit-to-page zoom with margin and guards invalid dimensions", () => {
		// 832 viewport - 32 margin = 800 available for an 800px sheet -> 1.0
		expect(fitPageZoom(832, 800)).toBe(1);
		// 1232 viewport - 32 margin = 1200 available for an 800px sheet -> 1.5
		expect(fitPageZoom(1232, 800)).toBe(1.5);
		// Negative margin is treated as 0
		expect(fitPageZoom(1000, 500, -20)).toBe(2);
		// Clamps to [ZOOM_MIN, ZOOM_MAX]
		expect(fitPageZoom(100, 1000, 0)).toBe(ZOOM_MIN);
		expect(fitPageZoom(28, 800)).toBe(ZOOM_MIN);
		expect(fitPageZoom(5000, 500, 0)).toBe(ZOOM_MAX);
		// Invalid inputs return 1
		expect(fitPageZoom(0, 800)).toBe(1);
		expect(fitPageZoom(800, 0)).toBe(1);
		expect(fitPageZoom(NaN, 800)).toBe(1);
		expect(fitPageZoom(800, Infinity)).toBe(1);
	});
});
