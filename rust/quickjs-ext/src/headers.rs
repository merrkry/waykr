//! QuickJS bindings for WHATWG Fetch `Headers`.
//!
//! Fixes upstream `headers.so` bugs:
//! - Accepts any iterable (`Map`, generators, `Set`, arrays, `Headers`) and records
//! - Rejects `null` / non-object init and non-Latin1 `ByteString` inputs with `TypeError`
//! - Live iteration over sorted-and-combined headers across mutations
//! - Proper brand checks (`Illegal invocation`) and `Symbol.toStringTag`

use alloc::vec::Vec;
use core::ffi::{c_int, c_void};

use crate::qjs::*;

type HeaderList = Vec<(Vec<u8>, Vec<u8>)>;

pub struct HeadersData {
    // Store lowercase name bytes + normalized ByteString value bytes.
    entries: HeaderList,
    /// Incremented on every mutation so sorted iteration cache stays O(1) while remaining live.
    generation: u64,
    sorted_cache: Option<(u64, HeaderList)>,
}

/// RFC 9110 `tchar` header field-name validation.
pub fn is_valid_header_name(name: &[u8]) -> bool {
    !name.is_empty()
        && name.iter().all(|&b| {
            matches!(
                b,
                b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.'
                    | b'^' | b'_' | b'`' | b'|' | b'~'
                    | b'0'..=b'9' | b'A'..=b'Z' | b'a'..=b'z'
            )
        })
}

#[inline]
fn is_http_whitespace(b: u8) -> bool {
    matches!(b, 0x09 | 0x0A | 0x0D | 0x20)
}

/// Normalize (strip leading/trailing HTTP whitespace) and validate header value (no NUL/CR/LF).
pub fn normalize_header_value(raw: &[u8]) -> Option<Vec<u8>> {
    let mut start = 0usize;
    let mut end = raw.len();
    while start < end && is_http_whitespace(raw[start]) {
        start += 1;
    }
    while end > start && is_http_whitespace(raw[end - 1]) {
        end -= 1;
    }
    let slice = &raw[start..end];
    if slice.iter().any(|&b| matches!(b, 0x00 | 0x0A | 0x0D)) {
        return None;
    }
    Some(slice.to_vec())
}

impl HeadersData {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            generation: 0,
            sorted_cache: None,
        }
    }

    #[inline]
    fn bump(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.sorted_cache = None;
    }

    fn append_raw(&mut self, mut name: Vec<u8>, value: Vec<u8>) {
        name.make_ascii_lowercase();
        self.entries.push((name, value));
        self.bump();
    }

    fn set_raw(&mut self, mut name: Vec<u8>, value: Vec<u8>) {
        name.make_ascii_lowercase();
        let mut found = false;
        self.entries.retain_mut(|(k, v)| {
            if k != &name {
                return true;
            }
            if !found {
                found = true;
                *v = value.clone();
                true
            } else {
                false
            }
        });
        if !found {
            self.entries.push((name, value));
        }
        self.bump();
    }

    fn delete_raw(&mut self, name: &[u8]) {
        let before = self.entries.len();
        self.entries.retain(|(k, _)| !k.eq_ignore_ascii_case(name));
        if self.entries.len() != before {
            self.bump();
        }
    }

    fn has_raw(&self, name: &[u8]) -> bool {
        self.entries
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case(name))
    }

    fn get_raw(&self, name: &[u8]) -> Option<Vec<u8>> {
        let mut out: Option<Vec<u8>> = None;
        for (k, v) in &self.entries {
            if k.eq_ignore_ascii_case(name) {
                match &mut out {
                    Some(buf) => {
                        buf.extend_from_slice(b", ");
                        buf.extend_from_slice(v);
                    }
                    None => out = Some(v.clone()),
                }
            }
        }
        out
    }

    fn sorted_live(&mut self) -> &[(Vec<u8>, Vec<u8>)] {
        if self
            .sorted_cache
            .as_ref()
            .is_none_or(|(g, _)| *g != self.generation)
        {
            let built = self.sort_and_combine();
            self.sorted_cache = Some((self.generation, built));
        }
        &self.sorted_cache.as_ref().unwrap().1
    }

    fn sort_and_combine(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        if self.entries.is_empty() {
            return Vec::new();
        }
        let mut indices: Vec<usize> = (0..self.entries.len()).collect();
        // Rust's slice::sort_by is stable, preserving insertion order for set-cookie and combined values.
        indices.sort_by(|&a, &b| self.entries[a].0.cmp(&self.entries[b].0));

        let mut out: Vec<(Vec<u8>, Vec<u8>)> = Vec::with_capacity(indices.len());
        let mut i = 0;
        while i < indices.len() {
            let name = &self.entries[indices[i]].0;
            if name.as_slice() == b"set-cookie" {
                out.push((name.clone(), self.entries[indices[i]].1.clone()));
                i += 1;
            } else {
                let mut combined = self.entries[indices[i]].1.clone();
                i += 1;
                while i < indices.len() && &self.entries[indices[i]].0 == name {
                    combined.extend_from_slice(b", ");
                    combined.extend_from_slice(&self.entries[indices[i]].1);
                    i += 1;
                }
                out.push((name.clone(), combined));
            }
        }
        out
    }
}

