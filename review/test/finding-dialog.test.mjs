import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const fixture = fileURLToPath(new URL("./fixtures/pi.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": fixture,
		"@earendil-works/pi-tui": fixture,
	},
});
const {
	extractFindingSeverity,
	extractFindingTitle,
	findingAccentStyle,
	assessmentAccentStyle,
	createColoredMarkdownTheme,
	showScrollableDecisionDialog,
} = await jiti.import("../finding-dialog.ts");

test("extracts severity, title, and distinct semantic colors per finding severity", () => {
	const cases = [
		["### [Critical] Use-after-free", "critical", "Use-after-free", "error", "CRITICAL"],
		["### [High] Missing bounds check", "high", "Missing bounds check", "warning", "HIGH"],
		["### [Medium] Unbounded cache", "medium", "Unbounded cache", "accent", "MEDIUM"],
		["### [Low] Redundant allocation", "low", "Redundant allocation", "success", "LOW"],
		["### [Nit] Misleading variable name", "nit", "Misleading variable name", "mdLink", "NIT"],
		["- **High**: Legacy bullet title", "high", "Legacy bullet title", "warning", "HIGH"],
	];
	for (const [finding, severity, title, color, badge] of cases) {
		assert.equal(extractFindingSeverity(finding), severity);
		assert.equal(extractFindingTitle(finding), title);
		const style = findingAccentStyle(finding, 0);
		assert.equal(style.color, color);
		assert.equal(style.badge, badge);
	}
	// Fallback cycles across distinct colors when no severity tag is present.
	assert.notEqual(findingAccentStyle("Unlabeled issue", 0).color, findingAccentStyle("Unlabeled issue", 1).color);
});

test("assessmentAccentStyle maps each comment status to a distinct badge and color", () => {
	assert.equal(assessmentAccentStyle("fixed").color, "success");
	assert.equal(assessmentAccentStyle("partial").color, "warning");
	assert.equal(assessmentAccentStyle("discussion").color, "accent");
	assert.equal(assessmentAccentStyle("pending").color, "error");
});

test("createColoredMarkdownTheme applies semantic colors to section labels and headings", () => {
	const theme = {
		fg: (color, text) => `<fg:${color}>${text}</fg>`,
		bold: (text) => `<b>${text}</b>`,
	};
	const md = createColoredMarkdownTheme(theme, "warning");
	assert.equal(md.heading("Title"), "<b><fg:warning>Title</fg></b>");
	assert.equal(md.bold("Overview:"), "<b><fg:mdLink>Overview:</fg></b>");
	assert.equal(md.bold("Impact:"), "<b><fg:error>Impact:</fg></b>");
	assert.equal(md.bold("Evidence:"), "<b><fg:warning>Evidence:</fg></b>");
	assert.equal(md.bold("Recommended fix:"), "<b><fg:success>Recommended fix:</fg></b>");
	assert.equal(md.bold("Concrete example:"), "<b><fg:success>Concrete example:</fg></b>");
	assert.equal(md.bold("Validation:"), "<b><fg:mdLink>Validation:</fg></b>");
	assert.equal(md.bold("Confidence:"), "<b><fg:accent>Confidence:</fg></b>");
	assert.equal(md.listBullet("- "), "<fg:warning>- </fg>");
});

