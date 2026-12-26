'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ArenaService, compareDuels } = require('../server/arena-service');
const { ArenaDatabase } = require('../server/database');
const { createDefaultArenaSettings } = require('../server/arena-settings');

const trace = {
    verified: true, seed: 'seed', decks: { C: 'alpha', O: 'beta' }, replay: 'AQID',
    first: 'C', winner: 'C', actions: [['C', '01', 1]],
};
const loss = { ...trace, actions: [['C', '02', 1]], winner: 'O' };

test('challenger substitutions preserve positions, including duplicate cards', () => {
    const old = { ...trace, challengerDeck: { main: [1, 2, 2, 3, 4], extra: 'e' } };
    const current = { ...trace, decks: { C: 'new', O: 'beta' } };
    const compare = changes => compareDuels([
        { ...current, challengerDeck: { ...old.challengerDeck, ...changes } }, old,
    ], 'C');
    assert.deepEqual(compare({ main: [1, 8, 2, 9, 4] }), {
        outcome: 'same', deckChange: { positions: [2, 4], extra: false },
    });
    assert.deepEqual(compare({ main: [1, 2, 8, 3, 4], extra: 'new' }).deckChange, { positions: [3], extra: true });
    for (const main of [[1, 2, 3, 4, 9], [1, 9, 2, 2, 3]]) {
        const result = compare({ main });
        assert.equal(result.outcome, 'invalid');
        assert.equal(result.error, '主卡组疑似错位');
        assert.equal(result.deckChange.largeMainChange, true);
    }
    assert.equal(compare({ main: [1, 2, 3, 4] }).error, '挑战者主卡组数量不同');
    assert.equal(compareDuels([current, old], 'C').outcome, 'invalid');
    assert.equal(compareDuels([{ ...old, decks: { C: 'alpha', O: 'new' } }, old], 'C').error, '对手卡组内容或顺序不同');
});

test('only up to five unshifted main deck substitutions count toward win rates', t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const run = db.createRun({
        id: 'shift', kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
        gamesPerMatchup: 3, matchups: [{ label: 'Beta', aiLevel: 2, competitors: [] }],
    });
    const old = { ...loss, actions: [['O', '02', 1]], challengerDeck: { main: [1, 2, 3, 4, 5, 6], extra: 'e' } };
    for (const [main, outcome] of [
        [[7, 8, 9, 10, 11, 6], 'gain'],
        [[7, 8, 9, 10, 11, 12], 'invalid'],
        [[1, 2, 3, 4, 6, 5], 'invalid'],
    ]) {
        const current = { ...trace, actions: [['O', '01', 1]], decks: { C: 'new', O: 'beta' }, challengerDeck: { main, extra: 'new' } };
        const result = compareDuels([current, old], 'C');
        assert.equal(result.outcome, outcome);
        assert.equal(Boolean(result.deckChange.largeMainChange), outcome === 'invalid');
        assert.equal(Boolean(result.opponentFirst), outcome === 'gain');
        db.recordPair(run.id, run.matchups[0].id, { ...result, winners: [current.winner, old.winner] }, {});
    }
    assert.deepEqual(db.getRun(run.id).challengers, { current: { wins: 1, decided: 1 }, old: { wins: 0, decided: 1 } });
});

