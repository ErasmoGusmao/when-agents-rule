'use strict';
// The round limit (js/round-limit.js): a turn-based match that ends by itself after N
// rounds, with the calls counted at the endpoint. The real harness plays against a
// simulated model over HTTP on 127.0.0.1; only the clock is stepped.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { Realm } = require('../tools/bench/realm.cjs');
const { createSimulatedLlm } = require('./lib/simulated-llm.cjs');
const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const LIMIT = read('js/round-limit.js');
const turn = () => new Promise(resolve => setImmediate(resolve));

async function match(sim, url, { bots = 0, lockstep = null, rounds = 0, skip = true, lanes = 1, timeoutMs = 60000, edit = null, realm = null, attach = true } = {}) {
    const m = realm || new Realm({ seed: 5 });
    if (!realm) {
        Object.assign(m.context, { AbortController, URL, fetch: (u, o) => fetch(u, o) });
        if (edit) m.exec(edit);
        if (attach) m.exec(LIMIT);
    }
    const g = m.game, errors = [], failures = [];
    Object.assign(g.ui, { roundOptions: turnBased => ({ rounds: turnBased ? rounds : 0, skipFinalWords: skip }),
        spectatorPowerScore: ai => ai.seat, showErrorMessage: s => errors.push(s), arenaEndFailed: running => failures.push(running) });
    const ended = [];
    g.ui.showArenaSummary = (winner, reason) => ended.push({ winner, reason });
    const model = name => ({ name, endpoint: url, model: name, provider: 'openai', maxTokens: 512, language: 'en', lanes, auth: { type: 'none' } });
    let done = false, error = null;
    m.rafQueue.length = 0;
    g._startArenaFromSetup({ seed: 'limit', difficulty: 'easy', mapSize: 800, turnBased: true, roundTimeoutMs: timeoutMs, lockstepSliceMs: lockstep,
        setup: [{ civ: 'greek', type: 'llm', connection: model('sim-a') }, { civ: 'persian', type: 'llm', connection: model('sim-b') },
            ...['egyptian', 'roman'].slice(0, bots).map(civ => ({ civ, type: 'ki' }))] })
        .then(() => { done = true; }, e => { error = e; done = true; });
    const until = Date.now() + 20000;
    while (!done && Date.now() < until) { m.frame(); await turn(); }
    if (error) throw error;
    assert.ok(g.gameStarted, 'the match started');
    const events = [], mgr = g.openAIAIManager, note = mgr.noteMatchEvent.bind(mgr);
    mgr.noteMatchEvent = e => { events.push(e); note(e); };
    // Frames while a condition holds; the network is real, so each frame yields to it.
    const play = async (while_, realMs = 25000) => {
        const stop = Date.now() + realMs;
        while (while_() && Date.now() < stop) { m.frame(); await turn(); }
    };
    // Long after the end: a call that should not be made would be made here.
    const linger = async () => { for (let i = 0; i < 1500; i++) { m.frame(); if (i % 5 === 0) await turn(); } await new Promise(r => setTimeout(r, 60)); };
    return { m, g, mgr, events, ended, errors, failures, play, linger };
}
async function withSim(options, body) {
    const sim = createSimulatedLlm(options), url = await sim.listen();
    try { await body(sim, url); } finally { await sim.close(); }
}
const calls = (sim, kind) => ['sim-a', 'sim-b'].map(id => sim.count(id, kind));

for (const n of [1, 3, 10]) test(`limit ${n} without closing statements: exactly ${n} turn call(s) a side, and none after`, () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: n });
    await h.play(() => h.g.gameStarted);
    assert.equal(h.g.gameStarted, false, 'the match ended by itself');
    assert.equal(h.mgr._roundNo, n);
    await h.linger();
    assert.deepEqual(calls(sim, 'turn'), [n, n]);
    assert.deepEqual([calls(sim, 'closing'), calls(sim, 'other')], [[0, 0], [0, 0]], 'no closing statement was asked for');
    assert.deepEqual(h.ended.map(e => e.reason), ['manual'], 'one summary, under the reason the season table leaves out');
    assert.deepEqual(h.events.filter(e => e.kind === 'round_limit').map(e => [e.round, e.maxRounds]), [[n, n]]);
}));

test('with closing statements: one more call a side, after the last round', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 3, skip: false });
    await h.play(() => !h.ended.length);
    await h.linger();
    assert.deepEqual([calls(sim, 'turn'), calls(sim, 'closing'), calls(sim, 'other')], [[3, 3], [1, 1], [0, 0]]);
}));

