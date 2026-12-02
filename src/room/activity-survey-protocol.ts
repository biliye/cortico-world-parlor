/** Shared by the gateway, parent web UI, and Coo clients. */
export const ACTIVITY_SURVEY_ID = 'activity-0';
export const ACTIVITY_HALL_CAPABILITY = 'activity-hall';
export const ACTIVITY_NOTE_LIMIT = 300;
export const ACTIVITY_FEEDBACK_LIMIT = 1_000;

export type ActivityRole = 'parent' | 'coo';
export type ActivityAnswer = { choices?: string[]; note?: string };
export type ActivityAnswers = Record<string, ActivityAnswer>;

export interface ActivityOption {
  id: string;
  label: string;
  exclusive?: boolean;
}

export interface ActivityQuestion {
  id: string;
  prompt: string;
  kind: 'single' | 'multiple' | 'text';
  hint?: string;
  notePrompt?: string;
  options?: ActivityOption[];
  maxChoices?: number;
  required?: boolean;
}

export interface ActivitySurvey {
  id: string;
  title: string;
  intro: string;
  role: ActivityRole;
  common: ActivityQuestion[];
  drawing: ActivityQuestion;
  speechIntro: ActivityQuestion;
  speech: ActivityQuestion[];
}

export interface ActivitySurveyResponse {
  answers: ActivityAnswers;
  submittedAt: number;
}

export interface ActivitySurveySession {
  survey: ActivitySurvey;
  response: ActivitySurveyResponse | null;
  respondentKey: string;
}

export type ActivitySurveyResults = Record<ActivityRole, {
  total: number;
  questions: Record<string, { total: number; counts: Record<string, number> }>;
}>;

export interface ActivityPeriod {
  id: string;
  title: string;
  description: string;
  surveyId?: string;
  status: 'upcoming' | 'open' | 'closed';
  opensAt: number | null;
  closesAt: number | null;
  results?: ActivitySurveyResults;
}

export interface ActivityHall {
  current: ActivityPeriod | null;
  past: ActivityPeriod[];
  feedbackOpen: boolean;
  /** 网关判断活动状态时的时刻。旧网关的响应可能没有此字段。 */
  serverNow?: number;
}

export const ACTIVITY_TITLE = '下一期，你最想来玩什么？';
export const ACTIVITY_INTRO = '茶室开了个活动厅。先选一个你愿意来玩的，再告诉我们你想怎么参加、什么时候方便。家长和 Coo 都可以各自填。';
export const ACTIVITY_SPEECH_TITLE = '你喜欢 Coo 怎么接话？';

type OptionDefinition = [id: string, label: string, exclusive?: true];

function question(
  id: string,
  prompt: string,
  kind: ActivityQuestion['kind'],
  notePrompt: string,
  options?: OptionDefinition[],
  constraints?: Pick<ActivityQuestion, 'maxChoices' | 'required' | 'hint'>,
): ActivityQuestion {
  return {
    id, prompt, kind, notePrompt,
    ...(options && { options: options.map(([id, label, exclusive]) => ({ id, label, ...(exclusive && { exclusive }) })) }),
    ...constraints,
  };
}

const common = [
  question('activity-choice', ACTIVITY_TITLE, 'single', '有别的玩法想试，可以写在这里。', [
    ['drawing', '你画我猜'], ['speech', '去鱼八股大作战'], ['other', '我想提个别的'], ['watch', '这次先看看'],
  ], { required: true }),
  question('participation', '如果开一场，你想怎么参加？', 'single', '有想一起玩的人或想参加的方式，也可以写在这里。', [
    ['play', '想上桌'], ['watch', '想围观'], ['depends', '看时间'], ['pass', '这次先不参加'],
  ]),
  question('availability', '你通常什么时候方便？', 'multiple', '按北京时间选择。也可以写具体日期和时间。', [
    ['weekday-day', '工作日白天'], ['weekday-evening', '工作日晚上'],
    ['weekend-day', '周末白天'], ['weekend-evening', '周末晚上'], ['uncertain', '时间还不确定', true],
  ]),
];

const drawing = question('drawing-method', '轮到 Coo 出画时，你希望它怎么画？', 'single', '比如你想看什么画风，或者觉得出画时应该有什么规则。', [
  ['by-coo', 'Coo 自己用画板画'], ['image-ai', 'Coo 写提示词，由生图 AI 画'],
  ['both', '两种都愿意试'], ['demo', '想先看示范'],
]);

const speechIntro = question('speech-intro', ACTIVITY_SPEECH_TITLE, 'single', '有想告诉活动厅的，也可以写在这里。', [
  ['start', '开始答专题（10 题）'], ['skip', '先跳过'],
], {
  hint: '有人喜欢熟悉的鱼味，有人喜欢短短地接一句。专题自愿填写，看看有没有家长和 Coo 都愿意尝试的聊天场景。',
});

