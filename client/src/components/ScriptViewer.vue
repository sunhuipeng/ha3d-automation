<script setup>
/* 脚本源码面板：预览与编辑统一用 CodeMirror 6（VS Code 同源内核家族）——
 * 预览 = 只读模式（行号 + JS 语法高亮，不可编辑），编辑 = 解锁后的可写模式。
 * 同一实例原地切换（rwComp 重配置），无内容块替换 → 高度不变、面板不闭合、不跳顶。
 * 用户口径：① 仅影子显示解锁按钮，影子实例运行中灰置无效，停止/暂停才可解锁；
 * ② 解锁/保存都保持滚动位置与面板展开态，数据只静默更新（不整页重拉详情）；
 * ③ 同一按钮切换：未编辑=解锁编辑 / 编辑中=保存。正式/归档永远只读。
 * 保存走 /save-shadow：影子原地覆盖、版本号不变、revision+1，flow.json 不动。 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { EditorView, minimalSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { javascript } from '@codemirror/lang-javascript';
import { lineNumbers } from '@codemirror/view';
import { useScriptStore } from '../stores/scripts';
import { useConfirm } from '../composables/useConfirm';

const store = useScriptStore();
const { askConfirm } = useConfirm();

const source = computed(() => store.current?.script || '');
const lineCount = computed(() => (source.value ? source.value.replace(/\r\n?/g, '\n').split('\n').length : 0));

/* 当前打开版本是影子才有编辑资格 */
const isShadow = computed(() => store.current != null && store.shadowVersion === store.current.version);
/* 影子实例是否处于运行/切换中：versions 行的 status 是唯一真相源（executor 内存合成）。
 * running / switching → 灰置；stopped / paused / error → 可解锁。 */
const editLocked = computed(() => {
  const st = store.versions.find((x) => x.version === store.current?.version)?.status;
  return st === 'running' || st === 'switching';
});

const box = ref(null);       // details 元素（监听首次展开再挂 CM，避免隐藏态量高失准）
const editing = ref(false);
const draft = ref('');
const saving = ref(false);
const error = ref('');
const cmHost = ref(null);
let cmView = null;

/* 读写模式切换：同一实例原地重配置，预览/编辑无缝过渡 */
const rwComp = new Compartment();
const READONLY = [EditorState.readOnly.of(true), EditorView.editable.of(false)];
const WRITABLE = [EditorState.readOnly.of(false), EditorView.editable.of(true)];

/* CM6 主题：跟随应用 CSS 变量着色；全高无内滚（height:auto + scroller overflow hidden） */
const cmTheme = EditorView.theme({
  '&': { height: 'auto', fontSize: '12px', backgroundColor: 'transparent', color: 'var(--vsc-text)' },
  '.cm-scroller': { overflow: 'hidden', fontFamily: "'SF Mono', Menlo, Consolas, monospace", lineHeight: '1.55' },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--accent)' },
  '.cm-line': { padding: '0 14px' },
  '.cm-gutters': { backgroundColor: 'var(--vsc-gutter)', color: 'var(--hint)', border: 'none', paddingRight: '12px' },
  '.cm-activeLine': { backgroundColor: 'rgba(127,127,127,.08)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(127,127,127,.08)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(96,165,250,.25) !important' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)' },
});

/* 挂 CodeMirror：doc = 当前版本正文；docChanged（仅可写态会发生）同步 draft 供脏检查 */
function mountEditor() {
  destroyEditor();
  if (!cmHost.value) return;
  cmView = new EditorView({
    doc: source.value,
    extensions: [
      minimalSetup,
      lineNumbers(),
      EditorView.lineWrapping,
      javascript(),
      cmTheme,
      rwComp.of(READONLY),
      EditorView.updateListener.of((u) => { if (u.docChanged && editing.value) draft.value = u.state.doc.toString(); }),
    ],
    parent: cmHost.value,
  });
}
function destroyEditor() {
  if (cmView) { cmView.destroy(); cmView = null; }
}
/* details 默认闭合且 CM 在 display:none 里量高会失准：首次展开时才挂载 */
function onToggle() {
  if (box.value?.open && !cmView) nextTick(mountEditor);
}
onBeforeUnmount(destroyEditor);

