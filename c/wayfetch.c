/* wayfetch — a small HTTP/1.1 client written in C against the waf_* ABI.
 *
 * It knows URLs, requests and responses. It does not know what a WTP frame is:
 * the host owns the carrier, the translator owns the protocol, and this file
 * only ever sees `waf_open`, `waf_write`, `waf_read`, `waf_fin`. If those four
 * calls behave like sockets, so does every other program compiled this way.
 *
 * It is a step machine, not a blocking loop: WASM cannot suspend in the middle
 * of a call, so each entry returns WANT when it needs the host to feed more
 * bytes from the carrier and be called again.
 */
#include "waf.h"
#include "url.h"
#include "http.h"

#define WANT 1
#define DONE 0

/* This client's own outcomes. They live outside the WTP code space: the ABI
 * negates a wtp::code onto the wire's 0x0001..0x0205, so -1 is a protocol
 * violation from the peer and must not read as a bad URL. */
#define BAD_URL (-0x10001)
#define NO_CLIENT (-0x10002)
#define MALFORMED (-0x10003)
#define TRUNCATED (-0x10004)

static way_url target;
static char url_buf[512];
static char request[1024];
static uint32_t request_len, request_off;
static uint8_t scratch[16384];
static uint32_t handle;
static int32_t stream;
static int32_t failure;
static int state;

enum { ST_IDLE, ST_OPENING, ST_SENDING, ST_RECEIVING, ST_DONE, ST_FAILED };

char *wayfetch_url_buf(void) { return url_buf; }
int32_t wayfetch_step(void);

static uint32_t put(char *dst, uint32_t at, const char *s) {
    while (*s) dst[at++] = *s++;
    return at;
}

static uint32_t put_slice(char *dst, uint32_t at, const char *s, uint32_t len) {
    for (uint32_t i = 0; i < len; i++) dst[at++] = s[i];
    return at;
}

static uint32_t put_u32(char *dst, uint32_t at, uint32_t v) {
    char tmp[10];
    int n = 0;
    if (v == 0) {
        dst[at++] = '0';
        return at;
    }
    while (v > 0) {
        tmp[n++] = (char)('0' + v % 10);
        v /= 10;
    }
    while (n > 0) dst[at++] = tmp[--n];
    return at;
}

static int pump(void) {
    int32_t n;
    while ((n = waf_take_output(handle, scratch, sizeof scratch)) > 0) {
        if (host_emit(scratch, (uint32_t)n) < 0) return -1;
    }
    return n < 0 ? -1 : 0;
}

static int32_t fail(int32_t code) {
    state = ST_FAILED;
    failure = code;
    pump();
    if (stream > 0) waf_reset(handle, (uint32_t)stream, 0);
    return code;
}

static int32_t finish(void) {
    state = ST_DONE;
    waf_fin(handle, (uint32_t)stream);
    pump();
    return DONE;
}

static void build_request(const way_url *u) {
    request_len = put(request, 0, "GET ");
    request_len = put_slice(request, request_len, u->path, u->path_len);
    request_len = put(request, request_len, " HTTP/1.1\r\nHost: ");
    request_len = put_slice(request, request_len, u->host, u->host_len);
    if (u->port != 80) {
        request_len = put(request, request_len, ":");
        request_len = put_u32(request, request_len, u->port);
    }
    request_len = put(request, request_len, "\r\nUser-Agent: wayfetch/0.1\r\nAccept: */*\r\nConnection: close\r\n\r\n");
    request_off = 0;
}

/* Parses the URL in `url_buf` and creates the client. The stream is opened in
 * the first step, once the HELLOs have been exchanged: the core refuses to open
 * a stream before the handshake. */
int32_t wayfetch_begin(uint32_t url_len) {
    if (url_len == 0 || url_len > sizeof url_buf) return BAD_URL;
    if (url_parse(url_buf, url_len, &target) < 0) return BAD_URL;
    http_reset();
    failure = 0;
    handle = (uint32_t)waf_client_new(8, 262144, 8388608, 65536, 0, 0);
    if (handle == 0) return NO_CLIENT;
    state = ST_OPENING;
    return wayfetch_step();
}

/* Advances until it needs carrier bytes (WANT), finishes (DONE), or fails. */
int32_t wayfetch_step(void) {
    for (;;) {
        if (state == ST_OPENING) {
            if (waf_ready(handle) != 1) return pump() < 0 ? -1 : WANT;
            stream = waf_open(handle, target.host, target.host_len, target.port);
            if (stream < 0) return fail(stream);
            build_request(&target);
            state = ST_SENDING;
            continue;
        }
        if (state == ST_SENDING) {
            int32_t n = waf_write(handle, (uint32_t)stream,
                                  (const uint8_t *)(request + request_off), request_len - request_off);
            if (n > 0) {
                request_off += (uint32_t)n;
            } else if (n == 0 || n == WAF_WOULD_BLOCK) {
                return pump() < 0 ? -1 : WANT;
            } else {
                return fail(n);
            }
            if (request_off == request_len) {
                // No FIN here: half-closing the moment the request is out makes
                // some edges (Cloudflare among them) drop the connection
                // instead of answering. The stream closes after the response.
                state = ST_RECEIVING;
            }
            continue;
        }
        if (state == ST_RECEIVING) {
            int32_t n = waf_read(handle, (uint32_t)stream, scratch, sizeof scratch);
            if (n > 0) {
                int r = http_feed(scratch, (uint32_t)n);
                if (r == HTTP_DONE) return finish();
                if (r == HTTP_ERR) return fail(MALFORMED);
                continue;
            }
            if (n == 0) {
                if (http_eof() == HTTP_DONE) return finish();
                return fail(TRUNCATED);
            }
            if (n == WAF_WOULD_BLOCK) return pump() < 0 ? -1 : WANT;
            return fail(n);
        }
        if (state == ST_DONE) return DONE;
        if (state == ST_FAILED) return failure;
        return BAD_URL;
    }
}
