/**
 * The `codemode` tool: the model writes JavaScript that calls other tools. Scripts use `tools`,
 * `ALL_TOOLS`, `text()`, `image()`, `exit()`, `store()`/`load()`, `console.*`, and `return <value>`,
 * may start with a `// @options:` line, and reach the model catalog, classifiers, and image models
 * through `models.*`. Results start with a "Script completed" or "Script failed" header.
 *
 * Scripts can call the agent loop's nested tools: active `direct` tools and every `codemode` or
 * `deferred` tool. Nested calls run through the agent loop's tool pipeline (`ctx.executeTool`), so
 * validation, `tool_call`/`tool_result` hooks, and permission checks apply exactly as for direct
 * calls. Only the script's output reaches the model; nested results do not.
 *
 * Nested results are handed to the script as follows:
 * - A tool that declares `outputSchema` resolves to its `structuredContent`, also for error
 *   results that carry one.
 * - Any other tool resolves to its text content as one string.
 * - A failed, blocked, or invalid call rejects with an Error carrying the tool's error text.
 *
 * A script that fails returns a normal error result that keeps its partial output, followed by
 * "Script error:" and the error. `store(key, value)` and `load(key)` keep JSON values across
 * calls; successful scripts append their writes to the session as `codemode-store` custom entries,
 * so each branch sees the values written on its own path.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import { type Static, Type } from "typebox";
import type { ToolDefinition, ToolInfo, ToolNamespace } from "../../core/extensions/types.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import { type TypeBoxAgentTool } from "../../core/tools/tool-definition-wrapper.ts";
export declare const CODEMODE_TOOL_NAME = "codemode";
/** Custom entry type holding one script's `store()` writes: {@link CodemodeStoreEntryData}. */
export declare const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";
export interface CodemodeStoreEntryData {
    set: Record<string, unknown>;
    delete: string[];
}
/** The part of the model registry that scripts reach through `models`. */
export type CodemodeModelRuntime = Pick<ModelRegistry, "getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages">;
export interface CodemodeToolOptions {
    /** Namespace of a tool, for `api()` and `searchTools()`. */
    getToolNamespace?: (toolName: string) => ToolNamespace | undefined;
    /** Prompt guidelines of every tool, by tool name, shown with declarations by `api()`, `describeTool()` and `ALL_TOOLS`. */
    getToolGuidelines?: () => ReadonlyMap<string, readonly string[]>;
    /**
     * Expose the `models` namespace to scripts, backed by the session's model registry
     * (`ctx.modelRegistry`). Without it, `models` is not declared.
     */
    models?: boolean;
    /**
     * Persists `store()` writes as a session custom entry. Without it, writes last only for the
     * current script; `load()` still reads entries already on the branch.
     */
    appendEntry?: (customType: string, data: CodemodeStoreEntryData) => void;
    /** How the tool presents the loadout while active (the `codemode.mode` setting). Default: `on`. */
    getMode?: () => CodemodeMode;
    /**
     * The direct tools active when the last `codemode` section was written. Mode `only` hides only these, since the
     * section lists no other (a direct MCP server connecting meanwhile, a tool activated during a run). Unset or
     * undefined: every active direct tool.
     */
    getListedTools?: () => ReadonlySet<string> | undefined;
}
export declare const codemodeSchema: Type.TObject<{
    code: Type.TString;
}>;
export type CodemodeToolInput = Static<typeof codemodeSchema>;
export type CodemodeNestedCallStatus = "running" | "ok" | "error" | "cancelled";
export interface CodemodeNestedCall {
    /** Tool call id of the nested call, `<codemode call id>/<n>`. */
    id: string;
    name: string;
    /** Compact JSON of the arguments, truncated for display. */
    args: string;
    status: CodemodeNestedCallStatus;
    durationMs?: number;
    /** Error text, truncated for display. */
    error?: string;
    /** Cost in USD of a `models.*` call that reported usage. */
    cost?: number;
}
export interface CodemodeToolDetails {
    calls: CodemodeNestedCall[];
    /** Temp file with the full text output, when the output was truncated. */
    fullOutputPath?: string;
}
export declare const codemodeToolSystemPromptContribution: {
    readonly snippet: "Run JavaScript that calls other tools";
    readonly guidelines: readonly ["Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls."];
};
/** The reference for scripts: globals, tool results, `store()`, the `models` API, and limits. */
export declare const CODEMODE_DOCS_PATH: string;
/**
 * What a script sees of a tool: its description followed by its prompt guidelines, which the system
 * prompt only has for declared tools. Tools without an output schema resolve to their text output.
 */
export declare function toCodemodeDeclaration(tool: Pick<AgentTool<any>, "name" | "description" | "parameters" | "outputSchema">, guidelines?: readonly string[]): Omit<CodemodeTool, "execute">;
/** Tools a script may call: every given tool except the codemode tool itself. */
export declare function getCodemodeCallableTools(tools: readonly AgentTool<any>[]): AgentTool<any>[];
/**
 * The `codemode` prompt section: the namespaces of the tools scripts can call, one line each, and the names of the
 * other tools, with declarations within `budget` (estimated tokens). It lists the tools without `direct` exposure;
 * with mode `only` also the active `direct` tools, with their declarations whatever the budget, since requests leave
 * those out. Deferred tools are not named, but their namespaces are listed. Listed tools carry their prompt
 * guidelines, which the system prompt only has for declared tools. Listing by exposure, not by the active set, keeps
 * the section unchanged when `tool_search` loads a tool.
 */
export declare function createCodemodeSection(tools: readonly ToolInfo[], active: ReadonlySet<string>, mode: CodemodeMode, budget: number): string | undefined;
export declare function createCodemodeToolDefinition(options?: CodemodeToolOptions): ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined>;
/** Create the codemode tool as an AgentTool. The script can call whatever tools the agent loop provides. */
export declare function createCodemodeTool(options?: CodemodeToolOptions): TypeBoxAgentTool<typeof codemodeSchema>;
//# sourceMappingURL=tool.d.ts.map