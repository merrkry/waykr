//! QuickJS bindings for W3C File API `Blob` and `File`.

use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};

use crate::qjs::*;

#[derive(Clone)]
pub struct BlobData {
    pub bytes: Vec<u8>,
    pub mime_type: String,
    /// Present for `File` instances, `None` for plain `Blob`.
    pub file_meta: Option<FileMeta>,
}

#[derive(Clone)]
pub struct FileMeta {
    pub name: String,
    pub last_modified: i64,
}

fn normalize_mime_type(raw: &str) -> String {
    if raw.bytes().any(|b| !(0x20..=0x7E).contains(&b)) {
        return String::new();
    }
    raw.to_ascii_lowercase()
}

fn append_string_with_endings(out: &mut Vec<u8>, s: &str, native_endings: bool) {
    if !native_endings {
        out.extend_from_slice(s.as_bytes());
        return;
    }
    // On POSIX/WASI, native line ending is `\n` (normalize `\r\n` and `\r` -> `\n`).
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push(b'\n');
            if bytes.get(i + 1) == Some(&b'\n') {
                i += 2;
            } else {
                i += 1;
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
}

fn collect_blob_parts(
    ctx: *mut JSContext,
    parts_val: JSValue,
    native_endings: bool,
) -> JsResult<Vec<u8>> {
    let mut out = Vec::new();
    for_each_iterable(ctx, parts_val, |part| {
        let raw = part.raw();
        if let Some(blob) = get_blob_ref_any(raw) {
            if out.try_reserve(blob.bytes.len()).is_err() {
                return Err(throw_oom(ctx));
            }
            out.extend_from_slice(&blob.bytes);
            return Ok(());
        }
        if unsafe { JS_IsArrayBuffer(raw) || JS_GetTypedArrayType(raw) >= 0 || JS_IsDataView(raw) }
        {
            with_buffer_source(ctx, raw, |slice| {
                if out.try_reserve(slice.len()).is_err() {
                    return Err(throw_oom(ctx));
                }
                out.extend_from_slice(slice);
                Ok(())
            })?;
            return Ok(());
        }
        let s = to_usv_string(ctx, raw)?;
        if out.try_reserve(s.len()).is_err() {
            return Err(throw_oom(ctx));
        }
        append_string_with_endings(&mut out, &s, native_endings);
        Ok(())
    })?;
    Ok(out)
}

fn parse_blob_options(ctx: *mut JSContext, opts: JSValue) -> JsResult<(String, bool)> {
    if opts.is_undefined() || opts.is_null() {
        return Ok((String::new(), false));
    }
    if !opts.is_object() {
        return Err(throw_type_error(ctx, c"Blob options must be an object"));
    }
    let type_val = get_prop_str(ctx, opts, c"type")?;
    let mime = if type_val.raw().is_undefined() {
        String::new()
    } else {
        normalize_mime_type(&to_dom_string(ctx, type_val.raw())?)
    };
    let end_val = get_prop_str(ctx, opts, c"endings")?;
    let native = if end_val.raw().is_undefined() {
        false
    } else {
        match to_dom_string(ctx, end_val.raw())?.as_str() {
            "transparent" => false,
            "native" => true,
            _ => {
                return Err(throw_type_error(
                    ctx,
                    c"Blob endings must be 'transparent' or 'native'",
                ));
            }
        }
    };
    Ok((mime, native))
}

#[inline]
pub fn get_blob_ref_any(val: JSValue) -> Option<&'static BlobData> {
    try_get_opaque::<BlobData>(val, reg().blob_class)
        .or_else(|| try_get_opaque::<BlobData>(val, reg().file_class))
}

fn require_blob(ctx: *mut JSContext, this_val: JSValue) -> JsResult<&'static BlobData> {
    get_blob_ref_any(this_val).ok_or_else(|| throw_type_error(ctx, c"Illegal invocation"))
}