test("showScrollableDecisionDialog starts at the top of long findings and scrolls with keyboard and mouse wheel", async () => {
	const lines = Array.from({ length: 40 }, (_, i) => `Detail line ${i + 1}`);
	const body = ["### [High] Very long finding", ...lines].join("\n");
	let component;
	let renderRequests = 0;
	const recordedFg = [];
	const recordedBg = [];
	const ctx = {
		ui: {
			custom: (factory, options) => new Promise((resolve) => {
				assert.equal(options?.blocked?.kind, "question");
				component = factory(
					{ terminal: { rows: 20, columns: 80 }, requestRender: () => { renderRequests++; } },
					{
						fg: (color, text) => { recordedFg.push(color); return text; },
						bg: (color, text) => { recordedBg.push(color); return text; },
						bold: (text) => text,
					},
					{},
					resolve,
				);
			}),
		},
	};
	const controller = new AbortController();
	const promise = showScrollableDecisionDialog(ctx, {
		title: "Finding 1/2",
		subtitle: "Very long finding",
		metadata: { text: "Inline thread: parser.go:2 (RIGHT)", color: "mdLink" },
		body,
		question: "Post an inline thread on the PR for this issue?",
		options: ["yes", "no"],
		style: findingAccentStyle(body, 0),
	}, controller.signal);

	assert.equal(component.capturesViewportInput, true);
	const initial = component.render(80);
	assert.ok(initial.length <= 16, `Dialog height (${initial.length}) must stay bounded inside a 20-row terminal`);
	const initialText = initial.join("\n");
	assert.ok(initialText.includes("HIGH"), "Severity badge should be shown");
	assert.ok(initialText.includes("### [High] Very long finding"), "Start of finding must be visible initially");
	assert.ok(initialText.includes("Detail line 1"), "Top lines must be visible initially");
	assert.ok(!initialText.includes("Detail line 40"), "Bottom lines should be scrolled out of initial viewport");
	assert.match(initialText, /Lines 1–\d+\/41 \(0%\)/);
	assert.ok(recordedFg.includes("warning"), "High severity color token must be applied");
	assert.ok(recordedFg.includes("mdLink"), "Inline metadata color token must be applied");
	assert.ok(recordedBg.includes("toolErrorBg"), "Severity badge background token must be applied");

	// Scroll down 1 line with j
	component.handleInput("j");
	const afterJ = component.render(80).join("\n");
	assert.ok(!afterJ.includes("### [High] Very long finding"));
	assert.ok(afterJ.includes("Detail line 1"));

	// Scroll back up 1 line with k
	component.handleInput("k");
	assert.ok(component.render(80).join("\n").includes("### [High] Very long finding"));

	// Scroll down by page with PageDown
	component.handleInput("pageDown");
	const afterPageDown = component.render(80).join("\n");
	assert.ok(!afterPageDown.includes("Detail line 1"));

	// Jump to bottom with G / End
	component.handleInput("G");
	const atBottom = component.render(80).join("\n");
	assert.ok(atBottom.includes("Detail line 40"));
	assert.match(atBottom, /\(100%\)/);

	// Jump back to top with g / Home
	component.handleInput("g");
	assert.ok(component.render(80).join("\n").includes("### [High] Very long finding"));

	// Mouse wheel scrolls body down and back up
	const wheelDown = component.handleMouse({ type: "wheel", button: "none", x: 5, y: 5, wheelDelta: 5 });
	assert.deepEqual(wheelDown, { handled: true, render: true });
	assert.ok(component.render(80).join("\n").includes("Detail line 6"));

	const wheelUp = component.handleMouse({ type: "wheel", button: "none", x: 5, y: 5, wheelDelta: -5 });
	assert.deepEqual(wheelUp, { handled: true, render: true });
	assert.ok(component.render(80).join("\n").includes("### [High] Very long finding"));

	// Clicking in the finding body does NOT trigger choice selection
	assert.equal(component.handleMouse({ type: "click", button: "left", x: 5, y: 4 }), undefined);

	// Confirming a choice resolves the dialog
	assert.ok(renderRequests > 0);
	component.handleInput("yes");
	assert.equal(await promise, "yes");
});

test("showScrollableDecisionDialog omits scroll bar for short findings and supports abort", async () => {
	let component;
	const ctx = {
		ui: {
			custom: (factory) => new Promise((resolve) => {
				component = factory(
					{ terminal: { rows: 30, columns: 80 }, requestRender: () => {} },
					{ fg: (_c, text) => text },
					{},
					resolve,
				);
			}),
		},
	};
	const controller = new AbortController();
	const promise = showScrollableDecisionDialog(ctx, {
		title: "Finding 1/1",
		body: "### [Low] Short finding\nOnly two lines.",
		question: "Generate a fix for this issue?",
		options: ["yes", "no"],
		style: findingAccentStyle("### [Low] Short finding", 0),
	}, controller.signal);
	const rendered = component.render(80).join("\n");
	assert.ok(rendered.includes("Only two lines."));
	assert.ok(!rendered.includes("Lines 1–"));
	controller.abort();
	assert.equal(await promise, null);
});
