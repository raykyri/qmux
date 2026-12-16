import assert from 'node:assert/strict';
import { test, after, afterEach } from 'node:test';
import { JSDOM } from 'jsdom';
import { act, createElement as h, useState } from 'react';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { PhysicalPosition } from '@tauri-apps/api/dpi';
import { composerFileDrops } from '../src/lib/composerFileDrop';
const dom = new JSDOM('<!doctype html><div id="root"></div><button id="outside">Outside</button>', { url: 'http://localhost', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'FileReader', 'File', 'Blob']) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: clearTimeout, ResizeObserver: class {
    observe() { }
    disconnect() { }
    unobserve() { }
  }
});
dom.window.HTMLElement.prototype.scrollTo = () => { };
dom.window.HTMLElement.prototype.scrollIntoView = () => { };
const { createRoot } = await import('react-dom/client');
const { ComposerDrafts } = await import('../src/lib/composerDrafts');
let composerDrafts: InstanceType<typeof ComposerDrafts>;
const { default: NativeInput } = await import('../src/components/NativeInput');
let root = createRoot(document.getElementById('root')!);
let drafts: Record<string, string>;
let selected = 'A';
let changeAgent: (id: string) => void;
let pending: Array<{
  command: string;
  args: any;
  resolve: (value: any) => void;
  reject?: (error: unknown) => void;
}> = [];
let flushers = new Set<() => void>();
let userInputs: string[] = [];
let queues: Record<string, any[]> = {};
let errors: string[] = [];
let lastMessageText: string | null = null;
let clipboardWrites: string[] = [];
let submittedTurns: string[] = [];
let remoteAgentIds = new Set<string>();
const registerFlusher = (fn: () => void) => { flushers.add(fn); return () => { flushers.delete(fn); }; };
function Harness() {
  const [id, setId] = useState('A');
  const [, redraw] = useState(0);
  const [pins, setPins] = useState<Record<string, boolean>>({});
  const [splits, setSplits] = useState<Record<string, boolean>>({});
  changeAgent = setId;
  selected = id;
  return h(NativeInput, {
    pane: {
      id: 'pane-' + id,
      remoteSession: remoteAgentIds.has(id)
        ? { remoteId: 'remote', tmuxServer: 'qmux', tmuxSession: id }
        : null,
    } as any,
    agent: { id, adapter: 'claude', status: id === 'uncertain' ? 'running' : 'idle',
      claudeActivity: id === 'uncertain' ? { quiet: true, waitingForCompletion: true, background: false } : undefined,
      sessionId: 'session-' + id } as any,
    agentMayBeBackgrounded: false, draft: drafts[id] ?? '', queuedTurns: queues[id] ?? [], waitTargets: [], queueSplit: splits[id] ?? false,
    onToggleQueueSplit: () => setSplits(current => ({ ...current, [id]: !current[id] })),
    requireCmdEnterToSend: false, pasteProtection: { confirmMultiLinePaste: true, confirmPasteOverChars: 250000 },
    stickyUserMessages: pins[id] ?? false,
    onToggleStickyUserMessages: () => setPins(current => ({ ...current, [id]: !current[id] })),
    hasTranscript: false, transcriptCopyPlainText: () => '', transcriptCopyJsonText: () => '', transcriptCopyHandoffText: () => null,
    transcriptCopyLastMessage: () => lastMessageText,
    onPublishTranscript() { }, composerPolicy: { readyStatuses: ['idle'], queueStatuses: ['idle'], steerStatuses: [], permissionActions: [] },
    shortcutLabelForPane: () => null,
    onQueueChange: (agentId, turns) => { queues[agentId] = turns; redraw(x => x + 1); },
    onQueueDropTargetChange() { }, onMoveQueuedTurn() { },
    composerDrafts, onDraftChange: (agentId, text) => { composerDrafts.set(agentId, text); drafts[agentId] = text; redraw(x => x + 1); }, registerDraftFlusher: registerFlusher,
    onWaitTargetHover() { }, onForkWithPrompt: () => new Promise(resolve => pending.push({ command: 'fork', args: { agentId: id }, resolve })),
    onTurnSubmitted(_id, text) { submittedTurns.push(text); }, onUserInput: id => userInputs.push(id), getQueueScroll: () => undefined, saveQueueScroll() { }, onError: message => { errors.push(message); },
  });
}
async function mount(initial: Record<string, string>, initialQueues: Record<string, any[]> = {}, remoteIds: string[] = []) {
  remoteAgentIds = new Set(remoteIds);
  composerDrafts = new ComposerDrafts();
  drafts = { ...initial };
  queues = initialQueues;
  pending = [];
  userInputs = [];
  clipboardWrites = [];
  submittedTurns = [];
  mockIPC((command, args) => {
    if (command === 'plugin:clipboard-manager|write_text') {
      clipboardWrites.push(args?.text ?? '');
      return null;
    }
    if (command === 'agent_send_next_queued_turn' || command === 'agent_submit_turn' || command === 'agent_remove_queued_turn' || command === 'save_pasted_image' || command === 'agent_queue_delivery_turn')
      return new Promise((resolve, reject) => pending.push({ command, args, resolve, reject }));
    if (command === 'prompt_library_list')
      return { prompts: [] };
    return [];
  });
  await act(() => root.render(h(Harness)));
}
function textarea() { return document.querySelector('textarea')!; }
async function type(text: string) {
  await act(() => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea(), text);
    textarea().dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(textarea().value, text);
}
function button(label: string) {
  const result = [...document.querySelectorAll('button')].find(b => b.textContent?.replace(/[↵⌘]/g, '').trim() === label || b.getAttribute('aria-label') === label || b.title === label);
  assert.ok(result, `Missing button ${label}: ${document.body.textContent}`);
  return result;
}
async function click(label: string) { await act(async () => { button(label).click(); await new Promise(r => setTimeout(r, 5)); }); }
async function switchTo(id: string) { await act(() => changeAgent(id)); }
async function finish(index = 0, result: any = { queuedTurns: [], sent: true }) {
  assert.ok(pending[index], `Missing request ${index}`);
  await act(async () => { pending[index].resolve(result); await new Promise(r => setTimeout(r, 5)); });
}
async function flush() {
  await act(() => {
    for (const fn of flushers)
      fn();
  });
}
afterEach(async () => { await act(() => root.unmount()); root = createRoot(document.getElementById('root')!); clearMocks(); });
after(async () => { await act(() => root.unmount()); dom.window.close(); });
test('send A resolves while B is visible: B unchanged, A cleared', async () => {
  await mount({ A: 'sent', B: 'other draft' });
  await click('Send');
  await switchTo('B');
  await finish();
  assert.equal(textarea().value, 'other draft');
  assert.equal(drafts.A, '');
  assert.equal(drafts.B, 'other draft');
});
test('send keeps additions while A remains visible', async () => {
  await mount({ A: 'sent', B: 'other draft' });
  await click('Send');
  await type('sent\nnext');
  await finish();
  await flush();
  assert.equal(textarea().value, 'next');
  assert.equal(drafts.A, 'next');
});
test('send keeps additions after A switches offscreen', async () => {
  await mount({ A: 'sent', B: 'other draft' });
  await click('Send');
  await type('sent\nnext');
  await switchTo('B');
  assert.equal(drafts.A, 'sent\nnext');
  await finish();
  assert.equal(drafts.A, 'next');
});
test('A and B submissions can overlap without clearing B busy state', async () => {
  await mount({ A: 'sent', B: 'other draft' });
  await click('Send');
  await switchTo('B');
  await click('Send');
  assert.equal(pending.length, 2);
  await finish(0);
  assert.equal(button('Queue').disabled, true);
  await switchTo('A');
  assert.equal(button('Queue').disabled, true);
  await type('another');
  assert.equal(button('Queue').disabled, false);
  await switchTo('B');
  assert.equal(button('Queue').disabled, true);
  await finish(1);
  assert.equal(textarea().value, '');
});
test('queued edit in A resolves to A store after switch', async () => {
  await mount({ A: '', B: 'other draft' }, { A: [{ id: 'q1', text: 'removed', createdAt: 0 }] });
  await click('Edit');
  await switchTo('B');
  await finish(0, { queuedTurns: [], removedTurn: 'removed' });
  await type('B new');
  await flush();
  assert.equal(drafts.A, 'removed');
  assert.equal(drafts.B, 'B new');
});
test('image paste in A stays in A when saving resolves after switch', async () => {
  await mount({ A: 'A draft', B: 'B draft' });
  await act(async () => {
    const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [new dom.window.File(['image'], 'image.png', { type: 'image/png' })] } });
    textarea().dispatchEvent(event);
    await new Promise(r => setTimeout(r, 30));
  });
  await switchTo('B');
  await finish(0, '/tmp/saved.png');
  await flush();
  assert.equal(textarea().value, 'B draft');
  assert.equal(drafts.B, 'B draft');
  assert.match(drafts.A, /Image/);
});
test('confirmed large paste still targets A after switching to B', async () => {
  await mount({ A: 'A draft', B: 'B draft' });
  await act(() => {
    const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [], getData: () => 'large\npaste' } });
    textarea().dispatchEvent(event);
  });
  await switchTo('B');
  await click('Paste');
  await flush();
  assert.equal(textarea().value, 'B draft');
  assert.equal(drafts.B, 'B draft');
  assert.match(drafts.A, /large/);
});
test('queued edit does not silently replace fresh draft typed while removal is pending', async () => {
  await mount({ A: '', B: 'B draft' }, { A: [{ id: 'q1', text: 'removed', createdAt: 0 }] });
  await click('Edit');
  await type('fresh text');
  await finish(0, { queuedTurns: [], removedTurn: 'removed' });
  await flush();
  assert.match(drafts.A, /fresh text/);
});
test('offscreen completion does not steal focus from outside composer', async () => {
  await mount({ A: 'sent', B: 'other draft' });
  await click('Send');
  await switchTo('B');
  await act(() => document.getElementById('outside')!.focus());
  await finish();
  assert.equal(document.activeElement?.id, 'outside');
});
test('fork completion keeps source edits when fork activates a different agent', async () => {
  await mount({ A: '/fork initial', B: 'fork draft' });
  await click('Fork now');
  assert.equal(pending[0]?.command, 'fork');
  await type('/fork initial\nnext');
  await switchTo('B');
  await finish(0, true);
  assert.equal(drafts.A, 'next');
  assert.equal(textarea().value, 'fork draft');
});
test('delivery queue completion keeps source edits after switching', async () => {
  await mount({ A: 'initial', B: 'B draft' });
  await click('Queue options');
  await click('Queue in new session');
  assert.equal(pending[0]?.command, 'agent_queue_delivery_turn');
  await type('initial\nnext');
  await switchTo('B');
  await finish();
  assert.equal(drafts.A, 'next');
  assert.equal(textarea().value, 'B draft');
});
async function remount() {
  await act(() => root.unmount());
  root = createRoot(document.getElementById('root')!);
  await act(() => root.render(h(Harness)));
}
test('completion reconciles the latest remounted revision, without stale debounce restoring prefix', async () => {
  await mount({ A: 'sent' });
  await click('Send');
  await type('sent\nfirst');
  await remount();
  assert.equal(textarea().value, 'sent\nfirst');
  await type('sent\nfirst\nsecond');
  await finish();
  await flush();
  assert.equal(textarea().value, 'first\nsecond');
  assert.equal(drafts.A, 'first\nsecond');
  await remount();
  assert.equal(textarea().value, 'first\nsecond');
});
test('remount shares pending submission guard and success clears persisted draft', async () => {
  await mount({ A: 'sent' });
  await click('Send');
  await remount();
  assert.equal(button('Queue').disabled, true);
  assert.equal(pending.length, 1);
  await finish();
  assert.equal(textarea().value, '');
  assert.equal(drafts.A, '');
});
test('identical newly typed draft remains after older successful submission', async () => {
  await mount({ A: 'sent' });
  await click('Send');
  await type('');
  await type('sent');
  await switchTo('B');
  await finish();
  assert.equal(drafts.A, 'sent');
  await switchTo('A');
  assert.equal(textarea().value, 'sent');
});
test('false fork result preserves draft and releases shared busy state', async () => {
  await mount({ A: '/fork sent' });
  await click('Fork now');
  await type('/fork edited');
  await remount();
  await finish(0, false);
  await flush();
  assert.equal(textarea().value, '/fork edited');
  assert.equal(button('Fork now').disabled, false);
});
test('queued recovery keeps both texts after removal across remount', async () => {
  await mount({ A: '' }, { A: [{ id: 'q1', text: 'recovered', createdAt: 0 }] });
  await click('Edit');
  await remount();
  await type('new draft');
  await finish(0, { queuedTurns: [], removedTurn: 'recovered' });
  await flush();
  assert.equal(textarea().value, 'new draft\n\nrecovered');
  assert.equal(drafts.A, 'new draft\n\nrecovered');
});
test('image paste appends to revised source instead of replacing stale selection', async () => {
  await mount({ A: 'initial', B: 'other' });
  await act(async () => {
    textarea().setSelectionRange(0, 7);
    const event = new dom.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [new dom.window.File(['image'], 'image.png', { type: 'image/png' })] } });
    textarea().dispatchEvent(event);
    await new Promise(r => setTimeout(r, 30));
  });
  await remount();
  await type('replaced');
  await finish(0, '/tmp/saved.png');
  await flush();
  assert.equal(textarea().value, 'replaced[Image: /tmp/saved.png]');
  assert.equal(drafts.A, textarea().value);
});
test('failed send after remount preserves replacement and releases busy for retry', async () => {
  await mount({ A: 'sent' });
  await click('Send');
  await remount();
  await type('new draft');
  await act(() => pending[0].reject!(new Error('delivery failed')));
  await flush();
  assert.equal(textarea().value, 'new draft');
  assert.equal(drafts.A, 'new draft');
  assert.equal(button('Send').disabled, false);
  assert.equal(errors.at(-1), 'delivery failed');
});

