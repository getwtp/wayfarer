#include "http.h"
#include "waf.h"

enum { BODY_UNTIL_CLOSE, BODY_LENGTH, BODY_CHUNKED, BODY_NONE };
enum { CH_SIZE, CH_SIZE_LF, CH_EXT, CH_EXT_LF, CH_DATA, CH_DATA_CR, CH_DATA_LF, CH_TRAILER, CH_TRAILER_LF, CH_END };

static uint8_t hdr[8192];
static uint32_t hdr_len;
static uint32_t head_total;
static int headers_done;
static int status;
static int mode;
/* 64 bits: the largest length a server can state is counted, so a body past
 * 4 GiB is read through rather than refused for being past a counter. */
static uint64_t remaining;
static int ch_state;
static uint32_t ch_size, ch_left, trailer_len;

void http_reset(void) {
    hdr_len = 0;
    head_total = 0;
    headers_done = 0;
    status = 0;
    mode = BODY_UNTIL_CLOSE;
    remaining = 0;
    ch_state = CH_SIZE;
    ch_size = 0;
    ch_left = 0;
    trailer_len = 0;
}

int http_status(void) { return status; }

static int lower(int c) { return (c >= 'A' && c <= 'Z') ? c + 32 : c; }

static int name_is(const uint8_t *p, uint32_t len, const char *name) {
    uint32_t i = 0;
    while (name[i] != 0) {
        if (i >= len || lower(p[i]) != lower((unsigned char)name[i])) return 0;
        i++;
    }
    return i == len;
}

static int value_has(const uint8_t *p, uint32_t len, const char *word) {
    uint32_t w = 0;
    while (word[w] != 0) w++;
    for (uint32_t i = 0; i + w <= len; i++) {
        uint32_t j = 0;
        while (j < w && lower(p[i + j]) == lower((unsigned char)word[j])) j++;
        if (j == w) return 1;
    }
    return 0;
}

static int parse_headers(const uint8_t *h, uint32_t len) {
    if (len < 12 || h[0] != 'H' || h[1] != 'T' || h[2] != 'T' || h[3] != 'P' || h[4] != '/') return -1;
    uint32_t i = 0;
    while (i < len && h[i] != ' ') i++;
    if (i + 4 > len) return -1;
    i++;
    if (h[i] < '0' || h[i] > '9' || h[i + 1] < '0' || h[i + 1] > '9' || h[i + 2] < '0' || h[i + 2] > '9') return -1;
    status = (h[i] - '0') * 100 + (h[i + 1] - '0') * 10 + (h[i + 2] - '0');

    int chunked = 0, have_len = 0;
    uint64_t clen = 0;
    while (i < len && h[i] != '\n') i++;
    i++;
    while (i < len) {
        uint32_t start = i;
        while (i < len && h[i] != '\n') i++;
        if (i >= len) break;
        uint32_t end = i++;
        if (end > start && h[end - 1] == '\r') end--;
        if (end == start) break;
        uint32_t colon = start;
        while (colon < end && h[colon] != ':') colon++;
        if (colon >= end) continue;
        uint32_t v = colon + 1;
        while (v < end && (h[v] == ' ' || h[v] == '\t')) v++;
        if (name_is(h + start, colon - start, "content-length")) {
            /* A length is a plain decimal this counter can hold, or the message
             * is malformed: a value that wraps would read as a shorter body and
             * terminate early, and the counter is 64 bits, so the bound is the
             * one a uint64_t has rather than the one a uint32_t had. A value
             * past 2^64 - 1 cannot be counted at all (RFC 9110 §8.6). */
            uint64_t value = 0;
            uint32_t k = v;
            int digits = 0;
            for (; k < end && h[k] >= '0' && h[k] <= '9'; k++) {
                uint64_t d = (uint64_t)(h[k] - '0');
                if (value > (UINT64_MAX - d) / 10) return -1;
                value = value * 10 + d;
                digits = 1;
            }
            while (k < end && (h[k] == ' ' || h[k] == '\t')) k++;
            if (!digits || k != end) return -1;
            if (have_len && clen != value) return -1;
            have_len = 1;
            clen = value;
        } else if (name_is(h + start, colon - start, "transfer-encoding")) {
            if (value_has(h + v, end - v, "chunked")) chunked = 1;
        }
    }

    if (status == 204 || status == 304) {
        mode = BODY_NONE;
    } else if (chunked) {
        mode = BODY_CHUNKED;
        ch_state = CH_SIZE;
        ch_size = 0;
    } else if (have_len) {
        mode = clen == 0 ? BODY_NONE : BODY_LENGTH;
        remaining = clen;
    } else {
        mode = BODY_UNTIL_CLOSE;
    }
    return 0;
}

