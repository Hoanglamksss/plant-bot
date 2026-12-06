import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';

// Exercise the real route without reading .env, importing SDKs or opening ports.
const source = readFileSync(new URL('server.js', import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/gm, '')
  .replace(/^dotenv\.config.*\r?\n/gm, '');
const expected = {
  suspectedDisease: 'Fixture observation', confidence: 'thấp',
  symptomsObserved: ['Fixture symptom'], treatmentSteps: ['Fixture care'],
  consultAgronomistWhen: 'Fixture follow-up',
};
const valid = () => ({ text: JSON.stringify(expected), candidates: [{ finishReason: 'STOP' }] });
const plantId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const image = { mimeType: 'image/jpeg', data: 'ZmFrZS1maXh0dXJl' };

function fixture(outputs, { missingPlant = false } = {}) {
  const routes = new Map();
  const calls = [];
  const filters = [];
  const app = {
    set() {}, use() {}, get() {}, listen() {},
    post(path, _auth, handler) { routes.set(path, handler); },
  };
  const express = () => app;
  express.json = () => () => {};
  vm.runInNewContext(source, {
    express, cors: () => () => {}, rateLimit: () => () => {}, randomUUID,
    GoogleGenAI: function () {
      this.models = { async generateContent(args) {
        calls.push(args);
        const output = outputs[Math.min(calls.length - 1, outputs.length - 1)];
        if (output instanceof Error) throw output;
        return output;
      } };
    },
    createClient() { throw new Error('Unexpected database SDK'); },
    process: { env: { GEMINI_MODEL: 'fixture-primary', GEMINI_MODEL_FALLBACK: 'fixture-fallback' } },
    performance, Intl, Date, AbortSignal, setTimeout,
    console: { log() {}, info() {}, warn() {}, error() {} },
    fetch() { throw new Error('Network forbidden in offline tests'); },
  });
  return {
    calls, filters,
    async scan(body = { speciesCode: 'basil', image }) {
      let status = 200;
      let result;
      const builder = {
        select() { return builder; },
        eq(...filter) { filters.push(filter); return builder; },
        or() { return builder; },
        async maybeSingle() { return { data: missingPlant ? null : { id: plantId, name: 'Fixture plant' }, error: null }; },
      };
      await routes.get('/api/scan')({
        body, requestId: 'fixture-request', user: { id: userId }, db: { from: () => builder },
      }, {
        status(code) { status = code; return this; },
        json(value) { result = JSON.parse(JSON.stringify(value)); },
      });
      return { status, result };
    },
  };
}

test('scan sends the image with an explicit JSON schema and returns validated analysis', async () => {
  const setup = fixture([valid()]);
  const { status, result } = await setup.scan({ speciesCode: 'basil', image, plantId });
  assert.equal(status, 200);
  assert.deepEqual(result, expected);
  assert.equal(setup.calls.length, 1);
  const request = setup.calls[0];
  assert.equal(request.contents[0].parts[1].inlineData.data, image.data);
  assert.equal(request.config.responseMimeType, 'application/json');
  assert.deepEqual(Array.from(request.config.responseJsonSchema.required), Object.keys(expected));
  assert.equal(request.config.responseJsonSchema.additionalProperties, false);
  assert.equal(request.config.maxOutputTokens, 8192);
  assert.equal(request.config.httpOptions.retryOptions.attempts, 1);
  assert.deepEqual(setup.filters, [['user_id', userId]]);
});

for (const [name, output] of [
  ['malformed JSON', { text: '{"suspectedDisease":' }],
  ['truncated output', { ...valid(), candidates: [{ finishReason: 'MAX_TOKENS' }] }],
  ['invalid shape', { text: JSON.stringify({ ...expected, confidence: 'fixture-invalid' }) }],
]) {
  test(`scan tries the fallback model after ${name}`, async () => {
    const setup = fixture([output, valid()]);
    const { status, result } = await setup.scan();
    assert.equal(status, 200);
    assert.deepEqual(result, expected);
    assert.deepEqual(setup.calls.map(({ model }) => model), ['fixture-primary', 'fixture-fallback']);
  });
}

test('scan returns an error after two empty responses without producing a generic result', async () => {
  const setup = fixture([{ text: '' }]);
  const { status, result } = await setup.scan();
  assert.equal(status, 503);
  assert.equal(setup.calls.length, 2);
  assert.deepEqual(Object.keys(result), ['error']);
});

test('scan respects a blocked response without retrying another model', async () => {
  const setup = fixture([{ ...valid(), candidates: [{ finishReason: 'SAFETY' }] }, valid()]);
  const { status, result } = await setup.scan();
  assert.equal(status, 503);
  assert.equal(setup.calls.length, 1);
  assert.deepEqual(Object.keys(result), ['error']);
});

test('scan rejects a missing owned plant before any model call', async () => {
  const setup = fixture([valid()], { missingPlant: true });
  const { status } = await setup.scan({ speciesCode: 'basil', image, plantId });
  assert.equal(status, 404);
  assert.equal(setup.calls.length, 0);
});
