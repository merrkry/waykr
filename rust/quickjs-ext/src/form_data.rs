//! QuickJS bindings for WHATWG `FormData` with live iterators and `Blob`/`File` support.

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};
use core::ptr;

use crate::blob::{get_blob_ref_any, make_file_from_blob};
use crate::qjs::*;

pub struct FormDataEntry {
    pub name: String,
    /// Either a JS string or a `File` JS object (owned `JSValue`).
    pub value: JSValue,
}

pub struct FormDataState {
    pub entries: Vec<FormDataEntry>,
}

unsafe extern "C" fn form_data_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let ptr = unsafe { JS_GetOpaque(val, reg().form_data_class) } as *mut FormDataState;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let boxed = Box::from_raw(ptr);
            for e in boxed.entries {
                JS_FreeValueRT(rt, e.value);
            }
        }
    }
}

unsafe extern "C" fn form_data_gc_mark(
    rt: *mut JSRuntime,
    val: JSValue,
    mark_func: *mut JSMarkFunc,
) {
    let ptr = unsafe { JS_GetOpaque(val, reg().form_data_class) } as *const FormDataState;
    if !ptr.is_null() {
        unsafe {
            for e in &(*ptr).entries {
                JS_MarkValue(rt, e.value, mark_func);
            }
        }
    }
}

fn coerce_form_value(
    ctx: *mut JSContext,
    val: JSValue,
    filename: Option<JSValue>,
) -> JsResult<JsVal> {
    if let Some(blob) = get_blob_ref_any(val) {
        let is_file = unsafe { JS_GetClassID(val) } == reg().file_class;
        if is_file && filename.is_none() {
            return Ok(JsVal::dup(ctx, val));
        }
        let name = match filename {
            Some(fn_val) => to_usv_string(ctx, fn_val)?,
            None => String::from("blob"),
        };
        return make_file_from_blob(ctx, blob, name);
    }
    if filename.is_some() {
        return Err(throw_type_error(
            ctx,
            c"FormData filename argument is only valid for Blob values",
        ));
    }
    let s = to_usv_string(ctx, val)?;
    new_string(ctx, &s)
}

unsafe extern "C" fn fd_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"FormData constructor cannot be invoked without 'new'",
            ));
        }
        construct_object(
            ctx,
            new_target,
            reg().form_data_class,
            FormDataState {
                entries: Vec::new(),
            },
        )
    })())
}

unsafe extern "C" fn fd_append(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_mut::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 2 {
            return Err(throw_type_error(
                ctx,
                c"append requires at least 2 arguments",
            ));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let filename = if argc >= 3 && !unsafe { *argv.add(2) }.is_undefined() {
            Some(unsafe { *argv.add(2) })
        } else {
            None
        };
        let value = coerce_form_value(ctx, unsafe { *argv.add(1) }, filename)?;
        fd.entries.push(FormDataEntry {
            name,
            value: value.into_raw(),
        });
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn fd_set(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_mut::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"set requires at least 2 arguments"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let filename = if argc >= 3 && !unsafe { *argv.add(2) }.is_undefined() {
            Some(unsafe { *argv.add(2) })
        } else {
            None
        };
        let value = coerce_form_value(ctx, unsafe { *argv.add(1) }, filename)?;
        let mut found = false;
        let mut i = 0;
        while i < fd.entries.len() {
            if fd.entries[i].name == name {
                if !found {
                    found = true;
                    let old =
                        core::mem::replace(&mut fd.entries[i].value, value.clone_val().into_raw());
                    unsafe { JS_FreeValue(ctx, old) };
                    i += 1;
                } else {
                    let removed = fd.entries.remove(i);
                    unsafe { JS_FreeValue(ctx, removed.value) };
                }
            } else {
                i += 1;
            }
        }
        if !found {
            fd.entries.push(FormDataEntry {
                name,
                value: value.into_raw(),
            });
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn fd_delete(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_mut::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"delete requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let mut i = 0;
        while i < fd.entries.len() {
            if fd.entries[i].name == name {
                let removed = fd.entries.remove(i);
                unsafe { JS_FreeValue(ctx, removed.value) };
            } else {
                i += 1;
            }
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn fd_get(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"get requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        match fd.entries.iter().find(|e| e.name == name) {
            Some(e) => Ok(JsVal::dup(ctx, e.value)),
            None => Ok(JsVal::null(ctx)),
        }
    })())
}

unsafe extern "C" fn fd_get_all(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"getAll requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let arr = new_array(ctx)?;
        let mut idx = 0u32;
        for e in &fd.entries {
            if e.name == name {
                let v = JsVal::dup(ctx, e.value);
                check_int(unsafe {
                    JS_DefinePropertyValueUint32(ctx, arr.raw(), idx, v.into_raw(), JS_PROP_C_W_E)
                })?;
                idx += 1;
            }
        }
        Ok(arr)
    })())
}

