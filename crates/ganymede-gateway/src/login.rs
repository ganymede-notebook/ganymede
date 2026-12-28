//! Signing in to another Jupyter server: what a mounted machine
//! ([`crate::mount`]) and a gateway ([`crate::Gateway`]) send to prove who
//! they are. A token, or a password that logs in at the server's `login`
//! page the way a browser does at a stock `jupyter_server`, keeping the
//! session cookies in memory only and logging in again when the server
//! says the session has ended.
//!
//! Nothing here is `Debug`, so the password and the cookies are never
//! printed.

use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The shortest cookie or XSRF value [`SignIn::scrub`] takes out: a shorter
/// one is no secret, and replacing it would mangle the text.
const SCRUBBED: usize = 8;

/// What is sent to prove who we are.
pub(crate) enum Credential {
    /// Only the client header (a tailnet identity may let it in).
    None,
    /// `Authorization: token ...`.
    Token(String),
    /// Logs in at `login`, and sends the session.
    Password(String),
}

/// One server's credential, the HTTP client that reaches it, and the
/// session of a password.
pub(crate) struct SignIn {
    /// Starts the error messages: `machine lab`, or `gateway`.
    label: String,
    /// The `Ganymede-Client` value.
    client: &'static str,
    /// Ends in `/`.
    pub(crate) base: reqwest::Url,
    pub(crate) http: reqwest::Client,
    credential: Credential,
    /// How long the server has to answer a login request.
    pub(crate) response_timeout: Duration,
    /// How long after a refused login none is tried, and the least time
    /// between two logins made because a session was turned down.
    pub(crate) retry_delay: Duration,
    /// Set for a gateway, which its own timer asks to try again: a
    /// password the server says no to is never sent again, and any other
    /// failed login says what answered, or why nothing did.
    pub(crate) refusal_is_final: bool,
    state: tokio::sync::Mutex<LoginState>,
    /// The last session made, for [`SignIn::scrub`], which can't wait for
    /// `state`.
    current: std::sync::Mutex<Option<Arc<Session>>>,
}

/// The session of a password, behind a lock a login holds, so requests
/// that arrive during it wait for it and share its outcome.
#[derive(Default)]
struct LoginState {
    session: Option<Arc<Session>>,
    /// Of the last session made; the next is one more.
    generation: u64,
    /// When, and why, the last login was refused.
    refused: Option<(Instant, String)>,
    /// Why the server said no to the password, when that is final.
    denied: Option<String>,
    /// When the last login made because the server turned a session down
    /// (not the first one): the next is not made before `retry_delay` has
    /// passed, whatever turns it down, so a path that answers 403 to any
    /// session costs one login in that time and not one per request.
    last_relogin: Option<Instant>,
}

/// What a login gave: the cookies and the XSRF token to send.
pub(crate) struct Session {
    pub(crate) generation: u64,
    /// When the login that made it finished.
    created: Instant,
    /// `name=value; ...` of every cookie the server set.
    cookie: HeaderValue,
    xsrf: HeaderValue,
    /// Whether the server has accepted it once, so an `401` or `403` is
    /// an ended session and not a login that never worked. One that was
    /// never accepted and is older than `retry_delay` counts as ended
    /// too ([`SignIn::may_relogin`]).
    pub(crate) accepted: AtomicBool,
}

/// Why a login or its wait did not give a session.
pub(crate) enum LoginError {
    /// The machine was removed or replaced.
    Removed,
    /// No session: the server has no password login, or its answer was
    /// neither a session nor a clear no. Not tried again for the retry
    /// delay.
    Refused(String),
    /// The server said no to the password: the login form again, or a 401
    /// or 403. As [`LoginError::Refused`], or never tried again when
    /// `refusal_is_final`.
    Denied(String),
    /// A session was turned down, but a login was made for that less than
    /// `retry_delay` ago: none is made, and the caller gets the server's
    /// own answer.
    TooSoon,
    Unreachable(String),
    TimedOut(String),
}

impl SignIn {
    /// For the server at `base`, which ends in `/`. A redirect is followed
    /// only when `follow_redirects`.
    pub(crate) fn new(
        label: String,
        client: &'static str,
        base: reqwest::Url,
        tls: &rustls::ClientConfig,
        follow_redirects: bool,
        credential: Credential,
    ) -> Result<SignIn, reqwest::Error> {
        let mut http = reqwest::Client::builder()
            .tls_backend_preconfigured(tls.clone())
            .connect_timeout(Duration::from_secs(10));
        if !follow_redirects {
            http = http.redirect(reqwest::redirect::Policy::none());
        }
        Ok(SignIn {
            label,
            client,
            base,
            http: http.build()?,
            credential,
            response_timeout: crate::mount::RESPONSE_TIMEOUT,
            retry_delay: crate::mount::LOGIN_RETRY_DELAY,
            refusal_is_final: false,
            state: Default::default(),
            current: Default::default(),
        })
    }

