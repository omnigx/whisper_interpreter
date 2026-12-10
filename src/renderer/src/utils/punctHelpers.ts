/**
 * 句末标点（单一字义源）：标点切句探测、策略 B 拆分、尾标点判定、悬垂
 * 伪影清理共用，防止改动时再漏一处（12-10 英→中场事故：四个调用点各写
 * 一份字面量，英文句号无处可补）。英文句号纳入的依据：SenseVoice 中文
 * 在气口打句号（声学停顿≠语义完结，靠两句门槛过滤），英文只在真句末
 * 放 .，单个即可信（门槛降为 1，见 useAudioPipeline）。
 * 小数点排除：仅两侧均为数字的 .（数字.数字）不算句末，且进入悬垂清理
 * 会删点篡改数字（"变成3.5"→"变成35"）；任一侧非数字即计句末（"we have
 * 3. Next"句号在数字后仍算）。缩写句点（U.S./e.g.）暂不设防——实战未见
 * 误切例，先跑会议观察。
 */
export const SENT_END_CHARS = '。！？!?'
export const SENT_END_RE_SRC = `[${SENT_END_CHARS}]|(?<!\\d)\\.|\\.(?!\\d)`

/**
 * 句中伪影句号清理。
 *
 * SenseVoice 按声学停顿打标点：气口处的句末标点常落在语义未完的位置
 * （"那么后来演变成。973计划"）。判据＝标点前紧邻悬垂词（连接词，或
 * 必须带宾语却还没带出的动词），且标点后仍有正文（句尾标点是翻译单元
 * 边界，保留不动）。命中即删标点拼接。
 */
export const DANGLING_WORDS = [
  '演变成', '所以说', // 3字优先
  '并且', '当然', '然后', '但是', '而且', '因为', '如果', '虽然',
  '就是', '还有', '或者', '同时', '接着', '于是', '以及', '变成',
  '形成', '称为', '叫做', '所以'
] as const

// 长词在前，防短词截断匹配（变成 吃掉 演变成）
const WORDS_ALT = [...DANGLING_WORDS].sort((a, b) => b.length - a.length).join('|')

/** 句中伪影：悬垂词 + 句末标点 + 后续正文 */
const INTERIOR_RE = new RegExp(
  `(${WORDS_ALT})(?:${SENT_END_RE_SRC})(?=[^\\s${SENT_END_CHARS}.])`,
  'g'
)

/** 句尾悬垂：悬垂词 + 句末标点收尾（标点切句的"暂不切"判据） */
const TRAILING_RE = new RegExp(`(?:${WORDS_ALT})(?:${SENT_END_RE_SRC})$`)

/** 去掉句中伪影句号；返回清理后文本与命中的悬垂词列表 */
export function stripDanglingPunct(text: string): { text: string; stripped: string[] } {
  const stripped: string[] = []
  const out = text.replace(INTERIOR_RE, (_m, word: string) => {
    stripped.push(word)
    return word
  })
  return { text: out, stripped }
}

/** 句尾是否以悬垂词+句末标点收尾（标点切句守卫用） */
export function endsDangling(text: string): boolean {
  return TRAILING_RE.test(text)
}
