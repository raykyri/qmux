//! Streaming controls from a live local PTY. The framer belongs to one reader.
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const STATUS_REPLY: &[u8] =
    b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct StatusRecord {
    pub(crate) id: String,
    pub(crate) state: String,
    pub(crate) kind: Option<String>,
    pub(crate) progress: Option<u8>,
    pub(crate) app: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) msg: Option<String>,
}

pub(crate) enum StatusAction {
    Set(StatusRecord),
    Clear(String),
    Prompt,
    Reset,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusSnapshot {
    pub(crate) records: Vec<StatusRecord>,
    pub(crate) root_revision: u64,
}

// Unique across replacement PTYs, even when they reuse the same pane ID.
static NEXT_ROOT_REVISION: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(crate) struct StatusStore {
    root_revision: u64,
    // Oldest first. Replacing a record always moves it to the tail.
    entries: Vec<StatusRecord>,
}

impl StatusStore {
    pub(crate) fn apply(&mut self, action: StatusAction) -> bool {
        let before = self.entries.len();
        match action {
            StatusAction::Set(record) => {
                // Readers may see only the final state of a burst. A clear or
                // transition followed by an identical prompt is a new request.
                if record.id.is_empty()
                    && self.entries.iter().find(|r| r.id.is_empty()) != Some(&record)
                {
                    self.root_revision = NEXT_ROOT_REVISION.fetch_add(1, Ordering::Relaxed);
                }
                self.entries.retain(|r| r.id != record.id);
                if self.entries.len() == 256 {
                    self.entries.remove(0);
                }
                self.entries.push(record);
                return true;
            }
            StatusAction::Clear(id) => self.entries.retain(|r| {
                !id.is_empty()
                    && r.id != id
                    && !r
                        .id
                        .strip_prefix(&id)
                        .is_some_and(|tail| tail.starts_with('/'))
            }),
            StatusAction::Reset => self.entries.clear(),
            StatusAction::Prompt => self
                .entries
                .retain(|r| !matches!(r.state.as_str(), "working" | "blocked")),
        }
        self.entries.len() != before
    }

    pub(crate) fn blocked(&self) -> bool {
        self.entries
            .iter()
            .any(|r| r.id.is_empty() && r.state == "blocked")
    }

    pub(crate) fn snapshot(&self) -> StatusSnapshot {
        StatusSnapshot {
            records: self.records(),
            root_revision: self.root_revision,
        }
    }

    pub(crate) fn records(&self) -> Vec<StatusRecord> {
        let apps: HashMap<_, _> = self
            .entries
            .iter()
            .filter_map(|r| Some((r.id.as_str(), r.app.as_ref()?)))
            .collect();
        let mut records = self.entries.clone();
        for record in &mut records {
            let mut id = record.id.as_str();
            while record.app.is_none() && !id.is_empty() {
                id = id.rsplit_once('/').map_or("", |(parent, _)| parent);
                record.app = apps.get(id).cloned().cloned();
            }
        }
        records
    }
}

fn segment(s: &str) -> bool {
    (1..=32).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.+-".contains(&b))
}

fn decoded_text(s: &str, limit: usize) -> Option<String> {
    if s.len() > limit.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD
        .decode(s)
        .or_else(|_| STANDARD_NO_PAD.decode(s))
        .ok()?;
    if bytes.len() > limit {
        return None;
    }
    let text = String::from_utf8(bytes).ok()?;
    (!text.chars().any(char::is_control)).then_some(text)
}

fn parse_status(bytes: &[u8]) -> Option<StatusAction> {
    let mut id = String::new();
    let mut record = StatusRecord {
        id: String::new(),
        state: String::new(),
        kind: None,
        progress: None,
        app: None,
        title: None,
        msg: None,
    };
    for pair in bytes.split(|&b| b == b':') {
        let Some(eq) = pair.iter().position(|&b| b == b'=') else {
            continue;
        };
        let key = pair[..eq].trim_ascii();
        let val = pair[eq + 1..].trim_ascii();
        if key.len() > 16 {
            return None;
        }
        if key == b"id" {
            let s = std::str::from_utf8(val).ok()?;
            if s.len() > 128 || s.split('/').count() > 8 || !s.split('/').all(segment) {
                return None;
            }
            id = s.into();
            continue;
        }
        if matches!(key, b"title" | b"msg") {
            let s = std::str::from_utf8(val).ok()?;
            if key == b"title" {
                record.title = Some(decoded_text(s, 192)?);
            } else {
                record.msg = Some(decoded_text(s, 2048)?);
            }
            continue;
        }
        if key == b"app" && val.len() > 32 {
            return None;
        }
        if !val
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(b))
        {
            continue;
        }
        let s = std::str::from_utf8(val).ok()?;
        match key {
            b"state" => record.state = s.into(),
            b"kind" => {
                record.kind = matches!(s, "permission" | "question" | "auth").then(|| s.into())
            }
            b"app" => record.app = segment(s).then(|| s.into()),
            b"progress" => {
                record.progress = s
                    .bytes()
                    .all(|b| b.is_ascii_digit())
                    .then(|| s.parse::<u8>().ok())
                    .flatten()
                    .filter(|n| *n <= 100)
            }
            _ => (),
        }
    }
    match record.state.as_str() {
        "clear" => return Some(StatusAction::Clear(id)),
        "idle" | "working" | "blocked" | "done" | "error" => (),
        _ => return None,
    }
    if record.state != "blocked" {
        record.kind = None;
    }
    if !matches!(record.state.as_str(), "blocked" | "working") {
        record.progress = None;
    }
    record.id = id;
    Some(StatusAction::Set(record))
}

