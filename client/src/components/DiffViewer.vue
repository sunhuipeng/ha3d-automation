<script setup>
/* 脚本版本 diff 弹层：CodeMirror 官方 @codemirror/merge 渲染 VS Code 式左右双栏对比。
 * 服务端只提供两版原文（fromScript/toScript）+ 统计（added/removed/changed），
 * diff 算法与词级高亮由 merge 组件自带；未变更长段折叠（「完整文件」开关控制展开）。
 * 主题跟随应用 CSS 变量（style.css 里 .cm-changedLine 等覆盖）。 */
import { nextTick, ref, watch, onBeforeUnmount } from 'vue';
import { MergeView } from '@codemirror/merge';
import { EditorView, lineNumbers } from '@codemirror/view';
import { javascript } from '@codemirror/lang-javascript';

const props = defineProps({ open: Boolean, scriptId: String, from: Number, to: Number });
const emit = defineEmits(['close']);

const data = ref(null);
const loading = ref(false);
const failed = ref(false);
const full = ref(false);
const mergeHost = ref(null);
let mergeView = null;

/* 双栏各自的编辑器扩展：行号 + JS 高亮 + 跟随主题的极简样式（diff 配色在全局 CSS 覆盖） */
const sideTheme = EditorView.theme({
  '&': { height: 'auto', fontSize: '12px', backgroundColor: 'transparent', color: 'var(--vsc-text)' },
  '.cm-scroller': { overflow: 'auto', fontFamily: "'SF Mono', Menlo, Consolas, monospace", lineHeight: '1.55' },
  '.cm-content': { padding: '4px 0', caretColor: 'transparent' },
  '.cm-gutters': { backgroundColor: 'var(--vsc-gutter)', color: 'var(--hint)', border: 'none' },
  '&.cm-focused': { outline: 'none' },
});

function sideExtensions() {
  return [lineNumbers(), EditorView.lineWrapping, javascript(), sideTheme];
}

function mountMerge() {
  destroyMerge();
  if (!mergeHost.value || !data.value) return;
  const cfg = {
    a: { doc: data.value.fromScript || '', extensions: sideExtensions() },
    b: { doc: data.value.toScript || '', extensions: sideExtensions() },
    parent: mergeHost.value,
    highlightChanges: true,
    gutter: true,
  };
  /* 「完整文件」开 = 不折叠；关 = 长段未变更折叠（margin 3 / minSize 5，对齐旧版省略口径） */
  if (!full.value) cfg.collapseUnchanged = { margin: 3, minSize: 5 };
  mergeView = new MergeView(cfg);
}
function destroyMerge() {
  if (mergeView) { mergeView.destroy(); mergeView = null; }
}
onBeforeUnmount(destroyMerge);

watch(() => props.open, async (v) => {
  if (!v) { destroyMerge(); return; }
  loading.value = true; failed.value = false; data.value = null; full.value = false;
  try {
    const q = new URLSearchParams({ from: String(props.from), to: String(props.to) });
    const resp = await fetch(`/api/script/${encodeURIComponent(props.scriptId)}/diff?${q}`);
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const json = await resp.json();
    if (typeof json.fromScript !== 'string' || typeof json.toScript !== 'string') throw new Error('unsupported diff payload');
    data.value = json;
    /* 先结束 loading 再挂载：merge 容器在 v-else 链上，loading 未结束时 ref 是空的 */
    loading.value = false;
    await nextTick(mountMerge);
  } catch (e) { failed.value = true; }
  finally { loading.value = false; }
});

/* 「完整文件」切换 = 重建视图（折叠是挂载期配置） */
watch(full, () => { if (props.open && data.value) nextTick(mountMerge); });
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <div class="modal diff-modal">
      <div class="m-head">
        <strong>脚本变更对比</strong>
        <button class="x" title="关闭" @click="emit('close')">×</button>
      </div>
      <div v-if="data" class="diff-meta">
        <span class="diff-side old">正式 v{{ data.from }}</span>
        <span class="diff-arrow">→</span>
        <span class="diff-side new">影子 v{{ data.to }}</span>
        <span class="diff-stat add">+{{ data.added }}</span>
        <span class="diff-stat del">−{{ data.removed }}</span>
        <label class="diff-toggle"><input type="checkbox" v-model="full" /> 完整文件</label>
      </div>
      <div class="diff-body">
        <div v-if="loading" class="diff-empty">正在加载两版原文…</div>
        <div v-else-if="failed" class="diff-empty err">加载失败：对比版本不存在或服务未响应</div>
        <div v-else-if="data && !data.changed" class="diff-empty">两个版本内容一致，无差异</div>
        <!-- CodeMirror merge：左右双栏，行号独立、共享同一容器滚动，词级高亮由组件自带 -->
        <div v-else ref="mergeHost" class="cm-merge-host"></div>
      </div>
    </div>
  </div>
</template>
