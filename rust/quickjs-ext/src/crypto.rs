//! QuickJS bindings for Web Crypto API (`crypto`, `crypto.subtle`, `CryptoKey`).
//!
//! Pure-Rust implementation backed by RustCrypto crates (`sha1`, `sha2`, `hmac`,
//! `hkdf`, `pbkdf2`, `aes`, `aes-gcm`, `cbc`, `ctr`) and WASI `random_get`.
//! All allocations go through QuickJS's tracked allocator (`memoryLimit`), and
//! `CryptoKey` objects survive snapshot/restore and `structuredClone`.

use alloc::format;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};

use aes::{Aes128, Aes192, Aes256};
use aes_gcm::{
    Aes128Gcm, Aes256Gcm, Nonce,
    aead::{Aead, KeyInit as AeadKeyInit, Payload},
};
use cbc::cipher::{BlockModeDecrypt, BlockModeEncrypt, KeyIvInit, block_padding::Pkcs7};
use ctr::cipher::StreamCipher;
use hkdf::Hkdf;
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use pbkdf2::pbkdf2_hmac;
use sha1::{Digest, Sha1};
use sha2::{Sha256, Sha384, Sha512};

use crate::qjs::*;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum HashAlg {
    Sha1,
    Sha256,
    Sha384,
    Sha512,
}

impl HashAlg {
    fn from_name(name: &str) -> Option<Self> {
        if name.eq_ignore_ascii_case("SHA-1") {
            Some(Self::Sha1)
        } else if name.eq_ignore_ascii_case("SHA-256") {
            Some(Self::Sha256)
        } else if name.eq_ignore_ascii_case("SHA-384") {
            Some(Self::Sha384)
        } else if name.eq_ignore_ascii_case("SHA-512") {
            Some(Self::Sha512)
        } else {
            None
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Sha1 => "SHA-1",
            Self::Sha256 => "SHA-256",
            Self::Sha384 => "SHA-384",
            Self::Sha512 => "SHA-512",
        }
    }

    fn block_bits(self) -> usize {
        match self {
            Self::Sha1 | Self::Sha256 => 512,
            Self::Sha384 | Self::Sha512 => 1024,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyAlg {
    Hmac { hash: HashAlg, length_bits: usize },
    AesGcm { length_bits: usize },
    AesCbc { length_bits: usize },
    AesCtr { length_bits: usize },
    Hkdf,
    Pbkdf2,
}

impl KeyAlg {
    fn name(&self) -> &'static str {
        match self {
            Self::Hmac { .. } => "HMAC",
            Self::AesGcm { .. } => "AES-GCM",
            Self::AesCbc { .. } => "AES-CBC",
            Self::AesCtr { .. } => "AES-CTR",
            Self::Hkdf => "HKDF",
            Self::Pbkdf2 => "PBKDF2",
        }
    }
}

const USAGE_ENCRYPT: u32 = 1 << 0;
const USAGE_DECRYPT: u32 = 1 << 1;
const USAGE_SIGN: u32 = 1 << 2;
const USAGE_VERIFY: u32 = 1 << 3;
const USAGE_DERIVE_KEY: u32 = 1 << 4;
const USAGE_DERIVE_BITS: u32 = 1 << 5;

#[derive(Clone)]
pub struct CryptoKeyData {
    pub alg: KeyAlg,
    pub extractable: bool,
    pub usages: u32,
    pub raw: Vec<u8>,
}

struct CryptoSingleton;
struct SubtleSingleton;

fn fill_random(buf: &mut [u8]) -> Result<(), ()> {
    if buf.is_empty() {
        return Ok(());
    }
    let rc = unsafe { random_get(buf.as_mut_ptr(), buf.len()) };
    if rc == 0 { Ok(()) } else { Err(()) }
}

pub fn clone_crypto_key(ctx: *mut JSContext, val: JSValue) -> JsResult<JsVal> {
    let src = get_opaque_ref::<CryptoKeyData>(ctx, val, reg().crypto_key_class)?;
    construct_object(ctx, JSValue::UNDEFINED, reg().crypto_key_class, src.clone())
}

// ---- Crypto methods ----

unsafe extern "C" fn crypto_get_random_values(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<CryptoSingleton>(ctx, this_val, reg().crypto_class)?;
        if argc < 1 {
            return Err(throw_type_error(
                ctx,
                c"getRandomValues requires 1 argument",
            ));
        }
        let arr = unsafe { *argv };
        let ta_type = unsafe { JS_GetTypedArrayType(arr) };
        let is_integer_ta = matches!(
            ta_type,
            JS_TYPED_ARRAY_INT8
                | JS_TYPED_ARRAY_UINT8
                | JS_TYPED_ARRAY_UINT8C
                | JS_TYPED_ARRAY_INT16
                | JS_TYPED_ARRAY_UINT16
                | JS_TYPED_ARRAY_INT32
                | JS_TYPED_ARRAY_UINT32
                | JS_TYPED_ARRAY_BIG_INT64
                | JS_TYPED_ARRAY_BIG_UINT64
        );
        if !is_integer_ta {
            return Err(throw_dom_exception(
                ctx,
                c"TypeMismatchError",
                c"The argument must be an integer TypedArray",
            ));
        }
        let mut byte_offset = 0usize;
        let mut byte_length = 0usize;
        let mut bpe = 0usize;
        let ab = JsVal::from_raw(ctx, unsafe {
            JS_GetTypedArrayBuffer(ctx, arr, &mut byte_offset, &mut byte_length, &mut bpe)
        })?;
        if byte_length > 65_536 {
            return Err(throw_dom_exception(
                ctx,
                c"QuotaExceededError",
                c"The ArrayBufferView's byte length exceeds 65536",
            ));
        }
        let mut ab_size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, ab.raw()) };
        if !ptr.is_null() && byte_length > 0 {
            let slice =
                unsafe { core::slice::from_raw_parts_mut(ptr.add(byte_offset), byte_length) };
            if fill_random(slice).is_err() {
                return Err(throw_dom_exception(
                    ctx,
                    c"OperationError",
                    c"Failed to obtain random bytes",
                ));
            }
        }
        Ok(JsVal::dup(ctx, arr))
    })())
}

