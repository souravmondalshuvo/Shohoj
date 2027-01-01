// js/core/assistantClient.js
//
// Transport for the Shohoj Assistant Worker endpoint (#435, POST
// /api/assistant, worker/index.js handleAssistant). One stateless chat turn:
// the caller sends the visible transcript plus the new user message and gets a
// single reply string back.
//
// Authored here, in vanilla JS, because BOTH front-ends need it: the legacy
// bundle (build3.py flattens js/ into shohoj.html, which cannot load .ts) and
// the React shell, which imports it through js/core/assistantClient.d.ts —
// the same catalog.js / departments.js precedent. src/features/assistant/
// assistantClient.ts is a typed re-export of this file, so there is exactly ONE
// implementation of the Worker contract on the client side.
//
// Mirrors the Worker's transcript contract (≤20 messages, ≤4000 chars each,
// first and last must be user turns) so a payload built here is never rejected
// as malformed. Keep both numbers equal to MAX_MESSAGES / MAX_MESSAGE_CHARS in
// worker/assistant.js.
//
// Every reply comes back with a `signature` (#1042): the Worker's HMAC over
// this student's uid, the question and the exact reply text. It is opaque here
// — store it beside the reply and send it back untouched. An assistant turn
// without a valid one is dropped by the Worker before the model sees it, so a
// reply edited (or written) in the browser cannot steer the next answer. Config, token getter, and fetch are injected so the module is
// unit-testable offline (the reviewsWriteRepo pattern).

export const ASSISTANT_MAX_MESSAGES = 20;
export const ASSISTANT_MAX_MESSAGE_CHARS = 4000;

const ASSISTANT_UNAVAILABLE_MESSAGE =
  'The assistant is temporarily unavailable. Please try again in a bit.';

/**
 * Trim a transcript to what the Worker accepts: at most the last
 * ASSISTANT_MAX_MESSAGES entries, starting on a user turn (leading assistant
 * turns left over from the cut are dropped), each within the char limit.
 *
 * Entries come out as plain {role, content}, plus an assistant turn's
 * `signature` exactly as the Worker issued it — nothing else rides along.
 */
export function clampTranscript(messages) {
  const sane = (Array.isArray(messages) ? messages : [])
    .filter(
      m =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0 &&
        m.content.length <= ASSISTANT_MAX_MESSAGE_CHARS,
    )
    .map(m =>
      m.role === 'assistant' && typeof m.signature === 'string'
        ? { role: m.role, content: m.content, signature: m.signature }
        : { role: m.role, content: m.content },
    );
  let tail = sane.slice(-ASSISTANT_MAX_MESSAGES);
  while (tail.length > 0 && tail[0].role !== 'user') tail = tail.slice(1);
  return tail;
}

/**
 * Ask the Worker whether the Assistant's backend dependency is configured.
 *
 * Unauthenticated on purpose: readiness is not user-specific, so the probe can
 * run before/without a token and the endpoint exposes booleans only — never key
 * material. See `readinessReport()` in worker/index.js.
 *
 * Returns 'ready' | 'unconfigured' | 'unknown'. Callers treat 'unknown' the
 * same as 'unconfigured' when deciding whether to show an entry point. That is
 * the conservative direction: #455 was a live feature that looked available and
 * failed on every turn, and showing a button we cannot stand behind is worse
 * than briefly hiding one that works. The probe is cheap and re-runs on mount,
 * so a transient blip self-heals.
 */
