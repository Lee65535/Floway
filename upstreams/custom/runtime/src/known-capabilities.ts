// Local patch (not upstream): fill capability metadata for `custom` upstreams
// from the public models.dev catalog (https://models.dev/api.json), keyed by
// public model id.
//
// OpenAI's official `/v1/models` (and most OpenAI-compatible endpoints) publish
// no capability metadata at all — no context window, no reasoning-effort
// levels, no input modalities. Floway's custom provider can only read what the
// upstream itself emits (`limits`, `generation` blocks), so those upstreams end
// up with empty limits and no effort choices.
//
// Resolution order, cheapest and most authoritative first:
//   1. what the upstream itself publishes (handled in fetch-models.ts);
//   2. this catalog — a bundled models.dev snapshot seeded at build time, and
//      refreshed at runtime so newly released models need no rebuild.
//
// Anything an upstream or an operator explicitly declared always wins; this
// module only fills fields that are still missing.

import bundledCatalog from './known-capabilities.json' with { type: 'json' };
import { knownCapabilitiesFromModelsDev, type KnownCapabilityCatalog, type KnownCapabilityRow } from './models-dev-catalog.ts';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamModel } from '@floway-dev/upstream';
import type { GenerationModelInfo, InputModality, ModelLimits } from '@floway-dev/upstream-shared';
import { reconcileGenerationForEndpoints } from '@floway-dev/upstream-shared';

const MODELS_DEV_URL = 'https://models.dev/api.json';
// How long a runtime-fetched catalog is considered fresh before the next
// catalog refresh re-fetches it.
const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
// Floor between two attempts, so a burst of unknown ids cannot spam models.dev.
const REFRESH_MIN_INTERVAL_MS = 10 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 15_000;

let activeCatalog: KnownCapabilityCatalog = bundledCatalog as KnownCapabilityCatalog;
let lastSuccessAt = 0;
let lastAttemptAt = 0;
let inFlight: Promise<boolean> | null = null;

const normalizeCandidates = (modelId: string): string[] => {
  const out = new Set<string>();
  const addVariants = (id: string): void => {
    for (const variant of [id, id.toLowerCase()]) {
      if (variant === '') continue;
      out.add(variant);
      const undated = variant.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      if (undated !== variant) out.add(undated);
      const withoutLatest = undated.replace(/-latest$/, '');
      if (withoutLatest !== undated) out.add(withoutLatest);
    }
  };
  addVariants(modelId);
  // OpenRouter-style vendor prefixes: "openai/gpt-5.5" -> "gpt-5.5".
  const slash = modelId.lastIndexOf('/');
  if (slash >= 0) addVariants(modelId.slice(slash + 1));
  return [...out];
};

const lookupIn = (catalog: KnownCapabilityCatalog, modelId: string): KnownCapabilityRow | undefined => {
  for (const candidate of normalizeCandidates(modelId)) {
    const row = catalog[candidate];
    if (row !== undefined) return row;
  }
  return undefined;
};

const lookupKnownRow = (modelId: string): KnownCapabilityRow | undefined => lookupIn(activeCatalog, modelId);

// Whether an id has any catalog metadata at all. Used to detect newly released
// models so the runtime can refresh the catalog on demand.
export const hasKnownCapability = (modelId: string): boolean => lookupKnownRow(modelId) !== undefined;

export const isKnownCapabilityCatalogStale = (nowMs = Date.now()): boolean =>
  nowMs - lastSuccessAt >= CATALOG_TTL_MS;

