//! Minimal JSON reader and writer (std only).
//!
//! The package keeps `navmesh-rs` as its only dependency so that `cargo deny`
//! audits exactly that tree. This module reads `scene.json` and writes the
//! result fragments. It supports the JSON subset those files use: objects,
//! arrays, strings with the usual escapes, finite numbers, booleans and null.

use std::fmt::Write as _;

/// A parsed JSON value. Objects keep their key order.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    /// The literal `null`.
    Null,
    /// A boolean.
    Bool(bool),
    /// Any number, held as a 64-bit float.
    Num(f64),
    /// A string.
    Str(String),
    /// An array.
    Arr(Vec<Value>),
    /// An object as ordered key and value pairs.
    Obj(Vec<(String, Value)>),
}

impl Value {
    /// Returns the member `key` of an object, or `Value::Null` when it is
    /// missing or `self` is not an object.
    #[must_use]
    pub fn get(&self, key: &str) -> &Value {
        static NULL: Value = Value::Null;
        match self {
            Value::Obj(members) => members
                .iter()
                .find(|(name, _)| name == key)
                .map_or(&NULL, |(_, value)| value),
            _ => &NULL,
        }
    }

    /// Returns the elements of an array, or an empty slice.
    #[must_use]
    pub fn items(&self) -> &[Value] {
        match self {
            Value::Arr(items) => items,
            _ => &[],
        }
    }

    /// Returns the number, or `0.0` when `self` is not a number.
    #[must_use]
    pub fn f64(&self) -> f64 {
        match self {
            Value::Num(number) => *number,
            _ => 0.0,
        }
    }

    /// Returns the number as `f32`.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn f32(&self) -> f32 {
        self.f64() as f32
    }

    /// Returns the number as `i32` (truncating), or `0`.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn i32(&self) -> i32 {
        self.f64() as i32
    }

    /// Returns the number as `u32` (truncating), or `0`.
    #[must_use]
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    pub fn u32(&self) -> u32 {
        self.f64() as u32
    }

    /// Returns the string, or an empty string.
    #[must_use]
    pub fn str(&self) -> &str {
        match self {
            Value::Str(text) => text,
            _ => "",
        }
    }

    /// Returns `true` when the value is `null` (or missing).
    #[must_use]
    pub fn is_null(&self) -> bool {
        matches!(self, Value::Null)
    }

    /// Returns the numbers of an array as `f64`.
    #[must_use]
    pub fn f64_list(&self) -> Vec<f64> {
        self.items().iter().map(Value::f64).collect()
    }

    /// Writes the value as compact JSON.
    #[must_use]
    pub fn to_json(&self) -> String {
        let mut out = String::new();
        write_value(self, &mut out, 0, false);
        out
    }

    /// Writes the value as indented JSON with a trailing newline.
    #[must_use]
    pub fn to_pretty(&self) -> String {
        let mut out = String::new();
        write_value(self, &mut out, 0, true);
        out.push('\n');
        out
    }
}

/// Builds an object value from `(key, value)` pairs.
#[must_use]
pub fn obj(members: Vec<(&str, Value)>) -> Value {
    Value::Obj(
        members
            .into_iter()
            .map(|(name, value)| (name.to_string(), value))
            .collect(),
    )
}

/// Builds a number value from anything that converts to `f64` losslessly.
#[must_use]
pub fn num(value: impl Into<f64>) -> Value {
    Value::Num(value.into())
}

/// Builds a number value from a `usize`.
#[must_use]
#[allow(clippy::cast_precision_loss)]
pub fn num_usize(value: usize) -> Value {
    Value::Num(value as f64)
}

/// Builds a string value.
#[must_use]
pub fn text(value: &str) -> Value {
    Value::Str(value.to_string())
}

/// Builds a number value, or `null` for a non-finite number.
#[must_use]
pub fn num_or_null(value: f64) -> Value {
    if value.is_finite() {
        Value::Num(value)
    } else {
        Value::Null
    }
}

fn write_string(text: &str, out: &mut String) {
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn write_indent(out: &mut String, depth: usize) {
    out.push('\n');
    for _ in 0..depth {
        out.push_str("  ");
    }
}

fn write_value(value: &Value, out: &mut String, depth: usize, pretty: bool) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Num(number) => {
            if number.is_finite() {
                let _ = write!(out, "{number}");
            } else {
                out.push_str("null");
            }
        }
        Value::Str(text) => write_string(text, out),
        Value::Arr(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            // Arrays of scalars stay on one line to keep the files readable.
            let scalar_only = items
                .iter()
                .all(|item| !matches!(item, Value::Arr(_) | Value::Obj(_)));
            let multiline = pretty && !scalar_only;
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                    if pretty && scalar_only {
                        out.push(' ');
                    }
                }
                if multiline {
                    write_indent(out, depth + 1);
                }
                write_value(item, out, depth + 1, pretty);
            }
            if multiline {
                write_indent(out, depth);
            }
            out.push(']');
        }
        Value::Obj(members) => {
            if members.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push('{');
            for (index, (name, member)) in members.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                if pretty {
                    write_indent(out, depth + 1);
                }
                write_string(name, out);
                out.push(':');
                if pretty {
                    out.push(' ');
                }
                write_value(member, out, depth + 1, pretty);
            }
            if pretty {
                write_indent(out, depth);
            }
            out.push('}');
        }
    }
}

