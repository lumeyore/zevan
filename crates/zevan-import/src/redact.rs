//! Sensitive credential detection and unified multi-context redaction utilities.

use std::collections::BTreeMap;

/// Generic placeholder used for text and backup redaction.
pub const REDACTED_PLACEHOLDER: &str = "<REDACTED>";

/// Checks whether a config key or query parameter name is secret.
pub fn is_secret_key(raw_key: &str) -> bool {
    let lower = raw_key.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    const KEYWORDS: &[&str] = &[
        "token",
        "key",
        "secret",
        "password",
        "passwd",
        "auth",
        "signature",
        "credential",
        "bearer",
        "cookie",
    ];
    if KEYWORDS.iter().any(|kw| lower.contains(kw)) {
        return true;
    }
    lower
        .split(['_', '-', '.'])
        .any(|seg| matches!(seg, "sig" | "pwd" | "pat" | "jwt"))
}

/// Checks whether a CLI flag name is secret.
pub fn is_secret_arg_key(raw_key: &str) -> bool {
    let trimmed = raw_key.trim();
    let clean = trimmed.trim_start_matches('-');
    trimmed == "-p" || is_secret_key(clean)
}

/// Redacts a key-value map by key rules while preserving template references.
pub fn redact_secret_map(
    map: &BTreeMap<String, String>,
    mask: &str,
    preserve_template: bool,
) -> BTreeMap<String, String> {
    map.iter()
        .map(|(k, v)| {
            if is_secret_key(k) && !v.is_empty() && (!preserve_template || !v.contains("${")) {
                (k.clone(), mask.to_string())
            } else {
                (
                    k.clone(),
                    redact_positional_value(v, mask, preserve_template),
                )
            }
        })
        .collect()
}

/// Matches an ASCII byte prefix case-insensitively.
fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.as_bytes()
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
}

/// Checks whether a string is a valid URI scheme name.
fn is_valid_uri_scheme(scheme: &str) -> bool {
    let bytes = scheme.as_bytes();
    if bytes.len() < 2 || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'+' | b'-' | b'.'))
}

/// Checks whether a string starts with a URI scheme followed by `://`.
pub fn looks_like_uri_with_scheme(raw: &str) -> bool {
    let trimmed = raw.trim();
    let rest = if trimmed.len() > 5 && starts_with_ignore_ascii_case(trimmed, "jdbc:") {
        &trimmed[5..]
    } else {
        trimmed
    };
    let Some((scheme, _)) = rest.split_once("://") else {
        return false;
    };
    is_valid_uri_scheme(scheme)
}

/// Redacts CLI flags and positional connection credentials using the given mask.
pub fn redact_args_with(args: &[String], mask: &str, preserve_template: bool) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        // Handle standalone URI or connection-string positional arguments first
        if looks_like_uri_with_scheme(arg) {
            out.push(redact_url_with(arg, mask, false, preserve_template));
            i += 1;
            continue;
        }

        // Handle `flag=value` options and single-segment key-value arguments
        if let Some((lhs, rhs)) = arg.split_once('=') {
            let is_flag_kv =
                arg.starts_with('-') && !lhs.contains(char::is_whitespace) && !lhs.contains(';');
            let is_plain_kv =
                !arg.contains(char::is_whitespace) && !arg.contains(';') && !lhs.contains(':');
            if is_flag_kv || is_plain_kv {
                if is_secret_arg_key(lhs) {
                    if !rhs.is_empty() && (!preserve_template || !rhs.contains("${")) {
                        out.push(format!("{lhs}={mask}"));
                    } else {
                        out.push(arg.clone());
                    }
                } else {
                    let clean_rhs = redact_positional_value(rhs, mask, preserve_template);
                    out.push(format!("{lhs}={clean_rhs}"));
                }
                i += 1;
                continue;
            }
        }

        // Handle flag followed by a separate value argument
        if arg.starts_with('-')
            && !arg.contains('=')
            && is_secret_arg_key(arg)
            && let Some(next) = args.get(i + 1)
            && !next.starts_with('-')
            && !next.is_empty()
            && (!preserve_template || !next.contains("${"))
        {
            out.push(arg.clone());
            out.push(mask.to_string());
            i += 2;
            continue;
        }

        out.push(redact_positional_value(arg, mask, preserve_template));
        i += 1;
    }
    out
}

/// Redacts credential values inside header key-value pairs.
fn try_redact_header_value(raw: &str, mask: &str, preserve_template: bool) -> Option<String> {
    let (name, rest) = raw.split_once(':')?;
    if rest.starts_with("//") {
        return None;
    }
    let trimmed_name = name.trim();
    if trimmed_name.is_empty()
        || !trimmed_name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || !is_secret_key(trimmed_name)
    {
        return None;
    }
    let trimmed_val = rest.trim();
    if trimmed_val.is_empty() {
        return Some(raw.to_string());
    }
    let leading_ws_len = rest.len() - rest.trim_start().len();
    let ws = &rest[..leading_ws_len];
    if trimmed_name.eq_ignore_ascii_case("authorization") {
        for scheme in ["bearer ", "basic ", "token ", "digest "] {
            if trimmed_val.len() > scheme.len()
                && starts_with_ignore_ascii_case(trimmed_val, scheme)
            {
                let scheme_prefix = &trimmed_val[..scheme.len()];
                let secret_part = trimmed_val[scheme.len()..].trim_start();
                if secret_part.is_empty() || (preserve_template && secret_part.contains("${")) {
                    return Some(raw.to_string());
                }
                return Some(format!("{name}:{ws}{scheme_prefix}{mask}"));
            }
        }
    }
    if preserve_template && trimmed_val.contains("${") {
        return Some(raw.to_string());
    }
    Some(format!("{name}:{ws}{mask}"))
}

/// Redacts connection strings, headers, DSNs, or bare tokens in a positional argument.
pub(crate) fn redact_positional_value(raw: &str, mask: &str, preserve_template: bool) -> String {
    if looks_like_uri_with_scheme(raw) {
        return redact_url_with(raw, mask, false, preserve_template);
    }
    if let Some(masked) = try_redact_header_value(raw, mask, preserve_template) {
        return masked;
    }
    if raw.contains('=') && (raw.contains(char::is_whitespace) || raw.contains(';')) {
        return redact_dsn_segments(raw, mask, preserve_template);
    }
    if let Some((lhs, rhs)) = raw.split_once('=')
        && is_valid_dsn_key(lhs.trim())
        && is_secret_key(lhs.trim())
    {
        let clean_val = strip_outer_quotes(rhs.trim());
        if !clean_val.is_empty() && (!preserve_template || !clean_val.contains("${")) {
            return format!("{lhs}={mask}");
        }
        return raw.to_string();
    }
    redact_bearer_and_token_prefixes_with(raw, mask, preserve_template)
}

/// Checks whether a key name is a valid DSN attribute key.
fn is_valid_dsn_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-' | b'.'))
}

