// Optional sound: a click on every clock tick while the clock is slow, and a hum whose pitch rises
// with the clock speed once the ticks blur together. Off until the user turns it on (browsers only
// allow audio after a click anyway).

export class Sound {
  constructor() {
    this.enabled = false;
    this.ctx = null;
  }

  toggle() {
    this.enabled = !this.enabled;
    if (this.enabled && !this.ctx) this.init();
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    if (!this.enabled && this.ctx) this.humGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
    return this.enabled;
  }

  init() {
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = 0.5;
    this.master.connect(ctx.destination);

    // The hum: two detuned sawtooth waves through a low-pass filter.
    this.humGain = ctx.createGain();
    this.humGain.gain.value = 0;
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 900;
    this.filter.connect(this.humGain);
    this.humGain.connect(this.master);
    this.oscs = [0, 7].map((detune) => {
      const o = ctx.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 60;
      o.detune.value = detune;
      o.connect(this.filter);
      o.start();
      return o;
    });
  }

  // One clock tick. Bus reads, writes, and internal steps get slightly different pitches.
  tick(ev) {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'square';
    o.frequency.value = ev.kind === 'write' ? 1500 : ev.kind === 'read' ? 1150 : 820;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    o.connect(g);
    g.connect(this.master);
    o.start(t);
    o.stop(t + 0.06);
  }

  // Called every frame with the effective clock speed (0 when paused).
  frame(hz) {
    if (!this.enabled || !this.ctx) return;
    const t = this.ctx.currentTime;
    const on = hz >= 25;
    const f = 55 * Math.pow(Math.max(hz, 25) / 25, 0.22);
    for (const o of this.oscs) o.frequency.setTargetAtTime(f, t, 0.15);
    this.filter.frequency.setTargetAtTime(400 + f * 2, t, 0.15);
    this.humGain.gain.setTargetAtTime(on ? 0.07 : 0, t, 0.2);
  }
}
