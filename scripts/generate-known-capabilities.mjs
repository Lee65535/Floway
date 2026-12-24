#!/usr/bin/env node
// Generates `upstreams/custom/runtime/src/known-capabilities.json` from the
// public models.dev catalog (https://models.dev/api.json).
//
// Local patch (not upstream): the `custom` upstream provider can only read the
// capability metadata an upstream chooses to publish on its own `/models`
// endpoint. OpenAI's official API publishes none (id/object/created/owned_by
// only), so every OpenAI-compatible upstream ends up with empty limits and no
// reasoning-effort levels. This catalog lets the provider fill those gaps by
// public model id. It is only consulted when the upstream itself gave nothing.
//
// Refresh with:
//   node scripts/generate-known-capabilities.mjs
//
// Output row shape (short keys keep the generated file small):
//   e  comma-joined effort levels, "none" removed (that becomes x)
//   d  default effort level (chosen from e)
//   x  1 when the model's effort options include "none" (reasoning can be disabled)
//   b  "min,max" token budget bounds when the catalog declares budget_tokens
//   c  max context window tokens        p  max prompt tokens   o  max output tokens
//   m  comma-joined input modalities when wider than plain text (image, audio)

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SOURCE = process.env.MODELS_DEV_URL ?? 'https://models.dev/api.json';
const OUT = fileURLToPath(new URL('../upstreams/custom/runtime/src/known-capabilities.json', import.meta.url));

const MODALITY_ALLOW = new Set(['image', 'audio']);
const EFFORT_PREFERENCE = ['medium', 'high', 'low', 'xhigh', 'max', 'minimal'];

const pickDefault = (efforts) => {
  for (const level of EFFORT_PREFERENCE) if (efforts.includes(level)) return level;
  return efforts[0];
};

const buildRow = (entry) => {
  const row = {};
  const options = Array.isArray(entry.reasoning_options) ? entry.reasoning_options : [];
  for (const option of options) {
    if (!option || typeof option !== 'object') continue;
    if (option.type === 'effort' && Array.isArray(option.values)) {
      const values = option.values.filter(value => typeof value === 'string' && value !== '');
      if (values.includes('none')) row.x = 1;
      const efforts = [...new Set(values.filter(value => value !== 'none'))];
      if (efforts.length > 0) {
        row.e = efforts.join(',');
        row.d = pickDefault(efforts);
      }
    } else if (option.type === 'toggle') {
      row.x = 1;
    } else if (option.type === 'budget_tokens') {
      const min = Number.isFinite(option.min) ? option.min : undefined;
      const max = Number.isFinite(option.max) ? option.max : undefined;
      if (min !== undefined || max !== undefined) row.b = `${min ?? ''},${max ?? ''}`;
    }
  }
  const limit = entry.limit && typeof entry.limit === 'object' ? entry.limit : {};
  for (const [source, key] of [['context', 'c'], ['input', 'p'], ['output', 'o']]) {
    const value = limit[source];
    if (Number.isFinite(value) && value > 0) row[key] = value;
  }
  const modalities = Array.isArray(entry.modalities?.input) ? entry.modalities.input : [];
  const extras = modalities.filter(modality => MODALITY_ALLOW.has(modality));
  if (extras.length > 0) row.m = extras.join(',');
  return Object.keys(row).length > 0 ? row : undefined;
};

const score = (provider, entry) => {
  let value = 0;
  if (provider === 'openai') value += 100;
  if (Array.isArray(entry.reasoning_options) && entry.reasoning_options.length > 0) value += 10;
  if (entry.limit) value += 5;
  if (entry.modalities) value += 1;
  return value;
};

const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`models.dev fetch failed: ${response.status}`);
const catalog = await response.json();

const best = new Map();
for (const [provider, providerEntry] of Object.entries(catalog)) {
  const models = providerEntry?.models;
  if (!models || typeof models !== 'object') continue;
  for (const [id, entry] of Object.entries(models)) {
    if (!entry || typeof entry !== 'object') continue;
    const row = buildRow(entry);
    if (!row) continue;
    const next = { provider, row, score: score(provider, entry) };
    const prev = best.get(id);
    if (!prev || next.score > prev.score) best.set(id, next);
  }
}

const out = Object.fromEntries([...best.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, v]) => [id, v.row]));
await writeFile(OUT, JSON.stringify(out));
console.log(`wrote ${OUT}: ${Object.keys(out).length} entries, ${(JSON.stringify(out).length / 1024).toFixed(0)} KiB`);