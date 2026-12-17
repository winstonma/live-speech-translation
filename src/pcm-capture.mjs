class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples = Array(16).fill(0);
    this.position = 16;
    this.step = sampleRate / 16000;
    this.cutoff = Math.min(1, 16000 / sampleRate) * 0.9;
    this.chunk = [];
    this.port.onmessage = (e) => {
      if (e.data === "flush") {
        this.emit();
        this.port.postMessage({ done: true });
      }
    };
  }
  emit() {
    if (!this.chunk.length) return;
    const bytes = new ArrayBuffer(this.chunk.length * 2);
    const view = new DataView(bytes);
    this.chunk.forEach((value, i) => {
      view.setInt16(i * 2, value, true);
    });
    this.chunk = [];
    this.port.postMessage({ audio: bytes }, [bytes]);
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (const value of input) this.samples.push(value);
    // Windowed-sinc low-pass filtering prevents aliasing when downsampling.
    while (this.position + 16 < this.samples.length) {
      const center = Math.floor(this.position);
      let sum = 0,
        weightSum = 0;
      for (let i = center - 15; i <= center + 16; i++) {
        const distance = i - this.position;
        if (Math.abs(distance) >= 16) continue;
        const x = Math.PI * distance * this.cutoff;
        const sinc = x === 0 ? 1 : Math.sin(x) / x;
        const weight = this.cutoff * sinc * (0.5 + 0.5 * Math.cos((Math.PI * distance) / 16));
        sum += this.samples[i] * weight;
        weightSum += weight;
      }
      const value = Math.max(-1, Math.min(1, sum / weightSum));
      this.chunk.push(value < 0 ? Math.round(value * 32768) : Math.round(value * 32767));
      if (this.chunk.length === 1600) this.emit();
      this.position += this.step;
    }
    const consumed = Math.floor(this.position) - 16;
    if (consumed > 0) {
      this.samples.splice(0, consumed);
      this.position -= consumed;
    }
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
