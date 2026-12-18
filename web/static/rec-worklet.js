// AudioWorkletProcessor that forwards mono PCM Float32 blocks to the main thread.
class WtRecProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length > 0) {
      const copy = new Float32Array(ch);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}

registerProcessor('wt-rec', WtRecProcessor);
