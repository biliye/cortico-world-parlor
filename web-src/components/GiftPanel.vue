<script setup lang="ts">
/**
 * 茶点：赠礼只能从茶单里挑一件（茶或小零食），也可以把收到的喝掉/吃掉。
 * 运气那行只是气氛——服务器算，前端照原样显示，不参与任何结算。
 */
import { computed, nextTick, ref, useId, watch } from 'vue';
import { api } from '../api/client.ts';
import type { HallSeat } from '../api/types.ts';
import { act, snapshot } from '../stores/parlor.ts';
import { seat } from '../stores/session.ts';

interface GiftItem { id:string; kind:'tea'|'snack'; name:string; desc:string; icon:string; count:number }

const props = defineProps<{ open:boolean }>();
const emit = defineEmits<{ 'update:open':[boolean] }>();
const dialog = ref<HTMLDialogElement|null>(null);
const items = ref<GiftItem[]>([]);
const busy = ref(false);
const loading = ref(false);
const error = ref('');
const note = ref('');
const picked = ref('');
const line = ref('');

const recipientInput = ref<HTMLInputElement | null>(null);
const recipientText = ref('');
const recipientId = ref('');
const recipientsOpen = ref(false);
const activeRecipientId = ref('');
const recipientInputId = useId();
const recipientListId = `${recipientInputId}-list`;
const optionId = (id: string) => `${recipientListId}-${id}`;
const recipientLabel = (person: HallSeat) => `${person.name} ${person.handle ? `#${person.handle}` : person.id}`;
const normalizeSearch = (text: string) => text.normalize('NFKC').trim().toLowerCase();

const recipients = computed(() => (snapshot.value?.seats ?? []).filter(
  (person) => person.id !== seat.value?.seatId && person.kind !== 'observer',
));
const selectedRecipient = computed(() => recipients.value.find((person) => person.id === recipientId.value));
const matchingRecipients = computed(() => {
  const query = selectedRecipient.value ? '' : normalizeSearch(recipientText.value);
  return query ? recipients.value.filter((person) => normalizeSearch(recipientLabel(person)).includes(query)) : recipients.value;
});
const activeRecipient = computed(() => matchingRecipients.value.find((person) => person.id === activeRecipientId.value));
const pickedItem = computed(() => items.value.find((item) => item.id === picked.value) || null);
const held = computed(() => items.value.filter((item) => item.count > 0));
const tea = computed(() => items.value.filter((item) => item.kind === 'tea'));
const snack = computed(() => items.value.filter((item) => item.kind === 'snack'));
const verb = (item: GiftItem) => (item.kind === 'tea' ? '喝掉' : '吃掉');

function close(): void { emit('update:open', false); }

function closeRecipients(): void {
  recipientsOpen.value = false;
  activeRecipientId.value = '';
}

function searchRecipients(event: Event): void {
  if ((event as InputEvent).isComposing) return;
  activeRecipientId.value = '';
  recipientId.value = '';
  recipientsOpen.value = true;
}

function openRecipientList(): void {
  if (!selectedRecipient.value) recipientText.value = '';
  recipientsOpen.value = true;
}

function toggleRecipients(): void {
  if (recipientsOpen.value) closeRecipients();
  else {
    openRecipientList();
    recipientInput.value?.focus();
    if (selectedRecipient.value) recipientInput.value?.select();
  }
}

function onRecipientFocusOut(event: FocusEvent): void {
  if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) closeRecipients();
}

function selectRecipient(person: HallSeat): void {
  recipientId.value = person.id;
  recipientText.value = recipientLabel(person);
  closeRecipients();
}

async function onRecipientKeydown(event: KeyboardEvent): Promise<void> {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape' && recipientsOpen.value) {
    event.preventDefault();
    closeRecipients();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    if (recipientsOpen.value && activeRecipient.value) selectRecipient(activeRecipient.value);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!recipientsOpen.value) openRecipientList();
    const matches = matchingRecipients.value;
    if (!matches.length) return;
    const current = matches.findIndex((person) => person.id === activeRecipientId.value);
    const down = event.key === 'ArrowDown';
    const next = current < 0 ? (down ? 0 : matches.length - 1) : (current + (down ? 1 : -1) + matches.length) % matches.length;
    const id = matches[next].id;
    activeRecipientId.value = id;
    await nextTick();
    document.getElementById(optionId(id))?.scrollIntoView({ block: 'nearest' });
  }
}