test('deck changes allow opponent, role, length and result differences in win rates', t => {
    const old = { ...loss, actions: [['O', '02', 1]], challengerDeck: { main: [1], extra: 'e' } };
    const current = { ...trace, actions: [['O', '01', 1]], decks: { C: 'new', O: 'beta' },
        challengerDeck: { ...old.challengerDeck, extra: 'new' } };
    const result = compareDuels([current, old], 'C');
    assert.equal(result.outcome, 'gain');
    assert.equal(result.opponentFirst, true);
    assert.deepEqual(result.deckChange, { positions: [], extra: true });
    assert.equal(compareDuels([old, current], 'C').outcome, 'loss');
    assert.equal(compareDuels([{ ...current, winner: 'O' }, old], 'C').outcome, 'changed');
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const run = db.createRun({
        id: 'differences', kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
        gamesPerMatchup: 6, matchups: [{ label: 'Beta', aiLevel: 2, competitors: [] }],
    });
    for (const [actions, reason, reversed] of [
        [[], '新版响应提前结束', '旧版响应提前结束'],
        [trace.actions, '同一步响应方不一致', '同一步响应方不一致'],
        [old.actions, '响应一致但胜负不同', '响应一致但胜负不同'],
    ]) {
        const changed = { ...current, actions };
        for (const [a, b, outcome, diffReason] of [[changed, old, 'gain', reason], [old, changed, 'loss', reversed]]) {
            const pair = compareDuels([a, b], 'C');
            assert.equal(pair.outcome, outcome);
            assert.equal(pair.diffReason, diffReason);
            assert.equal(pair.error, undefined);
            assert.equal(Boolean(pair.diff), actions !== old.actions);
            db.recordPair(run.id, run.matchups[0].id, { ...pair, winners: [a.winner, b.winner] }, {});
            const unchanged = compareDuels([{ ...a, decks: b.decks, challengerDeck: b.challengerDeck }, b], 'C');
            assert.equal(unchanged.outcome, 'invalid');
            assert.equal(unchanged.error, diffReason);
        }
    }
    assert.deepEqual(db.getRun(run.id).challengers, { current: { wins: 3, decided: 6 }, old: { wins: 3, decided: 6 } });
    assert.equal(compareDuels([{ ...current, actions: [], winner: 'O' }, old], 'C').outcome, 'changed');
    assert.equal(compareDuels([{ ...current, actions: [['?', '01', 1]] }, old], 'C').outcome, 'invalid');
});

function setupPairScheduler(t, runBot, readTrace) {
    const headers = { 'x-server-instance-id': 'test' };
    const challenger = { endpointHost: 'current.lan', endpointPort: 2398, rankName: 'C' };
    const context = {
        kind: 'divergence',
        settings: { srvpro: { host: 'srvpro.lan', statusPort: 7922, maxRooms: 1, roomsPerSecond: 100 } },
        abortController: new AbortController(), serverInstanceId: 'test', totalGames: 1, logPolicy: 'changed',
        matchups: [{
            id: 1, launchedGames: 0, oldTarget: { ...challenger, endpointHost: 'old.lan' },
            competitors: [challenger, { ...challenger, rankName: 'O' }],
        }],
    };
    const service = new ArenaService({}, {
        setRoomCount() {}, recordLaunch: t.mock.fn(), recordPair: t.mock.fn(),
    });
    const bots = [], closed = [], released = [];
    t.mock.method(global, 'fetch', async url => {
        if (url.pathname === '/api/getroomscount') return Response.json({ count: 0 }, { headers });
        if (url.pathname === '/api/dueltrace') {
            const room = url.searchParams.get('room');
            if (room === 'probe') return Response.json({}, { status: 202, headers });
            return readTrace ? readTrace(room, headers) : Response.json(trace, { headers });
        }
        if (url.pathname === '/api/message') {
            closed.push(url.searchParams.get('kick'));
            return new Response('kick ok', { headers });
        }
        if (url.pathname.startsWith('/logs/')) {
            released.push(url.pathname.slice('/logs/'.length));
            return Response.json({ success: true, message: 'Log cache released.' });
        }
        bots.push(Object.fromEntries(url.searchParams));
        return runBot(bots.length);
    });
    return { service, context, bots, closed, released };
}

