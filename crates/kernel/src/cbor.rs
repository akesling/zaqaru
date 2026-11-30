//! CBOR, as the store boundary carries it.
//!
//! A Block's payloads cross in the serialization its manifest declares, and
//! a container's console, entropy and network are bytes, which plain JSON
//! cannot carry. So the container declares `application/cbor`, in the
//! profile StructFS Value v1 calls `structfs-cbor/1`: definite lengths only,
//! no tags, text-string map keys, the shortest argument widths, and map keys
//! in ascending order of their bytes.
//!
//! The kernel itself never sees CBOR. Its stores speak raw bytes — a
//! console chunk, a decimal clock, a JSON document — and the boundary
//! translates both ways:
//!
//! - **Out**, [`from_json`] turns a JSON document the kernel built into the
//!   CBOR value it means, and [`bytes`], [`text`] and [`integer`] encode the
//!   scalars.
//! - **In**, [`to_raw`] turns any value into the kernel's raw convention:
//!   bytes and text as their bytes, an integer as decimal text, a boolean
//!   as `1` or `0`, null as nothing at all, and an array or map as JSON
//!   text — with bytes inside it as base64 strings, the one place the
//!   translation is not exact.
//!
//! Hosts that keep raw stores of their own use the same two functions at
//! their side of the boundary, so the two sides cannot disagree about it.

use core::fmt::Write as _;

/// The deepest an array or map may nest, in either direction. Deeper is
/// refused rather than recursed into: the input is the other side's.
const DEPTH: usize = 64;

const UNSIGNED: u8 = 0;
const NEGATIVE: u8 = 1;
const BYTES: u8 = 2;
const TEXT: u8 = 3;
const ARRAY: u8 = 4;
const MAP: u8 = 5;
const SIMPLE: u8 = 7;

const FALSE: u8 = 0xf4;
const TRUE: u8 = 0xf5;
const NULL: u8 = 0xf6;
const FLOAT64: u8 = 0xfb;

/// What an answer turned out to hold.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Raw {
    Present,
    /// A null: "nothing here", which a raw store says by answering absent.
    Absent,
}

/// A head: the major type and its argument, in the shortest width.
fn head(major: u8, argument: u64, out: &mut Vec<u8>) {
    let major = major << 5;
    match argument {
        0..=23 => out.push(major | argument as u8),
        24..=0xff => out.extend_from_slice(&[major | 24, argument as u8]),
        0x100..=0xffff => {
            out.push(major | 25);
            out.extend_from_slice(&(argument as u16).to_be_bytes());
        }
        0x1_0000..=0xffff_ffff => {
            out.push(major | 26);
            out.extend_from_slice(&(argument as u32).to_be_bytes());
        }
        _ => {
            out.push(major | 27);
            out.extend_from_slice(&argument.to_be_bytes());
        }
    }
}

pub fn bytes(data: &[u8], out: &mut Vec<u8>) {
    head(BYTES, data.len() as u64, out);
    out.extend_from_slice(data);
}

pub fn text(data: &str, out: &mut Vec<u8>) {
    head(TEXT, data.len() as u64, out);
    out.extend_from_slice(data.as_bytes());
}

pub fn integer(value: i64, out: &mut Vec<u8>) {
    match value {
        0.. => head(UNSIGNED, value as u64, out),
        _ => head(NEGATIVE, !(value as u64), out),
    }
}

/// Encodes text if `data` is UTF-8, and bytes if it is not: a log line is
/// text, but a program can write anything to it.
pub fn text_or_bytes(data: &[u8], out: &mut Vec<u8>) {
    match core::str::from_utf8(data) {
        Ok(valid) => text(valid, out),
        Err(_) => bytes(data, out),
    }
}

/// The JSON document `json` as the CBOR value it means.
///
/// Integers stay integers and other numbers become binary64 floats; object
/// keys are sorted as the profile asks, and a duplicate one is refused.
pub fn from_json(json: &[u8], out: &mut Vec<u8>) -> Result<(), &'static str> {
    let mut reader = Json { text: json, at: 0 };
    reader.value(out, 0)?;
    reader.space();
    match reader.at == json.len() {
        true => Ok(()),
        false => Err("trailing text after the JSON document"),
    }
}

