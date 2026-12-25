'use strict';
// "Check tool calls automatically": the check is a real request per model, so switched
// off nothing may be sent until somebody asks. Counted at a simulated model.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createSimulatedLlm } = require('./lib/simulated-llm.cjs');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

function seats(url, config) {
    const els = {}, scope = vm.createContext({ console, Math, Date, JSON, Map, Set, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
        fetch: (u, o) => fetch(u, o), navigator: { language: 'en' }, window: {}, location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', search: '' },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { getElementById: id => (id.startsWith('seatReady') ? null : (els[id] = els[id] || { classList: { toggle() {} }, style: {} })),
            querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, documentElement: {}, body: {} } });
    vm.runInContext(['js/i18n.js', 'js/openai-ai.js', 'js/ui.js', 'js/mcp-ui.js'].map(read).join('\n'), scope);
    const ui = Object.create(vm.runInContext('UIManager', scope).prototype);
    const models = ['sim-a', 'sim-b'].map(id => { const m = Object.assign(ui.makeArenaModel({}), { id, name: id, model: id, endpoint: url, provider: 'openai' }); ui.normalizeArenaModel(m); return m; });
    Object.assign(ui, { _setupMode: 'arena', game: {}, saveSetup() {}, renderMcpArenaNote() {}, msSyncRunbar() {},
        _arenaConfig: Object.assign({ models, count: 2, slots: models.map((m, i) => ({ civ: ['greek', 'persian'][i], control: m.id, prompt: null })) }, config) });
    const settled = async () => { for (let i = 0; i < 100; i++) { await new Promise(r => setTimeout(r, 10)); if (i > 8 && ![...(ui._seatChecks || new Map()).values()].some(c => c.state === 'checking')) return; } };
    return { ui, els, settled };
}
const count = sim => ['sim-a', 'sim-b'].map(id => sim.count(id, 'toolCheck'));
async function withSim(body) { const sim = createSimulatedLlm(), url = await sim.listen(); try { await body(sim, url); } finally { await sim.close(); } }

test('on, as before: one request a model, once, and the seats turn green', () => withSim(async (sim, url) => {
    const h = seats(url, {});
    assert.equal(h.ui.autoToolCheckEnabled(), true, 'the default');
    h.ui.refreshSeatReadiness();
    assert.equal(h.ui.arenaStartBlocked().length, 2, 'held back while the checks run');
    await h.settled(); h.ui.refreshSeatReadiness(); await h.settled();
    assert.deepEqual(count(sim), [1, 1]);
    assert.equal(h.ui.arenaStartBlocked().length, 0);
}));
test('off: nothing is sent however often the seats are drawn, and the match may start', () => withSim(async (sim, url) => {
    const h = seats(url, { autoToolCheck: false });
    for (let i = 0; i < 5; i++) h.ui.refreshSeatReadiness();
    await h.settled();
    assert.deepEqual(count(sim), [0, 0]);
    assert.equal(h.ui.arenaStartBlocked().length, 0);
    assert.match(h.ui.seatReadyHtml(h.ui.setupSlots()[0], 0), /retrySeatCheck\(0\)[\s\S]*not checked: click to check/);
}));
test('off: a click checks that model alone', () => withSim(async (sim, url) => {
    const h = seats(url, { autoToolCheck: false });
    h.ui.refreshSeatReadiness(); h.ui.retrySeatCheck(1);
    await h.settled();
    assert.deepEqual(count(sim), [0, 1]);
    assert.equal(h.ui.seatReadiness(h.ui.setupSlots()[1], 1).cls, 'ok');
}));
test('off: a check that failed, or a seat without a model, still holds the match back', () => withSim(async (sim, url) => {
    const h = seats(url, { autoToolCheck: false }), ms = h.ui._arenaConfig.models;
    ms[0].model = ''; ms[1].endpoint = url + '/nowhere';
    h.ui.refreshSeatReadiness();
    assert.equal(h.ui.arenaStartBlocked().length, 1, 'no model id');
    h.ui.retrySeatCheck(1); await h.settled();
    assert.equal(h.ui.arenaStartBlocked().length, 2);
}));
