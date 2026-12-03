import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { taskToInsert, scheduleBlockToInsert } from '../shared/db.ts';
import { PlanningEndpointResponseSchema } from '../shared/schemas/planning-endpoint.ts';
import { MemoryUsageStore } from '../eval/bayasaa/memory-usage-store.ts';
import { planAndExplainSchedule } from '../supabase/functions/_shared/planning-service.ts';

const bundle = path.resolve(process.argv[2] ?? 'dist/planning-simulated');
const disabled = process.argv.includes('--disabled');
const chromePath = process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const mapPaths = (await readdir(bundle, { recursive: true })).filter(file => file.endsWith('.js.map'));
assert.ok(mapPaths.length > 0, 'Export the web app with --source-maps first.');
function sources(map) {
  return map.sections ? map.sections.flatMap(section => sources(section.map)) : map.sources;
}
for (const file of mapPaths) {
  const map = JSON.parse(await readFile(path.join(bundle, file), 'utf8'));
  for (const source of sources(map)) assert.doesNotMatch(source.replaceAll('\\', '/'), /supabase\/functions\/|(?:^|\/)eval\//);
}
const userId = '00000000-0000-4000-8000-000000000101';
const otherUserId = '00000000-0000-4000-8000-000000000102';
const taskId = '00000000-0000-4000-8000-000000000201';
const now = '2026-12-03T08:00:00-07:00';
const task = { id: taskId, userId, title: 'Fictional browser exercise', description: null, course: null,
  dueAt: '2026-12-05T18:00:00-07:00', estimatedMinutes: 120, splittable: true,
  minSessionMinutes: null, priority: 2, status: 'todo', source: 'synthetic', createdAt: now };
const options = { authenticatedUserId: userId, tasks: [task], classes: [], commitments: [],
  preferences: { userId, timezone: 'America/Denver', dayStart: '08:00', dayEnd: '22:00', bufferMinutes: 0, maxSessionMinutes: 90 },
  existingBlocks: [], now, mode: 'mock', explanationMode: 'mock' };
const complete = await planAndExplainSchedule({ ...options, store: new MemoryUsageStore() });
const empty = await planAndExplainSchedule({ ...options, authenticatedUserId: otherUserId, tasks: [],
  preferences: { ...options.preferences, userId: otherUserId }, store: new MemoryUsageStore() });
const partial = await planAndExplainSchedule({ ...options, tasks: [{ ...task, dueAt: '2026-12-03T09:00:00-07:00' }], store: new MemoryUsageStore() });
const live = await planAndExplainSchedule({ ...options, mode: 'live', store: new MemoryUsageStore(),
  provider: { prices: { input: 0.1, output: 0.5 }, pricingVerified: true, inputTokenUpperBound: async () => 100,
    invoke: async () => ({ output: { estimates: [{ taskId, estimatedMinutes: 120, sessionMinutes: [60, 60],
      priorityRank: 1, rationale: 'Synthetic live estimate.' }] }, inputTokens: 50, outputTokens: 50 }) } });
let mode = 'complete';
let blocks = disabled ? [{ ...scheduleBlockToInsert(complete.workflow.candidate.schedule.blocks[0]),
  id: randomUUID(), user_id: userId, status: 'proposed', created_at: now }] : [];
let generations = 0;
let decisions = 0;
let reads = 0;
let failReads = false;
let requestGate = null;
let scheduleReadGate = null;
let scheduleReadPaused = false;
let scheduleReadCompleted = false;
const ids = [];
const browserErrors = [];
const blocked = [];
const requests = [];
const pending = new Map();
let sequence = 0;
let incoming = '';
let sessionId;

const server = createServer(async (request, response) => {
  try {
    const relative = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/+/, '');
    const resolved = path.resolve(bundle, relative);
    if (!resolved.startsWith(bundle + path.sep) && resolved !== bundle) { response.writeHead(403).end(); return; }
    const target = path.extname(relative) ? resolved : path.join(bundle, 'index.html');
    const content = await readFile(target);
    response.setHeader('Content-Type', target.endsWith('.js') ? 'application/javascript' : target.endsWith('.html') ? 'text/html' : 'application/octet-stream');
    response.end(content);
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const profile = await mkdtemp(path.join(tmpdir(), 'amadeus-planning-browser-'));
const chrome = spawn(chromePath, ['--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
  '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank'],
{ stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
function send(method, params = {}, target = sessionId) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`Browser command timed out: ${method}`)); }, 15000);
    pending.set(id, { resolve: value => { clearTimeout(timeout); resolve(value); }, reject });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, ...(target ? { sessionId: target } : {}) }) + '\0');
  });
}
chrome.stdio[4].on('data', chunk => {
  incoming += chunk.toString();
  while (incoming.includes('\0')) {
    const index = incoming.indexOf('\0');
    const raw = incoming.slice(0, index); incoming = incoming.slice(index + 1);
    if (!raw) continue;
    const message = JSON.parse(raw);
    if (message.id) {
      const promise = pending.get(message.id); pending.delete(message.id);
      if (promise) {
        if (message.error) promise.reject(new Error(message.error.message));
        else promise.resolve(message.result);
      }
    } else if (message.method === 'Fetch.requestPaused') {
      void respond(message.params).catch(error => browserErrors.push(error.message));
    } else if (message.method === 'Runtime.exceptionThrown') browserErrors.push(message.params.exceptionDetails.text);
  }
});
async function respond({ requestId, request }) {
  const url = new URL(request.url);
  if (url.origin === origin) { await send('Fetch.continueRequest', { requestId }); return; }
  if (url.origin !== 'https://synthetic.invalid') {
    blocked.push(url.origin); await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return;
  }
  requests.push(request.method + ' ' + url.pathname);
  const authorization = Object.entries(request.headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
  const owner = request.method === 'OPTIONS' ? null : JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString()).sub;
  if (owner) assert.ok([userId, otherUserId].includes(owner));
  let payload;
  let status = 200;
  if (request.method === 'OPTIONS') payload = {};
  else if (url.pathname === '/functions/v1/plan-week') {
    generations++;
    const body = JSON.parse(request.postData);
    assert.deepEqual(Object.keys(body), ['requestId']); assert.match(body.requestId, /^[0-9a-f-]{36}$/);
    ids.push(body.requestId);
    assert.ok(Object.entries(request.headers).some(([key, value]) => key.toLowerCase() === 'authorization' && value.startsWith('Bearer ')));
    await new Promise(resolve => setTimeout(resolve, 100));
    if (requestGate) await requestGate;
    if (mode === 'network') { await send('Fetch.failRequest', { requestId, errorReason: 'ConnectionReset' }); return; }
    const result = owner === otherUserId ? empty : mode === 'partial' ? partial : mode === 'live' ? live : complete;
    if (mode !== 'unknown') blocks = [...blocks.filter(block => block.user_id !== owner),
      ...result.workflow.candidate.schedule.blocks.map(block => ({ ...scheduleBlockToInsert(block),
        id: randomUUID(), user_id: owner, status: 'proposed', created_at: now }))];
    payload = { status: mode === 'unknown' ? 'not_saved' : 'saved', requestId: body.requestId, ...result,
      persistence: mode === 'unknown' ? 'unknown' : 'saved', savedProposalCount: mode === 'unknown' ? null : result.workflow.candidate.schedule.blocks.length,
      reloadRequired: true, error: mode === 'unknown' ? 'persistence_unknown' : null, automaticRetryAllowed: false };
    PlanningEndpointResponseSchema.parse(payload);
    if (mode === 'unknown') status = 503;
    if (mode === 'refresh_failure') failReads = true;
  } else if (url.pathname.startsWith('/rest/v1/')) {
    if (request.method === 'PATCH') {
      decisions++;
      const id = url.searchParams.get('id')?.replace('eq.', '');
      assert.equal(url.searchParams.get('status'), 'eq.proposed');
      const block = blocks.find(block => block.id === id && block.status === 'proposed');
      assert.ok(block, 'The UI must use database-generated IDs.');
      block.status = JSON.parse(request.postData).status; payload = { id: block.id };
    } else {
      reads++;
      if (failReads) { status = 503; payload = { message: 'Synthetic unavailable' }; }
      else if (url.pathname.endsWith('/tasks')) payload = owner === otherUserId ? [] : [{ ...taskToInsert(task), id: taskId, user_id: userId, created_at: now }];
      else if (url.pathname.endsWith('/user_preferences')) payload = { timezone: 'America/Denver', user_id: owner };
      else if (url.pathname.endsWith('/schedule_blocks')) {
        payload = structuredClone(blocks.filter(block => block.user_id === owner && block.status !== 'rejected'));
        if (scheduleReadGate) {
          const gate = scheduleReadGate; scheduleReadGate = null; scheduleReadPaused = true;
          await gate; scheduleReadCompleted = true;
        }
      }
      else payload = [];
    }
  } else if (url.pathname === '/auth/v1/logout') payload = {};
  else { blocked.push(url.pathname); await send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }); return; }
  await send('Fetch.fulfillRequest', { requestId, responseCode: status,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }, { name: 'access-control-allow-origin', value: '*' },
      { name: 'access-control-allow-headers', value: '*' }, { name: 'access-control-allow-methods', value: 'GET, POST, PATCH, OPTIONS' }],
    body: Buffer.from(JSON.stringify(payload)).toString('base64') });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}