pub(super) enum Event<'a> {
    Status(StatusAction),
    Probe,
    Resume(&'a [u8]),
}

#[derive(Default)]
enum Mode {
    #[default]
    Ground,
    Escape,
    Prefix,
    Body,
    Opaque {
        bel: bool,
        escaped: bool,
    },
}

#[derive(Default)]
pub(super) struct Framer {
    mode: Mode,
    buf: Vec<u8>,
    escaped: bool,
    overflow: bool,
}

impl Framer {
    pub(super) fn feed<'a>(
        &mut self,
        bytes: &'a [u8],
        mut event: impl FnMut(Event<'_>),
    ) -> std::borrow::Cow<'a, [u8]> {
        if matches!(self.mode, Mode::Ground) && !bytes.contains(&27) {
            return std::borrow::Cow::Borrowed(bytes);
        }
        let mut out = Vec::with_capacity(bytes.len());
        for &b in bytes {
            match &mut self.mode {
                Mode::Ground if b == 27 => self.mode = Mode::Escape,
                Mode::Ground => out.push(b),
                Mode::Escape if b == b']' => {
                    self.buf.clear();
                    self.mode = Mode::Prefix;
                }
                Mode::Escape => {
                    out.push(27);
                    if b == 27 {
                        continue;
                    }
                    out.push(b);
                    if b == b'c' {
                        event(Event::Status(StatusAction::Reset));
                    }
                    self.mode = if matches!(b, b'P' | b'X' | b'^' | b'_') {
                        Mode::Opaque {
                            bel: false,
                            escaped: false,
                        }
                    } else {
                        Mode::Ground
                    };
                }
                Mode::Prefix => {
                    self.buf.push(b);
                    if [b"7501;".as_slice(), b"7577;", b"133;A"]
                        .iter()
                        .any(|p| p.starts_with(&self.buf))
                    {
                        if self.buf.len() == 5 {
                            self.escaped = false;
                            self.overflow = false;
                            self.mode = Mode::Body;
                        }
                    } else {
                        out.extend_from_slice(b"\x1b]");
                        out.extend_from_slice(&self.buf);
                        self.mode = if matches!(b, 7 | 24 | 26) {
                            Mode::Ground
                        } else {
                            Mode::Opaque {
                                bel: true,
                                escaped: b == 27,
                            }
                        };
                    }
                }
                Mode::Opaque { bel, escaped } => {
                    out.push(b);
                    if (*bel && b == 7) || (*escaped && b == b'\\') || matches!(b, 24 | 26) {
                        self.mode = Mode::Ground;
                    } else {
                        *escaped = b == 27;
                    }
                }
                Mode::Body => {
                    let prompt = self.buf.starts_with(b"133;");
                    let resume = self.buf.starts_with(b"7577;");
                    // The status limit counts the entire sequence. Resume
                    // validates up to 16 KiB of body plus its framing bytes.
                    let limit = if resume { 16384 + 5 + 2 + 2 } else { 4096 };
                    if prompt {
                        if self.buf.len() == 5 && !self.escaped {
                            out.extend_from_slice(b"\x1b]");
                            out.extend_from_slice(&self.buf);
                        }
                        out.push(b);
                    }
                    let end = b == 7 || (self.escaped && b == b'\\');
                    if matches!(b, 24 | 26) {
                        self.mode = Mode::Ground;
                        continue;
                    }
                    if end {
                        if self.escaped && b == b'\\' && !self.overflow {
                            self.buf.pop();
                        }
                        if !self.overflow
                            && self.buf.len() + 2 + if b == 7 { 1 } else { 2 } <= limit
                        {
                            let body = &self.buf[5..];
                            if prompt {
                                if body.is_empty() || body.starts_with(b";") {
                                    event(Event::Status(StatusAction::Prompt));
                                }
                            } else if resume {
                                if body.len() <= 16384 {
                                    event(Event::Resume(body));
                                }
                            } else if body == b"?" {
                                event(Event::Probe);
                            } else if let Some(action) = parse_status(body) {
                                event(Event::Status(action));
                            }
                        }
                        self.mode = Mode::Ground;
                    } else {
                        if self.buf.len() < limit {
                            self.buf.push(b);
                        } else {
                            self.overflow = true;
                        }
                        self.escaped = b == 27;
                    }
                }
            }
        }
        std::borrow::Cow::Owned(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_revision_tracks_transitions_even_between_snapshots() {
        let mut store = StatusStore::default();
        let permission = || parse_status(b"state=blocked:kind=permission").unwrap();
        store.apply(permission());
        let first = store.snapshot().root_revision;
        store.apply(parse_status(b"id=child:state=working").unwrap());
        store.apply(permission());
        assert_eq!(store.snapshot().root_revision, first);

        store.apply(parse_status(b"state=working").unwrap());
        store.apply(permission());
        let second = store.snapshot().root_revision;
        assert_ne!(second, first);
        store.apply(StatusAction::Clear(String::new()));
        store.apply(permission());
        assert_ne!(store.snapshot().root_revision, second);

        let mut replacement = StatusStore::default();
        replacement.apply(permission());
        assert_ne!(replacement.snapshot().root_revision, first);
    }

    #[test]
    fn split_frames_preserve_renderer_bytes_and_opaque_strings() {
        let opaque = b"\x1bPtmux;\x1b\x1b]7501;?\x07\x1b\\";
        let input = [
            b"x\x1b]7501;?\x1b\\\x1b[c".as_slice(),
            opaque,
            b"\x1b]133;A;cl=m\x07\x1bc\x1b]7577;example\x07",
        ]
        .concat();
        for split in 0..=input.len() {
            let mut framer = Framer::default();
            let mut calls = Vec::new();
            let mut output = Vec::new();
            for chunk in [&input[..split], &input[split..]] {
                output.extend_from_slice(&framer.feed(chunk, |ev| {
                    calls.push(match ev {
                        Event::Probe => "probe",
                        Event::Status(StatusAction::Reset) => "reset",
                        Event::Status(StatusAction::Prompt) => "prompt",
                        Event::Resume(b"example") => "resume",
                        _ => panic!("unexpected frame"),
                    })
                }));
            }
            assert_eq!(calls, ["probe", "prompt", "reset", "resume"]);
            assert_eq!(
                output,
                [b"x\x1b[c".as_slice(), opaque, b"\x1b]133;A;cl=m\x07\x1bc"].concat()
            );
        }
    }

    #[test]
    fn feature_reply_is_queued_before_following_device_attributes() {
        let bytes = b"\x1b]7501;?\x07\x1b[c";
        for split in 0..=bytes.len() {
            let mut framer = Framer::default();
            let mut replies = Vec::new();
            let mut rendered = Vec::new();
            for chunk in [&bytes[..split], &bytes[split..]] {
                let visible = framer.feed(chunk, |event| {
                    assert!(matches!(event, Event::Probe));
                    replies.push(STATUS_REPLY);
                });
                rendered.extend_from_slice(&visible);
                if rendered.ends_with(b"\x1b[c") {
                    assert_eq!(replies, [STATUS_REPLY]);
                }
            }
            assert_eq!(rendered, b"\x1b[c");
        }
    }

    // Captured from Claude Code 2.1.339 --debug at its workspace trust prompt.
    // Debug capability fragment: programStatus=yes (probe: OSC 7501 reply)
    #[test]
    fn claude_2_1_339_negotiates_then_reports_the_trust_prompt() {
        let transcript = b"\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c\x1b]7501;state=blocked:app=claude-code:kind=permission:msg=dHJ1c3QgdGhpcyBmb2xkZXI=\x07";
        let mut store = StatusStore::default();
        let mut probes = 0;
        let mut framer = Framer::default();
        let visible = framer.feed(transcript, |event| match event {
            Event::Probe => probes += 1,
            Event::Status(action) => {
                store.apply(action);
            }
            Event::Resume(_) => panic!("unexpected resume report"),
        });
        assert_eq!(probes, 1);
        assert_eq!(&*visible, b"\x1b[>0q\x1b[?u\x1b[c");
        assert!(store.blocked());
        let records = store.records();
        assert_eq!(records[0].app.as_deref(), Some("claude-code"));
        assert_eq!(records[0].kind.as_deref(), Some("permission"));
        assert_eq!(records[0].msg.as_deref(), Some("trust this folder"));
    }

    #[test]
    fn status_limits_and_text_validation_are_atomic() {
        for invalid in [
            "state=clear:id=bad!",
            "state=clear:id=",
            "state=idle:msg=YQpi",
            "state=idle:title=invalid!",
            "state=idle:id=1/2/3/4/5/6/7/8/9",
            "state=working:abcdefghijklmnopq=1",
        ] {
            assert!(parse_status(invalid.as_bytes()).is_none(), "{invalid}");
        }
        let mut store = StatusStore::default();
        store.apply(
            parse_status(b"bad:state=done:state=blocked:kind=auth:progress=7:title=SGk").unwrap(),
        );
        let records = store.records();
        assert!(store.blocked());
        assert_eq!(records[0].title.as_deref(), Some("Hi"));
        assert_eq!(records[0].progress, Some(7));
    }

    #[test]
    fn resume_frame_budget_is_independent_of_status_and_recovers_after_overflow() {
        for terminator in [b"\x07".as_slice(), b"\x1b\\"] {
            let mut bytes = Vec::new();
            for len in [16385, 16384, 4100] {
                bytes.extend_from_slice(b"\x1b]7577;");
                bytes.resize(bytes.len() + len, b'x');
                bytes.extend_from_slice(terminator);
            }
            let mut lengths = Vec::new();
            let mut framer = Framer::default();
            for chunk in bytes.chunks(321) {
                assert!(
                    framer
                        .feed(chunk, |event| match event {
                            Event::Resume(body) => lengths.push(body.len()),
                            _ => panic!("unexpected event"),
                        })
                        .is_empty()
                );
            }
            assert_eq!(lengths, [16384, 4100]);
        }
    }

    #[test]
    fn oversized_report_is_consumed_until_terminator() {
        let mut framer = Framer::default();
        let mut bytes = b"\x1b]7501;state=done:x=".to_vec();
        bytes.resize(5000, b'x');
        bytes.extend_from_slice(b"\x07visible");
        let output = framer.feed(&bytes, |_| panic!("oversized frame dispatched"));
        assert_eq!(&*output, b"visible");
    }
}
