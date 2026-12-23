//! QuickJS bindings for WHATWG `TextEncoder` and `TextDecoder` backed by `encoding_rs`.
//!
//! Supports all 39 WHATWG Encoding Standard encodings (UTF-8, UTF-16LE/BE,
//! windows-1252/latin1, ISO-8859-*, GBK, GB18030, Big5, Shift_JIS, EUC-JP,
//! EUC-KR, etc.) with full streaming, fatal mode, BOM handling, and snapshot/restore.

use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};
use encoding_rs::{Decoder, DecoderResult, Encoding};

use crate::qjs::*;

struct TextEncoderData;

struct TextDecoderData {
    encoding: &'static Encoding,
    fatal: bool,
    ignore_bom: bool,
    do_not_flush: bool,
    decoder: Decoder,
}

impl TextDecoderData {
    fn new(encoding: &'static Encoding, fatal: bool, ignore_bom: bool) -> Self {
        let decoder = Self::make_decoder(encoding, ignore_bom);
        Self {
            encoding,
            fatal,
            ignore_bom,
            do_not_flush: false,
            decoder,
        }
    }

    fn make_decoder(encoding: &'static Encoding, ignore_bom: bool) -> Decoder {
        if ignore_bom {
            encoding.new_decoder_without_bom_handling()
        } else {
            encoding.new_decoder()
        }
    }

    fn reset(&mut self) {
        self.decoder = Self::make_decoder(self.encoding, self.ignore_bom);
        self.do_not_flush = false;
    }
}

// ---- TextEncoder ----

unsafe extern "C" fn te_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"TextEncoder constructor cannot be invoked without 'new'",
            ));
        }
        construct_object(ctx, new_target, reg().text_encoder_class, TextEncoderData)
    })())
}

unsafe extern "C" fn te_get_encoding(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<TextEncoderData>(ctx, this_val, reg().text_encoder_class)?;
        new_string(ctx, "utf-8")
    })())
}

unsafe extern "C" fn te_encode(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<TextEncoderData>(ctx, this_val, reg().text_encoder_class)?;
        if argc < 1 || unsafe { *argv }.is_undefined() {
            return new_uint8_array(ctx, &[]);
        }
        let s = to_usv_string(ctx, unsafe { *argv })?;
        new_uint8_array(ctx, s.as_bytes())
    })())
}

#[inline]
fn is_hi_surr(u: u16) -> bool {
    (0xD800..=0xDBFF).contains(&u)
}

#[inline]
fn is_lo_surr(u: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&u)
}

unsafe extern "C" fn te_encode_into(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<TextEncoderData>(ctx, this_val, reg().text_encoder_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"encodeInto requires 2 arguments"));
        }
        let src_val = unsafe { *argv };
        let dst_val = unsafe { *argv.add(1) };

        if unsafe { JS_GetTypedArrayType(dst_val) } != JS_TYPED_ARRAY_UINT8 {
            return Err(throw_type_error(
                ctx,
                c"encodeInto destination must be a Uint8Array",
            ));
        }
        let mut byte_offset = 0usize;
        let mut byte_length = 0usize;
        let mut bpe = 0usize;
        let ab = JsVal::from_raw(ctx, unsafe {
            JS_GetTypedArrayBuffer(ctx, dst_val, &mut byte_offset, &mut byte_length, &mut bpe)
        })?;
        let mut ab_size = 0usize;
        let ab_ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, ab.raw()) };

        let units = if src_val.is_undefined() {
            Vec::new()
        } else {
            to_utf16_vec(ctx, src_val)?
        };

        let mut read = 0usize;
        let mut written = 0usize;

        if !ab_ptr.is_null() && byte_length > 0 {
            let avail = byte_length.min(ab_size.saturating_sub(byte_offset));
            let dest = unsafe { core::slice::from_raw_parts_mut(ab_ptr.add(byte_offset), avail) };
            let mut i = 0usize;
            while i < units.len() {
                let u = units[i];
                let (cp, step) = if is_hi_surr(u) && i + 1 < units.len() && is_lo_surr(units[i + 1])
                {
                    let hi = (u as u32) - 0xD800;
                    let lo = (units[i + 1] as u32) - 0xDC00;
                    (char::from_u32(0x10000 + (hi << 10) + lo).unwrap(), 2)
                } else if is_hi_surr(u) || is_lo_surr(u) {
                    ('\u{FFFD}', 1)
                } else {
                    (char::from_u32(u as u32).unwrap(), 1)
                };
                let needed = cp.len_utf8();
                if dest.len() - written < needed {
                    break;
                }
                cp.encode_utf8(&mut dest[written..]);
                written += needed;
                read += step;
                i += step;
            }
        }

        let res = new_object(ctx)?;
        check_int(unsafe {
            JS_DefinePropertyValueStr(
                ctx,
                res.raw(),
                c"read".as_ptr(),
                JSValue::from_usize(read),
                JS_PROP_C_W_E,
            )
        })?;
        check_int(unsafe {
            JS_DefinePropertyValueStr(
                ctx,
                res.raw(),
                c"written".as_ptr(),
                JSValue::from_usize(written),
                JS_PROP_C_W_E,
            )
        })?;
        Ok(res)
    })())
}