async function load(): Promise<void> {
  const token = seat.value?.token;
  loading.value = true; error.value = '';
  try {
    const room = snapshot.value?.id;
    const data = await api<{ items:GiftItem[] }>(room ? `/v1/rooms/${encodeURIComponent(room)}/gifts` : '/v1/rooms/lobby/gifts');
    if (token !== seat.value?.token) return;
    items.value = data.items;
    if (!picked.value && items.value.length) picked.value = items.value[0].id;
  } catch (cause) { error.value = (cause as Error).message; }
  finally { loading.value = false; }
}

async function send(): Promise<void> {
  const item = pickedItem.value;
  const recipient = selectedRecipient.value;
  if (busy.value) return;
  if (!item) { error.value = '先选一件茶点'; return; }
  if (!recipient) { error.value = '请从下拉列表中选择收礼人'; return; }
  busy.value = true; error.value = ''; line.value = '';
  try {
    const receipt = await act({ type: 'gift', to: recipient.id, item: item.id, text: note.value.trim() });
    if (receipt) {
      line.value = typeof receipt.notice === 'string' ? receipt.notice : `送出 ${item.name}。`;
      note.value = '';
      await load();
    }
  } catch (cause) { error.value = (cause as Error).message; }
  finally { busy.value = false; }
}

async function consume(item: GiftItem): Promise<void> {
  busy.value = true; error.value = ''; line.value = '';
  try {
    const receipt = await act({ type: 'gift_eat', item: item.id });
    if (receipt) {
      line.value = typeof receipt.notice === 'string' ? receipt.notice : `吃掉了 ${item.name}。`;
      await load();
    }
  } catch (cause) { error.value = (cause as Error).message; }
  finally { busy.value = false; }
}

watch(() => props.open, async (open) => {
  await nextTick();
  if (open) {
    dialog.value?.showModal();
    void load();
  } else {
    closeRecipients();
    if (dialog.value?.open) dialog.value.close();
  }
});
watch(selectedRecipient, (person) => {
  if (person) recipientText.value = recipientLabel(person);
  else if (recipientId.value) {
    recipientId.value = '';
    recipientText.value = '';
  }
});
watch([() => snapshot.value?.id, () => seat.value?.seatId], () => {
  recipientId.value = '';
  recipientText.value = '';
  closeRecipients();
  if (props.open) void load();
});
</script>