async function until(expression) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Browser condition failed: ${expression}\n${await evaluate('document.body.innerText')}\n${JSON.stringify({ requests, browserErrors, blocked })}`);
}
async function click(label, twice = false) {
  await evaluate(`(() => { const button = [...document.querySelectorAll('[role="button"],button,[tabindex="0"]')].find(node => node.textContent === ${JSON.stringify(label)}); if (!button) throw new Error('Missing button: ' + ${JSON.stringify(label)}); button.click(); ${twice ? 'button.click();' : ''} })()`);
}
try {
  const target = await send('Target.createTarget', { url: 'about:blank' }, null);
  sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, null)).sessionId;
  await send('Page.enable'); await send('Runtime.enable'); await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
  const sessionFor = id => ({
    access_token: `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: id, exp: 4102444800, role: 'authenticated' })}.synthetic-signature`,
    refresh_token: 'synthetic-refresh', expires_at: 4102444800, token_type: 'bearer', user: { id, aud: 'authenticated' },
  });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('sb-synthetic-auth-token',
    ${JSON.stringify(JSON.stringify(sessionFor(userId)))}); Date.now = () => ${Date.parse(now)};` });
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Page.navigate', { url: `${origin}/schedule` });
  await until(`document.body.innerText.includes('Plan my week')`);
  if (disabled) {
    await until(`document.body.innerText.includes('Planning is disabled')`);
    await click('Plan my week'); assert.equal(generations, 0);
    await click('Accept'); await until(`document.body.innerText.includes('Session accepted.')`);
    assert.equal(decisions, 1); assert.equal(generations, 0);
    console.log('PASS: disabled integration renders saved sessions and permits acceptance, with zero planning requests.');
  } else {
    await click('Plan my week', true);
    await until(`document.body.innerText.includes('Complete plan saved')`);
    await until(`document.body.innerText.includes('Estimates: deterministic mock')`);
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true);
    assert.equal(generations, 1);
    await click('Accept'); await until(`document.body.innerText.includes('Session accepted.')`);
    assert.equal(await evaluate(`document.body.innerText.includes('Estimated effort:')`), false);
    assert.equal(decisions, 1);
    mode = 'partial'; await click('Plan my week');
    await until(`document.body.innerText.includes('Partial plan saved')`);
    await until(`document.body.innerText.includes('Outstanding: 60 min')`);
    assert.equal(await evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true);
    await click('Reject'); await until(`document.body.innerText.includes('Session rejected.')`); assert.equal(decisions, 2);
    mode = 'unknown'; await click('Plan my week');
    await until(`document.body.innerText.includes('save could not be confirmed')`); assert.equal(generations, 3);
    assert.equal(await evaluate(`document.body.innerText.includes('Estimated effort:')`), false);
    mode = 'refresh_failure'; await click('Plan my week');
    await until(`document.body.innerText.includes('save was acknowledged, but the schedule could not be refreshed')`);
    assert.equal(generations, 4); failReads = false; await click('Refresh schedule');
    await until(`!document.body.innerText.includes('could not be refreshed')`);
    mode = 'network'; await click('Plan my week'); await until(`document.body.innerText.includes('outcome could not be confirmed')`);
    assert.equal(generations, 5); assert.equal(new Set(ids).size, ids.length);
    mode = 'live'; await click('Plan my week');
    await until(`document.body.innerText.includes('Estimates: LLM') && document.body.innerText.includes('Explanation: deterministic.')`);
    assert.equal(generations, 6);
    let release;
    scheduleReadGate = new Promise(resolve => { release = resolve; });
    await click('Refresh schedule');
    for (let count = 0; count < 250 && !scheduleReadPaused; count++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(scheduleReadPaused, true); blocks[0].status = 'accepted';
    await click('Refresh schedule'); await until(`document.body.innerText.includes('Accepted · AI suggestion')`);
    release();
    for (let count = 0; count < 250 && !scheduleReadCompleted; count++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(scheduleReadCompleted, true);
    await evaluate('new Promise(resolve => setTimeout(resolve, 100))');
    await until(`document.body.innerText.includes('Accepted · AI suggestion')`);
    assert.equal(generations, 6);
    requestGate = new Promise(resolve => { release = resolve; }); mode = 'complete';
    await click('Plan my week');
    await until(`document.body.innerText.includes('Planning…')`);
    await evaluate(`[...document.querySelectorAll('[role="tab"],a')].find(node => node.textContent === 'Tasks').click()`);
    await until(`!document.body.innerText.includes('Plan my week')`);
    await evaluate(`[...document.querySelectorAll('[role="tab"],a')].find(node => node.textContent === 'Schedule').click()`);
    await until(`document.body.innerText.includes('My schedule') && document.body.innerText.includes('Planning…')`);
    assert.equal(generations, 7); release(); requestGate = null;
    await until(`document.body.innerText.includes('Complete plan saved') && document.body.innerText.includes('Estimated effort:')`);
    await click('Refresh schedule');
    assert.equal(await evaluate(`document.body.innerText.includes('Estimated effort:')`), false);
    await until(`document.body.innerText.includes('Plan my week')`);
    requestGate = new Promise(resolve => { release = resolve; });
    await click('Plan my week'); await until(`document.body.innerText.includes('Planning…')`);
    for (let count = 0; count < 250 && generations < 8; count++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(generations, 8);
    await evaluate(`(() => { const session = ${JSON.stringify(sessionFor(otherUserId))};
      localStorage.setItem('sb-synthetic-auth-token', JSON.stringify(session));
      const channel = new BroadcastChannel('sb-synthetic-auth-token');
      channel.postMessage({ event: 'SIGNED_IN', session }); channel.close(); })()`);
    await until(`document.body.innerText.includes('Plan my week') && !document.body.innerText.includes('Fictional browser exercise')`);
    release(); requestGate = null;
    await evaluate('new Promise(resolve => setTimeout(resolve, 100))');
    assert.equal(await evaluate(`document.body.innerText.includes('Estimated effort:') || document.body.innerText.includes('Fictional browser exercise')`), false);
    await click('Plan my week'); await until(`document.body.innerText.includes('No new sessions were proposed.')`);
    assert.equal(generations, 9);
    requestGate = new Promise(resolve => { release = resolve; });
    await click('Plan my week'); await until(`document.body.innerText.includes('Planning…')`);
    for (let count = 0; count < 250 && generations < 10; count++) await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(generations, 10);
    await click('Sign out'); await until(`!document.body.innerText.includes('Plan my week')`);
    release(); requestGate = null;
    await until(`document.body.innerText.includes('Sign in')`);
    assert.equal(await evaluate(`document.body.innerText.includes('Estimated effort:')`), false);
    assert.equal(generations, 10);
    console.log(`PASS: actual mobile-width web app; complete/partial/empty notes, mock/live estimation with deterministic explanation, persistent IDs, accept/reject, duplicate clicks, SDK 503 uncertainty, refresh/network failures, overlapping reads, navigation, account changes and sign-out during planning; ${generations} explicit endpoint calls, ${decisions} decisions, ${reads} simulated reads; no automatic retry.`);
  }
  assert.deepEqual(browserErrors, []); assert.deepEqual(blocked, []);
} finally {
  await send('Browser.close', {}, null).catch(() => {});
  chrome.kill(); server.close();
}
