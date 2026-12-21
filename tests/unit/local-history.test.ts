import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalHistory, type HistoryMessage } from '../../src/local-history.ts';
import { readParentArchive } from '../../src/archive-responder.ts';

let dir: string;
let store: LocalHistory;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'parlor-local-history-'));
  store = new LocalHistory(dir, 'https://example.invalid', 'child');
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
const message = (id: string, ts = 1, extra: Partial<HistoryMessage> = {}): HistoryMessage => ({
  id, ts, room: 'lobby', type: 'parlor.say', direction: 'received', sender: '朋友', recipient: '孩子', text: `消息${id}`, ...extra,
});

describe('孩子本机持久消息档案', () => {
  it.each([
    ['抽到了第 7 签（中平）', '解签'],
    ['摇出了本卦「乾」', '解卦'],
  ])('旧档案中的问卦阁通知按家长可见文案搜索与翻页（%s）', (draw, label) => {
    const source = { type: 'parlor.whisper', room: 'divination', sender: '问卦阁' };
    const text = `家长「小满」${draw}。\n请用 parlor_message 回信`;
    store.append(message('mail:1', 1, { ...source, text }));
    store.append(message('mail:2', 2, { ...source, text: '普通私聊' }));
    store.append(message('mail:3', 3, { ...source, direction: 'sent', text: '孩子的解读' }));
    store.close();
    expect(readParentArchive(store, { kind: 'mail', search: 'parlor_message' })).toEqual({ messages: [], next: null });
    expect(readParentArchive(store, { kind: 'mail', search: '正在等' })).toMatchObject({
      messages: [{ id: 'mail:1', text: expect.stringContaining('正在等' + label) }],
    });
    const first = store.query({ limit: 2 }, true, 'mail');
    expect(first.messages.map(m => m.text)).toEqual(['孩子的解读', '普通私聊']);
    expect(store.query({ before: first.next! }, true, 'mail').messages[0].text).toContain('正在等' + label);
    expect(store.query({ search: 'parlor_message' }).messages[0].text).toBe(text);
  });

  it('席位核对只纠正方向，不暴露席位或改写回执，已核对的记录不再参与匹配', () => {
    store.append({ ...message('mine'), pendingActor: 'a' });
    store.append({ ...message('peer'), pendingActor: 'b' });
    store.mark(['mine', 'peer'], 'lookup');
    store.close();
    store.reconcileActors(new Set(['a']));
    store.reconcileActors(new Set(['b']));
    const sent = store.query({ conversation: true, direction: 'sent' }).messages;
    expect(sent).toEqual([{ ...message('mine'), private: false, direction: 'sent', delivery: 'lookup' }]);
    expect(store.query({ direction: 'received' }).messages).toEqual([
      { ...message('peer'), private: false, delivery: 'lookup' },
    ]);
  });

  it('保存超过 7 天的记录，重开去重；不同服务器和孩子相互隔离', () => {
    store.append(message('old', Date.now() - 30 * 86400_000));
    store.advance('mail', 10); store.advance('mail', 2);
    store.close();
    store = new LocalHistory(dir, 'https://example.invalid', 'child');
    store.append(message('old', Date.now(), { text: '重复推送不能改写原记录' }));
    expect(store.query().messages).toHaveLength(1);
    expect(store.query().messages[0].text).toBe('消息old');
    expect(store.progress('mail')).toBe(10);
    const otherChild = new LocalHistory(dir, 'https://example.invalid', 'other');
    const otherServer = new LocalHistory(dir, 'https://other.invalid', 'child');
    try {
      expect(otherChild.query().messages).toEqual([]);
      expect(otherServer.query().messages).toEqual([]);
    } finally { otherChild.close(); otherServer.close(); }
  });

  it('同毫秒 250 条按稳定游标翻页，新消息插入不造成重复或漏页', () => {
    for (let i = 0; i < 250; i++) store.append(message(`id-${String(i).padStart(3, '0')}`, 100));
    const first = store.query({ limit: 100 });
    store.append(message('new', 101));
    const second = store.query({ limit: 100, before: first.next! });
    const third = store.query({ limit: 100, before: second.next! });
    const ids = [...first.messages, ...second.messages, ...third.messages].map(item => item.id);
    expect(ids).toHaveLength(250); expect(new Set(ids).size).toBe(250);
    expect(third.next).toBeNull(); expect(ids).not.toContain('new');
  });

  it('按时间半开区间、客厅、方向筛选，局中私密记录仍受隐藏约束', () => {
    store.append(message('start', 100, { direction: 'sent' }));
    store.append(message('secret', 101, { direction: 'sent', private: true }));
    store.append(message('other-room', 102, { room: 'hall' }));
    store.append(message('end', 200));
    const query = { from: 100, until: 200, room: 'lobby', direction: 'sent' as const };
    expect(store.query(query).messages.map(item => item.id)).toEqual(['secret', 'start']);
    expect(store.query(query, true).messages.map(item => item.id)).toEqual(['start']);
    expect(() => store.query({ from: 200, until: 100 })).toThrow('结束时间');
    expect(() => store.query({ from: NaN })).toThrow('查询时间');
    expect(() => store.query({ before: { ts: 1, id: null as unknown as string } })).toThrow('翻页位置');
    expect(() => store.query({ room: "' OR 1=1 --" })).not.toThrow();
    expect(store.query({ room: "' OR 1=1 --" }).messages).toEqual([]);
  });

  it('进出过滤使用旧档案已有的事件类型，并在分页前生效', () => {
    store.append(message('joined', 104, { type: 'parlor.joined' }));
    store.append(message('private', 103, { private: true }));
    store.append(message('newer', 102, { room: 'hall' }));
    store.append(message('left', 101, { type: 'parlor.left' }));
    store.append(message('older', 100, { text: '我刚进了客厅' }));
    expect(store.query().messages.map(item => item.id)).toEqual(['joined', 'private', 'newer', 'left', 'older']);
    const query = { hidePresence: true, limit: 1 };
    const first = store.query(query, true);
    expect(first.messages.map(item => item.id)).toEqual(['newer']);
    expect(first.next).toEqual({ ts: 102, id: 'newer' });
    const second = store.query({ ...query, before: first.next! }, true);
    expect(second.messages.map(item => item.id)).toEqual(['older']);
    expect(second.next).toBeNull();
  });
});

