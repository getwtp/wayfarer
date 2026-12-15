#include "url.h"

static int starts_with(const char *s, uint32_t len, const char *prefix) {
    uint32_t i = 0;
    while (prefix[i] != 0) {
        if (i >= len || s[i] != prefix[i]) return 0;
        i++;
    }
    return 1;
}

int url_parse(const char *s, uint32_t len, way_url *u) {
    if (!starts_with(s, len, "http://")) return -1;
    uint32_t i = 7;

    uint32_t host_start = i;
    while (i < len && s[i] != '/' && s[i] != '?' && s[i] != '#') i++;
    uint32_t authority_end = i;

    uint32_t host_end = authority_end;
    u->port = 80;
    for (uint32_t j = host_start; j < authority_end; j++) {
        if (s[j] == ':') {
            host_end = j;
            uint32_t port = 0;
            if (j + 1 >= authority_end) return -1;
            for (uint32_t k = j + 1; k < authority_end; k++) {
                if (s[k] < '0' || s[k] > '9') return -1;
                port = port * 10 + (uint32_t)(s[k] - '0');
                if (port > 65535) return -1;
            }
            u->port = (uint16_t)port;
            break;
        }
    }
    uint32_t host_len = host_end - host_start;
    if (host_len == 0 || host_len >= sizeof(u->host)) return -1;
    for (uint32_t j = 0; j < host_len; j++) {
        char c = s[host_start + j];
        if (c <= ' ' || c == '@') return -1;
        u->host[j] = c;
    }
    u->host_len = host_len;

    uint32_t path_start = authority_end;
    uint32_t path_end = len;
    for (uint32_t j = path_start; j < len; j++) {
        if (s[j] == '#' || s[j] <= ' ') {
            path_end = j;
            break;
        }
    }
    uint32_t path_len = path_end - path_start;
    if (path_len == 0) {
        u->path[0] = '/';
        u->path_len = 1;
        return 0;
    }
    if (path_len >= sizeof(u->path)) return -1;
    uint32_t out = 0;
    if (s[path_start] == '?') u->path[out++] = '/';
    for (uint32_t j = 0; j < path_len; j++) u->path[out++] = s[path_start + j];
    u->path_len = out;
    return 0;
}
