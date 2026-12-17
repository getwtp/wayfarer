# Fuzz targets for the C client

Two libFuzzer targets, built natively (not to WASM) with the sanitizers that
make a memory bug a failure instead of a silent wrong answer:

```sh
clang -g -O1 -fsanitize=fuzzer,address,undefined -I c \
      c/fuzz/http_target.c c/fuzz/stubs.c c/http.c c/mem.c -o /tmp/http_fuzz
clang -g -O1 -fsanitize=fuzzer,address,undefined -I c \
      c/fuzz/url_target.c c/fuzz/stubs.c c/url.c -o /tmp/url_fuzz

/tmp/http_fuzz -max_total_time=120 -print_final_stats=1
/tmp/url_fuzz -max_total_time=120 -print_final_stats=1
```

`http_target` feeds the response parser in one piece or one byte at a time
(the mode is the first input byte), which pins chunked framing across the
worst split. `url_target` parses arbitrary bytes as an `http://` URL and reads
back the length fields the caller trusts. Both write no output: `stubs.c`
answers `host_out`/`host_emit`.

The numbers quoted on the status page are a short session, not a long one;
each run prints its own execution count (`Done N runs`) and the command above
reproduces it.
