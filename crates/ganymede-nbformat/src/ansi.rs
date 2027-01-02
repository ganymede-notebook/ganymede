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
/// - Any other `ESC x` pair. A lone `ESC` at the end is dropped.
///
/// An unterminated CSI or OSC sequence runs to the end of the text.
/// Intermediate bytes with no final byte after them go alone.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    out.extend(visible(s).map(|(_, _, c)| c));
    out
}

/// The characters of `s` that [`strip_ansi`] keeps, each with its byte
/// offset and length in `s`.
fn visible(s: &str) -> impl Iterator<Item = Piece> + '_ {
    read(s, usize::MAX, false)
}

/// [`strip_ansi`]'s reading of `s` for redaction, which differs in two
/// ways. An OSC that never ends is skipped alone, and the rest is read as
/// text. With `moves`, a CSI that moves the cursor or clears the screen
/// breaks the text, as an empty piece holding a newline: what is on
/// either side isn't one name.
pub(crate) fn shown(s: &str, moves: bool) -> impl Iterator<Item = Piece> + Clone + '_ {
    // Where the last OSC terminator starts, looked up once.
    let end = s.rfind('\u{7}').max(s.rfind("\u{1b}\\"));
    read(s, end.unwrap_or(0), moves)
}

/// An OSC that starts before `osc_end` runs to its terminator.
fn read(s: &str, osc_end: usize, moves: bool) -> impl Iterator<Item = Piece> + Clone + '_ {
    let mut chars = s.char_indices().peekable();
    std::iter::from_fn(move || loop {
        let (at, c) = chars.next()?;
        if c != '\u{1b}' {
            return Some((at, c.len_utf8(), c));
        }
        match chars.next().map(|(_, c)| c) {
            Some('[') => {
                for (_, c) in chars.by_ref() {
                    if ('\u{40}'..='\u{7e}').contains(&c) {
                        if moves && matches!(c, 'A'..='H' | 'J' | 'a' | 'd'..='f' | 's' | 'u' | '`')
                        {
                            return Some((at, 0, '\n'));
                        }
                        break;
                    }
                }
            }
            Some(']') if at < osc_end => {
                while let Some((_, c)) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' && chars.next_if(|&(_, c)| c == '\\').is_some() {
                        break;
                    }
                }
            }
            Some('\u{20}'..='\u{2f}') => {
                while chars
                    .next_if(|&(_, c)| ('\u{20}'..='\u{2f}').contains(&c))
                    .is_some()
                {}
                chars.next_if(|&(_, c)| ('\u{30}'..='\u{7e}').contains(&c));
            }
            _ => {}
        }
    })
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
}
