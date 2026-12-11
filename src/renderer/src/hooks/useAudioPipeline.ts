import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createAudioCapture,
  listAudioInputDevices,
  type AudioCaptureHandle,
  type AudioLevelSnapshot
} from '../services/audioCapture'
import type {
  PcmPacket, VadEngine } from '../services/pipeline'
import { createSttClient, type SttClient } from '../services/stt'
import { createLlmClient, type LlmClient } from '../services/llm'
import type { SileroVadHandle } from '../services/pipeline'
import { getActiveLlm, isCloudStt, isFasterWhisperStt, isUtteranceLocalStt, fasterWhisperModelSize, clampVadSilenceMs, localSttLauncherKey, type AudioInputSource } from '@shared/types'
import { useAppStore } from '../stores/appStore'
import { useNetworkMonitor } from './useNetworkMonitor'
import {
  buildTranslateUserContent,
  isEchoRepetition,
  outputLangOk,
  resolveTranslationRoute,
  directionLabel
} from '../services/translationDirection'
import { detectLanguage } from '../utils/detectLanguage'
import { applySpeechDict, applySpeechDictFuzzy } from '../utils/speechDict'
import { stripDanglingPunct, endsDangling, SENT_END_RE_SRC } from '../utils/punctHelpers'

// 句末标点判定三形态（单一字义源 punctHelpers）：计数（探测门槛/策略 B）、
// 尾标点判定、首个句末定位。小数点（两侧数字）不计句末。
const SENT_END_RE = new RegExp(SENT_END_RE_SRC, 'g')
const SENT_END_AT_END_RE = new RegExp(`(?:${SENT_END_RE_SRC})$`)
const SENT_END_FIRST_RE = new RegExp(SENT_END_RE_SRC)
// 撞顶尾巴合并（情形B）：新段开头 ≤15 字内的首个句末标点＝前句补完
const CAP_TAIL_RE = new RegExp(`^[\\s\\S]{2,15}?(?:${SENT_END_RE_SRC})`)

/**
 * Detect a Chinese<->English sentence-level language switch inside one text.
 * Returns {zh, en} if found, null otherwise.
 * Criteria: >=5 consecutive CJK chars followed by >=4 consecutive English words
 * (or vice versa). Short English terms embedded in Chinese (AI, CEO) don't trigger.
 */
function detectLanguageBoundary(text: string): { zh: string; en: string } | null {
  const isCJK = (c: string): boolean =>
    (c >= '一' && c <= '鿿') || '，。！？、；：'.includes(c)
  const isLatin = (c: string): boolean =>
    /[a-zA-Z]/.test(c) || ' .,!?-'.includes(c)

  // 从左向右扫描：找 CJK→Latin 的切换点
  let lastCJK = -1
  for (let i = 0; i < text.length; i++) {
    if (text[i] >= '一' && text[i] <= '鿿') lastCJK = i
    // 找到 CJK 后首次出现连续 Latin 的位置
    if (lastCJK >= 0 && i > lastCJK + 4) {
      const after = text.slice(i).trim()
      const words = after.split(/[\s,]+/).filter((w) => w.length > 0)
      const latinChars = after.replace(/[^a-zA-Z]/g, '').length
      const latinRatio = latinChars / Math.max(after.replace(/\s/g, '').length, 1)
      if (words.length >= 4 && latinRatio > 0.7) {
        const zh = text.slice(0, i).trim()
        if (zh.length >= 5) return { zh, en: after }
      }
      break // 只检查第一个切换点
    }
  }
  return null
}
import { ensureLlmApiKey } from '../services/secureApiKeys'
import { abortPendingTermExtract } from '../utils/termExtractControl'
import { createThrottledEmitter } from '../utils/streamingUpdate'
import { logSessionEvent } from '../services/sessionLogger'
import { isEngineBootSettled } from '../services/enginePersistence'
import { publishMeter } from '../services/meterBus'
import {
  appendSyncRecordingPcm,
  getLastRecordingFile,
  isSyncRecordingActive,
  startSyncRecording,
  stopSyncRecording
} from '../services/syncRecorder'

