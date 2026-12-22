//! QuickJS HTML `structuredClone(value, options?)` implementation.
//!
//! Fixes upstream `structured-clone.so` defects:
//! - O(1) cycle & shared-reference table (replacing O(N^2) linear scan)
//! - `options.transfer` support for `ArrayBuffer` (detaches transferred buffers)
//! - Shared `ArrayBuffer` preservation across multiple `TypedArray` / `DataView` views
//! - Sparse array `.length` preservation
//! - `JS_DefinePropertyValue` (never invokes `Object.prototype` setters)
//! - Recursive `Error.cause` (including cycles), `Error.stack`, `AggregateError.errors`, `DOMException`
//! - Boxed primitives (`Boolean`, `Number`, `String`, `BigInt`)
//! - Native clone support for `Blob`, `File`, `CryptoKey`
//! - Rejects non-cloneable built-ins (`WeakMap`, `WeakSet`, `WeakRef`, `FinalizationRegistry`,
//!   `URL`, `URLSearchParams`, `Headers`, `TextEncoder`, `TextDecoder`, `FormData`, `Event`,
//!   `EventTarget`, `AbortController`, `AbortSignal`, `Crypto`, `SubtleCrypto`) with `DataCloneError`

use alloc::vec;
use alloc::vec::Vec;
use core::ffi::{CStr, c_int};
use core::ptr;

use crate::qjs::*;

struct BuiltinClassIds {
    plain_object: JSClassID,
    array_obj: JSClassID,
    boolean_obj: JSClassID,
    number_obj: JSClassID,
    string_obj: JSClassID,
    bigint_obj: JSClassID,
    dom_exception: JSClassID,
    sab: JSClassID,
}

static mut BUILTIN_CLASSES: BuiltinClassIds = BuiltinClassIds {
    plain_object: 0,
    array_obj: 0,
    boolean_obj: 0,
    number_obj: 0,
    string_obj: 0,
    bigint_obj: 0,
    dom_exception: 0,
    sab: 0,
};

#[inline]
fn builtins() -> &'static BuiltinClassIds {
    unsafe { &*ptr::addr_of!(BUILTIN_CLASSES) }
}

/// Flat open-addressing hash map from JS object pointer identity to owned cloned `JSValue`.
struct PtrMap {
    ctx: *mut JSContext,
    slots: Vec<(usize, JSValue)>,
    len: usize,
}

impl PtrMap {
    fn new(ctx: *mut JSContext) -> Self {
        Self {
            ctx,
            slots: Vec::new(),
            len: 0,
        }
    }

    #[inline]
    fn hash(key: usize) -> usize {
        (key.wrapping_mul(0x9E37_79B9)) >> 3
    }

    fn grow(&mut self) {
        let new_cap = if self.slots.is_empty() {
            32
        } else {
            self.slots.len() * 2
        };
        let mask = new_cap - 1;
        let mut next = vec![(0usize, JSValue::UNDEFINED); new_cap];
        for &(k, v) in &self.slots {
            if k != 0 {
                let mut idx = Self::hash(k) & mask;
                while next[idx].0 != 0 {
                    idx = (idx + 1) & mask;
                }
                next[idx] = (k, v);
            }
        }
        self.slots = next;
    }

    #[inline]
    fn get(&self, key: usize) -> Option<JSValue> {
        if self.slots.is_empty() || key == 0 {
            return None;
        }
        let mask = self.slots.len() - 1;
        let mut idx = Self::hash(key) & mask;
        loop {
            let (k, v) = self.slots[idx];
            if k == key {
                return Some(v);
            }
            if k == 0 {
                return None;
            }
            idx = (idx + 1) & mask;
        }
    }

    fn insert(&mut self, key: usize, val: JSValue) {
        if key == 0 {
            return;
        }
        if self.len * 4 >= self.slots.len() * 3 {
            self.grow();
        }
        let mask = self.slots.len() - 1;
        let mut idx = Self::hash(key) & mask;
        loop {
            let (k, old) = self.slots[idx];
            if k == 0 {
                self.slots[idx] = (key, unsafe { JS_DupValue(self.ctx, val) });
                self.len += 1;
                return;
            }
            if k == key {
                let dup = unsafe { JS_DupValue(self.ctx, val) };
                self.slots[idx].1 = dup;
                unsafe { JS_FreeValue(self.ctx, old) };
                return;
            }
            idx = (idx + 1) & mask;
        }
    }
}

