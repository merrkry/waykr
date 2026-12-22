//! Pure-Rust WHATWG URL Living Standard parser, serializer, setters, and
//! `application/x-www-form-urlencoded` codec.
//!
//! Reference: <https://url.spec.whatwg.org/>

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use idna::uts46::{AsciiDenyList, DnsLength, Hyphens, Uts46};

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct UrlParseError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Host {
    Domain(String),
    Opaque(String),
    Ipv4(u32),
    Ipv6([u16; 8]),
    Empty,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UrlPath {
    Opaque(String),
    Segments(Vec<String>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UrlRecord {
    pub scheme: String,
    pub username: String,
    pub password: String,
    pub host: Option<Host>,
    pub port: Option<u16>,
    pub path: UrlPath,
    pub query: Option<String>,
    pub fragment: Option<String>,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum StateOverride {
    SchemeStart,
    Host,
    Hostname,
    Port,
    PathStart,
    Query,
    Fragment,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum State {
    SchemeStart,
    Scheme,
    NoScheme,
    SpecialRelativeOrAuthority,
    PathOrAuthority,
    Relative,
    RelativeSlash,
    SpecialAuthoritySlashes,
    SpecialAuthorityIgnoreSlashes,
    Authority,
    Host,
    Hostname,
    Port,
    File,
    FileSlash,
    FileHost,
    PathStart,
    Path,
    OpaquePath,
    Query,
    Fragment,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum EncodeSet {
    C0Control,
    Fragment,
    Query,
    SpecialQuery,
    Path,
    Userinfo,
}

#[inline]
pub fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "ftp" => Some(21),
        "http" | "ws" => Some(80),
        "https" | "wss" => Some(443),
        _ => None,
    }
}

#[inline]
pub fn is_special_scheme(scheme: &str) -> bool {
    matches!(scheme, "ftp" | "file" | "http" | "https" | "ws" | "wss")
}

#[inline]
fn is_c0_or_space(c: char) -> bool {
    (c as u32) <= 0x20
}

#[inline]
fn is_tab_or_newline(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r')
}

#[inline]
fn is_forbidden_host_byte(b: u8) -> bool {
    matches!(
        b,
        0x00 | 0x09
            | 0x0A
            | 0x0D
            | b' '
            | b'#'
            | b'/'
            | b':'
            | b'<'
            | b'>'
            | b'?'
            | b'@'
            | b'['
            | b'\\'
            | b']'
            | b'^'
            | b'|'
    )
}

#[inline]
fn is_forbidden_domain_byte(b: u8) -> bool {
    is_forbidden_host_byte(b) || b <= 0x1F || b == b'%' || b == 0x7F
}

#[inline]
fn should_percent_encode(b: u8, set: EncodeSet) -> bool {
    if b <= 0x1F || b > 0x7E {
        return true;
    }
    match set {
        EncodeSet::C0Control => false,
        EncodeSet::Fragment => matches!(b, b' ' | b'"' | b'<' | b'>' | b'`'),
        EncodeSet::Query => matches!(b, b' ' | b'"' | b'#' | b'<' | b'>'),
        EncodeSet::SpecialQuery => matches!(b, b' ' | b'"' | b'#' | b'\'' | b'<' | b'>'),
        EncodeSet::Path => matches!(
            b,
            b' ' | b'"' | b'#' | b'<' | b'>' | b'?' | b'^' | b'`' | b'{' | b'}'
        ),
        EncodeSet::Userinfo => matches!(
            b,
            b' ' | b'"'
                | b'#'
                | b'<'
                | b'>'
                | b'?'
                | b'^'
                | b'`'
                | b'{'
                | b'}'
                | b'/'
                | b':'
                | b';'
                | b'='
                | b'@'
                | b'['
                | b'\\'
                | b']'
                | b'|'
        ),
    }
}

const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn percent_encode_byte(out: &mut String, b: u8) {
    out.push('%');
    out.push(HEX_UPPER[(b >> 4) as usize] as char);
    out.push(HEX_UPPER[(b & 0x0F) as usize] as char);
}

fn push_utf8_percent_encoded_char(out: &mut String, c: char, set: EncodeSet) {
    let mut buf = [0u8; 4];
    for &b in c.encode_utf8(&mut buf).as_bytes() {
        if should_percent_encode(b, set) {
            percent_encode_byte(out, b);
        } else {
            out.push(b as char);
        }
    }
}

fn utf8_percent_encode(input: &str, set: EncodeSet) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if should_percent_encode(b, set) {
            percent_encode_byte(&mut out, b);
        } else {
            out.push(b as char);
        }
    }
    out
}

#[inline]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'A'..=b'F' => Some(b - b'A' + 10),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn percent_decode_bytes(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < input.len() {
        if input[i] == b'%'
            && i + 2 < input.len()
            && let (Some(hi), Some(lo)) = (hex_val(input[i + 1]), hex_val(input[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

fn is_windows_drive_letter(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && matches!(b[1], b':' | b'|')
}

fn is_normalized_windows_drive_letter(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn starts_with_windows_drive_letter(chars: &[char], idx: usize) -> bool {
    if idx + 2 > chars.len() {
        return false;
    }
    if !chars[idx].is_ascii_alphabetic() || !matches!(chars[idx + 1], ':' | '|') {
        return false;
    }
    if idx + 2 == chars.len() {
        return true;
    }
    matches!(chars[idx + 2], '/' | '\\' | '?' | '#')
}

fn is_single_dot_segment(s: &str) -> bool {
    s == "." || s.eq_ignore_ascii_case("%2e")
}

fn is_double_dot_segment(s: &str) -> bool {
    s == ".."
        || s.eq_ignore_ascii_case(".%2e")
        || s.eq_ignore_ascii_case("%2e.")
        || s.eq_ignore_ascii_case("%2e%2e")
}

fn serialize_ipv4(ip: u32) -> String {
    format!(
        "{}.{}.{}.{}",
        (ip >> 24) & 0xFF,
        (ip >> 16) & 0xFF,
        (ip >> 8) & 0xFF,
        ip & 0xFF
    )
}

fn serialize_ipv6(addr: &[u16; 8]) -> String {
    // Find longest run of 0s of length > 1.
    let mut best_start = None;
    let mut best_len = 1usize;
    let mut i = 0;
    while i < 8 {
        if addr[i] == 0 {
            let start = i;
            while i < 8 && addr[i] == 0 {
                i += 1;
            }
            let len = i - start;
            if len > best_len {
                best_len = len;
                best_start = Some(start);
            }
        } else {
            i += 1;
        }
    }
    let mut out = String::from("[");
    let mut ignore0 = false;
    for (idx, &piece) in addr.iter().enumerate() {
        if ignore0 && piece == 0 {
            continue;
        } else if ignore0 {
            ignore0 = false;
        }
        if best_start == Some(idx) {
            out.push_str(if idx == 0 { "::" } else { ":" });
            ignore0 = true;
            continue;
        }
        let _ = core::fmt::Write::write_fmt(&mut out, format_args!("{piece:x}"));
        if idx != 7 {
            out.push(':');
        }
    }
    out.push(']');
    out
}

impl Host {
    pub fn serialize(&self) -> String {
        match self {
            Host::Domain(s) | Host::Opaque(s) => s.clone(),
            Host::Ipv4(ip) => serialize_ipv4(*ip),
            Host::Ipv6(addr) => serialize_ipv6(addr),
            Host::Empty => String::new(),
        }
    }
}

fn parse_ipv4_number(input: &str) -> Option<u64> {
    if input.is_empty() {
        return None;
    }
    let mut s = input;
    let mut radix: u32 = 10;
    if s.len() >= 2 && (s.starts_with("0x") || s.starts_with("0X")) {
        s = &s[2..];
        radix = 16;
    } else if s.len() >= 2 && s.starts_with('0') {
        s = &s[1..];
        radix = 8;
    }
    if s.is_empty() {
        return Some(0);
    }
    let mut val: u64 = 0;
    for b in s.bytes() {
        let d = match b {
            b'0'..=b'9' => (b - b'0') as u32,
            b'a'..=b'f' => (b - b'a' + 10) as u32,
            b'A'..=b'F' => (b - b'A' + 10) as u32,
            _ => return None,
        };
        if d >= radix {
            return None;
        }
        val = val.checked_mul(radix as u64)?.checked_add(d as u64)?;
    }
    Some(val)
}

fn ends_in_a_number(input: &str) -> bool {
    let mut parts: Vec<&str> = input.split('.').collect();
    if parts.last() == Some(&"") {
        if parts.len() == 1 {
            return false;
        }
        parts.pop();
    }
    let last = match parts.last() {
        Some(l) => *l,
        None => return false,
    };
    if !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    if let Some(hex) = last.strip_prefix("0x").or_else(|| last.strip_prefix("0X"))
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return true;
    }
    false
}

fn parse_ipv4(input: &str) -> Result<u32, ()> {
    let mut parts: Vec<&str> = input.split('.').collect();
    if parts.last() == Some(&"") && parts.len() > 1 {
        parts.pop();
    }
    if parts.len() > 4 {
        return Err(());
    }
    let mut numbers = Vec::with_capacity(parts.len());
    for part in parts {
        let n = parse_ipv4_number(part).ok_or(())?;
        numbers.push(n);
    }
    for &n in &numbers[..numbers.len() - 1] {
        if n > 255 {
            return Err(());
        }
    }
    let limit = 256u64.pow((5 - numbers.len()) as u32);
    if *numbers.last().unwrap() >= limit {
        return Err(());
    }
    let mut ipv4 = numbers.pop().unwrap();
    for (i, n) in numbers.into_iter().enumerate() {
        ipv4 += n * 256u64.pow((3 - i) as u32);
    }
    Ok(ipv4 as u32)
}

fn parse_ipv6(input: &str) -> Result<[u16; 8], ()> {
    let bytes = input.as_bytes();
    let mut address = [0u16; 8];
    let mut piece_idx: usize = 0;
    let mut compress: Option<usize> = None;
    let mut i: usize = 0;

    if bytes.get(i) == Some(&b':') {
        if bytes.get(i + 1) != Some(&b':') {
            return Err(());
        }
        i += 2;
        piece_idx += 1;
        compress = Some(piece_idx);
    }

    while i < bytes.len() {
        if piece_idx == 8 {
            return Err(());
        }
        if bytes[i] == b':' {
            if compress.is_some() {
                return Err(());
            }
            i += 1;
            piece_idx += 1;
            compress = Some(piece_idx);
            continue;
        }
        let mut value: u16 = 0;
        let mut length: usize = 0;
        while length < 4 && i < bytes.len() {
            if let Some(d) = hex_val(bytes[i]) {
                value = value * 16 + d as u16;
                i += 1;
                length += 1;
            } else {
                break;
            }
        }
        if bytes.get(i) == Some(&b'.') {
            if length == 0 {
                return Err(());
            }
            i -= length;
            if piece_idx > 6 {
                return Err(());
            }
            let mut numbers_seen = 0;
            while i < bytes.len() {
                let mut ipv4_piece: Option<u32> = None;
                if numbers_seen > 0 {
                    if bytes[i] == b'.' && numbers_seen < 4 {
                        i += 1;
                    } else {
                        return Err(());
                    }
                }
                if i >= bytes.len() || !bytes[i].is_ascii_digit() {
                    return Err(());
                }
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    let num = (bytes[i] - b'0') as u32;
                    match ipv4_piece {
                        None => ipv4_piece = Some(num),
                        Some(0) => return Err(()),
                        Some(p) => ipv4_piece = Some(p * 10 + num),
                    }
                    if ipv4_piece.unwrap() > 255 {
                        return Err(());
                    }
                    i += 1;
                }
                address[piece_idx] = (address[piece_idx] << 8) | (ipv4_piece.unwrap() as u16);
                numbers_seen += 1;
                if numbers_seen == 2 || numbers_seen == 4 {
                    piece_idx += 1;
                }
            }
            if numbers_seen != 4 {
                return Err(());
            }
            break;
        } else if bytes.get(i) == Some(&b':') {
            i += 1;
            if i >= bytes.len() {
                return Err(());
            }
        } else if i < bytes.len() {
            return Err(());
        }
        address[piece_idx] = value;
        piece_idx += 1;
    }

    if let Some(comp) = compress {
        let mut swaps = piece_idx - comp;
        piece_idx = 7;
        while piece_idx != 0 && swaps > 0 {
            address.swap(piece_idx, comp + swaps - 1);
            piece_idx -= 1;
            swaps -= 1;
        }
    } else if piece_idx != 8 {
        return Err(());
    }
    Ok(address)
}

fn parse_opaque_host(input: &str) -> Result<Host, ()> {
    for &b in input.as_bytes() {
        if is_forbidden_host_byte(b) {
            return Err(());
        }
    }
    if input.is_empty() {
        return Ok(Host::Empty);
    }
    Ok(Host::Opaque(utf8_percent_encode(
        input,
        EncodeSet::C0Control,
    )))
}

fn domain_to_ascii(domain: &str) -> Result<String, ()> {
    if domain.is_empty() {
        return Err(());
    }
    // Pure ASCII fast path: matches WHATWG URL / Ada / Node.js behavior
    // (preserves ASCII xn-- labels with IgnoreInvalidPunycode semantics while
    // rejecting forbidden domain code points and lowercasing ASCII).
    if domain.is_ascii() {
        for &b in domain.as_bytes() {
            if is_forbidden_domain_byte(b) {
                return Err(());
            }
        }
        return Ok(domain.to_ascii_lowercase());
    }
    let uts46 = Uts46::new();
    let ascii = uts46
        .to_ascii(
            domain.as_bytes(),
            AsciiDenyList::URL,
            Hyphens::Allow,
            DnsLength::Ignore,
        )
        .map_err(|_| ())?;
    if ascii.is_empty() {
        return Err(());
    }
    for &b in ascii.as_bytes() {
        if is_forbidden_domain_byte(b) {
            return Err(());
        }
    }
    Ok(ascii.into_owned())
}

fn parse_host(input: &str, is_opaque: bool) -> Result<Host, ()> {
    if let Some(rest) = input.strip_prefix('[') {
        let inner = rest.strip_suffix(']').ok_or(())?;
        return Ok(Host::Ipv6(parse_ipv6(inner)?));
    }
    if is_opaque {
        return parse_opaque_host(input);
    }
    if input.is_empty() {
        return Err(());
    }
    let decoded_bytes = percent_decode_bytes(input.as_bytes());
    let domain = String::from_utf8_lossy(&decoded_bytes);
    let ascii_domain = domain_to_ascii(&domain)?;
    if ends_in_a_number(&ascii_domain) {
        return Ok(Host::Ipv4(parse_ipv4(&ascii_domain)?));
    }
    Ok(Host::Domain(ascii_domain))
}

impl UrlRecord {
    fn empty() -> Self {
        Self {
            scheme: String::new(),
            username: String::new(),
            password: String::new(),
            host: None,
            port: None,
            path: UrlPath::Segments(Vec::new()),
            query: None,
            fragment: None,
        }
    }

    #[inline]
    pub fn is_special(&self) -> bool {
        is_special_scheme(&self.scheme)
    }

    #[inline]
    pub fn includes_credentials(&self) -> bool {
        !self.username.is_empty() || !self.password.is_empty()
    }

    #[inline]
    pub fn cannot_have_username_password_port(&self) -> bool {
        matches!(self.host, None | Some(Host::Empty)) || self.scheme == "file"
    }

    #[inline]
    pub fn has_opaque_path(&self) -> bool {
        matches!(self.path, UrlPath::Opaque(_))
    }

    fn shorten_path(&mut self) {
        if let UrlPath::Segments(ref mut segs) = self.path {
            if self.scheme == "file"
                && segs.len() == 1
                && is_normalized_windows_drive_letter(&segs[0])
            {
                return;
            }
            segs.pop();
        }
    }

    pub fn serialize_path(&self) -> String {
        match &self.path {
            UrlPath::Opaque(s) => s.clone(),
            UrlPath::Segments(segs) => {
                let mut out = String::new();
                for s in segs {
                    out.push('/');
                    out.push_str(s);
                }
                out
            }
        }
    }

    pub fn href(&self) -> String {
        let mut out = String::with_capacity(64);
        out.push_str(&self.scheme);
        out.push(':');
        if let Some(ref host) = self.host {
            out.push_str("//");
            if self.includes_credentials() {
                out.push_str(&self.username);
                if !self.password.is_empty() {
                    out.push(':');
                    out.push_str(&self.password);
                }
                out.push('@');
            }
            out.push_str(&host.serialize());
            if let Some(port) = self.port {
                let _ = core::fmt::Write::write_fmt(&mut out, format_args!(":{port}"));
            }
        } else if let UrlPath::Segments(ref segs) = self.path
            && segs.len() > 1
            && segs[0].is_empty()
        {
            out.push_str("/.");
        }
        match &self.path {
            UrlPath::Opaque(s) => out.push_str(s),
            UrlPath::Segments(segs) => {
                for s in segs {
                    out.push('/');
                    out.push_str(s);
                }
            }
        }
        if let Some(ref q) = self.query {
            out.push('?');
            out.push_str(q);
        }
        if let Some(ref f) = self.fragment {
            out.push('#');
            out.push_str(f);
        }
        out
    }

    pub fn origin(&self) -> String {
        match self.scheme.as_str() {
            "blob" => {
                let path = self.serialize_path();
                match Self::parse(&path, None) {
                    Ok(inner) if matches!(inner.scheme.as_str(), "http" | "https") => {
                        inner.origin()
                    }
                    _ => "null".to_string(),
                }
            }
            "ftp" | "http" | "https" | "ws" | "wss" => {
                let host = self
                    .host
                    .as_ref()
                    .map(|h| h.serialize())
                    .unwrap_or_default();
                match self.port {
                    Some(p) => format!("{}://{host}:{p}", self.scheme),
                    None => format!("{}://{host}", self.scheme),
                }
            }
            _ => "null".to_string(),
        }
    }

    pub fn protocol(&self) -> String {
        format!("{}:", self.scheme)
    }

    pub fn username(&self) -> &str {
        &self.username
    }

    pub fn password(&self) -> &str {
        &self.password
    }

    pub fn host(&self) -> String {
        match &self.host {
            None => String::new(),
            Some(h) => match self.port {
                Some(p) => format!("{}:{p}", h.serialize()),
                None => h.serialize(),
            },
        }
    }

    pub fn hostname(&self) -> String {
        match &self.host {
            None => String::new(),
            Some(h) => h.serialize(),
        }
    }

    pub fn port(&self) -> String {
        match self.port {
            Some(p) => p.to_string(),
            None => String::new(),
        }
    }

    pub fn pathname(&self) -> String {
        self.serialize_path()
    }

    pub fn search(&self) -> String {
        match &self.query {
            Some(q) if !q.is_empty() => format!("?{q}"),
            _ => String::new(),
        }
    }

    pub fn hash(&self) -> String {
        match &self.fragment {
            Some(f) if !f.is_empty() => format!("#{f}"),
            _ => String::new(),
        }
    }

    pub fn parse(input: &str, base: Option<&UrlRecord>) -> Result<UrlRecord, UrlParseError> {
        let mut url = UrlRecord::empty();
        basic_url_parse(input, base, &mut url, None).map_err(|()| UrlParseError)?;
        Ok(url)
    }

    pub fn parse_with_base_str(
        input: &str,
        base: Option<&str>,
    ) -> Result<UrlRecord, UrlParseError> {
        let base_url = match base {
            Some(b) => Some(Self::parse(b, None)?),
            None => None,
        };
        Self::parse(input, base_url.as_ref())
    }

    // ---- WHATWG URL Standard §6.1 Setters ----

    pub fn set_href(&mut self, value: &str) -> Result<(), UrlParseError> {
        let parsed = Self::parse(value, None)?;
        *self = parsed;
        Ok(())
    }

    pub fn set_protocol(&mut self, value: &str) {
        let mut s = String::with_capacity(value.len() + 1);
        s.push_str(value);
        s.push(':');
        let _ = basic_url_parse(&s, None, self, Some(StateOverride::SchemeStart));
    }

    pub fn set_username(&mut self, value: &str) {
        if self.cannot_have_username_password_port() {
            return;
        }
        self.username = utf8_percent_encode(value, EncodeSet::Userinfo);
    }

    pub fn set_password(&mut self, value: &str) {
        if self.cannot_have_username_password_port() {
            return;
        }
        self.password = utf8_percent_encode(value, EncodeSet::Userinfo);
    }

    pub fn set_host(&mut self, value: &str) {
        if self.has_opaque_path() {
            return;
        }
        let _ = basic_url_parse(value, None, self, Some(StateOverride::Host));
    }

    pub fn set_hostname(&mut self, value: &str) {
        if self.has_opaque_path() {
            return;
        }
        let _ = basic_url_parse(value, None, self, Some(StateOverride::Hostname));
    }

    pub fn set_port(&mut self, value: &str) {
        if self.cannot_have_username_password_port() {
            return;
        }
        if value.is_empty() {
            self.port = None;
        } else {
            let _ = basic_url_parse(value, None, self, Some(StateOverride::Port));
        }
    }

    pub fn set_pathname(&mut self, value: &str) {
        if self.has_opaque_path() {
            return;
        }
        self.path = UrlPath::Segments(Vec::new());
        let _ = basic_url_parse(value, None, self, Some(StateOverride::PathStart));
    }

    pub fn set_search(&mut self, value: &str) {
        if value.is_empty() {
            self.query = None;
            self.potentially_strip_trailing_spaces_from_opaque_path();
            return;
        }
        let stripped = value.strip_prefix('?').unwrap_or(value);
        self.query = Some(String::new());
        let _ = basic_url_parse(stripped, None, self, Some(StateOverride::Query));
    }

    pub fn set_hash(&mut self, value: &str) {
        if value.is_empty() {
            self.fragment = None;
            self.potentially_strip_trailing_spaces_from_opaque_path();
            return;
        }
        let stripped = value.strip_prefix('#').unwrap_or(value);
        self.fragment = Some(String::new());
        let _ = basic_url_parse(stripped, None, self, Some(StateOverride::Fragment));
    }

    /// Update query directly from an already-serialized `URLSearchParams` string.
    pub fn set_serialized_query(&mut self, serialized: String) {
        if serialized.is_empty() {
            self.query = None;
            self.potentially_strip_trailing_spaces_from_opaque_path();
        } else {
            self.query = Some(serialized);
        }
    }

    /// WHATWG URL §4.3: "potentially strip trailing spaces from an opaque path"
    fn potentially_strip_trailing_spaces_from_opaque_path(&mut self) {
        if self.fragment.is_some() || self.query.is_some() {
            return;
        }
        if let UrlPath::Opaque(ref mut s) = self.path {
            while s.ends_with(' ') {
                s.pop();
            }
        }
    }
}

fn basic_url_parse(
    raw_input: &str,
    base: Option<&UrlRecord>,
    url: &mut UrlRecord,
    state_override: Option<StateOverride>,
) -> Result<(), ()> {
    let trimmed = if state_override.is_none() {
        raw_input.trim_matches(is_c0_or_space)
    } else {
        raw_input
    };
    let chars: Vec<char> = trimmed.chars().filter(|&c| !is_tab_or_newline(c)).collect();

    let mut state = match state_override {
        Some(StateOverride::SchemeStart) => State::SchemeStart,
        Some(StateOverride::Host) => State::Host,
        Some(StateOverride::Hostname) => State::Hostname,
        Some(StateOverride::Port) => State::Port,
        Some(StateOverride::PathStart) => State::PathStart,
        Some(StateOverride::Query) => State::Query,
        Some(StateOverride::Fragment) => State::Fragment,
        None => State::SchemeStart,
    };

    let mut buffer = String::new();
    let mut at_sign_seen = false;
    let mut inside_brackets = false;
    let mut password_token_seen = false;

    let mut idx: usize = 0;
    loop {
        let c: Option<char> = chars.get(idx).copied();
        let mut advance = true;

        match state {
            State::SchemeStart => match c {
                Some(ch) if ch.is_ascii_alphabetic() => {
                    buffer.push(ch.to_ascii_lowercase());
                    state = State::Scheme;
                }
                _ if state_override.is_none() => {
                    state = State::NoScheme;
                    advance = false;
                }
                _ => return Err(()),
            },

            State::Scheme => match c {
                Some(ch) if ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.') => {
                    buffer.push(ch.to_ascii_lowercase());
                }
                Some(':') => {
                    if state_override.is_some() {
                        let was_special = url.is_special();
                        let now_special = is_special_scheme(&buffer);
                        if was_special != now_special {
                            return Ok(());
                        }
                        if (url.includes_credentials() || url.port.is_some()) && buffer == "file" {
                            return Ok(());
                        }
                        if url.scheme == "file" && matches!(url.host, None | Some(Host::Empty)) {
                            return Ok(());
                        }
                    }
                    url.scheme = core::mem::take(&mut buffer);
                    if state_override.is_some() {
                        if url.port == default_port(&url.scheme) {
                            url.port = None;
                        }
                        return Ok(());
                    }
                    if url.scheme == "file" {
                        state = State::File;
                    } else if url.is_special() {
                        if let Some(b) = base {
                            if b.scheme == url.scheme {
                                state = State::SpecialRelativeOrAuthority;
                            } else {
                                state = State::SpecialAuthoritySlashes;
                            }
                        } else {
                            state = State::SpecialAuthoritySlashes;
                        }
                    } else if chars.get(idx + 1) == Some(&'/') {
                        state = State::PathOrAuthority;
                        idx += 1;
                    } else {
                        url.path = UrlPath::Opaque(String::new());
                        state = State::OpaquePath;
                    }
                }
                _ if state_override.is_none() => {
                    buffer.clear();
                    state = State::NoScheme;
                    idx = 0;
                    advance = false;
                }
                _ => return Err(()),
            },

            State::NoScheme => match base {
                None => return Err(()),
                Some(b) if b.has_opaque_path() && c != Some('#') => return Err(()),
                Some(b) if b.has_opaque_path() && c == Some('#') => {
                    url.scheme = b.scheme.clone();
                    url.path = b.path.clone();
                    url.query = b.query.clone();
                    url.fragment = Some(String::new());
                    state = State::Fragment;
                }
                Some(b) if b.scheme != "file" => {
                    state = State::Relative;
                    advance = false;
                }
                Some(_) => {
                    state = State::File;
                    advance = false;
                }
            },

            State::SpecialRelativeOrAuthority => {
                if c == Some('/') && chars.get(idx + 1) == Some(&'/') {
                    state = State::SpecialAuthorityIgnoreSlashes;
                    idx += 1;
                } else {
                    state = State::Relative;
                    advance = false;
                }
            }

            State::PathOrAuthority => {
                if c == Some('/') {
                    state = State::Authority;
                } else {
                    state = State::Path;
                    advance = false;
                }
            }

            State::Relative => {
                let b = base.ok_or(())?;
                url.scheme = b.scheme.clone();
                match c {
                    Some('/') => state = State::RelativeSlash,
                    Some('\\') if url.is_special() => state = State::RelativeSlash,
                    _ => {
                        url.username = b.username.clone();
                        url.password = b.password.clone();
                        url.host = b.host.clone();
                        url.port = b.port;
                        url.path = b.path.clone();
                        url.query = b.query.clone();
                        match c {
                            Some('?') => {
                                url.query = Some(String::new());
                                state = State::Query;
                            }
                            Some('#') => {
                                url.fragment = Some(String::new());
                                state = State::Fragment;
                            }
                            Some(_) => {
                                url.query = None;
                                url.shorten_path();
                                state = State::Path;
                                advance = false;
                            }
                            None => {}
                        }
                    }
                }
            }

            State::RelativeSlash => {
                if url.is_special() && matches!(c, Some('/' | '\\')) {
                    state = State::SpecialAuthorityIgnoreSlashes;
                } else if c == Some('/') {
                    state = State::Authority;
                } else {
                    let b = base.ok_or(())?;
                    url.username = b.username.clone();
                    url.password = b.password.clone();
                    url.host = b.host.clone();
                    url.port = b.port;
                    state = State::Path;
                    advance = false;
                }
            }

            State::SpecialAuthoritySlashes => {
                if c == Some('/') && chars.get(idx + 1) == Some(&'/') {
                    state = State::SpecialAuthorityIgnoreSlashes;
                    idx += 1;
                } else {
                    state = State::SpecialAuthorityIgnoreSlashes;
                    advance = false;
                }
            }

            State::SpecialAuthorityIgnoreSlashes => {
                if !matches!(c, Some('/' | '\\')) {
                    state = State::Authority;
                    advance = false;
                }
            }

            State::Authority => match c {
                Some('@') => {
                    if at_sign_seen {
                        buffer.insert_str(0, "%40");
                    }
                    at_sign_seen = true;
                    for ch in buffer.chars() {
                        if ch == ':' && !password_token_seen {
                            password_token_seen = true;
                            continue;
                        }
                        if password_token_seen {
                            push_utf8_percent_encoded_char(
                                &mut url.password,
                                ch,
                                EncodeSet::Userinfo,
                            );
                        } else {
                            push_utf8_percent_encoded_char(
                                &mut url.username,
                                ch,
                                EncodeSet::Userinfo,
                            );
                        }
                    }
                    buffer.clear();
                }
                None | Some('/' | '?' | '#') => {
                    if at_sign_seen && buffer.is_empty() {
                        return Err(());
                    }
                    idx -= buffer.chars().count();
                    buffer.clear();
                    state = State::Host;
                    advance = false;
                }
                Some('\\') if url.is_special() => {
                    if at_sign_seen && buffer.is_empty() {
                        return Err(());
                    }
                    idx -= buffer.chars().count();
                    buffer.clear();
                    state = State::Host;
                    advance = false;
                }
                Some(ch) => {
                    buffer.push(ch);
                }
            },

            State::Host | State::Hostname => {
                if state_override.is_some() && url.scheme == "file" {
                    state = State::FileHost;
                    advance = false;
                } else if c == Some(':') && !inside_brackets {
                    if buffer.is_empty() {
                        return Err(());
                    }
                    if state_override == Some(StateOverride::Hostname) {
                        return Err(());
                    }
                    let host = parse_host(&buffer, !url.is_special())?;
                    url.host = Some(host);
                    buffer.clear();
                    state = State::Port;
                } else if c.is_none()
                    || matches!(c, Some('/' | '?' | '#'))
                    || (url.is_special() && c == Some('\\'))
                {
                    advance = false;
                    if url.is_special() && buffer.is_empty() {
                        return Err(());
                    } else if state_override.is_some()
                        && buffer.is_empty()
                        && (url.includes_credentials() || url.port.is_some())
                    {
                        return Ok(());
                    }
                    let host = parse_host(&buffer, !url.is_special())?;
                    url.host = Some(host);
                    buffer.clear();
                    state = State::PathStart;
                    if state_override.is_some() {
                        return Ok(());
                    }
                } else if let Some(ch) = c {
                    if ch == '[' {
                        inside_brackets = true;
                    } else if ch == ']' {
                        inside_brackets = false;
                    }
                    buffer.push(ch);
                }
            }

            State::Port => match c {
                Some(ch) if ch.is_ascii_digit() => {
                    buffer.push(ch);
                }
                _ if c.is_none()
                    || matches!(c, Some('/' | '?' | '#'))
                    || (url.is_special() && c == Some('\\'))
                    || state_override.is_some() =>
                {
                    if !buffer.is_empty() {
                        let port: u16 = buffer.parse().map_err(|_| ())?;
                        url.port = if default_port(&url.scheme) == Some(port) {
                            None
                        } else {
                            Some(port)
                        };
                        buffer.clear();
                        if state_override.is_some() {
                            return Ok(());
                        }
                    }
                    if state_override.is_some() {
                        return Err(());
                    }
                    state = State::PathStart;
                    advance = false;
                }
                _ => return Err(()),
            },

            State::File => {
                url.scheme = "file".to_string();
                url.host = Some(Host::Empty);
                if matches!(c, Some('/' | '\\')) {
                    state = State::FileSlash;
                } else if let Some(b) = base.filter(|b| b.scheme == "file") {
                    url.host = b.host.clone();
                    url.path = b.path.clone();
                    url.query = b.query.clone();
                    match c {
                        Some('?') => {
                            url.query = Some(String::new());
                            state = State::Query;
                        }
                        Some('#') => {
                            url.fragment = Some(String::new());
                            state = State::Fragment;
                        }
                        Some(_) => {
                            url.query = None;
                            if !starts_with_windows_drive_letter(&chars, idx) {
                                url.shorten_path();
                            } else {
                                url.path = UrlPath::Segments(Vec::new());
                            }
                            state = State::Path;
                            advance = false;
                        }
                        None => {}
                    }
                } else {
                    state = State::Path;
                    advance = false;
                }
            }

            State::FileSlash => {
                if matches!(c, Some('/' | '\\')) {
                    state = State::FileHost;
                } else {
                    if let Some(b) = base.filter(|b| b.scheme == "file") {
                        url.host = b.host.clone();
                        if !starts_with_windows_drive_letter(&chars, idx)
                            && let UrlPath::Segments(ref segs) = b.path
                            && let Some(first) = segs.first()
                            && is_normalized_windows_drive_letter(first)
                            && let UrlPath::Segments(ref mut dst) = url.path
                        {
                            dst.push(first.clone());
                        }
                    }
                    state = State::Path;
                    advance = false;
                }
            }

            State::FileHost => {
                if c.is_none() || matches!(c, Some('/' | '\\' | '?' | '#')) {
                    advance = false;
                    if state_override.is_none() && is_windows_drive_letter(&buffer) {
                        state = State::Path;
                    } else if buffer.is_empty() {
                        url.host = Some(Host::Empty);
                        if state_override.is_some() {
                            return Ok(());
                        }
                        state = State::PathStart;
                    } else {
                        let mut host = parse_host(&buffer, !url.is_special())?;
                        if matches!(&host, Host::Domain(d) if d == "localhost") {
                            host = Host::Empty;
                        }
                        url.host = Some(host);
                        if state_override.is_some() {
                            return Ok(());
                        }
                        buffer.clear();
                        state = State::PathStart;
                    }
                } else if let Some(ch) = c {
                    buffer.push(ch);
                }
            }

            State::PathStart => {
                if url.is_special() {
                    state = State::Path;
                    if !matches!(c, Some('/' | '\\')) {
                        advance = false;
                    }
                } else if state_override.is_none() && c == Some('?') {
                    url.query = Some(String::new());
                    state = State::Query;
                } else if state_override.is_none() && c == Some('#') {
                    url.fragment = Some(String::new());
                    state = State::Fragment;
                } else if c.is_some() {
                    state = State::Path;
                    if c != Some('/') {
                        advance = false;
                    }
                } else if state_override.is_some()
                    && url.host.is_none()
                    && let UrlPath::Segments(ref mut segs) = url.path
                {
                    segs.push(String::new());
                }
            }

            State::Path => {
                let is_end = c.is_none()
                    || c == Some('/')
                    || (url.is_special() && c == Some('\\'))
                    || (state_override.is_none() && matches!(c, Some('?' | '#')));
                if is_end {
                    if is_double_dot_segment(&buffer) {
                        url.shorten_path();
                        if c != Some('/')
                            && !(url.is_special() && c == Some('\\'))
                            && let UrlPath::Segments(ref mut segs) = url.path
                        {
                            segs.push(String::new());
                        }
                    } else if is_single_dot_segment(&buffer)
                        && c != Some('/')
                        && !(url.is_special() && c == Some('\\'))
                    {
                        if let UrlPath::Segments(ref mut segs) = url.path {
                            segs.push(String::new());
                        }
                    } else if !is_single_dot_segment(&buffer) {
                        if url.scheme == "file"
                            && matches!(&url.path, UrlPath::Segments(segs) if segs.is_empty())
                            && is_windows_drive_letter(&buffer)
                        {
                            let mut bytes = buffer.into_bytes();
                            bytes[1] = b':';
                            buffer = String::from_utf8(bytes).unwrap();
                        }
                        if let UrlPath::Segments(ref mut segs) = url.path {
                            segs.push(core::mem::take(&mut buffer));
                        }
                    }
                    buffer.clear();
                    if c == Some('?') {
                        url.query = Some(String::new());
                        state = State::Query;
                    } else if c == Some('#') {
                        url.fragment = Some(String::new());
                        state = State::Fragment;
                    }
                } else {
                    push_utf8_percent_encoded_char(&mut buffer, c.unwrap(), EncodeSet::Path);
                }
            }

            State::OpaquePath => match c {
                Some('?') => {
                    url.query = Some(String::new());
                    state = State::Query;
                }
                Some('#') => {
                    url.fragment = Some(String::new());
                    state = State::Fragment;
                }
                Some(' ') => {
                    if let UrlPath::Opaque(ref mut s) = url.path {
                        if matches!(chars.get(idx + 1), Some('?' | '#')) {
                            s.push_str("%20");
                        } else {
                            s.push(' ');
                        }
                    }
                }
                Some(ch) => {
                    if let UrlPath::Opaque(ref mut s) = url.path {
                        push_utf8_percent_encoded_char(s, ch, EncodeSet::C0Control);
                    }
                }
                None => {}
            },

            State::Query => {
                if (state_override.is_none() && c == Some('#')) || c.is_none() {
                    let set = if url.is_special() {
                        EncodeSet::SpecialQuery
                    } else {
                        EncodeSet::Query
                    };
                    if let Some(ref mut q) = url.query {
                        q.push_str(&utf8_percent_encode(&buffer, set));
                    }
                    buffer.clear();
                    if c == Some('#') {
                        url.fragment = Some(String::new());
                        state = State::Fragment;
                    }
                } else if let Some(ch) = c {
                    buffer.push(ch);
                }
            }

            State::Fragment => {
                if let Some(ch) = c
                    && let Some(ref mut f) = url.fragment
                {
                    push_utf8_percent_encoded_char(f, ch, EncodeSet::Fragment);
                }
            }
        }

        if c.is_none() && advance {
            break;
        }
        if advance {
            idx += 1;
        }
    }

    Ok(())
}

// ---- application/x-www-form-urlencoded (WHATWG URL §5) ----

pub fn parse_urlencoded(input: &str) -> Vec<(String, String)> {
    let bytes = input.as_bytes();
    let mut list = Vec::new();
    for seq in bytes.split(|&b| b == b'&') {
        if seq.is_empty() {
            continue;
        }
        let (raw_name, raw_value) = match seq.iter().position(|&b| b == b'=') {
            Some(pos) => (&seq[..pos], &seq[pos + 1..]),
            None => (seq, &[][..]),
        };
        let decode = |part: &[u8]| -> String {
            let mut tmp = Vec::with_capacity(part.len());
            let mut i = 0;
            while i < part.len() {
                match part[i] {
                    b'+' => {
                        tmp.push(b' ');
                        i += 1;
                    }
                    b'%' if i + 2 < part.len() => {
                        if let (Some(hi), Some(lo)) = (hex_val(part[i + 1]), hex_val(part[i + 2])) {
                            tmp.push((hi << 4) | lo);
                            i += 3;
                        } else {
                            tmp.push(b'%');
                            i += 1;
                        }
                    }
                    b => {
                        tmp.push(b);
                        i += 1;
                    }
                }
            }
            String::from_utf8_lossy(&tmp).into_owned()
        };
        list.push((decode(raw_name), decode(raw_value)));
    }
    list
}

fn push_form_urlencoded_component(out: &mut String, s: &str) {
    for &b in s.as_bytes() {
        match b {
            b' ' => out.push('+'),
            b'*' | b'-' | b'.' | b'_' | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z' => {
                out.push(b as char);
            }
            _ => percent_encode_byte(out, b),
        }
    }
}

pub fn serialize_urlencoded(list: &[(String, String)]) -> String {
    let mut out = String::new();
    for (i, (k, v)) in list.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        push_form_urlencoded_component(&mut out, k);
        out.push('=');
        push_form_urlencoded_component(&mut out, v);
    }
    out
}

/// Stable sort by UTF-16 code units, matching WHATWG `URLSearchParams.prototype.sort()`.
pub fn sort_search_params(list: &mut [(String, String)]) {
    list.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn wpt_dir() -> std::path::PathBuf {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        root.join(".cache/wpt/83e1738bb9813c62a059cd09f7e1c1b600046a89")
    }

    #[test]
    fn wpt_urltestdata() {
        let path = wpt_dir().join("url/resources/urltestdata.json");
        if !path.exists() {
            return;
        }
        let data: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let mut failures = Vec::new();
        for item in data {
            if !item.is_object() {
                continue;
            }
            let input = item["input"].as_str().unwrap();
            let base = item.get("base").and_then(|v| v.as_str());
            let expect_fail = item
                .get("failure")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let parsed = UrlRecord::parse_with_base_str(input, base);
            match (expect_fail, parsed) {
                (true, Err(UrlParseError)) => {}
                (true, Ok(u)) => {
                    failures.push(format!(
                        "UNEXPECTED OK input={input:?} base={base:?} => {}",
                        u.href()
                    ));
                }
                (false, Err(UrlParseError)) => {
                    failures.push(format!(
                        "UNEXPECTED ERR input={input:?} base={base:?} exp={}",
                        item["href"]
                    ));
                }
                (false, Ok(u)) => {
                    let fields = [
                        ("href", u.href()),
                        ("origin", u.origin()),
                        ("protocol", u.protocol()),
                        ("username", u.username().to_string()),
                        ("password", u.password().to_string()),
                        ("host", u.host()),
                        ("hostname", u.hostname()),
                        ("port", u.port()),
                        ("pathname", u.pathname()),
                        ("search", u.search()),
                        ("hash", u.hash()),
                    ];
                    for (k, actual) in fields {
                        if let Some(exp) = item.get(k).and_then(|v| v.as_str()) {
                            if actual != exp {
                                failures.push(format!(
                                    "DIFF({k}) input={input:?} base={base:?}: got {actual:?} != exp {exp:?}"
                                ));
                                break;
                            }
                        }
                    }
                }
            }
        }
        assert!(
            failures.is_empty(),
            "{} urltestdata failures:\n{}",
            failures.len(),
            failures.into_iter().take(25).collect::<Vec<_>>().join("\n")
        );
    }

    #[test]
    fn wpt_setters_tests() {
        let path = wpt_dir().join("url/resources/setters_tests.json");
        if !path.exists() {
            return;
        }
        let data: serde_json::Map<String, Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let mut failures = Vec::new();
        for (prop, arr) in data {
            if prop == "comment" {
                continue;
            }
            for item in arr.as_array().unwrap() {
                let href = item["href"].as_str().unwrap();
                let new_val = item["new_value"].as_str().unwrap();
                let mut u = UrlRecord::parse(href, None).unwrap();
                match prop.as_str() {
                    "protocol" => u.set_protocol(new_val),
                    "username" => u.set_username(new_val),
                    "password" => u.set_password(new_val),
                    "host" => u.set_host(new_val),
                    "hostname" => u.set_hostname(new_val),
                    "port" => u.set_port(new_val),
                    "pathname" => u.set_pathname(new_val),
                    "search" => u.set_search(new_val),
                    "hash" => u.set_hash(new_val),
                    "href" => {
                        let _ = u.set_href(new_val);
                    }
                    _ => continue,
                }
                for (k, v) in item["expected"].as_object().unwrap() {
                    let actual = match k.as_str() {
                        "href" => u.href(),
                        "protocol" => u.protocol(),
                        "username" => u.username().to_string(),
                        "password" => u.password().to_string(),
                        "host" => u.host(),
                        "hostname" => u.hostname(),
                        "port" => u.port(),
                        "pathname" => u.pathname(),
                        "search" => u.search(),
                        "hash" => u.hash(),
                        _ => continue,
                    };
                    let exp = v.as_str().unwrap();
                    if actual != exp {
                        failures.push(format!(
                            "SETTER DIFF({prop}->{k}) href={href:?} val={new_val:?}: got {actual:?} != exp {exp:?}"
                        ));
                        break;
                    }
                }
            }
        }
        assert!(
            failures.is_empty(),
            "{} setters_tests failures:\n{}",
            failures.len(),
            failures.into_iter().take(25).collect::<Vec<_>>().join("\n")
        );
    }

    #[test]
    fn urlsearchparams_utf16_sort() {
        let mut pairs = vec![
            ("\u{10000}".to_string(), "1".to_string()),
            ("\u{E000}".to_string(), "2".to_string()),
        ];
        // In UTF-16: U+10000 is [0xD800, 0xDC00] < U+E000 [0xE000]
        sort_search_params(&mut pairs);
        assert_eq!(pairs[0].0, "\u{10000}");
        assert_eq!(pairs[1].0, "\u{E000}");
    }
}
