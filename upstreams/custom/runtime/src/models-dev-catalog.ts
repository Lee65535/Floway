// Derives Floway capability rows from the public models.dev catalog
// (https://models.dev/api.json).
//
// Local patch (not upstream): OpenAI's official `/v1/models` and most
// OpenAI-compatible endpoints publish no capability metadata (no context
// window, no reasoning-effort levels, no input modalities). Floway's custom
// provider can only read what the upstream itself emits, so this catalog is
// used to fill the gaps by public model id. Values the upstream itself
// publishes always win.
//
// The same derivation runs twice:
//   - at build time, `scripts/generate-known-capabilities.ts` snapshots it into
//     `known-capabilities.json` (the offline seed bundled with the server);
//   - at runtime, `known-capabilities.ts` re-fetches models.dev when the active
//     catalog misses a model id or goes stale, so newly released models get
//     capabilities without rebuilding Floway.

export interface KnownCapabilityRow {
  // Comma-joined effort levels ("none" stripped; that becomes `x`).
  e?: string;
  // Default effort level, picked from `e`.
  d?: string;
  // 1 when the model's effort options include "none" (reasoning can be disabled).
  x?: 1;
  // "min,max" token-budget bounds.
  b?: string;
  // max_context_window_tokens / max_prompt_tokens / max_output_tokens.
  c?: number;
  p?: number;
  o?: number;
  // Comma-joined extra input modalities (image, audio) beyond plain text.
  m?: string;
}

export type KnownCapabilityCatalog = Record<string, KnownCapabilityRow>;

const MODALITY_ALLOW = new Set(['image', 'audio']);
const EFFORT_PREFERENCE = ['medium', 'high', 'low', 'xhigh', 'max', 'minimal'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | undefined =>
  (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const pickDefaultEffort = (efforts: readonly string[]): string =>
  EFFORT_PREFERENCE.find(level => efforts.includes(level)) ?? efforts[0]!;

const rowFromEntry = (entry: Record<string, unknown>): KnownCapabilityRow | undefined => {
  const row: KnownCapabilityRow = {};

  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options : [];
  for (const option of options) {
    if (!isRecord(option)) continue;
    if (option.type === 'effort' && Array.isArray(option.values)) {
      const values = option.values.filter((value): value is string => typeof value === 'string' && value !== '');
      if (values.includes('none')) row.x = 1;
      const efforts = [...new Set(values.filter(value => value !== 'none'))];
      if (efforts.length > 0) {
        row.e = efforts.join(',');
        row.d = pickDefaultEffort(efforts);
      }
    } else if (option.type === 'toggle') {
      row.x = 1;
    } else if (option.type === 'budget_tokens') {
      const min = finiteNumber(option.min);
      const max = finiteNumber(option.max);
      if (min !== undefined || max !== undefined) row.b = `${min ?? ''},${max ?? ''}`;
    }
  }

  const limit = isRecord(entry.limit) ? entry.limit : {};
  for (const [source, key] of [['context', 'c'], ['input', 'p'], ['output', 'o']] as const) {
    const value = finiteNumber(limit[source]);
    if (value !== undefined && value > 0) row[key] = value;
  }

  const modalities = isRecord(entry.modalities) && Array.isArray(entry.modalities.input)
    ? entry.modalities.input
    : [];
  const extras = modalities.filter((modality): modality is string => typeof modality === 'string' && MODALITY_ALLOW.has(modality));
  if (extras.length > 0) row.m = extras.join(',');

  return Object.keys(row).length > 0 ? row : undefined;
};

const officialProviderRank = (provider: string, modelId: string): number => {
  const families: readonly [RegExp, readonly string[]][] = [
    [/^(gpt|chat-|codex|o\d)/i, ['openai']],
    [/^gemini/i, ['google', 'google-vertex']],
    [/^claude/i, ['anthropic']],
    [/^deepseek/i, ['deepseek']],
    [/^glm/i, ['zai', 'zhipuai']],
    [/^kimi/i, ['moonshotai']],
    [/^grok/i, ['xai']],
    [/^qwen/i, ['alibaba']],
  ];
  const id = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
  for (const [pattern, providers] of families) {
    if (!pattern.test(id)) continue;
    const index = providers.indexOf(provider);
    return index === -1 ? 0 : 1000 - index * 10;
  }
  return 0;
};

const entryScore = (provider: string, modelId: string, entry: Record<string, unknown>): number => {
  let value = officialProviderRank(provider, modelId);
  if (Array.isArray(entry.reasoning_options) && entry.reasoning_options.length > 0) value += 10;
  if (entry.limit) value += 5;
  if (entry.modalities) value += 1;
  return value;
};

// Flattens the whole providers map into `modelId -> row`, keeping the most
// authoritative provider's row per id (official `openai` first, then entries
// that actually declare reasoning options).
export const knownCapabilitiesFromModelsDev = (payload: unknown): KnownCapabilityCatalog => {
  if (!isRecord(payload)) return {};
  const best = new Map<string, { row: KnownCapabilityRow; score: number }>();
  for (const [provider, providerEntry] of Object.entries(payload)) {
    if (!isRecord(providerEntry) || !isRecord(providerEntry.models)) continue;
    for (const [id, entry] of Object.entries(providerEntry.models)) {
      if (!isRecord(entry)) continue;
      const row = rowFromEntry(entry);
      if (row === undefined) continue;
      const score = entryScore(provider, id, entry);
      const previous = best.get(id);
      if (previous === undefined || score > previous.score) best.set(id, { row, score });
    }
  }
  const out: KnownCapabilityCatalog = {};
  for (const id of [...best.keys()].sort()) out[id] = best.get(id)!.row;
  return out;
};
