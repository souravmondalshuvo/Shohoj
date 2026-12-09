// src/features/assistant/AssistantDrawer.tsx
//
// Shohoj Assistant (#435): a floating launcher pill + right-side chat drawer,
// available on every shell route. Signed-in students ask natural-language
// questions about their own data; the Worker (POST /api/assistant) runs the
// uid-scoped Claude tool loop and returns one reply per turn.
//
// The transcript persists on this DEVICE and nowhere else (#543): an IndexedDB
// record, uid-stamped, deleted by the drawer's own "Clear chat" control. That
// was a deliberate privacy choice over storing it under users/{uid}, which
// would sync across devices at the cost of v1's promise that chats never leave
// the browser. No streaming: one request, one reply, with loading / error /
// empty states per the design brief. The reply's markdown is rendered by the
// shared js/core/assistantFormat parser, not printed as punctuation (#730).
//
// The launcher renders only when the shell is cloud-capable (papersWorkerUrl
// configured), the student is signed in — the endpoint needs their token, so an
// anonymous FAB would only lead to a dead end — and their campus has the
// `assistant` feature, which the Worker enforces as well.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  ASSISTANT_MORPH_CLOSE_MS,
  morphPanel,
  type AssistantMorphRect,
} from '../../../js/core/assistantMorph.js';
import {
  clearStoredHistory,
  loadStoredHistory,
  saveStoredHistory,
} from '../../../js/core/assistantHistory.js';
import { parseAssistantReply, type AssistantSpan } from '../../../js/core/assistantFormat.js';
import { useAuth, useIdToken, useUniversity } from '../../app/providers/AuthProvider';
import { hasFeature } from '../../core/university';
import {
  examplePromptsForTab,
  fetchAssistantAvailability,
  sendAssistantTurn,
  type AssistantAvailability,
  type AssistantMessage,
} from './assistantClient.ts';

// One list, shared with the legacy drawer. It used to be a second hardcoded
// copy here, which drifted the moment the prompts changed for #543 — and a
// starter chip that offers something the other front-end doesn't is a small lie
// about what the assistant can do.
const EXAMPLE_PROMPTS: readonly string[] = examplePromptsForTab(null);

// The Routine Builder's picks, which the routine tool answers from. They live
// only in this browser — the snapshot the Worker reads carries semesters, never
// these — so they travel with the turn. Same key RoutineRoute persists to.
const ROUTINE_PICKS_KEY = 'shohoj_routine_picks_v1';

