// tests/assistantClient.test.js
//
// Covers the pure Shohoj Assistant client: transcript clamping to the Worker's
// contract, the guard order + HTTP→typed-error mapping of sendAssistantTurn,
// and the tab-aware starter prompts. All offline — fetch and the token getter
// are injected. Transcript persistence moved to js/core/assistantHistory.js and
// is covered by tests/assistantHistory.test.js (#543).
//
// Imports go through the shell's typed boundary (src/features/assistant/
// assistantClient.ts) on purpose: it is a re-export of the vanilla-JS
// implementation in js/core/assistantClient.js that the legacy bundle ships, so
// exercising it here proves both front-ends share one client (#533).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ASSISTANT_MAX_MESSAGES,
  ASSISTANT_MAX_MESSAGE_CHARS,
  clampTranscript,
  examplePromptsForTab,
  fetchAssistantAvailability,
  sendAssistantTurn,
} from '../src/features/assistant/assistantClient.ts';

const user = (content) => ({ role: 'user', content });
const reply = (content) => ({ role: 'assistant', content });

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('clampTranscript keeps a sane transcript as-is', () => {
  const t = [user('a'), reply('b'), user('c')];
  assert.deepEqual(clampTranscript(t), t);
});

test('clampTranscript drops empties, oversize, and foreign roles', () => {
  const t = [
    { role: 'system', content: 'evil' },
    user('   '),
    user('x'.repeat(4001)),
    user('ok'),
  ];
  assert.deepEqual(clampTranscript(t), [user('ok')]);
});

test('clampTranscript trims to the last 20 and re-anchors on a user turn', () => {
  const long = [];
  for (let i = 0; i < 15; i++) {
    long.push(user(`q${i}`), reply(`a${i}`));
  }
  long.push(user('final'));
  const clamped = clampTranscript(long);
  assert.ok(clamped.length <= ASSISTANT_MAX_MESSAGES);
  assert.equal(clamped[0].role, 'user');
  assert.equal(clamped[clamped.length - 1].content, 'final');
});

// ── Signed turns (#1042) ──────────────────────────────────────────────────────
// The Worker only replays assistant turns it signed itself. The client's whole
// job is to carry the signature beside the reply and hand it back untouched.

const SIG = 'v1.' + 'A'.repeat(43);

test('clampTranscript keeps an assistant turn\'s signature exactly, and nothing else extra', () => {
  const clamped = clampTranscript([
    { role: 'user', content: 'q', signature: SIG, note: 'x' },
    { role: 'assistant', content: 'a', signature: SIG, extra: 'dropped' },
    { role: 'assistant', content: 'b', signature: 42 },
    user('next'),
  ]);
  assert.deepEqual(clamped, [
    user('q'),
    { role: 'assistant', content: 'a', signature: SIG },
    reply('b'),
    user('next'),
  ]);
});

test('sendAssistantTurn: the reply\'s signature is returned, and sent back next turn', async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse({ reply: 'Your CGPA is 3.50.', signature: SIG });
  };
  const opts = { workerUrl: 'https://worker.example', getToken: async () => 'id-token', fetchImpl };
  const first = await sendAssistantTurn([user('cgpa?')], opts);
  assert.equal(first.ok, true);
  assert.equal(first.signature, SIG);

  // What the panels store: the reply with its signature beside it.
  const history = [user('cgpa?'), { role: 'assistant', content: first.reply, signature: first.signature }];
  await sendAssistantTurn([...history, user('and if I get a 4.0?')], opts);
  assert.deepEqual(bodies[1].messages[1], {
    role: 'assistant',
    content: 'Your CGPA is 3.50.',
    signature: SIG,
  });
});

test('the transcript limits match the Worker\'s, so a stored chat is never a 400', async () => {
  const { readFile } = await import('node:fs/promises');
  const worker = await readFile(new URL('../worker/assistant.js', import.meta.url), 'utf8');
  assert.equal(Number(/const MAX_MESSAGES = (\d+);/.exec(worker)?.[1]), ASSISTANT_MAX_MESSAGES);
  assert.equal(Number(/const MAX_MESSAGE_CHARS = (\d+);/.exec(worker)?.[1]), ASSISTANT_MAX_MESSAGE_CHARS);
});