unsafe extern "C" fn crypto_random_uuid(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<CryptoSingleton>(ctx, this_val, reg().crypto_class)?;
        let mut b = [0u8; 16];
        if fill_random(&mut b).is_err() {
            return Err(throw_dom_exception(
                ctx,
                c"OperationError",
                c"Failed to obtain random bytes",
            ));
        }
        // RFC 4122 version 4 & variant 1.
        b[6] = (b[6] & 0x0F) | 0x40;
        b[8] = (b[8] & 0x3F) | 0x80;
        let uuid = format!(
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            b[0],
            b[1],
            b[2],
            b[3],
            b[4],
            b[5],
            b[6],
            b[7],
            b[8],
            b[9],
            b[10],
            b[11],
            b[12],
            b[13],
            b[14],
            b[15]
        );
        new_string(ctx, &uuid)
    })())
}

// ---- Algorithm & usage helpers ----

fn read_alg_name(ctx: *mut JSContext, val: JSValue) -> JsResult<String> {
    if val.is_string() {
        return to_dom_string(ctx, val);
    }
    if val.is_object() {
        let name = get_prop_str(ctx, val, c"name")?;
        return to_dom_string(ctx, name.raw());
    }
    Err(throw_type_error(
        ctx,
        c"Algorithm must be a string or an object with a 'name' property",
    ))
}

fn read_hash_alg(ctx: *mut JSContext, val: JSValue) -> JsResult<Option<HashAlg>> {
    let name = read_alg_name(ctx, val)?;
    Ok(HashAlg::from_name(&name))
}

fn read_sub_hash(ctx: *mut JSContext, obj: JSValue) -> JsResult<Option<HashAlg>> {
    if !obj.is_object() {
        return Ok(None);
    }
    let h = get_prop_str(ctx, obj, c"hash")?;
    if h.raw().is_undefined() {
        return Ok(None);
    }
    read_hash_alg(ctx, h.raw())
}

fn parse_usages(ctx: *mut JSContext, val: JSValue) -> JsResult<u32> {
    let mut mask = 0u32;
    for_each_iterable(ctx, val, |item| {
        let s = to_dom_string(ctx, item.raw())?;
        match s.as_str() {
            "encrypt" => mask |= USAGE_ENCRYPT,
            "decrypt" => mask |= USAGE_DECRYPT,
            "sign" => mask |= USAGE_SIGN,
            "verify" => mask |= USAGE_VERIFY,
            "deriveKey" => mask |= USAGE_DERIVE_KEY,
            "deriveBits" => mask |= USAGE_DERIVE_BITS,
            "wrapKey" | "unwrapKey" => {}
            _ => return Err(throw_type_error(ctx, c"Invalid key usage")),
        }
        Ok(())
    })?;
    Ok(mask)
}

fn usages_to_js_array(ctx: *mut JSContext, mask: u32) -> JsResult<JsVal> {
    let arr = new_array(ctx)?;
    let mut idx = 0u32;
    for (bit, label) in [
        (USAGE_ENCRYPT, "encrypt"),
        (USAGE_DECRYPT, "decrypt"),
        (USAGE_SIGN, "sign"),
        (USAGE_VERIFY, "verify"),
        (USAGE_DERIVE_KEY, "deriveKey"),
        (USAGE_DERIVE_BITS, "deriveBits"),
    ] {
        if (mask & bit) != 0 {
            let s = new_string(ctx, label)?;
            check_int(unsafe {
                JS_DefinePropertyValueUint32(ctx, arr.raw(), idx, s.into_raw(), JS_PROP_C_W_E)
            })?;
            idx += 1;
        }
    }
    check_int(unsafe { JS_FreezeObject(ctx, arr.raw()) })?;
    Ok(arr)
}

// ---- Crypto primitives ----

fn compute_digest(alg: HashAlg, data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Sha1 => Sha1::digest(data).to_vec(),
        HashAlg::Sha256 => Sha256::digest(data).to_vec(),
        HashAlg::Sha384 => Sha384::digest(data).to_vec(),
        HashAlg::Sha512 => Sha512::digest(data).to_vec(),
    }
}

