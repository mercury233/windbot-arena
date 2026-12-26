'use strict';

const { Notifications } = require('./notifications');

const childProcess = require('child_process');
const crypto = require('crypto');
const path = require('path');
const {
    getPublicArenaSettings,
    validateAndMergeArenaSettings,
} = require('./arena-settings');
const {
    buildChallengeMatchups,
    buildRankingEntries,
    buildRegressionMatchups,
    buildTagEntries,
    inspectConfiguration,
    loadBotConfigText,
} = require('./bot-config');
const { normalizeRank, responseMismatch } = require('./stats');

// M#… 与 T#… 分别创建 Match 和 Tag 房间，长度应小于 YGOPro / WindBot 的 20 字符房名字段。
const DUEL_ROOM_MIN = 100000000;
const DUEL_ROOM_MAX = 999999999;
const MAX_WINDBOT_OUTPUT_LENGTH = 2000000;
const SCORE_POLL_MS = 15000;
const SCHEDULE_POLL_MS = 1000;
const SETTLE_TIMEOUT_MS = 10 * 60 * 1000;
const WINDBOT_REQUEST_ATTEMPTS = 3;
const SRVPRO_READ_ATTEMPTS = 3;
const TRANSIENT_HTTP_STATUSES = new Set([408, 502, 503, 504]);
const WINDBOT_REQUEST_TIMEOUT_MS = 3000;
const USER_STOP_REASON = '用户从 Web 界面停止了测试';
const TERMINAL_RUN_STATUSES = new Set(['completed', 'stopped', 'failed', 'interrupted']);
const INTERRUPTION_ERROR_CODES = new Set([
    'SRVPRO_INSTANCE_CHANGED',
    'WINDBOT_UNAVAILABLE',
]);

function requestError(message, statusCode = 400) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function getServerInstanceId(response, body) {
    const bodyId = body?.serverInstanceId;
    const headerId = response.headers?.get?.('x-server-instance-id');
    const serverInstanceId = bodyId || headerId;
    if (typeof serverInstanceId !== 'string' || serverInstanceId === '') {
        throw new Error('SRVPro API 响应中没有有效的 serverInstanceId');
    }
    if (bodyId && headerId && bodyId !== headerId) {
        throw new Error('SRVPro API 响应中的 serverInstanceId 不一致');
    }
    return serverInstanceId;
}

function isAbortError(error) {
    return error?.name === 'AbortError' || error?.code === 'ABORT_ERR';
}

function sleep(milliseconds, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timeout);
            reject(signal.reason);
        };
        const timeout = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, milliseconds);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function fetchWithTimeout(url, timeoutMs, signal, options) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
    return fetch(url, { ...options, signal: combinedSignal });
}

function findNetworkErrorCode(error) {
    let current = error;
    while (current) {
        if (typeof current.code === 'string') {
            return current.code;
        }
        current = current.cause;
    }
    return null;
}

async function fetchSrvproApi(url, label, timeoutMs, signal) {
    try {
        return await fetchWithTimeout(url, timeoutMs, signal);
    } catch (error) {
        if (signal?.aborted) {
            throw signal.reason || error;
        }

        const endpoint = `${url.origin}${url.pathname}`;
        if (error?.name === 'TimeoutError') {
            throw new Error(
                `${label}请求超时（${timeoutMs / 1000} 秒）：${endpoint}；请确认 SRVPro 已启动且管理端口可访问`,
                { cause: error },
            );
        }

        const code = findNetworkErrorCode(error);
        const reason = {
            ECONNREFUSED: '目标拒绝连接（ECONNREFUSED），请确认 SRVPro 已启动且管理端口配置正确',
            ECONNRESET: '连接被目标重置（ECONNRESET）',
            ENETUNREACH: '目标网络不可达（ENETUNREACH）',
            EHOSTUNREACH: '目标主机不可达（EHOSTUNREACH）',
            ENOTFOUND: '无法解析目标主机名（ENOTFOUND）',
            EAI_AGAIN: '目标主机名解析暂时失败（EAI_AGAIN）',
        }[code] || (code ? `${error.message}（${code}）` : error.message);
        throw new Error(
            `${label}请求失败：${endpoint}；${reason || String(error)}`,
            { cause: error },
        );
    }
}

function makeHttpUrl(host, port, pathname = '/') {
    const url = new URL('http://localhost');
    url.hostname = host;
    url.port = String(port);
    url.pathname = pathname;
    return url;
}

function sanitizeEnvironment() {
    const result = {};
    const actualNames = new Map();
    for (const [name, value] of Object.entries(process.env)) {
        const normalized = name.toUpperCase();
        if (actualNames.has(normalized)) {
            delete result[actualNames.get(normalized)];
        }
        result[name] = value;
        actualNames.set(normalized, name);
    }
    return result;
}

function getRoomLaunchRate(context) {
    const configuredRate = context.settings.srvpro.roomsPerSecond ?? 1;
    return context.kind === 'tag' ? configuredRate / 2 : configuredRate;
}

function cacheRejection(source, reason, local) {
    if (reason === 'Log ID is already in use.') {
        return new Error(`${source}拒绝缓存日志：日志 ID 已被占用`);
    }
    const detail = reason === 'Debug is disabled.' ? 'Debug 未开启'
        : reason === 'DebugLogCache is disabled.' ? 'DebugLogCache 未开启'
        : reason || 'HTTP 409';
    const hint = local
        ? '若复用了其他任务的本地进程，请等所有任务结束后再启动分歧测试'
        : '请在远程服务开启 Debug=True 和 DebugLogCache=True 后重启';
    return new Error(`${source}拒绝缓存日志：${detail}。${hint}，或选择“不申请缓存”`);
}

function compareDuels([a, b], first) {
    const changes = {};
    const invalid = error => ({ outcome: 'invalid', error, ...changes });
    if (a.error || b.error) return invalid(a.error || b.error);
    if (![a, b].every(trace => ['C', 'O', 'draw'].includes(trace.winner))) return invalid('无法确认单局胜者');
    if (!a.verified || !b.verified || !a.seed || a.seed !== b.seed) return invalid('录像种子不一致');
    if (a.first !== first || b.first !== first) return invalid('先攻方不一致');
    if (!a.decks?.O || !b.decks?.O || !a.decks.C || !b.decks.C) return invalid('缺少卡组摘要');
    if (a.decks.O !== b.decks.O) return invalid('对手卡组内容或顺序不同');
    if (a.decks.C !== b.decks.C) {
        const current = a.challengerDeck;
        const old = b.challengerDeck;
        if (![current, old].every(deck => Array.isArray(deck?.main) && deck.main.length > 0
            && deck.main.length <= 256 && deck.main.every(Number.isSafeInteger) && deck.extra)) {
            return invalid('缺少有效的挑战者卡组明细');
        }
        const x = current.main;
        const y = old.main;
        if (x.length !== y.length) return invalid('挑战者主卡组数量不同');
        const positions = [];
        for (let i = 0; i < x.length; i++) {
            if (x[i] !== y[i]) positions.push(i + 1);
        }
        const extra = current.extra !== old.extra;
        if (!positions.length && !extra) return invalid('挑战者卡组明细与摘要不符');
        changes.deckChange = { positions, extra };
        if (positions.length > 5) {
            changes.deckChange.largeMainChange = true;
            return invalid('主卡组超过 5 个位置不同');
        }
        if (positions.length > 1) {
            // 最长公共子序列比原位匹配更长时，部分位置差异可能来自整段移动，不能逐位认定为换卡。
            const lcs = new Uint16Array(y.length + 1);
            for (const card of x) {
                let diagonal = 0;
                for (let j = 1; j <= y.length; j++) {
                    const above = lcs[j];
                    lcs[j] = card === y[j - 1] ? diagonal + 1 : Math.max(above, lcs[j - 1]);
                    diagonal = above;
                }
            }
            if (lcs[y.length] > x.length - positions.length) {
                changes.deckChange.largeMainChange = true;
                return invalid('主卡组疑似错位');
            }
        }
    }
    const length = Math.max(a.actions.length, b.actions.length);
    for (let i = 0; i < length; i++) {
        const x = a.actions[i];
        const y = b.actions[i];
        if (x && y && x[0] === y[0] && x[1] === y[1]) continue;
        const diff = { index: i + 1, current: x, old: y };
        changes.diff = diff;
        if (x?.[0] !== 'C' || y?.[0] !== 'C') {
            const mismatch = responseMismatch(diff);
            if (!changes.deckChange || (x && !['C', 'O'].includes(x[0])) || (y && !['C', 'O'].includes(y[0]))) {
                return { outcome: 'invalid', ...changes, ...mismatch };
            }
            if (x?.[0] === 'O' && y?.[0] === 'O') changes.opponentFirst = true;
            else changes.diffReason = mismatch.error;
        }
        break;
    }
    if (!changes.diff) {
        if (a.winner === b.winner) return { outcome: 'same', ...changes };
        if (!changes.deckChange) return invalid('响应一致但胜负不同');
        changes.diffReason = '响应一致但胜负不同';
    }
    const outcome = a.winner === 'C' && b.winner === 'O' ? 'gain'
        : a.winner === 'O' && b.winner === 'C' ? 'loss' : 'changed';
    return { outcome, ...changes };
}