impl Drop for PtrMap {
    fn drop(&mut self) {
        for &(k, v) in &self.slots {
            if k != 0 {
                unsafe { JS_FreeValue(self.ctx, v) };
            }
        }
    }
}

struct CloneCtx {
    ctx: *mut JSContext,
    memory: PtrMap,
    transferred: PtrMap,
    transfer_list: Vec<JSValue>,
}

impl CloneCtx {
    fn new(ctx: *mut JSContext) -> Self {
        Self {
            ctx,
            memory: PtrMap::new(ctx),
            transferred: PtrMap::new(ctx),
            transfer_list: Vec::new(),
        }
    }

    #[inline]
    fn find(&self, val: JSValue) -> Option<JsVal> {
        self.memory.get(val.ptr()).map(|v| JsVal::dup(self.ctx, v))
    }

    #[inline]
    fn record(&mut self, orig: JSValue, clone: &JsVal) {
        self.memory.insert(orig.ptr(), clone.raw());
    }
}

fn data_clone_error(ctx: *mut JSContext, detail: &CStr) -> JsErr {
    throw_dom_exception(ctx, c"DataCloneError", detail)
}

fn clone_array_buffer(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    if let Some(existing) = c.find(val) {
        return Ok(existing);
    }
    if let Some(xfer) = c.transferred.get(val.ptr()) {
        let res = JsVal::dup(c.ctx, xfer);
        c.record(val, &res);
        return Ok(res);
    }
    let class_id = unsafe { JS_GetClassID(val) };
    if class_id == builtins().sab && class_id != 0 {
        // SharedArrayBuffer: in a single-threaded VM, return a reference to the same SAB.
        let res = JsVal::dup(c.ctx, val);
        c.record(val, &res);
        return Ok(res);
    }
    let mut size = 0usize;
    let data = unsafe { JS_GetArrayBuffer(c.ctx, &mut size, val) };
    if data.is_null() {
        // QuickJS returns NULL for detached ArrayBuffers (and may set a TypeError).
        if unsafe { JS_HasException(c.ctx) } {
            let _ = JsVal::from_raw(c.ctx, unsafe { JS_GetException(c.ctx) });
            return Err(data_clone_error(
                c.ctx,
                c"ArrayBuffer is detached and could not be cloned",
            ));
        }
        // Zero-length attached ArrayBuffer has data == NULL and size == 0 in some paths.
        if size > 0 {
            return Err(data_clone_error(
                c.ctx,
                c"ArrayBuffer is detached and could not be cloned",
            ));
        }
    }
    let slice = if size == 0 || data.is_null() {
        &[][..]
    } else {
        unsafe { core::slice::from_raw_parts(data, size) }
    };
    let cloned = new_array_buffer(c.ctx, slice)?;
    c.record(val, &cloned);
    Ok(cloned)
}

fn clone_typed_array(c: &mut CloneCtx, val: JSValue, ta_type: c_int) -> JsResult<JsVal> {
    let mut byte_offset = 0usize;
    let mut byte_length = 0usize;
    let mut bpe = 0usize;
    let ab = JsVal::from_raw(c.ctx, unsafe {
        JS_GetTypedArrayBuffer(c.ctx, val, &mut byte_offset, &mut byte_length, &mut bpe)
    })?;
    let cloned_ab = clone_array_buffer(c, ab.raw())?;
    let elem_len = byte_length.checked_div(bpe).unwrap_or(0);
    let args = [
        cloned_ab.raw(),
        JSValue::from_usize(byte_offset),
        JSValue::from_usize(elem_len),
    ];
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_NewTypedArray(c.ctx, 3, args.as_ptr(), ta_type)
    })?;
    c.record(val, &res);
    Ok(res)
}

fn clone_data_view(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let buf = get_prop_str(c.ctx, val, c"buffer")?;
    let off = get_prop_str(c.ctx, val, c"byteOffset")?;
    let len = get_prop_str(c.ctx, val, c"byteLength")?;
    let cloned_buf = clone_array_buffer(c, buf.raw())?;

    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let dv_ctor = get_prop_str(c.ctx, global.raw(), c"DataView")?;
    let args = [cloned_buf.raw(), off.raw(), len.raw()];
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_CallConstructor(c.ctx, dv_ctor.raw(), 3, args.as_ptr())
    })?;
    c.record(val, &res);
    Ok(res)
}

