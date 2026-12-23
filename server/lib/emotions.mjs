/**
 * 七类表情键 —— 服务端的唯一副本。
 *
 * 为什么要在这里**重复一遍**而不是从 `src/core/types.ts` 引：
 * 那个文件是 TypeScript，Node 不能直接 import（服务端零构建、零 npm 依赖）。
 * 所以这是一处**刻意的重复**，代价是两边必须同步。核对方式写在下面：
 *
 *   真源：face-expression-system-2.0/src/core/types.ts 的 EMOTION_KEYS
 *   顺序：neutral, happy, sad, angry, fearful, disgusted, surprised
 *
 * 顺序不是随便排的：`stats` 的 `topEmotions` 用它打破并列，
 * 顺序一变，同样输入会输出不同的「前 3 名」。前端 task-45 的 CSV/stats 也用同一顺序。
 */
export const EMOTION_KEYS = Object.freeze([
  'neutral',
  'happy',
  'sad',
  'angry',
  'fearful',
  'disgusted',
  'surprised',
])

/** 中文名，仅供服务端日志/CSV 用（前端有自己的 EMOTION_LABEL） */
export const EMOTION_LABEL = Object.freeze({
  neutral: '中性',
  happy: '高兴',
  sad: '悲伤',
  angry: '愤怒',
  fearful: '恐惧',
  disgusted: '厌恶',
  surprised: '惊讶',
})
