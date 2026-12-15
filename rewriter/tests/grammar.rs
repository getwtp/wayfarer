//! The grammar corpus: what the pass may change, and what it must not.
//!
//! Every case is named for the behaviour. A case that fails says which rule a
//! page depends on, because a body that is rewritten too much is worse than one
//! that is not rewritten at all.

use rewriter::Rewriter;

const ORIGIN: &str = "http://127.0.0.1:8080";
const PREFIX: &str = "/sw/";

fn html(input: &str) -> String {
    let out = Rewriter::new(ORIGIN, PREFIX).rewrite_html(input.as_bytes());
    String::from_utf8(out).expect("rewritten HTML stays UTF-8")
}

fn css(input: &str) -> String {
    let out = Rewriter::new(ORIGIN, PREFIX).rewrite_css(input.as_bytes());
    String::from_utf8(out).expect("rewritten CSS stays UTF-8")
}

/// `<prefix><origin>` is what every mapped URL starts with.
const INSIDE: &str = "/sw/http://127.0.0.1:8080";

#[test]
fn a_root_absolute_src_stays_inside_the_prefix() {
    assert_eq!(
        html(r#"<img src="/logo.png">"#),
        format!(r#"<img src="{INSIDE}/logo.png">"#)
    );
}

#[test]
fn an_absolute_src_on_the_target_stays_inside_the_prefix() {
    assert_eq!(
        html(r#"<img src="http://127.0.0.1:8080/logo.png">"#),
        format!(r#"<img src="{INSIDE}/logo.png">"#)
    );
}

#[test]
fn a_relative_src_is_left_alone() {
    assert_eq!(html(r#"<img src="logo.png">"#), r#"<img src="logo.png">"#);
    assert_eq!(
        html(r#"<img src="../a/b.png">"#),
        r#"<img src="../a/b.png">"#
    );
}

#[test]
fn a_cross_origin_src_is_left_alone() {
    assert_eq!(
        html(r#"<img src="https://cdn.other.test/logo.png">"#),
        r#"<img src="https://cdn.other.test/logo.png">"#
    );
    assert_eq!(
        html(r#"<img src="//cdn.other.test/logo.png">"#),
        r#"<img src="//cdn.other.test/logo.png">"#
    );
    assert_eq!(
        html(r#"<img src="http://127.0.0.1:9999/logo.png">"#),
        r#"<img src="http://127.0.0.1:9999/logo.png">"#
    );
}

#[test]
fn a_protocol_relative_url_on_the_target_is_mapped() {
    assert_eq!(
        html(r#"<img src="//127.0.0.1:8080/a.png">"#),
        format!(r#"<img src="{INSIDE}/a.png">"#)
    );
}

#[test]
fn href_and_action_and_poster_are_mapped() {
    assert_eq!(
        html(r#"<a href="/page">x</a>"#),
        format!(r#"<a href="{INSIDE}/page">x</a>"#)
    );
    assert_eq!(
        html(r#"<form action="/post"></form>"#),
        format!(r#"<form action="{INSIDE}/post"></form>"#)
    );
    assert_eq!(
        html(r#"<video poster="/frame.png"></video>"#),
        format!(r#"<video poster="{INSIDE}/frame.png"></video>"#)
    );
}

#[test]
fn an_unquoted_value_is_mapped() {
    assert_eq!(
        html(r#"<img src=/logo.png>"#),
        format!(r#"<img src={INSIDE}/logo.png>"#)
    );
}

#[test]
fn a_single_quoted_value_is_mapped() {
    assert_eq!(
        html(r#"<img src='/logo.png'>"#),
        format!(r#"<img src='{INSIDE}/logo.png'>"#)
    );
}

#[test]
fn attribute_names_are_case_insensitive() {
    assert_eq!(
        html(r#"<IMG SRC="/logo.png">"#),
        format!(r#"<IMG SRC="{INSIDE}/logo.png">"#)
    );
}

#[test]
fn a_query_string_is_not_escaped() {
    assert_eq!(
        html(r#"<a href="/s?q=a%20b">x</a>"#),
        format!(r#"<a href="{INSIDE}/s?q=a%20b">x</a>"#)
    );
}

#[test]
fn a_percent_in_the_path_is_escaped_once_more() {
    assert_eq!(
        html(r#"<img src="/a%2Fb.png">"#),
        format!(r#"<img src="{INSIDE}/a%252Fb.png">"#)
    );
}

#[test]
fn every_srcset_candidate_is_mapped_on_its_own() {
    assert_eq!(
        html(
            r#"<img srcset="/a.png 1x, http://127.0.0.1:8080/b.png 2x, https://cdn.other.test/c.png 3x">"#
        ),
        format!(
            r#"<img srcset="{INSIDE}/a.png 1x, {INSIDE}/b.png 2x, https://cdn.other.test/c.png 3x">"#
        )
    );
}

#[test]
fn a_script_body_is_not_touched() {
    let body = r#"<script>var url = "/api"; var img = "<img src=/x>";</script>"#;
    assert_eq!(html(body), body);
}

#[test]
fn a_textarea_and_a_title_are_not_touched() {
    let body = r#"<title>a < b</title><textarea><img src="/x"></textarea>"#;
    assert_eq!(html(body), body);
}

#[test]
fn a_comment_is_not_touched() {
    let body = r#"<!-- <img src="/x.png"> -->"#;
    assert_eq!(html(body), body);
}

#[test]
fn a_doctype_and_an_end_tag_are_not_touched() {
    let body = r#"<!doctype html><p>x</p>"#;
    assert_eq!(html(body), body);
}

#[test]
fn a_url_that_is_not_a_network_url_is_left_alone() {
    assert_eq!(
        html(r#"<a href="mailto:a@b.test">m</a>"#),
        r#"<a href="mailto:a@b.test">m</a>"#
    );
    assert_eq!(
        html(r#"<a href="javascript:void(0)">j</a>"#),
        r#"<a href="javascript:void(0)">j</a>"#
    );
    assert_eq!(html("<a href=\"#top\">t</a>"), "<a href=\"#top\">t</a>");
    assert_eq!(html(r#"<img src="">"#), r#"<img src="">"#);
}

#[test]
fn a_style_block_rewrites_its_url_values() {
    assert_eq!(
        html(r#"<style>a { background: url(/bg.png) }</style>"#),
        format!(r#"<style>a {{ background: url({INSIDE}/bg.png) }}</style>"#)
    );
}

#[test]
fn a_style_attribute_rewrites_its_url_values() {
    assert_eq!(
        html(r#"<div style="background: url('/bg.png')">x</div>"#),
        format!(r#"<div style="background: url('{INSIDE}/bg.png')">x</div>"#)
    );
}

#[test]
fn a_css_document_rewrites_its_url_values() {
    assert_eq!(
        css(r#"@font-face { src: url("/f.woff2") format("woff2") }"#),
        format!(r#"@font-face {{ src: url("{INSIDE}/f.woff2") format("woff2") }}"#)
    );
}

#[test]
fn a_url_value_inside_a_css_string_or_comment_is_left_alone() {
    assert_eq!(
        css(r#"a { content: "url(/x)"; }"#),
        r#"a { content: "url(/x)"; }"#
    );
    assert_eq!(css("/* url(/x) */"), "/* url(/x) */");
}

#[test]
fn a_css_url_on_another_origin_is_left_alone() {
    assert_eq!(
        css(r#"a { background: url(https://cdn.other.test/bg.png) }"#),
        r#"a { background: url(https://cdn.other.test/bg.png) }"#
    );
}

#[test]
fn everything_but_the_mapped_value_is_byte_identical() {
    let input = "<!doctype html>\n<!-- c -->\n<DIV  Class=x  >\n  <IMG\n    alt=\"a  b\"\n    src =\n      \"/a.png\"\n  >\n</DIV>\n";
    let output = html(input);
    let expected = input.replace(r#""/a.png""#, &format!("\"{INSIDE}/a.png\""));
    assert_eq!(output, expected);
}

#[test]
fn a_body_that_needs_no_mapping_is_returned_unchanged() {
    let input = "<p>nothing to map</p>\n";
    assert_eq!(html(input), input);
}

#[test]
fn a_body_with_no_urls_at_all_survives() {
    let input = "plain text, no markup";
    assert_eq!(html(input), input);
    assert_eq!(css("p { color: red }"), "p { color: red }");
}

#[test]
fn the_mapping_decodes_back_to_the_same_target() {
    // The worker cuts the prefix off and parses the rest, so whatever the pass
    // writes has to be readable by that rule.
    for value in ["/a.png", "/a%2Fb.png", "/s?q=1"] {
        let mapped = html(&format!(r#"<img src="{value}">"#));
        let start = mapped.find(INSIDE).expect("mapped");
        let inside = &mapped[start..mapped.rfind('"').expect("closing quote")];
        let decoded = inside[INSIDE.len()..].replace("%25", "%");
        assert_eq!(
            format!("{ORIGIN}{decoded}"),
            format!("{ORIGIN}{value}"),
            "{value}"
        );
    }
}
