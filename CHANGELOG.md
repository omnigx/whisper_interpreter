# Changelog

## v0.6.4 (2026-12-11)

English segmentation unblocked (12-10 en→zh post-mortem) + audio-chain
settings persist across launches (12-11 field report). /
英文断句解锁（12-10 英→中场复盘）＋音频链设置跨启动持久化（12-11 实战）。

### Fixes / 修复

- **English period joins the sentence-end class — single-sourced** — the
  class now lives in one place (`punctHelpers.SENT_END_RE_SRC`) and feeds all
  call sites: probe-gate counting, trailing-punct detection, strategy-B
  split, and cap-tail re-joining (previously four independent literals — the
  root cause of the blind spot). Decimal dots (digit.digit) are excluded by
  definition: not a sentence end, and inside the dangling-word stripper they
  would corrupt numbers ("变成3.5" → "变成35"). A period with a non-digit on
  either side still counts ("we have 3. Next"). Abbreviation periods
  (U.S., e.g.) remain ungated — no mis-cut observed in the field so far. /
  **英文句号进入句末类，单一字义源**——字符类收敛到一处
  （`punctHelpers.SENT_END_RE_SRC`），供探测门槛计数、尾标点判定、策略 B
  拆分、撞顶尾巴并回共用（此前四处独立字面量＝盲区根因）。小数点
  （数字.数字）定义排除：非句末，且进入悬垂清理会篡改数字（"变成3.5"→
  "变成35"）；任一侧非数字仍计句末（"we have 3. Next"）。缩写句点
  （U.S.、e.g.）暂不设防——实战尚未见误切。

- **Per-language interior-sentence gate** — the probe gate drops to ≥1
  interior sentence end when the probe text is Latin-dominant (script-based
  detection, immune to LID errors); Chinese keeps ≥2. SenseVoice English
  places `.` only at true sentence ends (no breath-pause artifacts), so a
  single interior period already proves the first sentence closed. Strategy B
  gets the same branch, with split minimums scaled for character density
  (en head ≥8 / rest ≥12 chars; zh 6/8 unchanged). /
  **内部句末门槛按语言分支**——探测文本为拉丁字母主导时门槛降为 ≥1（脚本
  判定，免疫 LID 错误），中文维持 ≥2。SenseVoice 英文只在真句末放句号
  （无气口伪影），单个内部句末即证首句完结。策略 B 同步分支，拆分最小
  长度按字符密度放宽（英文首句 ≥8 / 剩余 ≥12 字符；中文 6/8 不变）。

- **Cap-tail re-joining works for English** — the 15 s-cap continuation merge
  (case B: a sentence-end punct within 15 chars of the next segment's start
  merges back into the cut segment) now recognizes English periods; English
  cap cuts previously never re-joined. /
  **撞顶尾巴并回对英文生效**——15s 撞顶后续段并回（情形B：新段开头
  ≤15 字内首个句末标点划归前句重译）现在识别英文句号；此前英文撞顶段
  从不并回。

- **Audio-chain settings persist** — 12-11 field report: the day's source
  needed 8× gain (the slider ceiling) all session; at the venue the analog
  level was audibly low even to the ear and had to be boosted at the mixing
  desk (noise floor rising with it) — an analog-side low level, not a gain
  ceiling deficiency, so the 8× cap stays. But gain reset to 1.0 at every
  launch: the opening paragraphs were lost while the level was re-discovered
  live. Gain, silence slider, 15 s cap, and input source now boot from the
  last session's values (localStorage snapshot, same pattern as the engine
  snapshot; debounce 800 ms on change; recording settings stay in
  config.json). Gain changes are now logged (`gain x → y`) like the other
  audio setters — gain was the only live setter without a change log, which
  forced field attribution to dig into the leveldb store. /
  **音频链设置持久化**——12-11 实战：当天音源需 8× 增益（滑杆上限）且
  全场稳定；现场人耳听感已明显偏小、须在调音台端加音量（噪音同步抬
  升）——模拟端低电平，非增益上限不足，8× 上限维持。但增益每次启动
  重置 1.0：开场段落在电平重新发现期间丢失。增益、断句停顿、15s 上限、
  输入源现在从上次会话值冷启动（localStorage 快照，与引擎快照同模式；
  变更防抖 800ms 落盘；录音设置仍在 config.json）。增益变更现在落日志
  （`gain x → y`），与其余音频 setter 对齐——此前 gain 是唯一不记变更
  日志的 live setter，实战归因只能翻 leveldb 实物。

Cut diagnostics now tag which language gate fired (`punct_cut_diag …
lang=en|zh`, strategy-B content prefix `en/zh`) for field read-outs. /
切割诊断日志标注触发的语言门槛（`punct_cut_diag … lang=en|zh`、策略 B
内容前缀），供实战复盘。

## v0.6.3 (2026-12-09)

Field-hardened after the 12-09 meeting (3.5 h, release build). Three fixes,
all traced to that session's logs. / 12-09 会议（3.5 小时，release 版）实战加固，
三项修复全部溯源自该场日志。

### Fixes / 修复

- **Packaged builds silently fell back to the energy VAD** — onnxruntime's
  wasm files could not load from inside the asar archive (same loader class
  as the v0.6.2 AudioWorklet issue), so Silero failed to initialize and the
  app fell back to the energy VAD: no hysteresis, no mid-band timeout, and
  punctuation-driven cutting was completely inert (0 punct cuts in 3.5 h;
  first 30 min fragmented at a 2.5 s median). Fix: asarUnpack `out/renderer/ort`
  + asset-base rewrite to the unpacked mirror. One fix restores the entire
  segmentation stack. /
  **打包版静默回退到能量 VAD**——onnxruntime 的 wasm 无法从 asar 内加载（与 v0.6.2
  的 AudioWorklet 问题同族），Silero 初始化失败后回退能量 VAD：无滞回、无 mid-band
  超时、标点切句完全失效（3.5 小时 0 次标点切割；前 30 分钟段长中位 2.5 秒）。
  修复：asarUnpack 解包 ort 资产＋静态资产基址改指 unpacked 镜像。一修回收整条断句体系。