// Fetches models.dev and swaps in the derived catalog. Deduplicated across
// concurrent callers and rate-limited; any failure keeps the previous catalog
// (the bundled snapshot stays usable offline). Resolves `true` when the active
// catalog was replaced.
export const refreshKnownCapabilities = (
  fetcher: Fetcher,
  options: { force?: boolean } = {},
): Promise<boolean> => {
  if (inFlight !== null) return inFlight;
  const nowMs = Date.now();
  if (options.force !== true && nowMs - lastAttemptAt < REFRESH_MIN_INTERVAL_MS) return Promise.resolve(false);
  lastAttemptAt = nowMs;
  inFlight = (async () => {
    try {
      const response = await fetcher(MODELS_DEV_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      if (!response.ok) return false;
      const catalog = knownCapabilitiesFromModelsDev(await response.json());
      if (Object.keys(catalog).length === 0) return false;
      activeCatalog = catalog;
      lastSuccessAt = Date.now();
      return true;
    } catch {
      return false;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
};

// Drops runtime state; tests use it to get back to the bundled snapshot.
export const resetKnownCapabilitiesForTesting = (): void => {
  activeCatalog = bundledCatalog as KnownCapabilityCatalog;
  lastSuccessAt = 0;
  lastAttemptAt = 0;
  inFlight = null;
};

const knownLimits = (row: KnownCapabilityRow): ModelLimits => ({
  ...(row.c !== undefined ? { max_context_window_tokens: row.c } : {}),
  ...(row.p !== undefined ? { max_prompt_tokens: row.p } : {}),
  ...(row.o !== undefined ? { max_output_tokens: row.o } : {}),
});

const knownInputModalities = (row: KnownCapabilityRow): readonly InputModality[] | undefined => {
  if (row.m === undefined) return undefined;
  const extras = row.m.split(',').filter((modality): modality is InputModality => modality === 'image' || modality === 'audio');
  return extras.length > 0 ? ['text', ...extras] : undefined;
};

// Fills the capability gaps on a custom model. Only fills keys that are still
// missing, so upstream-published and operator-authored values always win.
export const enrichCustomModelCapabilities = (model: UpstreamModel): UpstreamModel => {
  if (model.kind !== 'generation') return model;
  const row = lookupKnownRow(model.id);
  if (row === undefined) return model;

  // Upstream-published limits always win; fill only the missing keys.
  const known = knownLimits(row);
  const limits: ModelLimits = { ...model.limits };
  if (limits.max_context_window_tokens === undefined && known.max_context_window_tokens !== undefined) {
    limits.max_context_window_tokens = known.max_context_window_tokens;
  }
  if (limits.max_prompt_tokens === undefined && known.max_prompt_tokens !== undefined) {
    limits.max_prompt_tokens = known.max_prompt_tokens;
  }
  if (limits.max_output_tokens === undefined && known.max_output_tokens !== undefined) {
    limits.max_output_tokens = known.max_output_tokens;
  }

  const existing = model.generation;
  const generation: GenerationModelInfo = existing !== undefined ? { ...existing } : {};

  if (generation.modalities === undefined) {
    const input = knownInputModalities(row);
    if (input !== undefined) generation.modalities = { input, output: ['text'] };
  }

  const reasoning = { ...(generation.reasoning ?? {}) };
  if (reasoning.effort === undefined && row.e !== undefined) {
    const supported = row.e.split(',').filter(level => level !== '');
    if (supported.length > 0) {
      reasoning.effort = { supported, default: row.d !== undefined && supported.includes(row.d) ? row.d : supported[0]! };
    }
  }
  if (reasoning.can_disable === undefined && row.x === 1) reasoning.can_disable = true;
  if (row.b !== undefined) {
    const [minRaw, maxRaw] = row.b.split(',');
    const min = minRaw !== '' && Number.isFinite(Number(minRaw)) ? Number(minRaw) : undefined;
    const max = maxRaw !== '' && Number.isFinite(Number(maxRaw)) ? Number(maxRaw) : undefined;
    // Fill bounds the upstream left open: a declared-but-unbounded budget (e.g.
    // Gemini's `thinking` flag) still gets the catalog's known range.
    const existingBudget = reasoning.budget_tokens;
    const nextMin = existingBudget?.min ?? min;
    const nextMax = existingBudget?.max ?? max;
    if (nextMin !== undefined || nextMax !== undefined) {
      reasoning.budget_tokens = {
        ...(nextMin !== undefined ? { min: nextMin } : {}),
        ...(nextMax !== undefined ? { max: nextMax } : {}),
      };
    }
  }
  // `thinking: true` only means "the model reasons"; the catalog often knows
  // the real control is an effort level (Gemini 3's thinkingLevel). An
  // unbounded budget placeholder next to a known effort list would make clients
  // offer a budget the model may not take.
  if (reasoning.effort !== undefined && reasoning.budget_tokens !== undefined
    && reasoning.budget_tokens.min === undefined && reasoning.budget_tokens.max === undefined) {
    delete reasoning.budget_tokens;
  }
  if (Object.keys(reasoning).length > 0) generation.reasoning = reasoning;

  const reconciled = reconcileGenerationForEndpoints(Object.keys(generation).length > 0 ? generation : undefined, model.endpoints);
  return {
    ...model,
    limits,
    ...(reconciled !== undefined ? { generation: reconciled } : {}),
  };
};
