use super::*;

// The UI/state retain at most 200 parsed turns. Keep substantially more raw records
// for branch/rollback resolution, but never retain or read an unbounded transcript.
pub(super) const TRANSCRIPT_TAIL_LINE_LIMIT: usize = 20_000;
pub(super) const TRANSCRIPT_TAIL_BYTE_LIMIT: u64 = 16 * 1024 * 1024;
const BOUNDARY_BYTES: usize = 128;

/// Devin `--export` (and Devin's native transcripts) are pretty-printed ATIF
/// JSON objects rewritten as a whole file after each turn, not JSONL. The tailer
/// must reread from byte 0 and the parser must see the opening `{`.
pub(super) fn transcript_is_whole_json_document(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("json")
}

/// Returns the newline-terminated lines of a transcript snapshot, holding back
/// any trailing bytes after the final '\n'. A transcript record is one JSON
/// object per line ending in '\n', so content past the last newline is a record
/// still being written: parsing it would either be dropped as invalid JSON or,
/// once it completes, differ from the stored partial line and churn a full
/// timeline reset. Deferring it until its newline lands keeps the tail purely
/// append-driven.
pub(super) fn complete_lines(raw: &str) -> Vec<String> {
    let complete = raw.rfind('\n').map_or("", |idx| &raw[..=idx]);
    complete.lines().map(ToString::to_string).collect()
}

/// The entire JSON document as a single record. Pretty-printed ATIF files from
/// Devin do not end in a newline, so JSONL `complete_lines` would drop the
/// closing brace.
pub(super) fn whole_json_document_lines(data: String) -> Vec<String> {
    if data.is_empty() {
        Vec::new()
    } else {
        vec![data]
    }
}

/// Result of an incremental transcript read.
#[derive(Default)]
pub(super) struct TranscriptRead {
    /// File content from the read offset, or the whole file when `reset` is set.
    pub(super) data: String,
    /// Raw file bytes covered by `data`: the byte length of the newline-terminated
    /// prefix that was read. The tail offset must advance by this, not by
    /// `data.len()` — `from_utf8_lossy` can make `data` *longer* than the bytes read
    /// when a complete line contains an invalid byte (each becomes a 3-byte U+FFFD),
    /// and measuring the decoded string would overshoot the real file position and
    /// wedge the tail into a perpetual reset.
    pub(super) consumed_bytes: u64,
    /// Absolute line index of the first returned record. Nonzero when an initial
    /// read/reset keeps only the bounded tail of a large file.
    pub(super) start_line_index: usize,
    /// The file is now shorter than the requested offset (truncated or rewritten),
    /// so `data` holds the whole file and the caller must rebuild rather than append.
    pub(super) reset: bool,
}

impl TranscriptRead {
    pub(super) fn into_lines(self, whole_document: bool) -> Vec<String> {
        if whole_document {
            whole_json_document_lines(self.data)
        } else {
            complete_lines(&self.data)
        }
    }
}

pub(super) fn read_transcript_from(path: &Path, offset: u64) -> std::io::Result<TranscriptRead> {
    TranscriptReader::default().poll(path, offset)
}

/// Keep the last successful version, including any unfinished record. An idle
/// poll need not read that record again, even if it spans megabytes.
#[derive(Default)]
pub(super) struct TranscriptReader {
    previous: Option<fs::Metadata>,
    boundary: Vec<u8>,
}

impl TranscriptReader {
    pub(super) fn poll(&mut self, path: &Path, offset: u64) -> std::io::Result<TranscriptRead> {
        let mut file = fs::File::open(path)?;
        let current = file.metadata()?;
        let len = current.len();
        let mut replaced = false;
        if let Some(previous) = &self.previous {
            replaced = (previous.dev(), previous.ino()) != (current.dev(), current.ino());
            if !replaced && previous.len() == len {
                if previous.modified()? == current.modified()? {
                    return Ok(TranscriptRead::default());
                }
                // A change to a partial record can still be an ordinary append.
                replaced = len == offset;
            }
        }

        let whole = transcript_is_whole_json_document(path);
        let start = if replaced { 0 } else { offset };
        let mut snapshot = if whole {
            read_whole_json_document(file, len, start)?
        } else {
            read_jsonl(&mut file, len, start, &self.boundary)?
        };
        snapshot.reset |= replaced;
        if !whole && (snapshot.reset || snapshot.consumed_bytes > 0) {
            // Compare a small overlap on growth: a truncate-and-refill can
            // preserve the old newline position while changing its contents.
            self.boundary.clear();
            let data = &snapshot.data;
            let start = data.ceil_char_boundary(data.len().saturating_sub(BOUNDARY_BYTES));
            let suffix = &data[start..];
            // Lossy decoding changes the byte representation; fall back to
            // checking just the newline when this overlap may be lossy.
            if suffix.len() as u64 <= snapshot.consumed_bytes && !suffix.contains('\u{fffd}') {
                self.boundary.extend_from_slice(suffix.as_bytes());
            }
        }
        self.previous = Some(current);
        Ok(snapshot)
    }
}