function readRoutinePicks(): { picks: Record<string, number | null> } | null {
  try {
    const raw = localStorage.getItem(ROUTINE_PICKS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { picks?: unknown };
    return parsed && typeof parsed.picks === 'object' && parsed.picks !== null
      ? { picks: parsed.picks as Record<string, number | null> }
      : null;
  } catch {
    // Unreadable storage or junk from an older build: the routine tool reports
    // "nothing picked" rather than the turn failing.
    return null;
  }
}

/** Safety net for the closing morph — see the effect below. */
const EXIT_FALLBACK_MS = ASSISTANT_MORPH_CLOSE_MS + 400;

/**
 * Where the panel is in the pill→panel→pill cycle.
 *
 * `opening` and `closing` are the two morphs; the launcher stays mounted
 * through both of them, because the pill is one end of the shape being
 * animated and it has to be measurable and on screen.
 */
type AssistantPhase = 'idle' | 'opening' | 'open' | 'closing';

interface AssistantDrawerProps {
  readonly workerUrl: string | null | undefined;
  readonly phase: AssistantPhase;
  /** The launcher's rect, measured while it was still visible. */
  readonly pillRect: AssistantMorphRect | null;
  readonly onClose: () => void;
  readonly onOpened: () => void;
  readonly onClosed: () => void;
}

/**
 * One reply, with the model's markdown rendered rather than printed (#730).
 *
 * The parse is shared with the legacy front-end so both panels format a reply
 * the same way; only the mapping to elements differs. JSX means the text is
 * escaped by React on the way in — model output never becomes markup.
 */
function ReplyBody({ text }: { readonly text: string }) {
  const spans = (items: readonly AssistantSpan[]) =>
    items.map((span, i) =>
      span.bold ? <strong key={i}>{span.text}</strong> : <span key={i}>{span.text}</span>,
    );

  return (
    <>
      {parseAssistantReply(text).map((block, i) =>
        block.type === 'p' ? (
          <p key={i}>{spans(block.spans)}</p>
        ) : block.type === 'ol' ? (
          <ol key={i}>
            {block.items.map((item, j) => (
              <li key={j}>{spans(item)}</li>
            ))}
          </ol>
        ) : (
          <ul key={i}>
            {block.items.map((item, j) => (
              <li key={j}>{spans(item)}</li>
            ))}
          </ul>
        ),
      )}
    </>
  );
}

function AssistantDrawer({
  workerUrl,
  phase,
  pillRect,
  onClose,
  onOpened,
  onClosed,
}: AssistantDrawerProps) {
  const getIdToken = useIdToken();
  const { uid } = useAuth();
  const [transcript, setTranscript] = useState<readonly AssistantMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState(false);
  // The answer so far while a turn streams (#924); '' until the first word.
  // Twin of _partial in js/ui/assistantFab.js — change both.
  const [partial, setPartial] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The Worker's daily allowance for this student (#746), last known from a
  // turn's response. Null until the first turn — the drawer opens with no
  // pre-emptive count, since GET /ready is unauthenticated and cannot carry
  // one. resetsAt is nullable here (unlike AssistantQuota's) because the
  // exhausted-by-error case below may not have one. Twin of the state in
  // js/ui/assistantFab.js — change both.
  const [quota, setQuota] = useState<{
    readonly remaining: number;
    readonly limit: number;
    readonly resetsAt: string | null;
  } | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  // This drawer is keyed by uid. A generation additionally invalidates work
  // after Clear chat, including requests still waiting for an ID token.
  const generationRef = useRef(0);
  const activeRef = useRef(true);
  const pendingRef = useRef(false);

  useLayoutEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Hydrate the device-local history on open. IndexedDB is async, so the panel
  // opens empty and fills in; the guard stops a late read landing on top of a
  // question the student has already started asking, or on another student's
  // session after a sign-out.
  useEffect(() => {
    if (!uid) return;
    let live = true;
    const generation = generationRef.current;
    void loadStoredHistory(uid).then((stored: readonly AssistantMessage[]) => {
      if (!live || generation !== generationRef.current || stored.length === 0) return;
      setTranscript((current) => (current.length === 0 ? stored : current));
    });
    return () => {
      live = false;
    };
  }, [uid]);

  // Persist as turns land. Fire and forget: the store never throws, and a
  // browser without IndexedDB (private mode) simply does not persist.
  useEffect(() => {
    if (!uid || transcript.length === 0) return;
    void saveStoredHistory(uid, transcript);
  }, [uid, transcript]);

  // Keep the newest message in view as turns land.
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [transcript, pending, partial]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // The opening morph: the panel is mounted at full size and clipped back to
  // the pill, and the clip grows. It runs once, on mount.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const morph = morphPanel(panel, pillRect, 'open');
    if (!morph) {
      // Reduced motion, or no Web Animations API: the panel simply appears.
      onOpened();
      return;
    }
    morph.finished.then(
      () => {
        morph.cancel();
        onOpened();
      },
      () => {},
    );
    return () => morph.cancel();
    // Mount-only by design: pillRect is captured at the click and never
    // changes for this panel, and onOpened is stable (useCallback below).
  }, []);

  // The closing morph, back down into the pill. The panel stays mounted until
  // it finishes; the timer is the fallback for the cases where `finished`
  // never settles (a backgrounded tab pauses the animation), so the panel
  // can't get stuck open.
  useEffect(() => {
    if (phase !== 'closing') return;
    const panel = panelRef.current;
    const morph = panel ? morphPanel(panel, pillRect, 'close') : null;
    if (!morph) {
      onClosed();
      return;
    }
    morph.finished.then(onClosed, onClosed);
    const timer = window.setTimeout(onClosed, EXIT_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [phase, pillRect, onClosed]);

  const ask = async (question: string) => {
    const content = question.trim();
    if (!content || pendingRef.current || !activeRef.current || !uid) return;
    const generation = ++generationRef.current;
    const isCurrent = () => activeRef.current && generationRef.current === generation;
    pendingRef.current = true;
    const next = [...transcript, { role: 'user', content } as AssistantMessage];
    setTranscript(next);
    setDraft('');
    setError(null);
    setPending(true);
    try {
      const result = await sendAssistantTurn(next, {
        workerUrl,
        getToken: async () => {
          if (!isCurrent()) return null;
          const token = await getIdToken();
          return isCurrent() ? token : null;
        },
        routine: readRoutinePicks(),
        onPartialReply: (text) => {
          if (isCurrent()) setPartial(text);
        },
      });
      if (!isCurrent()) return;
      if (result.ok) {
        // The signature rides with the reply, untouched, so the Worker will
        // trust this turn as history next time (#1042). Twin of assistantFab.js.
        setTranscript([
          ...next,
          result.signature
            ? { role: 'assistant', content: result.reply, signature: result.signature }
            : { role: 'assistant', content: result.reply },
        ]);
        if (result.quota) setQuota(result.quota);
      } else {
        setError(result.error);
        if (result.code === 'quota-exhausted') {
          setQuota((current) => ({
            remaining: 0,
            limit: current?.limit ?? 0,
            resetsAt: result.resetsAt ?? null,
          }));
        }
      }
    } finally {
      if (isCurrent()) {
        pendingRef.current = false;
        setPending(false);
        setPartial('');
      }
    }
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    void ask(draft);
  };

  return (
    <aside
      ref={panelRef}
      className={
        phase === 'closing'
          ? 'assistant-drawer assistant-drawer--closing'
          : phase === 'opening'
            ? 'assistant-drawer assistant-drawer--morphing'
            : 'assistant-drawer'
      }
      role="dialog"
      aria-label="Shohoj Assistant"
      aria-modal="false"
    >
      <header className="assistant-drawer-header">
        <h2 className="assistant-drawer-title">Shohoj Assistant</h2>
        <button
          type="button"
          className="assistant-drawer-clear"
          onClick={() => {
            generationRef.current += 1;
            pendingRef.current = false;
            setPending(false);
            setPartial('');
            setDraft('');
            setTranscript([]);
            setError(null);
            void clearStoredHistory();
            inputRef.current?.focus();
          }}
          aria-label="Clear chat history"
        >
          Clear chat
        </button>
        <button
          type="button"
          className="assistant-drawer-close"
          onClick={onClose}
          aria-label="Close assistant"
        >
          ✕
        </button>
      </header>
      {/* Twin of DRAWER_NOTE in js/ui/assistantFab.js — change both. */}
      <p className="assistant-drawer-note">
        Answers use your own saved data and Shohoj’s faculty ratings. Chats stay on this device —
        nothing is uploaded, and “Clear chat” deletes them.
      </p>

      {/* Busy only while an answer streams: a screen reader then waits for the
          finished reply instead of reading every fragment as it lands, and
          "Thinking…" before the first word is still announced. */}
      <div
        className="assistant-log"
        ref={logRef}
        aria-live="polite"
        aria-busy={pending && partial ? true : undefined}
      >
        {transcript.length === 0 && (
          <div className="assistant-empty">
            <p>
              Ask about your CGPA goals, your routine, degree progress, prerequisites, seats, free
              rooms, or faculty ratings. Try one:
            </p>
            {EXAMPLE_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="assistant-example"
                onClick={() => void ask(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        )}
        {transcript.map((message, index) =>
          message.role === 'user' ? (
            <div
              // Stateless append-only transcript: index identity is stable.
              key={index}
              className="assistant-bubble assistant-bubble--user"
            >
              {/* Shown exactly as typed: the student's newlines are theirs,
                  and there is no markdown in their own message to render. */}
              {message.content}
            </div>
          ) : (
            <div
              key={index}
              className="assistant-bubble assistant-bubble--reply assistant-bubble--rich"
            >
              <ReplyBody text={message.content} />
            </div>
          ),
        )}
        {pending && partial && (
          <div className="assistant-bubble assistant-bubble--reply assistant-bubble--rich assistant-bubble--streaming">
            <ReplyBody text={partial} />
          </div>
        )}
        {pending && !partial && (
          <div className="assistant-bubble assistant-bubble--reply assistant-bubble--pending">
            {/* Motion, not a static word: several seconds of unchanging text
                reads as a frozen panel. The word stays for screen readers,
                which cannot see a pulse. */}
            <span className="assistant-sr-only">Thinking…</span>
            <span className="assistant-typing" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {error && (
          <div className="assistant-error" role="alert">
            {error}
          </div>
        )}
      </div>

      <form className="assistant-composer" onSubmit={submit}>
        <textarea
          ref={inputRef}
          className="assistant-input"
          value={draft}
          rows={2}
          maxLength={4000}
          placeholder="Ask about your courses…"
          aria-label="Message the assistant"
          disabled={pending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void ask(draft);
            }
          }}
        />
        <button
          type="submit"
          className="assistant-send"
          disabled={pending || (quota != null && quota.remaining <= 0) || !draft.trim()}
        >
          {pending ? '…' : 'Send'}
        </button>
      </form>
      {/* A heads-up once the allowance is running low, and the reason Send is
          disabled once it hits zero — otherwise a greyed-out button with no
          explanation reads as broken, not as "come back tomorrow". */}
      {quota != null && quota.remaining <= 5 && (
        <p className="assistant-quota-hint">
          {quota.remaining <= 0
            ? "You've used today's free messages. More open up tomorrow."
            : `${quota.remaining} free message${quota.remaining === 1 ? '' : 's'} left today.`}
        </p>
      )}
    </aside>
  );
}

export interface AssistantLauncherProps {
  readonly workerUrl: string | null | undefined;
}

/**
 * Floating launcher + drawer.
 *
 * Renders nothing unless ALL of these hold:
 *   - the shell is cloud-capable (papersWorkerUrl configured),
 *   - the student is signed in (the endpoint needs their token),
 *   - their campus has the `assistant` feature — it is built on BRACU's rules
 *     and data, and would give anyone else another university's CGPA and
 *     prerequisites as their own; the Worker refuses them too — and
 *   - the Worker reports the Assistant's backend dependency as configured.
 *
 * That last check is #455: the drawer shipped while ANTHROPIC_API_KEY was
 * unset, so the feature was visibly present and failed on every single turn.
 * A launcher we cannot stand behind is worse than no launcher, so the probe
 * must affirmatively say "ready" before the entry point appears — an
 * inconclusive probe keeps it hidden.
 */
export function AssistantLauncher({ workerUrl }: AssistantLauncherProps) {
  const auth = useAuth();
  // Not a boolean: the pill and the panel are two ends of one shape, so both
  // are on screen during either morph, and only a fully open panel gets the
  // corner to itself.
  const [phase, setPhase] = useState<AssistantPhase>('idle');
  const fabRef = useRef<HTMLButtonElement>(null);
  const pillRectRef = useRef<AssistantMorphRect | null>(null);
  const [availability, setAvailability] = useState<AssistantAvailability>('unknown');

  // Stable identities: the drawer runs its morphs from effects keyed on these,
  // and a fresh closure on every render would start a second closing morph
  // partway through the first — visibly, from the wrong shape.
  const close = useCallback(() => setPhase('closing'), []);
  const opened = useCallback(
    () => setPhase((current) => (current === 'opening' ? 'open' : current)),
    [],
  );
  const closed = useCallback(() => setPhase('idle'), []);

  const signedIn = auth.status === 'authenticated';
  // A signed-in user with no campus is an admin on an outside address, who
  // has none that could lack the feature (and whom the Worker admits).
  const university = useUniversity();
  const offered = university === null || hasFeature(university, 'assistant');

  useEffect(() => {
    if (!workerUrl || !signedIn || !offered) return;
    const controller = new AbortController();
    let active = true;
    void fetchAssistantAvailability({ workerUrl, signal: controller.signal }).then((next) => {
      if (active) setAvailability(next);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [workerUrl, signedIn, offered]);

  if (!workerUrl || !signedIn || !offered) return null;
  if (availability !== 'ready') return null;

  return (
    <>
      {phase !== 'open' && (
        <button
          ref={fabRef}
          type="button"
          className={
            phase === 'opening'
              ? 'assistant-fab assistant-fab--morphing'
              : phase === 'closing'
                ? 'assistant-fab assistant-fab--returning'
                : 'assistant-fab'
          }
          // Hidden from assistive tech and from the tab order mid-morph: it is
          // scenery for those few hundred milliseconds, and the panel behind it
          // is the thing that now matters.
          aria-hidden={phase === 'idle' ? undefined : true}
          tabIndex={phase === 'idle' ? undefined : -1}
          onClick={() => {
            // Measured while the pill is still on screen — this rect is the
            // starting shape of the morph.
            pillRectRef.current = fabRef.current?.getBoundingClientRect() ?? null;
            setPhase('opening');
          }}
          aria-label="Open Shohoj Assistant"
        >
          <span aria-hidden="true">✦</span> Assistant
        </button>
      )}
      {phase !== 'idle' && (
        <AssistantDrawer
          key={auth.uid}
          workerUrl={workerUrl}
          phase={phase}
          pillRect={pillRectRef.current}
          onClose={close}
          onOpened={opened}
          onClosed={closed}
        />
      )}
    </>
  );
}
