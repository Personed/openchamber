import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { act, useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { OpenCode } from '@opencode/client';
import { Window } from 'happy-dom';
// SAFETY: both methods exist at runtime in bun's jest; only the local
// bun:test types omit them.
const fakeTimers = jest as typeof jest & {
  runOnlyPendingTimers(): void;
  clearAllTimers(): void;
};

const dom = new Window({ url: 'http://localhost/' });
// One manual clock for the whole file. Frames only run when a test drains
// them, and window timers share the global clock that
// jest.useFakeTimers() drives, instead of happy-dom's real ones. A real
// frame or timer left over from an earlier step could otherwise fire
// mid-assertion and flip the data-unseen/withdrawn state under test.
const frames = new Map<number, (time: number) => void>();
let nextFrameId = 0;
const requestAnimationFrame = (run: (time: number) => void): number => {
  const id = ++nextFrameId;
  frames.set(id, run);
  return id;
};
const cancelAnimationFrame = (id: number): void => { frames.delete(id); };
Object.assign(globalThis, { window: dom, document: dom.document, HTMLElement: dom.HTMLElement, localStorage: dom.localStorage, Event: dom.Event, CustomEvent: dom.CustomEvent, fetch: () => new Promise(() => {}), MutationObserver: dom.MutationObserver, requestAnimationFrame, cancelAnimationFrame, IS_REACT_ACT_ENVIRONMENT: true });
Object.assign(dom, { requestAnimationFrame, cancelAnimationFrame });
const { KeepAlive } = await import('@/components/ui/KeepAlive');
const { useSessionUIStore } = await import('@/sync/session-ui-store');
const { isTranscriptCurrent, selectSession } = await import('@/sync/session-select');
const { SyncProvider } = await import('@/sync/sync-context');
const { RetainedTranscriptBox } = await import('./RetainedTranscriptBox');
const { ChatColumnActionsContext } = await import('../chatColumnSession');

const sdk = OpenCode.make({ baseUrl: 'http://box.test', fetch: () => new Promise<Response>(() => undefined) });
let host: HTMLDivElement;
let root: Root;

const hiddenInLayoutEffects: string[] = [];
const Transcript = ({ id }: { id: string }) => {
  useLayoutEffect(() => {
    for (const node of document.querySelectorAll<HTMLElement>('[data-session], [data-block]')) if (node.style.display === 'none') hiddenInLayoutEffects.push(node.dataset.session ?? `block ${node.dataset.block}`);
  }, []);
  const [block] = useState(() => document.createElement('div'));
  return <section data-session={id}><div ref={(node) => { node?.append(block); }} />{createPortal(<p data-block={id} />, block)}</section>;
};

const column = (sessionId: string | null) => act(async () => root.render(
  <SyncProvider sdk={sdk} directory="/project"><KeepAlive cacheKey={sessionId} capacity={4} retention={RetainedTranscriptBox}><Transcript id={sessionId ?? ''} /></KeepAlive></SyncProvider>,
));
const open = (currentSessionId: string | null) => act(async () => useSessionUIStore.setState({ currentSessionId }));
const press = (id: string) => act(async () => selectSession(id, '/project'));
const boxOf = (id: string) => host.querySelector<HTMLElement>(`[data-session="${id}"]`)?.parentElement;
const boxes = () => Object.fromEntries([...host.querySelectorAll<HTMLElement>('[data-session]')].map((section) => {
  const box = section.parentElement;
  return [section.dataset.session, { skipped: box?.style.getPropertyValue('clip-path') === 'inset(100%)', laidOut: section.style.display !== 'none' }];
}));
const SHOWN = { skipped: false, laidOut: true };
const SKIPPED = { skipped: true, laidOut: true };
const withdrawn = (id: string) => boxOf(id)?.getAttribute('aria-hidden') === 'true';
// Drain exactly the frames queued so far, as one paint, stamped with the
// same clock performance.now() reads. Frames those callbacks queue wait
// for the next drain.
const paintFrame = () => act(async () => {
  const pending = [...frames.values()];
  frames.clear();
  for (const run of pending) run(performance.now());
});
// MutationObserver callbacks are microtasks, so flush them inside act
// before asserting on a style the observer is meant to restore.
const settle = () => act(async () => { await Promise.resolve(); });

beforeEach(async () => {
  // Fake timers before anything mounts, so performance.now(), Date.now()
  // and every setTimeout, global and window alike, start in the same clock
  // domain; pass() is the only way time moves. Installing them mid-test
  // left startedAt/lastInputAt stamped on the real clock while
  // performance.now() restarted at zero.
  jest.useFakeTimers();
  // Point window timers at the fake ones just installed, so runNextTask
  // and friends cannot escape onto happy-dom's real clock.
  dom.setTimeout = globalThis.setTimeout;
  dom.clearTimeout = globalThis.clearTimeout;
  frames.clear();
  hiddenInLayoutEffects.length = 0;
  // Anchor reader-input state at fake time zero instead of whatever a
  // previous test left behind: the last input is now, from a pointer.
  dom.dispatchEvent(new dom.Event('pointerdown'));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await open('a');
  await column('a');
  await open('b');
  await column('b');
});
afterEach(async () => {
  await act(async () => root.unmount());
  frames.clear();
  // Let a pending press finish opening (its paint task or paint-wait
  // fallback) so press/preview state cannot leak into the next test, then
  // drop whatever timers remain instead of letting them fire for real.
  await act(async () => { fakeTimers.runOnlyPendingTimers(); });
  host.remove();
  await open(null);
  fakeTimers.clearAllTimers();
  jest.useRealTimers();
});

test('a transcript counts as unseen until the frame it is first painted in', async () => {
  const unseen = () => ({ a: boxOf('a')?.hasAttribute('data-unseen'), b: boxOf('b')?.hasAttribute('data-unseen') });
  expect(unseen()).toEqual({ a: true, b: false });
  await press('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  expect(unseen()).toEqual({ a: true, b: true });
  await paintFrame();
  expect(unseen()).toEqual({ a: false, b: true });
});

test('a hidden transcript is skipped as a whole and keeps its layout', async () => {
  await settle();
  expect(boxes()).toEqual({ a: SKIPPED, b: SHOWN });
  expect(host.querySelector<HTMLElement>('[data-block="a"]')?.style.display).toBe('');
});

test('the layout is kept before the chat that opens reads the page', async () => {
  await open('a');
  await column('a');
  expect(hiddenInLayoutEffects).toEqual([]);
});

test('a block hidden again by a later commit keeps its layout too', async () => {
  const block = host.querySelector<HTMLElement>('[data-block="a"]');
  await act(async () => block?.style.setProperty('display', 'none', 'important'));
  await settle();
  expect(block?.style.display).toBe('');
  block?.style.setProperty('display', 'none', 'important');
  await settle();
  expect(block?.style.display).toBe('');
  block?.style.setProperty('display', 'flex');
  await settle();
  expect(block?.style.display).toBe('flex');
});

test('a retained transcript shows with the highlight and stays while the column catches up', async () => {
  const kept = host.querySelector('[data-session="a"]');
  await press('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  await open('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  expect(host.querySelector('[data-session="a"]')?.closest('[data-previewed]')).not.toBeNull();
  await column('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  expect(host.querySelector('[data-session="a"]')).toBe(kept);
});

test('a session that is not retained leaves the previous transcript until its own is ready', async () => {
  await press('c');
  expect(boxes()).toEqual({ a: SKIPPED, b: SHOWN });
  await open('c');
  await column('c');
  expect(boxes()).toEqual({ a: SKIPPED, b: SKIPPED, c: SHOWN });
});

test('a column that shows no transcript keeps every one hidden', async () => {
  await column(null);
  await press('a');
  expect(boxes()).toEqual({ a: SKIPPED, b: SKIPPED });
});

test('what a transcript showed is forgotten with it, and a session without one leaves nothing behind', async () => {
  expect(isTranscriptCurrent('a')).toBe(true);
  await open('unretained');
  await open('b');
  expect(isTranscriptCurrent('unretained')).toBe(false);
  await act(async () => root.unmount());
  expect(isTranscriptCurrent('a')).toBe(false);
  root = createRoot(host);
});

const SIDE_COLUMN = { pinned: true, openSession: () => {}, openTimelineDialog: () => {}, focusInput: () => {} };

test('a side column keeps its own transcript when the main list shows another one it retains', async () => {
  const side = document.body.appendChild(document.createElement('div'));
  const sideRoot = createRoot(side);
  const showInSide = (id: string) => act(async () => sideRoot.render(
    <SyncProvider sdk={sdk} directory="/project"><ChatColumnActionsContext.Provider value={SIDE_COLUMN}><KeepAlive cacheKey={id} capacity={4} retention={RetainedTranscriptBox}><Transcript id={id} /></KeepAlive></ChatColumnActionsContext.Provider></SyncProvider>,
  ));
  const shownInSide = () => [...side.querySelectorAll<HTMLElement>('[data-session]')].filter((section) => section.parentElement?.style.getPropertyValue('clip-path') !== 'inset(100%)').map((section) => section.dataset.session);
  await showInSide('a');
  await showInSide('c');
  expect(shownInSide()).toEqual(['c']);
  await press('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  expect(shownInSide()).toEqual(['c']);
  await open('a');
  await column('a');
  expect(shownInSide()).toEqual(['c']);
  await act(async () => sideRoot.unmount());
  side.remove();
});

test('a session opened without a press shows together with its column', async () => {
  await open('a');
  expect(boxes()).toEqual({ a: SKIPPED, b: SHOWN });
  await column('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
});

// Advancing the fake timers also advances performance.now()/Date.now(),
// which the calm/deadline checks read, so they see the same elapsed time
// as the timers that wake them.
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const withdrawnChats = () => ({ a: withdrawn('a'), b: withdrawn('b') });

const busy = () => ({ a: boxOf('a')?.getAttribute('aria-busy') === 'true', b: boxOf('b')?.getAttribute('aria-busy') === 'true' });
const click = (detail: number) => act(async () => { dom.document.body.dispatchEvent(new dom.MouseEvent('click', { detail, bubbles: true })); });

test('a press with the pointer marks the chat it leaves as busy and touches the accessibility tree only after a long rest', async () => {
  await click(1);
  await open('a');
  await column('a');
  await pass(29_000);
  expect(withdrawnChats()).toEqual({ a: false, b: false });
  expect(busy()).toEqual({ a: false, b: true });
  await press('b');
  expect(busy()).toEqual({ a: true, b: false });
  await open('b');
  await column('b');
  await pass(33_000);
  expect(withdrawnChats()).toEqual({ a: true, b: false });
  await press('a');
  expect(boxes()).toEqual({ a: SHOWN, b: SKIPPED });
  expect(withdrawnChats()).toEqual({ a: true, b: false });
  await open('a');
  await column('a');
  await pass(3600);
  expect(withdrawnChats()).toEqual({ a: false, b: false });
});

test('a chat opened with the keyboard or by a screen reader is described at once and the other one is withdrawn', async () => {
  await click(0);
  await open('a');
  await column('a');
  expect(withdrawnChats()).toEqual({ a: false, b: true });
  await click(1);
  await open('b');
  await column('b');
  expect(withdrawnChats()).toEqual({ a: false, b: true });
  await act(async () => { boxOf('b')?.dispatchEvent(new Event('focusin', { bubbles: true })); });
  expect(withdrawnChats()).toEqual({ a: false, b: false });
});

test('a copy leaves out the hidden chats its selection spans, and they can be copied again when they return', async () => {
  const copy = () => act(async () => { document.dispatchEvent(new Event('copy')); });
  await copy();
  expect(boxOf('a')?.style.userSelect).toBe('');
  document.getSelection()?.selectAllChildren(document.body);
  await copy();
  expect({ a: boxOf('a')?.style.userSelect, b: boxOf('b')?.style.userSelect }).toEqual({ a: 'none', b: '' });
  await press('a');
  expect(boxOf('a')?.style.userSelect).toBe('');
});

test('a chat just left neither keeps nor takes focus', async () => {
  const field = (id: string) => boxOf(id)?.appendChild(Object.assign(document.createElement('button'), { id: `field-${id}` }));
  const inB = field('b');
  inB?.focus();
  expect(document.activeElement?.id).toBe('field-b');
  await press('a');
  expect(document.activeElement?.id).not.toBe('field-b');
  inB?.focus();
  expect(document.activeElement?.id).not.toBe('field-b');
  await open('a');
  await column('a');
  const inA = field('a');
  inA?.focus();
  expect(document.activeElement?.id).toBe('field-a');
});

test('Tab, select all and find do not reach a hidden chat, which is whole again when it returns', async () => {
  for (const [key, code, metaKey] of [['Tab', 'Tab', false], ['a', 'KeyA', true], ['f', 'KeyF', true]] as const) {
    await open('b');
    await column('b');
    expect(boxOf('a')?.inert ?? false).toBe(false);
    await act(async () => { dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key, code, metaKey })); });
    expect({ a: boxOf('a')?.inert, b: boxOf('b')?.inert ?? false }).toEqual({ a: true, b: false });
    await open('a');
    await column('a');
    expect(boxOf('a')?.inert ?? false).toBe(false);
  }
});