test('no limit: rounds go on past any of the limits above', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 0 });
    await h.play(() => h.mgr._roundNo < 13);
    assert.equal(h.g.gameStarted, true);
    assert.ok(calls(sim, 'turn').every(c => c >= 12), String(calls(sim, 'turn')));
    h.mgr.stop();
}));

test('a slow seat misses its rounds, and a missed round counts', () => withSim({ delay: (nth, id, kind) => (id === 'sim-b' && kind === 'turn' ? 60000 : 0) }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 3, timeoutMs: 10000 });
    await h.play(() => h.g.gameStarted);
    await h.linger();
    assert.equal(h.g.gameStarted, false);
    assert.deepEqual(calls(sim, 'turn'), [3, 3]);
}));

test('an endpoint that answers 500: the round counts and nothing is asked twice', () => withSim({ fail: 500 }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 3 });
    await h.play(() => h.g.gameStarted);
    await h.linger();
    assert.equal(h.g.gameStarted, false);
    assert.deepEqual(calls(sim, 'turn'), [3, 3]);
}));

test('a 429 is asked once more by the harness: three rounds, one extra call', () => withSim({ fail: (nth, id) => (id === 'sim-a' && nth === 1 ? 429 : 0) }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 3 });
    await h.play(() => h.g.gameStarted);
    await h.linger();
    assert.equal(h.mgr._roundNo, 3);
    assert.deepEqual(calls(sim, 'turn'), [4, 3]);
}));

test('a pause asked for in the last round holds the end until play resumes', () => withSim({ delay: 40 }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 2 });
    await h.play(() => !(h.mgr._roundNo === 2 && h.mgr._roundPhase === 'wait'));
    h.g.requestPause();
    await h.play(() => h.g.pauseState !== 'paused');
    await h.linger();
    assert.equal(h.g.gameStarted, true, 'paused, not ended');
    h.g.resumeSim();
    await h.play(() => h.g.gameStarted);
    await h.linger();
    assert.equal(h.g.gameStarted, false);
    assert.deepEqual(calls(sim, 'turn'), [2, 2]);
}));

test('a match won before the limit ends for its own reason', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 10 });
    await h.play(() => h.mgr._roundNo < 2);
    h.g.endArena(h.g.aiManager.aiPlayers[0], 'wonder');
    await h.linger();
    assert.deepEqual(h.ended.map(e => e.reason), ['wonder']);
    assert.ok(!h.mgr._roundLimit.reached && !h.events.some(e => e.kind === 'round_limit'));
    assert.ok(calls(sim, 'turn').every(c => c <= 2));
}));

test('a second match in the same page counts its rounds from the start', () => withSim({}, async (sim, url) => {
    const first = await match(sim, url, { rounds: 2 });
    await first.play(() => first.g.gameStarted);
    const second = await match(sim, url, { rounds: 2, realm: first.m });
    await second.play(() => second.g.gameStarted);
    await second.linger();
    assert.deepEqual(calls(sim, 'turn'), [4, 4]);
}));

test('second barrier: when the match cannot be ended, still no round opens', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 2 });
    let asked = 0;
    h.g.endArenaManually = () => { asked++; throw new Error('broken'); };
    await h.play(() => !h.mgr._roundLimit.reached);
    await h.linger();
    assert.equal(h.g.gameStarted, true, 'the end failed, as arranged');
    assert.equal(asked, 1);
    assert.deepEqual([h.mgr._roundNo, ...calls(sim, 'turn')], [2, 2, 2]);
    assert.deepEqual(h.failures, [true], 'and the viewer is told, once');
}));

for (const [what, breakIt] of [
    ['the harness does not stop', h => { h.mgr.stop = () => { throw new Error('broken'); }; }],
    ['the wait card does not close', h => { h.g.ui.hideFinalWordsWait = () => { throw new Error('broken'); }; }],
    ['the board does not close', h => { h.g.ui.teardownSpectatorUI = () => { throw new Error('broken'); }; }],
    ['the results do not show', h => { h.g.ui.showArenaSummary = () => { throw new Error('broken'); }; }]])
    for (const skip of [true, false]) test(`an ending that breaks halfway is said once (${what}${skip ? '' : ', after the closing statements'})`, () => withSim({}, async (sim, url) => {
        const h = await match(sim, url, { rounds: 2, skip });
        breakIt(h);
        await h.play(() => !h.failures.length, 8000);
        await h.linger();
        assert.deepEqual(h.failures, [false]);
        assert.deepEqual(calls(sim, 'turn'), [2, 2]);
        if (/board|card/.test(what)) assert.equal(h.ended.length, 1, 'the results are shown all the same');
    }));