/// Checks whether a segment is a standalone key-value assignment rather than base64 padding.
fn looks_like_dsn_kv_segment(seg: &str) -> bool {
    let Some((k, v)) = seg.split_once('=') else {
        return false;
    };
    is_valid_dsn_key(k.trim()) && !v.is_empty() && !v.bytes().all(|b| b == b'=')
}

/// Strips matching outer single quotes, double quotes, or ODBC braces.
fn strip_outer_quotes(raw: &str) -> &str {
    if raw.len() >= 2 {
        let bytes = raw.as_bytes();
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'\'' && last == b'\'')
            || (first == b'"' && last == b'"')
            || (first == b'{' && last == b'}')
        {
            return &raw[1..raw.len() - 1];
        }
    }
    raw.trim_matches(|c| matches!(c, '\'' | '"'))
}

/// Checks whether text contains a semicolon outside quotes or ODBC braces.
fn has_unquoted_semicolon(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut quote: Option<u8> = None;
    let mut in_brace = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if in_brace {
            if b == b'}' {
                in_brace = false;
            }
            i += 1;
            continue;
        }
        if matches!(b, b'\'' | b'"') {
            quote = Some(b);
        } else if b == b'{' && (i == 0 || bytes[i - 1] != b'$') {
            in_brace = true;
        } else if b == b';' {
            return true;
        }
        i += 1;
    }
    false
}

/// Splits DSN segments on semicolons outside quotes and ODBC braces.
fn split_dsn_by_semicolon(raw: &str) -> Vec<&str> {
    let bytes = raw.as_bytes();
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut quote: Option<u8> = None;
    let mut in_brace = false;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if in_brace {
            if b == b'}' {
                in_brace = false;
            }
            i += 1;
            continue;
        }
        if matches!(b, b'\'' | b'"') {
            quote = Some(b);
        } else if b == b'{' && (i == 0 || bytes[i - 1] != b'$') {
            in_brace = true;
        } else if b == b';' {
            out.push(&raw[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&raw[start..]);
    out
}

/// Splits quote-aware DSN tokens on whitespace while preserving leading and trailing spaces.
fn tokenize_space_dsn(raw: &str) -> (Vec<(&str, &str)>, &str) {
    let bytes = raw.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        let ws_start = i;
        while let Some(ch) = raw[i..].chars().next() {
            if !ch.is_whitespace() {
                break;
            }
            i += ch.len_utf8();
        }
        let ws = &raw[ws_start..i];
        if i >= bytes.len() {
            return (tokens, ws);
        }

        let tok_start = i;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            if let Some(q) = quote {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    quote = None;
                }
                i += 1;
                continue;
            }
            let Some(ch) = raw[i..].chars().next() else {
                break;
            };
            if ch.is_whitespace() {
                break;
            }
            if matches!(bytes[i], b'\'' | b'"') && (i == tok_start || bytes[i - 1] == b'=') {
                quote = Some(bytes[i]);
                i += 1;
                continue;
            }
            i += ch.len_utf8();
        }
        tokens.push((ws, &raw[tok_start..i]));
    }

    (tokens, "")
}

/// Checks whether the first word of an auth value is a standard auth scheme.
fn is_auth_scheme_word(key: &str, val: &str) -> bool {
    key.trim().eq_ignore_ascii_case("authorization")
        && (val.eq_ignore_ascii_case("bearer")
            || val.eq_ignore_ascii_case("basic")
            || val.eq_ignore_ascii_case("token")
            || val.eq_ignore_ascii_case("digest"))
}

/// Redacts embedded URLs or bare tokens inside non-secret DSN values.
fn redact_non_secret_dsn_value(val: &str, mask: &str, preserve_template: bool) -> String {
    if looks_like_uri_with_scheme(val) {
        return redact_url_with(val, mask, false, preserve_template);
    }
    redact_bearer_and_token_prefixes_with(val, mask, preserve_template)
}

/// Redacts key-value segments in semicolon- or space-delimited database DSNs.
fn redact_dsn_segments(raw: &str, mask: &str, preserve_template: bool) -> String {
    if has_unquoted_semicolon(raw) {
        let segments = split_dsn_by_semicolon(raw);
        let mut parts = Vec::with_capacity(segments.len());
        let mut idx = 0usize;
        while idx < segments.len() {
            let seg = segments[idx];
            if let Some((k, v)) = seg.split_once('=')
                && is_valid_dsn_key(k.trim())
            {
                if is_secret_key(k.trim()) {
                    let mut end_idx = idx;
                    while end_idx + 1 < segments.len() {
                        let next_seg = segments[end_idx + 1];
                        if next_seg.trim().is_empty() || looks_like_dsn_kv_segment(next_seg) {
                            break;
                        }
                        end_idx += 1;
                    }
                    let combined_val = if end_idx == idx {
                        v.to_string()
                    } else {
                        let mut buf = String::from(v);
                        for extra in &segments[idx + 1..=end_idx] {
                            buf.push(';');
                            buf.push_str(extra);
                        }
                        buf
                    };
                    let clean_val = strip_outer_quotes(combined_val.trim());
                    if !clean_val.is_empty() && (!preserve_template || !clean_val.contains("${")) {
                        parts.push(format!("{k}={mask}"));
                    } else {
                        for item in &segments[idx..=end_idx] {
                            parts.push((*item).to_string());
                        }
                    }
                    idx = end_idx + 1;
                    continue;
                }
                let clean_v = redact_non_secret_dsn_value(v, mask, preserve_template);
                parts.push(format!("{k}={clean_v}"));
                idx += 1;
                continue;
            }
            parts.push(redact_bearer_and_token_prefixes_with(
                seg,
                mask,
                preserve_template,
            ));
            idx += 1;
        }
        return parts.join(";");
    }

    let (tokens, trailing_ws) = tokenize_space_dsn(raw);
    let mut out = String::with_capacity(raw.len());
    let mut idx = 0usize;
    while idx < tokens.len() {
        let (ws, tok) = tokens[idx];
        out.push_str(ws);
        if let Some((k, v)) = tok.split_once('=')
            && is_valid_dsn_key(k)
        {
            if is_secret_key(k) {
                let is_quoted = v.starts_with('\'') || v.starts_with('"');
                let mut end_idx = idx;
                if !is_quoted {
                    let force_next = is_auth_scheme_word(k, v);
                    while end_idx + 1 < tokens.len() {
                        let next_tok = tokens[end_idx + 1].1;
                        let is_forced_cred = force_next && end_idx == idx;
                        if !is_forced_cred && looks_like_dsn_kv_segment(next_tok) {
                            break;
                        }
                        end_idx += 1;
                    }
                }
                let mut combined_val = String::from(v);
                for (next_ws, next_tok) in &tokens[idx + 1..=end_idx] {
                    combined_val.push_str(next_ws);
                    combined_val.push_str(next_tok);
                }
                let clean_val = strip_outer_quotes(combined_val.trim());
                if !clean_val.is_empty() && (!preserve_template || !clean_val.contains("${")) {
                    out.push_str(k);
                    out.push('=');
                    out.push_str(mask);
                } else {
                    out.push_str(tok);
                    for (next_ws, next_tok) in &tokens[idx + 1..=end_idx] {
                        out.push_str(next_ws);
                        out.push_str(next_tok);
                    }
                }
                idx = end_idx + 1;
                continue;
            }
            let clean_v = redact_non_secret_dsn_value(v, mask, preserve_template);
            out.push_str(k);
            out.push('=');
            out.push_str(&clean_v);
            idx += 1;
            continue;
        }
        out.push_str(tok);
        idx += 1;
    }
    out.push_str(trailing_ws);
    redact_bearer_and_token_prefixes_with(&out, mask, preserve_template)
}

