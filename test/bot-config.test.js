'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
    buildChallengeMatchups,
    buildRankingEntries,
    buildRegressionMatchups,
    buildTagEntries,
    getRegressionCatalog,
    inspectConfiguration,
    parseBotConfig,
} = require('../server/bot-config');
const { createDefaultArenaSettings } = require('../server/arena-settings');

const botConfig = `
!Dragon Bot
Name=Dragon Deck=Dragon Dialog=dragon
AI_LV4
!Quoted Bot
Name=Quoted Deck='Deck With Spaces'
AI_LV2
!Beginner Bot
AI_LV1
Name=Beginner Deck=Beginner Dialog=beginner
!Unleveled Bot
Name=Unleveled Deck=Unleveled
!Manual Bot
Name=Manual Deck=SELECT_DECKFILE Dialog=manual
`;

test('configuration inspection reports incomplete settings without throwing', () => {
    const settings = createDefaultArenaSettings();
    const result = inspectConfiguration(settings);

    assert.equal(result.valid, false);
    assert.equal(result.modes.ranking.valid, false);
    assert.ok(result.issues.includes('SRVPro 地址未配置'));
    assert.ok(result.issues.includes('新版 WindBot 运行目录未配置'));
    assert.ok(result.issues.includes('新版 bot.conf 路径未配置'));
});

test('parseBotConfig parses supported entries and filters manual bots', () => {
    const bots = parseBotConfig(botConfig);
    assert.deepEqual([...bots.keys()], ['Dragon', 'Deck With Spaces', 'Beginner', 'Unleveled']);
    assert.deepEqual(bots.get('Dragon'), {
        aiLevel: 4,
        deck: 'Dragon',
        label: 'Dragon Bot',
    });
    assert.equal(bots.get('Beginner').aiLevel, 1);
    assert.equal(bots.get('Unleveled').aiLevel, null);
});

test('parseBotConfig skips malformed quoted decks without accepting partial names', () => {
    const bots = parseBotConfig(`!Unclosed
Name=A Deck='Deck With Spaces
!Trailing characters
Name=B Deck='Deck'Extra Dialog=default
!Empty
Name=C Deck=''
!Valid with options
Name=D Deck='Valid Deck' Dialog=default
!Valid at end
Name=E Deck='Last Deck'`);

    assert.deepEqual([...bots.keys()], ['Valid Deck', 'Last Deck']);
});

test('buildRegressionMatchups creates generalized competitors', (context) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'windbot-arena-bots-'));
    context.after(() => fs.rmSync(tempDir, { force: true, recursive: true }));
    const currentDir = path.join(tempDir, 'current');
    const oldDir = path.join(tempDir, 'old');
    for (const runtimeDir of [currentDir, oldDir]) {
        fs.mkdirSync(runtimeDir);
        fs.writeFileSync(path.join(runtimeDir, 'WindBot.exe'), 'fixture');
    }
    const currentBotConf = path.join(tempDir, 'current.conf');
    const oldBotConf = path.join(tempDir, 'old.conf');
    fs.writeFileSync(currentBotConf, botConfig);
    fs.writeFileSync(oldBotConf, botConfig.replace('Dragon Bot', 'Legacy Dragon'));

    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfPath: currentBotConf,
        runtimeDir: currentDir,
    };
    settings.windbots.old = {
        ...settings.windbots.old,
        botConfPath: oldBotConf,
        runtimeDir: oldDir,
    };
    const matchups = buildRegressionMatchups(settings, ['Dragon']);

    assert.equal(matchups.length, 1);
    assert.equal(matchups[0].competitors[0].rankName, '新-Dragon Bot');
    assert.equal(matchups[0].competitors[1].rankName, '旧-Legacy Dragon');
    assert.equal(matchups[0].aiLevel, 4);
    assert.ok(matchups[0].competitors.every(bot => !('dialog' in bot)));

    const [challengeMatchup] = buildChallengeMatchups(
        settings,
        'Dragon — Legacy Dragon',
        ['Deck With Spaces'],
        'old',
    );
    assert.equal(challengeMatchup.competitors[0].endpointPort, 2398);
    assert.equal(challengeMatchup.competitors[0].executionMode, 'local');
    assert.equal(challengeMatchup.competitors[1].endpointPort, 2399);
    assert.equal(challengeMatchup.competitors[1].executionMode, 'local');

    const manualDeck = 'ManualExecutorWithAnExtremelyLongName';
    const manual = buildChallengeMatchups(settings, manualDeck, []).at(-1);
    assert.equal(manual.competitors[0].deck, manualDeck);
    assert.equal(manual.competitors[1].deck, manualDeck);
    assert.equal(manual.competitors[0].rankName, 'ManualExecutorWithA');
    assert.equal(manual.competitors[1].rankName, '对手-ManualExecutorWi');
});