test('a failed second room restarts both duels and counts only the replacement pair', async t => {
    const { service, context, bots, closed, released } = setupPairScheduler(t, n => {
        if (n === 4) throw new DOMException('timeout', 'TimeoutError');
        return Response.json({});
    });
    await service.schedulePairs(context);
    assert.equal(bots.length, 8);
    assert.deepEqual(closed, [bots[0].password, bots[2].password]);
    assert.notEqual(bots[0].password, bots[4].password);
    assert.equal(bots[6].password, bots[4].password.slice(0, -1) + 'b');
    assert.equal(new Set(released).size, 4);
    assert.deepEqual(released, bots.filter(bot => bot.logid).map(bot => bot.logid));
    assert.equal(service.database.recordLaunch.mock.callCount(), 1);
    assert.equal(service.database.recordPair.mock.callCount(), 1);
    assert.deepEqual(service.database.recordPair.mock.calls[0].arguments[2].rooms, [bots[4].password, bots[6].password]);
});

test('a log conflict cleans up both rooms but releases only the accepted log', async t => {
    const { service, context, bots, closed, released } = setupPairScheduler(t, n => n === 3
        ? Response.json({ message: 'Log ID is already in use.' }, { status: 409 })
        : Response.json({}));
    await assert.rejects(service.schedulePairs(context), /ID 已被占用/);
    assert.equal(bots.length, 3);
    assert.deepEqual(closed, [bots[0].password, bots[2].password]);
    assert.deepEqual(released, [bots[0].logid]);
});

test('repeated launch failures stop after three attempts and clean up each room', async t => {
    const { service, context, bots, closed } = setupPairScheduler(t, n => {
        if (n === 2) return new Response(null, { status: 502 });
        throw new TypeError('fetch failed');
    });
    await assert.rejects(service.schedulePairs(context), { code: 'WINDBOT_UNAVAILABLE' });
    assert.equal(new Set(closed).size, 3);
    assert.deepEqual(closed, bots.map(bot => bot.password));
    assert.equal(service.database.recordLaunch.mock.callCount(), 0);
});

test('transient trace failures retry the same room without relaunching bots', async t => {
    const reads = [];
    const { service, context, bots } = setupPairScheduler(t, () => Response.json({}), (room, headers) => {
        reads.push(room);
        if (reads.length === 1) throw new TypeError('fetch failed');
        if (reads.length === 2) return new Response(null, { status: 503 });
        return Response.json(trace, { headers });
    });
    await service.schedulePairs(context);
    assert.equal(bots.length, 4);
    assert.deepEqual(reads, [bots[0].password, bots[0].password, bots[0].password, bots[2].password]);
});

test('trace authentication errors fail without retry', async t => {
    const read = t.mock.fn(() => new Response(null, { status: 403 }));
    const { service, context } = setupPairScheduler(t, () => Response.json({}), read);
    await assert.rejects(service.schedulePairs(context), /HTTP 403/);
    assert.equal(read.mock.callCount(), 1);
});

test('a transient room count failure retries before launching any bots', async t => {
    const { service, context, bots } = setupPairScheduler(t, () => Response.json({}));
    const count = t.mock.method(service, 'getRoomCount', async () => 0);
    count.mock.mockImplementationOnce(async () => {
        throw new DOMException('timeout', 'TimeoutError');
    });
    await service.schedulePairs(context);
    assert.equal(bots.length, 4);
    assert.equal(count.mock.callCount(), 4);
});

test('log conflicts identify the WindBot version, endpoint and rejection reason', async t => {
    const service = new ArenaService({}, {});
    const context = { settings: { srvpro: {} }, abortController: new AbortController() };
    const bot = { endpointHost: '127.0.0.1', endpointPort: 2398, executionMode: 'local' };
    let message;
    t.mock.method(global, 'fetch', async () => Response.json({ message }, { status: 409 }));
    for (const [version, reason, expected] of [
        ['旧版', 'Debug is disabled.', /旧版 WindBot（127\.0\.0\.1:2398）拒绝缓存日志：Debug 未开启/],
        ['新版', 'DebugLogCache is disabled.', /新版 WindBot.*DebugLogCache 未开启/],
        ['旧版', 'Log ID is already in use.', /旧版 WindBot.*ID 已被占用/],
    ]) {
        message = reason;
        await assert.rejects(service.addBot(context, bot, 'room', { logid: 'abc' }, version), expected);
    }
});