/// Redacts URL userinfo, query parameters, JDBC attributes, and fragment credentials.
pub fn redact_url_with(
    raw_url: &str,
    mask: &str,
    redact_all: bool,
    preserve_template: bool,
) -> String {
    if raw_url.len() > 5 && starts_with_ignore_ascii_case(raw_url, "jdbc:") {
        let prefix = &raw_url[..5];
        let inner = redact_url_inner(&raw_url[5..], mask, redact_all, preserve_template, true);
        return format!("{prefix}{inner}");
    }
    redact_url_inner(raw_url, mask, redact_all, preserve_template, false)
}

/// Redacts a standard URI and optional semicolon-delimited JDBC attributes.
fn redact_url_inner(
    raw_url: &str,
    mask: &str,
    redact_all: bool,
    preserve_template: bool,
    is_jdbc: bool,
) -> String {
    let (before_frag, frag_opt) = match raw_url.split_once('#') {
        Some((b, f)) => (
            b,
            Some(redact_url_fragment_with(
                f,
                mask,
                redact_all,
                preserve_template,
            )),
        ),
        None => (raw_url, None),
    };
    let (base_part, query_opt) = match before_frag.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (before_frag, None),
    };
    let clean_base = if is_jdbc {
        if let Some((uri_head, semi_props)) = base_part.split_once(';') {
            let clean_head =
                redact_url_userinfo_with(uri_head, mask, redact_all, preserve_template);
            let clean_props = redact_dsn_segments(semi_props, mask, preserve_template);
            format!("{clean_head};{clean_props}")
        } else {
            redact_url_userinfo_with(base_part, mask, redact_all, preserve_template)
        }
    } else {
        redact_url_userinfo_with(base_part, mask, redact_all, preserve_template)
    };

    let Some(query) = query_opt else {
        return match frag_opt {
            Some(frag) => format!("{clean_base}#{frag}"),
            None => clean_base,
        };
    };
    if query.is_empty() {
        return match frag_opt {
            Some(frag) => format!("{clean_base}?#{frag}"),
            None => format!("{clean_base}?"),
        };
    }

    let rebuilt = redact_kv_pairs_with(query, mask, redact_all, preserve_template);
    match frag_opt {
        Some(frag) => format!("{clean_base}?{rebuilt}#{frag}"),
        None => format!("{clean_base}?{rebuilt}"),
    }
}

/// Redacts secret parameter values in a delimited key-value string.
fn redact_kv_pairs_with(
    raw: &str,
    mask: &str,
    redact_all: bool,
    preserve_template: bool,
) -> String {
    let mut pairs = Vec::new();
    for seg in raw.split('&') {
        if let Some((k, v)) = seg.split_once('=') {
            let should_redact = !v.is_empty()
                && (redact_all || (is_secret_key(k) && (!preserve_template || !v.contains("${"))));
            if should_redact {
                pairs.push(format!("{k}={mask}"));
            } else if v.contains(';') && v.contains('=') {
                pairs.push(redact_dsn_segments(seg, mask, preserve_template));
            } else {
                pairs.push(seg.to_string());
            }
        } else if redact_all && !seg.is_empty() {
            pairs.push(mask.to_string());
        } else {
            pairs.push(seg.to_string());
        }
    }
    pairs.join("&")
}

/// Redacts secret key-value pairs inside a URL fragment.
fn redact_url_fragment_with(
    frag: &str,
    mask: &str,
    redact_all: bool,
    preserve_template: bool,
) -> String {
    if !frag.contains('=') {
        return frag.to_string();
    }
    redact_kv_pairs_with(frag, mask, redact_all, preserve_template)
}

/// Splits userinfo on the first colon outside template variables.
fn split_userinfo_outside_template(userinfo: &str) -> Option<(&str, &str)> {
    let bytes = userinfo.as_bytes();
    let mut in_template = false;
    let mut i = 0;
    while i < bytes.len() {
        if !in_template && bytes[i] == b'$' && bytes.get(i + 1) == Some(&b'{') {
            in_template = true;
            i += 2;
            continue;
        }
        if in_template && bytes[i] == b'}' {
            in_template = false;
            i += 1;
            continue;
        }
        if !in_template && bytes[i] == b':' {
            return Some((&userinfo[..i], &userinfo[i + 1..]));
        }
        i += 1;
    }
    None
}

/// Redacts the URL userinfo segment.
fn redact_url_userinfo_with(
    base_part: &str,
    mask: &str,
    redact_all: bool,
    preserve_template: bool,
) -> String {
    let Some((scheme, after_scheme)) = base_part.split_once("://") else {
        return base_part.to_string();
    };
    if !is_valid_uri_scheme(scheme) {
        return base_part.to_string();
    }
    let (authority, path_rest) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    let Some((userinfo, host_part)) = authority.rsplit_once('@') else {
        return base_part.to_string();
    };
    if userinfo.is_empty() {
        return base_part.to_string();
    }
    if redact_all {
        return format!("{scheme}://{mask}@{host_part}{path_rest}");
    }
    if let Some((user, pass)) = split_userinfo_outside_template(userinfo) {
        if !pass.is_empty() && (!preserve_template || !pass.contains("${")) {
            return format!("{scheme}://{user}:{mask}@{host_part}{path_rest}");
        }
        return base_part.to_string();
    }
    if !preserve_template || !userinfo.contains("${") {
        return format!("{scheme}://{mask}@{host_part}{path_rest}");
    }
    base_part.to_string()
}

/// Checks whether a character terminates a URL or credential token in free text.
fn is_text_token_delimiter(ch: char) -> bool {
    const DELIMS: &str = "\"'`<>()[]{}，。；：）（】【》《”“’‘";
    ch.is_whitespace() || ch.is_control() || DELIMS.contains(ch)
}