pub fn make_file_from_blob(
    ctx: *mut JSContext,
    blob: &BlobData,
    filename: String,
) -> JsResult<JsVal> {
    let data = BlobData {
        bytes: blob.bytes.clone(),
        mime_type: blob.mime_type.clone(),
        file_meta: Some(FileMeta {
            name: filename,
            last_modified: blob
                .file_meta
                .as_ref()
                .map(|m| m.last_modified)
                .unwrap_or(0),
        }),
    };
    construct_object(ctx, JSValue::UNDEFINED, reg().file_class, data)
}

pub fn clone_blob_or_file(
    ctx: *mut JSContext,
    val: JSValue,
    class_id: JSClassID,
) -> JsResult<JsVal> {
    let src = get_opaque_ref::<BlobData>(ctx, val, class_id)?;
    construct_object(ctx, JSValue::UNDEFINED, class_id, src.clone())
}

// ---- Blob methods ----

unsafe extern "C" fn blob_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"Blob constructor cannot be invoked without 'new'",
            ));
        }
        let (mime_type, native) = if argc >= 2 {
            parse_blob_options(ctx, unsafe { *argv.add(1) })?
        } else {
            (String::new(), false)
        };
        let bytes = if argc >= 1 && !unsafe { *argv }.is_undefined() {
            collect_blob_parts(ctx, unsafe { *argv }, native)?
        } else {
            Vec::new()
        };
        construct_object(
            ctx,
            new_target,
            reg().blob_class,
            BlobData {
                bytes,
                mime_type,
                file_meta: None,
            },
        )
    })())
}

unsafe extern "C" fn blob_get_size(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        JsVal::from_raw(ctx, JSValue::from_usize(b.bytes.len()))
    })())
}

unsafe extern "C" fn blob_get_type(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        new_string(ctx, &b.mime_type)
    })())
}

unsafe extern "C" fn blob_slice(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        let len = b.bytes.len() as i64;
        let start = if argc >= 1 && !unsafe { *argv }.is_undefined() {
            let s = to_i64(ctx, unsafe { *argv })?;
            if s < 0 { (len + s).max(0) } else { s.min(len) }
        } else {
            0
        };
        let end = if argc >= 2 && !unsafe { *argv.add(1) }.is_undefined() {
            let e = to_i64(ctx, unsafe { *argv.add(1) })?;
            if e < 0 { (len + e).max(0) } else { e.min(len) }
        } else {
            len
        };
        let mime_type = if argc >= 3 && !unsafe { *argv.add(2) }.is_undefined() {
            normalize_mime_type(&to_dom_string(ctx, unsafe { *argv.add(2) })?)
        } else {
            String::new()
        };
        let slice = if end > start {
            b.bytes[start as usize..end as usize].to_vec()
        } else {
            Vec::new()
        };
        construct_object(
            ctx,
            JSValue::UNDEFINED,
            reg().blob_class,
            BlobData {
                bytes: slice,
                mime_type,
                file_meta: None,
            },
        )
    })())
}

unsafe extern "C" fn blob_array_buffer(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        let ab = new_array_buffer(ctx, &b.bytes)?;
        resolved_promise(ctx, ab)
    })())
}

unsafe extern "C" fn blob_bytes(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        let arr = new_uint8_array(ctx, &b.bytes)?;
        resolved_promise(ctx, arr)
    })())
}

unsafe extern "C" fn blob_text(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let b = require_blob(ctx, this_val)?;
        // Per File API spec: UTF-8 decode with BOM stripping.
        let (decoded, _) = encoding_rs::UTF_8.decode_with_bom_removal(&b.bytes);
        let s = new_string(ctx, &decoded)?;
        resolved_promise(ctx, s)
    })())
}

// ---- File ----

fn current_epoch_ms(ctx: *mut JSContext) -> JsResult<i64> {
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    let date = get_prop_str(ctx, global.raw(), c"Date")?;
    let now_fn = get_prop_str(ctx, date.raw(), c"now")?;
    let v = JsVal::from_raw(ctx, unsafe {
        JS_Call(ctx, now_fn.raw(), date.raw(), 0, core::ptr::null())
    })?;
    to_i64(ctx, v.raw())
}