fn compute_hmac(alg: HashAlg, key: &[u8], data: &[u8]) -> Vec<u8> {
    match alg {
        HashAlg::Sha1 => {
            let mut m = <Hmac<Sha1> as HmacKeyInit>::new_from_slice(key).unwrap();
            m.update(data);
            m.finalize().into_bytes().to_vec()
        }
        HashAlg::Sha256 => {
            let mut m = <Hmac<Sha256> as HmacKeyInit>::new_from_slice(key).unwrap();
            m.update(data);
            m.finalize().into_bytes().to_vec()
        }
        HashAlg::Sha384 => {
            let mut m = <Hmac<Sha384> as HmacKeyInit>::new_from_slice(key).unwrap();
            m.update(data);
            m.finalize().into_bytes().to_vec()
        }
        HashAlg::Sha512 => {
            let mut m = <Hmac<Sha512> as HmacKeyInit>::new_from_slice(key).unwrap();
            m.update(data);
            m.finalize().into_bytes().to_vec()
        }
    }
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn aes_gcm_encrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    data: &[u8],
    tag_bytes: usize,
) -> Result<Vec<u8>, ()> {
    if iv.len() != 12 || tag_bytes != 16 {
        return Err(());
    }
    let nonce = Nonce::try_from(iv).map_err(|_| ())?;
    let payload = Payload { msg: data, aad };
    match key.len() {
        16 => Aes128Gcm::new_from_slice(key)
            .map_err(|_| ())?
            .encrypt(&nonce, payload)
            .map_err(|_| ()),
        32 => Aes256Gcm::new_from_slice(key)
            .map_err(|_| ())?
            .encrypt(&nonce, payload)
            .map_err(|_| ()),
        _ => Err(()),
    }
}

fn aes_gcm_decrypt(
    key: &[u8],
    iv: &[u8],
    aad: &[u8],
    data: &[u8],
    tag_bytes: usize,
) -> Result<Vec<u8>, ()> {
    if iv.len() != 12 || tag_bytes != 16 {
        return Err(());
    }
    let nonce = Nonce::try_from(iv).map_err(|_| ())?;
    let payload = Payload { msg: data, aad };
    match key.len() {
        16 => Aes128Gcm::new_from_slice(key)
            .map_err(|_| ())?
            .decrypt(&nonce, payload)
            .map_err(|_| ()),
        32 => Aes256Gcm::new_from_slice(key)
            .map_err(|_| ())?
            .decrypt(&nonce, payload)
            .map_err(|_| ()),
        _ => Err(()),
    }
}

fn aes_cbc_encrypt(key: &[u8], iv: &[u8], data: &[u8]) -> Result<Vec<u8>, ()> {
    if iv.len() != 16 {
        return Err(());
    }
    match key.len() {
        16 => Ok(cbc::Encryptor::<Aes128>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .encrypt_padded_vec::<Pkcs7>(data)),
        24 => Ok(cbc::Encryptor::<Aes192>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .encrypt_padded_vec::<Pkcs7>(data)),
        32 => Ok(cbc::Encryptor::<Aes256>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .encrypt_padded_vec::<Pkcs7>(data)),
        _ => Err(()),
    }
}

fn aes_cbc_decrypt(key: &[u8], iv: &[u8], data: &[u8]) -> Result<Vec<u8>, ()> {
    if iv.len() != 16 || data.is_empty() || !data.len().is_multiple_of(16) {
        return Err(());
    }
    match key.len() {
        16 => cbc::Decryptor::<Aes128>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .decrypt_padded_vec::<Pkcs7>(data)
            .map_err(|_| ()),
        24 => cbc::Decryptor::<Aes192>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .decrypt_padded_vec::<Pkcs7>(data)
            .map_err(|_| ()),
        32 => cbc::Decryptor::<Aes256>::new_from_slices(key, iv)
            .map_err(|_| ())?
            .decrypt_padded_vec::<Pkcs7>(data)
            .map_err(|_| ()),
        _ => Err(()),
    }
}

fn aes_ctr_apply(key: &[u8], counter: &[u8], data: &[u8]) -> Result<Vec<u8>, ()> {
    if counter.len() != 16 {
        return Err(());
    }
    let mut buf = data.to_vec();
    match key.len() {
        16 => ctr::Ctr128BE::<Aes128>::new_from_slices(key, counter)
            .map_err(|_| ())?
            .apply_keystream(&mut buf),
        24 => ctr::Ctr128BE::<Aes192>::new_from_slices(key, counter)
            .map_err(|_| ())?
            .apply_keystream(&mut buf),
        32 => ctr::Ctr128BE::<Aes256>::new_from_slices(key, counter)
            .map_err(|_| ())?
            .apply_keystream(&mut buf),
        _ => return Err(()),
    }
    Ok(buf)
}

fn derive_hkdf(
    hash: HashAlg,
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
    out_len: usize,
) -> Result<Vec<u8>, ()> {
    let mut out = vec![0u8; out_len];
    match hash {
        HashAlg::Sha1 => Hkdf::<Sha1>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(|_| ())?,
        HashAlg::Sha256 => Hkdf::<Sha256>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(|_| ())?,
        HashAlg::Sha384 => Hkdf::<Sha384>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(|_| ())?,
        HashAlg::Sha512 => Hkdf::<Sha512>::new(Some(salt), ikm)
            .expand(info, &mut out)
            .map_err(|_| ())?,
    }
    Ok(out)
}

fn derive_pbkdf2(
    hash: HashAlg,
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    out_len: usize,
) -> Vec<u8> {
    let mut out = vec![0u8; out_len];
    match hash {
        HashAlg::Sha1 => pbkdf2_hmac::<Sha1>(password, salt, iterations, &mut out),
        HashAlg::Sha256 => pbkdf2_hmac::<Sha256>(password, salt, iterations, &mut out),
        HashAlg::Sha384 => pbkdf2_hmac::<Sha384>(password, salt, iterations, &mut out),
        HashAlg::Sha512 => pbkdf2_hmac::<Sha512>(password, salt, iterations, &mut out),
    }
    out
}

