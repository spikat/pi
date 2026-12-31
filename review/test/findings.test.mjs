import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { parseFindings, isTestPath } = await createJiti(import.meta.url, { fsCache: false }).import("../findings.ts");
const first = "### [High] Bug\nFile: parser.go:2. Details.";
const last = "### [Low] Missing test\nFile: parser.go:2. Add regression coverage.\n\nValidation: Exercise invalid input.";

test("a terminal conclusion is not published as part of the last finding", () => {
	assert.deepEqual(parseFindings(`${first}\n\n## Conclusion\nOverall good.`), [first]);
});

test("a leading summary does not hide findings and surrounding sections stay separate", () => {
	for (const summary of ["# Summary", "## PR summary", "### Summary"]) {
		assert.deepEqual(parseFindings(`${summary}\nExplain the PR.\n\n## Findings\n${first}\n\n${last}\n\n## Review assessment\nCoverage: All files.\npatch is incorrect.`), [first, last]);
	}
});

for (const footer of [
	"Coverage: All files were reviewed.\n\npatch is incorrect — a regression remains.",
	"**Coverage:** All files were reviewed.\n\n**patch is correct** — no regressions.",
	"**Coverage**: All files were reviewed.",
	"Review coverage: Some files remain unreviewed.",
	"patch is correct — no regressions.",
	"**patch is incorrect** — a regression remains.",
	"`patch is correct` — no regressions.",
	"**Overall assessment:** The patch needs changes.",
	"Summary: Review complete.",
	"Conclusion: Review complete.",
	"Residual risks: CI still needs to run.",
	"Test results: All relevant tests passed.",
	"- **Verdict:** Changes requested.",
	"## Coverage\nAll files were reviewed.",
	"### Overall assessment\npatch is incorrect.",
]) {
	test(`excludes the review footer: ${footer.split("\n")[0]}`, () => {
		for (const separator of ["\n\n", "\n\n---\n\n", "\r\n\r\n* * *\r\n\r\n"]) {
			assert.deepEqual(parseFindings(`${first}\n\n${last}${separator}${footer}`), [first, last]);
		}
	});
}

test("legacy severity bullets support leading summaries and do not absorb the footer", () => {
	const bullets = ["- **High**: Bounds check\n  Validate input.", "2. Low: Missing test\n  Add a regression test."];
	assert.deepEqual(parseFindings(`## Summary\nExplain the PR.\n\n## Findings\n${bullets.join("\n\n")}\n\n---\n\n**Coverage:** Reviewed all files.\npatch is incorrect.`), bullets);
});

test("finding-specific validation, overview, concrete example, lists, subheadings and internal separators are preserved", () => {
	const finding = `${first}\n\n**Overview:** Calling parse with a negative or out-of-range index crashes the worker.\n\n**Confidence:** High\n- Trigger: Invalid input.\n\n---\n\n#### Validation\nRun the regression test.\n\n**Concrete example:**\n\`\`\`go\nparse([]int{1, 2}, 5) // panics with index out of range [5] with length 2\n\`\`\``;
	assert.deepEqual(parseFindings(`${finding}\n\n## Review assessment\nTests were not run.`), [finding]);
});

test("fenced code cannot start findings or terminate one with a fake footer", () => {
	for (const fence of ["```", "~~~~"]) {
		const example = `${fence}markdown\n### [High] Not a finding\nCoverage: An example.\npatch is correct\n## Conclusion\n~~~\n${fence}`;
		assert.deepEqual(parseFindings(`## PR summary\n${example}\nNo substantial findings.`), []);
		const finding = `${first}\n\n${example}\n\nValidation: Keep this too.`;
		assert.deepEqual(parseFindings(`${finding}\n\n## Review assessment\nCoverage: Complete.`), [finding]);
	}
});

test("summaries without findings do not produce issues", () => {
	assert.deepEqual(parseFindings("## PR summary\nExplain the change.\n\n## Findings\nNo substantial findings.\n\n## Review assessment\npatch is correct."), []);
});

test("test paths include root JS/TS, Python, Go and Rust tests", () => {
	for (const path of ["bounds.test.ts", "parser.spec.js", "test_bounds.py", "bounds_test.py", "parser_test.go", "tests.rs", "__tests__/bounds.ts", "tests/bounds.rs"]) assert.equal(isTestPath(path), true, path);
	assert.equal(isTestPath("src/parser.ts"), false);
});