for (const bots of [2, 1, 0]) test(`every model defeated, ${bots} rule-based seat(s) left: the match ends`, () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 10, bots });
    await h.play(() => h.mgr._roundNo < 3);
    for (const ai of h.g.aiManager.aiPlayers.slice(0, 2)) ai._eliminated = true;
    await h.play(() => h.g.gameStarted, 8000);
    await h.linger();
    assert.equal(h.g.gameStarted, false);
    assert.deepEqual(h.ended.map(e => e.reason), [bots === 2 ? 'manual' : bots === 1 ? 'last_standing' : 'mutual_destruction']);
    assert.equal(h.mgr._roundLimit.noModels, bots === 2);
    assert.deepEqual(h.events.filter(e => e.kind === 'round_limit').map(e => e.reason), bots === 2 ? ['no_models'] : []);
    if (bots === 2) assert.equal(h.ended[0].winner.seat, 3, 'the higher score wins');
    assert.ok(calls(sim, 'turn').every(c => c <= 3));
}));
test('rule-based seats play on while one model stands, while the models are paused, and without a limit', () => withSim({}, async (sim, url) => {
    for (const [rounds, act] of [[50, h => { h.g.aiManager.aiPlayers[0]._eliminated = true; }], [50, h => h.mgr.aiControllers.forEach(c => { c.paused = true; })],
        [0, h => h.g.aiManager.aiPlayers.slice(0, 2).forEach(ai => { ai._eliminated = true; })]]) {
        const h = await match(sim, url, { rounds, bots: 2 });
        await h.play(() => h.mgr._roundNo < 2);
        act(h);
        await h.linger();
        assert.equal(h.g.gameStarted, true);
        h.mgr.stop();
    }
}));

test('the live results card does not use up the watch on the ending, and the watch comes off afterwards', () => withSim({ delay: (nth, id, kind) => (kind === 'closing' ? 700 : 0) }, async (sim, url) => {
    for (const fails of [true, false]) {
        const h = await match(sim, url, { rounds: 2, skip: false }), ui = h.g.ui, names = ['hideFinalWordsWait', 'teardownSpectatorUI', 'finalWordsProgress', 'showArenaSummary'];
        let live = 0, final = 0;
        Object.assign(ui, { hideFinalWordsWait() {}, teardownSpectatorUI() {}, finalWordsProgress() {},
            showArenaSummary(w, r, o = {}) { if (o.snapshot) { live++; return; } final++; if (fails) throw new Error('broken'); } });
        const plain = names.map(n => ui[n]);
        await h.play(() => !h.mgr._roundLimit.reached);
        assert.notEqual(ui.showArenaSummary, plain[3], 'watched while the closing statements are out');
        for (let i = 0; i < 3; i++) ui.showArenaSummary(null, 'manual', { snapshot: true });
        await h.play(() => !final, 8000);
        await h.linger();
        assert.deepEqual([live, final, h.failures], [3, 1, fails ? [false] : []]);
        assert.deepEqual(names.map(n => ui[n]), plain);
    }
}));
test('an ending that broke in one match does not silence the next, nor bring its wait card back', () => withSim({ delay: (nth, id, kind) => (kind === 'closing' ? 300 : 0) }, async (sim, url) => {
    const first = await match(sim, url, { rounds: 1, skip: false });
    let cards = 0, atFailure = null;
    const progress = first.g.ui.finalWordsProgress = () => { cards++; };
    first.mgr.stop = () => { atFailure = cards; throw new Error('broken'); };
    await first.play(() => !first.failures.length, 8000);
    await new Promise(r => setTimeout(r, 500));
    await first.linger();
    assert.equal(cards, atFailure, 'late answers leave the message alone');
    delete first.mgr.stop;
    const second = await match(sim, url, { rounds: 1, realm: first.m });
    assert.equal(second.g.ui.finalWordsProgress, progress, 'the first match has let go of the screen');
    second.g.ui.showArenaSummary = () => { throw new Error('broken'); };
    await second.play(() => !second.failures.length, 8000);
    await second.linger();
    assert.deepEqual([first.failures, second.failures], [[false], [false]]);
}));
for (const when of ['before it does anything', 'once it is done']) for (const what of ['the survey', 'a retry'])
    test(`stop() breaks ${when}: ${what} makes no call after the message`, () => withSim({ delay: (nth, id, kind) => (kind === 'closing' ? 300 : 0), fail: (nth, id, kind) => (what === 'a retry' && kind === 'closing' ? 429 : 0) }, async (sim, url) => {
        const h = await match(sim, url, { rounds: 2, skip: false }), stop = h.mgr.stop.bind(h.mgr);
        let surveys = 0, lanes = 0;
        h.mgr.postMatchSurveyActive = () => what === 'the survey';
        h.mgr.runSeatEvaluation = async () => { surveys++; return null; };
        const abort = h.mgr.abortLanes.bind(h.mgr);
        h.mgr.abortLanes = (c, why) => { lanes++; abort(c, why); if (lanes === 1) throw new Error('one seat breaks'); };
        h.mgr.stop = (...a) => { if (/done/.test(when)) { try { stop(...a); } catch (e) { /* as arranged */ } } throw new Error('broken'); };
        await h.play(() => !h.failures.length, 8000);
        const all = () => ['turn', 'closing', 'other'].map(k => calls(sim, k)), before = all();
        await new Promise(r => setTimeout(r, 2500));
        await h.linger();
        assert.deepEqual(h.failures, [false]);
        assert.deepEqual([before, surveys], [[[2, 2], [0, 0], [0, 0]], 0]);
        assert.deepEqual(all(), before, 'not even the closing questions, which were about to go out');
        assert.equal(h.mgr._stopped, true);
        assert.ok(lanes >= 2, 'one seat that breaks does not spare the others');
    }));