class ArenaService {
    constructor(runtimeConfig, database) {
        this.runtimeConfig = runtimeConfig;
        this.database = database;
        this.notifications = new Notifications(database);
        this.pendingNotifications = new Set();
        this.contexts = new Map();
        this.localWindbots = new Map();
        this.revisions = {
            active: 0,
            runs: 0,
            system: 0,
        };
        this.windbotOutputs = {
            current: { active: false, output: '', updatedAt: null },
            old: { active: false, output: '', updatedAt: null },
        };
        this.windbotErrorLineBuffers = { current: '', old: '' };
    }

    initialize() {
        return this.database.markActiveRunsInterrupted();
    }

    inspectSystem() {
        const { settings } = this.database.getArenaSettings();
        const configurationBySrvpro = Object.fromEntries(settings.srvpros.map((srvpro) => [
            srvpro.id,
            inspectConfiguration(settings, srvpro),
        ]));
        const inspection = configurationBySrvpro[settings.srvpros[0].id];
        return {
            botConfigFingerprints: this.getBotConfigFingerprints(settings),
            configuration: inspection,
            configurationBySrvpro,
            endpoints: {
                web: `http://${this.runtimeConfig.listenHost}:${this.runtimeConfig.listenPort}`,
            },
            srvpros: settings.srvpros.map((srvpro) => ({
                duelPort: srvpro.duelPort,
                host: srvpro.host,
                id: srvpro.id,
                name: srvpro.name,
                statusPort: srvpro.statusPort,
            })),
            windbots: Object.fromEntries(
                Object.entries(settings.windbots).map(([name, instance]) => [name, {
                    host: instance.mode === 'local' ? '127.0.0.1' : instance.host,
                    mode: instance.mode,
                    port: instance.port,
                }]),
            ),
        };
    }

    getBotConfigFingerprints(settings) {
        return Object.fromEntries(Object.entries(settings.windbots).map(([name, instance]) => {
            try {
                const content = loadBotConfigText(instance, name === 'current' ? '新版' : '旧版');
                return [name, crypto.createHash('sha256').update(content).digest('hex')];
            } catch {
                return [name, null];
            }
        }));
    }

    getSettings() {
        const record = this.database.getArenaSettings();
        return getPublicArenaSettings(record.settings, record.updatedAt);
    }

    getRevisions() {
        return { ...this.revisions };
    }

    getSrvpro(settings, srvproId) {
        const srvpro = settings.srvpros.find((item) => item.id === srvproId);
        if (!srvpro) {
            throw requestError('SRVPro 实例不存在', 404);
        }
        return srvpro;
    }

    async listRooms(srvproId) {
        const { settings } = this.database.getArenaSettings();
        const srvpro = this.getSrvpro(settings, srvproId || settings.srvpros[0].id);
        let enableHalfwayWatch;
        let rooms;
        try {
            ({ enableHalfwayWatch, rooms } = await this.fetchRooms(srvpro));
        } catch (error) {
            throw requestError(`无法查询 SRVPro 房间: ${error.message}`, 502);
        }
        return {
            enableHalfwayWatch,
            fetchedAt: new Date().toISOString(),
            srvpro: {
                id: srvpro.id,
                name: srvpro.name,
            },
            rooms: rooms.map((room) => ({
                id: String(room.roomid ?? ''),
                mode: Number.isInteger(Number(room.roommode)) ? Number(room.roommode) : null,
                name: String(room.roomname ?? ''),
                players: Array.isArray(room.users)
                    ? room.users
                        .filter((user) => user && user.pos !== 7)
                        .sort((left, right) => left.pos - right.pos)
                        .slice(0, 4)
                        .map((user) => ({
                            name: String(user.name ?? ''),
                            position: Number(user.pos),
                            status: user.status && typeof user.status === 'object'
                                ? {
                                    lp: user.status.lp ?? null,
                                    score: user.status.score ?? null,
                                }
                                : null,
                        }))
                    : [],
                status: String(room.istart ?? ''),
            })),
        };
    }

    async updateHalfwayWatch(srvproId, enabled) {
        if (typeof enabled !== 'boolean') {
            throw requestError('是否允许观战必须是布尔值');
        }
        const record = this.database.getArenaSettings();
        const srvpro = this.getSrvpro(record.settings, srvproId || record.settings.srvpros[0].id);
        try {
            await this.setSrvproHalfwayWatch(srvpro, enabled);
        } catch (error) {
            throw requestError(`无法设置 SRVPro 观战选项: ${error.message}`, 502);
        }

        return {
            enableHalfwayWatch: enabled,
            srvpro: { id: srvpro.id, name: srvpro.name },
        };
    }

    getWindBotOutput(name) {
        if (!['current', 'old'].includes(name)) {
            throw requestError('未知的 WindBot 实例', 404);
        }
        const { settings } = this.database.getArenaSettings();
        const instance = settings.windbots[name];
        if (instance.mode === 'remote') {
            return {
                active: false,
                available: false,
                mode: 'remote',
                output: '',
                updatedAt: null,
            };
        }
        return {
            ...this.windbotOutputs[name],
            available: true,
            mode: 'local',
        };
    }

    appendWindBotOutput(name, output) {
        const entry = this.windbotOutputs[name];
        entry.output = `${entry.output}${output}`.slice(-MAX_WINDBOT_OUTPUT_LENGTH);
        entry.updatedAt = new Date().toISOString();
    }

    scanWindBotErrors(name, output, flush = false) {
        const lines = `${this.windbotErrorLineBuffers[name]}${output}`.split(/\r?\n/);
        this.windbotErrorLineBuffers[name] = flush ? '' : lines.pop();
        let recorded = false;
        for (const rawLine of lines) {
            const match = rawLine.match(/^\[\d{2}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\s+(.+)$/);
            if (!match) {
                continue;
            }
            // 本地 WindBot 由并发任务共享，stderr 无法可靠关联到具体 SRVPro 任务；
            // 少量误归属只影响冒烟提示，不值得为此限制任务并发或改造 WindBot 协议。
            for (const context of this.contexts.values()) {
                if (
                    context.kind !== 'tag'
                    || !context.running
                    || name !== 'current'
                    || context.settings.windbots.current.mode !== 'local'
                ) {
                    continue;
                }
                this.database.addEvent(
                    context.id,
                    'error',
                    'windbot-output-error',
                    `WindBot 输出错误: ${match[1]}`,
                );
                recorded = true;
            }
        }
        if (recorded) {
            this.markChanged('run-event');
        }
    }

    async updateSettings(input) {
        if (this.contexts.size > 0) {
            throw requestError('测试运行期间不能修改系统配置', 409);
        }
        const record = this.database.getArenaSettings();
        let settings;
        try {
            settings = validateAndMergeArenaSettings(input, record.settings);
        } catch (error) {
            throw requestError(error.message);
        }
        await this.fetchRemoteBotConfigs(settings);
        if (this.contexts.size > 0) {
            throw requestError('测试运行期间不能修改系统配置', 409);
        }
        const saved = this.database.saveArenaSettings(settings);
        this.markChanged('settings');
        return getPublicArenaSettings(saved.settings, saved.updatedAt);
    }

    async fetchRemoteBotConfigs(settings) {
        const sources = Object.entries(settings.windbots)
            .filter(([, instance]) => instance.mode === 'remote' && instance.botConfUrl)
            .map(async ([name, instance]) => {
                let response;
                try {
                    response = await fetchWithTimeout(instance.botConfUrl, 10000);
                } catch (error) {
                    throw requestError(
                        `${name === 'current' ? '新版' : '旧版'} bot.conf URL 获取失败: ${error.message}`,
                        502,
                    );
                }
                if (!response.ok) {
                    throw requestError(
                        `${name === 'current' ? '新版' : '旧版'} bot.conf URL 返回 HTTP ${response.status}`,
                        502,
                    );
                }
                const contentLength = Number(response.headers.get('content-length'));
                if (Number.isFinite(contentLength) && contentLength > 2 * 1024 * 1024) {
                    throw requestError(`${name === 'current' ? '新版' : '旧版'} bot.conf 超过 2 MB`, 502);
                }
                let content;
                try {
                    content = await response.text();
                } catch (error) {
                    throw requestError(
                        `${name === 'current' ? '新版' : '旧版'} bot.conf URL 读取失败: ${error.message}`,
                        502,
                    );
                }
                if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
                    throw requestError(`${name === 'current' ? '新版' : '旧版'} bot.conf 超过 2 MB`, 502);
                }
                if (!content.trim()) {
                    throw requestError(`${name === 'current' ? '新版' : '旧版'} bot.conf URL 返回了空内容`, 502);
                }
                return [name, content, content !== instance.botConfText];
            });
        const fetched = await Promise.all(sources);
        for (const [name, content] of fetched) {
            settings.windbots[name].botConfText = content;
        }
        return {
            changedCount: fetched.filter(([, , changed]) => changed).length,
            fetchedCount: fetched.length,
        };
    }