test('sendAssistantTurn: missing worker URL fails before token or network', async () => {
  const result = await sendAssistantTurn([user('hi')], {
    workerUrl: null,
    getToken: async () => { throw new Error('must not be called'); },
    fetchImpl: () => { throw new Error('must not be called'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unconfigured');
});

test('sendAssistantTurn: missing token fails before any network call', async () => {
  const result = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => null,
    fetchImpl: () => { throw new Error('must not be called'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unauthenticated');
});

test('sendAssistantTurn: posts the clamped transcript with the bearer token', async () => {
  const calls = [];
  const result = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example/',
    getToken: async () => 'id-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse({ reply: 'Hello!' });
    },
  });
  assert.deepEqual(result, { ok: true, reply: 'Hello!', signature: null, quota: null });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://worker.example/api/assistant');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer id-token');
  assert.deepEqual(JSON.parse(calls[0].init.body), { messages: [user('hi')] });
});

test('sendAssistantTurn maps HTTP failures to typed codes', async () => {
  const codeFor = async (status) => {
    const result = await sendAssistantTurn([user('hi')], {
      workerUrl: 'https://worker.example',
      getToken: async () => 'id-token',
      fetchImpl: async () => jsonResponse({ error: 'x' }, status),
    });
    assert.equal(result.ok, false);
    return result.code;
  };
  assert.equal(await codeFor(401), 'unauthenticated');
  assert.equal(await codeFor(429), 'rate-limited');
  assert.equal(await codeFor(400), 'invalid');
  assert.equal(await codeFor(503), 'unavailable');
  assert.equal(await codeFor(500), 'unavailable');
});

test('sendAssistantTurn: a successful turn carries the quota forward', async () => {
  const result = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async () =>
      jsonResponse({ reply: 'Hello!', quota: { remaining: 5, limit: 40, resetsAt: '2026-09-24T00:00:00.000Z' } }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.quota, { remaining: 5, limit: 40, resetsAt: '2026-09-24T00:00:00.000Z' });
});

test('sendAssistantTurn: a 429 distinguishes the daily quota from the burst limiter', async () => {
  const quotaExhausted = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async () =>
      jsonResponse({ error: 'assistant_daily_quota_exhausted', resetsAt: '2026-09-24T00:00:00.000Z' }, 429),
  });
  assert.equal(quotaExhausted.ok, false);
  assert.equal(quotaExhausted.code, 'quota-exhausted');
  assert.equal(quotaExhausted.resetsAt, '2026-09-24T00:00:00.000Z');

  const burstLimited = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async () => jsonResponse({ error: 'Too many requests' }, 429),
  });
  assert.equal(burstLimited.ok, false);
  assert.equal(burstLimited.code, 'rate-limited');
});

test('sendAssistantTurn: network failure and malformed success map to unavailable', async () => {
  const network = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async () => { throw new TypeError('network down'); },
  });
  assert.equal(network.ok, false);
  assert.equal(network.code, 'unavailable');

  const malformed = await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async () => jsonResponse({ nope: true }),
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'unavailable');
});

// ── Readiness probe (#455) ──────────────────────────────────────────────────
// The Assistant drawer shipped while ANTHROPIC_API_KEY was unset, so the
// feature was visibly offered and failed on every turn. fetchAssistantAvailability
// is what lets the launcher refuse to advertise a backend that cannot answer.

test('fetchAssistantAvailability reports ready when the Worker says configured', async () => {
  const availability = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => jsonResponse({ capabilities: { assistant: true } }),
  });
  assert.equal(availability, 'ready');
});

test('fetchAssistantAvailability reports unconfigured when the Worker says so', async () => {
  const availability = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => jsonResponse({ capabilities: { assistant: false } }),
  });
  assert.equal(availability, 'unconfigured');
});

test('fetchAssistantAvailability probes /ready without a token', async () => {
  let seenUrl = '';
  let seenAuth = null;
  await fetchAssistantAvailability({
    workerUrl: 'https://worker.example/',
    fetchImpl: async (url, init) => {
      seenUrl = String(url);
      seenAuth = new Headers(init?.headers).get('Authorization');
      return jsonResponse({ capabilities: { assistant: true } });
    },
  });
  // Trailing slash on the base URL must not produce a double slash.
  assert.equal(seenUrl, 'https://worker.example/ready');
  assert.equal(seenAuth, null, 'readiness is not user-specific — no token is sent');
});

test('fetchAssistantAvailability is unknown when the probe itself fails', async () => {
  const network = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => { throw new TypeError('network down'); },
  });
  assert.equal(network, 'unknown');

  const server = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => jsonResponse({ error: 'boom' }, 500),
  });
  assert.equal(server, 'unknown');

  // A 200 with an unexpected shape must not be read as "ready".
  const malformed = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => jsonResponse({ capabilities: {} }),
  });
  assert.equal(malformed, 'unknown');

  const notJson = await fetchAssistantAvailability({
    workerUrl: 'https://worker.example',
    fetchImpl: async () => new Response('nope', { status: 200 }),
  });
  assert.equal(notJson, 'unknown');
});

test('fetchAssistantAvailability is unconfigured with no worker URL', async () => {
  const availability = await fetchAssistantAvailability({
    workerUrl: null,
    fetchImpl: async () => { throw new Error('must not be called'); },
  });
  assert.equal(availability, 'unconfigured');
});