export async function fetchAssistantAvailability(options) {
  const { workerUrl, fetchImpl = fetch, signal } = options || {};
  if (!workerUrl) return 'unconfigured';

  let res;
  try {
    res = await fetchImpl(`${String(workerUrl).replace(/\/$/, '')}/ready`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (_e) {
    return 'unknown';
  }
  if (!res.ok) return 'unknown';

  const body = await res.json().catch(() => null);
  const configured = body?.capabilities?.assistant;
  if (typeof configured !== 'boolean') return 'unknown';
  return configured ? 'ready' : 'unconfigured';
}

/**
 * Read a streamed turn (#924): server-sent events from the Worker, as
 *   delta {text}  reset {}  done {reply, signature?, quota}  error {error}
 *
 * `onPartialReply` is handed the WHOLE answer so far on every change — never a
 * fragment to append — so a panel can simply re-render it, and a reset is just
 * the empty string. What the turn resolves to is `done`'s reply, not this
 * reassembly: a lost or repeated fragment can cost a flicker, never a wrong
 * answer kept in the chat.
 */
async function readAssistantStream(res, onPartialReply) {
  let partial = '';
  let outcome = null;
  const handle = (event, data) => {
    if (event === 'delta' && typeof data?.text === 'string') {
      partial += data.text;
      onPartialReply(partial);
    } else if (event === 'reset') {
      partial = '';
      onPartialReply('');
    } else if (event === 'done') {
      outcome = data && typeof data.reply === 'string' && data.reply.trim() ? data : null;
      if (!outcome) outcome = { failed: true };
    } else if (event === 'error') {
      outcome = { failed: true };
    }
  };
  const readFrame = frame => {
    let event = 'message';
    const data = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(data.join('\n'));
    } catch (_e) {
      return;
    }
    handle(event, parsed);
  };

  try {
    // Bytes in, decoded here with TextDecoder's streaming mode rather than
    // TextDecoderStream: the README promises Firefox 88+ and Safari 14+, and
    // TextDecoderStream only arrived in Firefox 105 and Safari 14.1. `stream:
    // true` holds back a multi-byte character split across two chunks.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!outcome) {
      const { value, done } = await reader.read();
      const text = value ? decoder.decode(value, { stream: true }) : '';
      const tail = done ? decoder.decode() : '';
      if (text || tail) buffer = (buffer + text + tail).replace(/\r\n/g, '\n');
      let cut;
      while (!outcome && (cut = buffer.indexOf('\n\n')) !== -1) {
        readFrame(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 2);
      }
      if (done) {
        if (!outcome && buffer.trim()) readFrame(buffer);
        break;
      }
    }
    if (outcome) reader.cancel().catch(() => {});
  } catch (_e) {
    // A dropped connection mid-answer: whatever was shown is not an answer.
  }
  if (!outcome || outcome.failed) return null;
  return outcome;
}

/** The reply's signature, or null from a Worker that has no turn key (or predates #1042). */
function signatureOf(body) {
  return typeof body?.signature === 'string' && body.signature ? body.signature : null;
}

/**
 * POST one chat turn to the Worker; maps transport/HTTP failures to typed codes.
 *
 * Pass `onPartialReply` to have the answer streamed (#924): it is called with
 * the answer so far as the model writes it, and with '' when that text is to
 * be dropped. A Worker that does not stream simply answers with JSON, which is
 * handled exactly as before — so the option is safe against any deployment.
 */