test('silenced while the closing questions are out: they are cancelled', () => withSim({ delay: (nth, id, kind) => (kind === 'closing' ? 5000 : 0) }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 1, skip: false });
    await h.play(() => !(calls(sim, 'closing').every(c => c === 1)), 8000);
    const out = h.mgr._finalWordAborts.slice();
    assert.equal(out.length, 2);
    h.m.exec('WarRoundLimit').silence(h.mgr);
    assert.ok(out.every(a => a.signal.aborted));
}));
test('an ending that does nothing is tried once and said once, also when only rule-based seats are left', () => withSim({}, async (sim, url) => {
    for (const botsOnly of [false, true]) {
        const h = await match(sim, url, { rounds: botsOnly ? 10 : 2, bots: 2 });
        let tried = 0;
        h.g.endArenaManually = () => { tried++; };
        if (botsOnly) { await h.play(() => h.mgr._roundNo < 2); for (const ai of h.g.aiManager.aiPlayers.slice(0, 2)) ai._eliminated = true; }
        await h.play(() => !h.failures.length, 8000);
        await h.linger();
        assert.deepEqual([tried, h.failures], [1, [true]]);
        // Ended is ended: not even a model that is somehow back in play is asked again.
        const before = calls(sim, 'turn');
        for (const c of h.mgr.aiControllers) { c.defeated = false; c.aiPlayer._eliminated = false; h.mgr.startTurn(c, Date.now()); }
        await h.linger();
        assert.deepEqual(calls(sim, 'turn'), before);
        h.mgr.stop(); h.g.gameStarted = false;
    }
}));
test('only rule-based seats left while a pause is waiting: the end waits as well', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 10, bots: 2 });
    await h.play(() => h.mgr._roundNo < 2);
    for (const c of h.mgr.aiControllers) { c.aiPlayer._eliminated = true; h.mgr.markDefeated(c); }
    for (let i = 1; i < 9; i++) h.mgr.updateTurnBased(i * 100, true);
    assert.equal(h.g.gameStarted, true);
    h.mgr.updateTurnBased(900, false);
    assert.equal(h.g.gameStarted, false);
}));

test('second barrier: a round opened past the limit by other means sends no request', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 2 });
    h.g.endArenaManually = () => {};
    // As if the first barrier were gone: the unwrapped method, straight from the source.
    const src = read('js/openai-ai.js'), at = src.indexOf('\n    updateTurnBased(now, pausing) {'), end = src.indexOf('\n    }\n', at);
    h.mgr.updateTurnBased = h.m.exec('(function ' + src.slice(at, end + 6).trim() + ')');
    await h.play(() => h.mgr._roundNo < 4, 8000);
    await h.linger();
    assert.ok(h.mgr._roundNo > 2, 'the first barrier really was out of the way');
    assert.deepEqual(calls(sim, 'turn'), [2, 2]);
}));

test('two lanes a model: more calls a round, as the setup says, but none after the limit', () => withSim({ delay: 30 }, async (sim, url) => {
    const h = await match(sim, url, { rounds: 3, lanes: 2 });
    await h.play(() => h.g.gameStarted);
    const at = calls(sim, 'turn');
    await h.linger();
    assert.equal(h.mgr._roundNo, 3);
    assert.ok(at.every(c => c >= 3 && c <= 6), String(at));
    assert.deepEqual(calls(sim, 'turn'), at);
}));

