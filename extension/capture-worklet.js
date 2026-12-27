// Runs on the browser's audio thread. Gathers mic samples into small chunks (512 samples = 32ms
// at 16kHz) and hands each chunk to ears.js. Doing this off the main thread means a busy page
// can never make us drop audio.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(512);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0]?.[0]; // first channel of the mic (mono)
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf, [this.buf.buffer]); // hand over the chunk without copying
          this.buf = new Float32Array(512);
          this.n = 0;
        }
      }
    }
    return true; // keep running
  }
}

registerProcessor('capture', Capture);
