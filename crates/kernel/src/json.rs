//! A JSON document, read into a tree.
//!
//! For the few answers the kernel has to look inside — the network's
//! readiness lens, a listener's node — rather than pass along. Every answer
//! reaches the kernel as raw bytes (see [`crate::cbor`]), and a map arrives
//! as JSON text, so this is the one shape a structured answer has here.
//!
//! Small on purpose: numbers are kept as they were spelled and read as
//! integers on demand, and nothing is validated past what reading needs.

/// One value of a document.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    /// The number as spelled; see [`Value::integer`].
    Number(String),
    Text(String),
    List(Vec<Value>),
    /// Entries in the order the document wrote them.
    Map(Vec<(String, Value)>),
}

impl Value {
    /// The value at `key`, if this is a map holding one.
    pub fn get(&self, key: &str) -> Option<&Value> {
        match self {
            Value::Map(entries) => entries.iter().find(|(name, _)| name == key).map(|(_, value)| value),
            _ => None,
        }
    }

    /// A map's entries; nothing for any other value.
    pub fn entries(&self) -> &[(String, Value)] {
        match self {
            Value::Map(entries) => entries,
            _ => &[],
        }
    }

    pub fn integer(&self) -> Option<i64> {
        match self {
            Value::Number(spelled) => spelled.parse().ok(),
            _ => None,
        }
    }

    pub fn text(&self) -> Option<&str> {
        match self {
            Value::Text(text) => Some(text),
            _ => None,
        }
    }
}

/// Reads one document, and nothing after it but space.
pub fn parse(json: &[u8]) -> Option<Value> {
    let mut reader = Reader { text: json, at: 0 };
    let value = reader.value(0)?;
    reader.space();
    (reader.at == json.len()).then_some(value)
}

/// As deep as [`crate::cbor`] follows, for the same reason.
const DEPTH: usize = 64;

struct Reader<'a> {
    text: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn literal(&mut self, word: &[u8], value: Value) -> Option<Value> {
        self.text[self.at..].starts_with(word).then(|| {
            self.at += word.len();
            value
        })
    }

    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > DEPTH {
            return None;
        }
        self.space();
        match self.peek()? {
            b'{' => {
                self.at += 1;
                let mut entries = Vec::new();
                self.space();
                if self.peek() == Some(b'}') {
                    self.at += 1;
                    return Some(Value::Map(entries));
                }
                loop {
                    self.space();
                    let key = self.string()?;
                    self.space();
                    (self.peek()? == b':').then(|| self.at += 1)?;
                    entries.push((key, self.value(depth + 1)?));
                    self.space();
                    match self.peek()? {
                        b',' => self.at += 1,
                        b'}' => {
                            self.at += 1;
                            return Some(Value::Map(entries));
                        }
                        _ => return None,
                    }
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.peek() == Some(b']') {
                    self.at += 1;
                    return Some(Value::List(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    self.space();
                    match self.peek()? {
                        b',' => self.at += 1,
                        b']' => {
                            self.at += 1;
                            return Some(Value::List(items));
                        }
                        _ => return None,
                    }
                }
            }
            b'"' => self.string().map(Value::Text),
            b't' => self.literal(b"true", Value::Bool(true)),
            b'f' => self.literal(b"false", Value::Bool(false)),
            b'n' => self.literal(b"null", Value::Null),
            _ => {
                let start = self.at;
                while matches!(self.peek(), Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')) {
                    self.at += 1;
                }
                let spelled = core::str::from_utf8(&self.text[start..self.at]).ok()?;
                (!spelled.is_empty()).then(|| Value::Number(spelled.into()))
            }
        }
    }

    fn string(&mut self) -> Option<String> {
        (self.peek()? == b'"').then(|| self.at += 1)?;
        let mut out = Vec::new();
        loop {
            let byte = self.peek()?;
            self.at += 1;
            match byte {
                b'"' => return String::from_utf8(out).ok(),
                b'\\' => {
                    let escaped = self.peek()?;
                    self.at += 1;
                    match escaped {
                        b'n' => out.push(b'\n'),
                        b't' => out.push(b'\t'),
                        b'r' => out.push(b'\r'),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0c),
                        b'u' => {
                            let digits = core::str::from_utf8(self.text.get(self.at..self.at + 4)?).ok()?;
                            self.at += 4;
                            let mut unit = u32::from_str_radix(digits, 16).ok()?;
                            if (0xd800..0xdc00).contains(&unit) && self.text[self.at..].starts_with(b"\\u") {
                                let low = core::str::from_utf8(self.text.get(self.at + 2..self.at + 6)?).ok()?;
                                self.at += 6;
                                let low = u32::from_str_radix(low, 16).ok()?;
                                unit = 0x10000 + ((unit - 0xd800) << 10) + (low.wrapping_sub(0xdc00) & 0x3ff);
                            }
                            let mut buffer = [0u8; 4];
                            out.extend_from_slice(char::from_u32(unit)?.encode_utf8(&mut buffer).as_bytes());
                        }
                        other => out.push(other),
                    }
                }
                other => out.push(other),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_readiness_lens_reads() {
        let lens = parse(
            br#"{"conns":{"3":{"readable":12,"room":65536,"state":"open"}},"listeners":{"0":{"pending":1,"state":"listening"}}}"#,
        )
        .expect("parses");
        let conns = lens.get("conns").expect("conns").entries();
        assert_eq!(conns[0].0, "3");
        assert_eq!(conns[0].1.get("readable").and_then(Value::integer), Some(12));
        assert_eq!(conns[0].1.get("state").and_then(Value::text), Some("open"));
        let listeners = lens.get("listeners").expect("listeners").entries();
        assert_eq!(listeners[0].1.get("pending").and_then(Value::integer), Some(1));
    }

    #[test]
    fn scalars_and_lists_read() {
        assert_eq!(parse(b" [true, false, null, -3, \"a\\nb\"] "), Some(Value::List(vec![
            Value::Bool(true),
            Value::Bool(false),
            Value::Null,
            Value::Number("-3".into()),
            Value::Text("a\nb".into()),
        ])));
        assert_eq!(parse(b"{}"), Some(Value::Map(Vec::new())));
    }

    #[test]
    fn what_is_not_one_document_is_refused() {
        assert_eq!(parse(b"{\"a\":1"), None);
        assert_eq!(parse(b"1 2"), None);
        assert_eq!(parse(b""), None);
    }
}
