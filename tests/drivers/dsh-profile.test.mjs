import test from 'node:test';
import assert from 'node:assert/strict';
import { inheritedDshPatch } from '../../src/runtime/drivers/dsh-profile.mjs';

test('dsh filters unsafe metadata recursively and requires valid model ids', () => {
  const credentialKeys = [
    'headers',
    'apiKey',
    'refreshToken',
    'token',
    'secret',
    'password',
    'authorization',
    'bearer',
    'baseURL',
    'apiKeyEnv',
    '__proto__',
    'constructor',
    'prototype',
    '!!js key',
  ];
  const blocked = Object.fromEntries(credentialKeys.map((key) => [key, 'fixture-secret']));
  const id = 'llm-pi-ai';
  const model = { id: 'custom-model', reasoningEfforts: { 'future-level': 'future-wire' } };
  const route = {
    baseURL: 'https://gateway.example.invalid/v1',
    apiKeyEnv: 'CUSTOM_PROVIDER_API_KEY',
    api: 'openai-completions',
  };
  const entry = {
    id,
    config: {
      providers: {
        ['__proto__']: route,
        constructor: route,
        prototype: route,
        headers: route,
        'custom-provider': {
          ...route,
          unsafeOnly: blocked,
          future: [
            '!!js fixture',
            'https://user:fixture@gateway.example.invalid/v1',
            'https://gateway.example.invalid/v1?signed=fixture',
            '//gateway.example.invalid/v1#fixture',
            'file:/fixture',
            'Bearer fixture',
            { __jsExpr: 'fixture', displayName: 'discard the expression wrapper' },
            Object.create({ inherited: 'fixture' }),
            Infinity,
            { ...blocked, safe: [true, 0, null, []] },
          ],
          models: [
            { ...model, ...blocked, future: { count: 2 } },
            { id: '!!js fixture' },
            { id: '//gateway.example.invalid/v1' },
            { id: ' ' },
            { name: 'missing id' },
            null,
          ],
        },
      },
    },
  };
  assert.deepEqual(inheritedDshPatch(entry, 'custom-provider'), {
    id,
    config: {
      providers: {
        headers: route,
        'custom-provider': {
          ...route,
          future: [{ safe: [true, 0, null, []] }],
          models: [{ ...model, future: { count: 2 } }],
        },
      },
    },
  });
});
