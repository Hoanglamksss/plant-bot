import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import test from 'node:test';

// Load route bodies without importing SDKs, reading .env, opening a listener,
// or contacting a provider. Every database/model/network dependency is a fake.
const source = (file) => readFileSync(new URL(file, import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/gm, '')
  .replace(/^dotenv\.config.*\r?\n/gm, '');
const quietConsole = { info() {}, warn() {}, log() {}, error() {} };
const userId = '11111111-1111-4111-8111-111111111111';
const externalId = '22222222-2222-4222-8222-222222222222';
const internalId = '33333333-3333-4333-8333-333333333333';
const conversationId = '44444444-4444-4444-8444-444444444444';
const plant = { id: internalId, external_id: externalId, name: 'Fixture tomato' };

function routerFixture({ failedRole } = {}) {
  const routes = new Map();
  const queries = [];
  let modelCalls = 0;
  const app = {
    set() {}, use() {}, get() {}, listen() {},
    post(route, _auth, handler) { routes.set(route, handler); },
  };
  const express = () => app;
  express.json = () => () => {};
  const db = {
    from(table) {
      const query = { table, operation: 'select', filters: [] };
      const builder = {
        select() { return builder; },
        eq(...filter) { query.filters.push(filter); return builder; },
        order() { return builder; }, limit() { return builder; },
        insert(value) { query.operation = 'insert'; query.value = value; return builder; },
        single() { return builder; },
        then(resolve, reject) {
          queries.push(query);
          let result;
          if (table === 'plants') result = { data: [plant], error: null };
          else if (table === 'conversations') result = { data: { id: conversationId }, error: null };
          else if (table === 'messages' && query.value?.role === failedRole) {
            result = { data: null, error: { message: 'Fixture write failure' } };
          } else if (table === 'messages') result = { data: { id: 'saved-message' }, error: null };
          else throw new Error(`Unexpected table: ${table}`);
          return Promise.resolve(result).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  vm.runInNewContext(source('server.js'), {
    express, cors: () => () => {}, rateLimit: () => () => {}, randomUUID,
    GoogleGenAI: function () {
      this.models = {
        async generateContentStream() {
          modelCalls++;
          return (async function* () { yield { text: 'Fixture answer' }; })();
        },
      };
    },
    createClient() { throw new Error('Unexpected SDK client'); },
    process: { env: {} }, performance, Intl, Date, AbortSignal, setTimeout,
    console: quietConsole,
    fetch() { throw new Error('Network forbidden in offline tests'); },
  });
  return {
    queries,
    get modelCalls() { return modelCalls; },
    async chat() {
      const req = {
        body: { message: 'hi', plantId: externalId },
        db, user: { id: userId }, timings: {},
        requestId: 'fixture-request', requestStartedAt: performance.now(),
      };
      const chunks = [];
      const res = { writeHead() {}, flushHeaders() {}, write(chunk) { chunks.push(chunk); }, end() {} };
      await routes.get('/api/chat')(req, res);
      return chunks.flatMap((chunk) => chunk.startsWith('data: ') ? [JSON.parse(chunk.slice(6))] : []);
    },
  };
}

test('chat maps the owned external plant ID and reports success after saving both messages', async () => {
  const fixture = routerFixture();
  const events = await fixture.chat();
  assert.equal(fixture.modelCalls, 1);
  assert.deepEqual(fixture.queries.find(({ table }) => table === 'plants').filters, [['user_id', userId]]);
  assert.equal(fixture.queries.find(({ table }) => table === 'conversations').value.plant_id, internalId);
  assert.deepEqual(fixture.queries.filter(({ table }) => table === 'messages').map(({ value }) => value.role), ['user', 'assistant']);
  assert.deepEqual(events.at(-1), { done: true, messageId: 'saved-message' });
});

for (const failedRole of ['user', 'assistant']) {
  test(`chat reports a ${failedRole} message save failure without a success event`, async () => {
    const fixture = routerFixture({ failedRole });
    const events = await fixture.chat();
    assert.equal(fixture.modelCalls, 1);
    assert.equal(events.some(({ done }) => done), false);
    assert.equal(typeof events.at(-1).error, 'string');
    if (failedRole === 'user') {
      assert.equal(fixture.queries.some(({ value }) => value?.role === 'assistant'), false);
    }
  });
}

for (const file of ['test.js', 'test-extra.js']) {
  test(`${file} consumes SSE comments and streamed JSON events`, async () => {
    let output = '';
    let fetchCalls = 0;
    const chunks = [
      ': connected\n\n',
      'data: {"t":"Fixture answer"}\n\n',
      'data: {"done":true,"messageId":"saved-message"}\n\n',
    ];
    const script = source(file);
    await vm.runInNewContext(`(async () => { ${script}\n })()`, {
      createClient: () => ({ auth: { async signInWithPassword() {
        return { data: { session: { access_token: 'fixture-token' } }, error: null };
      } } }),
      process: {
        env: {}, argv: ['node', file, ...(file === 'test-extra.js' ? ['image', 'fixture.jpg'] : ['hi'])],
        stdout: { write(value) { output += value; } },
        exit(code) { throw new Error(`Unexpected exit ${code}`); },
      },
      fs: { readFileSync: () => Buffer.from('fixture-image') }, path,
      TextDecoder,
      console: quietConsole,
      async fetch() {
        fetchCalls++;
        return { ok: true, body: { getReader: () => ({ async read() {
          return chunks.length ? { value: Buffer.from(chunks.shift()), done: false } : { done: true };
        } }) } };
      },
    });
    assert.equal(fetchCalls, 1);
    assert.equal(output, 'Fixture answer');
  });
}