test('copy slash copies the last message, prefixes extra text, and clears without sending', async () => {
  lastMessageText = 'The last reply.';
  errors = [];
  await mount({ A: '/copy Keep this' }, { A: [{ id: 'q1', text: 'queued', createdAt: 0 }] });
  const copyButtons = [...document.querySelectorAll('button')].filter((button) => button.textContent?.replace(/[↵⌘]/g, '').trim() === 'Copy');
  assert.equal(copyButtons.length, 1);
  assert.equal((copyButtons[0] as HTMLButtonElement).disabled, false);
  await click('Copy');
  await flush();
  assert.deepEqual(clipboardWrites, ['Keep this\n\nThe last reply.']);
  assert.equal(textarea().value, '');
  assert.equal(drafts.A, '');
  assert.equal(pending.length, 0);
  assert.deepEqual(submittedTurns, []);
  assert.equal(queues.A.length, 1);
  assert.deepEqual(errors, []);
});

test('bare copy slash copies only the last message', async () => {
  lastMessageText = 'Just the message.';
  await mount({ A: '/copy' });
  await click('Copy');
  await flush();
  assert.deepEqual(clipboardWrites, ['Just the message.']);
  assert.equal(textarea().value, '');
});

test('copy slash keeps the draft when the transcript has no message', async () => {
  lastMessageText = null;
  errors = [];
  await mount({ A: '/copy Keep this' });
  await click('Copy');
  await flush();
  assert.deepEqual(clipboardWrites, []);
  assert.equal(textarea().value, '/copy Keep this');
  assert.equal(drafts.A, '/copy Keep this');
  assert.deepEqual(errors, ['This transcript has no message to copy yet.']);
  assert.equal(pending.length, 0);
});

