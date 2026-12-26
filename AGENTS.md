# WindBot Arena 项目说明

WindBot Arena 是一个自托管的 Node.js 对战实验控制台。它通过网页管理实验，调用 WindBot Server 向用户选择的专用 SRVPro 实例创建对局，按实验模式查询累计排行或单局记录，并把配置、实验过程、统计和选定的录像保存到 SQLite。

## 技术结构

- `client/`：Vue 3 + Naive UI 前端，通过同源 JSON API 和 Server-Sent Events 与服务端通信；SSE 心跳只传递分域版本索引，前端按变化获取 `system`、运行列表或活动任务。
- `server/app.js`：网站、API 和实时事件入口。
- `server/arena-service.js`：SRVPro 重启、WindBot 生命周期、房间调度及结果等待。
- `server/arena-settings.js`：存储在 SQLite 中的业务配置模型、校验和敏感字段脱敏。
- `server/database.js` 与 `server/migrations/`：SQLite 数据访问和启动迁移，分歧配对与录像见 `005_divergence.sql`。
- `server/bot-config.js`：解析 `bot.conf`，构建各模式的对局和端点快照。
- `client/src/PairResults.vue` 负责分歧统计、明细筛选、导出和录像管理，各模式共用 `ResultExport.vue` 的导出菜单。

服务启动阶段只有监听地址、HTTP 端口和 SQLite 路径属于环境基础信息。SRVPro、WindBot 和调度参数都应通过网页配置并保存在 SQLite，不要重新引入 `settings.js` 一类项目配置文件。

WindBot 有两种运行方式：

- 本地模式：Arena 负责启动和关闭 `WindBot.exe`，并直接读取本地 `bot.conf`。
- 远程模式：用户手动运行 WindBot Server，Arena 通过 HTTP 调用。用户在网页粘贴 `bot.conf` 或通过 URL 获取内容，保存在 SQLite。

所有模式启动 Bot 时均传入 `chat=false` 并省略 `dialog`，由 WindBot 使用自身默认配置。解析 `bot.conf` 时忽略可选的 `Dialog=`，无需检查本地对话文件。`competitors.dialog` 保留历史值，新记录为 `NULL`。

Arena 自动生成唯一房名，同一房间的所有 Bot 使用相同的完整密码。新旧回归、卡组挑战和胜率排行使用 `M#123456789` 形式的房名，每 15 秒通过 `GET /api/getscores` 查询累计排行。双打冒烟使用 `T#`，不统计胜率。分歧测试使用 `D#`，按房间查询单局记录。各模式均通过 `GET /api/getroomscount` 查询房间计数，清理房间和重启服务同样使用管理接口。

## 对局配对与统计限制

- WindBot Server 的 HTTP 请求只能确认某一方已接受启动请求，无法直接撤销已经加入的 Bot；若任一方启动失败或超时，Arena 应使用 SRVPro 的关房 API 清理该组唯一房间。只有关房也失败时，先加入的一方才会暂时留在不会与后续对局错配的孤立房间。
- SRVPro 房间列表不包含尚未 established 的房间，因此快速调度时可能短暂超过 `maxRooms`；少量瞬时超额可以接受，不要仅为消除这一偏差引入在途房间预留。无需处理全部 100 个房间同时永久卡死、导致调度不再前进的极端情况。
- 普通约战只有累计排行，不能从排行增量推断逐局胜负。分歧房不计入排行，也不启动排行轮询。

## 分歧测试（`divergence`）

- 每组两盘单局，房名为 `D#` 加 16 位小写十六进制组 ID 和后缀 `a`（新版挑战者）或 `b`（旧版挑战者）。挑战者名为 `C`，对手始终使用新版，名为 `O`。挑战者使用各自版本的端点。
- 同组两盘按角色复用 AI 种子，双方种子不同。对每个对手逐组交替先攻方，先攻方传 `hand=2&gofirst=true`，后攻方传 `hand=1&gofirst=false`。决斗种子由 SRVPro 根据组 ID 和前缀生成。
- 房间上限和启动速率按房间计算，计划、启动和完成进度按组计算。支持 `maxRooms=1` 串行调度。优雅停止时补齐已开始的组。启动失败需要重试时，清理原组房间和日志缓存，更换组 ID 并重开两盘。读取结果的临时故障只重试读取。
- 通过管理接口 `GET /api/dueltrace?room=完整房名` 轮询并校验 `serverInstanceId`。HTTP 202 表示暂无记录，单盘等待上限为 10 分钟。HTTP 200 也可能包含异常。由 `compareDuels` 校验种子、先攻、卡组摘要和战果，再比较响应方和响应内容，回合数只用于展示。
- 忽略双方副卡组，对手的主卡组和额外卡组内容及顺序必须一致。挑战者摘要不同时，用 `challengerDeck` 校验主卡组并比较额外卡组摘要。主卡组张数变化判为异常。允许主卡组原位换卡最多 5 张和任意额外卡组调整，变动记入 `deckChange`。主卡组超过 5 个位置不同或最长公共子序列长度超过原位匹配数时，标记 `deckChange.largeMainChange`，判为异常并排除在胜率统计之外。
- 首次差异出现在两盘挑战者的同一步响应时，按战果归为新版胜出（`gain`）、新版退步（`loss`）或其他分歧（`changed`）。仅当挑战者有上述允许的卡组变动时，对手先分歧（`opponentFirst`）、首次差异处响应方不同、一方响应提前结束、响应一致但战果不同也按战果归类，后三种原因记入 `diffReason`。响应和战果均相同记为 `same`。校验失败、响应方未知或卡组未变时出现上述四种情况记为 `invalid`。
- 启用日志缓存时只给两盘挑战者各分配独立的 `logid`。按策略调用 WindBot 的 `POST /logs/:id/save` 或 `DELETE /logs/:id`，异常组也请求保存。`off` 不申请日志。日志留在 WindBot 主机上，保存状态与配对战果分开记录。
- `divergence_pairs` 存配对明细，`divergence_replays` 单独存非 `same` 组可用的录像。仅允许清理已结束任务的全部录像，保留配对明细。活动任务导出按 ID 降序用 `before` 续取，避免新增结果造成跨页重复。

