/* libFuzzer target for c/http.c: the response parser, fed whole and split.
 *
 *   clang -g -O1 -fsanitize=fuzzer,address,undefined -I c \
 *         c/fuzz/http_target.c c/fuzz/stubs.c c/http.c c/mem.c -o /tmp/http_fuzz
 *   /tmp/http_fuzz -max_total_time=120
 */
#include <stddef.h>
#include <stdint.h>

#include "http.h"

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
    if (size > 1 << 16) return 0;
    /* The first byte picks the split: bit 0 feeds one byte at a time, which is
     * the framing boundary a chunked body is easiest to get wrong at. */
    uint8_t mode = size ? data[0] : 0;
    const uint8_t *p = data + 1;
    size_t n = size ? size - 1 : 0;

    http_reset();
    size_t i = 0;
    while (i < n) {
        size_t step = (mode & 1) ? 1 : 1 + (n > 3 ? p[i] % 251 : 0);
        if (step > n - i) step = n - i;
        int r = http_feed(p + i, (uint32_t)step);
        i += step;
        if (r != HTTP_MORE) break;
    }
    int e = http_eof();
    (void)e;
    (void)http_status();
    return 0;
}
