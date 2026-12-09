import * as ort from 'onnxruntime-web'
import type { PcmPacket, SileroVadHandle, VadEngine, VadSegment } from './pipeline'
import { createEnergyVad } from './audioCapture'

const FRAME_SAMPLES = 512 // Silero v5
const SAMPLE_RATE = 16000

/**
 * 打包态静态资产基址：native 加载器（wasm/worklet）与 fetch 均改指
 * app.asar.unpacked 镜像（asarUnpack 已含 out/renderer/{ort,vad}/**）。
 * dev（http）维持站点根。
 */
function assetBase(): string {
  if (
    window.location.protocol === 'file:' &&
    window.location.href.includes('/app.asar/')
  ) {
    return `${window.location.href.slice(
      0,
      window.location.href.indexOf('/app.asar/')
    )}/app.asar.unpacked/out/renderer`
  }
  return window.location.origin
}

export type { VadEngine }

export interface SileroVadOptions {
  maxSentenceMs?: number
  positiveSpeechThreshold?: number
  negativeSpeechThreshold?: number
  redemptionMs?: number
  minSpeechMs?: number
  onSegment?: (seg: VadSegment) => void
  onSpeechProb?: (p: number) => void
  onEngine?: (engine: VadEngine) => void
  /** Speaking-state transitions — punctuation probing schedules off this */
  onSpeakingChange?: (speaking: boolean) => void
  /** Watchdog fired when inference stalls — session is recreated automatically */
  onStall?: (info: { stallMs: number; lastProb: number; recentProbs: number[]; recoveries: number }) => void
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function int16ToFloat32(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] / 32768
  }
  return out
}

function float32ToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? (s * 0x8000) | 0 : (s * 0x7fff) | 0
  }
  return out
}

/** Minimal Silero v5 session (avoids @ricky0123/vad-web CJS/dynamic-require crash in Vite) */
class SileroV5Session {
  private state: ort.Tensor
  private readonly sr: ort.Tensor

  private constructor(
    private session: ort.InferenceSession,
    state: ort.Tensor,
    sr: ort.Tensor
  ) {
    this.state = state
    this.sr = sr
  }

  static async create(modelUrl: string): Promise<SileroV5Session> {
    // ORT wasm 无法从 asar 内加载（与 AudioWorklet 同族的 native-loader 限制，
    // 12-09 实战根因：打包版静默回退 energy VAD＝滞回/mid-band/标点切句全灭）。
    ort.env.wasm.wasmPaths = `${assetBase()}/ort/`
    ort.env.wasm.numThreads = 1
    // NOTE: ort.env.wasm.proxy = true 在 vite+electron 下 worker 通信不通
    // （推理全挂、看门狗循环重建 = 548191f 的回归），已回退主线程执行
    const res = await fetch(modelUrl)
    if (!res.ok) throw new Error(`Failed to fetch Silero model: ${res.status}`)
    const buf = await res.arrayBuffer()
    const session = await ort.InferenceSession.create(buf)
    const state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
    const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]))
    return new SileroV5Session(session, state, sr)
  }

  reset(): void {
    this.state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
  }

  async process(frame: Float32Array): Promise<number> {
    const input = new ort.Tensor('float32', frame, [1, frame.length])
    const out = await this.session.run({
      input,
      state: this.state,
      sr: this.sr
    })
    const next = out['stateN']
    if (next) this.state = next as ort.Tensor
    const score = (out['output']?.data as Float32Array | undefined)?.[0]
    if (typeof score !== 'number') throw new Error('Invalid Silero output')
    return score
  }

  async release(): Promise<void> {
    await this.session.release()
  }
}

/**
 * Silero-VAD over our 16 kHz PCM stream.
 * Falls back to energy VAD if ONNX/WASM fails.
 */
