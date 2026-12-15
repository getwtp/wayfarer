//! Which URLs belong to the target, and what they look like inside the prefix.
//!
//! The form is the one the worker decodes: `<prefix><origin><path>`. Mapping and
//! decoding have to agree exactly, or a page asks for a URL the worker cannot
//! read back.

/// Maps `value` into the prefix when it points at `origin`.
///
/// Returns `None` for a relative URL, a URL on another origin, a fragment, or
/// anything that is not a network URL (`mailto:`, `data:`, `javascript:`).
pub fn map(value: &str, origin: &str, prefix: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let (scheme, authority, _) = split_url(origin)?;

    if let Some(rest) = value.strip_prefix("//") {
        let (host, tail) = split_authority(rest);
        if !host.eq_ignore_ascii_case(authority) {
            return None;
        }
        return Some(inside(prefix, origin, tail));
    }
    if value.starts_with('/') {
        return Some(inside(prefix, origin, value));
    }

    let (value_scheme, value_authority, tail) = split_url(value)?;
    if !value_scheme.eq_ignore_ascii_case(scheme)
        || !value_authority.eq_ignore_ascii_case(authority)
    {
        return None;
    }
    Some(inside(prefix, origin, tail))
}

/// `<prefix><origin><path>`, with a `%` in the path escaped once more because
/// the worker decodes the prefix slice before it parses the URL.
fn inside(prefix: &str, origin: &str, tail: &str) -> String {
    let cut = tail.find(['?', '#']).unwrap_or(tail.len());
    let (path, rest) = tail.split_at(cut);
    let mut out = String::with_capacity(prefix.len() + origin.len() + tail.len() + 1);
    out.push_str(prefix);
    out.push_str(origin);
    if !path.is_empty() && !path.starts_with('/') {
        out.push('/');
    }
    for ch in path.chars() {
        if ch == '%' {
            out.push_str("%25");
        } else {
            out.push(ch);
        }
    }
    out.push_str(rest);
    out
}

/// `scheme://authority/rest`, without inventing anything for a URL that is not
/// absolute.
fn split_url(value: &str) -> Option<(&str, &str, &str)> {
    let at = value.find("://")?;
    let scheme = &value[..at];
    if !is_scheme(scheme) {
        return None;
    }
    let after = &value[at + 3..];
    let end = after.find(['/', '?', '#']).unwrap_or(after.len());
    Some((scheme, &after[..end], &after[end..]))
}

fn split_authority(value: &str) -> (&str, &str) {
    let end = value.find(['/', '?', '#']).unwrap_or(value.len());
    (&value[..end], &value[end..])
}

fn is_scheme(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}