fn clone_date(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let get_time = get_prop_str(c.ctx, val, c"getTime")?;
    let tv = JsVal::from_raw(c.ctx, unsafe {
        JS_Call(c.ctx, get_time.raw(), val, 0, ptr::null())
    })?;
    let ms = to_f64(c.ctx, tv.raw())?;
    let res = JsVal::from_raw(c.ctx, unsafe { JS_NewDate(c.ctx, ms) })?;
    c.record(val, &res);
    Ok(res)
}

fn clone_regexp(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let source = get_prop_str(c.ctx, val, c"source")?;
    let flags = get_prop_str(c.ctx, val, c"flags")?;
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let ctor = get_prop_str(c.ctx, global.raw(), c"RegExp")?;
    let args = [source.raw(), flags.raw()];
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_CallConstructor(c.ctx, ctor.raw(), 2, args.as_ptr())
    })?;
    c.record(val, &res);
    Ok(res)
}

fn clone_dom_exception(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let msg = get_prop_str(c.ctx, val, c"message")?;
    let name = get_prop_str(c.ctx, val, c"name")?;
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let ctor = get_prop_str(c.ctx, global.raw(), c"DOMException")?;
    let args = [msg.raw(), name.raw()];
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_CallConstructor(c.ctx, ctor.raw(), 2, args.as_ptr())
    })?;
    c.record(val, &res);
    Ok(res)
}

fn clone_error(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;

    // Determine standard error constructor name via `.name` or `.constructor.name`.
    let name_val = get_prop_str(c.ctx, val, c"name")?;
    let name_str = if name_val.raw().is_string() {
        to_dom_string(c.ctx, name_val.raw())?
    } else {
        alloc::string::String::from("Error")
    };

    let ctor_name: &CStr = match name_str.as_str() {
        "EvalError" => c"EvalError",
        "RangeError" => c"RangeError",
        "ReferenceError" => c"ReferenceError",
        "SyntaxError" => c"SyntaxError",
        "TypeError" => c"TypeError",
        "URIError" => c"URIError",
        "AggregateError" => c"AggregateError",
        _ => c"Error",
    };
    let ctor = get_prop_str(c.ctx, global.raw(), ctor_name)?;

    let msg_atom = JsAtomGuard::from_cstr(c.ctx, c"message")?;
    let has_msg = unsafe { JS_HasProperty(c.ctx, val, msg_atom.raw()) } > 0;
    let msg = if has_msg {
        Some(get_prop_str(c.ctx, val, c"message")?)
    } else {
        None
    };

    let res = if name_str == "AggregateError" {
        let empty = new_array(c.ctx)?;
        let args = [
            empty.raw(),
            msg.as_ref().map(|m| m.raw()).unwrap_or(JSValue::UNDEFINED),
        ];
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 2, args.as_ptr())
        })?
    } else if let Some(ref m) = msg {
        let args = [m.raw()];
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 1, args.as_ptr())
        })?
    } else {
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 0, ptr::null())
        })?
    };

    // Record BEFORE cloning `.cause` / `.errors` so cyclic errors (`e.cause = e`) work!
    c.record(val, &res);

    // Preserve `.stack` if it's a string.
    let stack = get_prop_str(c.ctx, val, c"stack")?;
    if stack.raw().is_string() {
        check_int(unsafe {
            JS_DefinePropertyValueStr(
                c.ctx,
                res.raw(),
                c"stack".as_ptr(),
                stack.into_raw(),
                JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
            )
        })?;
    }

    // Clone `.cause` recursively if own property exists.
    let cause_atom = JsAtomGuard::from_cstr(c.ctx, c"cause")?;
    let mut desc = JSPropertyDescriptor {
        flags: 0,
        value: JSValue::UNDEFINED,
        getter: JSValue::UNDEFINED,
        setter: JSValue::UNDEFINED,
    };
    let has_own_cause = unsafe { JS_GetOwnProperty(c.ctx, &mut desc, val, cause_atom.raw()) };
    if has_own_cause > 0 {
        unsafe {
            JS_FreeValue(c.ctx, desc.value);
            JS_FreeValue(c.ctx, desc.getter);
            JS_FreeValue(c.ctx, desc.setter);
        }
        let cause = JsVal::from_raw(c.ctx, unsafe {
            JS_GetProperty(c.ctx, val, cause_atom.raw())
        })?;
        let cloned_cause = clone_value(c, cause.raw())?;
        check_int(unsafe {
            JS_DefinePropertyValue(
                c.ctx,
                res.raw(),
                cause_atom.raw(),
                cloned_cause.into_raw(),
                JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
            )
        })?;
    }

    // For AggregateError, clone `.errors` recursively.
    if name_str == "AggregateError" {
        let errs = get_prop_str(c.ctx, val, c"errors")?;
        if !errs.raw().is_undefined() {
            let cloned_errs = clone_value(c, errs.raw())?;
            check_int(unsafe {
                JS_DefinePropertyValueStr(
                    c.ctx,
                    res.raw(),
                    c"errors".as_ptr(),
                    cloned_errs.into_raw(),
                    JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
                )
            })?;
        }
    }

    Ok(res)
}

