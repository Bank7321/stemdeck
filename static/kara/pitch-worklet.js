/* KARA Play — mic pitch worklet.
 *
 * One AudioWorkletProcessor does both jobs on the microphone signal:
 *   1. pitch detection (YIN on a 2048-sample window every 1024 samples) → posts {f0, clarity, rms, t}
 *      for the note strip and the singing score;
 *   2. optional pitch *assist*: pulls the voice toward the target note — the original singer's
 *      melody at this moment (from melody.json, shifted by the song key setting), octave-folded to
 *      the singer's own range — using a two-grain delay-line pitch shifter (~35 ms latency).
 * Messages in:  {type:"melody", f0: Float32Array, hop}  {type:"time", t}  {type:"config", ...}
 * Messages out: {type:"pitch", f0, clarity, rms, t, target, corr}
 */
class KaraPitchProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sr = sampleRate;
    this.win = 2048;
    this.hopN = 1024;
    this.ring = new Float32Array(16384);
    this.w = 0;
    this.sinceHop = 0;
    this.f0 = 0; this.clarity = 0; this.rms = 0;
    // timing: song time = audio time + offset (updated by "time" messages)
    this.timeOffset = null;
    this.melody = null; this.hop = 0.01;
    this.assist = false; this.strength = 0.8; this.shift = 0; this.mode = "melody";
    this.ratio = 1; this.targetRatio = 1; this.targetMidi = 0;
    // shifter
    this.G = 2048; this.D0 = Math.round(this.G * 0.35);
    this.phase = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "melody") { this.melody = m.f0; this.hop = m.hop || 0.01; }
      else if (m.type === "time") { this.timeOffset = m.t - currentTime; }
      else if (m.type === "config") {
        if (m.assist !== undefined) this.assist = !!m.assist;
        if (m.strength !== undefined) this.strength = Math.max(0, Math.min(1, m.strength));
        if (m.shift !== undefined) this.shift = m.shift;
        if (m.mode) this.mode = m.mode;
      }
    };
  }

  songTime() { return this.timeOffset == null ? -1 : currentTime + this.timeOffset; }

  // YIN (de Cheveigné & Kawahara) on the last `win` samples.
  detect() {
    const N = this.win, half = N >> 1, buf = new Float32Array(N);
    for (let i = 0; i < N; i++) buf[i] = this.ring[(this.w - N + i + this.ring.length) % this.ring.length];
    let e = 0; for (let i = 0; i < N; i++) e += buf[i] * buf[i];
    this.rms = Math.sqrt(e / N);
    if (this.rms < 0.004) { this.f0 = 0; this.clarity = 0; return; }
    const d = new Float32Array(half);
    for (let tau = 1; tau < half; tau++) { let s = 0; for (let i = 0; i < half; i++) { const x = buf[i] - buf[i + tau]; s += x * x; } d[tau] = s; }
    const cm = new Float32Array(half); cm[0] = 1; let run = 0;
    for (let tau = 1; tau < half; tau++) { run += d[tau]; cm[tau] = d[tau] * tau / (run || 1e-9); }
    const minTau = Math.floor(this.sr / 1100), maxTau = Math.floor(this.sr / 70);
    let tau = -1;
    for (let t = minTau; t < Math.min(maxTau, half - 1); t++) {
      if (cm[t] < 0.15) { while (t + 1 < half && cm[t + 1] < cm[t]) t++; tau = t; break; }
    }
    if (tau < 0) { this.f0 = 0; this.clarity = 0; return; }
    // parabolic interpolation
    const a = cm[tau - 1], b = cm[tau], c = cm[tau + 1];
    const denom = a - 2 * b + c;
    const shift = denom !== 0 ? 0.5 * (a - c) / denom : 0;
    this.f0 = this.sr / (tau + shift);
    this.clarity = 1 - b;
  }

  targetForNow(userMidi) {
    if (!this.melody || this.timeOffset == null) return 0;
    const t = this.songTime(); if (t < 0) return 0;
    const i = Math.round(t / this.hop);
    let f = 0;
    for (let k = 0; k <= 6 && !f; k++) { f = this.melody[i - k] || 0; if (!f) f = this.melody[i + k] || 0; }
    if (!f) return 0;
    let m = 69 + 12 * Math.log2(f / 440) + this.shift;
    // octave-fold toward the singer's own register
    if (userMidi > 0) { while (m - userMidi > 6) m -= 12; while (userMidi - m > 6) m += 12; }
    return m;
  }

  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const out = outputs[0];
    const n = out[0].length;
    if (!inp) { return true; }
    // 1) write input into the ring
    for (let i = 0; i < n; i++) { this.ring[this.w] = inp[i]; this.w = (this.w + 1) % this.ring.length; }
    this.sinceHop += n;
    if (this.sinceHop >= this.hopN) {
      this.sinceHop = 0;
      this.detect();
      let target = 0, corr = 0;
      const userMidi = this.f0 > 0 ? 69 + 12 * Math.log2(this.f0 / 440) : 0;
      if (this.f0 > 0 && this.clarity > 0.6) {
        target = this.mode === "scale" ? Math.round(userMidi) : this.targetForNow(userMidi);
        if (target) {
          let diff = target - userMidi;
          diff = Math.max(-4, Math.min(4, diff));
          corr = diff * this.strength;
          this.targetRatio = this.assist ? Math.pow(2, corr / 12) : 1;
        } else this.targetRatio = 1;
      } else this.targetRatio = 1;
      this.port.postMessage({ type: "pitch", f0: this.f0, clarity: this.clarity, rms: this.rms, t: this.songTime(), target, corr, assist: this.assist });
    }
    // 2) output: pass-through, or two-grain delay-line pitch shift toward ratio
    const L = this.ring.length;
    const bypass = !this.assist;
    for (let i = 0; i < n; i++) {
      // glide the ratio so corrections are not steps (retune speed)
      this.ratio += (this.targetRatio - this.ratio) * 0.002;
      if (bypass || Math.abs(this.ratio - 1) < 0.0005) {
        // simple fixed delay so latency doesn't jump when assist toggles mid-song
        const r = (this.w - n + i - this.D0 + L) % L;
        const v = this.ring[r];
        for (let ch = 0; ch < out.length; ch++) out[ch][i] = v;
        continue;
      }
      const G = this.G;
      this.phase += 1 / G; if (this.phase >= 1) this.phase -= 1;
      let sum = 0;
      for (let g = 0; g < 2; g++) {
        let p = this.phase + g * 0.5; if (p >= 1) p -= 1;
        const delay = this.D0 + (1 - this.ratio) * p * G;
        const pos = (this.w - n + i - delay + 2 * L) % L;
        const i0 = Math.floor(pos), frac = pos - i0;
        const v = this.ring[i0] * (1 - frac) + this.ring[(i0 + 1) % L] * frac;
        const win = Math.sin(Math.PI * p);
        sum += v * win;
      }
      for (let ch = 0; ch < out.length; ch++) out[ch][i] = sum;
    }
    return true;
  }
}
registerProcessor("kara-pitch", KaraPitchProcessor);
