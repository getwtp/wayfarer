#ifndef URL_H
#define URL_H

#include <stdint.h>

typedef struct {
    char host[256];
    uint32_t host_len;
    uint16_t port;
    char path[512];
    uint32_t path_len;
} way_url;

/* Parses an absolute http:// URL. Returns 0, or -1 when unusable.
 * https is refused: TLS sits above WTP and is not linked into this build. */
int url_parse(const char *s, uint32_t len, way_url *u);

#endif
