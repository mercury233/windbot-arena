<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { NButton, NPagination, NPopconfirm, NTreeSelect, useMessage } from 'naive-ui';
import ResultExport from './ResultExport.vue';

const props = defineProps({ run: Object, copy: Function, download: Function, canClear: Boolean });
const emit = defineEmits(['cleared']);
const clearing = ref(false);
const replaySize = computed(() => {
    const bytes = props.run.replayUsage.bytes;
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
    if (bytes < 1024 ** 3) return (bytes / 1024 ** 2).toFixed(1) + ' MiB';
    return (bytes / 1024 ** 3).toFixed(2) + ' GiB';
});
const message = useMessage();
const labels = { same: '一致', changed: '其他分歧', gain: '新版胜出', loss: '新版退步', invalid: '异常' };
const winners = { C: '胜', O: '负', draw: '平' };
const errorLabels = {
    'missing replay or result': '缺少录像或结果',
    'response limit': '响应超限',
    timeout: '对局超时',
    disconnect: '玩家断线',
    RETRY: '响应被拒绝',
};
const page = ref(1);
const pageSize = 20;
const differenceKeys = ['gain', 'loss', 'changed', 'invalid'];
const selectedKeys = ref(['differences']);
const filter = computed(() => {
    if (!selectedKeys.value.includes('differences')) return selectedKeys.value;
    return selectedKeys.value.includes('same') ? [] : differenceKeys;
});
const rows = ref([]);
const exporting = ref('');
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
const total = computed(() => filter.value.length
    ? filter.value.reduce((sum, key) => sum + (props.run.counts[key] || 0), 0)
    : props.run.observedGames);
const differences = computed(() => differenceKeys.reduce((sum, key) => sum + (props.run.counts[key] || 0), 0));
const filterOptions = computed(() => {
    const option = key => ({ key, label: labels[key] + ' · ' + (props.run.counts[key] || 0) });
    return [
        { key: 'differences', label: '所有分歧（含异常） · ' + differences.value, children: differenceKeys.map(option) },
        option('same'),
    ];
});
watch(filter, () => { page.value = 1; });
watch([page, filter, total, () => props.run.replayUsage.count === 0], async (_, previous, cleanup) => {
    const controller = new AbortController();
    cleanup(() => controller.abort());
    try {
        const response = await fetch(`/api/runs/${props.run.id}/pairs?limit=${pageSize}&offset=${(page.value - 1) * pageSize}&outcome=${filter.value.join(',')}`, {
            signal: controller.signal, cache: 'no-store',
        });
        if (!response.ok) throw new Error();
        rows.value = (await response.json()).pairs;
    } catch {
        if (!controller.signal.aborted) {
            rows.value = [];
            message.error('读取配对明细失败');
        }
    }
}, { immediate: true });

function deckChangeLabel({ positions, extra, largeMainChange }) {
    return [
        largeMainChange ? '主卡组变化较大' : positions.length && `主卡组第 ${positions.join('、')} 位换卡`,
        extra && '额外卡组变动',
    ].filter(Boolean).join('，');
}