fn read_jsonl(
    file: &mut fs::File,
    len: u64,
    offset: u64,
    boundary: &[u8],
) -> std::io::Result<TranscriptRead> {
    if offset == 0
        || len < offset
        || len.saturating_sub(offset) > TRANSCRIPT_TAIL_BYTE_LIMIT
        || !matches_boundary(file, offset, boundary)?
    {
        let (data, consumed_bytes, start_line_index) = read_complete_tail_utf8(file)?;
        return Ok(TranscriptRead {
            data,
            consumed_bytes,
            start_line_index,
            reset: offset > 0,
        });
    }
    // matches_boundary leaves the file positioned at the first new byte.
    let (data, consumed_bytes) = read_complete_lines_utf8(file.take(len - offset))?;
    if data.bytes().filter(|byte| *byte == b'\n').count() > TRANSCRIPT_TAIL_LINE_LIMIT {
        let (data, consumed_bytes, start_line_index) = read_complete_tail_utf8(file)?;
        return Ok(TranscriptRead {
            data,
            consumed_bytes,
            start_line_index,
            reset: true,
        });
    }
    Ok(TranscriptRead {
        data,
        consumed_bytes,
        start_line_index: 0,
        reset: false,
    })
}

/// Reads a pretty-printed JSON transcript from the start. JSONL tail windows
/// would drop the opening `{` and make the document unparseable.
fn read_whole_json_document(
    file: fs::File,
    len: u64,
    offset: u64,
) -> std::io::Result<TranscriptRead> {
    if offset > 0 && len == offset {
        return Ok(TranscriptRead::default());
    }
    let mut bytes = Vec::with_capacity(len.min(TRANSCRIPT_TAIL_BYTE_LIMIT) as usize);
    file.take(len.min(TRANSCRIPT_TAIL_BYTE_LIMIT))
        .read_to_end(&mut bytes)?;
    Ok(TranscriptRead {
        data: decode_utf8(bytes),
        consumed_bytes: len,
        start_line_index: 0,
        reset: offset > 0,
    })
}

/// Scans with a fixed buffer, then reads only the newest complete records that fit
/// both tail limits. The scan is O(file size) on first bind/reset but its memory is
/// fixed; normal polling remains incremental through `read_complete_lines_utf8`.
fn read_complete_tail_utf8(file: &mut fs::File) -> std::io::Result<(String, u64, usize)> {
    file.seek(SeekFrom::Start(0))?;
    let mut newline_ends = VecDeque::with_capacity(TRANSCRIPT_TAIL_LINE_LIMIT + 1);
    let mut total_lines = 0usize;
    let mut complete_end = 0u64;
    let mut absolute = 0u64;
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        for (index, byte) in buffer[..read].iter().enumerate() {
            if *byte != b'\n' {
                continue;
            }
            let end = absolute + index as u64 + 1;
            complete_end = end;
            total_lines += 1;
            newline_ends.push_back(end);
            if newline_ends.len() > TRANSCRIPT_TAIL_LINE_LIMIT + 1 {
                newline_ends.pop_front();
            }
        }
        absolute += read as u64;
    }

    if complete_end == 0 {
        return Ok((String::new(), 0, 0));
    }

    let line_limited_start = if total_lines > TRANSCRIPT_TAIL_LINE_LIMIT {
        newline_ends.front().copied().unwrap_or(complete_end)
    } else {
        0
    };
    let minimum_byte_start = complete_end.saturating_sub(TRANSCRIPT_TAIL_BYTE_LIMIT);
    let byte_limited_start = if minimum_byte_start == 0 {
        0
    } else {
        newline_ends
            .iter()
            .copied()
            .find(|end| *end >= minimum_byte_start)
            .unwrap_or(complete_end)
    };
    let start = line_limited_start.max(byte_limited_start);
    let retained_lines = newline_ends.iter().filter(|end| **end > start).count();
    let start_line_index = total_lines.saturating_sub(retained_lines);

    file.seek(SeekFrom::Start(start))?;
    let mut bytes = vec![0; (complete_end - start) as usize];
    file.read_exact(&mut bytes)?;
    Ok((decode_utf8(bytes), complete_end, start_line_index))
}

fn matches_boundary(file: &mut fs::File, offset: u64, boundary: &[u8]) -> std::io::Result<bool> {
    let expected = if boundary.is_empty() { b"\n" } else { boundary };
    let mut buffer = [0; BOUNDARY_BYTES];
    let actual = &mut buffer[..expected.len()];
    file.seek(SeekFrom::Start(offset - expected.len() as u64))?;
    file.read_exact(actual)?;
    Ok(actual == expected)
}

fn decode_utf8(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes)
        .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
}

/// Reads from the file's current position to EOF and returns the longest prefix that
/// ends on a newline, decoded as UTF-8. A transcript is appended one JSON line at a
/// time, so the bytes after the final '\n' are an in-progress record that may end in
/// the middle of a multi-byte UTF-8 character. `read_to_string` would reject the whole
/// read as invalid UTF-8 — surfacing a spurious "Transcript unavailable" until the
/// character completes — so instead we cut at the last newline (the unterminated tail
/// is what `complete_lines` discards anyway). Returns the decoded prefix together with
/// its raw byte length (`cut`): a complete line can still hold an invalid byte mid-way,
/// which `from_utf8_lossy` expands to a 3-byte U+FFFD, so the decoded string's length is
/// not a reliable file offset — the caller must advance by the raw byte count.
fn read_complete_lines_utf8(mut file: impl Read) -> std::io::Result<(String, u64)> {
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let cut = bytes
        .iter()
        .rposition(|&byte| byte == b'\n')
        .map_or(0, |idx| idx + 1);
    bytes.truncate(cut);
    Ok((decode_utf8(bytes), cut as u64))
}
