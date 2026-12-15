//! The CSS pass: `url()` values, and nothing else.
//!
//! Comments and quoted strings are copied through without being read, so a
//! `url(` that only appears inside a `content: "…"` string stays the author's
//! text. `@import "…"` is a string, not a `url()`, and is left alone.

use crate::scan::{find, is_ws, starts_ci};
use crate::url;

pub fn rewrite(input: &[u8], origin: &str, prefix: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() + 64);
    let mut pos = 0;
    while pos < input.len() {
        if input[pos..].starts_with(b"/*") {
            let end = find(&input[pos + 2..], b"*/")
                .map(|i| pos + 2 + i + 2)
                .unwrap_or(input.len());
            out.extend_from_slice(&input[pos..end]);
            pos = end;
            continue;
        }
        if let Some((start, end, resume)) = url_value(input, pos) {
            out.extend_from_slice(&input[pos..start]);
            let value = &input[start..end];
            match std::str::from_utf8(value) {
                Ok(text) => match url::map(text.trim(), origin, prefix) {
                    Some(mapped) => out.extend_from_slice(mapped.as_bytes()),
                    None => out.extend_from_slice(value),
                },
                Err(_) => out.extend_from_slice(value),
            }
            out.extend_from_slice(&input[end..resume]);
            pos = resume;
            continue;
        }
        if is_quote(input[pos]) {
            pos = copy_string(input, pos, &mut out);
            continue;
        }
        out.push(input[pos]);
        pos += 1;
    }
    out
}

/// The value inside a `url(…)` that starts at `pos`: where it begins, where it
/// ends, and where the scanner resumes (past the closing quote, if quoted).
fn url_value(input: &[u8], pos: usize) -> Option<(usize, usize, usize)> {
    if !starts_ci(&input[pos..], b"url(") {
        return None;
    }
    if pos > 0 && is_ident(input[pos - 1]) {
        return None;
    }
    let mut at = pos + 4;
    while at < input.len() && is_ws(input[at]) {
        at += 1;
    }
    if input.get(at).copied().is_some_and(is_quote) {
        let quote = input[at];
        at += 1;
        let start = at;
        while at < input.len() && input[at] != quote {
            at += 1;
        }
        return Some((start, at, (at + 1).min(input.len())));
    }
    let start = at;
    while at < input.len() && input[at] != b')' {
        at += 1;
    }
    let mut end = at;
    while end > start && is_ws(input[end - 1]) {
        end -= 1;
    }
    Some((start, end, end))
}

fn copy_string(input: &[u8], pos: usize, out: &mut Vec<u8>) -> usize {
    let quote = input[pos];
    let mut at = pos + 1;
    while at < input.len() {
        if input[at] == b'\\' {
            at += 2;
            continue;
        }
        if input[at] == quote {
            at += 1;
            break;
        }
        at += 1;
    }
    let end = at.min(input.len());
    out.extend_from_slice(&input[pos..end]);
    end
}

fn is_quote(b: u8) -> bool {
    b == b'"' || b == b'\''
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')
}
