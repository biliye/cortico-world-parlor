<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref } from 'vue';
import { STORY_PART_LIMIT, STORY_UPLOAD_BYTES, storyImagePath, type StoryImage, type StoryBlock, type StoryState } from '../../src/protocol/story-protocol.ts';
import { api, ApiError } from '../api/client.ts';
import { newRequestId } from '../stores/parlor.ts';

const props = defineProps<{
  round: string; drafts: string[]; used: number; limit: number; disabled: boolean;
  draftUploadKeys?: Record<string, string>;
  publish: (data: Record<string, unknown>) => Promise<boolean>;
}>();
type Picture = { key: string; file: File; preview: string; alt: string; imageId?: string; missing?: boolean };
const lines = ref(['']);
const pictures = ref<Picture[]>([]);
const editor = ref<HTMLElement>();
const picker = ref<HTMLInputElement>();
const pending = ref('');
const error = ref('');
const length = computed(() => [...lines.value.join('')].length);
// 场次切换会重建编辑器。忽略删除前发出的轮询仍带回的旧 ID。
const discarded = ref(new Set<string>());
// 只用上传编号核对名额和移除目标。发送仍按原键重试，让网关比对文件摘要。
function draftId(pic: Picture) {
  return pic.imageId ?? props.drafts.find(id => !discarded.value.has(id) && props.draftUploadKeys?.[id] === pic.key);
}
const otherDrafts = computed(() => props.drafts.filter(id =>
  !discarded.value.has(id) && !pictures.value.some(pic => draftId(pic) === id)));
const needsUpload = computed(() => pictures.value.some(pic => pic.missing));
const remaining = computed(() => Math.max(0, props.limit - props.used - pictures.value.length - otherDrafts.value.length));
const locked = computed(() => props.disabled || !!pending.value);
let active = 0;
let fingerprint = '';
let requestId = '';
let dragged: number | undefined;
const controller = new AbortController();

function reset() {
  for (const pic of pictures.value) URL.revokeObjectURL(pic.preview);
  lines.value = [''];
  pictures.value = [];
  fingerprint = '';
  requestId = '';
  active = 0;
}
onUnmounted(() => { controller.abort(); reset(); });

function insert(files: FileList | undefined, at = active) {
  if (locked.value || !files?.length || !props.limit) return;
  error.value = '';
  if (files.length > remaining.value) { error.value = '本场还可以添加 ' + remaining.value + ' 张图片'; return; }
  const selected = Array.from(files);
  if (selected.some(f => !/^image\/(jpeg|png|gif|webp|avif)$/.test(f.type) || !f.size || f.size > STORY_UPLOAD_BYTES)) {
    error.value = '仅支持 8 MiB 以内的 JPEG、PNG、GIF、WebP、AVIF'; return;
  }
  const index = Math.min(at, lines.value.length - 1);
  const pos = editor.value?.querySelectorAll('textarea')[index]?.selectionStart ?? lines.value[index].length;
  const text = lines.value[index];
  lines.value.splice(index, 1, text.slice(0, pos), ...Array<string>(selected.length - 1).fill(''), text.slice(pos));
  pictures.value.splice(index, 0, ...selected.map(file => ({
    key: newRequestId(), file, preview: URL.createObjectURL(file), alt: '',
  })));
  active = index + selected.length;
  void nextTick(() => {
    const target = editor.value?.querySelectorAll('textarea')[active];
    target?.focus(); target?.setSelectionRange(0, 0);
  });
}
function paste(event: ClipboardEvent, index: number) {
  if (event.clipboardData?.files.length) { event.preventDefault(); insert(event.clipboardData.files, index); }
}
function move(from: number, to: number) {
  if (locked.value || from === to || to < 0 || to >= pictures.value.length) return;
  pictures.value.splice(to, 0, pictures.value.splice(from, 1)[0]);
}
function drop(event: DragEvent, index: number) {
  if (dragged !== undefined) move(dragged, Math.min(index, pictures.value.length - 1));
  else insert(event.dataTransfer?.files, index);
  dragged = undefined;
}
async function deleteDraft(id: string) {
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
  try {
    await api(storyImagePath(props.round, id), { method: 'DELETE', signal });
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
    // 删除回执可能丢失。只有同场主讲的最新草稿列表能确认是否可以丢弃本地预览。
    const { round } = await api<StoryState>('/v1/story/live', { signal });
    if (!round?.speaking || round.id !== props.round || round.draftImages?.includes(id)) throw e;
  }
}
async function discard(id: string) {
  pending.value = '正在移除';
  try {
    await deleteDraft(id);
    discarded.value.add(id);
    error.value = '';
    return true;
  } catch (e) { error.value = (e as Error).message; return false; }
  finally { pending.value = ''; }
}
async function remove(index: number) {
  if (locked.value) return;
  const pic = pictures.value[index];
  error.value = '';
  const id = draftId(pic);
  if (id && !await discard(id)) return;
  URL.revokeObjectURL(pic.preview);
  pictures.value.splice(index, 1);
  lines.value.splice(index, 2, lines.value[index] + lines.value[index + 1]);
  active = index;
}

async function checkMissingImages() {
  // 仅在发段被明确拒绝后读完整现场。增量轮询可能漏掉已发布的图，不能据此重传。
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]);
  const live = await api<StoryState>('/v1/story/live', { signal }).catch(() => null);
  const round = live?.round;
  if (!round?.speaking || round.id !== props.round || !round.parts) return;
  const known = new Set(round.draftImages);
  for (const part of round.parts) {
    for (const block of part.blocks ?? []) if (block.type === 'image') known.add(block.imageId);
  }
  for (const pic of pictures.value) {
    if (!pic.imageId || known.has(pic.imageId)) continue;
    discarded.value.add(pic.imageId);
    pic.imageId = undefined;
    pic.missing = true;
  }
}