// Base64url helpers for JWK import/export
fn b64url_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((data.len() * 4).div_ceil(3));
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let bytes = s.trim_end_matches('=').as_bytes();
    let val = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'-' | b'+' => Some(62),
            b'_' | b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let mut i = 0;
    while i < bytes.len() {
        let rem = bytes.len() - i;
        if rem == 1 {
            return None;
        }
        let a = val(bytes[i])?;
        let b = val(bytes[i + 1])?;
        out.push(((a << 2) | (b >> 4)) as u8);
        if rem >= 3 {
            let c = val(bytes[i + 2])?;
            out.push((((b & 0xF) << 4) | (c >> 2)) as u8);
            if rem >= 4 {
                let d = val(bytes[i + 3])?;
                out.push((((c & 0x3) << 6) | d) as u8);
            }
        }
        i += 4;
    }
    Some(out)
}

// ---- SubtleCrypto methods ----

/// Run a WebCrypto `SubtleCrypto` async operation so any thrown JS error rejects the returned Promise.
fn ret_promise(ctx: *mut JSContext, f: impl FnOnce() -> JsResult<JsVal>) -> JSValue {
    match f() {
        Ok(promise) => promise.into_raw(),
        Err(JsErr) => {
            if unsafe { JS_HasException(ctx) } {
                let exc = unsafe { JS_GetException(ctx) };
                let p = unsafe { JS_NewSettledPromise(ctx, true, exc) };
                unsafe { JS_FreeValue(ctx, exc) };
                p
            } else {
                JSValue::EXCEPTION
            }
        }
    }
}

unsafe extern "C" fn subtle_digest(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"digest requires 2 arguments"));
        }
        let Some(alg) = read_hash_alg(ctx, unsafe { *argv })? else {
            return Err(throw_dom_exception(
                ctx,
                c"NotSupportedError",
                c"Unsupported digest algorithm",
            ));
        };
        let data = extract_buffer_source(ctx, unsafe { *argv.add(1) })?;
        let digest = compute_digest(alg, &data);
        let ab = new_array_buffer(ctx, &digest)?;
        resolved_promise(ctx, ab)
    })
}

unsafe extern "C" fn subtle_generate_key(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 3 {
            return Err(throw_type_error(ctx, c"generateKey requires 3 arguments"));
        }
        let alg_val = unsafe { *argv };
        let extractable = to_bool(ctx, unsafe { *argv.add(1) })?;
        let usages = parse_usages(ctx, unsafe { *argv.add(2) })?;
        let name = read_alg_name(ctx, alg_val)?;
        let (alg, byte_len) = if name.eq_ignore_ascii_case("HMAC") {
            let Some(hash) = read_sub_hash(ctx, alg_val)? else {
                return Err(throw_dom_exception(
                    ctx,
                    c"NotSupportedError",
                    c"HMAC requires a hash",
                ));
            };
            let len_val = get_prop_str(ctx, alg_val, c"length")?;
            let bits = if len_val.raw().is_undefined() {
                hash.block_bits()
            } else {
                to_u32(ctx, len_val.raw())? as usize
            };
            if bits == 0 || bits % 8 != 0 {
                return Err(throw_dom_exception(
                    ctx,
                    c"OperationError",
                    c"Invalid HMAC key length",
                ));
            }
            (
                KeyAlg::Hmac {
                    hash,
                    length_bits: bits,
                },
                bits / 8,
            )
        } else if name.eq_ignore_ascii_case("AES-GCM")
            || name.eq_ignore_ascii_case("AES-CBC")
            || name.eq_ignore_ascii_case("AES-CTR")
        {
            let len_val = get_prop_str(ctx, alg_val, c"length")?;
            let bits = to_u32(ctx, len_val.raw())? as usize;
            let valid = if name.eq_ignore_ascii_case("AES-GCM") {
                matches!(bits, 128 | 256)
            } else {
                matches!(bits, 128 | 192 | 256)
            };
            if !valid {
                return Err(throw_dom_exception(
                    ctx,
                    c"OperationError",
                    c"Unsupported AES key length",
                ));
            }
            let ka = if name.eq_ignore_ascii_case("AES-GCM") {
                KeyAlg::AesGcm { length_bits: bits }
            } else if name.eq_ignore_ascii_case("AES-CBC") {
                KeyAlg::AesCbc { length_bits: bits }
            } else {
                KeyAlg::AesCtr { length_bits: bits }
            };
            (ka, bits / 8)
        } else {
            return Err(throw_dom_exception(
                ctx,
                c"NotSupportedError",
                c"Unsupported generateKey algorithm",
            ));
        };

        let mut raw = vec![0u8; byte_len];
        if fill_random(&mut raw).is_err() {
            return Err(throw_dom_exception(
                ctx,
                c"OperationError",
                c"Random generation failed",
            ));
        }
        let key = construct_object(
            ctx,
            JSValue::UNDEFINED,
            reg().crypto_key_class,
            CryptoKeyData {
                alg,
                extractable,
                usages,
                raw,
            },
        )?;
        resolved_promise(ctx, key)
    })
}