unsafe extern "C" fn file_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"File constructor cannot be invoked without 'new'",
            ));
        }
        if argc < 2 {
            return Err(throw_type_error(
                ctx,
                c"File constructor requires 2 arguments",
            ));
        }
        let parts_val = unsafe { *argv };
        let name = to_dom_string(ctx, unsafe { *argv.add(1) })?;
        let (mime_type, native, last_modified) = if argc >= 3 {
            let opts = unsafe { *argv.add(2) };
            let (m, n) = parse_blob_options(ctx, opts)?;
            let lm = if opts.is_object() {
                let lm_val = get_prop_str(ctx, opts, c"lastModified")?;
                if lm_val.raw().is_undefined() {
                    current_epoch_ms(ctx)?
                } else {
                    to_i64(ctx, lm_val.raw())?
                }
            } else {
                current_epoch_ms(ctx)?
            };
            (m, n, lm)
        } else {
            (String::new(), false, current_epoch_ms(ctx)?)
        };
        let bytes = collect_blob_parts(ctx, parts_val, native)?;
        construct_object(
            ctx,
            new_target,
            reg().file_class,
            BlobData {
                bytes,
                mime_type,
                file_meta: Some(FileMeta {
                    name,
                    last_modified,
                }),
            },
        )
    })())
}

unsafe extern "C" fn file_get_name(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let f = get_opaque_ref::<BlobData>(ctx, this_val, reg().file_class)?;
        let name = f.file_meta.as_ref().map(|m| m.name.as_str()).unwrap_or("");
        new_string(ctx, name)
    })())
}

unsafe extern "C" fn file_get_last_modified(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let f = get_opaque_ref::<BlobData>(ctx, this_val, reg().file_class)?;
        let lm = f.file_meta.as_ref().map(|m| m.last_modified).unwrap_or(0);
        JsVal::from_raw(ctx, JSValue::from_f64(lm as f64))
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    // ---- Blob ----
    let blob_class = register_class(rt, c"Blob", Some(drop_opaque::<BlobData>), None)?;
    reg_mut().blob_class = blob_class;

    let blob_proto = new_object(ctx)?;
    define_getset(
        ctx,
        blob_proto.raw(),
        c"size",
        Some(blob_get_size),
        None,
        true,
    )?;
    define_getset(
        ctx,
        blob_proto.raw(),
        c"type",
        Some(blob_get_type),
        None,
        true,
    )?;
    define_method(ctx, blob_proto.raw(), c"slice", 0, blob_slice, true)?;
    define_method(
        ctx,
        blob_proto.raw(),
        c"arrayBuffer",
        0,
        blob_array_buffer,
        true,
    )?;
    define_method(ctx, blob_proto.raw(), c"bytes", 0, blob_bytes, true)?;
    define_method(ctx, blob_proto.raw(), c"text", 0, blob_text, true)?;

    let blob_proto_ref = blob_proto.clone_val();
    let blob_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            blob_ctor as *const c_void,
            c"Blob".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, blob_class, c"Blob", blob_ctor_val, blob_proto)?;

    // ---- File extends Blob ----
    let file_class = register_class(rt, c"File", Some(drop_opaque::<BlobData>), None)?;
    reg_mut().file_class = file_class;

    let file_proto = JsVal::from_raw(ctx, unsafe { JS_NewObjectProto(ctx, blob_proto_ref.raw()) })?;
    define_getset(
        ctx,
        file_proto.raw(),
        c"name",
        Some(file_get_name),
        None,
        true,
    )?;
    define_getset(
        ctx,
        file_proto.raw(),
        c"lastModified",
        Some(file_get_last_modified),
        None,
        true,
    )?;

    let file_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            file_ctor as *const c_void,
            c"File".as_ptr(),
            2,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, file_class, c"File", file_ctor_val, file_proto)?;

    Ok(())
}