    async refreshBotConfigs() {
        const record = this.database.getArenaSettings();
        const settings = structuredClone(record.settings);
        const { changedCount, fetchedCount } = await this.fetchRemoteBotConfigs(settings);
        if (fetchedCount > 0) {
            this.database.saveArenaSettings(settings);
        }
        const inspection = inspectConfiguration(settings);
        this.markChanged('decks');
        return {
            botConfigFingerprints: this.getBotConfigFingerprints(settings),
            configuration: inspection,
            contentChanged: changedCount > 0,
            fetchedRemoteCount: fetchedCount,
        };
    }

    listDecks() {
        const { settings } = this.database.getArenaSettings();
        const inspection = inspectConfiguration(settings);
        return {
            currentDecks: inspection.currentDecks,
            oldDecks: inspection.oldDecks,
            regressionDecks: inspection.decks,
        };
    }

    createRun(input = {}) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw requestError('测试配置必须是对象');
        }
        const kind = input.kind || 'regression';
        const paired = kind === 'divergence';
        const logPolicy = input.logPolicy ?? 'changed';
        if (paired && !['off', 'changed', 'loss', 'all', 'flips'].includes(logPolicy)) {
            throw requestError('无效的日志保留策略');
        }
        if (!paired && !['challenge', 'ranking', 'regression', 'tag'].includes(kind)) {
            throw requestError('不支持的测试类型');
        }
        if (input.decks !== undefined && !Array.isArray(input.decks)) {
            throw requestError('decks 必须是卡组名称数组');
        }
        if (input.decks?.some((deck) => typeof deck !== 'string' || deck.trim() === '')) {
            throw requestError('卡组名称不能为空');
        }
        if (
            (paired || kind === 'challenge')
            && (typeof input.targetDeck !== 'string' || input.targetDeck.trim() === '')
        ) {
            throw requestError('挑战者卡组名称不能为空');
        }
        const challengerVersion = kind === 'challenge'
            ? input.challengerVersion || 'current'
            : null;
        if (kind === 'challenge' && !['current', 'old'].includes(challengerVersion)) {
            throw requestError('挑战者版本无效');
        }
        let gamesPerMatchup = 0;
        if (paired || kind === 'challenge' || kind === 'regression') {
            gamesPerMatchup = kind === 'challenge' && input.gamesPerMatchup === undefined
                ? 100
                : Number(input.gamesPerMatchup);
            if (!Number.isInteger(gamesPerMatchup) || gamesPerMatchup < 1 || gamesPerMatchup > 10000) {
                throw requestError(
                    `${kind === 'challenge' ? '每个对手' : '每个卡组'}的局数必须是 1 到 10000 之间的整数`,
                );
            }
        }

        const { settings } = this.database.getArenaSettings();
        const srvproId = typeof input.srvproId === 'string' && input.srvproId.trim()
            ? input.srvproId.trim()
            : settings.srvpros[0].id;
        const srvpro = this.getSrvpro(settings, srvproId);
        if (this.contexts.has(srvproId)) {
            throw requestError(`${srvpro.name} 已有测试正在运行`, 409);
        }
        const modeConfiguration = inspectConfiguration(settings, srvpro).modes[
            paired || (kind === 'challenge' && challengerVersion === 'old') ? 'challengeOld' : kind
        ];
        if (!modeConfiguration.valid) {
            throw requestError(`系统配置未完成：${modeConfiguration.issues.join('；')}`);
        }
        let matchups;
        let normalizedTargetDeck = null;
        try {
            if (paired || kind === 'challenge') {
                matchups = buildChallengeMatchups(
                    settings,
                    input.targetDeck,
                    input.decks,
                    paired ? 'current' : challengerVersion,
                    paired,
                );
                normalizedTargetDeck = matchups[0].competitors[0].deck;
            } else if (kind === 'ranking') {
                matchups = buildRankingEntries(settings, input.decks);
            } else if (kind === 'tag') {
                matchups = buildTagEntries(settings, input.decks);
            } else {
                matchups = buildRegressionMatchups(settings, input.decks);
            }
        } catch (error) {
            throw requestError(error.message);
        }
        const id = crypto.randomUUID();
        const stored = this.database.createRun({
            config: {
                ...(kind === 'challenge' ? { challengerVersion } : {}),
                ...(paired ? { logPolicy } : {}),
                duelServer: `${srvpro.host}:${srvpro.duelPort}`,
                srvproId,
                srvproName: srvpro.name,
                windbots: Object.fromEntries(
                    Object.entries(settings.windbots).map(([name, instance]) => [name, {
                        endpoint: `${instance.mode === 'local' ? '127.0.0.1' : instance.host}:${instance.port}`,
                        mode: instance.mode,
                    }]),
                ),
                selection: input.decks?.length ? 'selected' : 'all',
                targetDeck: normalizedTargetDeck,
            },
            createdAt: new Date().toISOString(),
            gamesPerMatchup,
            id,
            kind,
            matchups,
            srvproId,
        });
        const storedMatchupsByLabel = new Map(
            stored.matchups.map((matchup) => [matchup.label, matchup]),
        );

        const context = {
            abortController: new AbortController(),
            challengerVersion,
            logPolicy,
            finished: false,
            gamesPerMatchup,
            id,
            kind,
            latestObserved: new Map(),
            // 调度只使用创建时的对局快照，刷新 bot.conf 不应改变活动任务的卡组或启动参数。
            matchups: matchups.map((matchup) => ({
                ...matchup,
                id: storedMatchupsByLabel.get(matchup.label).id,
                launchedGames: 0,
            })),
            nextMatchupIndex: 0,
            nextRoomNumber: crypto.randomInt(
                DUEL_ROOM_MIN,
                DUEL_ROOM_MAX + 1,
            ),
            running: false,
            settings: {
                srvpro: structuredClone(srvpro),
                windbots: structuredClone(settings.windbots),
            },
            srvproId,
            stopReason: null,
            totalGames: kind === 'ranking' || kind === 'tag'
                ? 0
                : matchups.length * gamesPerMatchup,
        };
        this.contexts.set(srvproId, context);
        this.markChanged('created');
        context.done = this.execute(context);
        return stored;
    }

    createRegressionRun(input = {}) {
        return this.createRun({ ...input, kind: 'regression' });
    }

    async execute(context) {
        const { signal } = context.abortController;
        try {
            this.database.addEvent(context.id, 'info', 'preparing', '正在重启 SRVPro');
            this.markChanged('preparing');
            await this.rebootServer(context);
            this.database.addEvent(context.id, 'info', 'server-ready', 'SRVPro 已重启并恢复服务');
            this.markChanged('run-event');

            const instances = [['current', '新版', context.settings.windbots.current]];
            if (
                context.kind === 'divergence' || context.kind === 'regression'
                || (context.kind === 'challenge' && context.challengerVersion === 'old')
            ) {
                instances.push(['old', '旧版', context.settings.windbots.old]);
            }
            const readiness = instances.map(([name, label, instance]) => {
                const endpointHost = instance.mode === 'local' ? '127.0.0.1' : instance.host;
                if (instance.mode === 'remote') {
                    this.database.addEvent(
                        context.id,
                        'info',
                        'remote-windbot',
                        `${label}使用远程 WindBot ${endpointHost}:${instance.port}`,
                    );
                    this.markChanged('run-event');
                    return this.waitForWindBot(label, endpointHost, instance.port, null, signal);
                }
                const cacheLogs = context.kind === 'divergence' && context.logPolicy !== 'off';
                return this.ensureWindBot(name, label, instance, signal, cacheLogs);
            });
            await Promise.all(readiness);
            if (context.kind === 'divergence') {
                for (const [, label, instance] of instances) {
                    const local = instance.mode === 'local';
                    const cache = context.logPolicy !== 'off';
                    // 旧版会把所有路径当作启动请求，探测时不能携带任何 Bot 启动参数。
                    const path = cache ? '/logs/' + crypto.randomUUID().replaceAll('-', '') + '/save' : '/runbot';
                    const url = makeHttpUrl(local ? '127.0.0.1' : instance.host, instance.port, path);
                    const source = `${label} WindBot（${url.host}）`;
                    const response = await fetchWithTimeout(url, WINDBOT_REQUEST_TIMEOUT_MS, signal, {
                        method: cache ? 'POST' : 'GET',
                    });
                    const body = await response.json().catch(() => null);
                    if (cache && response.status === 409) throw cacheRejection(source, body?.message, local);
                    const expected = cache
                        ? response.status === 404 && body?.message === 'Log is unavailable.'
                        : response.status === 400 && typeof body?.message === 'string';
                    if (!expected || body?.success !== false) {
                        throw new Error(`${source}未通过${cache ? '日志缓存' : '启动'}接口检查（HTTP ${response.status}），请使用支持分歧测试的 WindBot 版本`);
                    }
                }
            }

            this.database.setRunStatus(context.id, 'running', {
                startedAt: new Date().toISOString(),
            });
            context.running = true;
            this.database.addEvent(
                context.id,
                'info',
                'running',
                `${instances.length === 2 ? '两套' : '新版'} WindBot 已就绪，开始创建对局`,
            );
            this.markChanged('running');
            if (context.kind === 'divergence') {
                await this.schedulePairs(context);
                await this.finish(context, context.gracefulStop ? 'stopped' : 'completed', '分歧测试已结束');
                return;
            }
            if (context.kind !== 'tag') {
                context.scorePoller = this.pollScores(context);
            }
            await this.scheduleGames(context);

            if (!context.gracefulStop && (context.kind === 'ranking' || context.kind === 'tag')) {
                throw new Error('无限测试的调度意外结束');
            }
            if (!context.gracefulStop) {
                this.database.setRunStatus(context.id, 'settling');
                this.database.addEvent(context.id, 'info', 'settling', '对局已全部创建，正在等待决斗完成');
                this.markChanged('settling');
            }
            const fullyObserved = await this.waitForResults(context);
            if (!fullyObserved) {
                this.database.addEvent(context.id, 'warning', 'settle-timeout', '等待决斗完成超时，已保留现有结果');
            }
            await this.finish(context, context.gracefulStop ? 'stopped' : 'completed',
                context.gracefulStop ? '所有对局已结束，测试已完成' : '测试已完成');
        } catch (error) {
            if (isAbortError(error) && context.stopReason) {
                await this.finish(context, 'stopped', context.stopReason);
                return;
            }
            const message = error?.message || String(error);
            if (INTERRUPTION_ERROR_CODES.has(error?.code)) {
                await this.finish(context, 'interrupted', `测试中断: ${message}`);
                return;
            }
            await this.finish(context, 'failed', `测试失败: ${message}`, message);
        }
    }

    ensureWindBot(name, label, instance, signal, cacheLogs = false) {
        let child = this.localWindbots.get(name);
        if (!child || child.exitCode !== null || child.startError || child.stopping) {
            child = this.startWindBot(name, label, instance, cacheLogs);
        }
        return this.waitForWindBot(label, '127.0.0.1', instance.port, child, signal);
    }

    startWindBot(name, label, instance, cacheLogs = false) {
        const child = childProcess.spawn(path.join(instance.runtimeDir, 'WindBot.exe'), [
            'ServerMode=True',
            `ServerPort=${instance.port}`,
            'Chat=False',
            ...(cacheLogs ? [
                'Debug=True',
                'DebugLogCache=True',
                'DebugPrintToConsole=False',
                'DebugLogSave=Warning',
            ] : []),
        ], {
            cwd: instance.runtimeDir,
            env: sanitizeEnvironment(),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this.localWindbots.set(name, child);
        this.windbotOutputs[name] = {
            active: true,
            output: '',
            updatedAt: new Date().toISOString(),
        };
        this.windbotErrorLineBuffers[name] = '';
        // .NET Framework WindBot 在 Windows 重定向输出时使用系统中文代码页，而不是 UTF-8。
        const captureOutput = (stream, outputPrefix, logPrefix, destination, scanErrors = false) => {
            const decoder = new TextDecoder('gbk');
            const write = (output, flush = false) => {
                if (output) {
                    this.appendWindBotOutput(name, `${outputPrefix}${output}`);
                    destination.write(`${logPrefix}${output}`);
                }
                if (scanErrors) {
                    this.scanWindBotErrors(name, output, flush);
                }
            };
            stream.on('data', (data) => write(decoder.decode(data, { stream: true })));
            stream.on('end', () => write(decoder.decode(), true));
        };
        captureOutput(child.stdout, '', `[${label}] `, process.stdout);
        captureOutput(child.stderr, '[错误] ', `[${label}:错误] `, process.stderr, true);
        child.on('error', (error) => {
            child.startError = error;
            this.appendWindBotOutput(name, `\n[启动失败] ${error.message}\n`);
        });
        child.on('exit', (code, signal) => {
            if (this.localWindbots.get(name) === child) {
                this.windbotOutputs[name].active = false;
                this.localWindbots.delete(name);
                this.appendWindBotOutput(name, `\n[进程已退出] code=${code}, signal=${signal || 'none'}\n`);
            }
            if (!child.stopping) {
                const error = new Error(
                    `${label} WindBot 进程在任务运行期间退出，code=${code}, signal=${signal || 'none'}`,
                );
                error.code = 'WINDBOT_UNAVAILABLE';
                for (const context of this.contexts.values()) {
                    const usesInstance = name === 'current'
                        || context.kind === 'divergence'
                        || context.kind === 'regression'
                        || (context.kind === 'challenge' && context.challengerVersion === 'old');
                    if (
                        context.running
                        && usesInstance
                        && context.settings.windbots[name]?.mode === 'local'
                        && !context.abortController.signal.aborted
                    ) {
                        context.abortController.abort(error);
                    }
                }
            }
            console.log(`[${label}] WindBot 已退出: code=${code}, signal=${signal}`);
        });
        return child;
    }

    stopLocalWindBots() {
        for (const child of this.localWindbots.values()) {
            if (child.exitCode === null && !child.stopping) {
                child.stopping = true;
                child.kill();
            }
        }
    }

    async waitForWindBot(label, host, port, child, signal) {
        const deadline = Date.now() + 15000;
        const url = makeHttpUrl(host, port);
        while (Date.now() < deadline) {
            if (child?.startError) {
                throw child.startError;
            }
            if (child && child.exitCode !== null) {
                throw new Error(`${label} WindBot 在 HTTP 服务就绪前退出，code=${child.exitCode}`);
            }
            try {
                await fetchWithTimeout(url, 1000, signal);
                return;
            } catch (error) {
                if (signal.aborted) {
                    throw signal.reason;
                }
                await sleep(250, signal);
            }
        }
        throw new Error(`${label} WindBot HTTP 服务在 15 秒内没有就绪: ${host}:${port}`);
    }

    async fetchRooms(srvpro, signal) {
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/getrooms');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        const response = await fetchSrvproApi(url, 'SRVPro 房间 API ', 5000, signal);
        if (!response.ok) {
            throw new Error(`房间 API 返回 HTTP ${response.status}`);
        }
        const body = await response.json();
        if (!Array.isArray(body.rooms)) {
            throw new Error('房间 API 响应中没有 rooms 数组');
        }
        if (typeof body.enableHalfwayWatch !== 'boolean') {
            throw new Error('房间 API 响应中没有有效的 enableHalfwayWatch');
        }
        return {
            enableHalfwayWatch: body.enableHalfwayWatch,
            rooms: body.rooms,
            serverInstanceId: getServerInstanceId(response, body),
        };
    }

    async setSrvproHalfwayWatch(srvpro, enabled, signal) {
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/halfwaywatch');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        url.searchParams.set('enabled', String(enabled));
        const response = await fetchSrvproApi(url, 'SRVPro 观战设置 API ', 5000, signal);
        if (!response.ok) {
            throw new Error(`观战设置 API 返回 HTTP ${response.status}`);
        }
        const body = await response.json();
        if (body?.enableHalfwayWatch !== enabled) {
            throw new Error('观战设置 API 未返回预期状态');
        }
        return getServerInstanceId(response, body);
    }

    async fetchRoomCount(srvpro, signal) {
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/getroomscount');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        const response = await fetchSrvproApi(url, 'SRVPro 房间计数 API ', 5000, signal);
        if (!response.ok) {
            const error = new Error(`房间计数 API 返回 HTTP ${response.status}`);
            error.httpStatus = response.status;
            throw error;
        }
        const body = await response.json();
        if (!Number.isSafeInteger(body?.count) || body.count < 0) {
            throw new Error('房间计数 API 响应中没有有效的 count');
        }
        return {
            count: body.count,
            serverInstanceId: getServerInstanceId(response, body),
        };
    }

    async queryScores(context, signal) {
        const srvpro = context.settings.srvpro;
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/getscores');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        const response = await fetchSrvproApi(url, 'SRVPro 排行 API ', 5000, signal);
        if (!response.ok) {
            throw new Error(`排行 API 返回 HTTP ${response.status}`);
        }
        const body = await response.json();
        if (!Array.isArray(body?.scores)) {
            throw new Error('排行 API 响应格式无效');
        }
        this.assertServerInstance(context, getServerInstanceId(response, body));
        const rank = body.scores.map((score, index) => {
            if (!score || typeof score !== 'object' || Array.isArray(score)) {
                throw new Error(`排行 API 的 scores[${index}] 不是对象`);
            }
            if (typeof score.name !== 'string') {
                throw new Error(`排行 API 的 scores[${index}].name 不是字符串`);
            }
            return [score.name, {
                combo: score.combo,
                flee: score.flee,
                lose: score.lose,
                win: score.win,
            }];
        });
        if (
            signal
            && (
                signal.aborted
                || context.finished
                || this.contexts.get(context.srvproId) !== context
            )
        ) {
            return;
        }
        this.receiveRank(context, rank);
    }

    recordScorePollError(context, error) {
        this.database.addEvent(
            context.id,
            'warning',
            'score-poll-error',
            `查询 SRVPro 排行失败: ${error.message}`,
        );
        this.markChanged('score-poll-error');
    }

    async pollScores(context, intervalMs = SCORE_POLL_MS) {
        const { signal } = context.abortController;
        while (
            !signal.aborted
            && !context.finished
            && this.contexts.get(context.srvproId) === context
        ) {
            try {
                await this.queryScores(context, signal);
            } catch (error) {
                if (signal.aborted || isAbortError(error)) {
                    return;
                }
                this.recordScorePollError(context, error);
            }
            try {
                await sleep(intervalMs, signal);
            } catch (error) {
                if (signal.aborted || isAbortError(error)) {
                    return;
                }
                throw error;
            }
        }
    }

    async getRoomCount(context) {
        const { count, serverInstanceId } = await this.fetchRoomCount(
            context.settings.srvpro,
            context.abortController.signal,
        );
        this.assertServerInstance(context, serverInstanceId);
        return count;
    }

    assertServerInstance(context, serverInstanceId) {
        if (!context.serverInstanceId) {
            throw new Error('任务尚未记录 SRVPro serverInstanceId');
        }
        if (serverInstanceId === context.serverInstanceId) {
            return;
        }
        const error = new Error(
            `SRVPro 实例已变化（${context.serverInstanceId} -> ${serverInstanceId}），服务可能在任务运行期间重启`,
        );
        error.code = 'SRVPRO_INSTANCE_CHANGED';
        if (!context.abortController.signal.aborted) {
            context.abortController.abort(error);
        }
        throw error;
    }

    async rebootServer(context, pollIntervalMs = 1000) {
        const srvpro = context.settings.srvpro;
        const previousServerInstanceId = (
            await this.fetchRoomCount(srvpro, context.abortController.signal)
        ).serverInstanceId;
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/message');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        url.searchParams.set('reboot', context.id);

        let response;
        let body;
        let responseRead = false;
        try {
            response = await fetchWithTimeout(url, 10000, context.abortController.signal);
            body = await response.text();
            responseRead = true;
        } catch (error) {
            if (context.abortController.signal.aborted) {
                throw context.abortController.signal.reason;
            }
            // SRVPro 会在写入 reboot 响应后立即退出，响应体可能在客户端读取完成前被截断。
        }
        if (responseRead) {
            if (!response.ok || body.includes('密码错误') || body.includes('reboot fail')) {
                throw new Error(`服务端拒绝重启: HTTP ${response.status} ${body}`);
            }
            if (!body.includes('reboot ok')) {
                throw new Error(`无法确认服务端重启: ${body}`);
            }
        }

        const deadline = Date.now() + 120000;
        let recoveredServerInstanceId = null;
        let consecutiveSuccesses = 0;
        await sleep(pollIntervalMs, context.abortController.signal);
        while (Date.now() < deadline) {
            try {
                const { serverInstanceId } = await this.fetchRoomCount(
                    srvpro,
                    context.abortController.signal,
                );
                if (serverInstanceId === previousServerInstanceId) {
                    recoveredServerInstanceId = null;
                    consecutiveSuccesses = 0;
                } else if (serverInstanceId === recoveredServerInstanceId) {
                    consecutiveSuccesses++;
                } else {
                    recoveredServerInstanceId = serverInstanceId;
                    consecutiveSuccesses = 1;
                }
                if (consecutiveSuccesses >= 2) {
                    context.serverInstanceId = recoveredServerInstanceId;
                    return;
                }
            } catch (error) {
                if (context.abortController.signal.aborted) {
                    throw context.abortController.signal.reason;
                }
                recoveredServerInstanceId = null;
                consecutiveSuccesses = 0;
            }
            await sleep(pollIntervalMs, context.abortController.signal);
        }
        throw new Error('服务端在重启后 120 秒内没有恢复');
    }

    nextDuelPassword(context) {
        const roomNumber = context.nextRoomNumber
            ?? crypto.randomInt(DUEL_ROOM_MIN, DUEL_ROOM_MAX + 1);
        context.nextRoomNumber = roomNumber === DUEL_ROOM_MAX
            ? DUEL_ROOM_MIN
            : roomNumber + 1;
        return `${context.kind === 'tag' ? 'T' : 'M'}#${roomNumber}`;
    }

    async addBot(context, competitor, password, options = {}, versionLabel = '') {
        const srvpro = context.settings.srvpro;
        const url = makeHttpUrl(competitor.endpointHost, competitor.endpointPort);
        url.searchParams.set('name', competitor.rankName);
        url.searchParams.set('host', srvpro.host);
        url.searchParams.set('port', String(srvpro.duelPort));
        url.searchParams.set('password', password);
        url.searchParams.set('deck', competitor.deck);
        url.searchParams.set('chat', 'false');
        for (const [key, value] of Object.entries(options)) url.searchParams.set(key, String(value));
        if (competitor.dialog) {
            url.searchParams.set('dialog', competitor.dialog);
        }
        let response;
        try {
            response = await fetchWithTimeout(
                url,
                WINDBOT_REQUEST_TIMEOUT_MS,
                context.abortController.signal,
            );
        } catch (error) {
            if (context.abortController.signal.aborted) {
                throw context.abortController.signal.reason;
            }
            const requestError = new Error(
                error?.name === 'TimeoutError'
                    ? `${competitor.rankName} 调用 WindBot 超时（${WINDBOT_REQUEST_TIMEOUT_MS / 1000} 秒）`
                    : `${competitor.rankName} 调用 WindBot 失败: ${error.message}`,
                { cause: error },
            );
            requestError.code = 'WINDBOT_REQUEST_FAILED';
            throw requestError;
        }
        if (!response.ok) {
            if (options.logid && response.status === 409) {
                const body = await response.json().catch(() => null);
                const error = cacheRejection(`${versionLabel} WindBot（${url.host}）`, body?.message, competitor.executionMode === 'local');
                error.code = 'WINDBOT_LOG_REJECTED';
                throw error;
            }
            if (response.status === 404) {
                const isChallengeTarget = context.kind === 'challenge'
                    && competitor.source === 'target';
                const error = new Error(isChallengeTarget
                    ? `挑战者卡组“${competitor.deck}”在对应的 WindBot 中不存在`
                    : `${competitor.rankName} 使用的卡组“${competitor.deck}”在对应的 WindBot 中不存在，请检查 bot.conf 与 WindBot 版本是否匹配`);
                error.code = 'WINDBOT_DECK_NOT_FOUND';
                throw error;
            }
            const error = new Error(`${competitor.rankName} 调用 WindBot 返回 HTTP ${response.status}`);
            if (context.kind === 'divergence' && TRANSIENT_HTTP_STATUSES.has(response.status)) {
                error.code = 'WINDBOT_REQUEST_FAILED';
            }
            throw error;
        }
    }

    async closeDuelRoom(context, password) {
        const srvpro = context.settings.srvpro;
        const url = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/message');
        url.searchParams.set('username', srvpro.username);
        url.searchParams.set('pass', srvpro.password);
        url.searchParams.set('kick', password);
        const response = await fetchSrvproApi(url, 'SRVPro 关房 API ', 5000);
        const body = await response.text();
        this.assertServerInstance(context, getServerInstanceId(response));
        if (!response.ok || body.includes('密码错误')) {
            throw new Error(`SRVPro 拒绝关闭房间: HTTP ${response.status} ${body}`);
        }
        if (!body.includes('kick ok') && !body.includes('room not found')) {
            throw new Error(`无法确认 SRVPro 已关闭房间: ${body}`);
        }
    }

    async launchRoom(context, players) {
        const roomsPerSecond = getRoomLaunchRate(context);
        const joinDelayMs = SCHEDULE_POLL_MS / (roomsPerSecond * players.length);
        for (let attempt = 1; attempt <= WINDBOT_REQUEST_ATTEMPTS; attempt++) {
            const password = this.nextDuelPassword(context);
            try {
                for (const player of players) {
                    await this.addBot(context, player, password);
                    await sleep(joinDelayMs, context.abortController.signal);
                }
                return;
            } catch (error) {
                let launchError = error;
                try {
                    await this.closeDuelRoom(context, password);
                } catch (cleanupError) {
                    if (!isAbortError(error)) {
                        launchError = new Error(
                            `${error.message}；关闭约战房间失败: ${cleanupError.message}`,
                            { cause: error },
                        );
                        launchError.code = cleanupError.code || error.code;
                    }
                }
                if (launchError.code !== 'WINDBOT_REQUEST_FAILED') {
                    throw launchError;
                }
                if (attempt === WINDBOT_REQUEST_ATTEMPTS) {
                    const unavailableError = new Error(
                        `WindBot 连续 ${WINDBOT_REQUEST_ATTEMPTS} 个约战房间请求失败: ${launchError.message}`,
                        { cause: launchError },
                    );
                    unavailableError.code = 'WINDBOT_UNAVAILABLE';
                    throw unavailableError;
                }
                await sleep(250, context.abortController.signal);
            }
        }
    }

    async launchMatchup(context, matchup) {
        const players = matchup.launchedGames % 2 === 0
            ? matchup.competitors
            : [...matchup.competitors].reverse();
        await this.launchRoom(context, players);
    }

    async launchRankingPair(context, entries) {
        const players = entries.map((entry) => entry.competitors[0]);
        if (Math.random() < 0.5) {
            players.reverse();
        }
        await this.launchRoom(context, players);
    }

    async launchTagGroup(context, entries) {
        const players = entries.map((entry) => entry.competitors[0]);
        for (let index = players.length - 1; index > 0; index--) {
            const swapIndex = Math.floor(Math.random() * (index + 1));
            [players[index], players[swapIndex]] = [players[swapIndex], players[index]];
        }
        await this.launchRoom(context, players);
    }

    async managePairLog(bot, id, save) {
        if (!id) return '未请求';
        const url = makeHttpUrl(bot.endpointHost, bot.endpointPort, '/logs/' + id + (save ? '/save' : ''));
        let status;
        for (let attempt = 0; attempt < 6; attempt++) {
            try {
                const response = await fetchWithTimeout(url, 3000, null, { method: save ? 'POST' : 'DELETE' });
                const body = await response.json().catch(() => null);
                if (response.status === 200) {
                    const expected = save ? ['Log saved.', 'Log already saved.'] : ['Log cache released.'];
                    if (body?.success !== true || !expected.includes(body.message)) return '日志接口响应异常';
                    return save ? '已保存' : '已释放';
                }
                status = 'HTTP ' + response.status;
                if (![202, 409, 500].includes(response.status)) break;
            } catch {
                status = '连接失败';
            }
            if (!save && status === '连接失败') break;
            if (attempt < 5) await sleep(200 * (attempt + 1));
        }
        return (save ? '保存失败 ' : '释放失败 ') + status;
    }

    // 每组按两个独立房间调度，让单房间实例也能串行完成配对。优雅停止时补齐已开始的组。
    async schedulePairs(context) {
        const { srvpro } = context.settings;
        const { signal } = context.abortController;
        const rate = getRoomLaunchRate(context);
        const pending = new Set();
        const traceUrl = makeHttpUrl(srvpro.host, srvpro.statusPort, '/api/dueltrace');
        traceUrl.searchParams.set('username', srvpro.username);
        traceUrl.searchParams.set('pass', srvpro.password);
        const retryRead = async read => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await read();
                } catch (error) {
                    signal.throwIfAborted();
                    const transient = error.cause || error.name === 'TimeoutError'
                        || TRANSIENT_HTTP_STATUSES.has(error.httpStatus);
                    if (!transient || attempt >= SRVPRO_READ_ATTEMPTS) throw error;
                    await sleep(250 * attempt, signal);
                }
            }
        };
        const readTrace = room => retryRead(async () => {
            const url = new URL(traceUrl);
            url.searchParams.set('room', room);
            const res = await fetchSrvproApi(url, 'SRVPro 分歧接口', 5000, signal);
            if (!res.ok) {
                const error = new Error('SRVPro 分歧接口不可用 HTTP ' + res.status);
                error.httpStatus = res.status;
                throw error;
            }
            this.assertServerInstance(context, getServerInstanceId(res));
            const result = await res.json();
            return res.status === 202 ? null : result;
        });
        const cleanupGames = async (games, retrying = false) => {
            for (let i = 0; i < games.length; i += 16) {
                const results = await Promise.allSettled(games.slice(i, i + 16).flatMap(game => [
                    this.closeDuelRoom(context, game.room),
                    this.managePairLog(game.bot, game.id, false),
                ]));
                if (retrying) {
                    signal.throwIfAborted();
                    const failed = results.find(result => result.status === 'rejected');
                    if (failed) throw failed.reason;
                }
            }
        };
        await readTrace('probe');
        let launched = 0;
        let partial;
        try {
            while (partial || pending.size || (!context.gracefulStop && launched < context.totalGames)) {
                signal.throwIfAborted();
                const count = await retryRead(() => this.getRoomCount(context));
                this.database.setRoomCount(context.id, count);
                const batch = [...pending];
                for (let offset = 0; offset < batch.length; offset += 12) {
                    const tasks = batch.slice(offset, offset + 12).map(async pair => {
                        for (const game of pair.games) {
                            if (game.trace) continue;
                            game.trace = await readTrace(game.room);
                            if (!game.trace && Date.now() - game.start > SETTLE_TIMEOUT_MS) {
                                await this.closeDuelRoom(context, game.room);
                                game.trace = { error: '等待单局结果超时' };
                            }
                        }
                        if (pair.games.length < 2 || pair.games.some(game => !game.trace)) return;
                        const traces = pair.games.map(game => game.trace);
                        const result = compareDuels(traces, pair.first);
                        const save = context.logPolicy === 'all' || result.outcome === 'invalid'
                            || result.outcome === 'loss'
                            || (context.logPolicy === 'changed' && result.outcome !== 'same')
                            || (context.logPolicy === 'flips' && result.outcome === 'gain');
                        const logs = await Promise.all(pair.games.map(async game => ({
                            id: game.id, status: await this.managePairLog(game.bot, game.id, save),
                        })));
                        const replays = {};
                        if (result.outcome !== 'same') {
                            if (traces[0].replay) replays.current = traces[0].replay;
                            if (traces[1].replay) replays.old = traces[1].replay;
                        }
                        this.database.recordPair(context.id, pair.matchup.id, {
                            ...result, logs, first: pair.first, seeds: pair.seeds, seed: traces[0].seed,
                            rooms: pair.games.map(game => game.room), winners: traces.map(trace => trace.winner),
                        }, replays);
                        pending.delete(pair);
                        this.markChanged('progress');
                    });
                    const failed = (await Promise.allSettled(tasks)).find(item => item.status === 'rejected');
                    if (failed) throw failed.reason;
                }
                let slots = Math.min(rate, srvpro.maxRooms - count);
                let attempted = false;
                while (slots-- > 0) {
                    if (!partial) {
                        if (context.gracefulStop || launched >= context.totalGames || pending.size >= srvpro.maxRooms) break;
                        const matchup = context.matchups[launched % context.matchups.length];
                        const seeds = [crypto.randomInt(1, 2147483648), crypto.randomInt(1, 2147483648)];
                        if (seeds[1] === seeds[0]) seeds[1] = seeds[0] === 1 ? 2 : 1;
                        partial = {
                            matchup, seeds, games: [], attempt: 1, first: matchup.launchedGames % 2 ? 'O' : 'C',
                            prefix: 'D#' + crypto.randomBytes(8).toString('hex'),
                        };
                        pending.add(partial);
                    }
                    const { matchup, games, first, seeds, prefix } = partial;
                    const [current, opponent] = matchup.competitors;
                    const bot = games.length ? matchup.oldTarget : current;
                    const room = prefix + (games.length ? 'b' : 'a');
                    const id = context.logPolicy === 'off' ? null : crypto.randomUUID().replaceAll('-', '');
                    const game = { bot, room, id, start: Date.now() };
                    games.push(game);
                    attempted = true;
                    try {
                        for (const [i, player] of [bot, opponent].entries()) {
                            await this.addBot(context, player, room, {
                                seed: seeds[i], hand: first === player.rankName ? 2 : 1, gofirst: first === player.rankName,
                                ...(!i && id ? { logid: id } : {}),
                            }, player === matchup.oldTarget ? '旧版' : '新版');
                        }
                    } catch (error) {
                        if (error.code === 'WINDBOT_LOG_REJECTED') game.id = null;
                        if (error.code !== 'WINDBOT_REQUEST_FAILED') throw error;
                        if (partial.attempt >= WINDBOT_REQUEST_ATTEMPTS) {
                            const unavailable = new Error(`WindBot 连续 ${partial.attempt} 次启动配对失败: ${error.message}`, { cause: error });
                            unavailable.code = 'WINDBOT_UNAVAILABLE';
                            throw unavailable;
                        }
                        // 超时的 Bot 仍可能入房。更换组 ID 后决斗种子也会改变，因此两盘都要重开。
                        await cleanupGames(games, true);
                        games.length = 0;
                        partial.attempt++;
                        partial.prefix = 'D#' + crypto.randomBytes(8).toString('hex');
                        await sleep(Math.max(250, 1000 / rate), signal);
                        break;
                    }
                    if (games.length === 2) {
                        matchup.launchedGames++;
                        launched++;
                        this.database.recordLaunch(context.id, [matchup.id]);
                        this.markChanged('progress');
                        partial = null;
                    }
                    await sleep(1000 / rate, signal);
                }
                if (!attempted && (pending.size || (!context.gracefulStop && launched < context.totalGames))) {
                    await sleep(500, signal);
                }
            }
        } finally {
            await cleanupGames([...pending].flatMap(pair => pair.games));
        }
    }

    async scheduleGames(context) {
        const { srvpro } = context.settings;
        const roomsPerSecond = getRoomLaunchRate(context);
        let consecutiveErrors = 0;
        let launchedGames = 0;
        while (
            context.kind === 'ranking'
            || context.kind === 'tag'
            || launchedGames < context.totalGames
        ) {
            if (context.gracefulStop) {
                return;
            }
            const pollStartedAt = Date.now();
            try {
                const roomCount = await this.getRoomCount(context);
                this.database.setRoomCount(context.id, roomCount);
                const availableRooms = Math.max(0, srvpro.maxRooms - roomCount);
                const toLaunch = Math.min(
                    availableRooms,
                    roomsPerSecond,
                    context.kind === 'ranking' || context.kind === 'tag'
                        ? roomsPerSecond
                        : context.totalGames - launchedGames,
                );

                for (let index = 0; index < toLaunch; index++) {
                    if (context.gracefulStop) {
                        return;
                    }
                    if (context.kind === 'ranking') {
                        const firstIndex = Math.floor(Math.random() * context.matchups.length);
                        let secondIndex = Math.floor(Math.random() * (context.matchups.length - 1));
                        if (secondIndex >= firstIndex) {
                            secondIndex++;
                        }
                        const entries = [context.matchups[firstIndex], context.matchups[secondIndex]];
                        await this.launchRankingPair(context, entries);
                        entries.forEach((entry) => { entry.launchedGames++; });
                        launchedGames++;
                        this.database.recordLaunch(context.id, entries.map((entry) => entry.id));
                        this.markChanged('progress');
                        continue;
                    }
                    if (context.kind === 'tag') {
                        const entries = Array.from({ length: 4 }, () => (
                            context.matchups[Math.floor(Math.random() * context.matchups.length)]
                        ));
                        await this.launchTagGroup(context, entries);
                        entries.forEach((entry) => { entry.launchedGames++; });
                        launchedGames++;
                        this.database.recordLaunch(context.id, entries.map((entry) => entry.id));
                        this.markChanged('progress');
                        continue;
                    }

                    let matchupIndex = context.nextMatchupIndex;
                    if (context.kind !== 'ranking') {
                        matchupIndex = -1;
                        for (let offset = 0; offset < context.matchups.length; offset++) {
                            const candidate = (context.nextMatchupIndex + offset) % context.matchups.length;
                            if (context.matchups[candidate].launchedGames < context.gamesPerMatchup) {
                                matchupIndex = candidate;
                                break;
                            }
                        }
                        if (matchupIndex === -1) {
                            break;
                        }
                    }
                    const matchup = context.matchups[matchupIndex];
                    await this.launchMatchup(context, matchup);
                    matchup.launchedGames++;
                    launchedGames++;
                    context.nextMatchupIndex = (matchupIndex + 1) % context.matchups.length;
                    this.database.recordLaunch(context.id, [matchup.id]);
                    this.markChanged('progress');
                }
                consecutiveErrors = 0;
            } catch (error) {
                if (context.abortController.signal.aborted) {
                    throw context.abortController.signal.reason;
                }
                if (
                    error?.code === 'WINDBOT_DECK_NOT_FOUND'
                    || error?.code === 'WINDBOT_UNAVAILABLE'
                ) {
                    throw error;
                }
                consecutiveErrors++;
                this.database.addEvent(context.id, 'warning', 'schedule-error', error.message);
                this.markChanged('schedule-error');
                if (consecutiveErrors >= 10) {
                    throw new Error('连续 10 次无法查询房间或创建 bot，已停止调度');
                }
            }
            if (
                context.kind !== 'ranking'
                && context.kind !== 'tag'
                && launchedGames >= context.totalGames
            ) {
                return;
            }
            const remainingPollMs = Math.max(0, SCHEDULE_POLL_MS - (Date.now() - pollStartedAt));
            await sleep(remainingPollMs, context.abortController.signal);
        }
    }

    async waitForResults(context) {
        const deadline = Date.now() + SETTLE_TIMEOUT_MS;
        let finalScoreErrorRecorded = false;
        let emptyPolls = 0;
        while (context.gracefulStop || Date.now() < deadline) {
            const complete = context.matchups.every(
                (matchup) => (context.latestObserved.get(matchup.id) || 0) >= context.gamesPerMatchup,
            );
            if (!context.gracefulStop && complete) {
                return true;
            }
            let roomCount;
            try {
                roomCount = await this.getRoomCount(context);
                this.database.setRoomCount(context.id, roomCount);
            } catch (error) {
                if (context.abortController.signal.aborted) {
                    throw context.abortController.signal.reason;
                }
            }
            emptyPolls = roomCount === 0 ? emptyPolls + 1 : 0;
            // WindBot 接受启动请求后可能尚未入房，优雅停止需再次确认房间仍为空。
            if (context.gracefulStop && emptyPolls < 2) {
                await sleep(SCHEDULE_POLL_MS, context.abortController.signal);
                continue;
            }
            if (roomCount === 0) {
                try {
                    if (context.kind !== 'tag') {
                        await this.queryScores(context, context.abortController.signal);
                    }
                } catch (error) {
                    if (context.abortController.signal.aborted) {
                        throw context.abortController.signal.reason;
                    }
                    if (!finalScoreErrorRecorded) {
                        this.recordScorePollError(context, error);
                        finalScoreErrorRecorded = true;
                    }
                    await sleep(SCHEDULE_POLL_MS, context.abortController.signal);
                    continue;
                }
                const completeAfterFinalQuery = context.matchups.every(
                    (matchup) => (context.latestObserved.get(matchup.id) || 0)
                        >= (context.gracefulStop ? matchup.launchedGames : context.gamesPerMatchup),
                );
                if (context.kind === 'tag' || completeAfterFinalQuery) {
                    return true;
                }
                this.database.addEvent(
                    context.id,
                    'warning',
                    'settle-empty-rooms',
                    'SRVPro 房间数已为 0，任务提前完成；可能有对局未被排行统计记录',
                );
                this.markChanged('run-event');
                return true;
            }
            await sleep(SCHEDULE_POLL_MS, context.abortController.signal);
        }
        return false;
    }

    receiveRank(context, rank) {
        const normalized = normalizeRank(rank);
        const receivedAt = this.database.recordRank(context.id, normalized, rank);

        const rankMap = new Map(normalized);
        for (const matchup of context.matchups) {
            const observed = matchup.competitors.map(
                (competitor) => rankMap.get(competitor.rankName)?.games || 0,
            );
            context.latestObserved.set(matchup.id, Math.min(...observed));
        }
        this.markChanged('rank');
        return { matchedRunId: context.id, receivedAt };
    }

    stopRun(runId, reason = USER_STOP_REASON) {
        const context = [...this.contexts.values()].find((item) => item.id === runId);
        if (!context) {
            throw requestError('该测试当前不在运行', 409);
        }
        if (!context.stopReason) {
            clearTimeout(context.stopTimer);
            context.stopReason = reason;
            context.queryScoresBeforeStop = reason === USER_STOP_REASON;
            this.database.setRunStatus(runId, 'stopping');
            this.database.addEvent(runId, 'warning', 'stopping', reason);
            context.abortController.abort(new DOMException(reason, 'AbortError'));
            this.markChanged('stopping');
        }
        return this.database.getRun(runId);
    }

    scheduleStopRun(runId, minutes) {
        const context = [...this.contexts.values()].find((item) => item.id === runId);
        if (!context || context.finished || !context.running || context.stopReason || context.gracefulStop) {
            throw requestError('只能为正在调度的任务设置定时停止', 409);
        }
        if (context.kind !== 'ranking' && context.kind !== 'tag') {
            throw requestError('定时停止仅适用于无限数量的模式');
        }
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
            throw requestError('定时停止时长必须是 1 到 10080 分钟之间的整数');
        }
        const stopAt = new Date(Date.now() + minutes * 60_000).toISOString();
        this.database.setRunStopAt(runId, stopAt);
        clearTimeout(context.stopTimer);
        context.stopTimer = setTimeout(() => {
            if (!context.finished && !context.stopReason && !context.gracefulStop) {
                this.gracefulStopRun(runId, '定时停止已到期：不再创建新对局，等待所有对局结束后完成统计');
            }
        }, minutes * 60_000);
        context.stopTimer.unref();
        this.database.addEvent(runId, 'info', 'scheduled-stop', `已设置 ${minutes} 分钟后优雅停止`);
        this.markChanged('scheduled-stop');
        return this.database.getRun(runId);
    }

    gracefulStopRun(runId, reason = '已请求优雅停止：不再创建新对局，等待所有对局结束后完成统计') {
        const context = [...this.contexts.values()].find((item) => item.id === runId);
        if (!context || context.finished) {
            throw requestError('该测试当前不在运行', 409);
        }
        if (!context.running) {
            return this.stopRun(runId);
        }
        if (!context.gracefulStop && !context.stopReason) {
            clearTimeout(context.stopTimer);
            context.gracefulStop = true;
            this.database.setRunStatus(runId, 'settling');
            this.database.addEvent(runId, 'info', 'settling', reason);
            this.markChanged('settling');
        }
        return this.database.getRun(runId);
    }

    updateRunNote(runId, note) {
        if (typeof note !== 'string' || note.length > 200) {
            throw requestError('备注必须是最多 200 个字符的文本', 400);
        }
        if (!this.database.setRunNote(runId, note.trim())) {
            throw requestError('运行记录不存在', 404);
        }
        this.markChanged('note');
        return this.database.getRun(runId);
    }

    clearReplays(runId) {
        const run = this.database.getRun(runId);
        if (!run) throw requestError('运行记录不存在', 404);
        if (run.kind !== 'divergence') throw requestError('仅分歧测试支持清理录像');
        if (!TERMINAL_RUN_STATUSES.has(run.status)) throw requestError('请在测试结束后清理录像', 409);
        const deleted = this.database.clearReplays(runId);
        if (deleted) this.revisions.runs++;
        return deleted;
    }

    deleteRun(runId) {
        const run = this.database.getRun(runId);
        if (!run) {
            throw requestError('运行记录不存在', 404);
        }
        if (!TERMINAL_RUN_STATUSES.has(run.status)) {
            throw requestError('运行中的任务不能删除，请先停止任务', 409);
        }
        if (!this.database.deleteRun(runId)) {
            throw requestError('运行记录不存在', 404);
        }
        this.revisions.runs++;
        return run;
    }

    async finish(context, status, reason, error = null) {
        if (context.finished) {
            return;
        }
        context.finished = true;
        clearTimeout(context.stopTimer);
        context.running = false;
        if (!context.abortController.signal.aborted) {
            context.abortController.abort(new DOMException('任务已结束', 'AbortError'));
        }
        await context.scorePoller;
        if (status === 'stopped' && context.queryScoresBeforeStop && context.scorePoller) {
            try {
                await this.queryScores(context);
            } catch (error) {
                this.recordScorePollError(context, error);
            }
        }
        this.database.setRunStatus(context.id, status, {
            error,
            finishedAt: new Date().toISOString(),
            stopReason: reason,
        });
        if (status !== 'stopped' || (context.gracefulStop && !context.stopReason)) {
            this.database.addEvent(
                context.id,
                status === 'failed' ? 'error' : 'info',
                status,
                reason,
            );
        }
        if (this.contexts.get(context.srvproId) === context) {
            this.contexts.delete(context.srvproId);
        }
        if (this.contexts.size === 0) {
            this.stopLocalWindBots();
        }
        this.markChanged(status);
        if (!(status === 'stopped' && context.stopReason === USER_STOP_REASON)) {
            const notification = (async () => {
                try {
                    await this.notifications.send(this.database.getRun(context.id));
                } catch {
                    // 通知等待期间，已结束的任务可能被用户删除。
                    if (!this.database.getRun(context.id)) return;
                    // Delivery errors can contain secret endpoint URLs; keep task logs generic.
                    this.database.addEvent(context.id, 'warning', 'notification-error', '任务已结束，但通知发送失败，请检查通知配置和网络');
                    this.markChanged('notification-error');
                }
            })();
            this.pendingNotifications.add(notification);
            try {
                await notification;
            } finally {
                this.pendingNotifications.delete(notification);
            }
        }
    }

    markChanged(reason) {
        if (reason === 'settings' || reason === 'decks') {
            this.revisions.system++;
            return;
        }
        this.revisions.active++;
        if (
            reason !== 'progress'
            && reason !== 'rank'
            && reason !== 'run-event'
            && reason !== 'schedule-error'
            && reason !== 'score-poll-error'
        ) {
            this.revisions.runs++;
        }
    }

    async shutdown() {
        const contexts = [...this.contexts.values()];
        if (contexts.length === 0) {
            this.stopLocalWindBots();
        }
        for (const context of contexts) {
            this.stopRun(context.id, 'Arena 服务正在关闭');
        }
        await Promise.all(contexts.map((context) => context.done));
        await Promise.all(this.pendingNotifications);
    }
}

module.exports = {
    compareDuels,
    ArenaService,
    getRoomLaunchRate,
    SCORE_POLL_MS,
    requestError,
};
