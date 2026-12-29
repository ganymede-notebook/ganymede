//! The LSP's glob patterns, as a server registers them for the files it
//! wants to hear of: `*`, `?`, `**`, `{a,b}`, `[a-z]` and `[!a-z]`, with
//! `/` as the separator on every platform. Written here rather than taken
//! from `globset`, which would bring `bstr` with it.

use std::borrow::Cow;

/// The most alternatives a pattern's braces may expand to, and the longest
/// pattern read. A server's patterns are far below both.
const MAX_ALTERNATIVES: usize = 256;
const MAX_LENGTH: usize = 4096;

#[derive(Debug, Clone)]
pub(crate) struct Glob {
    /// One per way of choosing from the braces.
    alternatives: Vec<Alternative>,
}

#[derive(Debug, Clone)]
struct Alternative {
    /// Whether it starts with `/` or a drive: a whole path's.
    absolute: bool,
    segments: Vec<Segment>,
}

/// A path split for matching: its segments' characters.
pub(crate) type Names = Vec<Vec<char>>;

/// Splits `path`, with `/` between its segments, to match it.
pub(crate) fn split(path: &str) -> Names {
    lower_drive(path)
        .split('/')
        .map(|n| n.chars().collect())
        .collect()
}

/// `path` with its drive letter, if it starts with one, in lower case: the
/// letter's case says nothing.
fn lower_drive(path: &str) -> Cow<'_, str> {
    match path.as_bytes() {
        [drive, b':', ..] if drive.is_ascii_uppercase() => {
            let mut path = path.to_owned();
            if let Some(letter) = path.get_mut(..1) {
                letter.make_ascii_lowercase();
            }
            path.into()
        }
        _ => path.into(),
    }
}

#[derive(Debug, Clone)]
enum Segment {
    /// `**`: any number of segments, none included.
    Globstar,
    Name(Vec<Token>),
}

#[derive(Debug, Clone)]
enum Token {
    Star,
    Any,
    Char(char),
    Class {
        negated: bool,
        ranges: Vec<(char, char)>,
    },
}

impl Glob {
    /// `None` for a pattern that can't be read.
    pub(crate) fn new(pattern: &str) -> Option<Self> {
        if pattern.len() > MAX_LENGTH {
            return None;
        }
        // Windows paths in a pattern: `\` is no escape in the LSP's globs.
        let pattern = if cfg!(windows) {
            pattern.replace('\\', "/")
        } else {
            pattern.to_owned()
        };
        let mut expanded = Vec::new();
        expand(&pattern, &mut expanded)?;
        let alternatives = expanded
            .iter()
            .map(|p| {
                let p = lower_drive(p);
                Some(Alternative {
                    absolute: p.starts_with('/') || matches!(p.as_bytes(), [_, b':', b'/', ..]),
                    segments: p.split('/').map(segment).collect::<Option<_>>()?,
                })
            })
            .collect::<Option<_>>()?;
        Some(Glob { alternatives })
    }

    /// Whether one of the `relative` paths (from a folder) or, for an
    /// alternative that names a whole path, of the `absolute` ones matches.
    pub(crate) fn matches(&self, relative: &[Names], absolute: &[Names]) -> bool {
        self.alternatives.iter().any(|alternative| {
            let paths = if alternative.absolute {
                absolute
            } else {
                relative
            };
            paths.iter().any(|names| {
                wildcard(
                    &alternative.segments,
                    names,
                    |s| matches!(s, Segment::Globstar),
                    |s, name| match s {
                        Segment::Globstar => true,
                        Segment::Name(tokens) => wildcard(
                            tokens,
                            name,
                            |t| matches!(t, Token::Star),
                            |t, c| t.takes(*c),
                        ),
                    },
                )
            })
        })
    }
}

impl Token {
    fn takes(&self, c: char) -> bool {
        match self {
            Token::Star | Token::Any => true,
            Token::Char(own) => *own == c,
            Token::Class { negated, ranges } => {
                ranges.iter().any(|&(a, b)| a <= c && c <= b) != *negated
            }
        }
    }
}

/// Whether all of `text` matches `pattern`, in which a star takes any
/// number of items and every other element exactly one. Backtracks only to
/// the last star, so the time is bounded by the two lengths' product.
fn wildcard<P, T>(
    pattern: &[P],
    text: &[T],
    is_star: impl Fn(&P) -> bool,
    takes: impl Fn(&P, &T) -> bool,
) -> bool {
    let (mut p, mut t) = (0, 0);
    // The element after the last star, and where its text began.
    let mut star: Option<(usize, usize)> = None;
    while let Some(item) = text.get(t) {
        match pattern.get(p) {
            Some(element) if is_star(element) => {
                p += 1;
                star = Some((p, t));
            }
            Some(element) if takes(element, item) => {
                p += 1;
                t += 1;
            }
            _ => {
                let Some((after, from)) = star else {
                    return false;
                };
                p = after;
                t = from + 1;
                star = Some((after, t));
            }
        }
    }
    pattern
        .get(p..)
        .is_some_and(|rest| rest.iter().all(is_star))
}

