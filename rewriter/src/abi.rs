//! The WASM boundary, in the same shape as the translator's: integers and
//! pointers into linear memory, no Rust types and no panics across it.
//!
//! Host pattern:
//! ```ignore
//! let inp = rwa_alloc(len);          // body bytes in here
//! let org = rwa_alloc(o_len);        // "http://127.0.0.1:8080"
//! let pre = rwa_alloc(p_len);        // "/sw/"
//! let out = rwa_alloc(cap);          // room for the rewritten body
//! let n = rwa_rewrite_html(inp, len, org, o_len, pre, p_len, out, cap);
//! // n >= 0: read memory[out..out+n]; n < 0: pass the body through unchanged
//! ```

use std::alloc::{alloc, dealloc, Layout};

use crate::Rewriter;

/// Written when the output did not fit: the host passes the body through.
const OVERFLOW: isize = -1;

#[no_mangle]
pub extern "C" fn rwa_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    unsafe { alloc(Layout::from_size_align_unchecked(len, 1)) }
}

/// # Safety
///
/// `ptr` must come from `rwa_alloc` with the same `len`, and must not be
/// used again afterwards.
#[no_mangle]
pub unsafe extern "C" fn rwa_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    dealloc(ptr, Layout::from_size_align_unchecked(len, 1));
}

/// # Safety
///
/// Both input spans and the output span must be buffers in this module's
/// memory, and `out` must have room for `out_cap` bytes.
#[no_mangle]
pub unsafe extern "C" fn rwa_rewrite_html(
    input: *const u8,
    input_len: usize,
    origin: *const u8,
    origin_len: usize,
    prefix: *const u8,
    prefix_len: usize,
    out: *mut u8,
    out_cap: usize,
) -> isize {
    run(
        input, input_len, origin, origin_len, prefix, prefix_len, out, out_cap, false,
    )
}

/// # Safety
///
/// Both input spans and the output span must be buffers in this module's
/// memory, and `out` must have room for `out_cap` bytes.
#[no_mangle]
pub unsafe extern "C" fn rwa_rewrite_css(
    input: *const u8,
    input_len: usize,
    origin: *const u8,
    origin_len: usize,
    prefix: *const u8,
    prefix_len: usize,
    out: *mut u8,
    out_cap: usize,
) -> isize {
    run(
        input, input_len, origin, origin_len, prefix, prefix_len, out, out_cap, true,
    )
}

#[allow(clippy::too_many_arguments)]
unsafe fn run(
    input: *const u8,
    input_len: usize,
    origin: *const u8,
    origin_len: usize,
    prefix: *const u8,
    prefix_len: usize,
    out: *mut u8,
    out_cap: usize,
    css: bool,
) -> isize {
    let body = slice(input, input_len);
    let (Some(origin), Some(prefix)) = (utf8(origin, origin_len), utf8(prefix, prefix_len)) else {
        return OVERFLOW;
    };
    if out.is_null() || out_cap == 0 {
        return OVERFLOW;
    }
    let rewriter = Rewriter::new(origin, prefix);
    let mapped = if css {
        rewriter.rewrite_css(body)
    } else {
        rewriter.rewrite_html(body)
    };
    if mapped.len() > out_cap {
        return OVERFLOW;
    }
    std::ptr::copy_nonoverlapping(mapped.as_ptr(), out, mapped.len());
    mapped.len() as isize
}

unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

unsafe fn utf8<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    std::str::from_utf8(slice(ptr, len)).ok()
}