/// Redacts embedded connection URIs and query values across free text.
pub(crate) fn redact_embedded_urls_with(
    raw: &str,
    mask: &str,
    strip_all_query: bool,
    preserve_template: bool,
) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;
    let mut search_from = 0usize;

    while search_from < bytes.len() {
        let Some(rel_pos) = raw[search_from..].find("://") else {
            break;
        };
        let colon_idx = search_from + rel_pos;
        let mut scheme_start = colon_idx;
        while scheme_start > cursor {
            let prev = bytes[scheme_start - 1];
            if prev.is_ascii_alphanumeric() || matches!(prev, b'+' | b'-' | b'.') {
                scheme_start -= 1;
            } else {
                break;
            }
        }

        if !raw.is_char_boundary(scheme_start) {
            search_from = colon_idx + 3;
            continue;
        }
        let scheme = &raw[scheme_start..colon_idx];
        if !is_valid_uri_scheme(scheme) {
            search_from = colon_idx + 3;
            continue;
        }

        // Include an adjacent `jdbc:` prefix so semicolon attributes are redacted together
        let url_start = if scheme_start >= cursor + 5
            && bytes[scheme_start - 5..scheme_start].eq_ignore_ascii_case(b"jdbc:")
            && (scheme_start == 5
                || !(bytes[scheme_start - 6].is_ascii_alphanumeric()
                    || bytes[scheme_start - 6] == b'_'))
        {
            scheme_start - 5
        } else {
            scheme_start
        };

        out.push_str(&raw[cursor..url_start]);
        let after_slashes = colon_idx + 3;
        let mut end = after_slashes;
        for (offset, ch) in raw[after_slashes..].char_indices() {
            if is_text_token_delimiter(ch) {
                break;
            }
            end = after_slashes + offset + ch.len_utf8();
        }
        out.push_str(&redact_url_with(
            &raw[url_start..end],
            mask,
            strip_all_query,
            preserve_template,
        ));
        cursor = end;
        search_from = end;
    }

    if cursor == 0 {
        return raw.to_string();
    }
    out.push_str(&raw[cursor..]);
    out
}

/// Checks whether a character is valid inside a credential value body.
fn is_credential_value_char(ch: char) -> bool {
    ch.is_ascii_graphic()
        && !matches!(
            ch,
            '"' | '\'' | '`' | ',' | ';' | ')' | ']' | '}' | '>' | '<'
        )
}

/// Redacts Bearer tokens and known secret key prefixes in free text.
pub(crate) fn redact_bearer_and_token_prefixes_with(
    raw: &str,
    mask: &str,
    preserve_template: bool,
) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if !raw.is_char_boundary(i) {
            i += 1;
            continue;
        }
        // Skip inside `${...}` template variables when preservation is enabled
        if preserve_template
            && bytes[i] == b'$'
            && bytes.get(i + 1) == Some(&b'{')
            && let Some(close_rel) = raw[i + 2..].find('}')
        {
            i = i + 2 + close_rel + 1;
            continue;
        }
        let prev_is_word = i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if !prev_is_word {
            // Match Bearer <token> and quoted Bearer "<token>" forms
            if bytes.len() - i > 7 && bytes[i..i + 7].eq_ignore_ascii_case(b"bearer ") {
                let mut val_start = i + 7;
                while val_start < bytes.len() && bytes[val_start] == b' ' {
                    val_start += 1;
                }
                if raw[val_start..].starts_with(mask) {
                    i = val_start + mask.len();
                    continue;
                }
                if matches!(bytes.get(val_start), Some(b'"' | b'\'')) {
                    if let Some((val_end, inner_start, inner_end)) =
                        scan_assigned_value(raw, val_start)
                    {
                        let inner = &raw[inner_start..inner_end];
                        let is_template = if preserve_template {
                            inner.contains("${")
                        } else {
                            inner.starts_with("${")
                        };
                        if !inner.is_empty() && inner != mask && !is_template {
                            out.push_str(&raw[cursor..inner_start]);
                            out.push_str(mask);
                            cursor = inner_end;
                            i = val_end;
                            continue;
                        }
                    }
                } else {
                    let mut val_end = val_start;
                    for (off, ch) in raw[val_start..].char_indices() {
                        if !is_credential_value_char(ch) {
                            break;
                        }
                        val_end = val_start + off + ch.len_utf8();
                    }
                    if val_end > val_start {
                        let tok = &raw[val_start..val_end];
                        let is_template = if preserve_template {
                            tok.contains("${")
                        } else {
                            tok.starts_with("${")
                        };
                        if tok != mask && !is_template {
                            out.push_str(&raw[cursor..val_start]);
                            out.push_str(mask);
                            cursor = val_end;
                            i = val_end;
                            continue;
                        }
                    }
                }
            }

            // Match distinctive API key and gateway token prefixes
            if let Some(tok_end) = match_known_secret_token(&raw[i..]) {
                let abs_end = i + tok_end;
                out.push_str(&raw[cursor..i]);
                out.push_str(mask);
                cursor = abs_end;
                i = abs_end;
                continue;
            }
        }
        i += 1;
    }

    if cursor == 0 {
        return raw.to_string();
    }
    out.push_str(&raw[cursor..]);
    out
}

/// Matches known high-confidence secret prefixes and returns total byte length.
fn match_known_secret_token(rest: &str) -> Option<usize> {
    const PREFIXES: &[(&str, usize)] = &[
        ("zv_adm_", 4),
        ("zv_ent_", 4),
        ("github_pat_", 8),
        ("ghp_", 8),
        ("gho_", 8),
        ("ghu_", 8),
        ("ghs_", 8),
        ("ghr_", 8),
        ("sk-", 8),
        ("rk-", 8),
        ("xoxb-", 8),
        ("xoxp-", 8),
        ("xoxa-", 8),
        ("xoxr-", 8),
        ("xoxs-", 8),
    ];
    for &(prefix, min_tail) in PREFIXES {
        if let Some(after) = rest.strip_prefix(prefix) {
            let tail_len = after
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || matches!(*b, b'_' | b'-'))
                .count();
            if tail_len >= min_tail {
                return Some(prefix.len() + tail_len);
            }
        }
    }
    None
}

/// Checks whether a key in logs, error lines, or JSON payloads is secret.
pub fn is_sensitive_payload_key(raw_key: &str) -> bool {
    const SUBS: &[&str] = &[
        "api_key",
        "apikey",
        "password",
        "passwd",
        "secret",
        "authorization",
        "cookie",
        "credential",
        "private_key",
    ];
    const SAFE_SUFFIX: &[&str] = &["_tokens", "token_count", "token_limit", "tokens_used"];
    let mut stack = [0u8; 128];
    let use_stack = raw_key.is_ascii() && raw_key.len() <= 64;
    let mut heap = if use_stack {
        String::new()
    } else {
        String::with_capacity(raw_key.len() + 4)
    };
    let (mut len, mut prev) = (0usize, false);
    let mut push = |c: char| {
        if use_stack {
            stack[len] = c as u8;
            len += 1;
        } else {
            heap.push(c);
        }
    };
    for ch in raw_key.chars() {
        let sep = matches!(ch, '-' | '.');
        if !sep && prev && ch.is_ascii_uppercase() {
            push('_');
        }
        push(if sep { '_' } else { ch.to_ascii_lowercase() });
        prev = !sep && (ch.is_ascii_lowercase() || ch.is_ascii_digit());
    }
    let n = if use_stack {
        std::str::from_utf8(&stack[..len]).unwrap_or("")
    } else {
        &heap
    };
    SUBS.iter().any(|kw| n.contains(kw))
        || n.split('_').any(|seg| matches!(seg, "pwd" | "pat" | "jwt"))
        || (n.contains("token")
            && !matches!(n, "tokens" | "progress_token")
            && !SAFE_SUFFIX.iter().any(|s| n.ends_with(s)))
}