fn validate_name_arg(ctx: *mut JSContext, val: JSValue) -> JsResult<Vec<u8>> {
    let name = to_byte_string(ctx, val)?;
    if !is_valid_header_name(&name) {
        return Err(throw_type_error(ctx, c"Invalid header name"));
    }
    Ok(name)
}

fn validate_pair(
    ctx: *mut JSContext,
    name_val: JSValue,
    value_val: JSValue,
) -> JsResult<(Vec<u8>, Vec<u8>)> {
    let name = validate_name_arg(ctx, name_val)?;
    let raw_val = to_byte_string(ctx, value_val)?;
    let Some(norm) = normalize_header_value(&raw_val) else {
        return Err(throw_type_error(ctx, c"Invalid header value"));
    };
    Ok((name, norm))
}

fn fill_headers(ctx: *mut JSContext, h: &mut HeadersData, init: JSValue) -> JsResult<()> {
    if init.is_undefined() {
        return Ok(());
    }
    if !init.is_object() {
        return Err(throw_type_error(
            ctx,
            c"Headers init must be a Headers instance, iterable, or record object",
        ));
    }
    if let Some(src) = try_get_opaque::<HeadersData>(init, reg().headers_class) {
        for (k, v) in &src.entries {
            h.entries.push((k.clone(), v.clone()));
        }
        return Ok(());
    }
    if has_iterator_method(ctx, init)? {
        return for_each_iterable(ctx, init, |item| {
            if !item.raw().is_object() {
                return Err(throw_type_error(
                    ctx,
                    c"Headers tuple must be an iterable of length 2",
                ));
            }
            let mut elems: Vec<JsVal> = Vec::with_capacity(2);
            for_each_iterable(ctx, item.raw(), |elem| {
                if elems.len() >= 2 {
                    return Err(throw_type_error(
                        ctx,
                        c"Headers tuple must contain exactly 2 items",
                    ));
                }
                elems.push(elem);
                Ok(())
            })?;
            if elems.len() != 2 {
                return Err(throw_type_error(
                    ctx,
                    c"Headers tuple must contain exactly 2 items",
                ));
            }
            let (name, val) = validate_pair(ctx, elems[0].raw(), elems[1].raw())?;
            h.append_raw(name, val);
            Ok(())
        });
    }
    for_each_own_enumerable(ctx, init, |k_val, v_val| {
        let (name, val) = validate_pair(ctx, k_val.raw(), v_val.raw())?;
        h.append_raw(name, val);
        Ok(())
    })
}

unsafe extern "C" fn headers_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"Headers constructor cannot be invoked without 'new'",
            ));
        }
        let mut data = HeadersData::new();
        if argc >= 1 {
            fill_headers(ctx, &mut data, unsafe { *argv })?;
        }
        construct_object(ctx, new_target, reg().headers_class, data)
    })())
}

unsafe extern "C" fn headers_append(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_mut::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"append requires 2 arguments"));
        }
        let (name, val) = validate_pair(ctx, unsafe { *argv }, unsafe { *argv.add(1) })?;
        h.append_raw(name, val);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn headers_delete(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_mut::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"delete requires 1 argument"));
        }
        let name = validate_name_arg(ctx, unsafe { *argv })?;
        h.delete_raw(&name);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn headers_get(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_ref::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"get requires 1 argument"));
        }
        let name = validate_name_arg(ctx, unsafe { *argv })?;
        match h.get_raw(&name) {
            Some(v) => new_byte_string(ctx, &v),
            None => Ok(JsVal::null(ctx)),
        }
    })())
}

unsafe extern "C" fn headers_get_set_cookie(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_ref::<HeadersData>(ctx, this_val, reg().headers_class)?;
        let arr = new_array(ctx)?;
        let mut idx = 0u32;
        for (k, v) in &h.entries {
            if k.as_slice() == b"set-cookie" {
                let sv = new_byte_string(ctx, v)?;
                check_int(unsafe {
                    JS_DefinePropertyValueUint32(ctx, arr.raw(), idx, sv.into_raw(), JS_PROP_C_W_E)
                })?;
                idx += 1;
            }
        }
        Ok(arr)
    })())
}