test('file drop inserts at the selection, focuses the composer, and persists without sending', async () => {
  await mount({ A: 'Read this please', B: 'other draft' });
  await act(async () => {
    textarea().setSelectionRange(5, 9);
    document.getElementById('outside')!.focus();
    const position = new PhysicalPosition(10, 20);
    composerFileDrops.handle({ type: 'enter', paths: ['/tmp/report.pdf'], position }, 1, false, textarea);
  });
  assert.ok(document.querySelector('.is-file-drop-target'));
  await act(async () => {
    composerFileDrops.handle({ type: 'drop', paths: ['/tmp/report.pdf', '/tmp/chart.png'], position: new PhysicalPosition(10, 20) }, 1, false, textarea);
    await new Promise(r => setTimeout(r, 5));
  });
  const expected = 'Read [File: "/tmp/report.pdf"]\n[Image: /tmp/chart.png] please';
  assert.equal(textarea().value, expected);
  assert.equal(drafts.A, expected);
  assert.equal(document.activeElement, textarea());
  assert.equal(document.querySelector('.is-file-drop-target'), null);
  assert.deepEqual(userInputs, ['A']);
  assert.deepEqual(submittedTurns, []);
  assert.equal(pending.length, 0, 'dropping references does not read or upload file contents');
  await switchTo('B');
  assert.equal(textarea().value, 'other draft');
  await switchTo('A');
  assert.equal(textarea().value, expected);
});