/// Checks whether a key name is a Cookie request or response header.
fn is_cookie_header_key(raw_key: &str) -> bool {
    ["cookie", "set-cookie", "set_cookie"]
        .iter()
        .any(|k| raw_key.eq_ignore_ascii_case(k))
}

/// Returns the value start byte offset when a string begins with a known auth prefix.
fn auth_scheme_offset(s: &str, schemes: &[&str]) -> usize {
    for &p in schemes {
        if s.len() > p.len() && starts_with_ignore_ascii_case(s, p) {
            let tail = &s[p.len()..];
            return p.len() + (tail.len() - tail.trim_start_matches(' ').len());
        }
    }
    0
}

/// Redacts inline key-value assignments, headers, and CLI flag values.
pub(crate) fn redact_inline_key_values_with(
    raw: &str,
    mask: &str,
    preserve_template: bool,
) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        // Match CLI short flags `-p <secret>` and long flags `--<secret> <val>`
        if bytes[i] == b'-' && (i == 0 || bytes[i - 1].is_ascii_whitespace()) {
            let mut flag_end = i + 1;
            if flag_end < bytes.len() && bytes[flag_end] == b'-' {
                flag_end += 1;
            }
            let name_start = flag_end;
            while flag_end < bytes.len()
                && (bytes[flag_end].is_ascii_alphanumeric()
                    || matches!(bytes[flag_end], b'-' | b'_'))
            {
                flag_end += 1;
            }
            let flag_str = &raw[i..flag_end];
            let flag_name = &raw[name_start..flag_end];
            let is_sec_flag = flag_str == "-p"
                || (flag_str.starts_with("--") && is_sensitive_payload_key(flag_name));
            if is_sec_flag && flag_end < bytes.len() && bytes[flag_end] == b' ' {
                let mut val_start = flag_end;
                while val_start < bytes.len() && bytes[val_start] == b' ' {
                    val_start += 1;
                }
                if val_start < bytes.len()
                    && bytes[val_start] != b'-'
                    && !raw[val_start..].starts_with(REDACTED_PLACEHOLDER)
                    && !raw[val_start..].starts_with(mask)
                    && let Some((val_end, inner_start, inner_end)) =
                        scan_assigned_value(raw, val_start)
                    && inner_end > inner_start
                    && !raw[inner_start..inner_end].starts_with("${")
                {
                    out.push_str(&raw[cursor..inner_start]);
                    out.push_str(mask);
                    cursor = inner_end;
                    i = val_end;
                    continue;
                }
            }
        }

        // Match optionally quoted key assignments
        let quote_char = if matches!(bytes[i], b'"' | b'\'') && i + 1 < bytes.len() {
            Some(bytes[i])
        } else {
            None
        };
        let key_start = if quote_char.is_some() { i + 1 } else { i };
        let prev_ok = i == 0
            || quote_char.is_some()
            || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_';

        if prev_ok && key_start < bytes.len() && bytes[key_start].is_ascii_alphabetic() {
            let mut key_end = key_start + 1;
            while key_end < bytes.len()
                && (bytes[key_end].is_ascii_alphanumeric()
                    || matches!(bytes[key_end], b'_' | b'-' | b'.'))
            {
                key_end += 1;
            }
            let key_str = &raw[key_start..key_end];
            let mut after_key = key_end;
            let quote_matched = match quote_char {
                Some(q) if after_key < bytes.len() && bytes[after_key] == q => {
                    after_key += 1;
                    true
                }
                Some(_) => false,
                None => true,
            };

            if quote_matched {
                while after_key < bytes.len() && matches!(bytes[after_key], b' ' | b'\t') {
                    after_key += 1;
                }
                if after_key < bytes.len() && matches!(bytes[after_key], b'=' | b':') {
                    let sep = bytes[after_key];
                    // Validate separator and skip `scheme://` before checking secret key names
                    let is_scheme = sep == b':' && raw[after_key + 1..].starts_with("//");
                    if !is_scheme && is_sensitive_payload_key(key_str) {
                        let mut val_start = after_key + 1;
                        while val_start < bytes.len() && matches!(bytes[val_start], b' ' | b'\t') {
                            val_start += 1;
                        }
                        if key_str.eq_ignore_ascii_case("authorization") {
                            val_start += auth_scheme_offset(
                                &raw[val_start..],
                                &["basic ", "token ", "digest "],
                            );
                        }
                        if raw[val_start..].starts_with(REDACTED_PLACEHOLDER) {
                            i = val_start + REDACTED_PLACEHOLDER.len();
                            continue;
                        }
                        if starts_with_ignore_ascii_case(&raw[val_start..], "bearer ") {
                            let after_quote =
                                raw[val_start + 7..].trim_start_matches([' ', '"', '\'']);
                            if after_quote.starts_with(REDACTED_PLACEHOLDER)
                                || after_quote.starts_with(mask)
                                || after_quote.starts_with("${")
                            {
                                i = val_start;
                                continue;
                            }
                            val_start += auth_scheme_offset(&raw[val_start..], &["bearer "]);
                        }
                        let scanned = if is_cookie_header_key(key_str) {
                            scan_cookie_assigned_value(raw, val_start)
                        } else {
                            scan_assigned_value(raw, val_start)
                        };
                        if let Some((val_end, mut inner_start, inner_end)) = scanned {
                            if preserve_template || key_str.eq_ignore_ascii_case("authorization") {
                                inner_start += auth_scheme_offset(
                                    &raw[inner_start..inner_end],
                                    &["bearer ", "basic ", "token ", "digest "],
                                );
                            }
                            let val_slice = &raw[inner_start..inner_end];
                            let skip = val_slice.is_empty()
                                || val_slice == REDACTED_PLACEHOLDER
                                || val_slice == mask
                                || val_slice.starts_with("${")
                                || (preserve_template
                                    && (val_slice.contains("${")
                                        || looks_like_uri_with_scheme(val_slice)));
                            if !skip {
                                out.push_str(&raw[cursor..inner_start]);
                                out.push_str(mask);
                                cursor = inner_end;
                                i = val_end;
                                continue;
                            }
                        }
                    }
                }
            }
            // Advance past the whole word when unquoted and unredacted, keeping quoted inner scans intact
            if quote_char.is_none() {
                i = key_end;
                continue;
            }
        }

        i += 1;
    }

    if cursor == 0 {
        return raw.to_string();
    }
    out.push_str(&raw[cursor..]);
    out
}

