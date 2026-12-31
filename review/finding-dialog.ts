import { getMarkdownTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, SelectList, Text, truncateToWidth, type MarkdownTheme, type TuiMouseEvent } from "@earendil-works/pi-tui";

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "nit";

export type ThemeLike = {
	fg: (color: any, text: string) => string;
	bg?: (color: any, text: string) => string;
	bold?: (text: string) => string;
};

export type AccentStyle = {
	color: string;
	bg: string;
	badge: string;
	icon: string;
};

const SEVERITY_PATTERN = /^(?:###\s+\[(Critical|High|Medium|Low|Nit)\]|(?:[-*]|\d+\.)\s+(?:\*\*)?(Critical|High|Medium|Low|Nit)(?:\*\*)?[:\s-])/i;
const TITLE_PATTERN = /^(?:###\s+\[(?:Critical|High|Medium|Low|Nit)\]\s*|(?:\d+\.|[-*])\s+(?:\*\*)?(?:Critical|High|Medium|Low|Nit)(?:\*\*)?[:\s-]+)(.+)$/i;

const SEVERITY_STYLES: Record<FindingSeverity, AccentStyle> = {
	critical: { color: "error", bg: "toolErrorBg", badge: "CRITICAL", icon: "●" },
	high: { color: "warning", bg: "toolErrorBg", badge: "HIGH", icon: "▲" },
	medium: { color: "accent", bg: "customMessageBg", badge: "MEDIUM", icon: "◆" },
	low: { color: "success", bg: "toolSuccessBg", badge: "LOW", icon: "●" },
	nit: { color: "mdLink", bg: "userMessageBg", badge: "NIT", icon: "○" },
};

const FALLBACK_STYLES: readonly AccentStyle[] = [
	{ color: "accent", bg: "customMessageBg", badge: "FINDING", icon: "◆" },
	{ color: "mdLink", bg: "userMessageBg", badge: "FINDING", icon: "●" },
	{ color: "success", bg: "toolSuccessBg", badge: "FINDING", icon: "●" },
	{ color: "warning", bg: "toolPendingBg", badge: "FINDING", icon: "▲" },
	{ color: "error", bg: "toolErrorBg", badge: "FINDING", icon: "●" },
];

const ASSESSMENT_STYLES: Record<"fixed" | "partial" | "discussion" | "pending", AccentStyle> = {
	fixed: { color: "success", bg: "toolSuccessBg", badge: "FIXED", icon: "✓" },
	partial: { color: "warning", bg: "toolPendingBg", badge: "PARTIAL", icon: "▲" },
	discussion: { color: "accent", bg: "customMessageBg", badge: "DISCUSSION", icon: "◆" },
	pending: { color: "error", bg: "toolErrorBg", badge: "PENDING", icon: "○" },
};

export function extractFindingSeverity(finding: string): FindingSeverity | undefined {
	const firstLine = finding.trimStart().split(/\r?\n/, 1)[0] ?? "";
	const match = firstLine.match(SEVERITY_PATTERN);
	const raw = (match?.[1] ?? match?.[2])?.toLowerCase();
	if (raw === "critical" || raw === "high" || raw === "medium" || raw === "low" || raw === "nit") return raw;
	return undefined;
}

export function extractFindingTitle(finding: string): string | undefined {
	const firstLine = finding.trimStart().split(/\r?\n/, 1)[0] ?? "";
	const title = firstLine.match(TITLE_PATTERN)?.[1]?.trim();
	return title || undefined;
}

export function findingAccentStyle(finding: string, index: number): AccentStyle {
	const severity = extractFindingSeverity(finding);
	if (severity) return SEVERITY_STYLES[severity];
	return FALLBACK_STYLES[index % FALLBACK_STYLES.length]!;
}

export function assessmentAccentStyle(status: "fixed" | "partial" | "discussion" | "pending"): AccentStyle {
	return ASSESSMENT_STYLES[status];
}

function applyBold(theme: ThemeLike, text: string): string {
	return typeof theme.bold === "function" ? theme.bold(text) : text;
}

function applyBadge(theme: ThemeLike, style: AccentStyle): string {
	const text = applyBold(theme, theme.fg(style.color, ` ${style.icon} ${style.badge} `));
	return typeof theme.bg === "function" ? theme.bg(style.bg, text) : text;
}

function labelColor(text: string, fallbackColor: string): string {
	const normalized = text.replace(/[:\s]+$/, "").trim();
	if (/^(?:overview|simplified intro|intro|in short|in plain terms|tl;dr)\b/i.test(normalized)) return "mdLink";
	if (/^(?:concrete example|example|scenario)\b/i.test(normalized)) return "success";
	if (/^(?:impact|risk|security|severity|cannot publish)\b/i.test(normalized)) return "error";
	if (/^(?:evidence|trigger|preconditions?|cause|problem|issue)\b/i.test(normalized)) return "warning";
	if (/^(?:recommended fix|fix|solution|suggestion|mitigation)\b/i.test(normalized)) return "success";
	if (/^(?:validation|test|tests|verification|check)\b/i.test(normalized)) return "mdLink";
	if (/^(?:file|files|location|inline thread|confidence|labels?|assessment|proposed reply)\b/i.test(normalized)) return "accent";
	return fallbackColor;
}

export function createColoredMarkdownTheme(theme: ThemeLike, accentColor: string): MarkdownTheme {
	const base = getMarkdownTheme();
	return {
		...base,
		heading: (text: string) => applyBold(theme, theme.fg(accentColor, text)),
		bold: (text: string) => applyBold(theme, theme.fg(labelColor(text, accentColor), text)),
		listBullet: (text: string) => theme.fg(accentColor, text),
		quoteBorder: (text: string) => theme.fg(accentColor, text),
		hr: (text: string) => theme.fg("borderMuted", text),
	};
}

export type ScrollableDecisionSpec = {
	title: string;
	subtitle?: string;
	metadata?: { text: string; color: string };
	body: string;
	question: string;
	options: string[];
	style: AccentStyle;
};

/** Render a bounded, scrollable, color-coded decision dialog in TUI mode. */
export function showScrollableDecisionDialog(
	ctx: ExtensionContext,
	spec: ScrollableDecisionSpec,
	signal: AbortSignal,
): Promise<string | null> {
	return ctx.ui.custom<string | null>((tui, theme, _keybindings, done) => {
		let finished = false;
		const finish = (value: string | null) => {
			if (finished) return;
			finished = true;
			signal.removeEventListener("abort", cancel);
			done(value);
		};
		const cancel = () => finish(null);
		signal.addEventListener("abort", cancel, { once: true });
		if (signal.aborted) cancel();

		const { style } = spec;
		const markdown = new Markdown(spec.body, 0, 0, createColoredMarkdownTheme(theme, style.color));
		const visibleOptions = Math.min(spec.options.length, 6);
		const choices = new SelectList(
			spec.options.map((value) => ({ value, label: value })),
			visibleOptions,
			{
				selectedPrefix: (text) => applyBold(theme, theme.fg(style.color, text)),
				selectedText: (text) => applyBold(theme, theme.fg(style.color, text)),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			},
		);
		choices.onSelect = (choice) => finish(choice.value);
		choices.onCancel = cancel;

		let scrollOffset = 0;
		let lastBodyLineCount = 0;
		let lastViewportHeight = 0;
		let lastChoicesTopRow = 0;
		let lastChoicesHeight = 0;

		const maxScroll = () => Math.max(0, lastBodyLineCount - lastViewportHeight);
		const scrollBy = (delta: number): boolean => {
			const next = Math.max(0, Math.min(maxScroll(), scrollOffset + delta));
			if (next === scrollOffset) return false;
			scrollOffset = next;
			tui.requestRender();
			return true;
		};
		const scrollTo = (target: number): boolean => {
			const next = Math.max(0, Math.min(maxScroll(), target));
			if (next === scrollOffset) return false;
			scrollOffset = next;
			tui.requestRender();
			return true;
		};

		const render = (width: number): string[] => {
			const safeWidth = Math.max(1, width);
			const topBorder = theme.fg(style.color, "━".repeat(safeWidth));
			const divider = theme.fg("borderMuted", "─".repeat(safeWidth));
			const headerParts = [
				applyBadge(theme, style),
				applyBold(theme, theme.fg(style.color, spec.title)),
				...(spec.subtitle ? [theme.fg("muted", "·"), theme.fg("text", spec.subtitle)] : []),
			].join(" ");
			const headerLines: string[] = [
				topBorder,
				...new Text(headerParts, 0, 0).render(safeWidth),
			];
			if (spec.metadata) {
				headerLines.push(...new Text(theme.fg(spec.metadata.color as any, spec.metadata.text), 0, 0).render(safeWidth));
			}
			headerLines.push(divider);

			const questionLines = new Text(applyBold(theme, theme.fg(style.color, spec.question)), 0, 0).render(safeWidth);
			const choiceLines = choices.render(safeWidth);
			const bodyLines = markdown.render(safeWidth);

			const termRows = typeof tui.terminal?.rows === "number" && tui.terminal.rows > 0 ? tui.terminal.rows : 30;
			const maxTotalRows = Math.max(12, termRows - 4);
			// Reserve 1 extra row for the scroll status bar when the body overflows.
			const baseFooterRows = 1 + questionLines.length + choiceLines.length + 1 + 1;
			const availableWithoutBar = Math.max(3, maxTotalRows - headerLines.length - baseFooterRows);
			const isScrollable = bodyLines.length > availableWithoutBar;
			const viewportHeight = isScrollable ? Math.max(3, availableWithoutBar - 1) : bodyLines.length;
			const maxOffset = Math.max(0, bodyLines.length - viewportHeight);
			if (scrollOffset > maxOffset) scrollOffset = maxOffset;

			const visibleBody = bodyLines.slice(scrollOffset, scrollOffset + viewportHeight);
			lastBodyLineCount = bodyLines.length;
			lastViewportHeight = viewportHeight;

			const scrollLines: string[] = [];
			if (isScrollable) {
				const startLine = scrollOffset + 1;
				const endLine = Math.min(bodyLines.length, scrollOffset + viewportHeight);
				const percent = maxOffset > 0 ? Math.round((scrollOffset / maxOffset) * 100) : 100;
				const up = scrollOffset > 0 ? theme.fg(style.color, "▲") : theme.fg("dim", " ");
				const down = scrollOffset < maxOffset ? theme.fg(style.color, "▼") : theme.fg("dim", " ");
				const bar = `${up} ${theme.fg("muted", `Lines ${startLine}–${endLine}/${bodyLines.length} (${percent}%)`)} ${down} ${theme.fg("dim", "PgUp/Dn · j/k · Shift+↑↓ · ^U/^D · Home/End · wheel")}`;
				scrollLines.push(truncateToWidth(bar, safeWidth));
			}

			const hint = isScrollable
				? "↑↓ choose · Enter confirm · PgUp/PgDn or j/k scroll · Esc cancel"
				: "↑↓ choose · Enter confirm · Esc cancel";
			const hintLine = truncateToWidth(theme.fg("dim", hint), safeWidth);

			const beforeChoices = [
				...headerLines,
				...visibleBody,
				...scrollLines,
				divider,
				...questionLines,
			];
			lastChoicesTopRow = beforeChoices.length;
			lastChoicesHeight = choiceLines.length;

			return [
				...beforeChoices,
				...choiceLines,
				hintLine,
				topBorder,
			];
		};

		return {
			capturesViewportInput: true,
			render,
			invalidate: () => {
				markdown.invalidate();
				choices.invalidate();
			},
			handleInput: (data: string) => {
				const pageStep = Math.max(1, lastViewportHeight - 2);
				const halfStep = Math.max(1, Math.floor(lastViewportHeight / 2));
				if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("b"))) {
					scrollBy(-pageStep);
					return;
				}
				if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("f")) || matchesKey(data, Key.space)) {
					scrollBy(pageStep);
					return;
				}
				if (matchesKey(data, Key.ctrl("u"))) {
					scrollBy(-halfStep);
					return;
				}
				if (matchesKey(data, Key.ctrl("d"))) {
					scrollBy(halfStep);
					return;
				}
				if (matchesKey(data, Key.shift("up")) || matchesKey(data, "k") || data === "k") {
					scrollBy(-1);
					return;
				}
				if (matchesKey(data, Key.shift("down")) || matchesKey(data, "j") || data === "j") {
					scrollBy(1);
					return;
				}
				if (matchesKey(data, Key.home) || matchesKey(data, "g") || data === "g") {
					scrollTo(0);
					return;
				}
				if (matchesKey(data, Key.end) || matchesKey(data, Key.shift("g")) || data === "G") {
					scrollTo(maxScroll());
					return;
				}
				choices.handleInput(data);
				tui.requestRender();
			},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "wheel" && event.wheelDelta) {
					if (maxScroll() > 0) {
						const moved = scrollBy(event.wheelDelta);
						return { handled: true, render: moved };
					}
					if (event.y >= lastChoicesTopRow && event.y < lastChoicesTopRow + lastChoicesHeight) {
						return choices.handleMouse({ ...event, y: event.y - lastChoicesTopRow, height: lastChoicesHeight });
					}
					return undefined;
				}
				if ((event.type === "press" || event.type === "click")
					&& event.y >= lastChoicesTopRow && event.y < lastChoicesTopRow + lastChoicesHeight) {
					return choices.handleMouse({ ...event, y: event.y - lastChoicesTopRow, height: lastChoicesHeight });
				}
				return undefined;
			},
			dispose: () => signal.removeEventListener("abort", cancel),
		};
	}, { blocked: { kind: "question", message: spec.title } });
}