// How long the world plays on once the last round's orders are in.
async function lastMoment(options, pause) {
    let played = null;
    await withSim({ delay: options.lockstep ? 900 : 60 }, async (sim, url) => {
        const h = await match(sim, url, { rounds: 2, ...options });
        await h.play(() => !(h.mgr._roundNo === 2 && h.mgr._roundPhase === 'wait'));
        if (pause === 'early') h.g.requestPause();
        await h.play(() => h.mgr._roundPhase === 'wait');
        if (options.lockstep) assert.ok(h.g.lockstepFrozen(), 'the world stood still before the last answers came');
        const at = h.g.clock.simMs;
        if (pause === 'late') { await h.play(() => h.g.clock.simMs < at + 300); h.g.requestPause(); }
        if (pause) { await h.play(() => h.g.pauseState !== 'paused'); await h.linger(); h.g.resumeSim(); }
        await h.play(() => h.g.gameStarted);
        assert.equal(h.g.gameStarted, false);
        assert.deepEqual(calls(sim, 'turn'), [2, 2]);
        played = h.g.clock.simMs - at;
    });
    return played;
}
test('the last orders get their moment: plainly, under lockstep with the world standing still, and after a pause', async () => {
    const plain = await lastMoment({}), locked = await lastMoment({ lockstep: 1000 }), paused = await lastMoment({}, 'early'), late = await lastMoment({}, 'late');
    assert.ok(plain >= 1400, 'plain ' + plain);
    assert.ok(locked >= 900, 'lockstep ' + locked);
    assert.ok(paused >= 1400, 'after a pause ' + paused);
    assert.ok(late >= 1200, 'paused in that moment ' + late);
});
test('while a pause is waiting for a slow lane, the end waits as well', () => withSim({}, async (sim, url) => {
    const h = await match(sim, url, { rounds: 1 });
    await h.play(() => !(h.mgr._roundNo === 1 && h.mgr._roundPhase === 'ask'));
    for (let i = 1; i < 60; i++) h.mgr.updateTurnBased(i * 100, true);
    assert.equal(h.g.gameStarted, true);
    for (let i = 60; i < 80; i++) h.mgr.updateTurnBased(i * 100, false);
    assert.equal(h.g.gameStarted, false);
}));
test('skipping the closing statements skips the survey as well', () => withSim({}, async (sim, url) => {
    for (const skip of [true, false]) {
        const h = await match(sim, url, { rounds: 1, skip });
        h.m.context.WarSeatSurveySpec = h.m.context.WarSeatSurveySpec || {};
        h.g.ui.postMatchSurveyEnabled = () => true;
        assert.equal(h.mgr.postMatchSurveyActive(), !skip);
        h.mgr.stop();
    }
}));

// ---- Failing closed ---------------------------------------------------------------
// The harness's source with a method renamed, as a later version might have it.
function limitOn(source) {
    const scope = vm.createContext({ console, Math, Date, JSON, Map, Set, URL });
    vm.runInContext(source + '\nclass Game { endArenaManually() {} }\n' + LIMIT + '\nthis.L = WarRoundLimit;', scope);
    return scope.L;
}
test('the limit attaches to the harness as it is', () => assert.equal(limitOn(read('js/openai-ai.js')).problem(), null));
for (const name of ['updateTurnBased', 'startTurn', 'askFinalWord', 'postMatchSurveyActive', 'initFromSetup'])
    test(`renamed in a copy: without ${name} the limit says so`, () => {
        const src = read('js/openai-ai.js'), copy = src.replace(new RegExp('\\b' + name + '\\b', 'g'), name + 'Renamed');
        assert.notEqual(copy, src);
        assert.equal(limitOn(copy).problem(), name);
    });
test('a game that cannot be ended is a reason as well', () => {
    const scope = vm.createContext({ console, Math, Date, JSON, Map, Set, URL });
    vm.runInContext(read('js/openai-ai.js') + '\nclass Game {}\n' + LIMIT + '\nthis.p = WarRoundLimit.problem();', scope);
    assert.equal(scope.p, 'endArenaManually');
});
test('a method replaced after the limit attached is noticed', () => {
    const scope = vm.createContext({ console, Math, Date, JSON, Map, Set, URL });
    vm.runInContext(read('js/openai-ai.js') + '\nclass Game { endArenaManually() {} }\n' + LIMIT + '\nOpenAIAIManager.prototype.startTurn = function () {}; this.p = WarRoundLimit.problem();', scope);
    assert.equal(scope.p, 'startTurn');
});
test('a renamed round counter stops the start instead of never matching', () => withSim({}, async (sim, url) => {
    await assert.rejects(match(sim, url, { rounds: 3, edit: 'OpenAIAIManager.prototype.initFromSetup = (f => async function (...a) { await f.apply(this, a); delete this._roundNo; })(OpenAIAIManager.prototype.initFromSetup)' }), /round limit: _roundNo/);
    assert.deepEqual(calls(sim, 'turn'), [0, 0]);
}));

