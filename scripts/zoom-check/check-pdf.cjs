// Optional integration test. Requires Chrome, playwright-core and Poppler on PATH.
// From the repo root: npm install --no-save playwright-core
// Then: node scripts/zoom-check/check-pdf.cjs
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");
const { buildSync } = require("esbuild");

const output = join(__dirname, "../../dist/pdf-check");
const harness = buildSync({
	entryPoints: [join(__dirname, "harness.ts")],
	alias: { obsidian: join(__dirname, "obsidian-shim.ts") },
	write: false, bundle: true,
}).outputFiles[0].text;

function renderSheet(file, sheet, expectDots) {
	const ppm = execFileSync("pdftoppm", ["-r", "96", "-f", sheet, "-l", sheet, "-singlefile", file], { maxBuffer: 5_000_000 });
	const header = ppm.toString("ascii", 0, 60).match(/^P6\s+(\d+)\s+(\d+)\s+255\r?\n/);
	assert.ok(header, "Expected a binary PPM from pdftoppm");
	const width = Number(header[1]);
	const pixels = ppm.subarray(header[0].length);
	if (expectDots) {
		// The right half of each ink-only sheet contains only the dotted paper.
		let dots = 0;
		for (let i = 0; i < pixels.length; i += 3) {
			if ((i / 3) % width > width / 2 && pixels[i] < 245) dots++;
		}
		assert.ok(dots > 300, "Missing dot pattern on page " + sheet);
	}
	return { width, pixels };
}

// Inspect the rendered PDF, since screen layout cannot detect extra printer breaks.
function checkPdf(file, count, greenY, expectDots) {
	const info = execFileSync("pdfinfo", [file], { encoding: "utf8" });
	assert.equal(Number(info.match(/Pages:\s+(\d+)/)?.[1]), count, file);
	assert.match(info, /Page size:.*A4/);
	const sheet = String(Math.min(2, count));
	if (expectDots && count > 1) renderSheet(file, "1", true);
	const { width, pixels } = renderSheet(file, sheet, expectDots);
	if (file.endsWith("-single.pdf")) {
		let filled = 0;
		for (let i = 0; i < pixels.length; i += 3) {
			if (pixels[i] > 245 && pixels[i + 1] < 10 && Math.abs(pixels[i + 2] - 153) < 10) filled++;
		}
		assert.ok(filled > 500, "Missing freehand fill in " + file);
	}
	const rows = [];
	const cols = [];
	for (let i = 0; i < pixels.length; i += 3) {
		if (pixels[i] < 60 && pixels[i + 1] > 100 && pixels[i + 2] < 100) {
			rows.push(Math.floor(i / (3 * width)));
			cols.push((i / 3) % width);
		}
	}
	assert.ok(rows.length > 30, "Missing green stroke on page " + sheet);
	const center = (rows[0] + rows.at(-1)) / 2;
	assert.ok(Math.abs(center - greenY) < 3, `Green stroke at ${center}px, expected ${greenY}px`);
	const x = (Math.min(...cols) + Math.max(...cols)) / 2;
	const greenX = (145 + 210) / 2 + 96 / 2.54;
	assert.ok(Math.abs(x - greenX) < 3, `Green stroke at x=${x}px, expected ${greenX}px`);
}

async function run() {
	mkdirSync(output, { recursive: true });
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	try {
		for (const variant of ["themed&inkonly&noeditor", "themed&inkonly", "document&inkonly",
			"themed&single", "document&name&single", "themed", "document", "themed&name", "document&name", "themed&short",
			"themed&short&noeditor&name",
			"document&name&short", "themed&auto", "themed&blank", "themed&landscape", "document&name&landscape"]) {
			const page = await browser.newPage({ viewport: { width: 980, height: 850 } });
			await page.route("**/harness.js", route => route.fulfill({ contentType: "text/javascript", body: harness }));
			await page.goto(pathToFileURL(join(__dirname, "index.html")).href + "?pages&style=" + variant);
			await page.waitForFunction(() => document.querySelector("#out").textContent !== "running…");
			const result = await page.locator("#out").innerText();
			assert.match(result, /^PASS/, variant + " " + result);
			const { count, greenY } = await page.evaluate(() => {
				const top = selector => document.querySelector(selector).getBoundingClientRect().top;
				const guide = document.querySelector("#host .pl-guide-break") ? ".pl-guide-break" : ".pl-guide-paper";
				const margin = 96 / 2.54;
				if (location.search.includes("inkonly")) {
					const stroke = root => {
						const rect = [...document.querySelectorAll(root + " .pl-pen path")]
							.map(p => p.getBoundingClientRect()).find(r => r.width > 50 && r.height < 10);
						if (!rect) throw Error("Missing horizontal stroke in " + root);
						return rect.top + rect.height / 2 - top(root === "#host" ? "#host " + guide : ".reading .pl-reading-host");
					};
					const editorY = stroke("#host");
					const pageHeight = top("#host .pl-guide-break") - top("#host .pl-guide-paper");
					const readingY = stroke(".reading") - pageHeight;
					if (Math.abs(editorY - readingY) > 1) throw Error(`Editor ${editorY}, reading ${readingY}`);
					return { count: 2, greenY: editorY + margin };
				}
				const y = document.querySelector(".pl-print-sheet")
					? top("#host .pl-paper-text") - top("#host " + guide)
					: top(".print .pl-reading-room-slice .pl-paper-text") - top(".print .pl-reading-room-slice");
				return {
					count: document.querySelectorAll("#host .pl-guide-label").length,
					// The horizontal stroke is 6 CSS pixels below the top of the text box.
					greenY: y + 6 + margin,
				};
			});
			const file = join(output, variant.replaceAll("&", "-") + ".pdf");
			await page.pdf({ path: file, preferCSSPageSize: true, printBackground: true });
			checkPdf(file, count, greenY, variant.includes("inkonly"));
			console.log("PASS", variant, count, "pages");
			await page.close();
		}
	} finally {
		await browser.close();
	}
}

run().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