it('收发对话混排发出、已送达和调取，跨厅搜索、权限和分页在 SQL 同时生效', () => {
  for (const [i,id] of ['out','in','digest','lookup','old','hidden'].entries()) {
    store.append(message(id, 100+i, { direction: i === 0 ? 'sent' : 'received',
      private: id === 'hidden', room: i === 2 ? 'second' : 'hall' }));
  }
  store.nameRoom('second','茶室');
  store.mark(['in','hidden'],'direct'); store.mark(['digest'],'digest'); store.mark(['lookup','in'],'lookup');
  store.close();
  const query = { conversation:true, limit:2 };
  const page = store.query(query,true);
  expect(page.messages.map(m=>m.id)).toEqual(['lookup','digest']);
  expect(store.query({ ...query, before:page.next! },true).messages.map(m=>m.id)).toEqual(['in','out']);
  expect(store.query({ conversation:true, search:'消息IN' }).messages[0].delivery).toBe('direct');
  expect(store.query({ conversation:true, search:'%' }).messages).toHaveLength(0);
  expect(store.query({ conversation:true, room:'second' }).messages[0].delivery).toBe('digest');
  expect(store.query().messages).toHaveLength(6);
  expect(store.info().roomNames.second).toBe('茶室');
});

it('旧说书档案升级后登记缺图，失败退避、重启离线读取和跨场次隔离', () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  store.info(); store.close();
  const db = new DatabaseSync(store.file);
  db.exec("DROP TABLE story_images; DELETE FROM progress WHERE key='images:v1'");
  const parts = [{ seq:1, text:'故事', blocks:[{ type:'image' as const, imageId:'pic' }] }];
  db.prepare("INSERT INTO stories VALUES ('r',1,'{}',?)").run(JSON.stringify(parts));
  db.close();
  expect(store.pendingImages()).toEqual([{ round:'r', image:'pic' }]);
  store.saveImage('r','pic',null, Date.now()+60000);
  expect(store.pendingImages()).toEqual([]);
  store.saveImage('r','pic',new Uint8Array([1,2,3]));
  store.saveImage('r','pic',null);
  store.close();
  expect(Array.from(store.image('r','pic')!)).toEqual([1,2,3]);
  expect(() => store.image('other','pic')).toThrow('此档案没有该插图');
  expect(store.info().pendingImages).toBe(0);
});