## 手动读取 SQLite 胜率

默认数据库是 `data/arena.sqlite`。可在项目根目录使用项目依赖 `better-sqlite3` 以只读方式打开数据库，不要直接读取已废弃的预计算胜率字段。

分歧测试从 `divergence_pairs` 统计，每行计一个完成组。排除 `outcome = 'invalid'` 后，分别读取 `detail` 中的 `$.winners[0]`（新版）和 `$.winners[1]`（旧版）。各版本独立按 `C` 次数除以 `C` 和 `O` 次数之和计算胜率，平局不计入该版本分母。

以下 SQL 仅适用于新旧回归。`competitors.slot = 1` 是新版，`slot = 2` 是旧版。新版胜率按“新版胜场 /（新版胜场 + 旧版胜场）”计算，`flee` 只作为异常次数单独查看，不要再次加入分母而重复惩罚。

读取最新回归任务的总体胜率：

```sql
WITH latest_run AS (
    SELECT id FROM runs WHERE kind = 'regression' ORDER BY created_at DESC LIMIT 1
)
SELECT
    latest_run.id AS run_id,
    SUM(CASE WHEN competitors.slot = 1 THEN competitors.win ELSE 0 END) AS current_wins,
    SUM(CASE WHEN competitors.slot = 2 THEN competitors.win ELSE 0 END) AS old_wins,
    ROUND(
        100.0 * SUM(CASE WHEN competitors.slot = 1 THEN competitors.win ELSE 0 END)
        / NULLIF(SUM(competitors.win), 0),
        1
    ) AS current_win_rate
FROM latest_run
JOIN matchups ON matchups.run_id = latest_run.id
JOIN competitors ON competitors.matchup_id = matchups.id
GROUP BY latest_run.id;
```

读取最新回归任务中每个卡组的胜率与完成次数：

```sql
WITH latest_run AS (
    SELECT id FROM runs WHERE kind = 'regression' ORDER BY created_at DESC LIMIT 1
)
SELECT
    matchups.label AS deck,
    matchups.ai_level,
    MIN(competitors.observed_games) AS observed_games,
    MAX(CASE WHEN competitors.slot = 1 THEN competitors.win END) AS current_wins,
    MAX(CASE WHEN competitors.slot = 2 THEN competitors.win END) AS old_wins,
    ROUND(
        100.0 * MAX(CASE WHEN competitors.slot = 1 THEN competitors.win END)
        / NULLIF(SUM(competitors.win), 0),
        1
    ) AS current_win_rate
FROM latest_run
JOIN matchups ON matchups.run_id = latest_run.id
JOIN competitors ON competitors.matchup_id = matchups.id
GROUP BY matchups.id, matchups.label, matchups.ai_level
ORDER BY matchups.ai_level IS NULL, matchups.ai_level DESC, matchups.label;
```

## 开发要求

- 用户在配置中提供的 SRVPro 仅用于本项目，可以随意连接、查询、重启和清理房间，不需要保护其中的其他任务。
- 同一个 SRVPro 实例同一时间只运行一个实验；不同 SRVPro 实例可以并行运行。两套 WindBot 端点由并行任务共享，本地 WindBot 进程应在最后一个活动任务结束后再清理。
- 运行记录不得保存 SRVPro 管理密码；配置读取 API 也不得把它返回浏览器。
- 本地模式启动的进程必须由 Arena 在任务结束、失败、停止或服务关闭时清理；远程模式的进程不归 Arena 管理。
- NAS/反向代理部署保持同源 API。普通控制台应由反向代理保护；Arena 主动访问 SRVPro 管理端口查询排行，无需为此对外开放额外入口。
- 新增或修改数据库字段时，必须同时提供在服务启动时自动运行的迁移代码，确保已有数据库能够升级并保留现有数据；不能仅修改初始迁移，也不能要求用户手动迁移。迁移应记录执行状态，避免重复执行。

## 关联源码

在开发中，可以读取以下项目的源码。相对本项目根目录：

- `../arena-srvpro`：SRVPro 源码。房间与排行 API 行为参考 `index.js`；房间计数和约战排行分别通过 `/api/getroomscount` 与 `/api/getscores` 查询。
- `../windbot`：WindBot 源码。ServerMode 的 HTTP 请求协议参考 `Server.cs`，随机种子初始化见 `Program.cs`，日志缓存见 `Game/DuelLogCache.cs`。

## 验证重点

- 修改配置模型时，覆盖配置校验、敏感字段脱敏和 SQLite 持久化测试。
- 修改对局构建时，同时覆盖本地与远程 WindBot，确认卡组交集和端点正确，启动请求省略 `dialog`。
- 修改调度时，不要在测试中真实重启 SRVPro 或启动 WindBot；使用单元测试和不访问外部服务的 HTTP 冒烟检查。
- 分歧测试重点覆盖单房间串行配对、整组重试、停止与清理、首次分歧归类、日志策略、分版本胜率、分页导出和跨任务录像隔离。
- 前端改动至少运行 `npm.cmd run build`，后端与数据层改动至少运行 `npm.cmd test`。