    pub(crate) fn has_password(&self) -> bool {
        matches!(self.credential, Credential::Password(_))
    }

    pub(crate) fn token(&self) -> Option<&str> {
        match &self.credential {
            Credential::Token(t) => Some(t),
            _ => None,
        }
    }

    /// Adds the credentials to `headers`: the client header, a token, and
    /// with a session its cookies and XSRF token, which `jupyter_server`
    /// checks on every change (and on `files` and `nbconvert`), never an
    /// `Authorization` header.
    pub(crate) fn credentials(
        &self,
        headers: &mut HeaderMap,
        session: Option<&Session>,
    ) -> Result<(), String> {
        headers.insert(
            HeaderName::from_static("ganymede-client"),
            HeaderValue::from_static(self.client),
        );
        if let Credential::Token(t) = &self.credential {
            let mut v = HeaderValue::from_str(&format!("token {t}")).map_err(|e| e.to_string())?;
            v.set_sensitive(true);
            headers.insert(reqwest::header::AUTHORIZATION, v);
        }
        if let Some(s) = session {
            headers.insert(reqwest::header::COOKIE, s.cookie.clone());
            headers.insert(HeaderName::from_static("x-xsrftoken"), s.xsrf.clone());
        }
        Ok(())
    }

    /// The session to send, logging in when there is none: None without a
    /// password. `expired` is the generation of a session the server just
    /// turned down; it is dropped if it is still the current one, so a
    /// request that waited behind another's login uses that login's session
    /// and does not log in again. One login at a time.
    pub(crate) async fn session(
        &self,
        expired: Option<u64>,
    ) -> Result<Option<Arc<Session>>, LoginError> {
        let Credential::Password(password) = &self.credential else {
            return Ok(None);
        };
        let mut st = self.state.lock().await;
        if let Some(g) = expired {
            if st.session.as_ref().is_some_and(|s| s.generation == g) {
                // At most one such login per `retry_delay`.
                if st
                    .last_relogin
                    .is_some_and(|at| at.elapsed() < self.retry_delay)
                {
                    return Err(LoginError::TooSoon);
                }
                st.session = None;
                st.last_relogin = Some(Instant::now());
            }
        }
        if let Some(s) = &st.session {
            return Ok(Some(s.clone()));
        }
        if let Some(why) = &st.denied {
            return Err(LoginError::Denied(why.clone()));
        }
        if let Some((at, why)) = &st.refused {
            if at.elapsed() < self.retry_delay {
                return Err(LoginError::Refused(why.clone()));
            }
        }
        match self.login(password).await {
            Ok((cookie, xsrf)) => {
                st.generation += 1;
                let session = Arc::new(Session {
                    generation: st.generation,
                    created: Instant::now(),
                    cookie,
                    xsrf,
                    accepted: AtomicBool::new(false),
                });
                st.session = Some(session.clone());
                *self.current.lock().unwrap_or_else(|e| e.into_inner()) = Some(session.clone());
                Ok(Some(session))
            }
            Err(e) => {
                match &e {
                    LoginError::Denied(why) if self.refusal_is_final => {
                        st.denied = Some(why.clone());
                    }
                    LoginError::Refused(why) | LoginError::Denied(why) => {
                        st.refused = Some((Instant::now(), why.clone()));
                    }
                    _ => {}
                }
                Err(e)
            }
        }
    }

    /// [`SignIn::session`] in a task of its own, so a login that has begun
    /// ends, and what it gave is kept, when the caller is dropped: a
    /// refusal that is final would be lost, and the password sent again.
    pub(crate) async fn session_to_the_end(
        self: &Arc<Self>,
        expired: Option<u64>,
    ) -> Result<Option<Arc<Session>>, LoginError> {
        if !self.has_password() {
            return Ok(None);
        }
        let sign_in = self.clone();
        tokio::spawn(async move { sign_in.session(expired).await })
            .await
            .unwrap_or_else(|e| Err(LoginError::Unreachable(format!("{}: {e}", self.label))))
    }