/// Scans the full line or quoted value span for Cookie and Set-Cookie headers.
fn scan_cookie_assigned_value(raw: &str, val_start: usize) -> Option<(usize, usize, usize)> {
    let bytes = raw.as_bytes();
    if val_start >= bytes.len() || !raw.is_char_boundary(val_start) {
        return None;
    }
    if matches!(bytes[val_start], b'"' | b'\'') {
        return scan_assigned_value(raw, val_start);
    }
    let mut end = val_start;
    for (off, ch) in raw[val_start..].char_indices() {
        if matches!(ch, '\r' | '\n' | '"' | '\'' | '`') || ch.is_control() {
            break;
        }
        end = val_start + off + ch.len_utf8();
    }
    let trimmed_end = raw[val_start..end].trim_end_matches([' ', '\t']).len() + val_start;
    (trimmed_end > val_start).then_some((end, val_start, trimmed_end))
}

/// Scans the right-hand value span and returns full end plus unquoted content bounds.
fn scan_assigned_value(raw: &str, val_start: usize) -> Option<(usize, usize, usize)> {
    let bytes = raw.as_bytes();
    if val_start >= bytes.len() || !raw.is_char_boundary(val_start) {
        return None;
    }
    if matches!(bytes[val_start], b'"' | b'\'') {
        let q = bytes[val_start];
        let inner_start = val_start + 1;
        let mut j = inner_start;
        while j < bytes.len() {
            if bytes[j] == b'\\' && j + 1 < bytes.len() {
                j += 2;
                continue;
            }
            if bytes[j] == q {
                return Some((j + 1, inner_start, j));
            }
            if matches!(bytes[j], b'\r' | b'\n') {
                break;
            }
            j += 1;
        }
        return (j > inner_start).then_some((j, inner_start, j));
    }

    let mut end = val_start;
    for (off, ch) in raw[val_start..].char_indices() {
        if is_text_token_delimiter(ch) || matches!(ch, ',' | ';' | '&' | '#') {
            break;
        }
        end = val_start + off + ch.len_utf8();
    }
    (end > val_start).then_some((end, val_start, end))
}