fn import_key_inner(
    ctx: *mut JSContext,
    format: &str,
    key_data: JSValue,
    alg_val: JSValue,
    extractable: bool,
    usages: u32,
) -> JsResult<Result<JsVal, &'static core::ffi::CStr>> {
    let raw = match format {
        "raw" => match extract_buffer_source(ctx, key_data) {
            Ok(b) => b,
            Err(_) => {
                if unsafe { JS_HasException(ctx) } {
                    let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
                }
                return Ok(Err(c"Invalid raw key data"));
            }
        },
        "jwk" => {
            if !key_data.is_object() {
                return Ok(Err(c"JWK must be an object"));
            }
            let k_val = get_prop_str(ctx, key_data, c"k")?;
            let k_str = to_dom_string(ctx, k_val.raw())?;
            let Some(bytes) = b64url_decode(&k_str) else {
                return Ok(Err(c"Invalid JWK 'k' base64url encoding"));
            };
            bytes
        }
        _ => return Ok(Err(c"Unsupported key format")),
    };

    let name = read_alg_name(ctx, alg_val)?;
    let alg = if name.eq_ignore_ascii_case("HMAC") {
        let Some(hash) = read_sub_hash(ctx, alg_val)? else {
            return Ok(Err(c"HMAC requires a valid hash algorithm"));
        };
        if raw.is_empty() {
            return Ok(Err(c"HMAC key cannot be empty"));
        }
        KeyAlg::Hmac {
            hash,
            length_bits: raw.len() * 8,
        }
    } else if name.eq_ignore_ascii_case("AES-GCM") {
        let bits = raw.len() * 8;
        if !matches!(bits, 128 | 256) {
            return Ok(Err(c"AES-GCM key must be 128 or 256 bits"));
        }
        KeyAlg::AesGcm { length_bits: bits }
    } else if name.eq_ignore_ascii_case("AES-CBC") {
        let bits = raw.len() * 8;
        if !matches!(bits, 128 | 192 | 256) {
            return Ok(Err(c"AES-CBC key must be 128, 192, or 256 bits"));
        }
        KeyAlg::AesCbc { length_bits: bits }
    } else if name.eq_ignore_ascii_case("AES-CTR") {
        let bits = raw.len() * 8;
        if !matches!(bits, 128 | 192 | 256) {
            return Ok(Err(c"AES-CTR key must be 128, 192, or 256 bits"));
        }
        KeyAlg::AesCtr { length_bits: bits }
    } else if name.eq_ignore_ascii_case("HKDF") {
        if extractable {
            return Ok(Err(c"HKDF keys cannot be extractable"));
        }
        KeyAlg::Hkdf
    } else if name.eq_ignore_ascii_case("PBKDF2") {
        if extractable {
            return Ok(Err(c"PBKDF2 keys cannot be extractable"));
        }
        KeyAlg::Pbkdf2
    } else {
        return Ok(Err(c"Unsupported algorithm for importKey"));
    };

    let key = construct_object(
        ctx,
        JSValue::UNDEFINED,
        reg().crypto_key_class,
        CryptoKeyData {
            alg,
            extractable,
            usages,
            raw,
        },
    )?;
    Ok(Ok(key))
}

unsafe extern "C" fn subtle_import_key(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 5 {
            return Err(throw_type_error(ctx, c"importKey requires 5 arguments"));
        }
        let format = to_dom_string(ctx, unsafe { *argv })?;
        let key_data = unsafe { *argv.add(1) };
        let alg_val = unsafe { *argv.add(2) };
        let extractable = to_bool(ctx, unsafe { *argv.add(3) })?;
        let usages = parse_usages(ctx, unsafe { *argv.add(4) })?;
        match import_key_inner(ctx, &format, key_data, alg_val, extractable, usages)? {
            Ok(key) => resolved_promise(ctx, key),
            Err(msg) => Err(throw_dom_exception(ctx, c"DataError", msg)),
        }
    })
}

unsafe extern "C" fn subtle_export_key(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"exportKey requires 2 arguments"));
        }
        let format = to_dom_string(ctx, unsafe { *argv })?;
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if !key.extractable {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key is not extractable",
            ));
        }
        match format.as_str() {
            "raw" => {
                let ab = new_array_buffer(ctx, &key.raw)?;
                resolved_promise(ctx, ab)
            }
            "jwk" => {
                let obj = new_object(ctx)?;
                let kty = new_string(ctx, "oct")?;
                let k = new_string(ctx, &b64url_encode(&key.raw))?;
                let key_ops = usages_to_js_array(ctx, key.usages)?;
                check_int(unsafe {
                    JS_SetPropertyStr(ctx, obj.raw(), c"kty".as_ptr(), kty.into_raw())
                })?;
                check_int(unsafe {
                    JS_SetPropertyStr(ctx, obj.raw(), c"k".as_ptr(), k.into_raw())
                })?;
                check_int(unsafe {
                    JS_SetPropertyStr(
                        ctx,
                        obj.raw(),
                        c"ext".as_ptr(),
                        JSValue::from_bool(key.extractable),
                    )
                })?;
                check_int(unsafe {
                    JS_SetPropertyStr(ctx, obj.raw(), c"key_ops".as_ptr(), key_ops.into_raw())
                })?;
                resolved_promise(ctx, obj)
            }
            _ => Err(throw_dom_exception(
                ctx,
                c"NotSupportedError",
                c"Unsupported exportKey format",
            )),
        }
    })
}

unsafe extern "C" fn subtle_sign(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 3 {
            return Err(throw_type_error(ctx, c"sign requires 3 arguments"));
        }
        let name = read_alg_name(ctx, unsafe { *argv })?;
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (key.usages & USAGE_SIGN) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'sign'",
            ));
        }
        let data = extract_buffer_source(ctx, unsafe { *argv.add(2) })?;
        match (&key.alg, name.as_str()) {
            (KeyAlg::Hmac { hash, .. }, n) if n.eq_ignore_ascii_case("HMAC") => {
                let mac = compute_hmac(*hash, &key.raw, &data);
                let ab = new_array_buffer(ctx, &mac)?;
                resolved_promise(ctx, ab)
            }
            _ => Err(throw_dom_exception(
                ctx,
                c"NotSupportedError",
                c"Unsupported sign algorithm",
            )),
        }
    })
}