export async function createSileroVadAsync(
  options: SileroVadOptions = {}
): Promise<SileroVadHandle & { engine: VadEngine; dispose: () => void }> {
  let maxMs = clamp(options.maxSentenceMs ?? 15000, 5000, 30000)
  let onSegment = options.onSegment
  const positive = options.positiveSpeechThreshold ?? 0.5
  // 双阈值滞回（标准 Silero 语义）：< negative 才累计静音；[negative, positive)
  // 之间保持——词间小停顿与语中概率回落不再被计入断句静音
  const negative = options.negativeSpeechThreshold ?? 0.35
  let redemptionMs = options.redemptionMs ?? 300
  const minSpeechMs = options.minSpeechMs ?? 250

  try {
    const modelUrl = `${assetBase()}/vad/silero_vad_v5.onnx`
    let model = await SileroV5Session.create(modelUrl)

    // ---- First-inference warmup ----
    // Some AMD iGPU machines hang (pending, never rejects) on the FIRST ort
    // inference. Warm up with a silent frame before any real audio: on a 2s
    // timeout, recreate the session (up to 3x). This moves recovery from the
    // mid-stream watchdog (8s+) to startup (~2s worst case per attempt).
    // 悬挂是时间性的（wasm 加载后头几秒必挂，之后自愈）——快速连续重建
    // 无效；改为间隔重试，把恢复完整地留在启动窗口内，看门狗不再上场
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        await Promise.race([
          model.process(new Float32Array(FRAME_SAMPLES)),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('warmup timeout')), 2000)
          )
        ])
        model.reset() // discard warmup state
        if (attempt > 1) console.warn(`[VAD] 预热第 ${attempt} 次尝试后成功`)
        break
      } catch {
        // 同会话重试（悬挂是时间性的，会话本身没坏）；仅每 3 次失败才重建
        // ——重建 = 主线程 ONNX 编译数秒，是 UI 卡顿风暴的来源
        console.warn(`[VAD] 首次推理悬挂（${attempt}/10），1.5s 后重试`)
        await new Promise((r) => setTimeout(r, 1500))
        model.reset()
        if (attempt % 3 === 0) {
          void model.release().catch(() => undefined)
          model = await SileroV5Session.create(modelUrl)
        }
      }
    }

    const residual = new Float32Array(FRAME_SAMPLES * 4)
    let residualLen = 0
    const speechFrames: Float32Array[] = []
    let speaking = false
    // 说话态翻转统一出口：标点探测调度依赖此回调启停
    const setSpeaking = (v: boolean): void => {
      if (speaking === v) return
      speaking = v
      options.onSpeakingChange?.(v)
    }
    let speechStartMs = 0
    let silenceMs = 0
    let midBandMs = 0
    let speechMs = 0
    let queue: Promise<void> = Promise.resolve()
    let maxTimer: ReturnType<typeof setTimeout> | null = null
    let frameErrorLogged = false

    // ---- Stall watchdog ----
    // An ORT inference that never resolves (seen on AMD iGPU machines after
    // the first segment) freezes the whole promise chain: later frames pile
    // up, no segment ever fires, and .catch can't help (pending is not
    // rejected). Detector: frames keep arriving but no prob computed for 3s
    // -> recreate the session and rebuild the chain. The recent-prob ring is
    // reported so logs can tell frozen inference from below-threshold mics.
    let lastProbAt = performance.now()
    let lastProb = -1
    const recentProbs: number[] = []
    let recoveries = 0
    let recovering = false
    const PROB_RING = 10
    const STALL_MS = 3000

    const recoverFromStall = (): void => {
      if (recovering) return
      recovering = true
      recoveries += 1
      const stallMs = performance.now() - lastProbAt
      console.error(
        `[VAD] inference stalled ${Math.round(stallMs)}ms (lastProb=${lastProb.toFixed(3)}, ` +
          `ring=[${recentProbs.map((p) => p.toFixed(2)).join(',')}]) — recreating session #${recoveries}`
      )
      options.onStall?.({ stallMs, lastProb, recentProbs: [...recentProbs], recoveries })
      queue = Promise.resolve()
      clearMaxTimer()
      speechFrames.length = 0
      setSpeaking(false)
      silenceMs = 0
      speechMs = 0
      void SileroV5Session.create(modelUrl)
        .then((fresh) => {
          void model.release().catch(() => undefined)
          model = fresh
          lastProbAt = performance.now()
        })
        .catch(() => undefined)
        .finally(() => {
          recovering = false
        })
    }

    const clearMaxTimer = (): void => {
      if (maxTimer != null) {
        clearTimeout(maxTimer)
        maxTimer = null
      }
    }

    const emit = (reason: VadSegment['reason']): void => {
      const hadFrames = speechFrames.length > 0
      const utteredMs = speechMs
      const total = speechFrames.reduce((n, f) => n + f.length, 0)
      const merged = new Float32Array(total)
      let off = 0
      for (const f of speechFrames) {
        merged.set(f, off)
        off += f.length
      }
      speechFrames.length = 0
      const now = performance.now()
      const wasSpeaking = speaking
      setSpeaking(false)
      silenceMs = 0
      speechMs = 0
      clearMaxTimer()

      // Always notify on max-sentence so is_final is forced
      if (reason === 'max-sentence') {
        if (!wasSpeaking && !hadFrames) return
        onSegment?.({
          startMs: speechStartMs,
          endMs: now,
          pcm: float32ToInt16(merged.length > 0 ? merged : new Float32Array(0)),
          reason
        })
        return
      }

      if (!hadFrames || utteredMs < minSpeechMs) return
      onSegment?.({
        startMs: speechStartMs,
        endMs: now,
        pcm: float32ToInt16(merged),
        reason
      })
    }

    const processFrame = (frame: Float32Array): void => {
      queue = queue
        .then(async () => {
          const prob = await model.process(frame)
          lastProbAt = performance.now()
          lastProb = prob
          recentProbs.push(prob)
          if (recentProbs.length > PROB_RING) recentProbs.shift()
          options.onSpeechProb?.(prob)
          const frameMs = (FRAME_SAMPLES / SAMPLE_RATE) * 1000

          if (prob >= positive) {
            if (!speaking) {
              setSpeaking(true)
              speechStartMs = performance.now()
              speechMs = 0
              silenceMs = 0
              clearMaxTimer()
              maxTimer = setTimeout(() => emit('max-sentence'), maxMs)
            }
            speechFrames.push(frame)
            speechMs += frameMs
            silenceMs = 0
            return
          }

          if (speaking) {
            speechFrames.push(frame)
            if (prob < negative) {
              midBandMs = 0
              silenceMs += frameMs
              if (silenceMs >= redemptionMs) {
                if (speechMs >= minSpeechMs) emit('silence')
                else {
                  speechFrames.length = 0
                  setSpeaking(false)
                  silenceMs = 0
                  speechMs = 0
                  clearMaxTimer()
                }
              }
            } else if (prob < positive) {
              // mid-band: 静音不累计。连续 ≥3s 无确认语音 = 说话人已停
              midBandMs += frameMs
              silenceMs = 0
              if (midBandMs >= 3000) {
                midBandMs = 0
                if (speechMs >= minSpeechMs) emit('silence')
                else {
                  speechFrames.length = 0
                  setSpeaking(false)
                  silenceMs = 0
                  speechMs = 0
                  clearMaxTimer()
                }
              }
            } else {
              midBandMs = 0
            }
          }
        })
        .catch((err) => {
          // A single failed frame must not poison the chain — without this
          // catch every later frame is silently skipped and the VAD dies.
          if (!frameErrorLogged) {
            frameErrorLogged = true
            console.error('[VAD] frame processing failed (later errors suppressed)', err)
          }
          model.reset()
        })
    }

    options.onEngine?.('silero')

    return {
      engine: 'silero',
      pushPcm(packet: PcmPacket) {
        if (performance.now() - lastProbAt > STALL_MS) recoverFromStall()
        const f32 = int16ToFloat32(packet.samples)
        let offset = 0
        while (offset < f32.length) {
          const n = Math.min(FRAME_SAMPLES - residualLen, f32.length - offset)
          residual.set(f32.subarray(offset, offset + n), residualLen)
          residualLen += n
          offset += n
          if (residualLen === FRAME_SAMPLES) {
            // processFrame retains the array in speechFrames — hand it a private
            // copy of ONLY the filled region (bare slice() would copy all 2048)
            processFrame(residual.slice(0, FRAME_SAMPLES))
            residualLen = 0
          }
        }
      },
      setMaxSentenceMs(ms) {
        maxMs = clamp(ms, 5000, 30000)
      },
      setRedemptionMs(ms) {
        redemptionMs = Math.max(100, ms)
      },
      setOnSegment(cb) {
        onSegment = cb
      },
      forceCut(reason) {
        // 标点确认后的外部早切：只执行切段，"何时切"由探测调度器决定
        if (speaking && speechMs >= minSpeechMs) emit(reason)
      },
      reset() {
        clearMaxTimer()
        residualLen = 0
        speechFrames.length = 0
        setSpeaking(false)
        silenceMs = 0
        speechMs = 0
        model.reset()
      },
      dispose() {
        clearMaxTimer()
        residualLen = 0
        void model.release()
      }
    }
  } catch (err) {
    console.warn('[VAD] Silero load failed, falling back to energy VAD', err)
    options.onEngine?.('energy')
    const energy = createEnergyVad(maxMs, (seg) => onSegment?.(seg))
    return {
      engine: 'energy',
      pushPcm(packet) {
        energy.pushPcm(packet)
      },
      setMaxSentenceMs(ms) {
        maxMs = clamp(ms, 5000, 30000)
        energy.setMaxSentenceMs(maxMs)
      },
      setRedemptionMs(ms) {
        energy.setRedemptionMs?.(Math.max(100, ms))
      },
      setOnSegment(cb) {
        onSegment = cb
        energy.setOnSegment?.(cb)
      },
      reset() {
        energy.reset()
      },
      dispose() {
        energy.reset()
      }
    }
  }
}