// ---- TextDecoder ----

unsafe extern "C" fn td_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"TextDecoder constructor cannot be invoked without 'new'",
            ));
        }
        let encoding = if argc >= 1 && !unsafe { *argv }.is_undefined() {
            let label = to_dom_string(ctx, unsafe { *argv })?;
            match Encoding::for_label(label.as_bytes()) {
                Some(enc) if enc != encoding_rs::REPLACEMENT => enc,
                _ => {
                    return Err(throw_range_error(
                        ctx,
                        c"The encoding label provided is not supported.",
                    ));
                }
            }
        } else {
            encoding_rs::UTF_8
        };

        let mut fatal = false;
        let mut ignore_bom = false;
        if argc >= 2 {
            let opts = unsafe { *argv.add(1) };
            if !opts.is_undefined() && !opts.is_null() {
                if !opts.is_object() {
                    return Err(throw_type_error(
                        ctx,
                        c"TextDecoder options must be an object",
                    ));
                }
                let f_val = get_prop_str(ctx, opts, c"fatal")?;
                fatal = to_bool(ctx, f_val.raw())?;
                let b_val = get_prop_str(ctx, opts, c"ignoreBOM")?;
                ignore_bom = to_bool(ctx, b_val.raw())?;
            }
        }

        construct_object(
            ctx,
            new_target,
            reg().text_decoder_class,
            TextDecoderData::new(encoding, fatal, ignore_bom),
        )
    })())
}

unsafe extern "C" fn td_get_encoding(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let d = get_opaque_ref::<TextDecoderData>(ctx, this_val, reg().text_decoder_class)?;
        let mut lower = String::from(d.encoding.name());
        lower.make_ascii_lowercase();
        new_string(ctx, &lower)
    })())
}

unsafe extern "C" fn td_get_fatal(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let d = get_opaque_ref::<TextDecoderData>(ctx, this_val, reg().text_decoder_class)?;
        Ok(JsVal::bool(ctx, d.fatal))
    })())
}

unsafe extern "C" fn td_get_ignore_bom(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let d = get_opaque_ref::<TextDecoderData>(ctx, this_val, reg().text_decoder_class)?;
        Ok(JsVal::bool(ctx, d.ignore_bom))
    })())
}

