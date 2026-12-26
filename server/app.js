'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { validateAndMergeArenaSettings } = require('./arena-settings');

const STATE_HEARTBEAT_MS = 5000;

function createApp(config, database, arenaService, shutdownSignal) {
    const app = express();
    app.disable('x-powered-by');
    app.use(express.json({ limit: '1mb' }));
    app.use('/api', (request, response, next) => {
        response.set('Cache-Control', 'no-store');
        next();
    });

    app.get('/api/system', (request, response) => {
        response.json(arenaService.inspectSystem());
    });

    app.get('/api/srvpro/rooms', async (request, response, next) => {
        try {
            response.json(await arenaService.listRooms(request.query.srvproId));
        } catch (error) {
            next(error);
        }
    });

    app.put('/api/srvpro/halfwaywatch', async (request, response, next) => {
        try {
            response.json(await arenaService.updateHalfwayWatch(
                request.body.srvproId,
                request.body.enabled,
            ));
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/windbots/:name/output', (request, response, next) => {
        try {
            response.json(arenaService.getWindBotOutput(request.params.name));
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/settings', (request, response) => {
        response.json(arenaService.getSettings());
    });

    app.put('/api/settings', async (request, response, next) => {
        try {
            response.json(await arenaService.updateSettings(request.body));
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/notifications/test', async (request, response) => {
        const { settings: existing } = database.getArenaSettings();
        let settings;
        try {
            if (request.body?.mode !== 'webhook') throw new Error('请选择 Webhook 模式');
            settings = validateAndMergeArenaSettings({ ...existing, notifications: request.body }, existing).notifications;
        } catch (error) {
            response.status(400).json({ error: error.message });
            return;
        }
        const srvproId = existing.srvpros[0].id;
        try {
            await arenaService.notifications.deliver({
                title: 'WindBot Arena · 测试通知',
                body: `这是一条测试通知（${srvproId}）`,
                runId: 'notification-test', status: 'completed',
                finishedAt: new Date().toISOString(), srvproId, note: '这是一条测试通知',
            }, settings);
            response.json({ message: '测试通知请求已成功发送，请在接收端确认。' });
        } catch {
            response.status(502).json({ error: '测试通知发送失败，请检查 URL、模板、HTTP 请求头和网络。' });
        }
    });

    app.get('/api/decks', (request, response, next) => {
        try {
            response.json(arenaService.listDecks());
        } catch (error) {
            error.statusCode = 503;
            next(error);
        }
    });

    app.post('/api/decks/refresh', async (request, response, next) => {
        try {
            response.json(await arenaService.refreshBotConfigs());
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/runs', (request, response) => {
        const requestedLimit = Number(request.query.limit) || 30;
        const limit = Math.min(100, Math.max(1, Math.trunc(requestedLimit)));
        const requestedOffset = Number(request.query.offset) || 0;
        const offset = Math.max(0, Math.trunc(requestedOffset));
        const kind = typeof request.query.kind === 'string' && request.query.kind || null;
        response.json({
            runs: database.listRuns(limit, offset, kind),
            total: database.getRunCount(kind),
        });
    });

    app.get('/api/runs/active', (request, response) => {
        response.json({
            runs: database.findActiveRuns().map((run) => database.getRun(run.id)),
        });
    });

    app.get('/api/runs/:id/pairs/:pair/:version', (request, response) => {
        const { id, pair, version } = request.params;
        const replay = database.getReplay(id, pair, version);
        if (!replay) return response.status(404).json({ error: '录像不存在' });
        response.attachment(`pair-${Number(pair)}-${version}.yrp`).send(replay);
    });

    app.get('/api/runs/:id/pairs', (request, response) => {
        const offset = Number(request.query.offset || 0);
        if (!Number.isSafeInteger(offset) || offset < 0) {
            return response.status(400).json({ error: '分页位置无效' });
        }
        const before = Number(request.query.before ?? Number.MAX_SAFE_INTEGER);
        if (!Number.isSafeInteger(before) || before < 1) {
            return response.status(400).json({ error: '配对 ID 无效' });
        }
        const limit = Number(request.query.limit ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
            return response.status(400).json({ error: '每页条数必须是 1 到 50 之间的整数' });
        }
        response.json({ pairs: database.listPairs(request.params.id, offset, String(request.query.outcome || ''), before, limit) });
    });

    app.get('/api/runs/:id', (request, response) => {
        const run = database.getRun(request.params.id);
        if (!run) {
            response.status(404).json({ error: '测试记录不存在' });
            return;
        }
        response.json({ run });
    });

    app.post('/api/runs', (request, response, next) => {
        try {
            const run = arenaService.createRun(request.body);
            response.status(202).json({ run });
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/runs/:id/schedule-stop', (request, response, next) => {
        try {
            response.status(202).json({ run: arenaService.scheduleStopRun(request.params.id, request.body?.minutes) });
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/runs/:id/graceful-stop', (request, response, next) => {
        try {
            response.status(202).json({ run: arenaService.gracefulStopRun(request.params.id) });
        } catch (error) {
            next(error);
        }
    });

    app.post('/api/runs/:id/stop', (request, response, next) => {
        try {
            response.status(202).json({ run: arenaService.stopRun(request.params.id) });
        } catch (error) {
            next(error);
        }
    });

    app.put('/api/runs/:id/note', (request, response, next) => {
        try {
            response.json({ run: arenaService.updateRunNote(request.params.id, request.body?.note) });
        } catch (error) {
            next(error);
        }
    });

    app.delete('/api/runs/:id/replays', (request, response, next) => {
        try {
            response.json({ deleted: arenaService.clearReplays(request.params.id) });
        } catch (error) {
            next(error);
        }
    });

    app.delete('/api/runs/:id', (request, response, next) => {
        try {
            arenaService.deleteRun(request.params.id);
            response.status(204).end();
        } catch (error) {
            next(error);
        }
    });

    app.get('/api/events', (request, response) => {
        response.set({
            'Cache-Control': 'no-cache',
            'Content-Type': 'text/event-stream',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        response.flushHeaders();
        const writeState = (event) => {
            response.write(`event: ${event}\ndata: ${JSON.stringify({
                at: new Date().toISOString(),
                revisions: arenaService.getRevisions(),
            })}\n\n`);
        };
        writeState('ready');

        if (shutdownSignal?.aborted) {
            response.end();
            return;
        }

        const heartbeat = setInterval(() => writeState('heartbeat'), STATE_HEARTBEAT_MS);
        const notify = (payload) => response.write(`event: notification\ndata: ${JSON.stringify(payload)}\n\n`);
        arenaService.notifications?.on('notification', notify);
        let closed = false;
        const cleanup = () => {
            if (closed) {
                return;
            }
            closed = true;
            clearInterval(heartbeat);
            arenaService.notifications?.off('notification', notify);
            shutdownSignal?.removeEventListener('abort', closeForShutdown);
        };
        const closeForShutdown = () => {
            cleanup();
            response.end();
            response.destroy();
        };
        shutdownSignal?.addEventListener('abort', closeForShutdown, { once: true });
        request.on('close', cleanup);
    });

    const clientDist = path.join(config.rootDir, 'dist');
    if (config.clientDevUrl) {
        app.use((request, response, next) => {
            if (request.method === 'GET' && !request.path.startsWith('/api/')) {
                response.redirect(307, new URL(request.originalUrl, config.clientDevUrl).toString());
                return;
            }
            next();
        });
    } else if (fs.existsSync(path.join(clientDist, 'index.html'))) {
        app.use(express.static(clientDist, {
            setHeaders(response, filePath) {
                if (path.basename(filePath) === 'index.html') {
                    response.set('Cache-Control', 'no-cache');
                } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
                    response.set('Cache-Control', 'public, max-age=31536000, immutable');
                }
            },
        }));
        app.use((request, response, next) => {
            if (request.method === 'GET' && !request.path.startsWith('/api/')) {
                response.set('Cache-Control', 'no-cache');
                response.sendFile(path.join(clientDist, 'index.html'));
                return;
            }
            next();
        });
    } else {
        app.get('/', (request, response) => {
            response.status(503).type('text').send('Web 界面尚未构建，请运行 npm run build');
        });
    }

    app.use((error, request, response, next) => {
        if (response.headersSent) {
            next(error);
            return;
        }
        const statusCode = error.statusCode || 500;
        if (statusCode >= 500) {
            console.error(error.stack || error.message);
        }
        response.status(statusCode).json({ error: error.message || '服务器内部错误' });
    });
    return app;
}

module.exports = { createApp };