unsafe extern "C" fn subtle_verify(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 4 {
            return Err(throw_type_error(ctx, c"verify requires 4 arguments"));
        }
        let name = read_alg_name(ctx, unsafe { *argv })?;
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (key.usages & USAGE_VERIFY) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'verify'",
            ));
        }
        let sig = extract_buffer_source(ctx, unsafe { *argv.add(2) })?;
        let data = extract_buffer_source(ctx, unsafe { *argv.add(3) })?;
        match (&key.alg, name.as_str()) {
            (KeyAlg::Hmac { hash, .. }, n) if n.eq_ignore_ascii_case("HMAC") => {
                let mac = compute_hmac(*hash, &key.raw, &data);
                resolved_promise(ctx, JsVal::bool(ctx, ct_eq(&mac, &sig)))
            }
            _ => Err(throw_dom_exception(
                ctx,
                c"NotSupportedError",
                c"Unsupported verify algorithm",
            )),
        }
    })
}

fn aes_cipher_op(
    ctx: *mut JSContext,
    alg_val: JSValue,
    key: &CryptoKeyData,
    data: &[u8],
    encrypt: bool,
) -> JsResult<Result<Vec<u8>, &'static core::ffi::CStr>> {
    let name = read_alg_name(ctx, alg_val)?;
    match (&key.alg, name.as_str()) {
        (KeyAlg::AesGcm { .. }, n) if n.eq_ignore_ascii_case("AES-GCM") => {
            let iv_val = get_prop_str(ctx, alg_val, c"iv")?;
            let iv = extract_buffer_source(ctx, iv_val.raw())?;
            let aad_val = get_prop_str(ctx, alg_val, c"additionalData")?;
            let aad = if aad_val.raw().is_undefined() {
                Vec::new()
            } else {
                extract_buffer_source(ctx, aad_val.raw())?
            };
            let tl_val = get_prop_str(ctx, alg_val, c"tagLength")?;
            let tag_bytes = if tl_val.raw().is_undefined() {
                16
            } else {
                (to_u32(ctx, tl_val.raw())? as usize) / 8
            };
            let res = if encrypt {
                aes_gcm_encrypt(&key.raw, &iv, &aad, data, tag_bytes)
            } else {
                aes_gcm_decrypt(&key.raw, &iv, &aad, data, tag_bytes)
            };
            Ok(res.map_err(|()| c"AES-GCM operation failed"))
        }
        (KeyAlg::AesCbc { .. }, n) if n.eq_ignore_ascii_case("AES-CBC") => {
            let iv_val = get_prop_str(ctx, alg_val, c"iv")?;
            let iv = extract_buffer_source(ctx, iv_val.raw())?;
            let res = if encrypt {
                aes_cbc_encrypt(&key.raw, &iv, data)
            } else {
                aes_cbc_decrypt(&key.raw, &iv, data)
            };
            Ok(res.map_err(|()| c"AES-CBC operation failed"))
        }
        (KeyAlg::AesCtr { .. }, n) if n.eq_ignore_ascii_case("AES-CTR") => {
            let ctr_val = get_prop_str(ctx, alg_val, c"counter")?;
            let counter = extract_buffer_source(ctx, ctr_val.raw())?;
            Ok(aes_ctr_apply(&key.raw, &counter, data).map_err(|()| c"AES-CTR operation failed"))
        }
        _ => Ok(Err(c"Unsupported cipher algorithm or key mismatch")),
    }
}

unsafe extern "C" fn subtle_encrypt(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 3 {
            return Err(throw_type_error(ctx, c"encrypt requires 3 arguments"));
        }
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (key.usages & USAGE_ENCRYPT) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'encrypt'",
            ));
        }
        let data = extract_buffer_source(ctx, unsafe { *argv.add(2) })?;
        match aes_cipher_op(ctx, unsafe { *argv }, key, &data, true)? {
            Ok(out) => {
                let ab = new_array_buffer(ctx, &out)?;
                resolved_promise(ctx, ab)
            }
            Err(msg) => Err(throw_dom_exception(ctx, c"OperationError", msg)),
        }
    })
}

unsafe extern "C" fn subtle_decrypt(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 3 {
            return Err(throw_type_error(ctx, c"decrypt requires 3 arguments"));
        }
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (key.usages & USAGE_DECRYPT) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'decrypt'",
            ));
        }
        let data = extract_buffer_source(ctx, unsafe { *argv.add(2) })?;
        match aes_cipher_op(ctx, unsafe { *argv }, key, &data, false)? {
            Ok(out) => {
                let ab = new_array_buffer(ctx, &out)?;
                resolved_promise(ctx, ab)
            }
            Err(msg) => Err(throw_dom_exception(ctx, c"OperationError", msg)),
        }
    })
}

