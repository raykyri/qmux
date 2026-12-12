use super::*;

/// Characters of the first usable user message shown as a session preview.
pub(super) const PREVIEW_MAX_CHARS: usize = 90;
const PREVIEW_USER_MESSAGE_LOOKAHEAD_LIMIT: usize = 5;
// Session previews never need to parse an enormous tool-result record. Keep the
// picker memory bounded even when a transcript contains a single pathological line.
pub(super) const TRANSCRIPT_META_LINE_LIMIT: u64 = 1024 * 1024;

/// Reads a transcript's first usable user-message preview and total line count with
/// bounded memory — best-effort, so an unreadable file yields `(None, 0)`. Oversized
/// records still count as lines but are not parsed for previews.
pub(crate) fn read_transcript_meta(path: &Path) -> (Option<String>, usize) {
    let Ok(file) = fs::File::open(path) else {
        return (None, 0);
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut line_count = 0;
    let mut preview = None;
    let mut user_messages_seen = 0;
    loop {
        line.clear();
        let read = match reader
            .by_ref()
            .take(TRANSCRIPT_META_LINE_LIMIT + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(read) => read,
            Err(_) => break,
        };
        if read == 0 {
            break;
        }
        let complete = line.last() == Some(&b'\n');
        let oversized = !complete && line.len() as u64 > TRANSCRIPT_META_LINE_LIMIT;
        if oversized && discard_through_newline(&mut reader).is_err() {
            break;
        }
        line_count += 1;
        if oversized
            || preview.is_some()
            || user_messages_seen >= PREVIEW_USER_MESSAGE_LOOKAHEAD_LIMIT
        {
            continue;
        }
        let Ok(line) = std::str::from_utf8(&line) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("synthetic_reason").is_some() {
            continue;
        }
        let message = transcript_message_value(&value);
        let is_user = value.get("type").and_then(Value::as_str) == Some("user")
            || value.get("role").and_then(Value::as_str) == Some("user")
            || message
                .and_then(|message| message.get("role"))
                .and_then(Value::as_str)
                == Some("user");
        if !is_user {
            continue;
        }
        let fx_user_text = (value.get("kind").and_then(Value::as_str) == Some("item")
            && value.get("type").and_then(Value::as_str) == Some("user"))
        .then(|| value.get("data").and_then(|data| data.get("text")))
        .flatten();
        if let Some(text) = preview_text_content(
            fx_user_text.or_else(|| message.and_then(|message| message.get("content"))),
        ) {
            let unwrapped = unwrap_user_query_envelope(&text);
            let trimmed = unwrapped.trim();
            if !trimmed.is_empty() {
                user_messages_seen += 1;
                if let Some(clean) = session_preview_text(&unwrapped) {
                    preview = Some(truncate_preview(&clean));
                }
            }
        }
    }
    (preview, line_count)
}

fn discard_through_newline(reader: &mut impl BufRead) -> std::io::Result<()> {
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            return Ok(());
        }
        if let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
            reader.consume(index + 1);
            return Ok(());
        }
        let consumed = buffer.len();
        reader.consume(consumed);
    }
}

fn transcript_message_value(value: &Value) -> Option<&Value> {
    if value.get("type").and_then(Value::as_str) == Some("response_item") {
        return value
            .get("payload")
            .filter(|payload| payload.get("type").and_then(Value::as_str) == Some("message"));
    }
    Some(value.get("message").unwrap_or(value))
}