// ── Starter prompts (#533) ────────────────────────────────────────────────────

test('examplePromptsForTab offers three prompts for any tab, seat-first on Seats', () => {
  const seats = examplePromptsForTab('seats');
  assert.equal(seats.length, 3);
  assert.match(seats[0], /seats/i);

  const rooms = examplePromptsForTab('freerooms');
  assert.equal(rooms.length, 3);
  assert.match(rooms[0], /free/i);

  const fallback = examplePromptsForTab('calculator');
  assert.equal(fallback.length, 3);
  // Unknown/absent tabs fall back to the general set rather than throwing.
  assert.deepEqual(examplePromptsForTab(undefined), fallback);
  assert.deepEqual(examplePromptsForTab('not-a-tab'), fallback);
});

// ── Streaming (#924) ──────────────────────────────────────────────────────────

// The Worker's event stream, cut into small chunks that split frames, lines
// and multi-byte characters — the reader must not care where TCP did.
function sseResponse(events, { chunkSize = 5 } = {}) {
  const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

const streamTurn = (response, seen = []) =>
  sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    onPartialReply: (text) => seen.push(text),
    fetchImpl: async (url, init) => {
      seen.request = JSON.parse(init.body);
      return response;
    },
  });

test('streaming: the answer so far is handed over whole, then the final reply wins', async () => {
  const seen = [];
  const quota = { remaining: 39, limit: 40, resetsAt: '2026-10-19T00:00:00.000Z' };
  const result = await streamTurn(
    sseResponse([
      ['delta', { text: 'Your CGPA ' }],
      ['delta', { text: 'is ৩.৫০' }],
      ['done', { reply: 'Your CGPA is 3.50.', quota }],
    ], { chunkSize: 3 }),
    seen,
  );
  assert.equal(seen.request.stream, true, 'the Worker is asked to stream');
  assert.deepEqual([...seen], ['Your CGPA ', 'Your CGPA is ৩.৫০']);
  assert.deepEqual(result, { ok: true, reply: 'Your CGPA is 3.50.', signature: null, quota });
});

// Firefox 88–104 and Safari 14.0 have no TextDecoderStream (Codex review on
// #926). The reader must not need it.
test('streaming: works where TextDecoderStream does not exist', async () => {
  const original = globalThis.TextDecoderStream;
  globalThis.TextDecoderStream = undefined;
  try {
    const seen = [];
    const result = await streamTurn(
      sseResponse([['delta', { text: 'ধন্যবাদ' }], ['done', { reply: 'ধন্যবাদ', quota: null }]], { chunkSize: 1 }),
      seen,
    );
    assert.deepEqual(result, { ok: true, reply: 'ধন্যবাদ', signature: null, quota: null });
    assert.deepEqual([...seen], ['ধন্যবাদ'], 'one-byte chunks reassembled into whole characters');
  } finally {
    globalThis.TextDecoderStream = original;
  }
});

test('streaming: a reset hands over the empty string', async () => {
  const seen = [];
  await streamTurn(
    sseResponse([
      ['delta', { text: 'Let me check.' }],
      ['reset', {}],
      ['delta', { text: 'Not yet.' }],
      ['done', { reply: 'Not yet.', quota: null }],
    ]),
    seen,
  );
  assert.deepEqual([...seen], ['Let me check.', '', 'Not yet.']);
});

test('streaming: an error event, or a stream cut before done, is unavailable and clears', async () => {
  for (const events of [
    [['delta', { text: 'Half' }], ['error', { error: 'assistant_unavailable' }]],
    [['delta', { text: 'Half an answ' }]],
  ]) {
    const seen = [];
    const result = await streamTurn(sseResponse(events), seen);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'unavailable');
    assert.equal(seen.at(-1), '', 'what was shown is not kept');
  }
});

test('streaming: a Worker that answers JSON is handled as before', async () => {
  const seen = [];
  const result = await streamTurn(jsonResponse({ reply: 'Hello!', quota: null }), seen);
  assert.deepEqual(result, { ok: true, reply: 'Hello!', signature: null, quota: null });
  assert.deepEqual([...seen], [], 'no partial text without a stream');
});

test('streaming: done\'s signature is returned with the reply', async () => {
  const result = await streamTurn(sseResponse([['done', { reply: 'Hi.', signature: SIG, quota: null }]]));
  assert.deepEqual(result, { ok: true, reply: 'Hi.', signature: SIG, quota: null });
});

test('streaming: without onPartialReply the request carries no stream flag', async () => {
  let body;
  await sendAssistantTurn([user('hi')], {
    workerUrl: 'https://worker.example',
    getToken: async () => 'id-token',
    fetchImpl: async (url, init) => {
      body = JSON.parse(init.body);
      return jsonResponse({ reply: 'Hello!' });
    },
  });
  assert.deepEqual(body, { messages: [user('hi')] });
});
