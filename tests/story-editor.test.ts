import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { webComponent } from './helpers/game-component.ts';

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