test('generic 200 replies cannot confirm log persistence or release', async t => {
    const service = new ArenaService({}, {});
    const bot = { endpointHost: 'old.lan', endpointPort: 2398 };
    t.mock.method(global, 'fetch', async () => Response.json({ success: true, message: 'Bot started.' }));
    for (const save of [true, false]) {
        assert.equal(await service.managePairLog(bot, 'id', save), '日志接口响应异常');
    }
});

test('filtered pair export keeps its position when new results arrive between pages', t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const run = db.createRun({
        id: 'export', kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
        gamesPerMatchup: 100, matchups: [{ label: 'Beta', aiLevel: null, competitors: [] }],
    });
    const matchup = run.matchups[0].id;
    for (let i = 0; i < 55; i++) db.recordPair(run.id, matchup, { outcome: 'loss', i }, {});
    db.recordPair(run.id, matchup, { outcome: 'same' }, {});
    const first = db.listPairs(run.id, 0, 'loss');
    assert.equal(first.length, 50);
    assert.deepEqual(db.listPairs(run.id, 20, 'loss', undefined, 20), first.slice(20, 40));
    db.recordPair(run.id, matchup, { outcome: 'loss', i: 55 }, {});
    const next = db.listPairs(run.id, 0, 'loss', first.at(-1).id);
    assert.deepEqual(next.map(pair => pair.i), [4, 3, 2, 1, 0]);
});

test('pair summaries count each version independently and multiple filters form a union', t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const run = db.createRun({
        id: 'summary', kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
        gamesPerMatchup: 6, matchups: [{ label: 'Beta', aiLevel: 2, competitors: [] }],
    });
    for (const [outcome, winners] of [
        ['same', ['C', 'C']], ['same', ['O', 'O']], ['loss', ['O', 'C']],
        ['gain', ['C', 'O']], ['changed', ['C', 'draw']], ['invalid', ['O', 'C']],
    ]) db.recordPair(run.id, run.matchups[0].id, { outcome, winners }, {});
    db.migrate();
    const summary = db.getRun(run.id);
    assert.equal(summary.matchups[0].counts.same, 2);
    assert.deepEqual(summary.challengers, { current: { wins: 3, decided: 5 }, old: { wins: 2, decided: 4 } });
    const flips = db.listPairs(run.id, 0, 'loss,gain');
    assert.deepEqual(flips.map(pair => pair.outcome), ['gain', 'loss']);
    assert.deepEqual(db.listPairs(run.id, 0, 'loss,gain', flips[0].id), flips.slice(1));
    assert.equal(db.listPairs(run.id, 0, '').length, 6);
});

test('response mismatches distinguish both roles and missing responses in new and historical pairs', t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const run = db.createRun({
        id: 'mismatch', kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
        gamesPerMatchup: 5, matchups: [{ label: 'Beta', aiLevel: 2, competitors: [] }],
    });
    for (const [current, old, reason] of [
        ['O', 'O', '对手先分歧'],
        ['C', 'O', '同一步响应方不一致'],
        ['O', 'C', '同一步响应方不一致'],
        [null, 'C', '新版响应提前结束'],
        ['O', null, '旧版响应提前结束'],
    ]) {
        const result = compareDuels([
            { ...trace, actions: current ? [[current, '01', 1]] : [] },
            { ...trace, actions: old ? [[old, '02', 1]] : [] },
        ], 'C');
        assert.equal(result.outcome, 'invalid');
        assert.equal(result.error, reason);
        if (current === 'C') assert.equal(result.errorDetail, '新版对局由挑战者响应，旧版对局由对手响应');
        if (old === 'C' && current === 'O') assert.equal(result.errorDetail, '新版对局由对手响应，旧版对局由挑战者响应');
        assert.ok(reason.length <= 12);
        db.recordPair(run.id, run.matchups[0].id, {
            outcome: 'invalid', diff: result.diff, error: '对手先分歧或响应序列未对齐',
        }, {});
        const [historical] = db.listPairs(run.id, 0, 'invalid');
        assert.equal(historical.error, reason);
        assert.equal(historical.errorDetail, result.errorDetail);
    }
});