fn clone_map(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let ctor = get_prop_str(c.ctx, global.raw(), c"Map")?;
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_CallConstructor(c.ctx, ctor.raw(), 0, ptr::null())
    })?;
    c.record(val, &res);

    let set_fn = get_prop_str(c.ctx, res.raw(), c"set")?;
    let entries_fn = get_prop_str(c.ctx, val, c"entries")?;
    let iter = JsVal::from_raw(c.ctx, unsafe {
        JS_Call(c.ctx, entries_fn.raw(), val, 0, ptr::null())
    })?;
    let next_fn = get_prop_str(c.ctx, iter.raw(), c"next")?;

    loop {
        let step = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, next_fn.raw(), iter.raw(), 0, ptr::null())
        })?;
        let done = get_prop_str(c.ctx, step.raw(), c"done")?;
        if to_bool(c.ctx, done.raw())? {
            break;
        }
        let pair = get_prop_str(c.ctx, step.raw(), c"value")?;
        let k = JsVal::from_raw(c.ctx, unsafe { JS_GetPropertyUint32(c.ctx, pair.raw(), 0) })?;
        let v = JsVal::from_raw(c.ctx, unsafe { JS_GetPropertyUint32(c.ctx, pair.raw(), 1) })?;
        let ck = clone_value(c, k.raw())?;
        let cv = clone_value(c, v.raw())?;
        let args = [ck.raw(), cv.raw()];
        let _ = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, set_fn.raw(), res.raw(), 2, args.as_ptr())
        })?;
    }
    Ok(res)
}

fn clone_set(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let ctor = get_prop_str(c.ctx, global.raw(), c"Set")?;
    let res = JsVal::from_raw(c.ctx, unsafe {
        JS_CallConstructor(c.ctx, ctor.raw(), 0, ptr::null())
    })?;
    c.record(val, &res);

    let add_fn = get_prop_str(c.ctx, res.raw(), c"add")?;
    let values_fn = get_prop_str(c.ctx, val, c"values")?;
    let iter = JsVal::from_raw(c.ctx, unsafe {
        JS_Call(c.ctx, values_fn.raw(), val, 0, ptr::null())
    })?;
    let next_fn = get_prop_str(c.ctx, iter.raw(), c"next")?;

    loop {
        let step = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, next_fn.raw(), iter.raw(), 0, ptr::null())
        })?;
        let done = get_prop_str(c.ctx, step.raw(), c"done")?;
        if to_bool(c.ctx, done.raw())? {
            break;
        }
        let v = get_prop_str(c.ctx, step.raw(), c"value")?;
        let cv = clone_value(c, v.raw())?;
        let args = [cv.raw()];
        let _ = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, add_fn.raw(), res.raw(), 1, args.as_ptr())
        })?;
    }
    Ok(res)
}

fn clone_own_enumerable_props(c: &mut CloneCtx, dst: JSValue, src: JSValue) -> JsResult<()> {
    let mut tab: *mut JSPropertyEnum = ptr::null_mut();
    let mut len: u32 = 0;
    check_int(unsafe {
        JS_GetOwnPropertyNames(
            c.ctx,
            &mut tab,
            &mut len,
            src,
            JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY,
        )
    })?;
    struct TabGuard(*mut JSContext, *mut JSPropertyEnum, u32);
    impl Drop for TabGuard {
        fn drop(&mut self) {
            if !self.1.is_null() {
                unsafe { JS_FreePropertyEnum(self.0, self.1, self.2) }
            }
        }
    }
    let _guard = TabGuard(c.ctx, tab, len);

    for i in 0..len as usize {
        let atom = unsafe { (*tab.add(i)).atom };
        let val = JsVal::from_raw(c.ctx, unsafe { JS_GetProperty(c.ctx, src, atom) })?;
        let cloned = clone_value(c, val.raw())?;
        // Use DefinePropertyValue so Object.prototype setters are never triggered!
        check_int(unsafe {
            JS_DefinePropertyValue(c.ctx, dst, atom, cloned.into_raw(), JS_PROP_C_W_E)
        })?;
    }
    Ok(())
}

