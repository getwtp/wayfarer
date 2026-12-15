#ifndef HTTP_H
#define HTTP_H

#include <stdint.h>

#define HTTP_MORE 1
#define HTTP_DONE 2
#define HTTP_ERR (-1)
#define HTTP_TRUNCATED (-2)

/* Forgets the previous response. */
void http_reset(void);

/* Feeds response bytes. The header block is written to host_out the moment its
 * terminating blank line arrives; the body follows, decoded: chunked framing
 * is removed before it is written out. */
int http_feed(const uint8_t *p, uint32_t n);

/* The stream ended. Returns HTTP_DONE when the response is complete, or
 * HTTP_TRUNCATED when the server stopped early. */
int http_eof(void);

/* Status code from the response line, or 0 before it has been parsed. */
int http_status(void);

#endif