// ---- The setup screen -------------------------------------------------------------
function screen({ limit = true, source = null, store = {} } = {}) {
    const els = {}, el = id => (els[id] = els[id] || { id, value: '', textContent: '', style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, closest: () => null });
    const scope = vm.createContext({ console, Math, Date, JSON, Map, Set, URL, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        navigator: { language: 'en' }, window: {}, location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', search: '' },
        localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
        document: { getElementById: el, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: {}, body: {} } });
    vm.runInContext(read('js/i18n.js') + '\n' + (source || read('js/openai-ai.js')) + '\nclass Game { endArenaManually() {} }\n' + read('js/ui.js') + (limit ? '\n' + LIMIT : ''), scope);
    const UI = vm.runInContext('UIManager', scope), ui = Object.create(UI.prototype), said = [], started = [];
    Object.assign(ui, { _setupMode: 'arena', _arenaConfig: { turnBased: true, models: [], slots: [], count: 2 }, showErrorMessage: s => said.push(s),
        saveSetup() { store.saved = JSON.stringify(ui._arenaConfig); },
        game: { startFromSetup: () => { started.push('setup'); return 'started'; }, startArenaFromSetup: s => { started.push(s); return 'started'; } } });
    return { ui, UI, els, said, started, store, scope };
}
test('what a value means: empty and 0 are no limit, anything odd is refused and not read as no limit', () => {
    const { UI } = screen();
    for (const [v, rounds] of [['', 0], ['  ', 0], [null, 0], [undefined, 0], ['0', 0], [0, 0], ['1', 1], [' 25 ', 25], [3, 3], ['9999', 9999]])
        assert.deepEqual({ ...UI.parseMaxRounds(v) }, { ok: true, rounds }, JSON.stringify(v));
    for (const v of ['-1', -3, '2.5', 1.5, '2,5', 'abc', '3 rounds', '1e3', '+3', '0x10', '10000', '99999999999', NaN, Infinity, true, false, {}, [], [3], '３'])
        assert.deepEqual({ ...UI.parseMaxRounds(v) }, { ok: false, rounds: null }, String(v));
});
test('the round shows beside the clock and on the broadcast board', () => {
    const h = screen(), ui = h.ui, clock = {}, cards = {};
    h.scope.document.getElementById('broadcastBoard').querySelector = s => (/clock/.test(s) ? clock : cards);
    Object.assign(ui, { updateSimSpeedButton() {}, seatRanks: () => new Map() });
    ui.game.openAIAIManager = { turnBased: true, _roundNo: 2, _roundLimit: { rounds: 3 }, aiControllers: [] };
    try { ui.updateArenaStatus(); } catch (e) { /* the rest of the bar needs a match */ }
    try { ui.renderBroadcast(); } catch (e) { /* so does the rest of the board */ }
    assert.equal(h.els.arenaRound.textContent, 'Round 2/3');
    assert.match(clock.textContent, /Round 2\/3$/);
});
test('a refused value blocks the start with a message and keeps the last good one saved', () => {
    const h = screen();
    h.ui.setMaxRounds('3');
    for (const bad of ['-1', '2.5', 'abc']) {
        h.said.length = 0;
        h.ui.setMaxRounds(bad);
        assert.match(h.els.setupMaxRoundsNote.textContent, /Invalid round limit/);
        assert.equal(h.els.setupMaxRounds.value, bad, 'what was typed stays in the field');
        assert.equal(h.ui.startFromSetup(), null);
        assert.match(h.said[0], /Invalid round limit/);
    }
    assert.equal(h.started.length, 0);
    assert.equal(JSON.parse(h.store.saved).maxRounds, 3);
    h.ui.setMaxRounds('4');
    assert.equal(h.ui.startFromSetup(), 'started');
    assert.equal(JSON.parse(h.store.saved).maxRounds, 4);
});
test('a value on the way to another is not saved', () => {
    const h = screen();
    h.ui.setMaxRounds('5');
    h.ui.setMaxRounds('2', false);
    assert.equal(h.ui.roundLimitText(true), 'Limit: 2 rounds', 'it counts at once');
    h.ui.setMaxRounds('2.', false); h.ui.setMaxRounds('2.5', false); h.ui.setMaxRounds('2.5');
    assert.equal(h.ui.roundLimitText(true), 'Invalid round limit');
    assert.equal(JSON.parse(h.store.saved).maxRounds, 5);
    h.ui.setMaxRounds('7', false);
    assert.equal(h.ui.startFromSetup(), 'started');
    assert.equal(JSON.parse(h.store.saved).maxRounds, 7, 'the value a match starts with is saved');
});
test('an odd value in storage blocks the start as well', () => {
    const h = screen();
    h.ui._arenaConfig.maxRounds = 'three';
    assert.equal(h.ui.startFromSetup(), null);
    assert.equal(h.started.length, 0);
});
test('importing a model library leaves the limit and the settings beside it alone', () => {
    for (const value of [3, 'abc', 0]) {
        const h = screen(), ui = h.ui;
        Object.assign(ui._arenaConfig, { maxRounds: value, skipFinalWords: true, autoToolCheck: false, roundTimeoutSec: 60 });
        for (const f of ['saveArenaConfig', 'saveCampaignConfig', 'renderArenaLibrary', 'renderArenaSlots', 'updateLibrarySummary', 'showInfoMessage']) ui[f] = () => {};
        ui.showConfirm = (text, yes) => yes();
        ui._applyImportedCatalog(JSON.stringify({ models: [], slots: [], prompt: 'x', maxRounds: 50 }));
        const c = ui._arenaConfig;
        assert.equal(c.prompt, 'x', 'the import went through');
        assert.deepEqual([c.maxRounds, c.skipFinalWords, c.autoToolCheck], [value, true, false]);
        assert.equal(!!c.turnBased, !!value, 'a limit keeps the rounds it counts');
        if (value === 3) assert.equal(ui.roundLimitText(ui.turnBasedEnabled()), 'Limit: 3 rounds');
        if (value === 'abc') assert.equal(ui.startFromSetup(), null);
    }
});
test('a refused value, typed or stored, still blocks after an import', () => {
    for (const [typed, stored] of [['abc', undefined], ['-1', 0], [null, false], [null, []]]) {
        const h = screen(), ui = h.ui;
        if (stored !== undefined) ui._arenaConfig.maxRounds = stored;
        if (typed) ui.setMaxRounds(typed);
        for (const f of ['saveArenaConfig', 'saveCampaignConfig', 'renderArenaLibrary', 'renderArenaSlots', 'updateLibrarySummary', 'showInfoMessage']) ui[f] = () => {};
        ui._applyImportedCatalog(JSON.stringify({ models: [], slots: [], prompt: 'x' }));
        assert.equal(ui._arenaConfig.prompt, 'x');
        assert.equal(ui.startFromSetup(), null, String(typed) + ' / ' + JSON.stringify(stored));
        assert.equal(h.started.length, 0);
        assert.match(h.said.pop(), /Invalid round limit/);
    }
});
test('a quick match, which has no rounds, does not start either when the questions cannot be skipped', () => {
    const h = screen({ limit: false }), ui = h.ui;
    Object.assign(ui, { quickMatchModel: () => ({ id: 1 }), slotToSetupEntry: s => s });
    ui.setSkipFinalWords(true);
    for (const limit of ['', '3']) {
        ui.setMaxRounds(limit);
        assert.equal(ui.quickMatch(), null);
        assert.match(h.said.pop(), /not started/);
    }
    assert.equal(h.started.length, 0);
});
test('a quick match asks first when a limit is set, valid or not, and only then', () => {
    const h = screen(), ui = h.ui, asked = [];
    Object.assign(ui, { quickMatchModel: () => ({ id: 1 }), slotToSetupEntry: s => s, showConfirm: (text, yes, o) => asked.push({ text, yes, o }) });
    assert.equal(ui.quickMatch(), 'started');
    assert.equal(asked.length, 0);
    for (const [value, says] of [['3', /Limit: 3 rounds/], ['abc', /Invalid round limit/]]) {
        h.started.length = 0;
        ui.setMaxRounds(value);
        assert.equal(ui.quickMatch(), null);
        assert.equal(h.started.length, 0, 'nothing starts before the answer');
        const q = asked.pop();
        assert.match(q.text, says); assert.match(q.text, /real time, without rounds/);
        q.yes();
        assert.equal(h.started.length, 1);
    }
});
test('a broken ending: the record is saved at once, a dialog stays, and it can be saved again', () => {
    for (const [running, says] of [[true, /could not end the match/], [false, /broke off/]]) {
        const h = screen(), ui = h.ui, asked = []; let saved = 0, hidden = 0;
        Object.assign(ui, { downloadTranscripts: () => { saved++; }, hideFinalWordsWait() { hidden++; throw new Error('gone'); }, showConfirm: (text, yes, o) => asked.push({ text, yes, o }) });
        ui.game.openAIAIManager = { transcripts: { matchId: 'm1' } };
        ui.arenaEndFailed(running);
        assert.equal(saved, 1);
        assert.equal(hidden, 1, 'the wait card goes first');
        assert.match(asked[0].text, says); assert.match(asked[0].text, /downloads/);
        asked[0].yes();
        assert.equal(saved, 2);
        ui._lastAutoSavedMatchId = 'm1';
        ui.showConfirm = () => { throw new Error('no dialog'); };
        ui.arenaEndFailed(running);
        assert.match(h.said.pop(), says, 'without a dialog, the plain notice');
        assert.equal(saved, 2, 'not twice when the results screen had saved it');
    }
});
test('the last look is taken before anything of the match is shown, and a broken setting is not swallowed', () => {
    const h = screen({ limit: false });
    h.ui.setMaxRounds('3');
    Object.assign(h.ui.game, { spectatorMode: true, openAIAIManager: { turnBased: true } });
    assert.throws(() => h.ui.setupSpectatorUI(), /not started/);
    h.ui._arenaConfig.maxRounds = 'abc';
    assert.throws(() => h.ui.roundOptions(true), /Invalid round limit/);
    assert.throws(() => h.ui.setupSpectatorUI(), /Invalid round limit/);
});
test('the page loads the limit and its start button goes through the check', () => {
    const page = read('index.html');
    assert.match(page, /<script src="js\/round-limit\.js\?v=\d+"/);
    assert.match(page.match(/<button[^>]*id="setupStartBtn"[^>]*>/)[0], /onclick="game\.ui\.startFromSetup\(\)"/);
});
test('a match the limit ended says so, and is saved even with auto-save off', () => {
    const h = screen(), mgr = h.ui.game.openAIAIManager = { turnBased: true, _roundLimit: { rounds: 3, reached: true } };
    assert.equal(h.ui.endedByRoundLimit(), true);
    assert.match(h.ui.summaryReasonText('manual'), /Round limit reached/);
    mgr._roundLimit.noModels = true;
    assert.match(h.ui.summaryReasonText('manual'), /No model left in play/);
    mgr._roundLimit.reached = false;
    assert.equal(h.ui.endedByRoundLimit(), false);
    assert.doesNotMatch(h.ui.summaryReasonText('manual'), /Round limit reached/);
    assert.match(read('js/ui.js'), /\(this\.autoSaveTranscriptsEnabled\(\) \|\| this\.endedByRoundLimit\(\)\) && this\._lastAutoSavedMatchId/);
});
test('the setting in words', () => {
    const h = screen();
    assert.equal(h.ui.roundLimitText(true), 'No limit');
    h.ui.setMaxRounds('3'); assert.equal(h.ui.roundLimitText(true), 'Limit: 3 rounds');
    h.ui.setMaxRounds('1'); assert.equal(h.ui.roundLimitText(true), 'Limit: 1 round');
    assert.equal(h.ui.roundLimitText(false), 'No limit (turn-based only)');
    h.ui.game.openAIAIManager = { turnBased: true, _roundNo: 2, _roundLimit: { rounds: 3 } };
    assert.equal(h.ui.roundText(), 'Round 2/3');
    h.ui.game.openAIAIManager._roundLimit = undefined; assert.equal(h.ui.roundText(), 'Round 2');
});
test('fail closed: no file, or a renamed method, and no way into a match with a limit starts one', async () => {
    const renamed = read('js/openai-ai.js').replace(/\bupdateTurnBased\b/g, 'updateRounds');
    for (const [options, why] of [[{ limit: false }, /js\/round-limit\.js/], [{ source: renamed }, /updateTurnBased/]]) {
        const h = screen(options);
        assert.equal(h.ui.startFromSetup(), 'started', 'without a limit nothing changes');
        h.started.length = 0;
        h.ui.setMaxRounds('3');
        h.ui.game.arenaSpec = { turnBased: true, setup: [] };
        assert.equal(h.ui.startFromSetup(), null);
        assert.equal(await h.ui.rematchArena(), null);
        h.ui.game.arenaSeries = { round: 1, total: 2 };
        await h.ui.startNextSeriesMatch();
        assert.equal(h.started.length, 0);
        assert.equal(h.said.length, 3);
        for (const s of h.said) { assert.match(s, /not started/); assert.match(s, why); }
        // And past those doors: the last look before round one.
        h.ui.game.spectatorMode = true; h.ui.game.openAIAIManager = { turnBased: true };
        assert.throws(() => h.ui.assertRoundLimit(), /not started/);
    }
});