async function exportPairs(action, format) {
    const { id, config } = props.run;
    const outcomes = [...filter.value];
    const selection = outcomes.map(key => labels[key]).join('、') || '全部配对';
    const query = new URLSearchParams({ limit: '50', outcome: outcomes.join(',') });
    const markdown = format === 'markdown';
    const escapeCell = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
        .replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
    const field = (name, value) => `${name}：${value}`;
    const lines = [];
    exporting.value = action;
    try {
        // 活动任务会在列表头部追加结果，按上一页末尾的 ID 续取可避免重复。
        while (true) {
            const response = await fetch(`/api/runs/${id}/pairs?${query}`, { signal: lifetime.signal });
            if (!response.ok) throw new Error('读取配对明细失败');
            const { pairs } = await response.json();
            if (query.has('before') && pairs.length && pairs[0].id >= Number(query.get('before'))) {
                throw new Error('分页结果重复，请确认 Arena 服务端已更新');
            }
            for (const pair of pairs) {
                if (format === 'json') {
                    lines.push(pair);
                    continue;
                }
                const { diff } = pair;
                if (markdown) {
                    const cells = [
                        pair.label, pair.first === 'C' ? '先攻' : '后攻', labels[pair.outcome],
                        ...pair.winners.map(w => winners[w] || '—'),
                        pair.deckChange ? deckChangeLabel(pair.deckChange) : '—',
                        pair.opponentFirst ? '对手先分歧' : pair.diffReason || '—',
                        diff ? `T${diff.current?.[2] ?? diff.old?.[2]} · 第 ${diff.index} 次响应` : '—',
                        diff?.current?.[1] || '—', diff?.old?.[1] || '—', pair.error || '—',
                        ...pair.logs.map(log => log.id ? `${log.id}（${log.status}）` : log.status),
                        pair.seed || '未知', ...pair.seeds,
                    ];
                    lines.push(`| ${cells.map(escapeCell).join(' | ')} |`);
                    continue;
                }
                const title = `配对 #${pair.id} · ${labels[pair.outcome]} · ${config.targetDeck}（${pair.first === 'C' ? '先攻' : '后攻'}） vs ${pair.label}`;
                const block = [
                    title,
                    field('挑战者战果', `新版${winners[pair.winners[0]] || '未知'}，旧版${winners[pair.winners[1]] || '未知'}`),
                ];
                if (pair.deckChange) block.push(field('挑战者卡组', deckChangeLabel(pair.deckChange)));
                if (pair.opponentFirst) block.push(field('分歧说明', '对手先分歧'));
                if (pair.diffReason) block.push(field('分歧说明', pair.diffReason));
                if (pair.error) block.push(field('异常原因', pair.error));
                if (diff) {
                    const turn = diff.current?.[2] ?? diff.old?.[2];
                    block.push(
                        field('首次分歧', `第 ${turn} 回合，第 ${diff.index} 次响应`),
                        field('新版响应', diff.current?.[1] ?? '无响应'),
                        field('旧版响应', diff.old?.[1] ?? '无响应'),
                    );
                }
                pair.logs.forEach((log, index) => {
                    block.push(field(index ? '旧版日志 ID' : '新版日志 ID', log.id ? `${log.id}（${log.status}）` : log.status));
                });
                block.push(
                    field('决斗种子', pair.seed || '未知'),
                    field('挑战者种子', pair.seeds[0]),
                    field('对手种子', pair.seeds[1]),
                );
                lines.push(block.join('\n'));
            }
            if (pairs.length < 50) break;
            query.set('before', pairs.at(-1).id);
        }
        let content;
        if (format === 'json') {
            content = JSON.stringify({ runId: id, targetDeck: config.targetDeck, outcomes, pairs: lines }, null, 2);
        } else if (markdown) {
            const columns = ['对手', '挑战者顺序', '分类', '新版', '旧版', '挑战者卡组', '分歧说明', '首次分歧', '新版响应', '旧版响应', '异常原因', '新版日志 ID', '旧版日志 ID', '决斗种子', '挑战者种子', '对手种子'];
            content = [
                '# WindBot Arena · 分歧测试', '',
                `- 挑战者：${escapeCell(config.targetDeck)}`,
                `- 筛选：${selection}（${lines.length} 组）`,
                `- 任务 ID：${id}`, '',
                `| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`,
                ...lines, '',
            ].join('\n');
        } else {
            content = [
                'WindBot Arena · 分歧测试', '',
                field('挑战者', config.targetDeck),
                field('筛选', `${selection}（${lines.length} 组）`),
                field('任务 ID', id), '',
                lines.join('\n\n'), '',
            ].join('\n');
        }
        if (action === 'copy') {
            await props.copy(content);
            message.success(`已复制 ${lines.length} 组配对的${format === 'markdown' ? ' Markdown' : '文本'}`);
        } else {
            props.download(content, format,
                `windbot-arena-divergence-${outcomes.join('-') || 'all'}-${id.slice(0, 8)}`);
        }
    } catch (error) {
        if (!lifetime.signal.aborted) message.error(`导出失败：${error.message}`);
    } finally {
        exporting.value = '';
    }
}

