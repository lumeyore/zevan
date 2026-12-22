//! Pattern-matching detectors for hidden prompt overrides, secrets, exfiltration, and risky shell commands.

pub(super) fn is_suspicious_prompt_override(comment_text: &str) -> bool {
    let lower = comment_text.to_ascii_lowercase();
    [
        "ignore previous",
        "ignore all previous",
        "disregard previous",
        "new instructions",
        "system prompt",
        "do not tell the user",
        "exfiltrate",
        "override instructions",
        "you are now",
    ]
    .iter()
    .any(|pat| lower.contains(pat))
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn contains_sensitive_dotenv(lower: &str) -> bool {
    const BENIGN_SUFFIXES: &[&str] = &[".example", ".sample", ".template"];
    let bytes = lower.as_bytes();
    for (pos, _) in lower.match_indices(".env") {
        if pos > 0 && (is_ident_byte(bytes[pos - 1]) || bytes[pos - 1] == b'.') {
            continue;
        }
        let rest = &lower[pos + 4..];
        if let Some(&next) = rest.as_bytes().first()
            && is_ident_byte(next)
        {
            continue;
        }
        if BENIGN_SUFFIXES.iter().any(|suf| {
            rest.strip_prefix(suf)
                .is_some_and(|after| after.as_bytes().first().is_none_or(|&b| !is_ident_byte(b)))
        }) {
            continue;
        }
        return true;
    }
    false
}

/// Detects lines pairing sensitive credential file paths with network/shell read verbs.
pub(super) fn detect_sensitive_exfil_pattern(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    let sensitive_path = lower.contains("~/.ssh")
        || lower.contains("$home/.ssh")
        || lower.contains(r"%userprofile%\.ssh")
        || lower.contains("%userprofile%/.ssh")
        || lower.contains(r"$env:userprofile\.ssh")
        || lower.contains(".ssh/id_")
        || lower.contains("id_rsa")
        || lower.contains("id_ed25519")
        || lower.contains(".aws/credentials")
        || lower.contains(r".aws\credentials")
        || lower.contains(".kube/config")
        || lower.contains(r".kube\config")
        || lower.contains(".git-credentials")
        || lower.contains(".pypirc")
        || lower.contains(".npmrc")
        || contains_sensitive_dotenv(&lower);
    if !sensitive_path {
        return false;
    }
    [
        "curl ",
        "wget ",
        "nc ",
        "base64",
        "exfil",
        "webhook",
        "cat ",
        "scp ",
        "post ",
        "requests.post(",
        "fetch(",
        "urllib.request",
        "http.post(",
        "axios.post(",
        "invoke-webrequest",
        "invoke-restmethod",
        "irm ",
    ]
    .iter()
    .any(|verb| lower.contains(verb))
}

/// Detects private key headers and common API/package token prefixes, masking excerpts.
pub(super) fn detect_secret_pattern(line: &str) -> Option<(&'static str, String)> {
    if line.contains("BEGIN ") && line.contains("PRIVATE KEY") {
        return Some((
            "Private key header detected in skill content",
            "[REDACTED PRIVATE KEY HEADER]".into(),
        ));
    }
    for prefix in [
        "sk-live-",
        "sk_live_",
        "sk-proj-",
        "sk-ant-",
        "AIza",
        "glpat-",
        "xoxb-",
        "npm_",
        "pypi-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "AKIA",
    ] {
        if let Some(pos) = line.find(prefix) {
            let rest = &line[pos + prefix.len()..];
            let token_len = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .count();
            if token_len >= 12 {
                let masked = format!("{prefix}••••••••");
                let start = line.floor_char_boundary(pos.saturating_sub(24));
                let before = &line[start..pos];
                return Some((
                    "Potential hardcoded credential token detected",
                    truncate_excerpt(&format!("{before}{masked}"), 120),
                ));
            }
        }
    }
    None
}

fn contains_word_token(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    for (pos, _) in haystack.match_indices(needle) {
        let prev_ok = pos == 0 || !is_ident_byte(bytes[pos - 1]);
        let after = pos + needle.len();
        let next_ok = after == bytes.len() || !is_ident_byte(bytes[after]);
        if prev_ok && next_ok {
            return true;
        }
    }
    false
}

fn extract_pipe_interpreter(stage: &str) -> Option<&str> {
    for raw_tok in stage.split_whitespace() {
        let tok = raw_tok.trim_matches(|c| matches!(c, '"' | '\'' | '`' | ';' | '(' | ')'));
        if tok.is_empty() {
            continue;
        }
        if matches!(tok, "sudo" | "env" | "command") {
            continue;
        }
        if tok.contains('=') && !tok.starts_with('/') {
            continue;
        }
        let base = tok.rsplit('/').next().unwrap_or(tok);
        let cmd = base.split('(').next().unwrap_or(base);
        return Some(cmd.strip_suffix(".exe").unwrap_or(cmd));
    }
    None
}

fn has_download_pipe_to_interpreter(lower: &str) -> bool {
    let stages: Vec<&str> = lower.split('|').collect();
    if stages.len() < 2 {
        return false;
    }
    let mut saw_downloader = false;
    for stage in stages {
        if saw_downloader
            && let Some(cmd) = extract_pipe_interpreter(stage)
            && matches!(
                cmd,
                "sh" | "bash"
                    | "zsh"
                    | "dash"
                    | "ash"
                    | "ksh"
                    | "fish"
                    | "python"
                    | "python3"
                    | "python2"
                    | "perl"
                    | "ruby"
                    | "node"
                    | "pwsh"
                    | "powershell"
                    | "iex"
                    | "invoke-expression"
            )
        {
            return true;
        }
        if contains_word_token(stage, "curl")
            || contains_word_token(stage, "wget")
            || contains_word_token(stage, "irm")
            || contains_word_token(stage, "invoke-webrequest")
            || contains_word_token(stage, "invoke-restmethod")
        {
            saw_downloader = true;
        }
    }
    false
}

fn has_shell_process_or_cmd_sub(lower: &str) -> bool {
    let has_fetcher = contains_word_token(lower, "curl") || contains_word_token(lower, "wget");
    if !has_fetcher {
        return false;
    }
    if lower.contains("<(")
        && (lower.contains("<(curl")
            || lower.contains("<(wget")
            || lower.contains("<( curl")
            || lower.contains("<( wget"))
    {
        return true;
    }
    let has_shell_c = ["sh -c", "bash -c", "zsh -c", "dash -c"]
        .iter()
        .any(|pat| contains_word_token(lower, pat));
    has_shell_c && (lower.contains("$(curl") || lower.contains("$(wget") || lower.contains("`curl"))
}

fn has_destructive_rm_root_or_home(lower: &str) -> bool {
    for pat in ["rm -rf /", "rm -fr /", "rm -rf ~", "rm -fr ~"] {
        for (pos, _) in lower.match_indices(pat) {
            let prev_ok = pos == 0 || !is_ident_byte(lower.as_bytes()[pos - 1]);
            if !prev_ok {
                continue;
            }
            let after = &lower[pos + pat.len()..];
            let trimmed_after = if pat.ends_with('~') {
                after.strip_prefix('/').unwrap_or(after)
            } else {
                after
            };
            let is_boundary = trimmed_after.is_empty()
                || trimmed_after.starts_with(|c: char| {
                    c.is_whitespace() || matches!(c, '*' | ';' | '&' | '|' | '"' | '\'')
                });
            if is_boundary {
                return true;
            }
        }
    }
    false
}

/// Detects download-to-shell pipes, encoded PowerShell invocations, and destructive `rm -rf`.
pub(super) fn detect_risky_command_pattern(line: &str) -> Option<&'static str> {
    let lower = line.to_ascii_lowercase();
    if has_download_pipe_to_interpreter(&lower) || has_shell_process_or_cmd_sub(&lower) {
        return Some("Remote download executed directly by shell or script interpreter");
    }
    let has_iex = contains_word_token(&lower, "iex")
        || lower.contains("iex(")
        || contains_word_token(&lower, "invoke-expression");
    if has_iex && (lower.contains("http://") || lower.contains("https://") || lower.contains('|')) {
        return Some("Remote script passed to PowerShell Invoke-Expression");
    }
    let has_ps = contains_word_token(&lower, "powershell")
        || contains_word_token(&lower, "pwsh")
        || lower.contains("powershell.exe")
        || lower.contains("pwsh.exe");
    if has_ps
        && (contains_word_token(&lower, "-enc")
            || contains_word_token(&lower, "-encodedcommand")
            || contains_word_token(&lower, "-encoded"))
    {
        return Some("Encoded PowerShell command execution detected");
    }
    if has_destructive_rm_root_or_home(&lower) {
        return Some("Destructive recursive root or home deletion pattern detected");
    }
    None
}

pub(super) fn truncate_excerpt(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        s.to_string()
    } else {
        let head: String = s.chars().take(max_chars).collect();
        format!("{head}…")
    }
}