    /// Logs in as `jupyter_server` 2.x has it: `GET login` sets the
    /// `_xsrf` cookie, and `POST login` with the password and that token
    /// in the form answers a 302 with the login cookie. Neither response
    /// goes any further.
    async fn login(&self, password: &str) -> Result<(HeaderValue, HeaderValue), LoginError> {
        let url = self
            .base
            .join("login")
            .map_err(|e| LoginError::Unreachable(format!("{} {e}", self.label)))?;
        let mut jar = Jar::default();
        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static("ganymede-client"),
            HeaderValue::from_static(self.client),
        );
        let page = self
            .login_send(self.http.get(url.clone()).headers(headers.clone()))
            .await?;
        jar.absorb(page.headers());
        let no_login = || {
            LoginError::Refused(format!(
                "{} does not offer a password login at {}",
                self.label,
                url.path()
            ))
        };
        // A gateway says what answered, such as a proxy's 502.
        if self.refusal_is_final && page.status() != reqwest::StatusCode::OK {
            return Err(LoginError::Refused(format!(
                "{}: the login at {} answered {}",
                self.label,
                url.path(),
                page.status()
            )));
        }
        let xsrf = match jar.get("_xsrf") {
            Some(x) if page.status() == reqwest::StatusCode::OK => x.to_string(),
            _ => return Err(no_login()),
        };
        drop(page);
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-www-form-urlencoded"),
        );
        headers.insert(
            reqwest::header::COOKIE,
            jar.header().map_err(|_| no_login())?,
        );
        let body = format!(
            "password={}&_xsrf={}",
            form_encode(password),
            form_encode(&xsrf)
        );
        let done = self
            .login_send(self.http.post(url.clone()).headers(headers).body(body))
            .await?;
        jar.absorb(done.headers());
        // A 302 that sets a cookie besides `_xsrf` is the login; the
        // form again (200), or 401 or 403, is the server saying no.
        let status = done.status();
        let granted = status.is_redirection() && jar.0.keys().any(|n| n != "_xsrf");
        drop(done);
        if !granted {
            let refused = format!("{} refused the password", self.label);
            return Err(if matches!(status.as_u16(), 200 | 401 | 403) {
                LoginError::Denied(refused)
            } else if self.refusal_is_final {
                LoginError::Refused(format!(
                    "{}: the login at {} gave no session ({status})",
                    self.label,
                    url.path()
                ))
            } else {
                LoginError::Refused(refused)
            });
        }
        let cookie = jar.header().map_err(|_| no_login())?;
        let mut xsrf =
            HeaderValue::from_str(jar.get("_xsrf").unwrap_or(&xsrf)).map_err(|_| no_login())?;
        xsrf.set_sensitive(true);
        Ok((cookie, xsrf))
    }

    /// Sends a login request within the response timeout.
    async fn login_send(
        &self,
        req: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, LoginError> {
        match tokio::time::timeout(self.response_timeout, req.send()).await {
            Err(_) => Err(LoginError::TimedOut(format!(
                "{} did not answer within {} seconds",
                self.label,
                self.response_timeout.as_secs().max(1)
            ))),
            Ok(Err(e)) => Err(LoginError::Unreachable(format!(
                "{} is unreachable: {}",
                self.label,
                if self.refusal_is_final {
                    crate::causes(&e.without_url())
                } else {
                    describe(e)
                }
            ))),
            Ok(Ok(r)) => Ok(r),
        }
    }

    /// Whether a response says the session it was sent with is over: 401
    /// or 403, or a redirect to this server's `login`.
    pub(crate) fn turned_down(&self, status: reqwest::StatusCode, headers: &HeaderMap) -> bool {
        matches!(status.as_u16(), 401 | 403) || self.sent_to_login(status, headers)
    }

    /// Whether a response redirects to this server's `login`.
    pub(crate) fn sent_to_login(&self, status: reqwest::StatusCode, headers: &HeaderMap) -> bool {
        status.is_redirection()
            && headers
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .and_then(|l| self.base.join(l).ok())
                .is_some_and(|l| {
                    l.host_str() == self.base.host_str()
                        && l.port_or_known_default() == self.base.port_or_known_default()
                        && l.path() == format!("{}login", self.base.path())
                })
    }

    /// Whether a session the server turned down is over, so that another
    /// login may help: one it accepted before, or one that never worked but
    /// is older than the retry delay. A fresh one that never worked is
    /// not helped by another login (and a server that denies every session
    /// would be logged in to for every request).
    pub(crate) fn may_relogin(&self, s: &Session) -> bool {
        s.accepted.load(Ordering::Relaxed) || s.created.elapsed() >= self.retry_delay
    }

    /// `text`, something the server said, without the password and the
    /// current session's cookies and XSRF token, in the forms of
    /// [`echoed`]. Not for this module's own messages, which hold none of
    /// them and which a password such as `password` would mangle.
    pub(crate) fn scrub(&self, text: &str) -> String {
        let Credential::Password(password) = &self.credential else {
            return text.to_string();
        };
        let mut secrets = echoed(password);
        let current = self.current.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = current.as_ref() {
            let cookie = s.cookie.to_str().unwrap_or_default();
            let values = cookie.split("; ").filter_map(|c| c.split_once('='));
            let session = values
                .map(|(_, v)| v)
                .chain(s.xsrf.to_str().ok())
                .filter(|v| v.len() >= SCRUBBED);
            secrets.extend(echoed(cookie));
            secrets.extend(session.flat_map(echoed));
        }
        // Longest first, so one that holds another is taken out whole.
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
        secrets
            .iter()
            .filter(|s| !s.is_empty())
            .fold(text.to_string(), |t, s| t.replace(s.as_str(), ""))
    }
}

