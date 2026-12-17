// What one header field is, in the one place both readers ask.
//
// A field ends at CRLF *or* at a bare LF — RFC 9112 §2.2 lets a recipient
// recognise a single LF as a line terminator, and an origin that sends one is not
// making a request of us. Reading the head to CRLF only turned
//
//   Set-Cookie: sid=abc\nHost: evil.example
//
// into one field: the jar stored `sid=abc\nHost: evil.example` and replayed it
// inside a `Cookie:` line this worker fabricated out of two, and the same byte in
// any other field made `Headers.append` throw, failing the whole response with a
// 502. A value carrying a control byte is not a value — below 0x20 it is a line
// terminator or a header boundary wherever it lands — so the field is dropped
// rather than carried. One rule for both readers, so the same bytes cannot mean
// two things on either side of the worker.
//
// HTAB stays: a field value may legally contain one.

const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/** Whether `value` can be carried as a field value without changing a head's shape. */
export function isFieldValue(value) {
  return typeof value === "string" && !CONTROL.test(value);
}

/** The head's lines: CRLF or a bare LF ends one, a lone CR does not. */
export function headLines(text) {
  return String(text).split(/\r\n|\n/);
}

/**
 * Where the head ends in `buf`, or null while its empty line has not arrived.
 *
 * `at` is the end of the head text and `skip` is the length of the empty line
 * after it, so the body starts at `at + skip`. `\n\n` and `\r\n\r\n` are both
 * accepted, whichever comes first.
 */
export function findHeadEnd(buf) {
  for (let i = 0; i + 1 < buf.length; i++) {
    if (buf[i] !== 0x0a) continue;
    if (buf[i + 1] === 0x0a) return { at: i, skip: 2 };
    if (i + 2 < buf.length && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) {

      // The blank line is this CR and the LF after it: the head text runs to the
      // CR and the body starts past the LF.
      return { at: i + 1, skip: 2 };
    }
  }
  return null;
}
