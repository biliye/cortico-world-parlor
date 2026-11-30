import { ref } from 'vue';

// 房间与来信分别轮询。任一处发现账号切换，都要让另一处丢弃旧资料。
export const divinationAccountId = ref<string | null>();
