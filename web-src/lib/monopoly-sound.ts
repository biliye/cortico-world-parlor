/** 在点击时解锁音频，由调用方在收到成功回执后播放。 */
export function createMonopolySound(enabled: () => boolean) {
  let player: { context: AudioContext; gain: GainNode } | undefined;
  const buffers = new Map<string, Promise<AudioBuffer>>();

  function loadBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
    const cached = buffers.get(url);
    if (cached) return cached;
    const loading = fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error('音效加载失败');
        return response.arrayBuffer();
      })
      .then((bytes) => context.decodeAudioData(bytes))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, loading);
    return loading;
  }

  function prepare(url: string): (() => void) | undefined {
    if (!enabled()) return;
    try {
      if (!player) {
        const context = new AudioContext();
        const gain = context.createGain();
        gain.gain.value = 0.28;
        gain.connect(context.destination);
        player = { context, gain };
      }
      const { context, gain } = player;
      // resume 必须在点击处理函数内调用，即使网络回执晚于用户手势。
      const unlocked = context.state === 'running' ? undefined : context.resume();
      const ready = Promise.all([unlocked, loadBuffer(context, url)]).then(([, buffer]) => buffer, () => null);
      return () => {
        void ready.then((buffer) => {
          if (!buffer || player?.context !== context || context.state !== 'running' || !enabled()) return;
          const source = context.createBufferSource();
          source.buffer = buffer;
          source.connect(gain);
          source.start();
        }).catch(() => { /* 音频不可用时继续走棋。 */ });
      };
    } catch {
      return;
    }
  }

  function dispose(): void {
    const context = player?.context;
    player = undefined;
    buffers.clear();
    if (context) void context.close().catch(() => {});
  }

  return { prepare, dispose };
}