fn decode_bytes(
    ctx: *mut JSContext,
    d: &mut TextDecoderData,
    bytes: &[u8],
    stream: bool,
) -> JsResult<Result<String, ()>> {
    let last = !stream;
    let cap = d
        .decoder
        .max_utf8_buffer_length_without_replacement(bytes.len())
        .or_else(|| d.decoder.max_utf8_buffer_length(bytes.len()))
        .unwrap_or(bytes.len().saturating_mul(3).saturating_add(16));
    let initial = cap.min(bytes.len().saturating_mul(4).saturating_add(32));
    let mut out = try_string_with_capacity(ctx, initial)?;

    let mut offset = 0usize;
    loop {
        let slice = &bytes[offset..];
        if d.fatal {
            let (res, read) = d
                .decoder
                .decode_to_string_without_replacement(slice, &mut out, last);
            offset += read;
            match res {
                DecoderResult::InputEmpty => return Ok(Ok(out)),
                DecoderResult::OutputFull => {
                    if out.try_reserve(slice.len().max(64)).is_err() {
                        return Err(throw_oom(ctx));
                    }
                }
                DecoderResult::Malformed(_, _) => {
                    d.reset();
                    return Ok(Err(()));
                }
            }
        } else {
            let (res, read, _) = d.decoder.decode_to_string(slice, &mut out, last);
            offset += read;
            match res {
                encoding_rs::CoderResult::InputEmpty => return Ok(Ok(out)),
                encoding_rs::CoderResult::OutputFull => {
                    if out.try_reserve(slice.len().max(64)).is_err() {
                        return Err(throw_oom(ctx));
                    }
                }
            }
        }
    }
}

unsafe extern "C" fn td_decode(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let d = get_opaque_mut::<TextDecoderData>(ctx, this_val, reg().text_decoder_class)?;
        if !d.do_not_flush {
            d.reset();
        }
        let mut stream = false;
        if argc >= 2 {
            let opts = unsafe { *argv.add(1) };
            if !opts.is_undefined() && !opts.is_null() {
                if !opts.is_object() {
                    return Err(throw_type_error(
                        ctx,
                        c"TextDecoder.decode options must be an object",
                    ));
                }
                let s_val = get_prop_str(ctx, opts, c"stream")?;
                stream = to_bool(ctx, s_val.raw())?;
            }
        }
        d.do_not_flush = stream;

        let decoded = if argc < 1 || unsafe { *argv }.is_undefined() {
            decode_bytes(ctx, d, &[], stream)?
        } else {
            let input_val = unsafe { *argv };
            with_buffer_source(ctx, input_val, |bytes| decode_bytes(ctx, d, bytes, stream))?
        };
        match decoded {
            Ok(s) => new_string(ctx, &s),
            Err(()) => Err(throw_type_error(ctx, c"The encoded data was not valid.")),
        }
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    // ---- TextEncoder ----
    let te_class = register_class(
        rt,
        c"TextEncoder",
        Some(drop_opaque::<TextEncoderData>),
        None,
    )?;
    reg_mut().text_encoder_class = te_class;

    let te_proto = new_object(ctx)?;
    define_getset(
        ctx,
        te_proto.raw(),
        c"encoding",
        Some(te_get_encoding),
        None,
        true,
    )?;
    define_method(ctx, te_proto.raw(), c"encode", 0, te_encode, true)?;
    define_method(ctx, te_proto.raw(), c"encodeInto", 2, te_encode_into, true)?;

    let te_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            te_ctor as *const c_void,
            c"TextEncoder".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, te_class, c"TextEncoder", te_ctor_val, te_proto)?;

    // ---- TextDecoder ----
    let td_class = register_class(
        rt,
        c"TextDecoder",
        Some(drop_opaque::<TextDecoderData>),
        None,
    )?;
    reg_mut().text_decoder_class = td_class;

    let td_proto = new_object(ctx)?;
    define_getset(
        ctx,
        td_proto.raw(),
        c"encoding",
        Some(td_get_encoding),
        None,
        true,
    )?;
    define_getset(
        ctx,
        td_proto.raw(),
        c"fatal",
        Some(td_get_fatal),
        None,
        true,
    )?;
    define_getset(
        ctx,
        td_proto.raw(),
        c"ignoreBOM",
        Some(td_get_ignore_bom),
        None,
        true,
    )?;
    define_method(ctx, td_proto.raw(), c"decode", 0, td_decode, true)?;

    let td_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            td_ctor as *const c_void,
            c"TextDecoder".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, td_class, c"TextDecoder", td_ctor_val, td_proto)?;

    Ok(())
}
