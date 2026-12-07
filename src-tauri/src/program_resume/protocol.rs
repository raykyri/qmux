use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::PathBuf};

pub(super) enum Action {
    Set(Vec<String>, Option<PathBuf>),
    Clear,
    Reject,
}
pub(super) struct Report {
    pub pid: u32,
    pub time: u64,
    pub action: Action,
}

fn number(s: &str) -> Option<u64> {
    (!s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
        .then(|| s.parse().ok())
        .flatten()
}

fn decoded(value: &str) -> Option<String> {
    let bytes = STANDARD
        .decode(value)
        .or_else(|_| STANDARD_NO_PAD.decode(value))
        .ok()?;
    let s = String::from_utf8(bytes).ok()?;
    (!s.chars().any(char::is_control)).then_some(s)
}

fn action(body: &str) -> Option<Action> {
    let mut fields = HashMap::new();
    for pair in body.split(':') {
        let (k, v) = pair.split_once('=')?;
        if k.is_empty()
            || !k.bytes().all(|b| b.is_ascii_lowercase())
            || !v
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b))
            || k == "mac"
            || fields.insert(k, v).is_some()
        {
            return None;
        }
    }
    if fields.get("need").is_some_and(|v| {
        v.split(',').any(|k| {
            !matches!(
                k,
                "pid" | "time" | "mac" | "argv" | "clear" | "cwd" | "need"
            )
        })
    }) {
        return None;
    }
    let cwd = fields.get("cwd").map(|v| decoded(v).map(PathBuf::from));
    let cwd = match cwd {
        None => None,
        Some(Some(p)) if p.is_absolute() => Some(p),
        _ => return None,
    };
    match (fields.get("clear"), fields.get("argv")) {
        (Some(&"1"), None) => Some(Action::Clear),
        (None, Some(raw)) => {
            let argv: Vec<_> = raw.split(',').map(decoded).collect::<Option<_>>()?;
            let cmd = argv.first()?;
            if argv.len() > 256
                || cmd.is_empty()
                || (!cmd.starts_with('/') && (cmd.contains('/') || cmd.starts_with('-')))
            {
                return None;
            }
            Some(Action::Set(argv, cwd))
        }
        _ => None,
    }
}

pub(super) fn parse(raw: &[u8], token: &str, now: u64) -> Option<Report> {
    if raw.len() > 16384 || raw.len() < 69 {
        return None;
    }
    let (body, suffix) = raw.split_at(raw.len() - 69);
    let mac = suffix.strip_prefix(b":mac=")?;
    let digest = Sha256::new()
        .chain_update(body)
        .chain_update(b":")
        .chain_update(token.as_bytes())
        .finalize();
    let alphabet = b"0123456789abcdef";
    let mut diff = 0;
    for (byte, pair) in digest.iter().zip(mac.chunks_exact(2)) {
        diff |= pair[0] ^ alphabet[(byte >> 4) as usize];
        diff |= pair[1] ^ alphabet[(byte & 15) as usize];
    }
    if diff != 0 {
        return None;
    }
    // Obtain an unambiguous owner and checked timestamp before rejecting malformed fields.
    let mut pid = None;
    let mut time = None;
    for pair in body.split(|b| *b == b':') {
        if let Some(v) = pair.strip_prefix(b"pid=") {
            let id = u32::try_from(number(std::str::from_utf8(v).ok()?)?).ok()?;
            if id > i32::MAX as u32 || pid.replace(id).is_some_and(|prev| prev != id) {
                return None;
            }
        } else if let Some(v) = pair.strip_prefix(b"time=") {
            let t = number(std::str::from_utf8(v).ok()?)?;
            if now.abs_diff(t) > 60 || time.replace(t).is_some_and(|prev| prev != t) {
                return None;
            }
        }
    }
    Some(Report {
        pid: pid?,
        time: time?,
        action: std::str::from_utf8(body)
            .ok()
            .and_then(action)
            .unwrap_or(Action::Reject),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    const T: u64 = 1795543200;
    fn signed(fields: &str) -> Vec<u8> {
        let mac = Sha256::digest(format!("{fields}:abc"));
        format!("{fields}:mac={mac:x}").into_bytes()
    }
    #[test]
    fn recognizes_published_vector() {
        let report=parse(b"pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b","dummy-token-replace-me",T).unwrap();
        assert_eq!(report.pid, 74877);
        let Action::Set(argv, None) = report.action else {
            panic!("expected argv")
        };
        assert_eq!(
            argv,
            [
                "nvim",
                "-S",
                "/home/user/.local/state/nvim/sessions/8f2c1d.vim"
            ]
        );
    }
    #[test]
    fn verified_invalid_is_distinct_from_ignored() {
        let bad = signed("pid=1:time=1795543200:argv=bg:need=later");
        assert!(matches!(
            parse(&bad, "abc", T).unwrap().action,
            Action::Reject
        ));
        assert!(parse(&bad, "abc", T + 61).is_none());
        assert!(parse(&bad, "wrong", T).is_none());
        assert!(parse(&bad[..bad.len() - 1], "abc", T).is_none());
        let ok = signed("pid=1:time=1795543200:argv=bg,,YQ==:extra=whatever");
        assert!(
            matches!(parse(&ok,"abc",T).unwrap().action,Action::Set(args,None) if args==["n","","a"])
        );
    }
}
