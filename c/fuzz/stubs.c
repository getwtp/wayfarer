/* The two host hooks c/http.c calls, for a native build: the fuzzer keeps no
 * output, it only has to bound where the parser writes. */
#include <stdint.h>

int32_t host_out(const uint8_t *buf, uint32_t len) {
    (void)buf;
    return (int32_t)len;
}

int32_t host_emit(const uint8_t *buf, uint32_t len) {
    (void)buf;
    return (int32_t)len;
}