/// Any value, in the kernel's raw convention (see the module's
/// documentation), appended to `out`.
pub fn to_raw(cbor: &[u8], out: &mut Vec<u8>) -> Result<Raw, &'static str> {
    let mut reader = Cbor { bytes: cbor, at: 0 };
    let (major, argument) = reader.head()?;
    let raw = match major {
        UNSIGNED => {
            push_unsigned(out, argument);
            Raw::Present
        }
        NEGATIVE => {
            push_negative(out, argument)?;
            Raw::Present
        }
        BYTES => {
            out.extend_from_slice(reader.take(argument)?);
            Raw::Present
        }
        TEXT => {
            let taken = reader.take(argument)?;
            core::str::from_utf8(taken).map_err(|_| "text that is not UTF-8")?;
            out.extend_from_slice(taken);
            Raw::Present
        }
        ARRAY | MAP => {
            reader.at = 0;
            let mut json = String::new();
            reader.json(&mut json, 0)?;
            out.extend_from_slice(json.as_bytes());
            Raw::Present
        }
        _ => match reader.bytes[0] {
            FALSE => {
                out.push(b'0');
                Raw::Present
            }
            TRUE => {
                out.push(b'1');
                Raw::Present
            }
            NULL => Raw::Absent,
            _ => {
                reader.at = 0;
                let value = reader.float()?;
                let _ = write!(Text(out), "{value}");
                Raw::Present
            }
        },
    };
    match reader.at == cbor.len() {
        true => Ok(raw),
        false => Err("trailing bytes after the CBOR item"),
    }
}

/// A `fmt::Write` over a byte vector.
struct Text<'a>(&'a mut Vec<u8>);

impl core::fmt::Write for Text<'_> {
    fn write_str(&mut self, s: &str) -> core::fmt::Result {
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }
}

fn push_unsigned(out: &mut Vec<u8>, value: u64) {
    let _ = write!(Text(out), "{value}");
}

/// Major type 1's argument `n` means `-1 - n`, and the profile bounds it to
/// what an `i64` holds.
fn push_negative(out: &mut Vec<u8>, argument: u64) -> Result<(), &'static str> {
    if argument > i64::MAX as u64 {
        return Err("a negative integer below the profile's range");
    }
    let _ = write!(Text(out), "{}", -1 - argument as i64);
    Ok(())
}

