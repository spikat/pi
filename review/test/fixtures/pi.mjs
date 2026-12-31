// Minimal components for exercising custom finding dialogs without a real terminal.
export const getMarkdownTheme = () => ({});
export const isToolCallEventType = (name, event) => event.toolName === name;
export const Key = {
	escape: "\x1b",
	pageUp: "pageUp",
	pageDown: "pageDown",
	home: "home",
	end: "end",
	space: "space",
	up: "up",
	down: "down",
	ctrl: (key) => `ctrl+${key}`,
	shift: (key) => `shift+${key}`,
};
export const matchesKey = (data, key) => data === key;
export const truncateToWidth = (text, width) => {
	const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
	if (plain.length <= width) return text;
	// Preserve simple test inspection when ANSI sequences are absent; otherwise bound output.
	if (plain === text) return text.slice(0, Math.max(0, width));
	return text;
};
export class Editor {
	focused = false;
	text = "";
	setText(text) { this.text = text; }
	render() { return this.text.split("\n"); }
	invalidate() {}
	handleInput(data) { this.onSubmit?.(data); }
}
export class Container {
	children = [];
	addChild(child) { this.children.push(child); }
	render(width) { return this.children.flatMap((child) => child.render(width)); }
	invalidate() {}
}
export class Text {
	constructor(text) { this.text = text; }
	render() { return this.text.split("\n"); }
	invalidate() {}
}
export class Markdown extends Text {
	constructor(text, _paddingX, _paddingY, theme) {
		super(text);
		this.theme = theme;
	}
}
export class Spacer {
	constructor(height) { this.height = height; }
	render() { return Array(this.height).fill(""); }
	invalidate() {}
}
export class SelectList {
	constructor(items, maxVisible, theme) {
		this.items = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.mouseEvents = [];
	}
	render() { return this.items.map(({ label }) => label); }
	invalidate() {}
	handleInput(value) {
		if (value === "\x1b") this.onCancel?.();
		else {
			const matched = this.items.find((item) => item.value === value);
			if (matched) this.onSelect?.(matched);
		}
	}
	handleMouse(event) {
		this.mouseEvents.push(event);
		return { handled: true, render: true };
	}
}
