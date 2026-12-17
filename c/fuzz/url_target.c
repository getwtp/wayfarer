/* libFuzzer target for c/url.c: the URL parser.
 *
 *   clang -g -O1 -fsanitize=fuzzer,address,undefined -I c \
 *         c/fuzz/url_target.c c/fuzz/stubs.c c/url.c -o /tmp/url_fuzz
 *   /tmp/url_fuzz -max_total_time=120
 */
#include <stddef.h>
#include <stdint.h>

#include "url.h"

int LLVMFuzzerTestOneInput(const uint8_t *data, size_t size) {
    if (size == 0 || size > 4096) return 0;
    way_url u;
    if (url_parse((const char *)data, (uint32_t)size, &u) == 0) {
        /* Touch what a caller reads so a bad length reaches ASAN. */
        volatile char c = u.path[u.path_len - 1];
        volatile char h = u.host[u.host_len - 1];
        (void)c;
        (void)h;
    }
    return 0;
}