struct Cbor<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Cbor<'a> {
    fn take(&mut self, count: u64) -> Result<&'a [u8], &'static str> {
        let end = usize::try_from(count)
            .ok()
            .and_then(|count| self.at.checked_add(count))
            .filter(|end| *end <= self.bytes.len())
            .ok_or("a CBOR item longer than what holds it")?;
        let taken = &self.bytes[self.at..end];
        self.at = end;
        Ok(taken)
    }

    /// A head's major type and argument. Simple values and floats answer
    /// major type 7 and leave their payload to the caller.
    fn head(&mut self) -> Result<(u8, u64), &'static str> {
        let first = *self.take(1)?.first().expect("one byte");
        let major = first >> 5;
        let low = first & 0x1f;
        if major == SIMPLE {
            return match first {
                FALSE | TRUE | NULL => Ok((SIMPLE, 0)),
                0xf9..=0xfb => {
                    self.at -= 1;
                    Ok((SIMPLE, 0))
                }
                _ => Err("a CBOR simple value the profile does not allow"),
            };
        }
        let argument = match low {
            0..=23 => u64::from(low),
            24 => u64::from(self.take(1)?[0]),
            25 => u64::from(u16::from_be_bytes(self.take(2)?.try_into().expect("two"))),
            26 => u64::from(u32::from_be_bytes(self.take(4)?.try_into().expect("four"))),
            27 => u64::from_be_bytes(self.take(8)?.try_into().expect("eight")),
            31 => return Err("an indefinite length, which the profile refuses"),
            _ => return Err("a reserved CBOR argument width"),
        };
        if major == 6 {
            return Err("a CBOR tag, which the profile refuses");
        }
        Ok((major, argument))
    }

    /// A float of any of the three widths, as a binary64.
    fn float(&mut self) -> Result<f64, &'static str> {
        let first = self.take(1)?[0];
        match first {
            0xf9 => Ok(half(u16::from_be_bytes(self.take(2)?.try_into().expect("two")))),
            0xfa => Ok(f64::from(f32::from_be_bytes(self.take(4)?.try_into().expect("four")))),
            FLOAT64 => Ok(f64::from_be_bytes(self.take(8)?.try_into().expect("eight"))),
            _ => Err("not a CBOR float"),
        }
    }

    /// One item, rendered as JSON.
    fn json(&mut self, out: &mut String, depth: usize) -> Result<(), &'static str> {
        if depth > DEPTH {
            return Err("CBOR nested deeper than the boundary follows");
        }
        let start = self.at;
        let (major, argument) = self.head()?;
        match major {
            UNSIGNED => {
                let _ = write!(out, "{argument}");
            }
            NEGATIVE => {
                if argument > i64::MAX as u64 {
                    return Err("a negative integer below the profile's range");
                }
                let _ = write!(out, "{}", -1 - argument as i64);
            }
            BYTES => out.push_str(&crate::system::server::quoted(&crate::board::base64(self.take(argument)?))),
            TEXT => {
                let taken = core::str::from_utf8(self.take(argument)?).map_err(|_| "text that is not UTF-8")?;
                out.push_str(&crate::system::server::quoted(taken));
            }
            ARRAY => {
                out.push('[');
                for index in 0..argument {
                    if index > 0 {
                        out.push(',');
                    }
                    self.json(out, depth + 1)?;
                }
                out.push(']');
            }
            MAP => {
                out.push('{');
                for index in 0..argument {
                    if index > 0 {
                        out.push(',');
                    }
                    let (key_major, length) = self.head()?;
                    if key_major != TEXT {
                        return Err("a map key that is not text");
                    }
                    let key = core::str::from_utf8(self.take(length)?).map_err(|_| "text that is not UTF-8")?;
                    out.push_str(&crate::system::server::quoted(key));
                    out.push(':');
                    self.json(out, depth + 1)?;
                }
                out.push('}');
            }
            _ => match self.bytes[start] {
                FALSE => out.push_str("false"),
                TRUE => out.push_str("true"),
                NULL => out.push_str("null"),
                _ => {
                    let value = self.float()?;
                    // JSON has no spelling for a NaN or an infinity.
                    match value.is_finite() {
                        true => {
                            let _ = write!(out, "{value}");
                        }
                        false => out.push_str("null"),
                    }
                }
            },
        }
        Ok(())
    }
}

/// An IEEE 754 half, widened exactly.
fn half(bits: u16) -> f64 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exponent = i32::from((bits >> 10) & 0x1f);
    let fraction = f64::from(bits & 0x3ff);
    sign * match exponent {
        0 => fraction * 2f64.powi(-24),
        31 if fraction == 0.0 => f64::INFINITY,
        31 => f64::NAN,
        _ => (1.0 + fraction / 1024.0) * 2f64.powi(exponent - 15),
    }
}

struct Json<'a> {
    text: &'a [u8],
    at: usize,
}

