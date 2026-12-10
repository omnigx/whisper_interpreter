import { useAppStore } from '../stores/appStore'
import {
  clampVadSilenceMs,
  isAudioInputSource,
  type AudioSettings
} from '@shared/types'

/**
 * 音频链设置持久化（localStorage，与引擎快照同模式）。
 *
 * 动机（12-11 实战）：增益不在持久化范围，每次启动重置 1.0——开场段落
 * 在电平被重新发现期间丢失（当天实际需要 8×，拉满滑杆全程稳定）。
 * 持久化用户会中实时驾驭的三个滑杆（增益/断句停顿/15s 上限）＋输入源
 * 身份，开场即从上次状态冷启动。
 * 刻意不持久化：sampleRate（固定 16000）、volume（遗留字段，<1 衰减
 * 已并入增益阶梯）、recording*（config.json 已管）。
 */
const AUDIO_SAVE_KEY = 'whisper-audio-snapshot-v1'

export type AudioSnapshot = Pick<
  AudioSettings,
  'gain' | 'vadSilenceMs' | 'maxSentenceMs' | 'inputSource' | 'deviceId'
>

/** 增益上限（与 audioCapture/WebAudio 钳制、GAIN_STEPS 阶梯一致）。
 *  12-11 实战 8× 拉满全程稳定——上限保持 8×（用户裁定暂不抬高）。 */
export const GAIN_MAX = 8

function capture(audio: AudioSettings): AudioSnapshot {
  return {
    gain: audio.gain,
    vadSilenceMs: audio.vadSilenceMs,
    maxSentenceMs: audio.maxSentenceMs,
    inputSource: audio.inputSource,
    deviceId: audio.deviceId
  }
}

function sanitize(raw: unknown): Partial<AudioSnapshot> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: Partial<AudioSnapshot> = {}
  if (typeof r.gain === 'number' && Number.isFinite(r.gain)) {
    out.gain = Math.min(GAIN_MAX, Math.max(0, r.gain))
  }
  if (typeof r.vadSilenceMs === 'number' && Number.isFinite(r.vadSilenceMs)) {
    out.vadSilenceMs = clampVadSilenceMs(r.vadSilenceMs)
  }
  if (typeof r.maxSentenceMs === 'number' && Number.isFinite(r.maxSentenceMs)) {
    out.maxSentenceMs = Math.min(30000, Math.max(5000, Math.round(r.maxSentenceMs)))
  }
  if (isAudioInputSource(r.inputSource)) out.inputSource = r.inputSource
  if (typeof r.deviceId === 'string') out.deviceId = r.deviceId
  return Object.keys(out).length > 0 ? out : null
}

/** 启动恢复：上次保存的音频链设置并入 store（缺省字段保持出厂默认） */
export function bootAudioConfig(): void {
  try {
    const raw = localStorage.getItem(AUDIO_SAVE_KEY)
    if (!raw) return
    const clean = sanitize(JSON.parse(raw))
    if (clean) useAppStore.getState().setAudio(clean)
  } catch {
    /* keep defaults */
  }
}

/**
 * 变更自动落盘（防抖 800ms）：任何 setAudio 命中快照字段即写。
 * 基线武装模式（同会话字典镜像）：boot 恢复本身不触发写。
 */
export function armAudioPersistence(): void {
  let baseline = capture(useAppStore.getState().settings.audio)
  let timer = 0
  useAppStore.subscribe((s, prev) => {
    if (s.settings.audio === prev.settings.audio) return
    const cur = capture(s.settings.audio)
    if (JSON.stringify(cur) === JSON.stringify(baseline)) return
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = 0
      baseline = cur
      try {
        localStorage.setItem(AUDIO_SAVE_KEY, JSON.stringify(cur))
      } catch {
        /* storage full / disabled — settings stay session-only */
      }
    }, 800)
  })
}