static int hexval(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int feed_chunked(const uint8_t *p, uint32_t n) {
    while (n > 0) {
        uint8_t c = *p;
        switch (ch_state) {
        case CH_SIZE: {
            int d = hexval(c);
            if (d < 0) {
                if (c == '\r') { ch_state = CH_SIZE_LF; p++; n--; break; }
                if (c == ';') { ch_state = CH_EXT; p++; n--; break; }
                return HTTP_ERR;
            }
            if (ch_size > 0x0ffffffu) return HTTP_ERR;
            ch_size = ch_size * 16 + (uint32_t)d;
            p++; n--;
            break;
        }
        case CH_SIZE_LF:
            if (c != '\n') return HTTP_ERR;
            p++; n--;
            if (ch_size == 0) {
                ch_state = CH_TRAILER;
                trailer_len = 0;
            } else {
                ch_left = ch_size;
                ch_size = 0;
                ch_state = CH_DATA;
            }
            break;
        case CH_EXT:
            p++; n--;
            if (c == '\r') ch_state = CH_EXT_LF;
            break;
        case CH_EXT_LF:
            if (c != '\n') return HTTP_ERR;
            p++; n--;
            ch_state = CH_SIZE_LF;
            break;
        case CH_DATA: {
            uint32_t take = n < ch_left ? n : ch_left;
            if (host_out(p, take) < 0) return HTTP_ERR;
            p += take; n -= take; ch_left -= take;
            if (ch_left == 0) ch_state = CH_DATA_CR;
            break;
        }
        case CH_DATA_CR:
            if (c != '\r') return HTTP_ERR;
            p++; n--;
            ch_state = CH_DATA_LF;
            break;
        case CH_DATA_LF:
            if (c != '\n') return HTTP_ERR;
            p++; n--;
            ch_state = CH_SIZE;
            break;
        case CH_TRAILER:
            p++; n--;
            if (c == '\r') ch_state = CH_TRAILER_LF;
            else trailer_len++;
            break;
        case CH_TRAILER_LF:
            if (c != '\n') return HTTP_ERR;
            p++; n--;
            if (trailer_len == 0) { ch_state = CH_END; return HTTP_DONE; }
            trailer_len = 0;
            ch_state = CH_TRAILER;
            break;
        case CH_END:
            return HTTP_DONE;
        }
    }
    return HTTP_MORE;
}

int http_feed(const uint8_t *p, uint32_t n) {
    while (n > 0 && !headers_done) {
        /* One budget for the whole chain of heads: an interim head is as
         * attacker-controlled as the final one, so an unbounded count of them
         * must not be free. */
        if (head_total >= sizeof hdr) return HTTP_ERR;
        uint8_t c = *p++;
        n--;
        head_total++;
        hdr[hdr_len++] = c;
        if (hdr_len >= 4 && hdr[hdr_len - 4] == '\r' && hdr[hdr_len - 3] == '\n' &&
            hdr[hdr_len - 2] == '\r' && hdr[hdr_len - 1] == '\n') {
            if (parse_headers(hdr, hdr_len) < 0) return HTTP_ERR;
            /* A 1xx head precedes the head the request was for; returning it as
             * the answer leaves the real response unread. 101 ends the exchange
             * instead of preceding another head, so it is final. */
            if (status >= 100 && status < 200 && status != 101) {
                hdr_len = 0;
                continue;
            }
            headers_done = 1;
            if (host_out(hdr, hdr_len) < 0) return HTTP_ERR;
            if (mode == BODY_NONE) return HTTP_DONE;
        }
    }
    if (!headers_done || n == 0) return HTTP_MORE;
    if (mode == BODY_UNTIL_CLOSE) {
        if (host_out(p, n) < 0) return HTTP_ERR;
        return HTTP_MORE;
    }
    if (mode == BODY_LENGTH) {
        uint32_t take = (uint32_t)(n < remaining ? n : remaining);
        if (host_out(p, take) < 0) return HTTP_ERR;
        remaining -= take;
        return remaining == 0 ? HTTP_DONE : HTTP_MORE;
    }
    if (mode == BODY_CHUNKED) return feed_chunked(p, n);
    return HTTP_DONE;
}

int http_eof(void) {
    if (!headers_done) return HTTP_TRUNCATED;
    if (mode == BODY_UNTIL_CLOSE) return HTTP_DONE;
    if (mode == BODY_LENGTH) return remaining == 0 ? HTTP_DONE : HTTP_TRUNCATED;
    if (mode == BODY_CHUNKED) return ch_state == CH_END ? HTTP_DONE : HTTP_TRUNCATED;
    return HTTP_DONE;
}
