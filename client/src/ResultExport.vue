<script setup>
import { NButton, NDropdown } from 'naive-ui';

defineProps({ disabled: Boolean, loading: Boolean, filtered: Boolean });
const emit = defineEmits(['copy', 'download']);
const options = [
    { label: '复制文本', key: 'copy-text', action: 'copy', format: 'text' },
    { label: '下载文本', key: 'download-text', action: 'download', format: 'text' },
    { label: '复制 Markdown', key: 'copy-markdown', action: 'copy', format: 'markdown' },
    { label: '下载 Markdown', key: 'download-markdown', action: 'download', format: 'markdown' },
    { label: '下载 JSON', key: 'download-json', action: 'download', format: 'json' },
];
</script>

<template>
    <n-dropdown trigger="click" placement="bottom-end" :options="options" :disabled="disabled || loading"
        @select="(_, option) => emit(option.action, option.format)">
        <n-button secondary size="small" :disabled="disabled" :loading="loading">
            {{ filtered ? '导出筛选结果' : '导出结果' }}
            <svg style="margin-left: 6px" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="m6 9 6 6 6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
        </n-button>
    </n-dropdown>
</template>
