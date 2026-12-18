// The browser's side of wtls: one WASM instance, one handle per connection.
//
// The module imports exactly two things from the host — randomness and the
// clock — because a browser has no other way to give them and the crate is
// not allowed to guess.

const WASM = "/wtls.wasm";
const SCRATCH = 16384;

let core = null;
let loading = null;

const memory = () => new Uint8Array(core.memory.buffer);

const HOST = {
  env: {
    wts_random(ptr, len) {
      if (!core || len === 0) return 1;
      crypto.getRandomValues(memory().subarray(ptr, ptr + len));
      return 0;
    },
    wts_now_millis() {
      return Date.now();
    },
  },
};

async function load() {
  if (!loading) {
    loading = (async () => {
      const bytes = await (await fetch(WASM)).arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, HOST);
      core = instance.exports;
      return core;
    })().catch((err) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

function put(bytes) {
  const ptr = core.wts_alloc(bytes.length);
  memory().set(bytes, ptr);
  return ptr;
}

/** One TLS connection. Ciphertext goes in and out; plaintext is what matters. */
export class Tls {
  constructor(handle) {
    this.handle = handle;
    this.out = core.wts_alloc(SCRATCH);
  }

  static async open(host) {
    const wasm = await load();
    if (!wasm) throw new Error("wtls did not load");
    const name = new TextEncoder().encode(host);
    const ptr = put(name);
    const handle = core.wts_new(ptr, name.length);
    core.wts_dealloc(ptr, name.length);
    if (!handle) throw new Error(`wtls refused the host ${host}`);
    return new Tls(handle);
  }

  get state() {
    return core.wts_state(this.handle);
  }

  error() {
    const ptr = core.wts_alloc(256);
    const n = core.wts_error(this.handle, ptr, 256);
    const message = n > 0 ? new TextDecoder().decode(memory().slice(ptr, ptr + n)) : "";
    core.wts_dealloc(ptr, 256);
    return message || `wtls failed in state ${this.state}`;
  }

  /** Ciphertext to send to the peer, or an empty view. */
  take() {
    const n = core.wts_take(this.handle, this.out, SCRATCH);
    return n > 0 ? memory().slice(this.out, this.out + n) : new Uint8Array(0);
  }

  feed(ciphertext) {
    const ptr = put(ciphertext);
    const result = core.wts_feed(this.handle, ptr, ciphertext.length);
    core.wts_dealloc(ptr, ciphertext.length);
    if (result < 0) throw new Error(this.error());
  }

  write(plaintext) {
    const ptr = put(plaintext);
    const result = core.wts_write(this.handle, ptr, plaintext.length);
    core.wts_dealloc(ptr, plaintext.length);
    if (result < 0) throw new Error(this.error());
  }

  /** Plaintext available right now, or an empty view. */
  read() {
    const n = core.wts_read(this.handle, this.out, SCRATCH);
    return n > 0 ? memory().slice(this.out, this.out + n) : new Uint8Array(0);
  }

  close() {
    if (this.released) return;
    core.wts_close(this.handle);
  }

  /**
   * Releases the handle and the output buffer, once.
   *
   * Freeing twice is not a no-op: `wts_dealloc` hands the same pointer back to
   * the module's allocator a second time, and the allocator's own check is
   * `unreachable` — a Rust panic in a module built with `panic = "abort"`, which
   * arrives at a caller as `RuntimeError: unreachable` with no message and, when
   * it reads the freed chunk's header instead, as `memory access out of bounds`.
   *
   * A channel is closed from the response's `pull` catch, from its `finish`, and
   * from the fetch handler's own catch, so a failure that reaches two of them is
   * the ordinary case rather than a strange one. Every caller can double-close,
   * so the guard is here where the pointers are.
   */
  free() {
    if (this.released) return;
    this.released = true;
    core.wts_dealloc(this.out, SCRATCH);
    core.wts_free(this.handle);
  }
}