fn derive_bits_inner(
    ctx: *mut JSContext,
    alg_val: JSValue,
    key: &CryptoKeyData,
    length_bits: usize,
) -> JsResult<Result<Vec<u8>, &'static core::ffi::CStr>> {
    if !length_bits.is_multiple_of(8) {
        return Ok(Err(c"deriveBits length must be a multiple of 8"));
    }
    let out_len = length_bits / 8;
    let name = read_alg_name(ctx, alg_val)?;
    match (&key.alg, name.as_str()) {
        (KeyAlg::Hkdf, n) if n.eq_ignore_ascii_case("HKDF") => {
            let Some(hash) = read_sub_hash(ctx, alg_val)? else {
                return Ok(Err(c"HKDF requires a hash"));
            };
            let salt = extract_buffer_source(ctx, get_prop_str(ctx, alg_val, c"salt")?.raw())?;
            let info = extract_buffer_source(ctx, get_prop_str(ctx, alg_val, c"info")?.raw())?;
            Ok(derive_hkdf(hash, &key.raw, &salt, &info, out_len)
                .map_err(|()| c"HKDF derivation failed"))
        }
        (KeyAlg::Pbkdf2, n) if n.eq_ignore_ascii_case("PBKDF2") => {
            let Some(hash) = read_sub_hash(ctx, alg_val)? else {
                return Ok(Err(c"PBKDF2 requires a hash"));
            };
            let salt = extract_buffer_source(ctx, get_prop_str(ctx, alg_val, c"salt")?.raw())?;
            let iterations = to_u32(ctx, get_prop_str(ctx, alg_val, c"iterations")?.raw())?;
            if iterations == 0 {
                return Ok(Err(c"PBKDF2 iterations must be > 0"));
            }
            Ok(Ok(derive_pbkdf2(
                hash, &key.raw, &salt, iterations, out_len,
            )))
        }
        _ => Ok(Err(c"Unsupported deriveBits algorithm")),
    }
}

unsafe extern "C" fn subtle_derive_bits(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 3 {
            return Err(throw_type_error(ctx, c"deriveBits requires 3 arguments"));
        }
        let Some(key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (key.usages & USAGE_DERIVE_BITS) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'deriveBits'",
            ));
        }
        let length = to_u32(ctx, unsafe { *argv.add(2) })? as usize;
        match derive_bits_inner(ctx, unsafe { *argv }, key, length)? {
            Ok(bytes) => {
                let ab = new_array_buffer(ctx, &bytes)?;
                resolved_promise(ctx, ab)
            }
            Err(msg) => Err(throw_dom_exception(ctx, c"OperationError", msg)),
        }
    })
}

unsafe extern "C" fn subtle_derive_key(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret_promise(ctx, || {
        let _ = get_opaque_ref::<SubtleSingleton>(ctx, this_val, reg().subtle_class)?;
        if argc < 5 {
            return Err(throw_type_error(ctx, c"deriveKey requires 5 arguments"));
        }
        let alg_val = unsafe { *argv };
        let Some(base_key) =
            try_get_opaque::<CryptoKeyData>(unsafe { *argv.add(1) }, reg().crypto_key_class)
        else {
            return Err(throw_type_error(ctx, c"Expected a CryptoKey"));
        };
        if (base_key.usages & USAGE_DERIVE_KEY) == 0 {
            return Err(throw_dom_exception(
                ctx,
                c"InvalidAccessError",
                c"Key does not allow 'deriveKey'",
            ));
        }
        let derived_alg = unsafe { *argv.add(2) };
        let extractable = to_bool(ctx, unsafe { *argv.add(3) })?;
        let usages = parse_usages(ctx, unsafe { *argv.add(4) })?;
        let derived_name = read_alg_name(ctx, derived_alg)?;
        let bits = if derived_name.eq_ignore_ascii_case("HMAC") {
            let len_val = get_prop_str(ctx, derived_alg, c"length")?;
            if len_val.raw().is_undefined() {
                read_sub_hash(ctx, derived_alg)?
                    .map(|h| h.block_bits())
                    .unwrap_or(256)
            } else {
                to_u32(ctx, len_val.raw())? as usize
            }
        } else {
            to_u32(ctx, get_prop_str(ctx, derived_alg, c"length")?.raw())? as usize
        };
        let bytes = match derive_bits_inner(ctx, alg_val, base_key, bits)? {
            Ok(b) => b,
            Err(msg) => return Err(throw_dom_exception(ctx, c"OperationError", msg)),
        };
        let raw_ab = new_array_buffer(ctx, &bytes)?;
        match import_key_inner(ctx, "raw", raw_ab.raw(), derived_alg, extractable, usages)? {
            Ok(k) => resolved_promise(ctx, k),
            Err(msg) => Err(throw_dom_exception(ctx, c"DataError", msg)),
        }
    })
}

// ---- CryptoKey getters ----

unsafe extern "C" fn ck_get_type(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<CryptoKeyData>(ctx, this_val, reg().crypto_key_class)?;
        new_string(ctx, "secret")
    })())
}

unsafe extern "C" fn ck_get_extractable(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let k = get_opaque_ref::<CryptoKeyData>(ctx, this_val, reg().crypto_key_class)?;
        Ok(JsVal::bool(ctx, k.extractable))
    })())
}