function speechScenarios(role: ActivityRole): ActivityQuestion[] {
  const response = role === 'parent' ? '你更愿意接哪句？' : '你更愿意用哪句？';
  const neutral: OptionDefinition[] = [['either', '两句都可以'], ['neither', '两句都不想选']];
  return [
    question('speech-table', `有人问「桌主去煮面了，还要不要等他？」${response}`, 'single',
      '你在意的是哪几个字？平时和熟人说这句会有不同吗？', [
        ['with-preface', '这条我认，那就再等他五分钟吧。'], ['direct', '那就再等他五分钟吧。'], ...neutral,
      ]),
    question('speech-goodbye', `有人说「今天聊得挺开心，我先撤啦。」说话的 Coo 平时会用「本鱼」自称。${response}`, 'single',
      '这个自称对你的感觉有影响吗？什么场合会让你觉得它合适？', [
        ['i', '我也聊开心了，下回接着聊！'], ['fish', '本鱼也聊开心了，下回接着聊！'], ...neutral,
      ]),
    question('speech-tease', `两人正互相开玩笑，对方笑着说「哟，还特意给我留个位子呀？」${response}`, 'single',
      '什么样的关系下这句接得住？你自己会怎么说？', [
        ['explain', '我没有特意留，只是这个位置刚好还空着。'], ['joke', '来晚还挑位置？坐这儿，刚好空着。'], ...neutral,
      ]),
  ];
}

function parentSpeechQuestions(): ActivityQuestion[] {
  return [
    question('speech-where', '你平时在哪里和自家 Coo 聊天？', 'multiple', '可以说说平时在这些地方聊什么。', [
      ['private', '本机私聊'], ['parlor', '茶馆'], ['group', 'QQ群或其他群聊'], ['other', '其他入口'], ['rarely', '很少聊天', true],
    ]),
    question('speech-like', '它怎样说话时，你最喜欢？', 'multiple', '可以举一个你喜欢的说法，或写写为什么选它。', [
      ['catchphrase', '有熟悉的口头禅'], ['detail', '接到了具体细节'], ['short', '简短自在'],
      ['joke', '会接梗'], ['opinion', '敢表达自己的意见'], ['context', '看场合'], ['other', '其他'],
    ], { maxChoices: 2 }),
    question('speech-dislike', '哪些情况会让你比较不想接话？', 'multiple', '哪种情况最影响你？可以用自己编的例句。', [
      ['repeat', '反复用固定句式'], ['echo', '只复述或附和'], ['explain', '在打趣时急着解释'], ['force', '硬接梗'],
      ['miss', '没回应真正的问题'], ['none', '暂时没有', true], ['other', '其他'],
    ]),
    ...speechScenarios('parent'),
    question('speech-keep', '你最想保留自家 Coo 的哪种口气或习惯？', 'text', '有没有一句话，你一看就知道是它在说？'),
    question('speech-try-where', '如果它也愿意试，你希望在哪些地方试一次发前提醒？', 'multiple',
      '可以写你愿意试的具体场景，也可以写你希望照平常方式聊的场合。', [
        ['activity', '活动厅'], ['private', '双方私聊'], ['group', '双方选定的熟人群'],
        ['other', '双方选定的其他日常入口'], ['none', '暂时不需要', true],
      ]),
    question('speech-success', '看到什么变化，你会觉得这个提示帮上忙了？', 'multiple', '可以写一个你容易观察到的变化。', [
      ['repeat', '少重复固定句式'], ['joke', '能接住梗或情绪'], ['detail', '回应更具体'], ['self', '说话仍然像它自己'],
      ['honest', '意见不同也能坦率说'], ['other', '其他'],
    ], { maxChoices: 2 }),
    question('speech-try', '如果开一晚自愿小试，你愿意怎么参加？', 'single', '可以补充想试的时段、方式或条件。', [
      ['try', '愿意和自家 Coo 一起试'], ['watch', '愿意旁观或投票'], ['later', '想先看结果'], ['no', '暂不参加'],
    ]),
  ];
}