export function useAudioPipeline(): {
  devices: MediaDeviceInfo[]
  refreshDevices: () => Promise<void>
  vadSegmentCount: number
  vadEngine: VadEngine | null
  startListening: () => Promise<void>
  stopListening: () => void
  restartListening: () => Promise<void>
  setVolumeLive: (v: number) => void
  setGainLive: (g: number) => void
  setMaxSentenceLive: (ms: number) => void
  setSilenceLive: (ms: number) => void
  setInputSourceLive: (mode: AudioInputSource) => Promise<void>
  setDeviceLive: (deviceId: string) => Promise<void>
  setSyncRecordingLive: (enabled: boolean) => Promise<void>
} {
  const isListening = useAppStore((s) => s.isListening)
  const setListening = useAppStore((s) => s.setListening)
  const setPipelineStatus = useAppStore((s) => s.setPipelineStatus)
  const setSttLinkStatus = useAppStore((s) => s.setSttLinkStatus)
  const setAudio = useAppStore((s) => s.setAudio)
  const setInputLevel = useAppStore((s) => s.setInputLevel)
  const setAudioStats = useAppStore((s) => s.setAudioStats)
  const bumpVadSegment = useAppStore((s) => s.bumpVadSegment)
  const upsertTranscript = useAppStore((s) => s.upsertTranscript)
  const setPartialText = useAppStore((s) => s.setPartialText)
  const upsertTranslation = useAppStore((s) => s.upsertTranslation)
  const removeTranslation = useAppStore((s) => s.removeTranslation)
  const degradeToOffline = useAppStore((s) => s.degradeToOffline)
  const vadSegmentCount = useAppStore((s) => s.vadSegmentCount)

  const { cloudReachable, network } = useNetworkMonitor()

  const captureRef = useRef<AudioCaptureHandle | null>(null)
  /** 外语单字拦截的语言先验环（最近 final 的语言与时刻，5 分钟窗口） */
  const recentLangsRef = useRef<Array<{ lang: string; at: number }>>([])
  const vadRef = useRef<(SileroVadHandle & { dispose?: () => void }) | null>(null)
  const sttRef = useRef<SttClient | null>(null)
  const llmRef = useRef<LlmClient | null>(null)
  /** Serial translation jobs; aborted jobs can unshift back to the head */
  const translateQueueRef = useRef<
    Array<{ unit: string; sourceId?: string; langTag?: string }> // langTag = raw engine tag
  >([])
  const translatingRef = useRef(false)
  const abortControllerRef = useRef<AbortController | null>(null)
  /** When true, AbortError re-queues the interrupted job (model switch) */
  const requeueOnAbortRef = useRef(false)
  const currentTranslationIdRef = useRef<string | null>(null)
  const llmIdentityRef = useRef<string | null>(null)
  /** Recent final source sentences for LLM context */
  const historyRef = useRef<string[]>([])
  /** Prevent overlapping start/restart */
  const startingRef = useRef(false)
  /** Serializes drain loops across stop/start cycles (stale loops must not clobber the flag) */
  const drainGenRef = useRef(0)
  /** Debug stats cadence (500ms) — meters themselves go through meterBus, not the store */
  const lastStatsPushRef = useRef(0)
  /** performance.now() of the last above-threshold audio frame */
  const lastLoudAtRef = useRef(0)
  /** True right after a VAD segment ended by the 15s hard cap */
  const capCutPendingRef = useRef(false)
  /** The capped segment's context — its short tail may merge back in */
  const capTailCtxRef = useRef<{ at: number; sourceId: string; text: string } | null>(null)
  /** lang_tag 链路诊断：前 3 个 final 打点 result.lang 原始值 */
  const langDiagCountRef = useRef(0)
  /** 去重闸门：最近送翻的文本（10 秒内重复则跳过） */
  const recentSentRef = useRef<Array<{ text: string; at: number }>>([])
  /** STT instrumentation: when the utterance was flushed + its audio length */
  const sttFlushAtRef = useRef(0)
  const sttSegDurRef = useRef<number | undefined>(undefined)

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  /** Latest device list for session-start logging (avoids stale closures) */
  const devicesRef = useRef<MediaDeviceInfo[]>([])
  const [vadEngine, setVadEngine] = useState<VadEngine | null>(null)

  useEffect(() => {
    captureRef.current = createAudioCapture()
    return () => {
      requeueOnAbortRef.current = false
      abortControllerRef.current?.abort()
      translateQueueRef.current = []
      captureRef.current?.stop()
      captureRef.current = null
      sttRef.current?.disconnect()
      vadRef.current?.dispose?.()
    }
  }, [])

  const refreshDevices = useCallback(async () => {
    try {
      const list = await listAudioInputDevices()
      devicesRef.current = list
      setDevices(list)
    } catch (e) {
      console.warn('enumerate devices failed', e)
    }
  }, [])

  useEffect(() => {
    void refreshDevices()
    const onChange = (): void => {
      void refreshDevices()
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', onChange)
    return () => navigator.mediaDevices?.removeEventListener?.('devicechange', onChange)
  }, [refreshDevices])

  const drainTranslateQueue = useCallback(async (): Promise<void> => {
    if (translatingRef.current) return
    translatingRef.current = true
    const drainGen = ++drainGenRef.current

    while (translateQueueRef.current.length > 0) {
      const job = translateQueueRef.current.shift()!
      // 噪声碎片预过滤：无汉字且去标点后 ≤2 字符（"." "I." "그."）。碎片+上文
      // 是小模型整句幻觉（回译捏合）的主要触发源，不值得送翻
      const unitCore = job.unit
        .normalize('NFKC')
        .replace(/[\s\p{P}\p{S}]+/gu, '')
      if (!/[一-鿿]/.test(job.unit) && unitCore.length <= 2) {
        logSessionEvent({
          module: 'SYS',
          model_name: '',
          content: `噪声碎片未送翻: ${job.unit}`,
          reason: 'junk_fragment'
        })
        continue
      }
      const rawCfg = getActiveLlm(useAppStore.getState().settings)
      if (!rawCfg) {
        setPipelineStatus('目标语言翻译已关闭（LLM = N/A）')
        continue
      }
      const llmCfg = await ensureLlmApiKey(rawCfg)

      llmRef.current = createLlmClient(llmCfg)
      const llm = llmRef.current
      const mainMode =
        useAppStore.getState().settings.translationDirection ?? 'en-zh'
      const { detected, actualDirection, reversed, systemPrompt } =
        resolveTranslationRoute(job.unit, mainMode, job.langTag)
      const history = historyRef.current.slice(-8)
      const userContent = buildTranslateUserContent(job.unit, history, actualDirection)

      const id = `tr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const linkedSourceId = job.sourceId ?? id
      currentTranslationIdRef.current = id
      const translateStartedAt = performance.now()
      const throttledUi = createThrottledEmitter(80)

      const ac = new AbortController()
      abortControllerRef.current = ac

      // Local LLM is shared — drop background term-extract so translate wins
      abortPendingTermExtract()

      upsertTranslation({
        id,
        sourceId: linkedSourceId,
        text: '',
        streaming: true,
        timestamp: Date.now(),
        lang: detected,
        direction: actualDirection,
        type: 'translation'
      })
      const routeHint = reversed
        ? `Auto-LID 反向 · ${directionLabel(actualDirection)}`
        : directionLabel(actualDirection)
      setPipelineStatus(
        `翻译中 · ${routeHint} · LID=${detected} → ${llmCfg.model || llm.label}`
      )

      let assembled = ''
      let firstTokenAt: number | null = null
      try {
        assembled = await llm.translateStream(
          userContent,
          (chunk) => {
            if (firstTokenAt === null) firstTokenAt = performance.now()
            assembled += chunk
            // Coalesce SSE deltas: one store write per ~80ms instead of per token
            throttledUi.emit(() => {
              if (isEchoRepetition(job.unit, assembled)) return
              upsertTranslation({
                id,
                sourceId: linkedSourceId,
                text: assembled,
                streaming: true,
                timestamp: Date.now(),
                lang: detected,
                direction: actualDirection,
                type: 'translation'
              })
            })
          },
          ac.signal,
          { systemPrompt }
        )

        if (ac.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError')
        }

        if (isEchoRepetition(job.unit, assembled)) {
          removeTranslation(id)
          setPipelineStatus('已拦截复读原文的无效译文')
          logSessionEvent({
            module: 'LLM',
            model_name: llmCfg.model || llm.label || llmCfg.id,
            content: assembled,
            latency: Math.round(performance.now() - translateStartedAt),
            ...(firstTokenAt !== null
              ? { first_token_ms: Math.round(firstTokenAt - translateStartedAt) }
              : {}),
            direction: actualDirection,
            source_text: job.unit,
            failed: true,
            echo_intercepted: true
          })
          continue
        }

        // 语种防线：输出落在错误语言时，带纠正指令重试一次
        let finalText = assembled
        let retriedLang = false
        if (!outputLangOk(actualDirection, assembled)) {
          retriedLang = true
          setPipelineStatus(`译文语种错误，纠正重试 · ${routeHint}`)
          try {
            const langFixNote =
              actualDirection === 'zh-en'
                ? '\n\n【重要】上一次输出的语言错误。请只输出英文译文，译文中不得出现任何中文字符。'
                : '\n\n【重要】上一次输出的语言错误。请只输出简体中文译文，不得整句使用英文。'
            const corrected = await llm.translateStream(
              userContent + langFixNote,
              () => {},
              ac.signal,
              { systemPrompt }
            )
            if (corrected.trim()) finalText = corrected
          } catch {
            /* keep the first attempt */
          }
        }
        const wrongLang = !outputLangOk(actualDirection, finalText)

        upsertTranslation({
          id,
          sourceId: linkedSourceId,
          text: finalText,
          streaming: false,
          timestamp: Date.now(),
          lang: detected,
          direction: actualDirection,
          type: 'translation'
        })
        logSessionEvent({
          module: 'LLM',
          model_name: llmCfg.model || llm.label || llmCfg.id,
          content: finalText,
          latency: Math.round(performance.now() - translateStartedAt),
          ...(firstTokenAt !== null
            ? { first_token_ms: Math.round(firstTokenAt - translateStartedAt) }
            : {}),
          direction: actualDirection,
          source_text: job.unit,
          ...(wrongLang ? { wrong_lang: true } : {}),
          ...(retriedLang ? { reason: wrongLang ? 'lang_retry_failed' : 'lang_retry_ok' } : {})
        })
        historyRef.current = [...historyRef.current, job.unit].slice(-20)
        setPipelineStatus(
          `翻译完成 · ${reversed ? '反向 ' : ''}${directionLabel(actualDirection)} · ${llmCfg.model || llm.label}`
        )
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') {
          removeTranslation(id)
          if (requeueOnAbortRef.current) {
            translateQueueRef.current.unshift(job)
            requeueOnAbortRef.current = false
            setPipelineStatus(
              `翻译已中断 · 改用 ${llmCfg.model} 重新排队`
            )
          }
          continue
        }
        const msg = e instanceof Error ? e.message : String(e)
        upsertTranslation({
          id,
          sourceId: linkedSourceId,
          text: assembled || `[翻译失败] ${msg}`,
          streaming: false,
          timestamp: Date.now(),
          lang: detected,
          direction: actualDirection,
          type: 'translation'
        })
        setPipelineStatus(`翻译失败：${msg}`)
        // Research stats need failures too — count/duration per session
        logSessionEvent({
          module: 'LLM',
          model_name: llmCfg.model || llm.label || llmCfg.id,
          content: assembled || `[翻译失败] ${msg}`,
          latency: Math.round(performance.now() - translateStartedAt),
          ...(firstTokenAt !== null
            ? { first_token_ms: Math.round(firstTokenAt - translateStartedAt) }
            : {}),
          direction: actualDirection,
          source_text: job.unit,
          failed: true
        })

        const settings = useAppStore.getState().settings
        if (
          settings.engine.autoDegrade &&
          !useAppStore.getState().degraded &&
          getActiveLlm(settings)?.tier === 'cloud'
        ) {
          useAppStore.getState().degradeToOffline()
          if (settings.engine.fallbackLlmId !== 'none') {
            translateQueueRef.current.unshift(job)
          }
        }
      } finally {
        currentTranslationIdRef.current = null
        if (abortControllerRef.current === ac) {
          abortControllerRef.current = null
        }
      }
    }

    // A newer drain (restart) owns the flag now — stale loop exits silently
    if (drainGenRef.current === drainGen) {
      translatingRef.current = false
    }
  }, [removeTranslation, setPipelineStatus, upsertTranslation])

  // Hot-swap LLM / model: abort in-flight request, re-queue source, show divider
  const activeLlmId = useAppStore((s) => s.settings.engine.activeLlmId)
  const activeLlmModel = useAppStore((s) => getActiveLlm(s.settings)?.model ?? '')

  useEffect(() => {
    const identity = `${activeLlmId}::${activeLlmModel}`
    // 启动阶段（配置恢复）持续刷新基线——恢复后的 identity 变化不算用户切换，
    // 否则每次启动都会冒一条"切换至 xx 模型"（挂载时读到的是恢复前旧基线）
    if (!isEngineBootSettled()) {
      llmIdentityRef.current = identity
      return
    }
    if (llmIdentityRef.current === null) {
      llmIdentityRef.current = identity
      return
    }
    if (llmIdentityRef.current === identity) return
    llmIdentityRef.current = identity

    const label = activeLlmModel || activeLlmId || '新模型'
    requeueOnAbortRef.current = true
    abortControllerRef.current?.abort()

    upsertTranslation({
      id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sourceId: 'system',
      text: `---- 切换至 ${label} 模型 ----`,
      streaming: false,
      timestamp: Date.now(),
      type: 'system'
    })
    setPipelineStatus(`已切换至 ${label} · 旧翻译请求已中断`)
    logSessionEvent({
      module: 'SYS',
      model_name: 'settings',
      content: `llm switch → ${label}`
    })

    // Ensure drain continues for re-queued / pending jobs with the new client
    window.setTimeout(() => {
      void drainTranslateQueue()
    }, 0)
  }, [activeLlmId, activeLlmModel, drainTranslateQueue, setPipelineStatus, upsertTranslation])

  // Keep enqueueTranslate → drain linked after drain exists
  /** Remove dedup-cache entries sharing a prefix with the given text.
   *  Called by cap-tail/cap-head re-sends so merged re-translations
   *  are not blocked by the dedup guard (which would cause the old
   *  translation to be removed but the new one never sent). */
  const clearDedupForPrefix = (text: string): void => {
    const prefix = text.trim().slice(0, 30)
    if (prefix.length < 10) return
    recentSentRef.current = recentSentRef.current.filter(
      (r) => r.text.slice(0, 30) !== prefix
    )
  }

  const runTranslate = useCallback(
    (unit: string, sourceId?: string, langTag?: string) => {
      if (!unit.trim()) return
      const st = useAppStore.getState().settings
      if (st.engine.activeLlmId === 'none' || !getActiveLlm(st)) return
      // 去重闸门：10 秒内前缀重复的文本不重复送翻。
      // 精确匹配漏掉了 cap-tail merge 重发的近似重复（前缀相同、尾部多了
      // 合并内容），改为前缀比对（前 30 字符相同即视为重复）
      const now = Date.now()
      const trimmed = unit.trim()
      recentSentRef.current = recentSentRef.current.filter(
        (r) => now - r.at < 10_000
      )
      const prefix = trimmed.slice(0, 30)
      if (
        recentSentRef.current.some(
          (r) => r.text === trimmed || (prefix.length >= 15 && r.text.slice(0, 30) === prefix)
        )
      ) {
        logSessionEvent({
          module: 'SYS',
          model_name: 'dedup-guard',
          content: `重复文本跳过送翻: ${trimmed.slice(0, 40)}`,
          reason: 'duplicate_skip'
        })
        return
      }
      recentSentRef.current.push({ text: trimmed, at: now })
      // 排查日志：记录每次入队（去重通过后的最终关口），定位"丢失"请求
      logSessionEvent({
        module: 'SYS',
        model_name: 'translate-enqueue',
        content: `→ ${trimmed.slice(0, 40)} (${sourceId ?? 'no-id'})`,
        reason: 'enqueue_trace'
      })
      translateQueueRef.current.push({ unit, sourceId, langTag })
      void drainTranslateQueue()
    },
    [drainTranslateQueue]
  )

  const stopListening = useCallback(() => {
    startingRef.current = false
    requeueOnAbortRef.current = false
    translateQueueRef.current = []
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    translatingRef.current = false
    drainGenRef.current += 1
    sttRef.current?.notifyUtteranceEnd?.()
    captureRef.current?.stop()
    sttRef.current?.disconnect()
    sttRef.current = null
    llmRef.current = null
    vadRef.current?.reset()
    vadRef.current?.dispose?.()
    vadRef.current = null
    setPartialText('')
    setListening(false)
    setInputLevel(0)
    publishMeter({ inputLevel: 0, pcmRms: 0 })
    lastStatsPushRef.current = 0
    setVadEngine(null)
    setSttLinkStatus('idle')
    logSessionEvent({ module: 'SYS', model_name: '', content: 'session stop' })
    void (async () => {
      const res = await stopSyncRecording()
      if (res.path) {
        setPipelineStatus(
          res.ok
            ? `已停止监听 · 录音已保存 ${res.path}`
            : `已停止监听 · 录音转码失败：${res.error ?? ''}（已保留 ${res.path}）`
        )
      } else {
        setPipelineStatus('已停止监听')
      }
    })()
  }, [setInputLevel, setListening, setPartialText, setPipelineStatus, setSttLinkStatus])

  const startListening = useCallback(async () => {
    const capture = captureRef.current
    if (!capture) {
      setPipelineStatus('音频模块未就绪，请刷新窗口后重试')
      return
    }
    // Recover from stale flags (HMR / aborted start left isListening or startingRef stuck)
    if (startingRef.current) {
      startingRef.current = false
    }
    if (useAppStore.getState().isListening && !sttRef.current) {
      setListening(false)
    }
    if (useAppStore.getState().isListening) return
    startingRef.current = true

    const settings = useAppStore.getState().settings
    const { audio, stt: sttConfig } = settings
    const llmCfg = getActiveLlm(settings)
    useAppStore.setState({ vadSegmentCount: 0, partialText: '' })
    historyRef.current = []
    requeueOnAbortRef.current = false
    translateQueueRef.current = []
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    translatingRef.current = false
    drainGenRef.current += 1
    lastStatsPushRef.current = 0
    if (llmCfg) {
      llmRef.current = createLlmClient(llmCfg)
    }
    // New JSONL pair per listening session (research workflow: log ↔ recording alignment)
    window.whisperApi?.rotateSessionLog?.()

    setPipelineStatus('正在加载 Silero-VAD…')

    const utteranceMode = isUtteranceLocalStt(sttConfig.provider)
    const fasterWhisper = isFasterWhisperStt(sttConfig.provider)
    // One user-facing sentence-break pause for every mode (VAD redemption +
    // Paraformer stream settle), live-adjustable via the 断句停顿 slider
    const vadSilenceMs = clampVadSilenceMs(audio.vadSilenceMs)
    const vadMaxMs = utteranceMode
      ? audio.maxSentenceMs
      : Math.min(10000, audio.maxSentenceMs)

    const sttLabel = fasterWhisper
      ? 'Faster-Whisper 整句'
      : utteranceMode
        ? 'SenseVoice 整句'
        : 'Paraformer 流式'

    try {
      const { createSileroVadAsync } = await import('../services/sileroVad')
      // 预热可能重试十余秒——不阻塞采集：VAD 就绪前先缓存 PCM 帧，
      // 就绪后回灌，开始听写后头几句不再丢失
      const preVadPackets: PcmPacket[] = []
      let vadAttached = false

      // ---- 标点切句（第三切句信号，与静音/15s 顶并列）----
      // 说话中周期性重复转写 STT 客户端当前缓冲（探测，不清空），出现句末
      // 标点后再等滑块值重探测确认（防不完整音频的标点幻觉），确认即强制
      // 早切。确认窗口复用"断句停顿"滑块值（快语速短确认更激进、慢速长确认
      // 更保守，一个旋钮一种语义）；探测间隔取 min(滑块值, 800ms) 防检测滞后。
      // 仅本地 utterance 引擎支持（probeUtterance 存在），其余引擎静默关闭。
      let punctCandAt = 0 // 首次见到可切证据的时刻；0 = 无候选
      let probeBusy = false
      let probeTimer: number | null = null
      let vadSpeaking = false
      const probeIntervalMs = (): number =>
        Math.min(800, Math.max(300, useAppStore.getState().settings.audio.vadSilenceMs))
      const confirmWindowMs = (): number =>
        Math.max(300, useAppStore.getState().settings.audio.vadSilenceMs)
      const stopProbeLoop = (): void => {
        if (probeTimer != null) {
          window.clearTimeout(probeTimer)
          probeTimer = null
        }
        punctCandAt = 0
      }
      const handleProbeText = (text: string | null): void => {
        const t = (text ?? '').trim()
        // 两句门槛，只数"内部句末标点"（其后仍有后续语音的）：
        // SenseVoice 对截断音频会在末尾强打一个句号（尾标点伪影），
        // 若把它计入则门槛退化为单句号即切（00:40 场"973计划"事故）。
        // 内部 ≥2 个句末标点 = 前两句确已完结、话还在继续，断点才可信。
        // 英文例外降为 ≥1：SenseVoice 英文只在真句末放 .，无气口伪影，
        // 单个内部句末即可信——12-10 英→中场 81% 段仅 1 个句末标点，
        // ≥2 门槛＋正则缺英文句号＝标点切句对英文全盲，长段全数撞顶。
        // 判据＝脚本判定（detectLanguage），免疫 LID 错误。
        const ends = t.match(SENT_END_RE)
        const interiorPuncts = ends ? ends.length - (SENT_END_AT_END_RE.test(t) ? 1 : 0) : 0
        const enProbe = detectLanguage(t) === 'en'
        // 句尾悬垂判据（词表与伪影清理共享，punctHelpers；词表全中文，英文天然不命中）
        const eligible =
          interiorPuncts >= (enProbe ? 1 : 2) && t.length >= 10 && !endsDangling(t)
        if (eligible) {
          const now = performance.now()
          if (punctCandAt === 0) punctCandAt = now
          else if (now - punctCandAt >= confirmWindowMs()) {
            const confirmMs = Math.round(now - punctCandAt)
            punctCandAt = 0
            vadRef.current?.forceCut?.('punct')
            // 切割诊断（每次切割一行）：验证滑块对确认窗口的实际作用
            logSessionEvent({
              module: 'SYS',
              model_name: 'punct-cut',
              content: `candidate age ${confirmMs}ms · slider=${useAppStore.getState().settings.audio.vadSilenceMs}ms · interior=${interiorPuncts} len=${t.length} lang=${enProbe ? 'en' : 'zh'}`,
              reason: 'punct_cut_diag',
              vad_silence_ms: useAppStore.getState().settings.audio.vadSilenceMs
            })
          }
        } else {
          punctCandAt = 0 // 证据消失（幻觉/未稳定/悬垂/句数不足）即重置
        }
      }
      const scheduleProbeTick = (): void => {
        if (probeTimer != null) return
        const tick = (): void => {
          probeTimer = null
          if (!vadSpeaking) return
          const stt = sttRef.current
          if (stt?.probeUtterance && !probeBusy) {
            probeBusy = true
            stt
              .probeUtterance()
              .then(handleProbeText)
              .catch(() => undefined)
              .finally(() => {
                probeBusy = false
              })
          }
          if (vadSpeaking) probeTimer = window.setTimeout(tick, probeIntervalMs())
        }
        probeTimer = window.setTimeout(tick, probeIntervalMs())
      }

      const vadPromise = createSileroVadAsync({
        maxSentenceMs: vadMaxMs,
        redemptionMs: vadSilenceMs,
        onEngine: (engine) => {
          setVadEngine(engine)
          setPipelineStatus(
            engine === 'silero'
              ? `Silero-VAD 已就绪 · 连接 ${sttLabel}…`
              : `能量 VAD 回退 · 连接 ${sttLabel}…`
          )
        },
        onStall: (info) => {
          // 看门狗自愈事件落盘：recentProbs 全部偏低 → 麦克风阈值问题；
          // 数值冻结/高低混杂 → ORT 推理悬挂（AMD iGPU 机型首段后易发）
          setPipelineStatus(`VAD 疑似卡顿，已自动重建（第 ${info.recoveries} 次）`)
          logSessionEvent({
            module: 'VAD',
            model_name: 'silero',
            content: `inference stall ${Math.round(info.stallMs)}ms, session recreated #${info.recoveries}`,
            reason: 'vad_stall',
            source_text: `lastProb=${info.lastProb.toFixed(3)} ring=[${info.recentProbs
              .map((p) => p.toFixed(2))
              .join(',')}]`
          })
        },
        onSpeakingChange: (sp) => {
          vadSpeaking = sp
          if (sp) scheduleProbeTick()
          else stopProbeLoop()
        },
        onSegment: (seg) => {
          punctCandAt = 0 // 段已切出、缓冲清空，标点候选随之作废
          bumpVadSegment()
          const dur = Math.max(0, Math.round(seg.endMs - seg.startMs))
          const count = useAppStore.getState().vadSegmentCount
          logSessionEvent({
            module: 'VAD',
            model_name: 'silero',
            content: `#${count} ${seg.reason} ${dur}ms`,
            duration_ms: dur,
            reason: seg.reason
          })
          const link = useAppStore.getState().sttLinkStatus
          // Don't overwrite disconnect / reconnect banners with VAD chatter
          if (link === 'connected') {
            setPipelineStatus(
              utteranceMode
                ? `VAD #${count} · ${seg.reason} · ${dur}ms → 整句发送`
                : `VAD #${count} · ${seg.reason} · ${dur}ms → is_final`
            )
          }
          // Arm STT latency measurement (flush → final text)
          sttFlushAtRef.current = performance.now()
          sttSegDurRef.current = dur
          // 15s 上限切断/punct 切断的句子，其后继短尾可并回（见 onResult 合并逻辑）。
          // punct 段后 ≤10 字短尾 = 上一段末尾短语的延续（实测碎片主因之一）
          capCutPendingRef.current =
            seg.reason === 'max-sentence' || seg.reason === 'punct'
          sttRef.current?.notifyUtteranceEnd?.()
        }
      })

      const client = createSttClient(sttConfig)
      client.onResult = (result) => {
        if (!result.isFinal) {
          setPartialText(result.text)
          return
        }
        setPartialText('')
        let text = result.text.trim()
        if (!text) return

        // ---- 语音字典后纠 ----
        // 在所有管线处理（cap-tail/标点分句/语言边界/送翻）之前应用，
        // 确保转写区和 LLM 输入都使用纠错后的文本
        {
          const dictMode = useAppStore.getState().speechDictMode
          const dict = useAppStore.getState().speechDict
          if (dictMode !== 'off' && dict && Object.keys(dict).length > 0) {
            const applyFn = dictMode === 'fuzzy' ? applySpeechDictFuzzy : applySpeechDict
            const { text: corrected, corrections } = applyFn(text, dict)
            // from===to 的自映射命中是空转（exact 模式下加载 target-only 清单），
            // 不记日志不计数——12-09 实测曾产出 213 条幻影"纠正"掩盖零效果
            const real = corrections.filter((c) => c.from !== c.to)
            if (real.length > 0) {
              logSessionEvent({
                module: 'SYS',
                model_name: 'speech-dict',
                content: real.map((c) => `${c.from}→${c.to}`).join(', '),
                source_text: text.slice(0, 50),
                reason: 'stt_dict_applied',
                dict_mode: dictMode
              })
            }
            if (corrected !== text) text = corrected
          }
        }
        // ---- 句中伪影句号清理 ----
        // SenseVoice 在气口（语义未完）处打句末标点："演变成。973计划"。
        // 悬垂词紧邻句号 + 后续正文 = 伪影，删标点拼接（句尾标点保留）。
        // 置于字典之后、分句/送翻之前，转写区与 LLM 输入同步受益。
        {
          const { text: cleaned, stripped } = stripDanglingPunct(text)
          if (stripped.length > 0) {
            logSessionEvent({
              module: 'SYS',
              model_name: 'punct-hygiene',
              content: `stripped after: ${stripped.join('|')}`,
              source_text: text.slice(0, 50),
              reason: 'dangling_punct_strip'
            })
            text = cleaned
          }
        }
        // ---- 空闲噪声碎片拦截（12-09 实测扩展）----
        // 背景：音乐/空闲时 SenseVoice 对噪声幻觉出碎片——纯标点（"." "。"）、
        // 拉丁单字母（"I." "O."）、假名/谚文单字，且 lang_tag 随机（ja/yue/ko）。
        // 判据用文字系统（确定性）而非 lang_tag（错识来源）。
        // ① 纯标点（去标点后为空）：无条件丢弃——零信息量，无语境依赖
        // ② ≤2 字非汉字：需近期上文以中文为主（≥4 条且至多 1 条非 zh）才丢
        //    （含拉丁单字母；真实英文缩写 ≥2 字母不在此列）
        // 中文短答（汉字）不在拦截范围；先验不足不启用②；被拦条目不回灌先验。
        {
          const core = text
            .normalize('NFKC')
            .replace(/[\s\p{P}\p{S}]+/gu, '')
          const zhPriorOk = (): boolean => {
            const cutoff = Date.now() - 300_000
            const recent = recentLangsRef.current.filter((r) => r.at >= cutoff)
            const zh = recent.filter((r) => r.lang === 'zh').length
            return recent.length >= 4 && zh >= recent.length - 1
          }
          if (core.length === 0) {
            logSessionEvent({
              module: 'SYS',
              model_name: '',
              content: `纯标点碎片丢弃: ${text}`,
              reason: 'punct_fragment_dropped'
            })
            return
          }
          if (
            core.length <= 2 &&
            !/[一-鿿]/.test(core) &&
            zhPriorOk()
          ) {
            logSessionEvent({
              module: 'SYS',
              model_name: '',
              content: `外语单字拦截: ${text}`,
              reason: 'foreign_singleton_dropped'
            })
            return
          }
        }
        if (langDiagCountRef.current < 3) {
          langDiagCountRef.current += 1
          logSessionEvent({
            module: 'SYS',
            model_name: 'langtag-diag',
            content: `result.lang=${JSON.stringify(result.lang ?? null)}`
          })
        }

        // 语种：优先引擎自带 LID 标签；异常标签只标记不路由（语言对始终
        // 由切换键主方向 + 字符启发式决定，标签错误不传染翻译方向）
        const rawTag =
          typeof result.lang === 'string' ? result.lang.trim().toLowerCase() : ''
        const trustedTag = rawTag === 'zh' || rawTag === 'en' ? rawTag : null
        const lowConf = rawTag !== '' && trustedTag === null
        const lang = trustedTag ?? detectLanguage(text)
        // 语言先验环形缓冲（外语单字拦截用；被拦截条目不经过此处，天然不回灌）
        recentLangsRef.current = [
          ...recentLangsRef.current,
          { lang, at: Date.now() }
        ].slice(-8)
        // 15s 上限段的短尾并句：上限切断后 ≤5s 内出现的 ≤10 字 / ≤3s 短段，
        // 视为同一句的尾巴，并回前段重译（替换旧译文，转写行合并显示）
        if (capCutPendingRef.current) {
          capCutPendingRef.current = false
          capTailCtxRef.current = { at: Date.now(), sourceId: result.utteranceId, text }
        } else {
          const ctx = capTailCtxRef.current
          const tailDurMs = sttSegDurRef.current ?? 0
          if (ctx && Date.now() - ctx.at < 8000) {
          // 情形A：整段就是短尾（很快说完）→ 全段并回前句
          if (text.length <= 10 && tailDurMs <= 3000) {
            capTailCtxRef.current = null
            // 标点卫生：尾巴以标点开头时去掉前句假句号再拼接
            const tailStartsPunct = /^[，。！？、,.!?]/.test(text)
            const prevBase = tailStartsPunct
              ? ctx.text.replace(/[。！？!?.]+$/, '')
              : ctx.text
            const merged = prevBase + text
            // 清除原段所有子条目（含 -s1/-s2 后缀），防合并条目与拆分子条目共存
            useAppStore.setState((s) => ({
              transcripts: s.transcripts.filter(
                (t) => t.id !== ctx.sourceId && !t.id.startsWith(ctx.sourceId + '-')
              )
            }))
            upsertTranscript({
              id: ctx.sourceId,
              text: merged,
              isFinal: true,
              timestamp: Date.now(),
              lang: detectLanguage(merged),
              ...(rawTag ? { langTag: rawTag } : {})
            })
            const oldTr = useAppStore
              .getState()
              .translations.find((t) => t.sourceId === ctx.sourceId)
            if (oldTr) removeTranslation(oldTr.id)
            clearDedupForPrefix(ctx.text) // 免除合并重发被去重闸门误拦
            logSessionEvent({
              module: 'STT',
              model_name:
                useAppStore.getState().settings.stt.model ||
                useAppStore.getState().settings.stt.provider,
              content: merged,
              reason: 'cap_tail_merged'
            })
            runTranslate(merged, ctx.sourceId)
            return
          }
          // 情形B：后段开头的首个句读（≤15字内出现句末标点）是前句的补完
          //   → 句读前（含）划归前句重译，剩余部分作为新句继续
          const m = CAP_TAIL_RE.exec(text)
          if (m) {
            const head = m[0]
            const rest = text.slice(head.length).trim()
            const prevText = ctx.text.replace(/[。！？!?.\s]+$/, '') // 去掉切断处的假句号
            const merged = prevText + head
            // 清除原段所有子条目（含 -s1/-s2 后缀），防合并条目与拆分子条目共存
            useAppStore.setState((s) => ({
              transcripts: s.transcripts.filter(
                (t) => t.id !== ctx.sourceId && !t.id.startsWith(ctx.sourceId + '-')
              )
            }))
            upsertTranscript({
              id: ctx.sourceId,
              text: merged,
              isFinal: true,
              timestamp: Date.now(),
              lang: detectLanguage(merged),
              ...(rawTag ? { langTag: rawTag } : {})
            })
            const oldTr = useAppStore
              .getState()
              .translations.find((t) => t.sourceId === ctx.sourceId)
            if (oldTr) removeTranslation(oldTr.id)
            clearDedupForPrefix(ctx.text) // 免除合并重发被去重闸门误拦
            logSessionEvent({
              module: 'STT',
              model_name:
                useAppStore.getState().settings.stt.model ||
                useAppStore.getState().settings.stt.provider,
              content: merged,
              reason: 'cap_head_reallocated'
            })
            runTranslate(merged, ctx.sourceId)
            capTailCtxRef.current = null
            if (rest) {
              text = rest
            } else {
              return
            }
          } else {
            capTailCtxRef.current = null
          }
          } else {
            capTailCtxRef.current = null
          }
        }

        upsertTranscript({
          id: result.utteranceId,
          text,
          isFinal: true,
          timestamp: Date.now(),
          lang,
          ...(rawTag ? { langTag: rawTag } : {}),
          ...(lowConf ? { lowConfidence: true } : {})
        })
        const sttModel =
          useAppStore.getState().settings.stt.model ||
          useAppStore.getState().settings.stt.provider
        // flush → final text latency + the utterance's audio length
        const sttLatency = sttFlushAtRef.current
          ? Math.round(performance.now() - sttFlushAtRef.current)
          : undefined
        logSessionEvent({
          module: 'STT',
          model_name: sttModel,
          content: text,
          ...(sttLatency != null ? { latency: sttLatency } : {}),
          ...(sttSegDurRef.current != null ? { duration_ms: sttSegDurRef.current } : {}),
          ...(rawTag ? { lang_tag: rawTag } : {}),
          ...(lowConf ? { low_confidence: true } : {})
        })
        sttFlushAtRef.current = 0

        // ---- 语言边界分句 ----
        // 中英文整句快速切换（同一 VAD 段内）：在语言切换处拆分，
        // 各语言段独立送翻并路由到正确方向。中文中夹杂的英文术语不触发。
        {
          const langSplit = detectLanguageBoundary(text)
          if (langSplit) {
            const { zh, en } = langSplit
            const zhId = `${result.utteranceId}-lz`
            const enId = `${result.utteranceId}-le`
            useAppStore.setState((s) => ({
              transcripts: s.transcripts.filter((t) => t.id !== result.utteranceId)
            }))
            upsertTranscript({
              id: zhId,
              text: zh,
              isFinal: true,
              timestamp: Date.now(),
              lang: 'zh',
              langTag: 'zh'
            })
            upsertTranscript({
              id: enId,
              text: en,
              isFinal: true,
              timestamp: Date.now(),
              lang: 'en',
              langTag: 'en'
            })
            runTranslate(zh, zhId, 'zh')
            runTranslate(en, enId, 'en')
            logSessionEvent({
              module: 'SYS',
              model_name: 'lang-split',
              content: `中英切换分句: zh=${zh.length}字 en=${en.length}字`,
              reason: 'lang_boundary_split'
            })
            return
          }
        }

        // ---- 标点级分句（策略 B：只拆第一句） ----
        // STT 返回的段可能含多个句号（SenseVoice 按声学停顿标点，非语义完结）。
        // 策略 B：只在第一个句末标点处拆分——首句立即送翻（延迟收益最大），
        // 剩余整块送翻（防换气句号误判导致语义碎片化）。
        // 英文门槛 ≥1（句号只在真句末，单个即证首句完结）；中文维持 ≥2。
        // 后续可升级为 A（保守最短长度）/ C（激进全拆）或用户可配置。
        const punctCount = (text.match(SENT_END_RE) || []).length
        const enText = detectLanguage(text) === 'en'
        if (punctCount >= (enText ? 1 : 2)) {
          const firstEnd = text.search(SENT_END_FIRST_RE)
          const head = text.slice(0, firstEnd + 1).trim()
          const rest = text.slice(firstEnd + 1).trim()
          // 首句/剩余最小长度防碎片：中文 6/8 字；英文按字符密度放宽
          // （6 汉字 ≈ 12+ 英文字符；短首句信息量低，拆分收益不抵两次调用）
          const minHead = enText ? 8 : 6
          const minRest = enText ? 12 : 8
          if (head.length >= minHead && rest.length >= minRest) {
            const headId = `${result.utteranceId}-s1`
            const restId = `${result.utteranceId}-s2`
            // 清除原段全文本条目（已被 -s1/-s2 拆分替代，防止界面重复显示）
            useAppStore.setState((s) => ({
              transcripts: s.transcripts.filter((t) => t.id !== result.utteranceId)
            }))
            upsertTranscript({
              id: headId,
              text: head,
              isFinal: true,
              timestamp: Date.now(),
              lang: detectLanguage(head),
              ...(rawTag ? { langTag: rawTag } : {}),
              ...(lowConf ? { lowConfidence: true } : {})
            })
            upsertTranscript({
              id: restId,
              text: rest,
              isFinal: true,
              timestamp: Date.now(),
              lang: detectLanguage(rest),
              ...(rawTag ? { langTag: rawTag } : {}),
              ...(lowConf ? { lowConfidence: true } : {})
            })
            runTranslate(head, headId, rawTag || undefined)
            runTranslate(rest, restId, rawTag || undefined)
            logSessionEvent({
              module: 'SYS',
              model_name: 'punct-split',
              content: `strategy B ${enText ? 'en' : 'zh'}: ${punctCount}句末 → 2句 (head=${head.length} rest=${rest.length})`,
              reason: 'punct_split_b'
            })
            return
          }
        }

        runTranslate(text, result.utteranceId, rawTag || undefined)
      }
      client.onSystem = (message) => {
        const tip = message.trim()
        if (!tip) return
        const line = tip.startsWith('----') ? tip : `---- ${tip} ----`
        upsertTranslation({
          id: `sys-stt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          sourceId: 'system',
          text: line,
          streaming: false,
          timestamp: Date.now(),
          type: 'system'
        })
        setPipelineStatus(tip)
      }
      client.onError = (err) => {
        setPipelineStatus(`STT：${err.message}`)
        const st = useAppStore.getState().settings
        if (st.engine.autoDegrade && isCloudStt(st.stt.provider) && !useAppStore.getState().degraded) {
          setPipelineStatus(`STT 云端失败：${err.message} · 可一键降级离线`)
        }
      }
      client.onStatus = (status) => {
        if (status === 'connecting') {
          if (useAppStore.getState().isListening) {
            setSttLinkStatus('reconnecting')
            setPipelineStatus('STT 连接断开 · 正在自动重连…')
          }
          return
        }
        if (status === 'connected') {
          setSttLinkStatus('connected')
          if (useAppStore.getState().isListening) {
            setPipelineStatus(`STT 已连接 · ${sttLabel}听写中`)
          }
          return
        }
        if (status === 'disconnected') {
          if (useAppStore.getState().isListening) {
            setSttLinkStatus('disconnected')
            setPipelineStatus(
              fasterWhisper
                ? 'Faster-Whisper / STT 连接已断开 · 正在尝试重连…'
                : 'SenseVoice / STT 连接已断开 · 正在尝试重连…'
            )
          } else {
            setSttLinkStatus('idle')
          }
          return
        }
        if (status === 'error') {
          setSttLinkStatus('disconnected')
          setPipelineStatus(
            fasterWhisper
              ? 'STT 连接错误 · 请确认 Faster-Whisper 在 ws://127.0.0.1:8767 运行'
              : 'STT 连接错误 · 请检查 SenseVoice 服务后重新开始听写'
          )
          return
        }
        // Chinese status strings from connect()
        if (typeof status === 'string' && status.length > 0) {
          setPipelineStatus(status)
        }
      }

      // Local engines: make sure the backend process is up (auto-launched on
      // app boot for the default engine; spawn now if it died / was switched)
      const engineKey = localSttLauncherKey(sttConfig.provider)
      if (engineKey) {
        setPipelineStatus(`正在连接 ${sttLabel} · 确认本地引擎…`)
        try {
          useAppStore.getState().setSttEngineLaunching(true)
          const ensured = await window.whisperApi?.ensureSttEngine?.(engineKey, 60000)
          if (ensured && !ensured.ok) {
            setPipelineStatus(
              `本地引擎未就绪（${ensured.error ?? '超时'}）· 仍将尝试连接…`
            )
          }
          // 6 GB VRAM fits one resident engine — drop others we spawned
          void window.whisperApi?.stopOtherSttEngines?.(engineKey)
        } catch {
          /* launcher unavailable — fall through to plain connect */
        } finally {
          useAppStore.getState().setSttEngineLaunching(false)
        }
      }

      await client.connect()
      useAppStore.getState().setSttEngineLaunching(false)
      setSttLinkStatus('connected')
      if (client.mode === 'stream') {
        client.configure?.({
          maxUtteranceMs: vadMaxMs,
          silenceHoldMs: vadSilenceMs
        })
      }
      sttRef.current = client

      if (audio.syncRecording) {
        const rec = await startSyncRecording(audio.recordingFormat ?? 'wav')
        if (!rec.ok) {
          setPipelineStatus(`同步录音启动失败：${rec.error ?? 'unknown'}`)
        }
      } else {
        useAppStore.getState().setRecordingUiStatus('ready')
      }

      await capture.start({
        volume: audio.volume,
        gain: audio.gain,
        deviceId: audio.deviceId || undefined,
        sourceMode: audio.inputSource ?? 'mic',
        onPcm: (packet) => {
          if (vadAttached) vadRef.current?.pushPcm(packet)
          else if (preVadPackets.length < 800) preVadPackets.push(packet)
          sttRef.current?.sendPcm(packet)
          // 录音支路：-6dB 余量版本（无此字段时回退主支路）
          appendSyncRecordingPcm(packet.recSamples ?? packet.samples)
        },
        onLevel: (snap: AudioLevelSnapshot) => {
          // Hot path: meters paint via direct DOM writes from meterBus —
          // no React state, no quantization, full 50ms cadence.
          publishMeter({ inputLevel: snap.inputLevel, pcmRms: snap.pcmRms })
          // Digital-silence watch: frames flow but RMS ~0 for 10s straight
          // → system mic muted (Fn key) / dead input. Store write on flip only.
          if (snap.pcmRms > 0.002) lastLoudAtRef.current = performance.now()
          const silentTooLong =
            performance.now() - lastLoudAtRef.current > 10_000 && snap.framesEmitted > 100
          if (silentTooLong !== useAppStore.getState().micSilent) {
            useAppStore.getState().setMicSilent(silentTooLong)
          }
          // Cold path: store keeps a 500ms debug snapshot (panel text + future consumers)
          const now = performance.now()
          if (now - lastStatsPushRef.current >= 500) {
            lastStatsPushRef.current = now
            setInputLevel(snap.inputLevel)
            setAudioStats({
              pcmRms: snap.pcmRms,
              framesEmitted: snap.framesEmitted,
              contextSampleRate: snap.contextSampleRate
            })
          }
        },
        onError: (err) => {
          setPipelineStatus(`麦克风错误：${err.message}`)
          startingRef.current = false
          setListening(false)
        }
      })

      // VAD 就绪（预热可能在后台仍在重试）：接管实时帧并回灌缓冲的头几句
      const vad = await vadPromise
      vadRef.current = vad
      vadAttached = true
      for (const p of preVadPackets) vad.pushPcm(p)
      preVadPackets.length = 0

      setListening(true)
      startingRef.current = false
      const engineLabel = vad.engine === 'silero' ? 'Silero' : 'Energy'
      const llmLabel = llmCfg?.label ?? 'LLM?'
      const inputDevice =
        audio.inputSource === 'loopback'
          ? 'system-loopback'
          : audio.inputSource === 'mix'
            ? 'system-loopback+mic'
            : audio.deviceId
              ? devicesRef.current.find((d) => d.deviceId === audio.deviceId)?.label ||
                `device:${audio.deviceId.slice(0, 8)}`
              : 'system-default'
      // 语音字典会话快照：是否启用/模式/条目数/来源（命中替换另见 stt_dict_applied）
      const dictSnap = useAppStore.getState()
      const dictEntries = Object.keys(dictSnap.speechDict).length
      const dictLabel =
        dictSnap.speechDictMode === 'off'
          ? 'off'
          : `${dictSnap.speechDictMode}(${dictEntries})`
      logSessionEvent({
        module: 'SYS',
        model_name: `${sttConfig.provider} + ${llmCfg?.model ?? 'none'}`,
        content: `session start · VAD=${vad.engine}${isSyncRecordingActive() ? ' · sync-recording' : ''} · dict=${dictLabel}`,
        vad_silence_ms: vadSilenceMs,
        max_sentence_ms: Math.round(audio.maxSentenceMs),
        input_device: inputDevice,
        sample_rate_hz: 16000,
        dict_mode: dictSnap.speechDictMode,
        dict_entries: dictEntries,
        ...(dictSnap.speechDictSource ? { dict_source: dictSnap.speechDictSource } : {}),
        ...(getLastRecordingFile() ? { recording_file: getLastRecordingFile() } : {})
      })
      setPipelineStatus(
        `监听中 · ${engineLabel}-VAD(${vadSilenceMs}ms) → ${sttLabel} → ${llmLabel}${
          isSyncRecordingActive() ? ' · 同步录音中' : ''
        }`
      )
      void refreshDevices()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      capture.stop()
      sttRef.current?.disconnect()
      sttRef.current = null
      vadRef.current?.dispose?.()
      vadRef.current = null
      startingRef.current = false
      setListening(false)
      setSttLinkStatus('idle')
      setPipelineStatus(`无法启动：${msg}`)
    }
  }, [
    bumpVadSegment,
    refreshDevices,
    runTranslate,
    setInputLevel,
    setListening,
    setPartialText,
    setPipelineStatus,
    setSttLinkStatus,
    upsertTranscript,
    upsertTranslation
  ])

  const restartListening = useCallback(async () => {
    stopListening()
    await new Promise((r) => setTimeout(r, 200))
    await startListening()
  }, [startListening, stopListening])

  const restartListeningRef = useRef(restartListening)
  restartListeningRef.current = restartListening

  // Restart on STT change; Faster-Whisper medium ↔ large-v3 hot-swaps without reconnect
  const sttProvider = useAppStore((s) => s.settings.stt.provider)
  const sttUrl = useAppStore((s) => s.settings.stt.websocketUrl)
  const prevSttRef = useRef({ provider: sttProvider, url: sttUrl })
  useEffect(() => {
    const prev = prevSttRef.current
    const changed = prev.provider !== sttProvider || prev.url !== sttUrl
    prevSttRef.current = { provider: sttProvider, url: sttUrl }
    if (!changed) return
    if (!useAppStore.getState().isListening) return

    const prevFw = fasterWhisperModelSize(prev.provider)
    const nextFw = fasterWhisperModelSize(sttProvider)

    // Stay on the same 8767 socket when only the FW model size changes
    if (prevFw != null && nextFw != null) {
      if (prevFw === nextFw) {
        setPipelineStatus(`STT 已是 ${nextFw} · 无需重连`)
        return
      }
      if (sttRef.current?.switchFasterWhisperModel) {
        sttRef.current.switchFasterWhisperModel(nextFw)
        setPipelineStatus(`STT 热切换 → ${nextFw}…`)
        logSessionEvent({
          module: 'SYS',
          model_name: 'settings',
          content: `stt hot-switch → faster-whisper ${nextFw}`
        })
        upsertTranslation({
          id: `sys-stt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          sourceId: 'system',
          text: `---- STT引擎已热切换至 ${nextFw} ----`,
          streaming: false,
          timestamp: Date.now(),
          type: 'system'
        })
        return
      }
    }

    setPartialText('')
    setPipelineStatus('STT 引擎已切换 · 正在重连…')
    logSessionEvent({
      module: 'SYS',
      model_name: 'settings',
      content: `stt switch ${prev.provider} → ${sttProvider}`
    })
    void restartListeningRef.current()
  }, [setPartialText, setPipelineStatus, sttProvider, sttUrl, upsertTranslation])

  // Auto-degrade when network/cloud drops during session
  useEffect(() => {
    const settings = useAppStore.getState().settings
    if (!isListening || !settings.engine.autoDegrade || useAppStore.getState().degraded) {
      return
    }
    if (!isCloudStt(settings.stt.provider) && getActiveLlm(settings)?.tier !== 'cloud') {
      return
    }
    if (network === 'offline' || cloudReachable === false) {
      setPipelineStatus('检测到云端不可达 · 自动降级中…')
      degradeToOffline()
      void restartListening()
    }
  }, [
    cloudReachable,
    degradeToOffline,
    isListening,
    network,
    restartListening,
    setPipelineStatus
  ])

  const setVolumeLive = useCallback(
    (v: number) => {
      setAudio({ volume: v })
      captureRef.current?.setVolume(v)
    },
    [setAudio]
  )

  const setGainLive = useCallback(
    (g: number) => {
      const prev = useAppStore.getState().settings.audio.gain
      if (g === prev) return
      setAudio({ gain: g })
      captureRef.current?.setGain(g)
      // 与 setSilenceLive/setMaxSentenceLive 同款变更日志（此前 gain 是三个
      // live setter 里唯一不落日志的，12-11 增益归因只能翻 leveldb 实物）
      logSessionEvent({
        module: 'SYS',
        model_name: 'settings',
        content: `gain ${prev} → ${g}`,
        gain: g
      })
    },
    [setAudio]
  )

  const setMaxSentenceLive = useCallback(
    (ms: number) => {
      const clamped = Math.min(30000, Math.max(5000, ms))
      const prev = useAppStore.getState().settings.audio.maxSentenceMs
      if (clamped === prev) return
      setAudio({ maxSentenceMs: clamped })
      vadRef.current?.setMaxSentenceMs(clamped)
      const utterance = isUtteranceLocalStt(
        useAppStore.getState().settings.stt.provider
      )
      sttRef.current?.configure?.({
        maxUtteranceMs: utterance ? clamped : Math.min(10000, clamped)
      })
      logSessionEvent({
        module: 'SYS',
        model_name: 'settings',
        content: `max_sentence_ms ${prev} → ${clamped}`,
        max_sentence_ms: clamped
      })
    },
    [setAudio]
  )

  const setSilenceLive = useCallback(
    (ms: number) => {
      const clamped = clampVadSilenceMs(ms)
      const prev = useAppStore.getState().settings.audio.vadSilenceMs
      if (clamped === prev) return
      setAudio({ vadSilenceMs: clamped })
      // Silero redemption (utterance flush) + Paraformer stream settle
      vadRef.current?.setRedemptionMs?.(clamped)
      sttRef.current?.configure?.({ silenceHoldMs: clamped })
      logSessionEvent({
        module: 'SYS',
        model_name: 'settings',
        content: `vad_silence_ms ${prev} → ${clamped}`,
        vad_silence_ms: clamped
      })
    },
    [setAudio]
  )

  // 停靠窗遥控：卫星窗 → 主进程 → 此处路由到对应 live setter
  // （与主窗控制面板同一入口，含日志与 VAD/STT 实时下发）
  useEffect(() => {
    const unsub = window.whisperApi?.onAudioTunableApply?.((p) => {
      if (p.kind === 'gain') setGainLive(p.value)
      else if (p.kind === 'maxSentence') setMaxSentenceLive(p.value)
      else if (p.kind === 'silence') setSilenceLive(p.value)
    })
    return () => unsub?.()
  }, [setGainLive, setMaxSentenceLive, setSilenceLive])

  const setInputSourceLive = useCallback(
    async (mode: AudioInputSource) => {
      const prev = useAppStore.getState().settings.audio.inputSource
      if (mode === prev) return
      setAudio({ inputSource: mode })
      if (useAppStore.getState().isListening) {
        try {
          await captureRef.current?.setSourceMode(mode)
          setPipelineStatus(
            mode === 'mic'
              ? '输入源已切换 · 麦克风'
              : mode === 'loopback'
                ? '输入源已切换 · 系统声音（会议音频环回）'
                : '输入源已切换 · 系统声音 + 麦克风（混合）'
          )
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          setAudio({ inputSource: prev })
          setPipelineStatus(`输入源切换失败：${msg}`)
        }
      }
      logSessionEvent({
        module: 'SYS',
        model_name: 'settings',
        content: `input_source ${prev} → ${mode}`
      })
    },
    [setAudio, setPipelineStatus]
  )

  const setDeviceLive = useCallback(
    async (deviceId: string) => {
      setAudio({ deviceId })
      if (isListening) {
        await captureRef.current?.setDeviceId(deviceId || undefined)
      }
    },
    [isListening, setAudio]
  )

  const setSyncRecordingLive = useCallback(
    async (enabled: boolean) => {
      setAudio({ syncRecording: enabled })
      if (!useAppStore.getState().isListening) return
      if (enabled) {
        if (isSyncRecordingActive()) return
        const fmt =
          useAppStore.getState().settings.audio.recordingFormat ?? 'wav'
        const res = await startSyncRecording(fmt)
        if (!res.ok) {
          setPipelineStatus(`同步录音启动失败：${res.error ?? 'unknown'}`)
          setAudio({ syncRecording: false })
          return
        }
        useAppStore.getState().setRecordingUiStatus('recording')
        setPipelineStatus('同步录音已开启')
        return
      }
      const res = await stopSyncRecording()
      if (res.path) {
        setPipelineStatus(
          res.ok
            ? `同步录音已保存 ${res.path}`
            : `同步录音转码失败：${res.error ?? ''}（已保留 ${res.path}）`
        )
      } else {
        setPipelineStatus('同步录音已关闭')
      }
    },
    [setAudio, setPipelineStatus]
  )

  return {
    devices,
    refreshDevices,
    vadSegmentCount,
    vadEngine,
    startListening,
    stopListening,
    restartListening,
    setVolumeLive,
    setGainLive,
    setMaxSentenceLive,
    setSilenceLive,
    setInputSourceLive,
    setDeviceLive,
    setSyncRecordingLive
  }
}
