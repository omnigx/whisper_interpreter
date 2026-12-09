# Changelog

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
