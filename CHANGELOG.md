# Changelog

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