unsafe extern "C" fn ck_get_algorithm(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let k = get_opaque_ref::<CryptoKeyData>(ctx, this_val, reg().crypto_key_class)?;
        let obj = new_object(ctx)?;
        let name = new_string(ctx, k.alg.name())?;
        check_int(unsafe { JS_SetPropertyStr(ctx, obj.raw(), c"name".as_ptr(), name.into_raw()) })?;
        match k.alg {
            KeyAlg::Hmac { hash, length_bits } => {
                let hobj = new_object(ctx)?;
                let hn = new_string(ctx, hash.as_str())?;
                check_int(unsafe {
                    JS_SetPropertyStr(ctx, hobj.raw(), c"name".as_ptr(), hn.into_raw())
                })?;
                check_int(unsafe {
                    JS_SetPropertyStr(ctx, obj.raw(), c"hash".as_ptr(), hobj.into_raw())
                })?;
                check_int(unsafe {
                    JS_SetPropertyStr(
                        ctx,
                        obj.raw(),
                        c"length".as_ptr(),
                        JSValue::from_usize(length_bits),
                    )
                })?;
            }
            KeyAlg::AesGcm { length_bits }
            | KeyAlg::AesCbc { length_bits }
            | KeyAlg::AesCtr { length_bits } => {
                check_int(unsafe {
                    JS_SetPropertyStr(
                        ctx,
                        obj.raw(),
                        c"length".as_ptr(),
                        JSValue::from_usize(length_bits),
                    )
                })?;
            }
            KeyAlg::Hkdf | KeyAlg::Pbkdf2 => {}
        }
        Ok(obj)
    })())
}

unsafe extern "C" fn ck_get_usages(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let k = get_opaque_ref::<CryptoKeyData>(ctx, this_val, reg().crypto_key_class)?;
        usages_to_js_array(ctx, k.usages)
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    // ---- CryptoKey ----
    let ck_class = register_class(rt, c"CryptoKey", Some(drop_opaque::<CryptoKeyData>), None)?;
    reg_mut().crypto_key_class = ck_class;

    let ck_proto = new_object(ctx)?;
    define_getset(ctx, ck_proto.raw(), c"type", Some(ck_get_type), None, true)?;
    define_getset(
        ctx,
        ck_proto.raw(),
        c"extractable",
        Some(ck_get_extractable),
        None,
        true,
    )?;
    define_getset(
        ctx,
        ck_proto.raw(),
        c"algorithm",
        Some(ck_get_algorithm),
        None,
        true,
    )?;
    define_getset(
        ctx,
        ck_proto.raw(),
        c"usages",
        Some(ck_get_usages),
        None,
        true,
    )?;

    let ck_ctor = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            illegal_constructor as *const c_void,
            c"CryptoKey".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, ck_class, c"CryptoKey", ck_ctor, ck_proto)?;

    // ---- SubtleCrypto ----
    let subtle_class = register_class(
        rt,
        c"SubtleCrypto",
        Some(drop_opaque::<SubtleSingleton>),
        None,
    )?;
    reg_mut().subtle_class = subtle_class;

    let subtle_proto = new_object(ctx)?;
    define_method(ctx, subtle_proto.raw(), c"digest", 2, subtle_digest, true)?;
    define_method(
        ctx,
        subtle_proto.raw(),
        c"generateKey",
        3,
        subtle_generate_key,
        true,
    )?;
    define_method(
        ctx,
        subtle_proto.raw(),
        c"importKey",
        5,
        subtle_import_key,
        true,
    )?;
    define_method(
        ctx,
        subtle_proto.raw(),
        c"exportKey",
        2,
        subtle_export_key,
        true,
    )?;
    define_method(ctx, subtle_proto.raw(), c"sign", 3, subtle_sign, true)?;
    define_method(ctx, subtle_proto.raw(), c"verify", 4, subtle_verify, true)?;
    define_method(ctx, subtle_proto.raw(), c"encrypt", 3, subtle_encrypt, true)?;
    define_method(ctx, subtle_proto.raw(), c"decrypt", 3, subtle_decrypt, true)?;
    define_method(
        ctx,
        subtle_proto.raw(),
        c"deriveBits",
        3,
        subtle_derive_bits,
        true,
    )?;
    define_method(
        ctx,
        subtle_proto.raw(),
        c"deriveKey",
        5,
        subtle_derive_key,
        true,
    )?;

    let subtle_ctor = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            illegal_constructor as *const c_void,
            c"SubtleCrypto".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(
        ctx,
        subtle_class,
        c"SubtleCrypto",
        subtle_ctor,
        subtle_proto,
    )?;

    // ---- Crypto ----
    let crypto_class = register_class(rt, c"Crypto", Some(drop_opaque::<CryptoSingleton>), None)?;
    reg_mut().crypto_class = crypto_class;

    let crypto_proto = new_object(ctx)?;
    define_method(
        ctx,
        crypto_proto.raw(),
        c"getRandomValues",
        1,
        crypto_get_random_values,
        true,
    )?;
    define_method(
        ctx,
        crypto_proto.raw(),
        c"randomUUID",
        0,
        crypto_random_uuid,
        true,
    )?;

    let crypto_ctor = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            illegal_constructor as *const c_void,
            c"Crypto".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, crypto_class, c"Crypto", crypto_ctor, crypto_proto)?;

    // Instantiate global `crypto` with `crypto.subtle`.
    let subtle_obj = construct_object(ctx, JSValue::UNDEFINED, subtle_class, SubtleSingleton)?;
    let crypto_obj = construct_object(ctx, JSValue::UNDEFINED, crypto_class, CryptoSingleton)?;
    check_int(unsafe {
        JS_DefinePropertyValueStr(
            ctx,
            crypto_obj.raw(),
            c"subtle".as_ptr(),
            subtle_obj.into_raw(),
            JS_PROP_ENUMERABLE | JS_PROP_CONFIGURABLE,
        )
    })?;
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    check_int(unsafe {
        JS_DefinePropertyValueStr(
            ctx,
            global.raw(),
            c"crypto".as_ptr(),
            crypto_obj.into_raw(),
            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
        )
    })?;

    Ok(())
}