impl Json<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn expect(&mut self, wanted: &[u8]) -> Result<(), &'static str> {
        match self.text[self.at..].starts_with(wanted) {
            true => {
                self.at += wanted.len();
                Ok(())
            }
            false => Err("JSON that is not well formed"),
        }
    }

    fn value(&mut self, out: &mut Vec<u8>, depth: usize) -> Result<(), &'static str> {
        if depth > DEPTH {
            return Err("JSON nested deeper than the boundary follows");
        }
        self.space();
        match self.peek().ok_or("JSON that ends early")? {
            b'{' => {
                self.at += 1;
                // Each entry encoded on its own, then sorted by key: the
                // profile's map order is the bytes of the decoded key.
                let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
                self.space();
                if self.peek() == Some(b'}') {
                    self.at += 1;
                } else {
                    loop {
                        self.space();
                        let key = self.string()?;
                        self.space();
                        self.expect(b":")?;
                        let mut value = Vec::new();
                        self.value(&mut value, depth + 1)?;
                        entries.push((key, value));
                        self.space();
                        match self.peek() {
                            Some(b',') => self.at += 1,
                            Some(b'}') => {
                                self.at += 1;
                                break;
                            }
                            _ => return Err("JSON that is not well formed"),
                        }
                    }
                }
                entries.sort_by(|left, right| left.0.as_bytes().cmp(right.0.as_bytes()));
                if entries.windows(2).any(|pair| pair[0].0 == pair[1].0) {
                    return Err("a JSON object with a duplicate key");
                }
                head(MAP, entries.len() as u64, out);
                for (key, value) in entries {
                    text(&key, out);
                    out.extend_from_slice(&value);
                }
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                let mut count = 0u64;
                self.space();
                if self.peek() == Some(b']') {
                    self.at += 1;
                } else {
                    loop {
                        self.value(&mut items, depth + 1)?;
                        count += 1;
                        self.space();
                        match self.peek() {
                            Some(b',') => self.at += 1,
                            Some(b']') => {
                                self.at += 1;
                                break;
                            }
                            _ => return Err("JSON that is not well formed"),
                        }
                    }
                }
                head(ARRAY, count, out);
                out.extend_from_slice(&items);
            }
            b'"' => {
                let string = self.string()?;
                text(&string, out);
            }
            b't' => {
                self.expect(b"true")?;
                out.push(TRUE);
            }
            b'f' => {
                self.expect(b"false")?;
                out.push(FALSE);
            }
            b'n' => {
                self.expect(b"null")?;
                out.push(NULL);
            }
            _ => self.number(out)?,
        }
        Ok(())
    }

    fn number(&mut self, out: &mut Vec<u8>) -> Result<(), &'static str> {
        let start = self.at;
        while matches!(self.peek(), Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')) {
            self.at += 1;
        }
        let spelled = core::str::from_utf8(&self.text[start..self.at]).expect("ASCII");
        if spelled.is_empty() {
            return Err("JSON that is not well formed");
        }
        if let Ok(value) = spelled.parse::<i64>() {
            integer(value, out);
        } else if let Ok(value) = spelled.parse::<u64>() {
            head(UNSIGNED, value, out);
        } else {
            let value: f64 = spelled.parse().map_err(|_| "a JSON number that does not parse")?;
            out.push(FLOAT64);
            out.extend_from_slice(&value.to_bits().to_be_bytes());
        }
        Ok(())
    }

    fn string(&mut self) -> Result<String, &'static str> {
        self.expect(b"\"")?;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let byte = self.peek().ok_or("a JSON string that does not end")?;
            self.at += 1;
            match byte {
                b'"' => break,
                b'\\' => {
                    let escaped = self.peek().ok_or("a JSON string that does not end")?;
                    self.at += 1;
                    match escaped {
                        b'n' => out.push(b'\n'),
                        b't' => out.push(b'\t'),
                        b'r' => out.push(b'\r'),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0c),
                        b'u' => {
                            let mut unit = self.hex()?;
                            // A surrogate pair is one character in two
                            // escapes.
                            if (0xd800..0xdc00).contains(&unit) && self.text[self.at..].starts_with(b"\\u") {
                                self.at += 2;
                                let low = self.hex()?;
                                unit = 0x10000 + ((unit - 0xd800) << 10) + (low.wrapping_sub(0xdc00) & 0x3ff);
                            }
                            let character = char::from_u32(unit).ok_or("a JSON escape that is not a character")?;
                            let mut buffer = [0u8; 4];
                            out.extend_from_slice(character.encode_utf8(&mut buffer).as_bytes());
                        }
                        other => out.push(other),
                    }
                }
                other => out.push(other),
            }
        }
        String::from_utf8(out).map_err(|_| "a JSON string that is not UTF-8")
    }

    fn hex(&mut self) -> Result<u32, &'static str> {
        let digits = self.text.get(self.at..self.at + 4).ok_or("a JSON escape that ends early")?;
        self.at += 4;
        let digits = core::str::from_utf8(digits).map_err(|_| "a JSON escape that is not hex")?;
        u32::from_str_radix(digits, 16).map_err(|_| "a JSON escape that is not hex")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    /// The profile's own representative documents (StructFS Value v1, §6).
    #[test]
    fn the_writer_matches_the_profiles_examples() {
        let mut out = Vec::new();
        integer(-1, &mut out);
        assert_eq!(hex(&out), "20");
        out.clear();
        integer(i64::MIN, &mut out);
        assert_eq!(hex(&out), "3b7fffffffffffffff");
        out.clear();
        bytes(&[0x00, 0xff], &mut out);
        assert_eq!(hex(&out), "4200ff");
        out.clear();
        text("a", &mut out);
        assert_eq!(hex(&out), "6161");
        out.clear();
        from_json(br#"{"a":null}"#, &mut out).unwrap();
        assert_eq!(hex(&out), "a16161f6");
    }

    #[test]
    fn integers_take_the_shortest_width() {
        for (value, expected) in [(23, "17"), (24, "1818"), (255, "18ff"), (256, "190100"), (65536, "1a00010000")] {
            let mut out = Vec::new();
            integer(value, &mut out);
            assert_eq!(hex(&out), expected, "{value}");
        }
    }

    #[test]
    fn object_keys_are_sorted_by_their_bytes_and_a_prefix_comes_first() {
        let mut out = Vec::new();
        from_json(br#"{"bb":1,"b":2,"a":3}"#, &mut out).unwrap();
        // a3, then "a" 3, "b" 2, "bb" 1.
        assert_eq!(hex(&out), "a361610361620262626201");
        let mut raw = Vec::new();
        assert_eq!(to_raw(&out, &mut raw), Ok(Raw::Present));
        assert_eq!(raw, br#"{"a":3,"b":2,"bb":1}"#);
    }

    #[test]
    fn a_duplicate_key_is_refused() {
        assert!(from_json(br#"{"a":1,"a":2}"#, &mut Vec::new()).is_err());
    }

    #[test]
    fn a_document_round_trips_through_cbor() {
        let json = concat!(r#"{"result":"ok","value":{"pid":7,"name":"a \"quoted\" "#, "\\u00e9 \\ud83d\\ude00", r#"","list":[true,false,null,-3,1.5],"empty":{}}}"#).as_bytes();
        let mut cbor = Vec::new();
        from_json(json, &mut cbor).unwrap();
        let mut raw = Vec::new();
        to_raw(&cbor, &mut raw).unwrap();
        assert_eq!(
            core::str::from_utf8(&raw).unwrap(),
            "{\"result\":\"ok\",\"value\":{\"empty\":{},\"list\":[true,false,null,-3,1.5],\"name\":\"a \\\"quoted\\\" é 😀\",\"pid\":7}}"
        );
    }

    #[test]
    fn scalars_become_the_kernels_raw_convention() {
        let cases: [(&[u8], Raw, &[u8]); 7] = [
            (&[0x42, 0x00, 0xff], Raw::Present, &[0x00, 0xff]),
            (&[0x62, b'h', b'i'], Raw::Present, b"hi"),
            (&[0x1b, 0x18, 0xec, 0xd8, 0xca, 0x52, 0x4d, 0x36, 0x36], Raw::Present, b"1796048714889770550"),
            (&[0x20], Raw::Present, b"-1"),
            (&[FALSE], Raw::Present, b"0"),
            (&[TRUE], Raw::Present, b"1"),
            (&[NULL], Raw::Absent, b""),
        ];
        for (cbor, outcome, expected) in cases {
            let mut raw = Vec::new();
            assert_eq!(to_raw(cbor, &mut raw), Ok(outcome), "{}", hex(cbor));
            assert_eq!(raw, expected, "{}", hex(cbor));
        }
    }

    #[test]
    fn bytes_inside_a_document_become_base64() {
        // ["a", h'00ff'] as a one-entry map.
        let cbor = [0xa1, 0x61, b'a', 0x42, 0x00, 0xff];
        let mut raw = Vec::new();
        to_raw(&cbor, &mut raw).unwrap();
        assert_eq!(raw, br#"{"a":"AP8="}"#);
    }

    #[test]
    fn what_the_profile_refuses_is_refused() {
        for (cbor, why) in [
            (&[0x5f, 0xff][..], "indefinite bytes"),
            (&[0xc1, 0x00][..], "a tag"),
            (&[0xa1, 0x01, 0x02][..], "a non-text key"),
            (&[0x42, 0x00][..], "a short item"),
            (&[0x01, 0x02][..], "trailing bytes"),
            (&[0xf7][..], "undefined"),
        ] {
            assert!(to_raw(cbor, &mut Vec::new()).is_err(), "{why}");
        }
    }

    #[test]
    fn floats_of_every_width_widen() {
        let mut raw = Vec::new();
        to_raw(&[0xf9, 0x3e, 0x00], &mut raw).unwrap();
        assert_eq!(raw, b"1.5");
        raw.clear();
        to_raw(&[0xfa, 0x3f, 0xc0, 0x00, 0x00], &mut raw).unwrap();
        assert_eq!(raw, b"1.5");
    }
}