test('remote WindBot uses pasted bot.conf and remote endpoint', () => {
    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    settings.windbots.old = {
        ...settings.windbots.old,
        botConfText: botConfig.replace('Dragon Bot', 'Legacy Dragon'),
        host: 'windbot-old.lan',
        mode: 'remote',
    };
    const [matchup] = buildRegressionMatchups(settings, ['Dragon']);
    assert.equal(matchup.competitors[0].endpointHost, 'windbot-current.lan');
    assert.equal(matchup.competitors[0].executionMode, 'remote');
    assert.ok(matchup.competitors.every(bot => !('dialog' in bot)));
});

test('catalog sorts AI levels descending while bulk selection excludes AI_LV1', () => {
    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    settings.windbots.old = {
        ...settings.windbots.old,
        botConfText: botConfig,
        host: 'windbot-old.lan',
        mode: 'remote',
    };
    const catalog = getRegressionCatalog(settings);
    assert.deepEqual(catalog.map((item) => item.deck), [
        'Dragon',
        'Deck With Spaces',
        'Beginner',
        'Unleveled',
    ]);
    const matchups = buildRegressionMatchups(settings, []);
    assert.deepEqual(matchups.map((item) => item.label), [
        'Dragon',
        'Deck With Spaces',
        'Unleveled',
    ]);
    assert.equal(buildRegressionMatchups(settings, ['Beginner'])[0].label, 'Beginner');
});

test('challenge shares the target rank and keeps opponent bot names', () => {
    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    settings.windbots.old = {
        ...settings.windbots.old,
        botConfText: botConfig.replace('Dragon Bot', 'Legacy Dragon'),
        host: 'windbot-old.lan',
        mode: 'remote',
    };
    const matchups = buildChallengeMatchups(settings, 'ManualExecutor', []);

    assert.deepEqual(matchups.map((item) => item.label), [
        'Dragon',
        'Deck With Spaces',
        'Unleveled',
        'ManualExecutor',
    ]);
    assert.equal(matchups[0].competitors[0].deck, 'ManualExecutor');
    assert.ok(!('dialog' in matchups[0].competitors[0]));
    assert.equal(matchups.at(-1).competitors[1].deck, 'ManualExecutor');
    assert.equal(matchups[0].competitors[0].endpointHost, 'windbot-current.lan');
    assert.equal(matchups[0].competitors[0].rankName, 'ManualExecutor');
    assert.equal(matchups[0].competitors[1].rankName, 'Dragon Bot');
    assert.ok(matchups.every((item) => item.competitors[0].rankName === 'ManualExecutor'));
    assert.equal(matchups.at(-1).competitors[1].rankName, '对手-ManualExecutor');
    assert.equal(new Set(matchups.flatMap((item) => item.competitors.map((bot) => bot.rankName))).size, 5);

    const [oldTargetMatchup] = buildChallengeMatchups(
        settings,
        'Dragon — Legacy Dragon',
        ['Deck With Spaces'],
        'old',
    );
    assert.equal(oldTargetMatchup.competitors[0].deck, 'Dragon');
    assert.equal(oldTargetMatchup.competitors[0].endpointHost, 'windbot-old.lan');
    assert.equal(oldTargetMatchup.competitors[0].botLabel, 'Legacy Dragon');
    assert.equal(oldTargetMatchup.competitors[1].endpointHost, 'windbot-current.lan');
    assert.equal(oldTargetMatchup.competitors[1].botLabel, 'Quoted Bot');

    const beginnerMatchups = buildChallengeMatchups(settings, 'Beginner', []);
    assert.ok(beginnerMatchups.some((item) => item.label === 'Beginner'));

    const aliasSettings = structuredClone(settings);
    aliasSettings.windbots.current.botConfText += `
!艾克莉西娅-阿不思
Name=艾克莉西娅 Deck=Albaz Dialog=ecclesia.zh-CN
AI_LV4
`;
    const [albazMatchup] = buildChallengeMatchups(
        aliasSettings,
        'Albaz — 艾克莉西娅-阿不思',
        ['Dragon'],
    );
    assert.equal(albazMatchup.competitors[0].deck, 'Albaz');
    assert.equal(albazMatchup.competitors[0].rankName, 'Albaz');

    const deck = 'LightswornShaddoldinosour';
    settings.windbots.current.botConfText += `\n!奇異果\nName=奇異果 Deck=${deck} Dialog=kiwi.zh-TW\n`;
    const challenges = buildChallengeMatchups(settings, deck, ['Dragon', deck]);
    for (const { competitors: [target] } of challenges) {
        assert.equal(target.deck, deck);
        assert.equal(target.rankName, '挑战-奇異果');
    }
    assert.equal(challenges[1].competitors[1].rankName, '奇異果');
});

