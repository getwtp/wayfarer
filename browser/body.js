// Incremental decoders for the three HTTP/1.1 body framings: fixed length,
// chunked, and "until the connection closes". Each `push(bytes)` returns what
// can be handed on now and whether the body is complete; `end()` decides
// whether an early end of stream was a truncation.

export function makeBodyDecoder(kind, length = 0) {
  if (kind === "length") return new LengthBody(length);
  if (kind === "chunked") return new ChunkedBody();
  return new CloseBody();
}

class CloseBody {
  push(bytes) {
    return { out: [bytes], done: false };
  }
  end() {
    return { done: true };
  }
}

class LengthBody {
  constructor(length) {
    this.remaining = length;
  }
  push(bytes) {
    const take = Math.min(bytes.length, this.remaining);
    this.remaining -= take;
    return { out: [bytes.subarray(0, take)], done: this.remaining === 0 };
  }
  end() {
    if (this.remaining > 0) throw new Error(`truncated body: ${this.remaining} bytes missing`);
    return { done: true };
  }
}

const SIZE = 0;
const SIZE_LF = 1;
const EXT = 2;
const EXT_LF = 3;
const DATA = 4;
const DATA_CR = 5;
const DATA_LF = 6;
const TRAILER = 7;
const TRAILER_LF = 8;
const END = 9;

class ChunkedBody {
  constructor() {
    this.state = SIZE;
    this.size = 0;
    this.left = 0;
    this.trailerLen = 0;
  }
  push(bytes) {
    const out = [];
    let p = 0;
    const n = bytes.length;
    while (p < n && this.state !== END) {
      const c = bytes[p];
      switch (this.state) {
        case SIZE: {
          const d = hex(c);
          if (d >= 0) {
            this.size = this.size * 16 + d;
            p++;
          } else if (c === 0x0d) {
            this.state = SIZE_LF;
            p++;
          } else if (c === 0x3b) {
            this.state = EXT;
            p++;
          } else {
            throw new Error("bad chunk size");
          }
          break;
        }
        case SIZE_LF:
          if (c !== 0x0a) throw new Error("bad chunk size terminator");
          p++;
          if (this.size === 0) {
            this.state = TRAILER;
            this.trailerLen = 0;
          } else {
            this.left = this.size;
            this.size = 0;
            this.state = DATA;
          }
          break;
        case EXT:
          p++;
          if (c === 0x0d) this.state = EXT_LF;
          break;
        case EXT_LF:
          if (c !== 0x0a) throw new Error("bad chunk extension");
          p++;
          this.state = SIZE_LF;
          break;
        case DATA: {
          const take = Math.min(n - p, this.left);
          out.push(bytes.subarray(p, p + take));
          p += take;
          this.left -= take;
          if (this.left === 0) this.state = DATA_CR;
          break;
        }
        case DATA_CR:
          if (c !== 0x0d) throw new Error("bad chunk terminator");
          p++;
          this.state = DATA_LF;
          break;
        case DATA_LF:
          if (c !== 0x0a) throw new Error("bad chunk terminator");
          p++;
          this.state = SIZE;
          break;
        case TRAILER:
          p++;
          if (c === 0x0d) this.state = TRAILER_LF;
          else this.trailerLen++;
          break;
        case TRAILER_LF:
          if (c !== 0x0a) throw new Error("bad trailer line");
          p++;
          if (this.trailerLen === 0) {
            this.state = END;
          } else {
            this.trailerLen = 0;
            this.state = TRAILER;
          }
          break;
      }
    }
    return { out, done: this.state === END };
  }
  end() {
    if (this.state !== END) throw new Error("truncated chunked body");
    return { done: true };
  }
}

function hex(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}
