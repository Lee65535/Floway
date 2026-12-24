import { describe, expect, test } from 'vitest';

import {
  enrichCustomModelCapabilities,
  hasKnownCapability,
  refreshKnownCapabilities,
  resetKnownCapabilitiesForTesting,
} from '../src/known-capabilities.ts';
import { knownCapabilitiesFromModelsDev } from '../src/models-dev-catalog.ts';
import { projectCustomManualModels } from '../src/models.ts';
import { directFetcher } from '@floway-dev/http';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamModel, UpstreamRecord } from '@floway-dev/upstream';

const manualRecord = (): UpstreamRecord => ({
  id: 'up_custom',
  kind: 'custom',
  version: 1,
  name: 'Custom Provider',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-06-01T00:00:00.000Z',
  updatedAt: '2026-06-01T00:00:00.000Z',
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  modelsCacheRevision: 0,
  modelsCacheFetchedAt: null,
  modelsCacheErrorMessage: null,
  modelsCacheErrorAt: null,
  modelsCacheFailureCount: 0,
  config: {
    baseUrl: 'https://api.openai.com',
    apiKey: 'sk-test',
    endpoints: { openaiResponses: {} },
    ingressHeadersRules: [],
    modelsFetch: { enabled: false, authStyle: 'bearer' },
  },
} as unknown as UpstreamRecord);

describe('custom manual models', () => {
  test('blank capability fields on a manual row are filled from the known catalog', () => {
    const [model] = projectCustomManualModels(manualRecord(), [{
      upstreamModelId: 'gpt-6.1-terra',
      kind: 'generation',
      endpoints: { openaiResponses: {} },
    }]);
    expect(model?.limits.max_context_window_tokens).toBeGreaterThan(0);
    expect(model?.generation?.reasoning?.effort?.supported).toContain('high');
  });

  test('operator-declared manual metadata is kept as-is', () => {
    const [model] = projectCustomManualModels(manualRecord(), [{
      upstreamModelId: 'gpt-6-astra',
      kind: 'generation',
      endpoints: { openaiResponses: {} },
      limits: { max_context_window_tokens: 1050000 },
      generation: { image_detail_original: false, reasoning: { effort: { supported: ['high'], default: 'high' } } },
    }]);
    expect(model?.limits.max_context_window_tokens).toBe(1050000);
    expect(model?.generation?.reasoning?.effort).toEqual({ supported: ['high'], default: 'high' });
    expect(model?.generation?.image_detail_original).toBe(false);
  });
});

const baseModel = (id: string, overrides: Partial<UpstreamModel> = {}): UpstreamModel => ({
  id,
  upstreamModelId: id,
  limits: {},
  kind: 'generation',
  endpoints: { openaiChatCompletions: {} },
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  options: {} as UpstreamModel['options'],
  ...overrides,
});

describe('enrichCustomModelCapabilities', () => {
  test('fills reasoning efforts and limits for an OpenAI model with no upstream metadata', () => {
    const enriched = enrichCustomModelCapabilities(baseModel('gpt-5.4'));
    expect(enriched.limits.max_context_window_tokens).toBeGreaterThan(0);
    expect(enriched.limits.max_output_tokens).toBeGreaterThan(0);
    expect(enriched.generation?.reasoning?.effort?.supported).toContain('high');
    expect(enriched.generation?.reasoning?.can_disable).toBe(true);
  });

  test('matches dated and vendor-prefixed variants', () => {
    const dated = enrichCustomModelCapabilities(baseModel('gpt-5.4-2026-03-05'));
    expect(dated.generation?.reasoning?.effort).toBeDefined();
    const prefixed = enrichCustomModelCapabilities(baseModel('openai/gpt-5.4'));
    expect(prefixed.generation?.reasoning?.effort).toBeDefined();
  });

  test('keeps upstream-provided values and never overwrites them', () => {
    const enriched = enrichCustomModelCapabilities(baseModel('gpt-5.4', {
      limits: { max_context_window_tokens: 1234 },
      generation: { reasoning: { effort: { supported: ['high'], default: 'high' } } },
    }));
    expect(enriched.limits.max_context_window_tokens).toBe(1234);
    expect(enriched.generation?.reasoning?.effort).toEqual({ supported: ['high'], default: 'high' });
  });

  test('leaves unknown ids untouched', () => {
    const model = baseModel('some-totally-unknown-model-xyz');
    expect(enrichCustomModelCapabilities(model)).toEqual(model);
  });

  test('skips non-generation kinds', () => {
    const model = baseModel('text-embedding-3-small', { kind: 'embedding', endpoints: { openaiEmbeddings: {} } });
    expect(enrichCustomModelCapabilities(model)).toEqual(model);
  });
});
describe('models.dev catalog derivation', () => {
  test('derives efforts, can_disable, limits and modalities, preferring openai rows', () => {
    const catalog = knownCapabilitiesFromModelsDev({
      openai: {
        models: {
          'gpt-5.4': {
            reasoning: true,
            reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
            limit: { context: 1050000, input: 922000, output: 128000 },
            modalities: { input: ['text', 'image', 'pdf'] },
          },
        },
      },
      other: {
        models: {
          'gpt-5.4': { reasoning_options: [{ type: 'toggle' }], limit: { context: 1000 } },
          'budget-model': { reasoning_options: [{ type: 'budget_tokens', min: 1024, max: 8192 }] },
        },
      },
    });
    assertEquals(catalog['gpt-5.4'], {
      x: 1,
      e: 'low,medium,high',
      d: 'medium',
      c: 1050000,
      p: 922000,
      o: 128000,
      m: 'image',
    });
    assertEquals(catalog['budget-model'], { b: '1024,8192' });
  });
});

describe('runtime catalog refresh', () => {
  test('fetches models.dev on demand and resolves previously unknown ids', async () => {
    resetKnownCapabilitiesForTesting();
    expect(hasKnownCapability('brand-new-model-2099')).toBe(false);
    await withMockedFetch(
      () => jsonResponse({
        openai: { models: { 'brand-new-model-2099': { reasoning_options: [{ type: 'effort', values: ['low', 'high'] }], limit: { context: 200000 } } } },
      }),
      async () => {
        const replaced = await refreshKnownCapabilities(directFetcher, { force: true });
        expect(replaced).toBe(true);
      },
    );
    expect(hasKnownCapability('brand-new-model-2099')).toBe(true);
    const enriched = enrichCustomModelCapabilities({
      id: 'brand-new-model-2099',
      upstreamModelId: 'brand-new-model-2099',
      limits: {},
      kind: 'generation',
      endpoints: { openaiChatCompletions: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      options: {} as never,
    });
    assertEquals(enriched.generation?.reasoning?.effort, { supported: ['low', 'high'], default: 'high' });
    assertEquals(enriched.limits.max_context_window_tokens, 200000);
    resetKnownCapabilitiesForTesting();
    expect(hasKnownCapability('brand-new-model-2099')).toBe(false);
  });
});