unsafe extern "C" fn fd_has(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let fd = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"has requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        Ok(JsVal::bool(ctx, fd.entries.iter().any(|e| e.name == name)))
    })())
}

unsafe extern "C" fn fd_iter(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
        let kind = match magic {
            0 => IterKind::Entries,
            1 => IterKind::Keys,
            _ => IterKind::Values,
        };
        new_live_iter(ctx, IterSource::FormData, kind, this_val)
    })())
}

pub fn iter_next_item(
    ctx: *mut JSContext,
    target: JSValue,
    index: usize,
    kind: IterKind,
) -> JsResult<Option<JsVal>> {
    let fd = get_opaque_ref::<FormDataState>(ctx, target, reg().form_data_class)?;
    let Some(entry) = fd.entries.get(index) else {
        return Ok(None);
    };
    let val = match kind {
        IterKind::Keys => new_string(ctx, &entry.name)?,
        IterKind::Values => JsVal::dup(ctx, entry.value),
        IterKind::Entries => {
            let pair = new_array(ctx)?;
            let ks = new_string(ctx, &entry.name)?;
            let vs = JsVal::dup(ctx, entry.value);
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

unsafe extern "C" fn fd_for_each(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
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
            let pair = {
                let fd = get_opaque_ref::<FormDataState>(ctx, this_val, reg().form_data_class)?;
                fd.entries
                    .get(idx)
                    .map(|e| (e.name.clone(), JsVal::dup(ctx, e.value)))
            };
            let Some((k, v)) = pair else {
                break;
            };
            let js_k = new_string(ctx, &k)?;
            let args = [v.raw(), js_k.raw(), this_val];
            let _ = JsVal::from_raw(ctx, unsafe {
                JS_Call(ctx, callback, receiver, 3, args.as_ptr())
            })?;
            idx += 1;
        }
        Ok(JsVal::undefined(ctx))
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    let class_id = register_class(
        rt,
        c"FormData",
        Some(form_data_finalizer),
        Some(form_data_gc_mark),
    )?;
    reg_mut().form_data_class = class_id;

    let proto = new_object(ctx)?;
    define_method(ctx, proto.raw(), c"append", 2, fd_append, true)?;
    define_method(ctx, proto.raw(), c"delete", 1, fd_delete, true)?;
    define_method(ctx, proto.raw(), c"get", 1, fd_get, true)?;
    define_method(ctx, proto.raw(), c"getAll", 1, fd_get_all, true)?;
    define_method(ctx, proto.raw(), c"has", 1, fd_has, true)?;
    define_method(ctx, proto.raw(), c"set", 2, fd_set, true)?;
    define_method_magic(ctx, proto.raw(), c"entries", 0, fd_iter, 0, true)?;
    define_method_magic(ctx, proto.raw(), c"keys", 0, fd_iter, 1, true)?;
    define_method_magic(ctx, proto.raw(), c"values", 0, fd_iter, 2, true)?;
    define_method(ctx, proto.raw(), c"forEach", 1, fd_for_each, true)?;
    let entries_fn = get_prop_str(ctx, proto.raw(), c"entries")?;
    define_symbol_iterator(ctx, proto.raw(), entries_fn)?;

    let ctor = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            fd_ctor as *const c_void,
            c"FormData".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, class_id, c"FormData", ctor, proto)?;
    Ok(())
}
