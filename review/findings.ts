const SEVERITY = "Critical|High|Medium|Low|Nit";
const FINDING_HEADING = new RegExp(`^###\\s+\\[(?:${SEVERITY})\\]`, "i");
const FINDING_BULLET = new RegExp(`^(?:[-*]|\\d+\\.)\\s+(?:\\*\\*)?(?:${SEVERITY})(?:\\*\\*)?[:\\s-]`, "i");
const HORIZONTAL_RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function isReviewFooter(line: string): boolean {
	// Older responses sometimes use plain/bold labels instead of section headings.
	const label = line.replace(/[*_`]/g, "").trim().replace(/^(?:[-+]|\d+\.)\s+/, "");
	return /^(?:summary|conclusion|(?:review )?coverage|overall (?:assessment|verdict|correctness)|review assessment|residual risks|test results|verdict)\s*(?::|[—–-]|$)/i.test(label)
		|| /^(?:overall\s+)?patch\s+is\s+(?:in)?correct\b/i.test(label);
}

function collectFindings(reviewText: string, start: RegExp): string[] {
	const findings: string[] = [];
	let current: string[] | undefined;
	let fence: string | undefined;
	const finish = () => {
		if (!current) return;
		while (current.length && (!current.at(-1)!.trim() || HORIZONTAL_RULE.test(current.at(-1)!))) current.pop();
		const finding = current.join("\n").trim();
		if (finding) findings.push(finding);
		current = undefined;
	};
	for (const line of reviewText.split(/\r?\n/)) {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
		if (fence) {
			current?.push(line);
			if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = undefined;
			continue;
		}
		if (marker) {
			fence = marker[1];
			current?.push(line);
		} else if (start.test(line)) {
			finish();
			current = [line];
		} else if (/^ {0,3}#{1,3}(?:\s|$)/.test(line) || isReviewFooter(line)) {
			// Ignore surrounding sections, including a summary BEFORE the findings.
			finish();
		} else {
			current?.push(line);
		}
	}
	finish();
	return findings;
}

export function parseFindings(reviewText: string): string[] {
	const headings = collectFindings(reviewText, FINDING_HEADING);
	return headings.length ? headings : collectFindings(reviewText, FINDING_BULLET);
}

export function isTestPath(path: string): boolean {
	return /(?:_test\.go|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)|(?:^|\/)(?:test|tests|__tests__)\/|(?:^|\/)tests?\.rs$)/i.test(path);
}