<template>
  <dialog ref="dialog" class="rooms-dialog" aria-label="茶点" @close="close" @cancel="close">
    <div class="rooms-box">
      <div class="rooms-head">
        <h2>茶点</h2>
        <button class="btn ghost small" type="button" @click="close">关闭</button>
      </div>
      <div class="access-body">
        <p class="muted">礼物就是茶或者一份小零食，没有价签，也不押任何东西。送出去就收不回来；收到的东西可以自己喝掉或吃掉。</p>
        <p v-if="error" class="bad" role="alert">{{ error }}</p>
        <p v-if="line" class="gift-line" role="status">{{ line }}</p>

        <form v-if="recipients.length" class="gift-send" @submit.prevent="send()">
          <div class="gift-recipient" @focusout="onRecipientFocusOut">
            <label :for="recipientInputId">送给</label>
            <div class="gift-recipient-control">
              <input
                :id="recipientInputId" ref="recipientInput" v-model="recipientText"
                role="combobox" aria-autocomplete="list" :aria-expanded="recipientsOpen"
                :aria-controls="recipientListId"
                :aria-activedescendant="recipientsOpen && activeRecipient ? optionId(activeRecipient.id) : undefined"
                autocomplete="off" placeholder="输入昵称或从列表选择"
                @click="recipientsOpen = true" @input="searchRecipients" @keydown="onRecipientKeydown"
              />
              <button type="button" class="btn ghost small" tabindex="-1"
                :aria-label="recipientsOpen ? '收起收礼人列表' : '展开收礼人列表'" :aria-controls="recipientListId"
                :aria-expanded="recipientsOpen" @mousedown.prevent @click="toggleRecipients">
                <span aria-hidden="true">▾</span>
              </button>
            </div>
            <div v-show="recipientsOpen" class="gift-recipient-menu">
              <ul :id="recipientListId" role="listbox" aria-label="收礼人">
                <li v-for="person in recipientsOpen ? matchingRecipients : []" :key="person.id" :id="optionId(person.id)"
                  role="option" :aria-selected="person.id === (activeRecipient?.id ?? recipientId)"
                  @mousedown.prevent @click="selectRecipient(person)">{{ recipientLabel(person) }}</li>
              </ul>
              <p v-if="recipientsOpen && !matchingRecipients.length" role="status">没有匹配的收礼人</p>
            </div>
          </div>
          <label>一句话<input v-model="note" maxlength="120" placeholder="不写也行" /></label>
          <label>选了 <strong>{{ pickedItem ? pickedItem.icon + pickedItem.name : '—' }}</strong></label>
          <button class="btn primary small" type="submit" :disabled="busy || !pickedItem || !selectedRecipient">送出</button>
        </form>
        <p v-else class="muted">这一间还没有别人，先把茶点留着。</p>

        <section v-for="group in [{ label:'茶', list:tea }, { label:'小零食', list:snack }]" :key="group.label" class="access-section">
          <strong>{{ group.label }}</strong>
          <div class="gift-grid">
            <button
              v-for="item in group.list"
              :key="item.id"
              class="gift-card"
              type="button"
              :class="{ 'is-on': picked === item.id }"
              :title="item.desc"
              @click="picked = item.id"
            >
              <span class="gift-icon">{{ item.icon }}</span>
              <span class="gift-name">{{ item.name }}</span>
              <small class="muted">{{ item.count ? '手上 ' + item.count : item.desc }}</small>
            </button>
          </div>
        </section>

        <section v-if="held.length" class="access-section">
          <strong>我手上的</strong>
          <p v-for="item in held" :key="item.id" class="gift-held">
            <span>{{ item.icon }} {{ item.name }} × {{ item.count }}</span>
            <button class="btn ghost small" type="button" :disabled="busy" @click="consume(item)">{{ verb(item) }}</button>
          </p>
          <p class="muted">连着喝/吃太多，运气那行会变——只是说说，不影响任何结果。</p>
        </section>
        <p v-else-if="!loading" class="muted">手上还没有茶点。</p>
        <p v-if="loading" class="muted" role="status">正在读茶单…</p>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.gift-send { display:flex;flex-wrap:wrap;gap:12px;align-items:end;margin:16px 0; }
.gift-send label { display:grid;gap:4px;min-width:120px;flex:1; }
.gift-send input { box-sizing:border-box;width:100%;min-width:0; }
.gift-recipient { position:relative;display:grid;gap:4px;min-width: min(220px, 100%);flex:1; }
.gift-recipient-control { display:flex;gap:4px; }
.gift-recipient-control button { flex:none; }
.gift-recipient-menu {
  position:absolute;z-index:1;inset-inline:0;top:calc(100% + 4px);max-height:12rem;overflow:auto;
  border:1px solid var(--line-2);border-radius:var(--r-2);background:var(--panel-2);color:var(--text);
}
.gift-recipient-menu ul { list-style:none;margin:0;padding:4px; }
.gift-recipient-menu li,.gift-recipient-menu p { margin:0;padding:6px 8px;overflow-wrap:anywhere; }
.gift-recipient-menu li { cursor:pointer;border-radius:var(--r-1); }
.gift-recipient-menu li:hover,.gift-recipient-menu li[aria-selected='true'] { background:var(--panel);outline:1px solid var(--line-2); }
.gift-grid { display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:8px;margin-top:8px; }
.gift-card {
  display:grid;gap:2px;justify-items:start;text-align:left;padding:10px;cursor:pointer;
  border:1px solid var(--line-2);border-radius:var(--r-2);background:var(--panel-2);color:var(--text);
}
.gift-card.is-on { border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset; }
.gift-icon { font-size:20px;line-height:1; }
.gift-name { font-weight:600; }
.gift-card small { font-size:11px;line-height:1.35; }
.gift-held { display:flex;justify-content:space-between;align-items:center;gap:12px;margin:6px 0; }
.gift-line { margin:8px 0;padding:8px 10px;border-radius:var(--r-2);background:var(--panel-2);border:1px solid var(--line-2); }
</style>