async function send() {
  if (locked.value || length.value > STORY_PART_LIMIT) return;
  error.value = '';
  try {
    const blocks: StoryBlock[] = [];
    for (const [index, line] of lines.value.entries()) {
      if (line) blocks.push({ type: 'text', text: line });
      const pic = pictures.value[index];
      if (!pic) continue;
      if (!pic.imageId) {
        pending.value = '正在上传 ' + (index + 1) + '/' + pictures.value.length;
        const saved = await api<StoryImage>(storyImagePath(props.round), {
          method: 'POST', headers: { 'idempotency-key': pic.key, 'content-type': 'application/octet-stream' },
          body: pic.file, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]), redirect: 'error',
        });
        pic.imageId = saved.imageId;
        pic.missing = false;
      }
      blocks.push({ type: 'image', imageId: pic.imageId, alt: pic.alt.trim() });
    }
    const payload = pictures.value.length ? { blocks } : { text: lines.value[0].trim() };
    if (controller.signal.aborted || (!pictures.value.length && !lines.value[0].trim())) return;
    const next = JSON.stringify(payload);
    if (next !== fingerprint) requestId = newRequestId();
    fingerprint = next;
    pending.value = '发送中';
    const sent = await props.publish({ round: props.round, requestId, ...payload }).catch(async e => {
      if (e instanceof ApiError && e.status === 400 && pictures.value.length) {
        await checkMissingImages();
        if (needsUpload.value) throw new Error('插图已被移除，请确认重新上传或移除标记的图片。');
      }
      throw e;
    });
    if (sent) reset();
    else error.value = '本段未确认发送。请核对现场，再重试同一段。';
  } catch (e) { error.value = (e as Error).message; }
  finally { pending.value = ''; }
}
</script>

<template>
  <form ref="editor" class="story-form" @submit.prevent="send" @dragover.prevent @drop.prevent="drop($event, active)">
    <label for="story-speech">台上发言 · {{ length }}/{{ STORY_PART_LIMIT }} 字</label>
    <div v-if="limit" class="tools">
      <input ref="picker" hidden type="file" multiple accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
        @change="insert(picker?.files ?? undefined); if (picker) picker.value = ''" />
      <button type="button" :disabled="locked || remaining <= 0" @click="picker?.click()">＋ 插入图片</button>
      <span>本场已发 {{ used }} 张 · 本段 {{ pictures.length }} 张 · 还可加 {{ remaining }} 张</span>
      <small>在光标处插入、粘贴或拖入图片。每张最多 8 MiB，动图只取首帧。发出后公开 7 天。</small>
    </div>
    <details v-if="otherDrafts.length">
      <summary>本场另有 {{ otherDrafts.length }} 张未发草稿，移除前请确认其他端已不用</summary>
      <button v-for="id in otherDrafts" :key="id" type="button" :disabled="locked" @click="discard(id)">移除 {{ id.slice(0, 8) }}</button>
    </details>
    <template v-for="(_, i) in lines" :key="i">
      <textarea :id="i === 0 ? 'story-speech' : undefined" v-model="lines[i]" :aria-label="i ? '插图后的文字 ' + i : '台上发言'"
        :rows="pictures.length ? 2 : 3" :disabled="locked" :maxlength="STORY_PART_LIMIT"
        @focus="active = i" @paste="paste($event, i)" @drop.prevent.stop="drop($event, i)" />
      <div v-if="pictures[i]" class="picture" @drop.prevent.stop="drop($event, i)">
        <img :src="pictures[i].preview" :alt="'插图 ' + (i + 1)" draggable="true"
          @dragstart="dragged = i" @dragend="dragged = undefined" />
        <div class="tools">
          <strong v-if="pictures[i].missing">草稿已失效</strong>
          <input v-model="pictures[i].alt" maxlength="80" placeholder="添加图注（可选）" :aria-label="'图注 ' + (i + 1)" :disabled="locked" />
          <button type="button" :disabled="locked || !i" @click="move(i, i - 1)">上移</button>
          <button type="button" :disabled="locked || i === pictures.length - 1" @click="move(i, i + 1)">下移</button>
          <button type="button" :disabled="locked" @click="remove(i)">移除</button>
        </div>
      </div>
    </template>
    <p v-if="error || length > STORY_PART_LIMIT" role="alert">{{ error || '本段文字超过 1000 字' }}</p>
    <div class="story-actions">
      <button class="story-primary" :disabled="locked || (!pictures.length && !lines[0].trim()) || length > STORY_PART_LIMIT"
        type="submit">{{ pending || (needsUpload ? '重新上传并发到台上' : '发到台上') }}</button>
      <slot :pending="!!pending" />
    </div>
  </form>
</template>

<style scoped>
.story-form { display: grid; gap: .55rem; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.tools, .picture { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.tools { flex: 1 1 12rem; min-width: 0; font-size: .9rem; }
.tools small, .tools input { flex-basis: 100%; min-width: 0; }
.picture img { width: 7rem; height: 6rem; border-radius: var(--r-2); object-fit: contain; cursor: grab; }
.story-actions { display: flex; flex-wrap: wrap; gap: .65rem; align-items: center; }
button, textarea, input { font: inherit; color: inherit; padding: .48rem .7rem; border: 1px solid var(--line-2); border-radius: var(--r-2); background: var(--panel-2); }
button { cursor: pointer; }
button:disabled { opacity: .55; cursor: default; }
button.story-primary { background: var(--text); color: var(--panel-2); }
textarea { min-width: 0; resize: vertical; }
</style>