test('dropping after changing agents uses the new composer and survives an in-flight send', async () => {
  await mount({ A: 'A draft', B: 'B draft' });
  await switchTo('B');
  await click('Send');
  await act(() => {
    textarea().setSelectionRange(textarea().value.length, textarea().value.length);
    composerFileDrops.handle({ type: 'drop', paths: ['/tmp/large.zip'], position: new PhysicalPosition(0, 0) }, 1, false, textarea);
  });
  assert.equal(drafts.A, 'A draft');
  assert.equal(drafts.B, 'B draft\n[File: "/tmp/large.zip"]');
  await finish();
  assert.equal(textarea().value, '[File: "/tmp/large.zip"]');
  assert.equal(drafts.B, textarea().value);
});

test('remote composers reject file drops and clear the local drop highlight on switching', async () => {
  await mount({ A: 'local draft', B: 'remote draft' }, {}, ['B']);
  const position = new PhysicalPosition(10, 20);
  await act(() => {
    composerFileDrops.handle({ type: 'enter', paths: ['/tmp/local.pdf'], position }, 1, false, textarea);
  });
  assert.ok(document.querySelector('.is-file-drop-target'));
  await switchTo('B');
  assert.equal(document.querySelector('[data-composer-file-drop]'), null);
  assert.equal(document.querySelector('.is-file-drop-target'), null);
  await act(() => {
    for (const type of ['enter', 'drop'] as const) {
      assert.equal(composerFileDrops.handle({ type, paths: ['/tmp/local.pdf'], position }, 1, false, textarea), false);
    }
  });
  assert.equal(textarea().value, 'remote draft');
  assert.equal(drafts.B, 'remote draft');
  assert.deepEqual(userInputs, []);
  assert.equal(pending.length, 0);
  await switchTo('A');
  await act(() => {
    assert.equal(composerFileDrops.handle({ type: 'drop', paths: ['/tmp/local.pdf'], position }, 1, false, textarea), true);
  });
  assert.match(textarea().value, /local\.pdf/);
});