fn clone_boxed_primitive(c: &mut CloneCtx, val: JSValue, class_id: JSClassID) -> JsResult<JsVal> {
    let b = builtins();
    let global = JsVal::from_raw(c.ctx, unsafe { JS_GetGlobalObject(c.ctx) })?;
    let res = if class_id == b.boolean_obj {
        let proto = get_prop_str(
            c.ctx,
            get_prop_str(c.ctx, global.raw(), c"Boolean")?.raw(),
            c"prototype",
        )?;
        let vof = get_prop_str(c.ctx, proto.raw(), c"valueOf")?;
        let prim = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, vof.raw(), val, 0, ptr::null())
        })?;
        let ctor = get_prop_str(c.ctx, global.raw(), c"Boolean")?;
        let args = [prim.raw()];
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 1, args.as_ptr())
        })?
    } else if class_id == b.number_obj {
        let proto = get_prop_str(
            c.ctx,
            get_prop_str(c.ctx, global.raw(), c"Number")?.raw(),
            c"prototype",
        )?;
        let vof = get_prop_str(c.ctx, proto.raw(), c"valueOf")?;
        let prim = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, vof.raw(), val, 0, ptr::null())
        })?;
        let ctor = get_prop_str(c.ctx, global.raw(), c"Number")?;
        let args = [prim.raw()];
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 1, args.as_ptr())
        })?
    } else if class_id == b.string_obj {
        let proto = get_prop_str(
            c.ctx,
            get_prop_str(c.ctx, global.raw(), c"String")?.raw(),
            c"prototype",
        )?;
        let vof = get_prop_str(c.ctx, proto.raw(), c"valueOf")?;
        let prim = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, vof.raw(), val, 0, ptr::null())
        })?;
        let ctor = get_prop_str(c.ctx, global.raw(), c"String")?;
        let args = [prim.raw()];
        JsVal::from_raw(c.ctx, unsafe {
            JS_CallConstructor(c.ctx, ctor.raw(), 1, args.as_ptr())
        })?
    } else {
        // BigInt object: Object(BigInt.prototype.valueOf.call(val))
        let proto = get_prop_str(
            c.ctx,
            get_prop_str(c.ctx, global.raw(), c"BigInt")?.raw(),
            c"prototype",
        )?;
        let vof = get_prop_str(c.ctx, proto.raw(), c"valueOf")?;
        let prim = JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, vof.raw(), val, 0, ptr::null())
        })?;
        let obj_fn = get_prop_str(c.ctx, global.raw(), c"Object")?;
        let args = [prim.raw()];
        JsVal::from_raw(c.ctx, unsafe {
            JS_Call(c.ctx, obj_fn.raw(), JSValue::UNDEFINED, 1, args.as_ptr())
        })?
    };
    c.record(val, &res);
    Ok(res)
}

