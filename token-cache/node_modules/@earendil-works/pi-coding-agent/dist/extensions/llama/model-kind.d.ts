import type { LlamaModelInfo } from "./client.ts";
/**
 * Where a router model comes from. A cache entry from a repository a preset loads is a second
 * entry for the preset's files: the same model without the preset's settings, or its draft model.
 */
export type LlamaModelKind = {
    type: "preset";
} | {
    type: "models-dir";
} | {
    type: "cache";
} | {
    type: "preset-repo";
    preset: string;
} | {
    type: "preset-draft";
    preset: string;
} | {
    type: "unknown";
};
/** A catalog entry with its kind. */
export interface LlamaCatalogEntry {
    model: LlamaModelInfo;
    kind: LlamaModelKind;
}
/** Each catalog entry with its kind, in catalog order. */
export declare function classifyLlamaModels(catalog: readonly LlamaModelInfo[]): LlamaCatalogEntry[];
/** `Model.rank`: presets and own model files first, then cache entries, then the preset's second entries. */
export declare function llamaModelRank(kind: LlamaModelKind): number;
/** `Model.label`: the kind in a few words, naming the preset for its second entries. */
export declare function llamaModelLabel(kind: LlamaModelKind): string | undefined;
/** Order of `/model` and `/llama`: loaded models first, then by rank, then by ID. */
export declare function compareLlamaEntries(left: LlamaCatalogEntry, right: LlamaCatalogEntry): number;
/** Loaded or sleeping (llama.cpp's idle state, which the next request wakes from). */
export declare function llamaModelIsLoaded(model: LlamaModelInfo): boolean;
//# sourceMappingURL=model-kind.d.ts.map