- **Speech dict: fuzzy is now the default mode** — the 12-09 session loaded a
  67-term prep list (target-only) in exact mode: zero effect all meeting,
  masked by 213 phantom `stt_dict_applied` log events (self-map no-ops logged
  as corrections). Fixes: default mode is fuzzy (non-CJK keys now fall back
  to exact matching inside fuzzy, making it a true superset); from===to
  self-hits are no longer logged or counted. /
  **语音字典默认改为模糊模式**——12-09 加载了 67 条预判清单（target-only）但停留在
  全字模式：整场零效果，且被 213 条幻影 `stt_dict_applied` 日志掩盖（自映射空转被
  记为纠正）。修复：默认模糊（非汉字 key 在模糊模式内回退全字匹配，成为真超集）；
  from===to 自命中不再记日志不计数。

- **Idle-noise fragment interception extended** — background music / idle
  periods hallucinated fragments: lone punctuation (55 in that session),
  single Latin letters ("I." "O."), kana/hangul singles. Now: pure-punctuation
  finals are dropped unconditionally (zero information); ≤2-char non-Hanzi
  fragments are dropped under a zh-dominant context prior. Replay on the 12-09
  log: 61 of 110 junk fragments removed, 0 real content affected. /
  **空闲噪声碎片拦截扩展**——背景音乐/空闲期幻觉出碎片：纯标点（该场 55 条）、
  拉丁单字母（"I." "O."）、假名/谚文单字。现在：纯标点条目无条件丢弃（零信息量）；
  ≤2 字非汉字碎片在中文主导先验下丢弃。12-09 日志回放：110 条垃圾清掉 61 条，
  真实内容零误伤。

## v0.6.2 (2026-12-05)

### Features

- **Docked-window audio remote control** — a fourth button (sliders icon) in the
  docked subtitle window opens a Gain / Segment / Silence panel mirroring the
  main AudioControlPanel. Mirror-state downstream + IPC upstream, routed into
  the existing live setters (VAD/STT side effects and settings logs identical
  to the main panel).
- **Session-scoped speech-dict mirror** — any dict change (quick-add / remove /
  file load) debounce-writes `terms/stt_dict/<logStamp>_stt_dict.json`, the
  same stamp family as the session's logs and recording. Lazy creation: no
  file until the first change; zero close-time work. `default.json` remains
  the auto-loaded curated base and is never auto-written. Fixes the root cause
  that quick-adds never persisted (the write path was dead code).
- **Foreign-singleton interception** — SenseVoice occasionally mis-hears
  Chinese filler syllables as lone kana (with wrong `lang_tag` too). Script-based
  detection (immune to LID errors) + contextual language prior: ≤2 non-Hanzi
  non-Latin chars in a zh-dominant context are dropped silently before the
  transcript. Latin acronyms and Chinese short replies are out of scope;
  dropped entries never feed the prior.
- **Dict entry flash highlight** — newly added entries get a 3 s gray row
  shading and scroll to list center (nonce re-triggers on same-key re-add).
- **Docked-window drag area** extended to the full top bar (always-on,
  move cursor); the floating window keeps its hover-reveal grip.

### Fixes

- **Packaged builds: AudioWorklet failed to load** ("Unable to load a worklet's
  module") — `audioWorklet.addModule` bypasses the asar virtual FS. Fix:
  `asarUnpack` for worklet files + URL rewrite to the `app.asar.unpacked`
  mirror.
- **Docked window broke DWM snap-group shared-edge resizing** — default
  always-on-top removed; top-most is now part of the locked state
  (top-most + click-through + frozen geometry, all reverted on unlock).
- **Spurious "switched to model" divider on startup** — the identity-change
  baseline now keeps refreshing until engine boot settles.
- **Foreign-singleton / junk fragments** reached the transcript (the old junk
  filter only blocked the LLM call); typography unification across the four
  panels (hint font size and vertical placement).

## v0.6.1 (2026-11-13)

- **Docked subtitle window** — opaque, DWM-snappable variant of the floating
  subtitle window; independent lifecycle (dual-screen: projector floating +
  local docked); lock = snap-gated three-piece state.
- **Punctuation-driven cutting v3** — third segmentation signal (alongside
  silence and the 15 s cap): periodic STT-buffer probing over a second
  websocket; two-interior-sentence gate (trailing-artifact punct excluded),
  dangling-connective blacklist, confirm window = silence slider.
- **Interior artifact-punct hygiene** — dangling word + sentence punct +
  following text ⇒ strip and join ("演变成。973" → "演变成973").
- **Speech-dict session logging** — startup snapshot (mode/entries/source),
  `dict_loaded` / `dict_mode_change` events, `dict_mode` on every hit.
- Bottom-panel drawer UI with mirrored-curtain animation.

## v0.6.0 (2026-11-13)

- Speech-dict suite: fuzzy pinyin matching (pinyin-pro), safe JSON import
  (object / self-map / array formats; injection-hardened), whole-line-loss bug
  fix, 20+ unit tests.
- VAD mid-band 3 s timeout (mid-band hold no longer stalls segments to the
  15 s cap).
- Consolidation point for the docked-window line (rollback anchor).

---

Earlier history: see `git log` (v0.4.0 and before).