fn clone_value(c: &mut CloneCtx, val: JSValue) -> JsResult<JsVal> {
    if val.is_undefined()
        || val.is_null()
        || val.is_bool()
        || val.is_number()
        || val.is_string()
        || val.is_bigint()
    {
        return Ok(JsVal::dup(c.ctx, val));
    }

    if val.is_symbol() {
        return Err(data_clone_error(c.ctx, c"A Symbol could not be cloned."));
    }

    if !val.is_object() {
        return Err(data_clone_error(c.ctx, c"The value could not be cloned."));
    }

    if let Some(existing) = c.find(val) {
        return Ok(existing);
    }

    // Fast dispatch on QuickJS internal class ID (single FFI call covers ~95% of real graphs).
    let class_id = unsafe { JS_GetClassID(val) };
    let b = builtins();

    if class_id == b.plain_object {
        let res = new_object(c.ctx)?;
        c.record(val, &res);
        clone_own_enumerable_props(c, res.raw(), val)?;
        return Ok(res);
    }
    if class_id == b.array_obj {
        let res = new_array(c.ctx)?;
        c.record(val, &res);
        let mut length: i64 = 0;
        check_int(unsafe { JS_GetLength(c.ctx, val, &mut length) })?;
        check_int(unsafe { JS_SetLength(c.ctx, res.raw(), length) })?;
        clone_own_enumerable_props(c, res.raw(), val)?;
        return Ok(res);
    }

    if unsafe { JS_IsFunction(c.ctx, val) } {
        return Err(data_clone_error(c.ctx, c"A Function could not be cloned."));
    }
    if unsafe { JS_IsProxy(val) } {
        return Err(data_clone_error(c.ctx, c"A Proxy could not be cloned."));
    }
    if unsafe { JS_IsPromise(val) } {
        return Err(data_clone_error(c.ctx, c"A Promise could not be cloned."));
    }
    if unsafe { JS_IsWeakMap(val) || JS_IsWeakSet(val) || JS_IsWeakRef(val) } {
        return Err(data_clone_error(
            c.ctx,
            c"A weak reference object could not be cloned.",
        ));
    }

    if unsafe { JS_IsDate(val) } {
        return clone_date(c, val);
    }
    if unsafe { JS_IsRegExp(val) } {
        return clone_regexp(c, val);
    }
    if unsafe { JS_IsArrayBuffer(val) } {
        return clone_array_buffer(c, val);
    }
    if unsafe { JS_IsDataView(val) } {
        return clone_data_view(c, val);
    }
    let ta_type = unsafe { JS_GetTypedArrayType(val) };
    if ta_type >= 0 {
        return clone_typed_array(c, val, ta_type);
    }
    if unsafe { JS_IsMap(val) } {
        return clone_map(c, val);
    }
    if unsafe { JS_IsSet(val) } {
        return clone_set(c, val);
    }

    let r = reg();

    if class_id == b.dom_exception && class_id != 0 {
        return clone_dom_exception(c, val);
    }
    if unsafe { JS_IsError(val) } {
        return clone_error(c, val);
    }
    if class_id == b.boolean_obj
        || class_id == b.number_obj
        || class_id == b.string_obj
        || class_id == b.bigint_obj
    {
        return clone_boxed_primitive(c, val, class_id);
    }

    // Native extension cloneable objects (Blob, File, CryptoKey)
    if class_id == r.blob_class || class_id == r.file_class {
        let cloned = crate::blob::clone_blob_or_file(c.ctx, val, class_id)?;
        c.record(val, &cloned);
        return Ok(cloned);
    }
    if class_id == r.crypto_key_class {
        let cloned = crate::crypto::clone_crypto_key(c.ctx, val)?;
        c.record(val, &cloned);
        return Ok(cloned);
    }

    Err(data_clone_error(c.ctx, c"The object could not be cloned."))
}

fn prepare_transfers(c: &mut CloneCtx, options: JSValue) -> JsResult<()> {
    if options.is_undefined() || options.is_null() {
        return Ok(());
    }
    if !options.is_object() {
        return Err(throw_type_error(
            c.ctx,
            c"structuredClone options must be an object",
        ));
    }
    let transfer = get_prop_str(c.ctx, options, c"transfer")?;
    if transfer.raw().is_undefined() {
        return Ok(());
    }
    let b = builtins();
    for_each_iterable(c.ctx, transfer.raw(), |item| {
        let raw = item.raw();
        if !unsafe { JS_IsArrayBuffer(raw) } {
            return Err(data_clone_error(
                c.ctx,
                c"Transfer list contains a non-transferable object",
            ));
        }
        let class_id = unsafe { JS_GetClassID(raw) };
        if class_id == b.sab && class_id != 0 {
            return Err(data_clone_error(
                c.ctx,
                c"SharedArrayBuffer cannot be transferred",
            ));
        }
        let ptr_id = raw.ptr();
        if c.transferred.get(ptr_id).is_some() {
            return Err(data_clone_error(
                c.ctx,
                c"Transfer list contains duplicate ArrayBuffer",
            ));
        }
        let mut size = 0usize;
        let data = unsafe { JS_GetArrayBuffer(c.ctx, &mut size, raw) };
        if data.is_null() && unsafe { JS_HasException(c.ctx) } {
            let _ = JsVal::from_raw(c.ctx, unsafe { JS_GetException(c.ctx) });
            return Err(data_clone_error(
                c.ctx,
                c"Detached ArrayBuffer cannot be transferred",
            ));
        }
        let slice = if size == 0 || data.is_null() {
            &[][..]
        } else {
            unsafe { core::slice::from_raw_parts(data, size) }
        };
        let moved = new_array_buffer(c.ctx, slice)?;
        c.transferred.insert(ptr_id, moved.raw());
        c.transfer_list.push(raw);
        Ok(())
    })
}