test('composer layout toggles are scoped to the selected panel and restore menu focus', async () => {
  await mount({ A: '', B: '' });
  const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="More actions"]')!;
  const pin = () => document.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!;
  const split = () => document.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')[1];
  await act(() => trigger().click());
  assert.equal(pin().getAttribute('aria-checked'), 'false');
  assert.equal(split().textContent?.trim(), 'Split transcript and queue');
  assert.equal(split().nextElementSibling?.getAttribute('role'), 'separator');
  await act(() => pin().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
  assert.equal(document.activeElement, split());
  await act(() => split().click());
  assert.equal(document.activeElement, trigger());
  await act(() => trigger().click());
  assert.equal(split().getAttribute('aria-checked'), 'true');
  await act(() => pin().click());
  assert.equal(document.querySelector('[role="menu"]'), null);
  assert.equal(document.activeElement, trigger());
  await act(() => changeAgent('B'));
  await act(() => trigger().click());
  assert.equal(pin().getAttribute('aria-checked'), 'false');
  assert.equal(split().getAttribute('aria-checked'), 'false');
  await act(() => pin().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(document.querySelector('[role="menu"]'), null);
  await act(() => changeAgent('A'));
  await act(() => trigger().click());
  assert.equal(pin().getAttribute('aria-checked'), 'true');
  await act(() => pin().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })));
  assert.equal(document.querySelector('[role="menu"]'), null);
});

test('uncertain completion offers a manual single send and keeps the draft', async () => {
  const first = { id: 'q1', text: 'first', createdAt: 0 };
  const second = { id: 'q2', text: 'second', createdAt: 1 };
  await mount({ uncertain: 'draft' }, { A: [first], uncertain: [first, second] });
  assert.doesNotMatch(document.body.textContent!, /Waiting for completion/);
  await switchTo('uncertain');
  assert.match(document.body.textContent!, /2 queued · Waiting for completion/);
  assert.equal(pending.length, 0);
  await click('Send next now');
  assert.equal(pending[0].command, 'agent_send_next_queued_turn');
  assert.equal(pending[0].args.agentId, 'uncertain');
  assert.equal(pending[0].args.uncertainTurnId, 'q1');
  assert.ok(button('Send next now').disabled);
  await finish(0, { queuedTurns: [second], sent: true });
  assert.equal(pending.length, 1);
  assert.equal(textarea().value, 'draft');
  assert.equal(document.activeElement, textarea());
  assert.deepEqual(queues.uncertain, [second]);
});