export async function sendAssistantTurn(transcript, options) {
  const { workerUrl, getToken, fetchImpl = fetch, routine, onPartialReply } = options || {};
  const streaming = typeof onPartialReply === 'function';
  if (!workerUrl) {
    return {
      ok: false,
      code: 'unconfigured',
      error: 'The assistant is not configured on this build.',
    };
  }

  const messages = clampTranscript(transcript);
  if (messages.length === 0 || messages[messages.length - 1].role !== 'user') {
    return { ok: false, code: 'invalid', error: 'Type a question to ask the assistant.' };
  }

  let token;
  try {
    token = await getToken();
  } catch (_e) {
    token = null;
  }
  if (!token) {
    return { ok: false, code: 'unauthenticated', error: 'Sign in to use the assistant.' };
  }

  let res;
  try {
    res = await fetchImpl(`${String(workerUrl).replace(/\/$/, '')}/api/assistant`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      // The routine tool answers from the student's own picks, and those live
      // only in this browser — the cloud snapshot the Worker reads carries
      // semesters, never the Routine Builder's selections. So they travel with
      // the turn (#543). Omitted entirely when nothing is picked.
      body: JSON.stringify({
        messages,
        ...(routine ? { routine } : {}),
        ...(streaming ? { stream: true } : {}),
      }),
    });
  } catch (_e) {
    return { ok: false, code: 'unavailable', error: ASSISTANT_UNAVAILABLE_MESSAGE };
  }

  if (res.ok && streaming && (res.headers.get('content-type') || '').startsWith('text/event-stream')) {
    const outcome = await readAssistantStream(res, onPartialReply);
    if (outcome) {
      return {
        ok: true,
        reply: outcome.reply,
        signature: signatureOf(outcome),
        quota: outcome.quota ?? null,
      };
    }
    onPartialReply('');
    return { ok: false, code: 'unavailable', error: ASSISTANT_UNAVAILABLE_MESSAGE };
  }
  if (res.ok) {
    const body = await res.json().catch(() => null);
    if (body && typeof body.reply === 'string' && body.reply.trim()) {
      return { ok: true, reply: body.reply, signature: signatureOf(body), quota: body.quota ?? null };
    }
    return { ok: false, code: 'unavailable', error: ASSISTANT_UNAVAILABLE_MESSAGE };
  }
  if (res.status === 401) {
    return {
      ok: false,
      code: 'unauthenticated',
      error: 'Your session expired — sign in again to continue.',
    };
  }
  if (res.status === 429) {
    // Two different 429s share this status: the burst limiter (wait a
    // minute) and the daily quota (wait until tomorrow). The body's `error`
    // string is the only thing that tells them apart.
    const body = await res.json().catch(() => null);
    if (body?.error === 'assistant_daily_quota_exhausted') {
      return {
        ok: false,
        code: 'quota-exhausted',
        error: "You've used today's free messages. More open up tomorrow.",
        resetsAt: typeof body.resetsAt === 'string' ? body.resetsAt : null,
      };
    }
    return { ok: false, code: 'rate-limited', error: 'Slow down a little — try again in a minute.' };
  }
  if (res.status === 400) {
    return { ok: false, code: 'invalid', error: 'That message could not be sent. Try rephrasing it.' };
  }
  return { ok: false, code: 'unavailable', error: ASSISTANT_UNAVAILABLE_MESSAGE };
}

// ── Starter prompts ───────────────────────────────────────────────────────────
// The empty drawer offers three examples. Which three depends on where the
// student is: on the Seats/Routine tabs a seat question is the likely one, on
// the calculator a CGPA goal is. These are ordinary user messages — no Worker
// change is involved, only which text the chip sends.

const ASSISTANT_DEFAULT_PROMPTS = Object.freeze([
  'What GPA do I need to reach a 3.5 CGPA?',
  'How many credits until I graduate?',
  'Can I take CSE370 next semester?',
]);

const ASSISTANT_TAB_PROMPTS = Object.freeze({
  // Seats and routine are the two tabs where faculty initials and the ★ are on
  // screen, so that is where the rating question is worth offering (#579). The
  // prompt names a course rather than a person on purpose — a starter chip
  // should not put a particular teacher's name in front of every student.
  seats: Object.freeze([
    'Are there open seats in MAT216?',
    'Which sections of CSE370 still have room?',
    'Who teaches CSE221, and how are they rated?',
  ]),
  // The routine tool reads the student's own picks, so this tab is where
  // schedule questions are worth offering (#543).
  routine: Object.freeze([
    'When is my first class on Sunday?',
    'Do any of my picked courses clash?',
    'Who teaches CSE221, and how are they rated?',
  ]),
  planner: Object.freeze([
    'Can I take CSE370 next semester?',
    'What are the prerequisites for CSE470?',
    'What GPA do I need to reach a 3.5 CGPA?',
  ]),
  // The Free Rooms tab is where the room tool has something to say, and the
  // three chips ask it three different ways: a moment, a floor, a stretch
  // (#645).
  freerooms: Object.freeze([
    'Which rooms are free right now?',
    'Is there an empty room on the 9th floor?',
    'Where can I sit for the next hour?',
  ]),
  tracker: Object.freeze([
    'What GPA do I need to reach a 3.5 CGPA?',
    'How many credits until I graduate?',
    'What happens to my CGPA if I get a 3.7 next semester?',
  ]),
});

/** The three starter prompts for a calculator tab id; falls back to the defaults. */
export function examplePromptsForTab(tabId) {
  const key = typeof tabId === 'string' ? tabId : '';
  return ASSISTANT_TAB_PROMPTS[key] || ASSISTANT_DEFAULT_PROMPTS;
}
