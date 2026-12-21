<script setup lang="ts">
import { ref } from 'vue';
import { storyImagePath, type StoryPart } from '../../src/protocol/story-protocol.ts';

defineProps<{ round: string; parts: StoryPart[] }>();
const failed = ref(new Set<string>());
</script>

<template>
  <template v-for="part in parts" :key="part.seq">
    <p v-if="!part.blocks">{{ part.text }}</p>
    <template v-for="(block, i) in part.blocks" v-else :key="i">
      <p v-if="block.type === 'text'">{{ block.text }}</p>
      <figure v-else>
        <span v-if="failed.has(block.imageId)">插图已过期或暂时不可用</span>
        <a v-else :href="storyImagePath(round, block.imageId) + '?size=display'" target="_blank" rel="noopener noreferrer">
          <img loading="lazy" :src="storyImagePath(round, block.imageId)" :alt="block.alt || '查看大图'"
            :width="block.width" :height="block.height" @error="failed.add(block.imageId)" />
        </a>
        <figcaption v-if="block.alt">{{ block.alt }}</figcaption>
      </figure>
    </template>
  </template>
</template>

<style scoped>
p { white-space: pre-wrap; overflow-wrap: anywhere; }
figure { margin: 1rem auto; text-align: center; }
img { max-width: min(100%, 512px); height: auto; max-height: 48vh; object-fit: contain; border-radius: var(--r-2); cursor: zoom-in; }
figcaption, figure span { color: var(--muted); font-size: .9rem; overflow-wrap: anywhere; }
</style>