/// Redacts connection credentials, Bearer tokens, and secret key-values in errors and logs.
pub fn redact_error_text(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let after_urls = redact_embedded_urls_with(raw, REDACTED_PLACEHOLDER, true, false);
    let after_tokens =
        redact_bearer_and_token_prefixes_with(&after_urls, REDACTED_PLACEHOLDER, false);
    redact_inline_key_values_with(&after_tokens, REDACTED_PLACEHOLDER, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies positional redaction for multi-scheme connection strings and userinfo URLs.
    #[test]
    fn redact_args_covers_positional_database_dsns_and_urls() {
        let args = vec![
            "-y".to_string(),
            "@modelcontextprotocol/server-postgres".to_string(),
            "postgres://dbuser:raw_pg_pass@127.0.0.1:5432/orders".to_string(),
            "postgresql://admin:raw_pgl_pass@db.example.com:5432/analytics?sslmode=require&password=extra_pw".to_string(),
            "mysql://root:raw_mysql_pass@127.0.0.1:3306/shop".to_string(),
            "redis://:raw_redis_pass@127.0.0.1:6379/0".to_string(),
            "mongodb+srv://mongo_u:raw_mongo_pw@cluster0.example.net/prod".to_string(),
            "http://http_u:raw_http_pw@127.0.0.1:8080/mcp".to_string(),
            "https://https_u:raw_https_pw@mcp.example.com/sse?api_key=raw_q_key&mode=fast".to_string(),
            "--dsn=postgres://flag_u:raw_flag_pw@127.0.0.1:5432/app".to_string(),
            "postgres://keep_u:${env:KEEP_DB_PW}@127.0.0.1:5432/app".to_string(),
            "https://mcp.example.com/public".to_string(),
        ];

        let masked = redact_args_with(&args, "••••••••", true);
        assert_eq!(masked[0], "-y");
        assert_eq!(masked[1], "@modelcontextprotocol/server-postgres");
        assert_eq!(
            masked[2],
            "postgres://dbuser:••••••••@127.0.0.1:5432/orders"
        );
        assert_eq!(
            masked[3],
            "postgresql://admin:••••••••@db.example.com:5432/analytics?sslmode=require&password=••••••••"
        );
        assert_eq!(masked[4], "mysql://root:••••••••@127.0.0.1:3306/shop");
        assert_eq!(masked[5], "redis://:••••••••@127.0.0.1:6379/0");
        assert_eq!(
            masked[6],
            "mongodb+srv://mongo_u:••••••••@cluster0.example.net/prod"
        );
        assert_eq!(masked[7], "http://http_u:••••••••@127.0.0.1:8080/mcp");
        assert_eq!(
            masked[8],
            "https://https_u:••••••••@mcp.example.com/sse?api_key=••••••••&mode=fast"
        );
        assert_eq!(
            masked[9],
            "--dsn=postgres://flag_u:••••••••@127.0.0.1:5432/app"
        );
        assert_eq!(
            masked[10],
            "postgres://keep_u:${env:KEEP_DB_PW}@127.0.0.1:5432/app"
        );
        assert_eq!(masked[11], "https://mcp.example.com/public");

        // Ensure no `%E2%80%A2` percent-encoding regression and no plaintext leaks
        let joined = masked.join(" ");
        assert!(!joined.contains("%E2%80%A2"));
        for secret in [
            "raw_pg_pass",
            "raw_pgl_pass",
            "extra_pw",
            "raw_mysql_pass",
            "raw_redis_pass",
            "raw_mongo_pw",
            "raw_http_pw",
            "raw_https_pw",
            "raw_q_key",
            "raw_flag_pw",
        ] {
            assert!(!joined.contains(secret), "leaked `{secret}` in {joined}");
        }
    }

    /// Verifies redaction of JDBC attributes, quoted DSNs, spaced key-values, and bare tokens.
    #[test]
    fn redact_args_and_maps_cover_jdbc_quoted_dsn_and_bare_tokens() {
        let fake_ghp_arg = concat!("ghp_", "test_fake_123456");
        let fake_ghp_env = concat!("ghp_", "test_env_123456");
        let args = vec![
            "jdbc:sqlserver://host:1433;databaseName=db;password=raw_jdbc_pw".to_string(),
            "jdbc:sqlserver://sa:raw_sa_pw@host:1433;databaseName=db;password=raw_jdbc_pw2"
                .to_string(),
            "jdbc:sqlserver://host:1433;databaseName=db;password=${env:KEEP_JDBC_PW}".to_string(),
            "Authorization=Bearer raw_space_bearer".to_string(),
            "Authorization=Basic dXNlcjpwYXNz==".to_string(),
            "Authorization=Bearer ${env:KEEP_AUTH}".to_string(),
            "password=foo bar".to_string(),
            "host=127.0.0.1 password='my secret' dbname=app".to_string(),
            "host=127.0.0.1 password=\"my \\\"quoted\\\" secret\" dbname=app".to_string(),
            "host=127.0.0.1 password='a;b' dbname=app".to_string(),
            "Server=127.0.0.1;Password='semi;secret';Database=app".to_string(),
            "Server=127.0.0.1;Password={brace;secret};Database=app".to_string(),
            "Bearer raw_pos_bearer".to_string(),
            "sk-proj-rawsecret123456".to_string(),
            fake_ghp_arg.to_string(),
            "zv_adm_rawadmintok".to_string(),
            "zv_ent_rawentrytok".to_string(),
        ];

        let masked = redact_args_with(&args, "<REDACTED>", true);
        assert_eq!(
            masked[0],
            "jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>"
        );
        assert_eq!(
            masked[1],
            "jdbc:sqlserver://sa:<REDACTED>@host:1433;databaseName=db;password=<REDACTED>"
        );
        assert_eq!(
            masked[2],
            "jdbc:sqlserver://host:1433;databaseName=db;password=${env:KEEP_JDBC_PW}"
        );
        assert_eq!(masked[3], "Authorization=<REDACTED>");
        assert_eq!(masked[4], "Authorization=<REDACTED>");
        assert_eq!(masked[5], "Authorization=Bearer ${env:KEEP_AUTH}");
        assert_eq!(masked[6], "password=<REDACTED>");
        assert_eq!(masked[7], "host=127.0.0.1 password=<REDACTED> dbname=app");
        assert_eq!(masked[8], "host=127.0.0.1 password=<REDACTED> dbname=app");
        assert_eq!(masked[9], "host=127.0.0.1 password=<REDACTED> dbname=app");
        assert_eq!(
            masked[10],
            "Server=127.0.0.1;Password=<REDACTED>;Database=app"
        );
        assert_eq!(
            masked[11],
            "Server=127.0.0.1;Password=<REDACTED>;Database=app"
        );
        assert_eq!(masked[12], "Bearer <REDACTED>");
        assert_eq!(masked[13], "<REDACTED>");
        assert_eq!(masked[14], "<REDACTED>");
        assert_eq!(masked[15], "<REDACTED>");
        assert_eq!(masked[16], "<REDACTED>");

        let joined = masked.join("\n");
        for secret in [
            "raw_jdbc_pw",
            "raw_sa_pw",
            "raw_jdbc_pw2",
            "raw_space_bearer",
            "dXNlcjpwYXNz==",
            "foo bar",
            "my secret",
            "quoted",
            "a;b",
            "semi;secret",
            "brace;secret",
            "raw_pos_bearer",
            "sk-proj-rawsecret123456",
            fake_ghp_arg,
            "zv_adm_rawadmintok",
            "zv_ent_rawentrytok",
        ] {
            assert!(!joined.contains(secret), "leaked `{secret}` in:\n{joined}");
        }

        // Redact bare tokens and Bearer values even under non-secret env or header keys
        let mut map = BTreeMap::new();
        map.insert("CUSTOM_HDR".into(), "Bearer raw_env_bearer".into());
        map.insert("CUSTOM_VAL".into(), "sk-envsecret12345678".into());
        map.insert("CUSTOM_GH".into(), fake_ghp_env.into());
        map.insert("CUSTOM_ADM".into(), "zv_adm_env1234".into());
        map.insert("CUSTOM_ENT".into(), "zv_ent_env1234".into());
        map.insert(
            "JDBC_CONN".into(),
            "jdbc:sqlserver://host:1433;databaseName=db;password=raw_env_jdbc".into(),
        );
        map.insert("KEEP_TEMPLATE".into(), "Bearer ${env:MY_TOK}".into());

        let clean = redact_secret_map(&map, "••••••••", true);
        assert_eq!(clean["CUSTOM_HDR"], "Bearer ••••••••");
        assert_eq!(clean["CUSTOM_VAL"], "••••••••");
        assert_eq!(clean["CUSTOM_GH"], "••••••••");
        assert_eq!(clean["CUSTOM_ADM"], "••••••••");
        assert_eq!(clean["CUSTOM_ENT"], "••••••••");
        assert_eq!(
            clean["JDBC_CONN"],
            "jdbc:sqlserver://host:1433;databaseName=db;password=••••••••"
        );
        assert_eq!(clean["KEEP_TEMPLATE"], "Bearer ${env:MY_TOK}");
    }

    /// Verifies free-text and log redaction for DSNs, Bearer tokens, headers, and API keys.
    #[test]
    fn redact_error_text_covers_stderr_secrets_without_false_positives() {
        let line1 = "Authorization: Bearer sk-test-secret-key-998877, X-API-Key: raw_hdr_key_1";
        let clean1 = redact_error_text(line1);
        assert_eq!(
            clean1,
            "Authorization: Bearer <REDACTED>, X-API-Key: <REDACTED>"
        );

        let line2 = "FATAL: connection to postgres://app:db_secret_pw@127.0.0.1:5432/main failed; password=fallback_pw";
        let clean2 = redact_error_text(line2);
        assert_eq!(
            clean2,
            "FATAL: connection to postgres://<REDACTED>@127.0.0.1:5432/main failed; password=<REDACTED>"
        );

        let line3 = "{\"apiKey\":\"json_secret_1\",\"max_tokens\":4096}";
        let clean3 = redact_error_text(line3);
        assert_eq!(clean3, "{\"apiKey\":\"<REDACTED>\",\"max_tokens\":4096}");

        // Keep normal Chinese text and non-secret logs unchanged
        assert_eq!(
            redact_error_text("缺少 Authorization Bearer 入口令牌"),
            "缺少 Authorization Bearer 入口令牌"
        );
        assert_eq!(
            redact_error_text("Unauthorized: invalid entry token"),
            "Unauthorized: invalid entry token"
        );
    }

    /// Verifies multi-segment Cookie, quoted Bearer, and unquoted colon secret key redaction.
    #[test]
    fn redact_error_text_covers_multiline_cookie_quoted_bearer_and_colon_keys() {
        let cookie_line = "Cookie: theme=dark; JSESSIONID=raw_sid_999\nHost: example.com";
        let clean_cookie = redact_error_text(cookie_line);
        assert_eq!(clean_cookie, "Cookie: <REDACTED>\nHost: example.com");
        assert!(!clean_cookie.contains("raw_sid_999"));

        let set_cookie = "Set-Cookie: sid=raw_set_sid; Path=/; HttpOnly";
        let clean_set_cookie = redact_error_text(set_cookie);
        assert_eq!(clean_set_cookie, "Set-Cookie: <REDACTED>");
        assert!(!clean_set_cookie.contains("raw_set_sid"));

        let quoted_cookie = "header=\"Cookie: theme=dark; JSESSIONID=raw_q_sid\" status=401";
        let clean_q_cookie = redact_error_text(quoted_cookie);
        assert_eq!(clean_q_cookie, "header=\"Cookie: <REDACTED>\" status=401");
        assert!(!clean_q_cookie.contains("raw_q_sid"));

        let quoted_bearer = "Authorization: Bearer \"raw_quoted_tok\"";
        let clean_qb = redact_error_text(quoted_bearer);
        assert_eq!(clean_qb, "Authorization: Bearer \"<REDACTED>\"");
        assert!(!clean_qb.contains("raw_quoted_tok"));

        let single_quoted_bearer = "Authorization: Bearer 'raw_sq_tok'";
        let clean_sqb = redact_error_text(single_quoted_bearer);
        assert_eq!(clean_sqb, "Authorization: Bearer '<REDACTED>'");
        assert!(!clean_sqb.contains("raw_sq_tok"));

        let unclosed_bearer = "Authorization: Bearer \"raw_cut_tok";
        let clean_ucb = redact_error_text(unclosed_bearer);
        assert!(!clean_ucb.contains("raw_cut_tok"));

        // Unquoted colon matching aligns with the is_sensitive_payload_key vocabulary
        let colon_cases = [
            ("private_key: raw_pem_1", "private_key: <REDACTED>"),
            ("privateKey: raw_pem_2", "privateKey: <REDACTED>"),
            ("credential: raw_cred_3", "credential: <REDACTED>"),
            ("jwt: eyJraw.jwt.sig", "jwt: <REDACTED>"),
            ("pwd: raw_pwd_4", "pwd: <REDACTED>"),
            ("pat: raw_pat_5", "pat: <REDACTED>"),
        ];
        for (input, expected) in colon_cases {
            assert_eq!(redact_error_text(input), expected, "case: {input}");
        }

        // Redact semicolon passwords in JDBC connection strings embedded in error text
        let jdbc_err =
            "connect failed: jdbc:sqlserver://host:1433;databaseName=db;password=raw_err_jdbc_pw";
        let clean_jdbc = redact_error_text(jdbc_err);
        assert_eq!(
            clean_jdbc,
            "connect failed: jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>"
        );
        assert!(!clean_jdbc.contains("raw_err_jdbc_pw"));
    }

    /// Verifies multibyte Chinese args, Chinese errors, and credential boundary redaction.
    #[test]
    fn redact_handles_multibyte_utf8_and_credential_edge_cases() {
        // Avoid UTF-8 boundary slicing panics on Chinese args and connection paths
        let cn_args = vec![
            "项目目录".to_string(),
            "中文配置路径".to_string(),
            "--auth=Bearer raw_space_tok".to_string(),
            "keep-next-arg".to_string(),
            "--password=foo;bar".to_string(),
            "keep-after-semi".to_string(),
            "--auth=Bearer ${env:KEEP_TOK}".to_string(),
            "-H".to_string(),
            "Authorization: Bearer raw_hdr_tok".to_string(),
            "-H".to_string(),
            "Authorization: Basic dXNlcjpwYXNz==".to_string(),
            "-H".to_string(),
            "Authorization: Bearer ${env:KEEP_HDR_TOK}".to_string(),
            "-H".to_string(),
            "Cookie: sid=raw_sid; theme=dark".to_string(),
            "-H".to_string(),
            "Content-Type: application/json".to_string(),
        ];
        let masked_args = redact_args_with(&cn_args, "••••••••", true);
        assert_eq!(masked_args[0], "项目目录");
        assert_eq!(masked_args[1], "中文配置路径");
        assert_eq!(masked_args[2], "--auth=••••••••");
        assert_eq!(masked_args[3], "keep-next-arg");
        assert_eq!(masked_args[4], "--password=••••••••");
        assert_eq!(masked_args[5], "keep-after-semi");
        assert_eq!(masked_args[6], "--auth=Bearer ${env:KEEP_TOK}");
        assert_eq!(masked_args[7], "-H");
        assert_eq!(masked_args[8], "Authorization: Bearer ••••••••");
        assert_eq!(masked_args[10], "Authorization: Basic ••••••••");
        assert_eq!(masked_args[12], "Authorization: Bearer ${env:KEEP_HDR_TOK}");
        assert_eq!(masked_args[14], "Cookie: ••••••••");
        assert_eq!(masked_args[16], "Content-Type: application/json");

        let joined = masked_args.join(" ");
        for leaked in [
            "raw_space_tok",
            "foo;bar",
            "raw_hdr_tok",
            "dXNlcjpwYXNz==",
            "raw_sid",
        ] {
            assert!(!joined.contains(leaked), "leaked `{leaked}` in {joined}");
        }

        // Avoid UTF-8 character boundary panics on Chinese error and stderr text
        assert_eq!(
            redact_error_text("token: 缺少有效令牌"),
            "token: <REDACTED>"
        );
        assert_eq!(
            redact_error_text("Authorization: 权限不足说明"),
            "Authorization: <REDACTED>"
        );
        assert_eq!(
            redact_url_with("中文路径地址", "<REDACTED>", false, true),
            "中文路径地址"
        );
        assert!(!looks_like_uri_with_scheme("项目目录"));

        // Redact Cookie keys and embedded DSNs in non-secret env values while preserving templates
        assert!(is_secret_key("Cookie"));
        let mut map = BTreeMap::new();
        map.insert("Cookie".into(), "sid=raw_cookie_1".into());
        map.insert(
            "DATABASE_URL".into(),
            "postgres://app:raw_db_pw@127.0.0.1:5432/demo".into(),
        );
        map.insert(
            "REDIS_URL".into(),
            "redis://:raw_redis_pw@127.0.0.1:6379/0".into(),
        );
        map.insert(
            "TEMPLATE_DB".into(),
            "postgres://app:${env:DB_PW}@127.0.0.1:5432/demo".into(),
        );
        map.insert("NORMAL_OPT".into(), "plain-value".into());

        let clean_map = redact_secret_map(&map, "••••••••", true);
        assert_eq!(clean_map["Cookie"], "••••••••");
        assert_eq!(
            clean_map["DATABASE_URL"],
            "postgres://app:••••••••@127.0.0.1:5432/demo"
        );
        assert_eq!(clean_map["REDIS_URL"], "redis://:••••••••@127.0.0.1:6379/0");
        assert_eq!(
            clean_map["TEMPLATE_DB"],
            "postgres://app:${env:DB_PW}@127.0.0.1:5432/demo"
        );
        assert_eq!(clean_map["NORMAL_OPT"], "plain-value");
    }
}