/// Textual content for previews, including prompts after attachment metadata.
/// Ignores tool results and non-text blocks.
pub(super) fn preview_text_content(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(text) => Some(text.clone()),
        Value::Array(blocks) => {
            let text = blocks
                .iter()
                .filter_map(|block| match block.get("type").and_then(Value::as_str) {
                    Some("text" | "input_text" | "output_text") => {
                        block.get("text").and_then(Value::as_str)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            (!text.is_empty()).then_some(text)
        }
        _ => None,
    }
}

/// Display-only cleanup before shortening session titles. Keep the original
/// transcript intact and preserve malformed markup and fenced code verbatim.
pub(crate) fn session_preview_text(text: &str) -> Option<String> {
    let unwrapped = unwrap_user_query_envelope(text);
    let mut rest = unwrapped.trim();
    loop {
        let Some((name, end, closing, empty)) = preview_tag(rest) else {
            break;
        };
        if closing {
            break;
        }
        if empty {
            rest = rest[end..].trim_start();
            continue;
        }
        let mut stack = vec![name];
        let mut cursor = end;
        let mut matched = None;
        while let Some(offset) = rest[cursor..].find('<') {
            cursor += offset;
            let Some((tag, size, close, single)) = preview_tag(&rest[cursor..]) else {
                cursor += 1;
                continue;
            };
            cursor += size;
            if close {
                if stack.pop() != Some(tag) {
                    break;
                }
                if stack.is_empty() {
                    matched = Some(cursor);
                    break;
                }
            } else if !single {
                stack.push(tag);
            }
        }
        let Some(end) = matched else { break };
        rest = rest[end..].trim_start();
    }
    let rest = strip_leading_tagged_instruction_blocks(rest)?.trim();
    (!rest.is_empty()).then(|| rest.to_string())
}

fn preview_tag(text: &str) -> Option<(&str, usize, bool, bool)> {
    let inner = text.strip_prefix('<')?;
    let closing = inner.starts_with('/');
    let inner = inner.strip_prefix('/').unwrap_or(inner);
    let name_end = inner
        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .unwrap_or(inner.len());
    let name = &inner[..name_end];
    if name.is_empty() || !name.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    let mut quote = None;
    for (i, c) in text.char_indices().skip(1) {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == '>' {
            return Some((name, i + 1, closing, text[..i].trim_end().ends_with('/')));
        }
    }
    None
}

pub(super) fn truncate_preview(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= PREVIEW_MAX_CHARS {
        return collapsed;
    }
    let head: String = collapsed.chars().take(PREVIEW_MAX_CHARS).collect();
    format!("{head}…")
}

/// Strips qmux-injected tagged instruction blocks from the front of a user
/// message, mirroring `stripLeadingTaggedInstructionBlocks` in
/// src/lib/taggedInstructions.ts: repeated `# `-labelled prefix lines and
/// line-structured `<tag>…</tag>` blocks (depth-matched) are removed until
/// real content is reached. Returns `None` when nothing but instruction
/// blocks remain. Narrower than the frontend on purpose — only whole-line
/// tags are recognized, so a message merely *containing* markup is kept
/// rather than over-stripped.
pub(crate) fn strip_leading_tagged_instruction_blocks(text: &str) -> Option<&str> {
    let mut current = text;
    let mut removed = false;
    loop {
        let Some(content_start) = tagged_instruction_content_start(current) else {
            // Only `# ` label lines or blank lines remain. If blocks were
            // stripped, those labels belonged to them; otherwise the message
            // was headings all along and stays as it is.
            return if removed { None } else { Some(current) };
        };
        let content = &current[content_start..];
        let first_line_end = content.find('\n').unwrap_or(content.len());
        let first_line =
            trim_horizontal_whitespace(strip_trailing_carriage_return(&content[..first_line_end]));
        if parse_inline_tag(first_line).is_some() {
            let cut = content_start + first_line_end;
            current = current.get(cut + 1..).unwrap_or("");
            removed = true;
            continue;
        }
        let Some(opening_tag) = parse_opening_tag(first_line) else {
            // Real content: keep the remainder as-is, including any `# ` lines
            // before it — headings are content when no block follows them.
            return Some(current);
        };
        let mut depth = 1usize;
        let mut cursor = content_start + first_line_end;
        let mut block_end = None;
        while cursor < current.len() {
            let line_start = cursor + 1;
            let line_end = current[line_start..]
                .find('\n')
                .map(|index| line_start + index)
                .unwrap_or(current.len());
            let line = trim_horizontal_whitespace(strip_trailing_carriage_return(
                &current[line_start..line_end],
            ));
            if parse_opening_tag(line) == Some(opening_tag) {
                depth += 1;
            } else if parse_closing_tag(line) == Some(opening_tag) {
                depth -= 1;
                if depth == 0 {
                    block_end = Some(line_end);
                    break;
                }
            }
            cursor = line_end;
        }
        // An unterminated block is content, not an instruction wrapper.
        let Some(block_end) = block_end else {
            return Some(current);
        };
        current = current.get(block_end + 1..).unwrap_or("");
        removed = true;
    }
}

/// Cursor Agent (and Grok) wrap the user's words in a `<user_query>` envelope
/// and may prefix a `<timestamp>` metadata chip. Those tags are not injected
/// instructions — leaving them in place makes the tagged-instruction detector
/// collapse the whole turn into a `<timestamp> <user_query>` chip.
pub(crate) fn unwrap_user_query_envelope(text: &str) -> String {
    if !text.contains("<user_query>") && !text.contains("<timestamp>") {
        return text.to_string();
    }
    let without_timestamps = strip_named_tagged_blocks(text, "<timestamp>", "</timestamp>");
    unwrap_named_tagged_block(&without_timestamps, "<user_query>", "</user_query>")
        .trim()
        .to_string()
}

fn strip_named_tagged_blocks(text: &str, open: &str, close: &str) -> String {
    let mut result = String::new();
    let mut rest = text;
    loop {
        let Some(start) = rest.find(open) else {
            result.push_str(rest);
            break;
        };
        let content_start = start + open.len();
        let Some(close_rel) = rest[content_start..].find(close) else {
            result.push_str(rest);
            break;
        };
        result.push_str(&rest[..start]);
        rest = &rest[content_start + close_rel + close.len()..];
    }
    result
}

fn unwrap_named_tagged_block(text: &str, open: &str, close: &str) -> String {
    let Some(start) = text.find(open) else {
        return text.to_string();
    };
    let content_start = start + open.len();
    let Some(close_rel) = text[content_start..].find(close) else {
        return text.to_string();
    };
    let inner = text[content_start..content_start + close_rel].trim_matches(['\r', '\n']);
    let mut result = String::with_capacity(text.len() - open.len() - close.len());
    result.push_str(&text[..start]);
    result.push_str(inner);
    result.push_str(&text[content_start + close_rel + close.len()..]);
    result
}

fn tagged_instruction_content_start(text: &str) -> Option<usize> {
    let mut start = 0;
    while start < text.len() {
        let line_end = text[start..]
            .find('\n')
            .map(|index| start + index)
            .unwrap_or(text.len());
        let line = strip_trailing_carriage_return(&text[start..line_end]);
        if !is_tagged_instruction_prefix_line(line) {
            return Some(start);
        }
        if line_end == text.len() {
            return None;
        }
        start = line_end + 1;
    }
    None
}

fn is_tagged_instruction_prefix_line(line: &str) -> bool {
    line.starts_with("# ") || trim_horizontal_whitespace(line).is_empty()
}

fn strip_trailing_carriage_return(value: &str) -> &str {
    value.strip_suffix('\r').unwrap_or(value)
}

fn trim_horizontal_whitespace(value: &str) -> &str {
    value.trim_matches(|char: char| char != '\n' && char != '\r' && char.is_whitespace())
}

fn parse_inline_tag(line: &str) -> Option<&str> {
    if line.len() < 7 || !line.starts_with('<') {
        return None;
    }
    let opening_end = line.find('>')?;
    if opening_end < 2 {
        return None;
    }
    let tag = &line[1..opening_end];
    if !is_instruction_tag_name(tag) {
        return None;
    }
    let closing = format!("</{tag}>");
    line.ends_with(&closing).then_some(tag)
}

fn parse_opening_tag(line: &str) -> Option<&str> {
    if line.len() < 3 || !line.starts_with('<') || !line.ends_with('>') {
        return None;
    }
    let tag = &line[1..line.len() - 1];
    if tag == r#"qmux_instruction source="agent_driver""# {
        return Some("qmux_instruction");
    }
    is_instruction_tag_name(tag).then_some(tag)
}

fn parse_closing_tag(line: &str) -> Option<&str> {
    if line.len() < 4 || !line.starts_with("</") || !line.ends_with('>') {
        return None;
    }
    let tag = &line[2..line.len() - 1];
    is_instruction_tag_name(tag).then_some(tag)
}

fn is_instruction_tag_name(tag: &str) -> bool {
    !tag.is_empty()
        && tag
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '_' || char == '-')
}