/// Writes out each choice of `pattern`'s braces; `None` when they don't
/// pair up or give too many.
fn expand(pattern: &str, into: &mut Vec<String>) -> Option<()> {
    let (mut depth, mut open, mut in_class) = (0_usize, 0, false);
    let mut commas = Vec::new();
    // Where a class's first member is: a `]` there is itself.
    let mut first = 0;
    for (i, c) in pattern.char_indices() {
        match c {
            ']' if in_class && i != first => in_class = false,
            '!' if in_class && i == first => first += 1,
            _ if in_class => {}
            '[' => {
                in_class = true;
                first = i + 1;
            }
            '{' => {
                if depth == 0 {
                    open = i;
                    commas.clear();
                }
                depth += 1;
            }
            ',' if depth == 1 => commas.push(i),
            '}' => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    let (before, after) = (pattern.get(..open)?, pattern.get(i + 1..)?);
                    let mut from = open + 1;
                    for to in commas.iter().copied().chain([i]) {
                        let choice = pattern.get(from..to)?;
                        expand(&format!("{before}{choice}{after}"), into)?;
                        from = to + 1;
                    }
                    return Some(());
                }
            }
            _ => {}
        }
    }
    if depth != 0 || into.len() >= MAX_ALTERNATIVES {
        return None;
    }
    into.push(pattern.to_owned());
    Some(())
}

/// One segment's tokens; `None` when a class isn't closed.
fn segment(text: &str) -> Option<Segment> {
    if text == "**" {
        return Some(Segment::Globstar);
    }
    let mut chars = text.chars().peekable();
    let mut tokens = Vec::new();
    while let Some(c) = chars.next() {
        tokens.push(match c {
            '*' => Token::Star,
            '?' => Token::Any,
            '[' => {
                let negated = chars.next_if_eq(&'!').is_some();
                let mut ranges = Vec::new();
                loop {
                    let from = chars.next()?;
                    // A `]` first in a class is itself.
                    if from == ']' && !ranges.is_empty() {
                        break;
                    }
                    let mut to = from;
                    if chars.next_if_eq(&'-').is_some() {
                        match chars.peek()? {
                            // A `-` last in a class is itself.
                            ']' => ranges.push(('-', '-')),
                            _ => to = chars.next()?,
                        }
                    }
                    ranges.push((from, to));
                }
                Token::Class { negated, ranges }
            }
            c => Token::Char(c),
        });
    }
    Some(Segment::Name(tokens))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(pattern: &str, yes: &[&str], no: &[&str]) {
        let glob = Glob::new(pattern).unwrap_or_else(|| panic!("{pattern} unread"));
        for path in yes {
            assert!(matches(&glob, path), "{pattern} should match {path}");
        }
        for path in no {
            assert!(!matches(&glob, path), "{pattern} shouldn't match {path}");
        }
    }

    fn matches(glob: &Glob, path: &str) -> bool {
        glob.matches(&[split(path)], &[split(path)])
    }

    /// Braces in a class are members of it, a `]` first in one too.
    #[test]
    fn braces_in_a_class() {
        check("[{}].rs", &["{.rs", "}.rs"], &["a.rs"]);
        check("{[,],b}", &[",", "b"], &["a"]);
        check("[]{]", &["]", "{"], &["a"]);
        check("[!]}]", &["a"], &["]", "}"]);
    }

    #[test]
    fn a_drive_letters_case_says_nothing() {
        check("C:/r/*.rs", &["c:/r/a.rs", "C:/r/a.rs"], &["d:/r/a.rs"]);
        check("c:/r/*.rs", &["C:/r/a.rs"], &["c:/R/a.rs"]);
    }

    /// Each brace alternative is a whole path's or a folder's by itself.
    #[test]
    fn absolute_is_decided_for_each_alternative() {
        let glob = Glob::new("{/r/*.rs,src/*.py}").unwrap();
        let takes =
            |relative: &str, absolute: &str| glob.matches(&[split(relative)], &[split(absolute)]);
        assert!(takes("a.rs", "/r/a.rs"));
        assert!(takes("src/a.py", "/r/src/a.py"));
        assert!(!takes("/r/a.rs", "/q/a.rs"));
        assert!(!takes("a.py", "src/a.py"));
    }

    #[test]
    fn the_lsps_globs() {
        check("**", &["a", "a/b/c.py"], &[]);
        check("**/*.py", &["a.py", "x/y/a.py"], &["a.pyi", "a.py/b"]);
        check("*.py", &["a.py", ".py"], &["x/a.py"]);
        check(
            "src/**",
            &["src/a", "src/a/b"],
            &["a/src/b", "other/src", "srca"],
        );
        check(
            "a/**/b",
            &["a/b", "a/x/b", "a/x/y/b"],
            &["a/x", "a/bx", "x/a/b"],
        );
        check("**/a/**/a", &["a/a", "x/a/y/a/z/a"], &["a", "a/b"]);
        check("a?c", &["abc", "aéc"], &["ac", "abbc", "a/c"]);
        check("*a*b", &["ab", "xaxab"], &["ba", "a/b"]);
        check(
            "**/{pyproject,ruff}.toml",
            &["ruff.toml", "p/pyproject.toml"],
            &["x.toml", "{pyproject,ruff}.toml"],
        );
        check("{a,b{c,d/e}}f", &["af", "bcf", "bd/ef"], &["abf", "bf"]);
        check("**/*.{ts,js}", &["a.ts", "b/a.js"], &["a.tsx"]);
        check("[a-c].rs", &["a.rs", "c.rs"], &["d.rs", "ab.rs"]);
        check("[!a-c].rs", &["d.rs"], &["a.rs", "/.rs"]);
        check("[]x-]", &["]", "x", "-"], &["a"]);
        check(
            "**/.ruff.toml",
            &[".ruff.toml", "a/.ruff.toml"],
            &["ruff.toml"],
        );
        check("/r/p/**/*.rs", &["/r/p/a.rs"], &["r/p/a.rs", "/r/q/a.rs"]);
    }

    #[test]
    fn a_pattern_that_cant_be_read() {
        for pattern in ["{a", "a}", "[a", "[", &"{a,b}".repeat(9), &"a".repeat(5000)] {
            assert!(Glob::new(pattern).is_none(), "{pattern}");
        }
    }
}
