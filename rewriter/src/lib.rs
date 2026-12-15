//! The rewriter: prefix mapping for a response body.
//!
//! A proxied page lives under `/sw/<target url>`, and a URL is only carried by
//! the worker if it stays under that prefix. Relative URLs do; root-absolute
//! and absolute ones do not, so a body that mentions `/logo.png` or
//! `http://host/logo.png` sends the browser to the harness origin and the
//! request never reaches the relay.
//!
//! This crate is the pass that maps those URLs back inside the prefix. It is a
//! mapping pass, not a page rewriter: a URL is read, compared to the target
//! origin, and re-expressed; every other byte of the body is copied unchanged,
//! including the bytes of tags the pass does not understand. Nothing here
//! parses a document into a tree, and nothing here knows what the page means.
//!
//! ```ignore
//! let rw = Rewriter::new("http://127.0.0.1:8080", "/sw/");
//! let out = rw.rewrite_html(b"<img src=\"/a.png\">");
//! assert_eq!(out, b"<img src=\"/sw/http://127.0.0.1:8080/a.png\">");
//! ```
//!
//! What is mapped, and what is not:
//!
//! - HTML attributes `href`, `src`, `srcset`, `action`, `poster`, `formaction`,
//!   and CSS `url()` inside a `style` attribute, a `<style>` block, or a CSS
//!   response body.
//! - A relative URL is left alone: it already resolves inside the prefix, so
//!   rewriting it would change nothing.
//! - Anything on another origin is left alone, so traffic that was going direct
//!   keeps going direct.
//! - `<script>` bodies are copied verbatim. Strings in JavaScript are the JS
//!   pass's problem, and this crate does not guess at them.

#![deny(clippy::all)]

pub mod abi;

mod css;
mod html;
mod scan;
mod url;

pub use url::map;

/// Maps the URLs that point at `origin` into `prefix`, leaving every other byte
/// of the body alone.
pub struct Rewriter<'a> {
    origin: &'a str,
    prefix: &'a str,
}

impl<'a> Rewriter<'a> {
    pub fn new(origin: &'a str, prefix: &'a str) -> Self {
        Self { origin, prefix }
    }

    /// An HTML document: attribute values and CSS in `style` contexts.
    pub fn rewrite_html(&self, input: &[u8]) -> Vec<u8> {
        html::rewrite(input, self.origin, self.prefix)
    }

    /// A CSS document: `url()` values only.
    pub fn rewrite_css(&self, input: &[u8]) -> Vec<u8> {
        css::rewrite(input, self.origin, self.prefix)
    }
}