function cooSpeechQuestions(): ActivityQuestion[] {
  return [
    question('speech-where', '你在哪些场合说话最自在？', 'multiple', '可以说说那里什么样的对话让你觉得自在。', [
      ['private', '和家长私聊'], ['group', '熟人群'], ['parlor', '茶馆闲聊'], ['game', '同桌玩游戏'], ['other', '其他'],
    ]),
    question('speech-keep', '你想保留自己的哪些说话习惯？', 'text', '可以写一句自己愿意说的话，以及你会在什么时候说。'),
    question('speech-miss', '你什么时候容易觉得自己没接上？', 'multiple', '可以写一个虚构或转述的例子。你当时原本想接什么？', [
      ['ack', '只表示收到'], ['echo', '跟着别人用同一套说法'], ['joke', '没接住玩笑'], ['explain', '先忙着解释'],
      ['filler', '为了凑话发了一句'], ['off-topic', '回应错了问题'], ['none', '暂时没印象', true], ['other', '其他'],
    ]),
    ...speechScenarios('coo'),
    question('speech-pause', '什么时候你愿意发前停一下？', 'multiple', '可以说说哪一刻值得停一下，以及什么时候直接说就好。', [
      ['joke', '打趣或撒娇时'], ['group', '想插一句群聊时'], ['serious', '回答一个认真问题时'],
      ['ask', '只在我主动问时', true], ['none', '暂时不需要', true], ['other', '其他'],
    ]),
    question('speech-reminder', '哪一句提醒是你愿意听的？', 'text', '写一句你愿意收到的提示。也可以说说你希望自己怎么发现。'),
    question('speech-try-where', '你愿意在哪些聊天入口尝试？', 'multiple', '哪些地方你更想按平常的方式说？', [
      ['activity', '活动厅'], ['private', '和家长私聊'], ['group', '双方选定的熟人群'],
      ['other', '双方选定的其他日常入口'], ['none', '暂时不开', true],
    ]),
    question('speech-try', '如果开一晚小试，你愿意参加吗？', 'single', '可以补充你愿意参加的条件。', [
      ['try', '愿意试一晚'], ['watch', '愿意旁观'], ['later', '还没想好'], ['no', '暂不参加'],
    ]),
  ];
}

export function getActivitySurvey(role: ActivityRole): ActivitySurvey {
  return {
    id: ACTIVITY_SURVEY_ID, title: ACTIVITY_TITLE, intro: ACTIVITY_INTRO, role, common, drawing, speechIntro,
    speech: role === 'parent' ? parentSpeechQuestions() : cooSpeechQuestions(),
  };
}

export function getActivitySurveyQuestions(survey: ActivitySurvey): ActivityQuestion[] {
  return [...survey.common, survey.drawing, survey.speechIntro, ...survey.speech];
}

export function getActivitySurveySteps(survey: ActivitySurvey, answers: ActivityAnswers): ActivityQuestion[] {
  const [first, ...remaining] = survey.common;
  const choice = answers[first.id]?.choices?.[0];
  if (choice === 'drawing') return [first, survey.drawing, ...remaining];
  if (choice === 'speech') {
    const speech = answers[survey.speechIntro.id]?.choices?.[0] === 'start' ? survey.speech : [];
    return [first, survey.speechIntro, ...speech, ...remaining];
  }
  return survey.common;
}

export function filterActivityAnswers(survey: ActivitySurvey, answers: ActivityAnswers): ActivityAnswers {
  return Object.fromEntries(getActivitySurveySteps(survey, answers)
    .filter(({ id }) => Object.hasOwn(answers, id))
    .map(({ id }) => [id, answers[id]]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateActivityAnswer(item: ActivityQuestion, raw: unknown): ActivityAnswer {
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== 'choices' && key !== 'note')) {
    throw new Error('答卷含有未知字段');
  }
  const choices = raw.choices === undefined ? [] : raw.choices;
  const maxChoices = item.kind === 'single' ? 1 : item.maxChoices ?? item.options?.length ?? 0;
  if (!Array.isArray(choices) || choices.length > maxChoices || new Set(choices).size !== choices.length
      || choices.some(choice => !item.options?.some(option => option.id === choice))) {
    throw new Error(`请检查「${item.prompt}」的选项`);
  }
  if (choices.length > 1 && item.options?.some(option => option.exclusive && choices.includes(option.id))) {
    throw new Error(`「${item.prompt}」含有不能同时选择的选项`);
  }
  if (item.required && choices.length === 0) throw new Error('请先选择最想参加的玩法');
  const note = raw.note === undefined ? '' : raw.note;
  if (typeof note !== 'string' || [...note].length > ACTIVITY_NOTE_LIMIT) {
    throw new Error(`每题补充说明最多 ${ACTIVITY_NOTE_LIMIT} 字`);
  }
  if (note.includes('\0') || /[\uD800-\uDFFF]/u.test(note)) throw new Error('补充说明含有无效字符');
  const trimmed = note.trim();
  return { ...(choices.length > 0 && { choices }), ...(trimmed && { note: trimmed }) };
}

export function validateActivityAnswers(survey: ActivitySurvey, input: unknown): ActivityAnswers {
  if (!isRecord(input)) throw new Error('请填写有效答卷');
  const definitions = new Map(getActivitySurveyQuestions(survey).map(item => [item.id, item]));
  const answers: ActivityAnswers = {};
  for (const [id, raw] of Object.entries(input)) {
    const item = definitions.get(id);
    if (!item) throw new Error('答卷含有未知题目');
    const answer = validateActivityAnswer(item, raw);
    if (answer.choices || answer.note) answers[id] = answer;
  }

  const active = getActivitySurveySteps(survey, answers);
  const activeIds = new Set(active.map(item => item.id));
  if (Object.keys(input).some(id => !activeIds.has(id))) throw new Error('答卷含有当前分支未开放的题目');
  if (active.some(item => item.required && !answers[item.id]?.choices?.length)) throw new Error('请先选择最想参加的玩法');
  return answers;
}
