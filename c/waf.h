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

/* The same, with a flags word. Bit 0 asks for datagrams: the HELLO offers the
   datagram capabilities and waf_open_udp works. Bit 1 asks for carrier 3 alone —
   WebTransport without carrier 4, without datagram-reliability, and with
   max_datagram = 0 — for a host that carries the connection and no datagram
   channel; every datagram call is then refused with -0x0104. Every other bit is
   reserved and zero, and a client that passes 0 sends exactly the bytes
   waf_client_new did. */
#define WAF_FLAG_DATAGRAMS 0x1
#define WAF_FLAG_WEBTRANSPORT 0x2
WAF_IMPORT_X("waf", waf_client_new_flags) int32_t waf_client_new_flags(uint32_t max_streams, uint32_t init_stream_window,
                       uint32_t init_session_window, uint32_t max_frame,
                       const uint8_t *token, uint32_t token_len, uint32_t flags);

/* 1 once both HELLOs have been exchanged. */
WAF_IMPORT_X("waf", waf_ready) int32_t waf_ready(uint32_t handle);
/* The last connection-level error code, or 0. */
WAF_IMPORT_X("waf", waf_last_error) uint32_t waf_last_error(uint32_t handle);

/* Opens a stream to host:port. Returns the stream id, or a negative code. */
WAF_IMPORT_X("waf", waf_open) int32_t waf_open(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);

/* The same, with draft 01 §9's scheduling metadata: weight 1..=255, and the
   stream this one waits behind, or 0 for none. */
WAF_IMPORT_X("waf", waf_open_ex) int32_t waf_open_ex(uint32_t handle, const char *host, uint32_t host_len, uint16_t port, uint8_t weight, uint32_t parent);

/* A UDP association: a stream that carries DATAGRAM frames instead of bytes,
   one connected address pair (draft 02 §6.5). Returns the stream id, or a
   negative code — -0x0104 (BLOCKED_BY_POLICY) before anything is sent when the
   client was not created with WAF_FLAG_DATAGRAMS. */
WAF_IMPORT_X("waf", waf_open_udp) int32_t waf_open_udp(uint32_t handle, const char *host, uint32_t host_len, uint16_t port);

/* Datagrams, one each way. Sending answers 1 sent, 0 dropped — draft 02 §5.2
   makes a datagram best effort, so losing one is not an error — or a negative
   code. Receiving answers the datagram's length and consumes it only when cap
   holds all of it, so a boundary is never split; waf_datagram_len sizes that
   buffer, and -11 means nothing is queued. */
WAF_IMPORT_X("waf", waf_send_datagram) int32_t waf_send_datagram(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);
WAF_IMPORT_X("waf", waf_datagram_len) int32_t waf_datagram_len(uint32_t handle, uint32_t stream);
WAF_IMPORT_X("waf", waf_recv_datagram) int32_t waf_recv_datagram(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t cap);

/* Writes into a stream, bounded by peer credit. Returns bytes accepted. */
WAF_IMPORT_X("waf", waf_write) int32_t waf_write(uint32_t handle, uint32_t stream, const uint8_t *buf, uint32_t len);

/* Reads from a stream. Returns bytes read, 0 at end of stream, or a negative code. */
WAF_IMPORT_X("waf", waf_read) int32_t waf_read(uint32_t handle, uint32_t stream, uint8_t *buf, uint32_t len);

/* Half-closes a stream: the peer sees end of stream once the bytes arrive. */
WAF_IMPORT_X("waf", waf_fin) int32_t waf_fin(uint32_t handle, uint32_t stream);
WAF_IMPORT_X("waf", waf_reset) int32_t waf_reset(uint32_t handle, uint32_t stream, uint32_t code);

/* Asks the relay to resolve a name. Returns a request id, or a negative code. */
WAF_IMPORT_X("waf", waf_resolve) int32_t waf_resolve(uint32_t handle, const char *host, uint32_t len);

/* Bytes of frames waiting for waf_take_output, so a host sizes that buffer for
 * whole frames instead of guessing a growth factor. waf_take_output copies
 * whole frames only, so a buffer shorter than this leaves the rest queued. */
WAF_IMPORT_X("waf", waf_pending_output_len) int32_t waf_pending_output_len(uint32_t handle);

/* Copies pending frames into dst. Returns the count; leftovers stay queued. */
WAF_IMPORT_X("waf", waf_take_output) int32_t waf_take_output(uint32_t handle, uint8_t *dst, uint32_t cap);

/* Writes readable stream ids as u32 into dst. Returns how many. */
WAF_IMPORT_X("waf", waf_poll) int32_t waf_poll(uint32_t handle, uint8_t *dst, uint32_t cap);

/* The rest of what the client answers with. Readiness, closed streams and
 * resolution results are three separate queues: each is taken on its own, and
 * what does not fit stays queued, so the pending calls size the buffer first.
 *
 * A closed record is   stream:u32 | code:u16                  (6 bytes, LE)
 * A peer-error record is code:u16 | retry_after:u32 | reason_len:u16 | reason
 *                      (8 + reason_len bytes, LE; reason is at most 128 by
 *                      §12, and retry_after is seconds or 0xffffffff for no
 *                      hint — the unparsed field, so it reads without a parse)
 * A resolved record is id:u32 | status:u8 | count:u8, then count times
 *                      family:u8 | len:u8 | addr[len]
 * family is 4 (A, len 4) or 6 (AAAA, len 16); status is 0 ok, 1 not found,
 * 2 refused, 3 timeout. */
WAF_IMPORT_X("waf", waf_readable_pending) int32_t waf_readable_pending(uint32_t handle);
WAF_IMPORT_X("waf", waf_closed_pending) int32_t waf_closed_pending(uint32_t handle);
/* Copies whole closed records into dst. Returns how many; leftovers stay queued. */
WAF_IMPORT_X("waf", waf_take_closed) int32_t waf_take_closed(uint32_t handle, uint8_t *dst, uint32_t cap);
WAF_IMPORT_X("waf", waf_resolved_pending) int32_t waf_resolved_pending(uint32_t handle);
/* Bytes the pending resolution records occupy together, for sizing dst. */
WAF_IMPORT_X("waf", waf_resolved_len) int32_t waf_resolved_len(uint32_t handle);
/* Copies whole resolution records into dst. Returns how many; leftovers stay queued. */
WAF_IMPORT_X("waf", waf_take_resolved) int32_t waf_take_resolved(uint32_t handle, uint8_t *dst, uint32_t cap);

/* The peer's own reason for ending a stream or the connection, as one
 * peer-error record. stream = 0 asks for the connection's ERROR or GOAWAY; any
 * other id asks about that stream, keyed by the id waf_take_closed reports.
 * Returns the record's length, so cap = 0 sizes the buffer first; a record that
 * does not fit in cap is not written at all, and -2 means the peer recorded
 * nothing there — a clean close, or an id it never reset. */
WAF_IMPORT_X("waf", waf_peer_error) int32_t waf_peer_error(uint32_t handle, uint32_t stream, uint8_t *dst, uint32_t cap);

/* Host-provided, not part of the translator: the carrier the host drives.
 *
 * host_emit sends bytes to the relay (the WebSocket, in every host so far).
 * host_out delivers application output: stdout in the command-line host. */
WAF_IMPORT_X("host", host_emit) int32_t host_emit(const uint8_t *buf, uint32_t len);
WAF_IMPORT_X("host", host_out) int32_t host_out(const uint8_t *buf, uint32_t len);

#endif