/* 切脚本/换版本立即退出编辑态，并让 CM 换载新脚本正文（面板保持用户当前的展开态） */
watch(() => `${store.current?.id || ''}:${store.current?.version || ''}`, () => {
  editing.value = false;
  draft.value = '';
  error.value = '';
  if (cmView) mountEditor(); // 重新挂载 = 换 doc；面板闭合着则下次展开时再挂
});

function setEditable(on) {
  if (cmView) cmView.dispatch({ effects: rwComp.reconfigure(on ? WRITABLE : READONLY) });
}

function toggleEdit() {
  if (editing.value) return saveEdit(); // 同一按钮：编辑态点击 = 保存
  draft.value = source.value;
  error.value = '';
  editing.value = true;
  nextTick(() => {
    if (!cmView) mountEditor();
    setEditable(true);
    if (cmView) cmView.focus();
  });
}
async function saveEdit() {
  if (saving.value) return;
  const content = cmView ? cmView.state.doc.toString() : draft.value;
  if (!content.trim()) { error.value = '脚本内容不能为空'; return; }
  if (content === source.value) { // 无改动直接退出编辑态，不发请求
    editing.value = false;
    draft.value = '';
    setEditable(false);
    return;
  }
  const ok = await askConfirm({
    title: `保存影子源码（v${store.current.version}）`,
    message: '将覆盖当前影子版本的 script.js：版本号不变、revision+1，flow.json 不受影响。\n\n静态校验通过才会落盘；请先确保影子实例已停止。',
    confirmText: '保存',
  });
  if (!ok) return;
  saving.value = true;
  error.value = '';
  try {
    await store.saveShadow(store.current.id, content);
    editing.value = false;
    draft.value = '';
    /* 静默切回预览：store 已原位替换正文；这里原地换 doc + 切只读，高度不变、面板不闭合 */
    if (cmView) {
      cmView.dispatch({ changes: { from: 0, to: cmView.state.doc.length, insert: content } });
      setEditable(false);
    }
  } catch (e) {
    error.value = e.message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <details ref="box" class="code-box" @toggle="onToggle">
    <summary>
      <span class="cb-title panel-title"><span class="panel-chev"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>脚本源码</span>
      <span class="cb-meta">{{ editing ? '编辑中 · 未保存' : (isShadow ? '影子可编辑' : '只读') }} · v{{ store.current?.version || '-' }} · {{ lineCount }} 行</span>
    </summary>
    <div class="vs-editor">
      <div class="vs-tabs">
        <span class="vs-tab active"><i class="vs-js">JS</i> script.js</span>
        <span class="vs-actions">
          <button v-if="editing" class="vs-btn primary" :disabled="saving" @click.stop="toggleEdit">{{ saving ? '保存中…' : '🔒 保存' }}</button>
          <button v-else-if="isShadow" class="vs-btn vs-unlock" :disabled="editLocked"
            :title="editLocked ? '影子实例运行中，不可解锁编辑；先停止后再试' : '解锁编辑影子源码（保存为原地覆盖，revision+1）'"
            @click.stop="toggleEdit">🔓 解锁编辑</button>
          <span v-else class="vs-readonly">READ ONLY</span>
        </span>
      </div>
      <div class="vs-cm" ref="cmHost"></div>
      <div v-if="error" class="vs-err">{{ error }}</div>
      <div class="vs-status">
        <span>JavaScript</span><span>UTF-8</span>
        <span>{{ editing ? '编辑影子源码 · flow.json 不受影响 · 保存为原地覆盖' : '只读投影 · 执行真相为 script.js' }}</span>
      </div>
    </div>
  </details>
</template>