test('clear replays only removes the selected finished run’s recordings, including legacy links', t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const service = new ArenaService({}, db);
    for (const id of ['selected', 'other']) {
        const run = db.createRun({
            id, kind: 'divergence', config: {}, createdAt: new Date().toISOString(),
            gamesPerMatchup: 2, matchups: [{ label: 'Beta', aiLevel: 2, competitors: [] }],
        });
        for (const outcome of ['gain', 'loss']) {
            db.recordPair(id, run.matchups[0].id, {
                outcome, replays: ['current', 'old'], logs: [{ id: 'a' }, { id: 'b' }], seeds: [12, 34],
            }, { current: 'AQID', old: 'BAU=' });
        }
        assert.throws(() => service.clearReplays(id), { statusCode: 409 });
        db.setRunStatus(id, 'completed');
    }
    assert.throws(() => service.clearReplays('missing'), { statusCode: 404 });
    const before = db.listPairs('selected', 0, '');
    assert.deepEqual(db.getRun('selected').replayUsage, { count: 4, bytes: 10 });
    assert.equal(service.clearReplays('selected'), 4);
    assert.equal(service.clearReplays('selected'), 0);
    assert.deepEqual(db.getRun('selected').replayUsage, { count: 0, bytes: 0 });
    assert.deepEqual(db.listPairs('selected', 0, ''), before.map(pair => ({ ...pair, replays: [] })));
    assert.deepEqual(db.getRun('other').replayUsage, { count: 4, bytes: 10 });
});

test('unchanged decks require aligned challenger responses for a divergence', () => {
    assert.equal(compareDuels([trace, trace], 'C').outcome, 'same');
    assert.equal(compareDuels([trace, loss], 'C').outcome, 'gain');
    assert.equal(compareDuels([loss, trace], 'C').outcome, 'loss');
    assert.equal(compareDuels([trace, { ...loss, winner: 'C' }], 'C').outcome, 'changed');
    for (const change of [
        { first: 'O' }, { seed: 'wrong' }, { verified: false }, { decks: {} },
        { actions: [] }, { winner: 'O' }, { actions: [['O', '01', 1]] }, { error: 'RETRY' },
    ]) assert.equal(compareDuels([trace, { ...trace, ...change }], 'C').outcome, 'invalid');
});

