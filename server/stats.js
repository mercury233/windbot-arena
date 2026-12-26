'use strict';

function calculateStats(raw) {
    const win = Number(raw?.win) || 0;
    const lose = Number(raw?.lose) || 0;
    const flee = Number(raw?.flee) || 0;
    const combo = Number(raw?.combo) || 0;
    // SRVPro 在异常断开时独立累加 flee，它不是与胜负互斥的第三种赛果。
    const games = win + lose;
    return {
        combo,
        flee,
        games,
        lose,
        win,
    };
}

function normalizeRank(rank) {
    if (!Array.isArray(rank)) {
        throw new Error('rank 不是数组');
    }
    return rank.map((entry, index) => {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
            throw new Error(`rank[${index}] 不是 [名称, 统计]`);
        }
        if (!entry[1] || typeof entry[1] !== 'object' || Array.isArray(entry[1])) {
            throw new Error(`rank[${index}] 的统计不是对象`);
        }
        return [entry[0], calculateStats(entry[1])];
    });
}

function responseMismatch({ current, old }) {
    if (!current && old) return { error: '新版响应提前结束', errorDetail: '旧版对局仍有响应，新版对局已无后续响应' };
    if (!old && current) return { error: '旧版响应提前结束', errorDetail: '新版对局仍有响应，旧版对局已无后续响应' };
    if (current?.[0] === 'O' && old?.[0] === 'O') {
        return { error: '对手先分歧', errorDetail: '首次差异出现在两盘对手提交的响应中' };
    }
    const roles = { C: '挑战者', O: '对手' };
    const currentRole = roles[current?.[0]];
    const oldRole = roles[old?.[0]];
    if (currentRole && oldRole && currentRole !== oldRole) {
        return {
            error: '同一步响应方不一致',
            errorDetail: `新版对局由${currentRole}响应，旧版对局由${oldRole}响应`,
        };
    }
    return { error: '响应方未知' };
}

module.exports = { calculateStats, normalizeRank, responseMismatch };