/// The forms a server may repeat `secret` in: as it is and without the
/// double quotes around it (Tornado quotes a cookie value with a `=` in
/// it), each also JSON-escaped, form-encoded (as the login form sends the
/// password) and percent-encoded.
fn echoed(secret: &str) -> Vec<String> {
    let unquoted = secret.strip_prefix('"').and_then(|s| s.strip_suffix('"'));
    let mut forms = Vec::new();
    for s in std::iter::once(secret).chain(unquoted) {
        let json = serde_json::Value::from(s).to_string();
        let form = form_encode(s);
        forms.push(s.to_string());
        forms.push(json[1..json.len() - 1].to_string());
        // Only a space becomes a `+`: a `+` itself is `%2B`.
        forms.push(form.replace('+', "%20"));
        forms.push(form);
    }
    forms
}

/// A transport failure in words, without the URL.
pub(crate) fn describe(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".into()
    } else if e.is_connect() {
        "connection failed".into()
    } else {
        e.without_url().to_string()
    }
}

// ----- the login's cookies ------------------------------------------------------------

/// The cookies a machine has set: name and value, nothing of their other
/// attributes but expiry. Not `Debug`.
#[derive(Default)]
struct Jar(BTreeMap<String, String>);

impl Jar {
    fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name).map(String::as_str)
    }

    /// Takes every `Set-Cookie` of a response.
    fn absorb(&mut self, headers: &HeaderMap) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64);
        for v in headers.get_all(reqwest::header::SET_COOKIE) {
            if let Ok(line) = v.to_str() {
                self.set(line, now);
            }
        }
    }

    /// One `Set-Cookie` line: stored, or removed when it has expired
    /// (`Max-Age` of 0 or less, or else an `Expires` that has passed).
    fn set(&mut self, line: &str, now: i64) {
        let mut parts = line.split(';');
        let Some((name, value)) = parts.next().and_then(|p| p.split_once('=')) else {
            return;
        };
        let (name, value) = (name.trim(), value.trim());
        if name.is_empty() {
            return;
        }
        let (mut max_age, mut expires) = (None, None);
        for attr in parts {
            let (k, v) = attr.split_once('=').unwrap_or((attr, ""));
            match k.trim().to_ascii_lowercase().as_str() {
                "max-age" => max_age = v.trim().parse::<i64>().ok(),
                "expires" => expires = http_date(v.trim()),
                _ => {}
            }
        }
        let gone = match max_age {
            Some(m) => m <= 0,
            None => expires.is_some_and(|e| e <= now),
        };
        if gone {
            self.0.remove(name);
        } else {
            self.0.insert(name.to_string(), value.to_string());
        }
    }

    /// The `Cookie` header value, `name=value; ...`.
    fn header(&self) -> Result<HeaderValue, ()> {
        let line = self
            .0
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ");
        let mut v = HeaderValue::from_str(&line).map_err(|_| ())?;
        v.set_sensitive(true);
        Ok(v)
    }
}

/// Seconds since the epoch of an HTTP date such as
/// `Thu, 01 Jan 1970 00:00:00 GMT` (or with dashes), in UTC.
fn http_date(s: &str) -> Option<i64> {
    let t: Vec<&str> = s
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let (day, month, year, h, m, sec) = match t.as_slice() {
        [_, d, mon, y, h, m, s, ..] => (d, mon, y, h, m, s),
        _ => return None,
    };
    let day: i64 = day.parse().ok()?;
    let month = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ]
    .iter()
    .position(|n| month.to_ascii_lowercase().starts_with(n))? as i64
        + 1;
    let mut year: i64 = year.parse().ok()?;
    if year < 70 {
        year += 2000;
    } else if year < 100 {
        year += 1900;
    }
    let (h, m, sec): (i64, i64, i64) = (h.parse().ok()?, m.parse().ok()?, sec.parse().ok()?);
    // Days from the civil date (Howard Hinnant's algorithm).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + h * 3600 + m * 60 + sec)
}

