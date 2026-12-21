import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { webComponent } from '../helpers/game-component.ts';

class ApiError extends Error {
  status = 404;
}

function editor(drafts: string[] = [], used = 0) {
  const round = randomUUID();
  const publish = vi.fn().mockResolvedValue(false);
  const api = vi.fn();
  const component = webComponent('StoryEditor.vue', {
    '../api/client.ts': { api, ApiError },
    '../stores/parlor.ts': { newRequestId: randomUUID },
  });
  const { state, stop } = component.logic({ round, drafts, used, limit: 10, disabled: false, publish });
  return { round, state, api, publish, stop };
}

const file = () => new File(['sample'], 'story.png', { type: 'image/png' });

it('上传回包丢失后按上传编号核对草稿，自己只计一次，移除时释放对应名额', async () => {
  const { state, api, publish, stop } = editor();
  try {
    state.insert([file()]);
    api.mockRejectedValueOnce(new Error('上传回包丢失'));
    await state.send();
    const id = randomUUID();
    const key = api.mock.calls[0][1].headers['idempotency-key'];
    state.props.drafts = [id];
    state.props.draftUploadKeys = { [id]: key };
    expect(state.remaining.value).toBe(9);
    expect(state.otherDrafts.value).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
    const other = randomUUID();
    state.props.drafts.push(other);
    expect(state.otherDrafts.value).toEqual([other]);
    api.mockResolvedValueOnce({ ok: true });
    await state.remove(0);
    expect(api).toHaveBeenLastCalledWith(expect.stringContaining('/images/' + id), expect.objectContaining({ method: 'DELETE' }));
    expect(state.remaining.value).toBe(9);
  } finally { stop(); }
});

it('另一端删图后只重传缺失图片，保留图注、顺序和文字。结果未知时按原编号重试', async () => {
  const { state, round, api, publish, stop } = editor();
  try {
    const [lost, kept, restored] = [randomUUID(), randomUUID(), randomUUID()];
    state.insert([file(), file()]);
    state.lines.value = ['前', '中', '后'];
    state.pictures.value[0].alt = '灯';
    api.mockResolvedValueOnce({ imageId: lost }).mockResolvedValueOnce({ imageId: kept });
    await state.send();
    expect(state.error.value).toContain('未确认');
    publish.mockRejectedValueOnce(Object.assign(new ApiError('无效插图'), { status: 400 }));
    api.mockResolvedValueOnce({ round: { id: round, speaking: true, parts: [], draftImages: [kept] } });
    await state.send();
    expect(publish.mock.calls[1][0]).toEqual(publish.mock.calls[0][0]);
    expect(api).toHaveBeenCalledTimes(3);
    expect(state.needsUpload.value).toBe(true);
    expect(state.error.value).toContain('重新上传');
    expect(state.pictures.value[1].imageId).toBe(kept);
    api.mockResolvedValueOnce({ imageId: restored });
    publish.mockResolvedValueOnce(true);
    await state.send();
    expect(api).toHaveBeenCalledTimes(4);
    expect(api.mock.calls[3][1].body).toBe(api.mock.calls[0][1].body);
    expect(publish.mock.calls[2][0].blocks).toEqual([
      { type: 'text', text: '前' }, { type: 'image', imageId: restored, alt: '灯' },
      { type: 'text', text: '中' }, { type: 'image', imageId: kept, alt: '' }, { type: 'text', text: '后' },
    ]);
    expect(publish.mock.calls[2][0].requestId).not.toBe(publish.mock.calls[0][0].requestId);
  } finally { stop(); }
});

it('发段被拒时，已公开图片、换场或无法核实的图片不会被标为失效', async () => {
  const { state, round, api, publish, stop } = editor();
  try {
    const imageId = randomUUID();
    state.insert([file()]);
    api.mockResolvedValueOnce({ imageId })
      .mockResolvedValueOnce({ round: { id: round, speaking: true, parts: [{ blocks: [{ type: 'image', imageId }] }] } })
      .mockResolvedValueOnce({ round: { id: randomUUID(), speaking: true, parts: [] } })
      .mockRejectedValueOnce(new Error('网络中断'));
    publish.mockRejectedValue(Object.assign(new ApiError('段落格式无效'), { status: 400 }));
    for (let i = 0; i < 3; i++) {
      await state.send();
      expect(state.error.value).toBe('段落格式无效');
      expect(state.pictures.value[0].imageId).toBe(imageId);
      expect(state.needsUpload.value).toBe(false);
    }
  } finally { stop(); }
});

it('删除已生效但回包丢失，重试确认同场草稿已消失，保留文字直接发段', async () => {
  const { round, state, api, publish, stop } = editor();
  try {
    const imageId = randomUUID();
    api.mockResolvedValueOnce({ imageId })
      .mockRejectedValueOnce(new Error('连接中断'))
      .mockRejectedValueOnce(new ApiError('没有这张草稿图'))
      .mockResolvedValueOnce({ round: { id: round, speaking: true } });
    state.insert([file()]);
    state.lines.value = ['桥边', '的灯'];
    await state.send();
    expect(publish.mock.calls[0][0].blocks[1].imageId).toBe(imageId);
    await state.remove(0);
    expect(state.error.value).toBe('连接中断');
    expect(state.pictures.value).toHaveLength(1);
    await state.remove(0);
    expect(state.pictures.value).toHaveLength(0);
    expect(state.lines.value).toEqual(['桥边的灯']);
    publish.mockResolvedValueOnce(true);
    await state.send();
    expect(publish).toHaveBeenLastCalledWith({ round, text: '桥边的灯', requestId: expect.any(String) });
    expect(api).toHaveBeenCalledTimes(4);
  } finally { stop(); }
});

it('普通 404、非主讲、换场或仍有草稿时保留本地图片', async () => {
  const { state, round, api, stop } = editor();
  try {
    const imageId = randomUUID();
    state.insert([file()]);
    api.mockResolvedValueOnce({ imageId });
    await state.send();
    for (const current of [null, { id: round, speaking: false }, { id: randomUUID(), speaking: true },
      { id: round, speaking: true, draftImages: [imageId] }]) {
      api.mockRejectedValueOnce(new ApiError('未确认')).mockResolvedValueOnce({ round: current });
      await state.remove(0);
      expect(state.pictures.value).toHaveLength(1);
      expect(state.error.value).toBe('未确认');
    }
  } finally { stop(); }
});

it('刷新后扣除其他草稿，删除立即释放名额，本段已上传图片只计一次', async () => {
  const drafts = Array.from({ length: 10 }, () => randomUUID());
  const { state, api, stop } = editor(drafts);
  try {
    expect(state.remaining.value).toBe(0);
    state.insert([file()]);
    expect(state.pictures.value).toHaveLength(0);
    api.mockResolvedValueOnce({ ok: true });
    await state.discard(drafts[0]);
    expect(state.remaining.value).toBe(1);
    expect(state.otherDrafts.value).toHaveLength(9);
    state.insert([file()]);
    const imageId = randomUUID();
    api.mockResolvedValueOnce({ imageId });
    await state.send();
    state.props.drafts.push(imageId);
    expect(state.otherDrafts.value).toHaveLength(9);
    api.mockResolvedValueOnce({ ok: true });
    await state.discard(drafts[1]);
    expect(state.remaining.value).toBe(1);
    await state.remove(0);
    expect(state.remaining.value).toBe(2);
  } finally { stop(); }
});