unsafe extern "C" fn headers_has(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_ref::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"has requires 1 argument"));
        }
        let name = validate_name_arg(ctx, unsafe { *argv })?;
        Ok(JsVal::bool(ctx, h.has_raw(&name)))
    })())
}

unsafe extern "C" fn headers_set(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let h = get_opaque_mut::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"set requires 2 arguments"));
        }
        let (name, val) = validate_pair(ctx, unsafe { *argv }, unsafe { *argv.add(1) })?;
        h.set_raw(name, val);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn headers_iter(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<HeadersData>(ctx, this_val, reg().headers_class)?;
        let kind = match magic {
            0 => IterKind::Entries,
            1 => IterKind::Keys,
            _ => IterKind::Values,
        };
        new_live_iter(ctx, IterSource::Headers, kind, this_val)
    })())
}

pub fn iter_next_item(
    ctx: *mut JSContext,
    target: JSValue,
    index: usize,
    kind: IterKind,
) -> JsResult<Option<JsVal>> {
    let h = get_opaque_mut::<HeadersData>(ctx, target, reg().headers_class)?;
    let sorted = h.sorted_live();
    let Some((k, v)) = sorted.get(index) else {
        return Ok(None);
    };
    let val = match kind {
        IterKind::Keys => new_byte_string(ctx, k)?,
        IterKind::Values => new_byte_string(ctx, v)?,
        IterKind::Entries => {
            let pair = new_array(ctx)?;
            let ks = new_byte_string(ctx, k)?;
            let vs = new_byte_string(ctx, v)?;
            check_int(unsafe {
                JS_DefinePropertyValueUint32(ctx, pair.raw(), 0, ks.into_raw(), JS_PROP_C_W_E)
            })?;
            check_int(unsafe {
                JS_DefinePropertyValueUint32(ctx, pair.raw(), 1, vs.into_raw(), JS_PROP_C_W_E)
            })?;
            pair
        }
    };
    Ok(Some(val))
}

unsafe extern "C" fn headers_for_each(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<HeadersData>(ctx, this_val, reg().headers_class)?;
        if argc < 1 || !unsafe { JS_IsFunction(ctx, *argv) } {
            return Err(throw_type_error(
                ctx,
                c"forEach requires a callback function",
            ));
        }
        let callback = unsafe { *argv };
        let receiver = if argc >= 2 {
            unsafe { *argv.add(1) }
        } else {
            JSValue::UNDEFINED
        };
        let mut idx = 0usize;
        loop {
            let entry = {
                let h = get_opaque_mut::<HeadersData>(ctx, this_val, reg().headers_class)?;
                h.sorted_live().get(idx).cloned()
            };
            let Some((k, v)) = entry else {
                break;
            };
            let js_v = new_byte_string(ctx, &v)?;
            let js_k = new_byte_string(ctx, &k)?;
            let args = [js_v.raw(), js_k.raw(), this_val];
            let _ = JsVal::from_raw(ctx, unsafe {
                JS_Call(ctx, callback, receiver, 3, args.as_ptr())
            })?;
            idx += 1;
        }
        Ok(JsVal::undefined(ctx))
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    let class_id = register_class(rt, c"Headers", Some(drop_opaque::<HeadersData>), None)?;
    reg_mut().headers_class = class_id;

    let proto = new_object(ctx)?;
    define_method(ctx, proto.raw(), c"append", 2, headers_append, true)?;
    define_method(ctx, proto.raw(), c"delete", 1, headers_delete, true)?;
    define_method(ctx, proto.raw(), c"get", 1, headers_get, true)?;
    define_method(
        ctx,
        proto.raw(),
        c"getSetCookie",
        0,
        headers_get_set_cookie,
        true,
    )?;
    define_method(ctx, proto.raw(), c"has", 1, headers_has, true)?;
    define_method(ctx, proto.raw(), c"set", 2, headers_set, true)?;
    define_method_magic(ctx, proto.raw(), c"entries", 0, headers_iter, 0, true)?;
    define_method_magic(ctx, proto.raw(), c"keys", 0, headers_iter, 1, true)?;
    define_method_magic(ctx, proto.raw(), c"values", 0, headers_iter, 2, true)?;
    define_method(ctx, proto.raw(), c"forEach", 1, headers_for_each, true)?;
    let entries_fn = get_prop_str(ctx, proto.raw(), c"entries")?;
    define_symbol_iterator(ctx, proto.raw(), entries_fn)?;

    let ctor = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            headers_ctor as *const c_void,
            c"Headers".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, class_id, c"Headers", ctor, proto)?;
    Ok(())
}
