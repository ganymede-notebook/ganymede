//! Removing terminal escape sequences from output text.

use crate::spellings::Piece;

/// Remove ANSI escape sequences from `s`, for text shown somewhere other
/// than a terminal: kernels color tracebacks and some print hyperlinks.
///
/// - CSI (`ESC [`): parameter and intermediate bytes, up to a final byte
///   in `0x40..=0x7E`, so `ESC [ 2 ~` goes as well as SGR colors.
/// - OSC (`ESC ]`), such as OSC 8 hyperlinks: up to BEL or ST (`ESC \`).
///   The link's text, between two OSC 8 sequences, stays.
/// - `ESC`, intermediate bytes in `0x20..=0x2F`, then one final byte in
///   `0x30..=0x7E`, such as `ESC ( B`.
/// - Any other `ESC x` pair. A lone `ESC` is dropped.
///
/// A character outside `0x20..=0x7E`, such as a newline or another `ESC`,
/// isn't part of `ESC x` or of a CSI: one ends there, and the character is
/// read as it stands. An unterminated CSI or OSC sequence runs to the end of
/// the text. Intermediate bytes with no final byte after them go alone.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    out.extend(visible(s).map(|(_, _, c)| c));
    out
}

/// The characters of `s` that [`strip_ansi`] keeps, each with its byte
/// offset and length in `s`.
pub(crate) fn visible(s: &str) -> impl Iterator<Item = Piece> + Clone + '_ {
    read(s, false, false)
}

/// [`strip_ansi`]'s reading of `s` for redaction, which differs in two
/// ways. An OSC that doesn't end on its own line is skipped alone, and
/// the rest is read as text. With `moves`, a sequence that moves the
/// cursor, clears or switches the screen, or resets the terminal breaks
/// the text, as an empty piece holding a newline: what is on either side
/// isn't one name.
pub(crate) fn shown(s: &str, moves: bool) -> impl Iterator<Item = Piece> + Clone + '_ {
    read(s, true, moves)
}

/// [`shown`] without moves if `one_line`, [`visible`] if not, and where
/// moves would break its text, as byte offsets into that text.
pub(crate) fn mixed(
    s: &str,
    one_line: bool,
) -> (impl Iterator<Item = Piece> + Clone + '_, Vec<usize>) {
    let mut at = 0;
    let mut breaks = Vec::new();
    for (_, len, c) in read(s, one_line, true) {
        // A move is the only empty piece.
        if len == 0 {
            breaks.push(at);
        } else {
            at += c.len_utf8();
        }
    }
    (read(s, one_line, false), breaks)
}

/// With `one_line`, an OSC runs to its terminator only if that is before
/// the next newline; without, it always does, or to the end of `s`.
fn read(s: &str, one_line: bool, moves: bool) -> impl Iterator<Item = Piece> + Clone + '_ {
    // The next BEL, ST and newline, as far as they have been looked for.
    let (mut bel, mut st, mut line) = (None, None, None);
    let mut chars = s.char_indices().peekable();
    std::iter::from_fn(move || loop {
        let (at, c) = chars.next()?;
        if c != '\u{1b}' {
            return Some((at, c.len_utf8(), c));
        }
        // What a sequence is made of. Anything else is read as it stands.
        let printable = |&(_, c): &(usize, char)| (' '..='~').contains(&c);
        match chars.next_if(printable).map(|(_, c)| c) {
            Some('[') => {
                let mut space = false;
                while let Some((_, c)) = chars.next_if(printable) {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        let moved = matches!(
                            c,
                            'A'..='J' | 'L' | 'M' | 'S'..='V' | 'Y' | 'Z' | '^' | '`'
                                | 'a' | 'd'..='f' | 'h' | 'j'..='l' | 'r' | 's' | 'u'
                        )
                        // With a space, `@` scrolls left and `P`, `Q` and
                        // `R` go to another page; without, `@` and `P`
                        // insert and delete characters.
                        || (space && matches!(c, '@' | 'P'..='R'));
                        if moves && moved {
                            return Some((at, 0, '\n'));
                        }
                        break;
                    }
                    space = c == ' ';
                }
            }
            Some(']') => {
                if one_line {
                    let from = at + 2;
                    let end = next_at(s, from, "\u{7}", &mut bel)
                        .min(next_at(s, from, "\u{1b}\\", &mut st));
                    // No terminator, or a newline first.
                    if end >= next_at(s, from, "\n", &mut line) {
                        continue;
                    }
                }
                while let Some((_, c)) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' && chars.next_if(|&(_, c)| c == '\\').is_some() {
                        break;
                    }
                }
            }
            Some(first @ '\u{20}'..='\u{2f}') => {
                let mut alone = true;
                while chars
                    .next_if(|&(_, c)| ('\u{20}'..='\u{2f}').contains(&c))
                    .is_some()
                {
                    alone = false;
                }
                let last = chars.next_if(|&(_, c)| ('\u{30}'..='\u{7e}').contains(&c));
                // `ESC # 8` (DECALN) fills the screen and homes the cursor.
                // `ESC #` with another digit only sets the line's size.
                if moves && alone && first == '#' && matches!(last, Some((_, '8'))) {
                    return Some((at, 0, '\n'));
                }
            }
            Some('D' | 'E' | 'K' | 'L' | 'M' | '6' | '8' | '9' | 'c') if moves => {
                return Some((at, 0, '\n'))
            }
            _ => {}
        }
    })
}