test('single room pairs use separate log IDs, await save retries and persist results', async t => {
    const db = new ArenaDatabase(':memory:');
    t.after(() => db.close());
    const settings = createDefaultArenaSettings();
    Object.assign(settings.srvpros[0], {
        host: 'srvpro.lan', password: 'secret', username: 'arena', maxRooms: 1, roomsPerSecond: 100,
    });
    for (const [key, bot] of Object.entries(settings.windbots)) {
        Object.assign(bot, {
            host: key + '.lan', mode: 'remote',
            botConfText: '!Alpha\nName=Alpha Deck=Alpha Dialog=default\n!Beta\nName=Beta Deck=Beta Dialog=default',
        });
    }
    db.saveArenaSettings(settings);
    const service = new ArenaService({}, db);
    service.rebootServer = async context => { context.serverInstanceId = 'test'; };
    service.waitForWindBot = async () => {};
    service.getRoomCount = async () => 0;
    service.notifications.send = async () => {};
    const bots = [], logs = [];
    let legacy = true;
    t.mock.method(global, 'fetch', async (url, options) => {
        if (url.pathname === '/api/dueltrace') {
            const room = url.searchParams.get('room');
            const challenger = bots.find(b => b.password === room && b.name === 'C');
            const result = challenger?.hand === '1' ? { ...trace, first: 'O' } : room.endsWith('a') ? trace : loss;
            return Response.json(result, {
                status: room === 'probe' ? 202 : 200, headers: { 'x-server-instance-id': 'test' },
            });
        }
        if (url.pathname.startsWith('/logs/')) {
            if (!bots.some(bot => bot.logid && url.pathname.includes(bot.logid))) {
                assert.equal(url.search, '');
                assert.equal(options.method, 'POST');
                if (legacy && url.hostname === 'old.lan') return new Response(null, { status: 200 });
                return Response.json({ success: false, message: 'Log is unavailable.' }, { status: 404 });
            }
            logs.push([url.pathname, options.method]);
            if (logs.length === 1) return Response.json({ success: false }, { status: 202 });
            return Response.json({ success: true, message: options.method === 'DELETE' ? 'Log cache released.' : 'Log saved.' });
        }
        bots.push({ ...Object.fromEntries(url.searchParams), host: url.hostname });
        return Response.json({ success: true });
    });
    const input = { kind: 'divergence', targetDeck: 'Alpha', decks: ['Alpha'], gamesPerMatchup: 2 };
    const refused = service.createRun(input);
    await service.contexts.get(refused.srvproId).done;
    assert.match(db.getRun(refused.id).error, /旧版 WindBot.*未通过日志缓存接口检查.*200/);
    assert.equal(bots.length, 0);
    legacy = false;
    const run = service.createRun(input);
    await service.contexts.get(run.srvproId).done;
    const result = db.getRun(run.id);
    assert.equal(result.status, 'completed', result.error);
    assert.deepEqual(result.counts, { gain: 1, same: 1 });
    assert.equal(result.observedGames, 2);
    assert.equal(JSON.stringify(result).includes('secret'), false);
    assert.deepEqual(bots.slice(0, 4).map(b => b.host), ['current.lan', 'current.lan', 'old.lan', 'current.lan']);
    assert.deepEqual(bots.map(b => b.hand), ['2', '1', '2', '1', '1', '2', '1', '2']);
    assert.ok(bots.every(b => b.gofirst === String(b.hand === '2')));
    assert.ok(bots.every(b => b.chat === 'false' && !('dialog' in b)));
    assert.equal(bots[0].seed, bots[2].seed);
    assert.equal(bots[1].seed, bots[3].seed);
    assert.notEqual(bots[0].seed, bots[1].seed);
    assert.notEqual(bots[0].password, bots[2].password);
    assert.match(bots[0].password, /^D#[0-9a-f]{16}a$/);
    assert.equal(bots[2].password, bots[0].password.slice(0, -1) + 'b');
    assert.notEqual(bots[0].logid, bots[2].logid);
    assert.equal(bots[1].logid, undefined);
    assert.equal(logs.length, 5);
    assert.ok(logs.slice(0, 3).every(([path, method]) => path.endsWith('/save') && method === 'POST'));
    assert.ok(logs.slice(3).every(([, method]) => method === 'DELETE'));
    assert.deepEqual(db.listPairs(run.id, 0, 'same')[0].replays, []);
    const [pair] = db.listPairs(run.id, 0, 'gain');
    assert.equal(pair.diff.index, 1);
    assert.deepEqual(db.getReplay(run.id, pair.id, 'old'), Buffer.from([1, 2, 3]));
    assert.equal(db.getReplay('other', pair.id, 'old'), undefined);
    assert.deepEqual(pair.logs.map(item => item.id), [bots[0].logid, bots[2].logid]);
    assert.ok(pair.logs.every(item => item.status === '已保存'));
    db.deleteRun(run.id);
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM divergence_replays').get().n, 0);
    assert.deepEqual(db.listPairs(run.id, 0, ''), []);
});