test('rank names respect WindBot UTF-16 limits and remain unique after shortening', () => {
    const settings = createDefaultArenaSettings();
    const prefix = 'a'.repeat(18);
    settings.windbots.current = {
        ...settings.windbots.current,
        mode: 'remote',
        host: 'windbot-current.lan',
        botConfText: botConfig + `\n!${prefix}b\nName=B Deck=B Dialog=b\n!${prefix}😀\nName=C Deck=C Dialog=c\n`,
    };
    const [manual] = buildChallengeMatchups(settings, prefix + '😀', ['B']);
    assert.equal(manual.competitors[0].rankName, prefix);
    assert.equal(manual.competitors[1].rankName, prefix + 'b');
    assert.throws(() => buildChallengeMatchups(settings, 'Dragon', ['C']), /超过 19 个 UTF-16/);
    assert.throws(() => buildChallengeMatchups(settings, prefix + 'bc', ['B']), /重复的排行榜名称/);
});

test('ranking creates one current WindBot entry per selected deck', () => {
    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    const entries = buildRankingEntries(settings, ['Dragon', 'Beginner']);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].competitors.length, 1);
    assert.equal(entries[0].competitors[0].source, 'current');
    assert.equal(entries[0].competitors[0].rankName, 'Dragon Bot');
    assert.equal(entries[1].competitors[0].rankName, 'Beginner Bot');
    assert.notEqual(entries[0].competitors[0].rankName, entries[1].competitors[0].rankName);
    assert.throws(() => buildRankingEntries(settings, ['Dragon']), /至少需要两个卡组/);
});

test('tag smoke test creates one current WindBot entry for each candidate deck', () => {
    const settings = createDefaultArenaSettings();
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    const entries = buildTagEntries(settings, [
        'Dragon',
        'Deck With Spaces',
        'Beginner',
        'Unleveled',
    ]);

    assert.deepEqual(entries.map((entry) => entry.label), [
        'Dragon',
        'Deck With Spaces',
        'Beginner',
        'Unleveled',
    ]);
    assert.ok(entries.every((entry) => entry.competitors.length === 1));
    assert.ok(entries.every((entry) => entry.competitors[0].source === 'current'));
    assert.equal(buildTagEntries(settings, ['Dragon']).length, 1);
});

test('current-only modes remain available when the old WindBot is not configured', () => {
    const settings = createDefaultArenaSettings();
    settings.srvpros[0] = {
        ...settings.srvpros[0],
        host: 'srvpro.lan',
        password: 'password',
        username: 'admin',
    };
    settings.windbots.current = {
        ...settings.windbots.current,
        botConfText: botConfig,
        host: 'windbot-current.lan',
        mode: 'remote',
    };
    const inspection = inspectConfiguration(settings);
    assert.equal(inspection.modes.challenge.valid, true);
    assert.equal(inspection.modes.challengeOld.valid, false);
    assert.equal(inspection.modes.ranking.valid, true);
    assert.equal(inspection.modes.tag.valid, true);
    assert.equal(inspection.modes.regression.valid, false);
    assert.equal(inspection.currentDecks.length, 4);
    assert.equal(inspection.oldDecks.length, 0);
});