/// Where `pattern` next is in `s` at or after `from`, or the end of `s`.
/// `last` keeps the answer for as long as it is still ahead, so that a
/// `from` that only grows searches each byte once.
fn next_at(s: &str, from: usize, pattern: &str, last: &mut Option<usize>) -> usize {
    match *last {
        Some(at) if at >= from => at,
        _ => {
            let found = s.get(from..).and_then(|rest| rest.find(pattern));
            let at = found.map_or(s.len(), |i| from + i);
            *last = Some(at);
            at
        }
    }
}

#[cfg(test)]
mod tests {
    use super::strip_ansi;

    #[test]
    fn sgr_colors() {
        assert_eq!(strip_ansi("\u{1b}[31mErr\u{1b}[0m: x"), "Err: x");
        assert_eq!(strip_ansi("\u{1b}[1;38;5;196mbold\u{1b}[m"), "bold");
    }

    #[test]
    fn csi_ending_in_tilde_keeps_the_text_after_it() {
        assert_eq!(strip_ansi("a\u{1b}[2~bc"), "abc");
        assert_eq!(strip_ansi("\u{1b}[200~pasted\u{1b}[201~"), "pasted");
    }

    #[test]
    fn osc_8_links_keep_their_text() {
        assert_eq!(
            strip_ansi("see \u{1b}]8;;http://a\u{7}link\u{1b}]8;;\u{7} now"),
            "see link now"
        );
        // Ended by ST instead of BEL.
        assert_eq!(
            strip_ansi("\u{1b}]8;;http://a\u{1b}\\link\u{1b}]8;;\u{1b}\\"),
            "link"
        );
    }

    #[test]
    fn sequences_with_intermediate_bytes() {
        // `tput sgr0` prints `ESC ( B ESC [ m`.
        assert_eq!(strip_ansi("a\u{1b}(B\u{1b}[mb"), "ab");
        assert_eq!(strip_ansi("a\u{1b}$((Cb\u{1b}#8c"), "abc");
        assert_eq!(strip_ansi("x\u{1b}("), "x");
        // No final byte: what follows is kept, or read as it stands.
        assert_eq!(strip_ansi("a\u{1b}(\nb\u{1b}(\u{1b}[mc"), "a\nbc");
    }

    #[test]
    fn plain_text_and_odd_endings() {
        assert_eq!(strip_ansi("no escapes: é ✓"), "no escapes: é ✓");
        assert_eq!(strip_ansi("x\u{1b}"), "x");
        assert_eq!(strip_ansi("x\u{1b}[31"), "x");
        assert_eq!(strip_ansi("x\u{1b}]8;;http://a"), "x");
        assert_eq!(strip_ansi("a\u{1b}cb"), "ab");
    }

    #[test]
    fn a_character_no_sequence_holds_is_kept() {
        for (text, want) in [
            ("a\u{1b}\nb", "a\nb"),
            ("a\u{1b}\u{1b}[31mb", "ab"),
            ("a\u{1b}éb", "aéb"),
            ("a\u{1b}\u{7f}b", "a\u{7f}b"),
            ("a\u{1b}[3\nmain", "a\nmain"),
            ("a\u{1b}[3\u{1b}[1mb", "ab"),
            ("a\u{1b}[3éb", "aéb"),
        ] {
            assert_eq!(strip_ansi(text), want, "{text:?}");
        }
    }
}
