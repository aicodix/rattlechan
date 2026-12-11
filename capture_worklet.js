// AudioWorklet processor: hands the microphone's samples, in blocks of
// about a tenth of a second, to the port it is given (the decoder worker's),
// with the peak level of each block. Its output stays silent. While
// recording, it also sends the samples to its own port, in blocks of the
// same size, the last one shorter, followed by { stopped: true }.

const BLOCK = 4096;

class Capture extends AudioWorkletProcessor {
	constructor() {
		super();
		this.out = null;
		this.buf = new Float32Array(BLOCK);
		this.fill = 0;
		this.peak = 0;
		this.rec = null;
		this.recFill = 0;
		this.port.onmessage = (e) => {
			if (e.data.port)
				this.out = e.data.port;
			if (e.data.record === true && !this.rec) {
				this.rec = new Float32Array(BLOCK);
				this.recFill = 0;
			}
			if (e.data.record === false && this.rec) {
				this.port.postMessage({ recorded: this.rec.slice(0, this.recFill) });
				this.port.postMessage({ stopped: true });
				this.rec = null;
			}
		};
	}

	process(inputs) {
		const input = inputs[0];
		const samples = input && input[0];
		if (!samples)
			return true;
		if (this.rec) {
			for (let i = 0; i < samples.length; ++i) {
				this.rec[this.recFill++] = samples[i];
				if (this.recFill === BLOCK) {
					this.port.postMessage({ recorded: this.rec }, [this.rec.buffer]);
					this.rec = new Float32Array(BLOCK);
					this.recFill = 0;
				}
			}
		}
		if (!this.out)
			return true;
		for (let i = 0; i < samples.length; ++i) {
			const s = samples[i];
			this.buf[this.fill++] = s;
			const a = s < 0 ? -s : s;
			if (a > this.peak)
				this.peak = a;
			if (this.fill === BLOCK) {
				this.out.postMessage({ samples: this.buf, peak: this.peak }, [this.buf.buffer]);
				this.buf = new Float32Array(BLOCK);
				this.fill = 0;
				this.peak = 0;
			}
		}
		return true;
	}
}

registerProcessor('rattlechan-capture', Capture);