/// Parses a JSON document.
///
/// # Errors
/// Returns a message with the byte offset for malformed input or trailing text.
pub fn parse(input: &str) -> Result<Value, String> {
    let mut parser = Parser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    parser.skip_space();
    let value = parser.value(0)?;
    parser.skip_space();
    if parser.pos != parser.bytes.len() {
        return Err(format!("trailing text at byte {}", parser.pos));
    }
    Ok(value)
}

/// Deepest nesting the parser accepts.
const MAX_DEPTH: usize = 64;

struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl Parser<'_> {
    fn skip_space(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn expect(&mut self, byte: u8) -> Result<(), String> {
        if self.peek() == Some(byte) {
            self.pos += 1;
            Ok(())
        } else {
            Err(format!("expected '{}' at byte {}", byte as char, self.pos))
        }
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, String> {
        if self.bytes[self.pos..].starts_with(word.as_bytes()) {
            self.pos += word.len();
            Ok(value)
        } else {
            Err(format!("bad literal at byte {}", self.pos))
        }
    }

    fn value(&mut self, depth: usize) -> Result<Value, String> {
        if depth > MAX_DEPTH {
            return Err("nesting too deep".to_string());
        }
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => Ok(Value::Str(self.string()?)),
            Some(b't') => self.literal("true", Value::Bool(true)),
            Some(b'f') => self.literal("false", Value::Bool(false)),
            Some(b'n') => self.literal("null", Value::Null),
            Some(_) => self.number(),
            None => Err("unexpected end of input".to_string()),
        }
    }

    fn number(&mut self) -> Result<Value, String> {
        let start = self.pos;
        while self.pos < self.bytes.len()
            && matches!(
                self.bytes[self.pos],
                b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9'
            )
        {
            self.pos += 1;
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| format!("bad number at byte {start}"))?;
        slice
            .parse::<f64>()
            .map(Value::Num)
            .map_err(|_| format!("bad number '{slice}' at byte {start}"))
    }

    fn string(&mut self) -> Result<String, String> {
        self.expect(b'"')?;
        let mut out: Vec<u8> = Vec::new();
        loop {
            let Some(byte) = self.peek() else {
                return Err("unterminated string".to_string());
            };
            self.pos += 1;
            match byte {
                b'"' => break,
                b'\\' => {
                    let Some(escape) = self.peek() else {
                        return Err("unterminated escape".to_string());
                    };
                    self.pos += 1;
                    match escape {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'u' => {
                            let hex = self
                                .bytes
                                .get(self.pos..self.pos + 4)
                                .and_then(|slice| std::str::from_utf8(slice).ok())
                                .and_then(|slice| u32::from_str_radix(slice, 16).ok())
                                .ok_or_else(|| format!("bad \\u escape at byte {}", self.pos))?;
                            self.pos += 4;
                            let ch = char::from_u32(hex).unwrap_or('?');
                            let mut buffer = [0u8; 4];
                            out.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
                        }
                        other => return Err(format!("bad escape '{}'", other as char)),
                    }
                }
                other => out.push(other),
            }
        }
        String::from_utf8(out).map_err(|_| "invalid utf-8 in string".to_string())
    }

    fn array(&mut self, depth: usize) -> Result<Value, String> {
        self.expect(b'[')?;
        let mut items = Vec::new();
        self.skip_space();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(Value::Arr(items));
        }
        loop {
            self.skip_space();
            items.push(self.value(depth + 1)?);
            self.skip_space();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    break;
                }
                _ => return Err(format!("expected ',' or ']' at byte {}", self.pos)),
            }
        }
        Ok(Value::Arr(items))
    }

    fn object(&mut self, depth: usize) -> Result<Value, String> {
        self.expect(b'{')?;
        let mut members = Vec::new();
        self.skip_space();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(Value::Obj(members));
        }
        loop {
            self.skip_space();
            let name = self.string()?;
            self.skip_space();
            self.expect(b':')?;
            self.skip_space();
            members.push((name, self.value(depth + 1)?));
            self.skip_space();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    break;
                }
                _ => return Err(format!("expected ',' or '}}' at byte {}", self.pos)),
            }
        }
        Ok(Value::Obj(members))
    }
}
