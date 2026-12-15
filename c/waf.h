/* The Wayfarer C ABI, as a clang-compiled program sees it.
 *
 * These are the symbols exported by the translator (translator/src/abi.rs).
 * A program compiled to WASM calls them like ordinary functions; the host
 * provides the implementation, either by linking the translator into the same
 * module or by bridging to the translator's exports. Nothing in this header
 * mentions frames: if a program ever needs to know what a frame is, the
 * boundary is wrong.
 *
 * Return values are byte counts or negative codes:
 *   -11  no data right now (EAGAIN); the host will call you again
 *  other negative  a WTP error code, or -22 for a bad argument
 */
#ifndef WAF_H
#define WAF_H

#include <stdint.h>

/* Compiled to WASM these are imports: the host decides who answers them. */
#if defined(__wasm__)
#define WAF_IMPORT_X(module, name) __attribute__((import_module(module), import_name(#name)))
#else
#define WAF_IMPORT_X(module, name)
#endif

#define WAF_WOULD_BLOCK (-11)
#define WAF_INVALID (-22)

/* Creates a client. Returns a handle, or 0 when it cannot. */
WAF_IMPORT_X("waf", waf_client_new) int32_t waf_client_new(uint32_t max_streams, uint32_t init_stream_window,
                       uint32_t init_session_window, uint32_t max_frame,
                       const uint8_t *token, uint32_t token_len);
WAF_IMPORT_X("waf", waf_client_free) void waf_client_free(uint32_t handle);

/* 1 once both HELLOs have been exchanged. */
WAF_IMPORT_X("waf", waf_ready) int32_t waf_ready(uint32_t handle);
/* The last connection-level error code, or 0. */
WAF_IMPORT_X("waf", waf_last_error) uint32_t waf_last_error(uint32_t handle);

/* Opens a stream to host:port. Returns the stream id, or a negative code. */
WAF_IMPORT_X("waf", waf_open) int32_t waf_open(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);

/* Writes into a stream, bounded by peer credit. Returns bytes accepted. */
WAF_IMPORT_X("waf", waf_write) int32_t waf_write(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);

/* Reads from a stream. Returns bytes read, 0 at end of stream, or a negative code. */
WAF_IMPORT_X("waf", waf_read) int32_t waf_read(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t len);

/* Half-closes a stream: the peer sees end of stream once the bytes arrive. */
WAF_IMPORT_X("waf", waf_fin) int32_t waf_fin(uint32_t handle, uint32_t stream);
WAF_IMPORT_X("waf", waf_reset) int32_t waf_reset(uint32_t handle, uint32_t stream, uint32_t code);

/* Asks the relay to resolve a name. Returns a request id, or a negative code. */
WAF_IMPORT_X("waf", waf_resolve) int32_t waf_resolve(uint32_t handle, const char *host, uint32_t len);

/* Copies pending frames into dst. Returns the count; leftovers stay queued. */
WAF_IMPORT_X("waf", waf_take_output) int32_t waf_take_output(uint32_t handle, uint8_t *dst, uint32_t cap);

/* Writes readable stream ids as u32 into dst. Returns how many. */
WAF_IMPORT_X("waf", waf_poll) int32_t waf_poll(uint32_t handle, uint8_t *dst, uint32_t cap);

/* Host-provided, not part of the translator: the carrier the host drives.
 *
 * host_emit sends bytes to the relay (the WebSocket, in every host so far).
 * host_out delivers application output: stdout in the command-line host. */
WAF_IMPORT_X("host", host_emit) int32_t host_emit(const uint8_t *buf, uint32_t len);
WAF_IMPORT_X("host", host_out) int32_t host_out(const uint8_t *buf, uint32_t len);

#endif