/// `s` as an `application/x-www-form-urlencoded` value.
fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' | b'*' | b'-' | b'.' | b'_' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_jar_keeps_cookies_and_honors_expiry() {
        let mut jar = Jar::default();
        let now = http_date("Mon, 07 Dec 2026 12:00:00 GMT").unwrap();
        jar.set("_xsrf=2|a|b|1; Path=/user/alice/; HttpOnly", now);
        jar.set("username-h-1=\"2|1:0|x\"; Path=/; Max-Age=100", now);
        jar.set("other=1; Expires=Tue, 08 Dec 2026 12:00:00 GMT", now);
        jar.set("junk", now);
        jar.set("=nameless", now);
        assert_eq!(jar.get("_xsrf"), Some("2|a|b|1"));
        assert_eq!(
            jar.header().unwrap().to_str().unwrap(),
            "_xsrf=2|a|b|1; other=1; username-h-1=\"2|1:0|x\""
        );
        // Deleted by Max-Age of 0, by a past Expires, and Max-Age wins.
        jar.set("other=; Max-Age=0", now);
        assert_eq!(jar.get("other"), None);
        jar.set("_xsrf=; Expires=Thu, 01 Jan 1970 00:00:00 GMT", now);
        assert_eq!(jar.get("_xsrf"), None);
        jar.set(
            "a=1; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
            now,
        );
        assert_eq!(jar.get("a"), Some("1"));
        jar.set("a=1; Max-Age=-1", now);
        assert_eq!(jar.get("a"), None);
    }

    #[test]
    fn http_dates_parse() {
        assert_eq!(http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(http_date("Sun, 06-Nov-94 08:49:37 GMT"), Some(784_111_777));
        assert_eq!(http_date("tomorrow"), None);
    }

    /// A sign-in with `password`, logged in with `cookie` and `xsrf`.
    fn signed_in(password: &str, cookie: &str, xsrf: &str) -> SignIn {
        let tls = crate::tls_config().unwrap();
        let sign_in = SignIn::new(
            "gateway".into(),
            "test",
            reqwest::Url::parse("http://h/").unwrap(),
            &tls,
            false,
            Credential::Password(password.into()),
        )
        .unwrap();
        *sign_in.current.lock().unwrap() = Some(Arc::new(Session {
            generation: 1,
            created: Instant::now(),
            cookie: HeaderValue::from_str(cookie).unwrap(),
            xsrf: HeaderValue::from_str(xsrf).unwrap(),
            accepted: AtomicBool::new(false),
        }));
        sign_in
    }

    #[test]
    fn each_form_of_a_secret_is_taken_out() {
        let sign_in = signed_in(r#"a "b" c"#, r#"user="2|1:0|ab==""#, "xsrf-value");
        for text in [
            // The password: as is, JSON, form and percent-encoded.
            r#"a "b" c"#,
            r#"a \"b\" c"#,
            "a+%22b%22+c",
            "a%20%22b%22%20c",
            // The cookie value: the same, with and without its quotes.
            r#""2|1:0|ab==""#,
            r#"\"2|1:0|ab==\""#,
            "%222%7C1%3A0%7Cab%3D%3D%22",
            "2|1:0|ab==",
            "2%7C1%3A0%7Cab%3D%3D",
        ] {
            assert_eq!(sign_in.scrub(&format!("[{text}]")), "[]", "{text}");
        }
    }

    #[test]
    fn a_short_cookie_value_is_left_and_the_longest_secret_goes_first() {
        let sign_in = signed_in("value", "a=1234567; session=value-12", "12345678");
        // Under eight characters is no secret; eight is.
        assert_eq!(sign_in.scrub("1234567 12345678"), "1234567 ");
        // The password is part of the value, and the value part of the
        // cookie line.
        assert_eq!(sign_in.scrub("[value-12]"), "[]");
        assert_eq!(sign_in.scrub("[a=1234567; session=value-12]"), "[]");
    }

    #[test]
    fn form_values_are_encoded() {
        assert_eq!(form_encode("pw"), "pw");
        assert_eq!(form_encode("a b&c=d+é%"), "a+b%26c%3Dd%2B%C3%A9%25");
    }
}