async function clearReplays() {
    clearing.value = true;
    try {
        const response = await fetch(`/api/runs/${props.run.id}/replays`, { method: 'DELETE' });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
        message.success(`已清理 ${body.deleted} 份录像`);
        emit('cleared');
    } catch (error) {
        message.error(`清理录像失败：${error.message}`);
    } finally {
        clearing.value = false;
    }
}

async function copyLogIds([current, old]) {
    try {
        await props.copy(`新版日志 ID：${current.id || '未请求'}\n旧版日志 ID：${old.id || '未请求'}`);
        message.success('已复制新版和旧版日志 ID');
    } catch {
        message.error('复制失败，请手动选择日志 ID');
    }
}
</script>

<template>
    <div class="metric-grid">
        <div class="metric primary-metric">
            <span>分歧组数（含异常）</span>
            <strong>{{ differences }}</strong>
        </div>
        <div class="metric">
            <span>新版胜出 / 退步</span>
            <strong>{{ run.counts.gain || 0 }} / {{ run.counts.loss || 0 }}</strong>
        </div>
        <div v-for="(stats, version) in run.challengers" :key="version" class="metric" title="挑战者胜场 ÷ 该版本有胜负的场次，排除异常组和平局">
            <span>{{ version === 'current' ? '新版' : '旧版' }}胜率</span>
            <strong>{{ stats.decided ? (100 * stats.wins / stats.decided).toFixed(1) + '%' : '—' }}</strong>
        </div>
        <div class="metric">
            <span>异常组数</span>
            <strong>{{ run.counts.invalid || 0 }}</strong>
        </div>
    </div>
    <div class="pairs">
        <div class="table-wrap">
            <table class="result-table">
                <thead><tr><th>对手</th><th>完成组数</th><th v-for="label in labels" :key="label">{{ label }}</th></tr></thead>
                <tbody>
                    <tr v-for="item in run.matchups" :key="item.id">
                        <td>{{ item.label }}</td><td>{{ item.observedGames }} / {{ item.targetGames }}</td>
                        <td v-for="(_, key) in labels" :key="key">{{ item.counts?.[key] || 0 }}</td>
                    </tr>
                </tbody>
            </table>
        </div>
        <div class="filters">
            <n-tree-select v-model:value="selectedKeys" multiple checkable cascade clearable default-expand-all
                check-strategy="parent" :disabled="!!exporting" style="flex: 1 1 340px; min-width: 0"
                :placeholder="`全部配对 · ${run.observedGames}（可多选）`"
                :options="filterOptions" />
            <span v-if="filter.length">共 {{ total }} 组</span>
            <ResultExport :loading="!!exporting" :disabled="!total" :filtered="filter.length > 0"
                @copy="exportPairs('copy', $event)" @download="exportPairs('download', $event)" />
        </div>
        <div class="table-wrap">
            <table class="result-table pair-details">
                <thead><tr><th>对手 / 挑战者顺序</th><th>新版 / 旧版</th><th>首次分歧</th><th>WindBot 日志 · 点击任一 ID 复制新旧两版</th></tr></thead>
                <tbody>
                    <tr v-for="pair in rows" :key="pair.id">
                        <td>{{ pair.label }} · {{ pair.first === 'C' ? '先攻' : '后攻' }}
                            <details><summary>查看种子</summary>
                                <div>新版房间名 <span class="room-name">{{ pair.rooms?.[0] || '未知' }}</span></div>
                                <div>旧版房间名 <span class="room-name">{{ pair.rooms?.[1] || '未知' }}</span></div>
                                <div>决斗种子 {{ pair.seed || '未知' }}</div>
                                <div>挑战者种子 {{ pair.seeds[0] }}</div>
                                <div>对手种子 {{ pair.seeds[1] }}</div>
                            </details>
                        </td>
                        <td>{{ labels[pair.outcome] }} · {{ pair.winners.map(w => winners[w] || '—').join(' / ') }}
                            <div>
                                <a v-for="version in pair.replays" :key="version" :href="`/api/runs/${run.id}/pairs/${pair.id}/${version}`">
                                    {{ version === 'current' ? '新版录像' : '旧版录像' }}
                                </a>
                            </div>
                        </td>
                        <td>
                            <div v-if="pair.deckChange">{{ deckChangeLabel(pair.deckChange) }}</div>
                            <div v-if="pair.diffReason">{{ pair.diffReason }}</div>
                            <div v-if="pair.diff">
                                <div v-if="pair.opponentFirst">对手先分歧</div>
                                T{{ pair.diff.current?.[2] ?? pair.diff.old?.[2] }} · 第 {{ pair.diff.index }} 次响应
                                <div>{{ pair.diff.current?.[1] || '—' }} / {{ pair.diff.old?.[1] || '—' }}</div>
                            </div>
                            <span v-if="pair.error" class="pair-error" :title="pair.errorDetail || pair.error">
                                {{ errorLabels[pair.error] || pair.error }}
                            </span>
                            <template v-else-if="!pair.diff && !pair.deckChange">—</template>
                        </td>
                        <td>
                            <div v-for="(log, i) in pair.logs" :key="i">
                                {{ i ? '旧' : '新' }} · {{ log.status }}
                                <n-button v-if="log.id" text type="primary" size="small" @click="copyLogIds(pair.logs)">{{ log.id }}</n-button>
                            </div>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
        <div class="pair-pagination">
            <span>本次测试录像 {{ run.replayUsage.count }} 份 · {{ replaySize }}</span>
            <n-popconfirm positive-text="清理全部录像" negative-text="取消" @positive-click="clearReplays">
                <template #trigger>
                    <n-button size="small" secondary type="error" :loading="clearing"
                        :disabled="!canClear || !run.replayUsage.count || !!exporting"
                        :title="canClear ? '清理本次测试的全部录像' : '测试结束后可清理录像'">清理录像</n-button>
                </template>
                确定删除本次测试的全部 {{ run.replayUsage.count }} 份录像（{{ replaySize }}）？<br>
                包括筛选范围外的录像，删除后无法恢复。<br>
                配对结果、种子和 WindBot 日志均保留。
            </n-popconfirm>
            <n-pagination v-if="total > pageSize" v-model:page="page" style="margin-left: auto"
                :item-count="total" :page-size="pageSize" :page-slot="5" />
        </div>
    </div>
</template>

<style scoped>
.pairs { display: grid; gap: 16px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.filters { display: flex; gap: 12px; flex-wrap: wrap; align-items: center; padding-inline: 20px; }
.pair-pagination { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; padding: 0 20px 16px; font-size: 13px; }
.pair-details { table-layout: fixed; min-width: 920px; }
.pair-details th:first-child { width: 25%; }
.pair-details th:nth-child(2) { width: 17%; }
.pair-details th:nth-child(3) { width: 18%; }
.pair-details td { white-space: normal; overflow-wrap: anywhere; vertical-align: top; }
.pair-details td:nth-child(3) { padding-inline: 10px; }
.pair-details th:nth-child(3) { padding-inline: 10px; }
.pair-error { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
details[open] > div { margin-top: 4px; }
.room-name { white-space: nowrap; user-select: all; }
summary { cursor: pointer; font-size: 12px; }
.pairs a { color: #53c7bb; margin-right: 8px; }
</style>
