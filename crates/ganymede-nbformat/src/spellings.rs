//! Text that spells characters another way, read as those characters, so
//! that redaction can match it.

/// A character of a decoded reading: the byte offset and length of what
/// spells it in the original text, and the character.
pub(crate) type Piece = (usize, usize, char);

/// `s` with its written escapes read as their characters, each escape
/// taking `slashes` backslashes (two in a repr of JSON): `\uXXXX` and
/// `\UXXXXXXXX`, and `\xHH` and three-digit octal, whose consecutive
/// bytes are read as UTF-8, or a lone one as Latin-1. An even number of
/// escapes' worth of backslashes is escaped backslashes, so `\\2024` is
/// no octal. Any run of backslashes before a `/`, space, quote,
/// parenthesis or `&` is that character, as JSON and a shell write them.
pub(crate) fn unescaped(s: &str, slashes: usize) -> impl Iterator<Item = Piece> + Clone + '_ {
    let mut at = 0;
    // Backslashes still to give as they are.
    let mut literal = 0;
    std::iter::from_fn(move || {
        let start = at;
        let rest = s.as_bytes().get(at..)?;
        if literal > 0 {
            literal -= 1;
            at += 1;
            return Some((start, 1, '\\'));
        }
        let run = rest.iter().take_while(|&&b| b == b'\\').count();
        let (len, c) = if run == 0 {
            let c = s.get(at..)?.chars().next()?;
            (c.len_utf8(), c)
        } else if let Some(&plain @ (b'/' | b' ' | b'\'' | b'"' | b'(' | b')' | b'&')) =
            rest.get(run)
        {
            (run + 1, char::from(plain))
        } else {
            let escaped = run
                .checked_sub(slashes)
                .filter(|_| (run / slashes) % 2 == 1)
                .and_then(|extra| Some((extra, escape(rest.get(extra..)?, slashes)?)));
            match escaped {
                Some((0, escape)) => escape,
                // The backslashes before the escape, then the escape.
                Some((extra, _)) => {
                    literal = extra - 1;
                    (1, '\\')
                }
                None => {
                    literal = run - 1;
                    (1, '\\')
                }
            }
        };
        at += len;
        Some((start, len, c))
    })
}

/// `s` with each `%XX` read as its byte where the bytes are UTF-8, as a
/// URL writes text.
pub(crate) fn percent_decoded(s: &str) -> impl Iterator<Item = Piece> + Clone + '_ {
    let mut at = 0;
    std::iter::from_fn(move || {
        let start = at;
        let rest = s.as_bytes().get(at..)?;
        let byte = |i: usize| match rest.get(3 * i..)? {
            [b'%', hex @ ..] => number(hex.get(..2)?, 16).and_then(|n| u8::try_from(n).ok()),
            _ => None,
        };
        let (len, c) = match utf8_char(byte) {
            Some(c) => (3 * c.len_utf8(), c),
            None => {
                let c = s.get(at..)?.chars().next()?;
                (c.len_utf8(), c)
            }
        };
        at += len;
        Some((start, len, c))
    })
}

/// The number that `digits`, all of them in `radix`, write.
fn number(digits: &[u8], radix: u32) -> Option<u32> {
    digits
        .iter()
        .try_fold(0, |n, &b| Some(n * radix + char::from(b).to_digit(radix)?))
}

/// The first character of the UTF-8 that `byte(0)`, `byte(1)`, ... spell.
fn utf8_char(byte: impl Fn(usize) -> Option<u8>) -> Option<char> {
    let mut bytes = [0; 4];
    let mut len = 0;
    for slot in &mut bytes {
        let Some(b) = byte(len) else { break };
        *slot = b;
        len += 1;
    }
    let bytes = bytes.get(..len)?;
    let valid = match std::str::from_utf8(bytes) {
        Ok(valid) => valid,
        Err(e) => std::str::from_utf8(bytes.get(..e.valid_up_to())?).ok()?,
    };
    valid.chars().next()
}

/// What follows `slashes` backslashes at the start of `text`.
fn after_slashes(text: &[u8], slashes: usize) -> Option<&[u8]> {
    let (head, body) = text.split_at_checked(slashes)?;
    head.iter().all(|&b| b == b'\\').then_some(body)
}

/// The byte written as `\xHH` or three octal digits at the start of
/// `text`, and the length of that.
fn written_byte(text: &[u8], slashes: usize) -> Option<(u8, usize)> {
    let (value, len) = match after_slashes(text, slashes)? {
        [b'x', hex @ ..] => (number(hex.get(..2)?, 16)?, 3),
        body => (number(body.get(..3)?, 8)?, 3),
    };
    Some((u8::try_from(value).ok()?, slashes + len))
}

/// The character that the escape at the start of `text` stands for, after
/// the length of all that spells it.
fn escape(text: &[u8], slashes: usize) -> Option<(usize, char)> {
    let body = after_slashes(text, slashes)?;
    let hex = |from: usize, n: usize| number(body.get(from..from + n)?, 16);
    let (len, c) = match body.first()? {
        b'u' => match hex(1, 4)? {
            // A surrogate pair, each half written as `\uXXXX`.
            high @ 0xd800..=0xdbff => {
                let second = after_slashes(text.get(slashes + 5..)?, slashes)?;
                let low = match second {
                    [b'u', hex @ ..] => number(hex.get(..4)?, 16)?,
                    _ => return None,
                };
                let low = low.checked_sub(0xdc00).filter(|&low| low < 0x400)?;
                let value = 0x10000 + ((high - 0xd800) << 10) + low;
                (2 * (slashes + 5), char::from_u32(value)?)
            }
            value => (slashes + 5, char::from_u32(value)?),
        },
        b'U' => (slashes + 9, char::from_u32(hex(1, 8)?)?),
        _ => {
            let (first, len) = written_byte(text, slashes)?;
            let byte = |i: usize| Some(written_byte(text.get(i * len..)?, slashes)?.0);
            match utf8_char(byte) {
                Some(c) => (c.len_utf8() * len, c),
                None => (len, char::from(first)),
            }
        }
    };
    Some((len, c))
}