unsafe extern "C" fn js_structured_clone(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if argc < 1 {
            return Err(throw_type_error(
                ctx,
                c"structuredClone requires at least 1 argument",
            ));
        }
        let mut c = CloneCtx::new(ctx);
        if argc >= 2 {
            prepare_transfers(&mut c, unsafe { *argv.add(1) })?;
        }
        let cloned = clone_value(&mut c, unsafe { *argv })?;
        // Only detach transferred buffers after the entire clone succeeds!
        for buf in &c.transfer_list {
            unsafe { JS_DetachArrayBuffer(ctx, *buf) };
        }
        Ok(cloned)
    })())
}

fn probe_ctor_class_id(
    ctx: *mut JSContext,
    global: JSValue,
    name: &CStr,
    args: &[JSValue],
) -> JSClassID {
    let Ok(ctor) = get_prop_str(ctx, global, name) else {
        return 0;
    };
    if !unsafe { JS_IsFunction(ctx, ctor.raw()) } {
        return 0;
    }
    let ptr = if args.is_empty() {
        ptr::null()
    } else {
        args.as_ptr()
    };
    let Ok(inst) = JsVal::from_raw(ctx, unsafe {
        JS_CallConstructor(ctx, ctor.raw(), args.len() as c_int, ptr)
    }) else {
        if unsafe { JS_HasException(ctx) } {
            let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
        }
        return 0;
    };
    unsafe { JS_GetClassID(inst.raw()) }
}

pub fn init(ctx: *mut JSContext, _rt: *mut JSRuntime) -> JsResult<()> {
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    let plain = new_object(ctx)?;
    let plain_id = unsafe { JS_GetClassID(plain.raw()) };
    let arr = new_array(ctx)?;
    let array_id = unsafe { JS_GetClassID(arr.raw()) };
    let bool_id = probe_ctor_class_id(ctx, global.raw(), c"Boolean", &[JSValue::FALSE]);
    let num_id = probe_ctor_class_id(ctx, global.raw(), c"Number", &[JSValue::from_i32(0)]);
    let empty_str = new_string(ctx, "")?;
    let str_id = probe_ctor_class_id(ctx, global.raw(), c"String", &[empty_str.raw()]);
    let dom_id = probe_ctor_class_id(ctx, global.raw(), c"DOMException", &[]);
    let sab_id = probe_ctor_class_id(
        ctx,
        global.raw(),
        c"SharedArrayBuffer",
        &[JSValue::from_i32(0)],
    );

    // Probe boxed BigInt class ID via Object(BigInt(0)).
    let bigint_id = (|| -> JSClassID {
        let Ok(bi_fn) = get_prop_str(ctx, global.raw(), c"BigInt") else {
            return 0;
        };
        let Ok(obj_fn) = get_prop_str(ctx, global.raw(), c"Object") else {
            return 0;
        };
        let z = [JSValue::from_i32(0)];
        let Ok(bi) = JsVal::from_raw(ctx, unsafe {
            JS_Call(ctx, bi_fn.raw(), JSValue::UNDEFINED, 1, z.as_ptr())
        }) else {
            return 0;
        };
        let a = [bi.raw()];
        let Ok(boxed) = JsVal::from_raw(ctx, unsafe {
            JS_Call(ctx, obj_fn.raw(), JSValue::UNDEFINED, 1, a.as_ptr())
        }) else {
            return 0;
        };
        unsafe { JS_GetClassID(boxed.raw()) }
    })();

    unsafe {
        BUILTIN_CLASSES = BuiltinClassIds {
            plain_object: plain_id,
            array_obj: array_id,
            boolean_obj: bool_id,
            number_obj: num_id,
            string_obj: str_id,
            bigint_obj: bigint_id,
            dom_exception: dom_id,
            sab: sab_id,
        };
    }

    define_method(
        ctx,
        global.raw(),
        c"structuredClone",
        1,
        js_structured_clone,
        true,
    )?;
    Ok(())
}
