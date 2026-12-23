//! QuickJS-NG 0.18.0 FFI bindings and safe RAII wrappers for WASM dynamic extensions.
//!
//! ABI verified against `quickjs-wasi@3.7.1` (`quickjs-ng` 0.18.0 on `wasm32`,
//! where `JS_NAN_BOXING = 1`, `JSValue = u64`, pointers = 32-bit).

#![allow(dead_code, non_camel_case_types, non_upper_case_globals)]

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{CStr, c_char, c_int, c_void};
use core::ptr;

pub enum JSContext {}
pub enum JSRuntime {}
pub enum JSGCObjectHeader {}

pub type JSClassID = u32;
pub type JSAtom = u32;
pub type JSMarkFunc = unsafe extern "C" fn(*mut JSRuntime, *mut JSGCObjectHeader);
pub type JSClassFinalizer = unsafe extern "C" fn(*mut JSRuntime, JSValue);
pub type JSClassGCMark = unsafe extern "C" fn(*mut JSRuntime, JSValue, *mut JSMarkFunc);
pub type JSCFunction =
    unsafe extern "C" fn(*mut JSContext, JSValue, c_int, *const JSValue) -> JSValue;
pub type JSCFunctionMagic =
    unsafe extern "C" fn(*mut JSContext, JSValue, c_int, *const JSValue, c_int) -> JSValue;
pub type JSGetter = unsafe extern "C" fn(*mut JSContext, JSValue) -> JSValue;
pub type JSSetter = unsafe extern "C" fn(*mut JSContext, JSValue, JSValue) -> JSValue;
pub type JSGetterMagic = unsafe extern "C" fn(*mut JSContext, JSValue, c_int) -> JSValue;
pub type JSSetterMagic = unsafe extern "C" fn(*mut JSContext, JSValue, JSValue, c_int) -> JSValue;

pub const JS_ATOM_NULL: JSAtom = 0;

// QuickJS-NG 0.18.0 tags (JS_NAN_BOXING = 1)
pub const JS_TAG_FIRST: i32 = -9;
pub const JS_TAG_BIG_INT: i32 = -9;
pub const JS_TAG_SYMBOL: i32 = -8;
pub const JS_TAG_STRING: i32 = -7;
pub const JS_TAG_STRING_ROPE: i32 = -6;
pub const JS_TAG_OBJECT: i32 = -1;
pub const JS_TAG_INT: i32 = 0;
pub const JS_TAG_BOOL: i32 = 1;
pub const JS_TAG_NULL: i32 = 2;
pub const JS_TAG_UNDEFINED: i32 = 3;
pub const JS_TAG_UNINITIALIZED: i32 = 4;
pub const JS_TAG_CATCH_OFFSET: i32 = 5;
pub const JS_TAG_EXCEPTION: i32 = 6;
pub const JS_TAG_SHORT_BIG_INT: i32 = 7;
pub const JS_TAG_FLOAT64: i32 = 8;

const JS_FLOAT64_TAG_ADDEND: u64 = (0x7ff8_0000_i64 - JS_TAG_FIRST as i64 + 1) as u64;
const JS_NAN: u64 = 0x7ff8_0000_0000_0000_u64.wrapping_sub(JS_FLOAT64_TAG_ADDEND << 32);

#[repr(transparent)]
#[derive(Copy, Clone, PartialEq, Eq, Hash)]
pub struct JSValue(pub u64);

impl JSValue {
    pub const fn mkval(tag: i32, val: u32) -> Self {
        Self((((tag as u32) as u64) << 32) | (val as u64))
    }

    pub const UNDEFINED: Self = Self::mkval(JS_TAG_UNDEFINED, 0);
    pub const NULL: Self = Self::mkval(JS_TAG_NULL, 0);
    pub const FALSE: Self = Self::mkval(JS_TAG_BOOL, 0);
    pub const TRUE: Self = Self::mkval(JS_TAG_BOOL, 1);
    pub const EXCEPTION: Self = Self::mkval(JS_TAG_EXCEPTION, 0);

    #[inline]
    pub const fn tag(self) -> i32 {
        (self.0 >> 32) as i32
    }

    #[inline]
    pub const fn ptr(self) -> usize {
        self.0 as u32 as usize
    }

    #[inline]
    pub const fn int_val(self) -> i32 {
        self.0 as u32 as i32
    }

    #[inline]
    pub const fn bool_val(self) -> bool {
        (self.0 as u32) != 0
    }

    #[inline]
    pub const fn is_float64(self) -> bool {
        (self.tag().wrapping_sub(JS_TAG_FIRST) as u32) >= (JS_TAG_FLOAT64 - JS_TAG_FIRST) as u32
    }

    #[inline]
    pub const fn is_number(self) -> bool {
        self.tag() == JS_TAG_INT || self.is_float64()
    }

    #[inline]
    pub const fn is_bigint(self) -> bool {
        let t = self.tag();
        t == JS_TAG_BIG_INT || t == JS_TAG_SHORT_BIG_INT
    }

    #[inline]
    pub const fn is_bool(self) -> bool {
        self.tag() == JS_TAG_BOOL
    }

    #[inline]
    pub const fn is_null(self) -> bool {
        self.tag() == JS_TAG_NULL
    }

    #[inline]
    pub const fn is_undefined(self) -> bool {
        self.tag() == JS_TAG_UNDEFINED
    }

    #[inline]
    pub const fn is_exception(self) -> bool {
        self.tag() == JS_TAG_EXCEPTION
    }

    #[inline]
    pub const fn is_string(self) -> bool {
        let t = self.tag();
        t == JS_TAG_STRING || t == JS_TAG_STRING_ROPE
    }

    #[inline]
    pub const fn is_symbol(self) -> bool {
        self.tag() == JS_TAG_SYMBOL
    }

    #[inline]
    pub const fn is_object(self) -> bool {
        self.tag() == JS_TAG_OBJECT
    }

    #[inline]
    pub const fn from_bool(b: bool) -> Self {
        if b { Self::TRUE } else { Self::FALSE }
    }

    #[inline]
    pub const fn from_i32(v: i32) -> Self {
        Self::mkval(JS_TAG_INT, v as u32)
    }

    #[inline]
    pub fn from_f64(d: f64) -> Self {
        let u = d.to_bits();
        if (u & 0x7fff_ffff_ffff_ffff) > 0x7ff0_0000_0000_0000 {
            Self(JS_NAN)
        } else {
            Self(u.wrapping_sub(JS_FLOAT64_TAG_ADDEND << 32))
        }
    }

    #[inline]
    pub fn from_u32(v: u32) -> Self {
        if v <= i32::MAX as u32 {
            Self::from_i32(v as i32)
        } else {
            Self::from_f64(v as f64)
        }
    }

    #[inline]
    pub fn from_usize(v: usize) -> Self {
        if v <= i32::MAX as usize {
            Self::from_i32(v as i32)
        } else {
            Self::from_f64(v as f64)
        }
    }
}

pub const JS_PROP_CONFIGURABLE: c_int = 1 << 0;
pub const JS_PROP_WRITABLE: c_int = 1 << 1;
pub const JS_PROP_ENUMERABLE: c_int = 1 << 2;
pub const JS_PROP_C_W_E: c_int = JS_PROP_CONFIGURABLE | JS_PROP_WRITABLE | JS_PROP_ENUMERABLE;
pub const JS_PROP_HAS_CONFIGURABLE: c_int = 1 << 8;
pub const JS_PROP_HAS_WRITABLE: c_int = 1 << 9;
pub const JS_PROP_HAS_ENUMERABLE: c_int = 1 << 10;
pub const JS_PROP_HAS_GET: c_int = 1 << 11;
pub const JS_PROP_HAS_SET: c_int = 1 << 12;
pub const JS_PROP_HAS_VALUE: c_int = 1 << 13;
pub const JS_PROP_THROW: c_int = 1 << 14;

pub const JS_GPN_STRING_MASK: c_int = 1 << 0;
pub const JS_GPN_SYMBOL_MASK: c_int = 1 << 1;
pub const JS_GPN_ENUM_ONLY: c_int = 1 << 4;

pub const JS_CFUNC_generic: c_int = 0;
pub const JS_CFUNC_generic_magic: c_int = 1;
pub const JS_CFUNC_constructor: c_int = 2;
pub const JS_CFUNC_constructor_magic: c_int = 3;
pub const JS_CFUNC_getter: c_int = 8;
pub const JS_CFUNC_setter: c_int = 9;
pub const JS_CFUNC_getter_magic: c_int = 10;
pub const JS_CFUNC_setter_magic: c_int = 11;

pub const JS_TYPED_ARRAY_UINT8C: c_int = 0;
pub const JS_TYPED_ARRAY_INT8: c_int = 1;
pub const JS_TYPED_ARRAY_UINT8: c_int = 2;
pub const JS_TYPED_ARRAY_INT16: c_int = 3;
pub const JS_TYPED_ARRAY_UINT16: c_int = 4;
pub const JS_TYPED_ARRAY_INT32: c_int = 5;
pub const JS_TYPED_ARRAY_UINT32: c_int = 6;
pub const JS_TYPED_ARRAY_BIG_INT64: c_int = 7;
pub const JS_TYPED_ARRAY_BIG_UINT64: c_int = 8;
pub const JS_TYPED_ARRAY_FLOAT16: c_int = 9;
pub const JS_TYPED_ARRAY_FLOAT32: c_int = 10;
pub const JS_TYPED_ARRAY_FLOAT64: c_int = 11;

#[repr(C)]
pub struct JSClassDef {
    pub class_name: *const c_char,
    pub finalizer: Option<JSClassFinalizer>,
    pub gc_mark: Option<JSClassGCMark>,
    pub call: *const c_void,
    pub exotic: *const c_void,
}

#[repr(C)]
pub struct JSPropertyEnum {
    pub is_enumerable: bool,
    pub atom: JSAtom,
}

#[repr(C)]
pub struct JSPropertyDescriptor {
    pub flags: c_int,
    pub value: JSValue,
    pub getter: JSValue,
    pub setter: JSValue,
}

unsafe extern "C" {
    pub fn malloc(size: usize) -> *mut c_void;
    pub fn free(ptr: *mut c_void);
    pub fn realloc(ptr: *mut c_void, size: usize) -> *mut c_void;

    pub fn js_malloc_rt(rt: *mut JSRuntime, size: usize) -> *mut c_void;
    pub fn js_free_rt(rt: *mut JSRuntime, ptr: *mut c_void);
    pub fn js_realloc_rt(rt: *mut JSRuntime, ptr: *mut c_void, size: usize) -> *mut c_void;
    pub fn js_free(ctx: *mut JSContext, ptr: *mut c_void);

    pub fn JS_GetRuntime(ctx: *mut JSContext) -> *mut JSRuntime;
    pub fn JS_MarkValue(rt: *mut JSRuntime, val: JSValue, mark_func: *mut JSMarkFunc);

    pub fn JS_NewClassID(rt: *mut JSRuntime, pclass_id: *mut JSClassID) -> JSClassID;
    pub fn JS_GetClassID(val: JSValue) -> JSClassID;
    pub fn JS_GetClassName(rt: *mut JSRuntime, class_id: JSClassID) -> JSAtom;
    pub fn JS_NewClass(
        rt: *mut JSRuntime,
        class_id: JSClassID,
        class_def: *const JSClassDef,
    ) -> c_int;
    pub fn JS_SetClassProto(ctx: *mut JSContext, class_id: JSClassID, obj: JSValue);
    pub fn JS_GetClassProto(ctx: *mut JSContext, class_id: JSClassID) -> JSValue;
    pub fn JS_SetConstructor(ctx: *mut JSContext, func_obj: JSValue, proto: JSValue) -> c_int;

    pub fn JS_DupValue(ctx: *mut JSContext, v: JSValue) -> JSValue;
    pub fn JS_DupValueRT(rt: *mut JSRuntime, v: JSValue) -> JSValue;
    pub fn JS_FreeValue(ctx: *mut JSContext, v: JSValue);
    pub fn JS_FreeValueRT(rt: *mut JSRuntime, v: JSValue);

    pub fn JS_NewAtomLen(ctx: *mut JSContext, str_: *const c_char, len: usize) -> JSAtom;
    pub fn JS_NewAtom(ctx: *mut JSContext, str_: *const c_char) -> JSAtom;
    pub fn JS_NewAtomUInt32(ctx: *mut JSContext, n: u32) -> JSAtom;
    pub fn JS_ValueToAtom(ctx: *mut JSContext, val: JSValue) -> JSAtom;
    pub fn JS_AtomToValue(ctx: *mut JSContext, atom: JSAtom) -> JSValue;
    pub fn JS_AtomToString(ctx: *mut JSContext, atom: JSAtom) -> JSValue;
    pub fn JS_AtomToCStringLen(
        ctx: *mut JSContext,
        plen: *mut usize,
        atom: JSAtom,
    ) -> *const c_char;
    pub fn JS_FreeAtom(ctx: *mut JSContext, v: JSAtom);

    pub fn JS_GetGlobalObject(ctx: *mut JSContext) -> JSValue;
    pub fn JS_NewObject(ctx: *mut JSContext) -> JSValue;
    pub fn JS_NewObjectProto(ctx: *mut JSContext, proto: JSValue) -> JSValue;
    pub fn JS_NewObjectProtoClass(
        ctx: *mut JSContext,
        proto: JSValue,
        class_id: JSClassID,
    ) -> JSValue;
    pub fn JS_NewObjectClass(ctx: *mut JSContext, class_id: JSClassID) -> JSValue;
    pub fn JS_NewArray(ctx: *mut JSContext) -> JSValue;
    pub fn JS_NewDate(ctx: *mut JSContext, epoch_ms: f64) -> JSValue;
    pub fn JS_NewNumber(ctx: *mut JSContext, d: f64) -> JSValue;
    pub fn JS_NewStringLen(ctx: *mut JSContext, str1: *const c_char, len1: usize) -> JSValue;
    pub fn JS_NewStringUTF16(ctx: *mut JSContext, buf: *const u16, len: usize) -> JSValue;
    pub fn JS_NewCFunction2(
        ctx: *mut JSContext,
        func: *const c_void,
        name: *const c_char,
        length: c_int,
        cproto: c_int,
        magic: c_int,
    ) -> JSValue;
    pub fn JS_NewSettledPromise(ctx: *mut JSContext, is_reject: bool, value: JSValue) -> JSValue;

    pub fn JS_Throw(ctx: *mut JSContext, obj: JSValue) -> JSValue;
    pub fn JS_GetException(ctx: *mut JSContext) -> JSValue;
    pub fn JS_HasException(ctx: *mut JSContext) -> bool;
    pub fn JS_ThrowTypeError(ctx: *mut JSContext, fmt: *const c_char, ...) -> JSValue;
    pub fn JS_ThrowRangeError(ctx: *mut JSContext, fmt: *const c_char, ...) -> JSValue;
    pub fn JS_ThrowOutOfMemory(ctx: *mut JSContext) -> JSValue;
    pub fn JS_ThrowDOMException(
        ctx: *mut JSContext,
        name: *const c_char,
        fmt: *const c_char,
        ...
    ) -> JSValue;

    pub fn JS_ToBool(ctx: *mut JSContext, val: JSValue) -> c_int;
    pub fn JS_ToInt32(ctx: *mut JSContext, pres: *mut i32, val: JSValue) -> c_int;
    pub fn JS_ToInt64(ctx: *mut JSContext, pres: *mut i64, val: JSValue) -> c_int;
    pub fn JS_ToFloat64(ctx: *mut JSContext, pres: *mut f64, val: JSValue) -> c_int;
    pub fn JS_ToString(ctx: *mut JSContext, val: JSValue) -> JSValue;
    pub fn JS_ToCStringLen2(
        ctx: *mut JSContext,
        plen: *mut usize,
        val1: JSValue,
        cesu8: bool,
    ) -> *const c_char;
    pub fn JS_ToCStringLenUTF16(ctx: *mut JSContext, plen: *mut usize, val1: JSValue)
    -> *const u16;
    pub fn JS_FreeCString(ctx: *mut JSContext, ptr: *const c_char);
    pub fn JS_FreeCStringUTF16(ctx: *mut JSContext, ptr: *const u16);

    pub fn JS_IsFunction(ctx: *mut JSContext, val: JSValue) -> bool;
    pub fn JS_IsArray(val: JSValue) -> bool;
    pub fn JS_IsProxy(val: JSValue) -> bool;
    pub fn JS_IsDate(val: JSValue) -> bool;
    pub fn JS_IsRegExp(val: JSValue) -> bool;
    pub fn JS_IsMap(val: JSValue) -> bool;
    pub fn JS_IsSet(val: JSValue) -> bool;
    pub fn JS_IsWeakRef(val: JSValue) -> bool;
    pub fn JS_IsWeakSet(val: JSValue) -> bool;
    pub fn JS_IsWeakMap(val: JSValue) -> bool;
    pub fn JS_IsDataView(val: JSValue) -> bool;
    pub fn JS_IsError(val: JSValue) -> bool;
    pub fn JS_IsPromise(val: JSValue) -> bool;
    pub fn JS_IsArrayBuffer(val: JSValue) -> bool;
    pub fn JS_IsInstanceOf(ctx: *mut JSContext, val: JSValue, obj: JSValue) -> c_int;
    pub fn JS_IsSameValue(ctx: *mut JSContext, op1: JSValue, op2: JSValue) -> bool;

    pub fn JS_GetProperty(ctx: *mut JSContext, this_obj: JSValue, prop: JSAtom) -> JSValue;
    pub fn JS_GetPropertyUint32(ctx: *mut JSContext, this_obj: JSValue, idx: u32) -> JSValue;
    pub fn JS_GetPropertyStr(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: *const c_char,
    ) -> JSValue;
    pub fn JS_SetProperty(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: JSAtom,
        val: JSValue,
    ) -> c_int;
    pub fn JS_SetPropertyUint32(
        ctx: *mut JSContext,
        this_obj: JSValue,
        idx: u32,
        val: JSValue,
    ) -> c_int;
    pub fn JS_SetPropertyStr(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: *const c_char,
        val: JSValue,
    ) -> c_int;
    pub fn JS_DefinePropertyValue(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: JSAtom,
        val: JSValue,
        flags: c_int,
    ) -> c_int;
    pub fn JS_DefinePropertyValueUint32(
        ctx: *mut JSContext,
        this_obj: JSValue,
        idx: u32,
        val: JSValue,
        flags: c_int,
    ) -> c_int;
    pub fn JS_DefinePropertyValueStr(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: *const c_char,
        val: JSValue,
        flags: c_int,
    ) -> c_int;
    pub fn JS_DefinePropertyGetSet(
        ctx: *mut JSContext,
        this_obj: JSValue,
        prop: JSAtom,
        getter: JSValue,
        setter: JSValue,
        flags: c_int,
    ) -> c_int;
    pub fn JS_HasProperty(ctx: *mut JSContext, this_obj: JSValue, prop: JSAtom) -> c_int;
    pub fn JS_GetLength(ctx: *mut JSContext, obj: JSValue, pres: *mut i64) -> c_int;
    pub fn JS_SetLength(ctx: *mut JSContext, obj: JSValue, len: i64) -> c_int;
    pub fn JS_FreezeObject(ctx: *mut JSContext, obj: JSValue) -> c_int;
    pub fn JS_GetPrototype(ctx: *mut JSContext, val: JSValue) -> JSValue;
    pub fn JS_SetPrototype(ctx: *mut JSContext, obj: JSValue, proto_val: JSValue) -> c_int;
    pub fn JS_GetOwnPropertyNames(
        ctx: *mut JSContext,
        ptab: *mut *mut JSPropertyEnum,
        plen: *mut u32,
        obj: JSValue,
        flags: c_int,
    ) -> c_int;
    pub fn JS_GetOwnProperty(
        ctx: *mut JSContext,
        desc: *mut JSPropertyDescriptor,
        obj: JSValue,
        prop: JSAtom,
    ) -> c_int;
    pub fn JS_FreePropertyEnum(ctx: *mut JSContext, tab: *mut JSPropertyEnum, len: u32);

    pub fn JS_Call(
        ctx: *mut JSContext,
        func_obj: JSValue,
        this_obj: JSValue,
        argc: c_int,
        argv: *const JSValue,
    ) -> JSValue;
    pub fn JS_Invoke(
        ctx: *mut JSContext,
        this_val: JSValue,
        atom: JSAtom,
        argc: c_int,
        argv: *const JSValue,
    ) -> JSValue;
    pub fn JS_CallConstructor(
        ctx: *mut JSContext,
        func_obj: JSValue,
        argc: c_int,
        argv: *const JSValue,
    ) -> JSValue;

    pub fn JS_SetOpaque(obj: JSValue, opaque: *mut c_void) -> c_int;
    pub fn JS_GetOpaque(obj: JSValue, class_id: JSClassID) -> *mut c_void;

    pub fn JS_NewArrayBufferCopy(ctx: *mut JSContext, buf: *const u8, len: usize) -> JSValue;
    pub fn JS_DetachArrayBuffer(ctx: *mut JSContext, obj: JSValue);
    pub fn JS_GetArrayBuffer(ctx: *mut JSContext, psize: *mut usize, obj: JSValue) -> *mut u8;
    pub fn JS_NewUint8ArrayCopy(ctx: *mut JSContext, buf: *const u8, len: usize) -> JSValue;
    pub fn JS_GetTypedArrayType(obj: JSValue) -> c_int;
    pub fn JS_GetTypedArrayBuffer(
        ctx: *mut JSContext,
        obj: JSValue,
        pbyte_offset: *mut usize,
        pbyte_length: *mut usize,
        pbytes_per_element: *mut usize,
    ) -> JSValue;
    pub fn JS_NewTypedArray(
        ctx: *mut JSContext,
        argc: c_int,
        argv: *const JSValue,
        array_type: c_int,
    ) -> JSValue;

    pub fn JS_ParseJSON(
        ctx: *mut JSContext,
        buf: *const c_char,
        buf_len: usize,
        filename: *const c_char,
    ) -> JSValue;
    pub fn JS_JSONStringify(
        ctx: *mut JSContext,
        obj: JSValue,
        replacer: JSValue,
        space0: JSValue,
    ) -> JSValue;
}

#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    pub fn random_get(buf: *mut u8, buf_len: usize) -> u16;
}

/// Marker indicating an exception has already been set on `JSContext`.
#[derive(Copy, Clone, Debug)]
pub struct JsErr;

pub type JsResult<T> = Result<T, JsErr>;

/// RAII wrapper around an owned `JSValue`. Automatically calls `JS_FreeValue` on drop.
pub struct JsVal {
    ctx: *mut JSContext,
    raw: JSValue,
}

impl JsVal {
    #[inline]
    pub fn from_raw(ctx: *mut JSContext, raw: JSValue) -> JsResult<Self> {
        if raw.is_exception() {
            Err(JsErr)
        } else {
            Ok(Self { ctx, raw })
        }
    }

    #[inline]
    pub fn dup(ctx: *mut JSContext, raw: JSValue) -> Self {
        Self {
            ctx,
            raw: unsafe { JS_DupValue(ctx, raw) },
        }
    }

    #[inline]
    pub fn undefined(ctx: *mut JSContext) -> Self {
        Self {
            ctx,
            raw: JSValue::UNDEFINED,
        }
    }

    #[inline]
    pub fn null(ctx: *mut JSContext) -> Self {
        Self {
            ctx,
            raw: JSValue::NULL,
        }
    }

    #[inline]
    pub fn bool(ctx: *mut JSContext, b: bool) -> Self {
        Self {
            ctx,
            raw: JSValue::from_bool(b),
        }
    }

    #[inline]
    pub fn raw(&self) -> JSValue {
        self.raw
    }

    #[inline]
    pub fn into_raw(self) -> JSValue {
        let r = self.raw;
        core::mem::forget(self);
        r
    }

    #[inline]
    pub fn clone_val(&self) -> Self {
        Self::dup(self.ctx, self.raw)
    }
}

impl Drop for JsVal {
    #[inline]
    fn drop(&mut self) {
        unsafe { JS_FreeValue(self.ctx, self.raw) }
    }
}

/// RAII wrapper around a `JSAtom`.
pub struct JsAtomGuard {
    ctx: *mut JSContext,
    atom: JSAtom,
}

impl JsAtomGuard {
    pub fn from_cstr(ctx: *mut JSContext, name: &CStr) -> JsResult<Self> {
        let atom = unsafe { JS_NewAtom(ctx, name.as_ptr()) };
        if atom == JS_ATOM_NULL {
            Err(JsErr)
        } else {
            Ok(Self { ctx, atom })
        }
    }

    pub fn from_val(ctx: *mut JSContext, val: JSValue) -> JsResult<Self> {
        let atom = unsafe { JS_ValueToAtom(ctx, val) };
        if atom == JS_ATOM_NULL {
            Err(JsErr)
        } else {
            Ok(Self { ctx, atom })
        }
    }

    pub fn from_u32(ctx: *mut JSContext, n: u32) -> JsResult<Self> {
        let atom = unsafe { JS_NewAtomUInt32(ctx, n) };
        if atom == JS_ATOM_NULL {
            Err(JsErr)
        } else {
            Ok(Self { ctx, atom })
        }
    }

    #[inline]
    pub fn raw(&self) -> JSAtom {
        self.atom
    }
}

impl Drop for JsAtomGuard {
    #[inline]
    fn drop(&mut self) {
        unsafe { JS_FreeAtom(self.ctx, self.atom) }
    }
}

/// Central registry of all custom `JSClassID`s and cached well-known atoms/symbols.
/// Stored in WASM extension static memory so it survives snapshot/restore verbatim.
pub struct Registry {
    pub url_class: JSClassID,
    pub search_params_class: JSClassID,
    pub text_encoder_class: JSClassID,
    pub text_decoder_class: JSClassID,
    pub headers_class: JSClassID,
    pub blob_class: JSClassID,
    pub file_class: JSClassID,
    pub form_data_class: JSClassID,
    pub crypto_class: JSClassID,
    pub subtle_class: JSClassID,
    pub crypto_key_class: JSClassID,
    pub event_class: JSClassID,
    pub custom_event_class: JSClassID,
    pub event_target_class: JSClassID,
    pub abort_controller_class: JSClassID,
    pub abort_signal_class: JSClassID,
    pub live_iter_class: JSClassID,
    pub sym_iterator: JSAtom,
    pub sym_to_string_tag: JSAtom,
    pub array_iter_fn: JSValue,
    pub runtime: *mut JSRuntime,
}

static mut REGISTRY: Registry = Registry {
    url_class: 0,
    search_params_class: 0,
    text_encoder_class: 0,
    text_decoder_class: 0,
    headers_class: 0,
    blob_class: 0,
    file_class: 0,
    form_data_class: 0,
    crypto_class: 0,
    subtle_class: 0,
    crypto_key_class: 0,
    event_class: 0,
    custom_event_class: 0,
    event_target_class: 0,
    abort_controller_class: 0,
    abort_signal_class: 0,
    live_iter_class: 0,
    sym_iterator: 0,
    sym_to_string_tag: 0,
    array_iter_fn: JSValue::UNDEFINED,
    runtime: ptr::null_mut(),
};

#[inline]
pub fn reg() -> &'static Registry {
    unsafe { &*ptr::addr_of!(REGISTRY) }
}

#[inline]
pub fn reg_mut() -> &'static mut Registry {
    unsafe { &mut *ptr::addr_of_mut!(REGISTRY) }
}

pub fn init_registry(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    reg_mut().runtime = rt;
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    let sym = JsVal::from_raw(ctx, unsafe {
        JS_GetPropertyStr(ctx, global.raw(), c"Symbol".as_ptr())
    })?;
    let iter_sym = JsVal::from_raw(ctx, unsafe {
        JS_GetPropertyStr(ctx, sym.raw(), c"iterator".as_ptr())
    })?;
    let tag_sym = JsVal::from_raw(ctx, unsafe {
        JS_GetPropertyStr(ctx, sym.raw(), c"toStringTag".as_ptr())
    })?;
    // Keep one persistent ref to these well-known symbol atoms for the lifetime of the VM.
    let iter_atom = unsafe { JS_ValueToAtom(ctx, iter_sym.raw()) };
    let tag_atom = unsafe { JS_ValueToAtom(ctx, tag_sym.raw()) };
    if iter_atom == JS_ATOM_NULL || tag_atom == JS_ATOM_NULL {
        return Err(JsErr);
    }
    reg_mut().sym_iterator = iter_atom;
    reg_mut().sym_to_string_tag = tag_atom;
    let arr_ctor = get_prop_str(ctx, global.raw(), c"Array")?;
    let arr_proto = get_prop_str(ctx, arr_ctor.raw(), c"prototype")?;
    let arr_iter = JsVal::from_raw(ctx, unsafe {
        JS_GetProperty(ctx, arr_proto.raw(), iter_atom)
    })?;
    reg_mut().array_iter_fn = arr_iter.raw();
    Ok(())
}

// ---- Error helpers ----

#[inline]
pub fn throw_type_error(ctx: *mut JSContext, msg: &CStr) -> JsErr {
    unsafe {
        JS_ThrowTypeError(ctx, c"%s".as_ptr(), msg.as_ptr());
    }
    JsErr
}

#[inline]
pub fn throw_range_error(ctx: *mut JSContext, msg: &CStr) -> JsErr {
    unsafe {
        JS_ThrowRangeError(ctx, c"%s".as_ptr(), msg.as_ptr());
    }
    JsErr
}

#[inline]
pub fn throw_dom_exception(ctx: *mut JSContext, name: &CStr, msg: &CStr) -> JsErr {
    unsafe {
        JS_ThrowDOMException(ctx, name.as_ptr(), c"%s".as_ptr(), msg.as_ptr());
    }
    JsErr
}

#[inline]
pub fn throw_oom(ctx: *mut JSContext) -> JsErr {
    unsafe {
        JS_ThrowOutOfMemory(ctx);
    }
    JsErr
}

#[inline]
pub fn ret(res: JsResult<JsVal>) -> JSValue {
    match res {
        Ok(v) => v.into_raw(),
        Err(JsErr) => JSValue::EXCEPTION,
    }
}

#[inline]
pub fn check_int(rc: c_int) -> JsResult<()> {
    if rc < 0 { Err(JsErr) } else { Ok(()) }
}

// ---- Value creation & conversion helpers ----

#[inline]
pub fn new_string(ctx: *mut JSContext, s: &str) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe {
        JS_NewStringLen(ctx, s.as_ptr() as *const c_char, s.len())
    })
}

#[inline]
pub fn new_string_utf16(ctx: *mut JSContext, units: &[u16]) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe {
        JS_NewStringUTF16(ctx, units.as_ptr(), units.len())
    })
}

#[inline]
pub fn new_object(ctx: *mut JSContext) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe { JS_NewObject(ctx) })
}

#[inline]
pub fn new_array(ctx: *mut JSContext) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe { JS_NewArray(ctx) })
}

#[inline]
pub fn new_uint8_array(ctx: *mut JSContext, data: &[u8]) -> JsResult<JsVal> {
    let ptr = if data.is_empty() {
        ptr::null()
    } else {
        data.as_ptr()
    };
    JsVal::from_raw(ctx, unsafe { JS_NewUint8ArrayCopy(ctx, ptr, data.len()) })
}

#[inline]
pub fn new_array_buffer(ctx: *mut JSContext, data: &[u8]) -> JsResult<JsVal> {
    let ptr = if data.is_empty() {
        ptr::null()
    } else {
        data.as_ptr()
    };
    JsVal::from_raw(ctx, unsafe { JS_NewArrayBufferCopy(ctx, ptr, data.len()) })
}

#[inline]
pub fn resolved_promise(ctx: *mut JSContext, val: JsVal) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe { JS_NewSettledPromise(ctx, false, val.raw()) })
}

#[inline]
pub fn rejected_promise(ctx: *mut JSContext, reason: JsVal) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe {
        JS_NewSettledPromise(ctx, true, reason.raw())
    })
}

pub fn rejected_dom_exception(ctx: *mut JSContext, name: &CStr, msg: &CStr) -> JsResult<JsVal> {
    unsafe {
        JS_ThrowDOMException(ctx, name.as_ptr(), c"%s".as_ptr(), msg.as_ptr());
    }
    let exc = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) })?;
    rejected_promise(ctx, exc)
}

pub fn rejected_type_error(ctx: *mut JSContext, msg: &CStr) -> JsResult<JsVal> {
    unsafe {
        JS_ThrowTypeError(ctx, c"%s".as_ptr(), msg.as_ptr());
    }
    let exc = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) })?;
    rejected_promise(ctx, exc)
}

/// Fallibly allocate a `String` of at least `cap` bytes, throwing QuickJS OOM instead of trapping.
pub fn try_string_with_capacity(ctx: *mut JSContext, cap: usize) -> JsResult<String> {
    let mut s = String::new();
    if s.try_reserve(cap).is_err() {
        return Err(throw_oom(ctx));
    }
    Ok(s)
}

/// Fallibly allocate a `Vec<u8>` of at least `cap` bytes, throwing QuickJS OOM instead of trapping.
pub fn try_vec_with_capacity<T>(ctx: *mut JSContext, cap: usize) -> JsResult<Vec<T>> {
    let mut v = Vec::new();
    if v.try_reserve(cap).is_err() {
        return Err(throw_oom(ctx));
    }
    Ok(v)
}

/// Convert a JS value to a WebIDL `USVString` (replaces lone UTF-16 surrogates with U+FFFD).
/// Fast path reads UTF-8 directly via `JS_ToCStringLen2`; falls back to UTF-16 only when
/// QuickJS emits WTF-8 lone-surrogate sequences (rejected by `core::str::from_utf8`).
pub fn to_usv_string(ctx: *mut JSContext, val: JSValue) -> JsResult<String> {
    if val.is_symbol() {
        return Err(throw_type_error(
            ctx,
            c"Cannot convert a Symbol value to a string",
        ));
    }
    let mut len: usize = 0;
    let ptr = unsafe { JS_ToCStringLen2(ctx, &mut len, val, false) };
    if ptr.is_null() {
        return Err(JsErr);
    }
    let bytes = unsafe { core::slice::from_raw_parts(ptr as *const u8, len) };
    if let Ok(valid) = core::str::from_utf8(bytes) {
        let mut out = try_string_with_capacity(ctx, valid.len());
        if let Ok(ref mut s) = out {
            s.push_str(valid);
        }
        unsafe { JS_FreeCString(ctx, ptr) };
        return out;
    }
    unsafe { JS_FreeCString(ctx, ptr) };

    let mut u16_len: usize = 0;
    let u16_ptr = unsafe { JS_ToCStringLenUTF16(ctx, &mut u16_len, val) };
    if u16_ptr.is_null() {
        return Err(JsErr);
    }
    let units = unsafe { core::slice::from_raw_parts(u16_ptr, u16_len) };
    let mut out = match try_string_with_capacity(ctx, u16_len) {
        Ok(s) => s,
        Err(e) => {
            unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
            return Err(e);
        }
    };
    for r in core::char::decode_utf16(units.iter().copied()) {
        let ch = r.unwrap_or('\u{FFFD}');
        if out.try_reserve(ch.len_utf8()).is_err() {
            unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
            return Err(throw_oom(ctx));
        }
        out.push(ch);
    }
    unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
    Ok(out)
}

/// Convert a JS value to a WebIDL `DOMString` as UTF-8 (fast path; lone surrogates become WTF-8/UTF-8 via QuickJS).
pub fn to_dom_string(ctx: *mut JSContext, val: JSValue) -> JsResult<String> {
    if val.is_symbol() {
        return Err(throw_type_error(
            ctx,
            c"Cannot convert a Symbol value to a string",
        ));
    }
    let mut len: usize = 0;
    let ptr = unsafe { JS_ToCStringLen2(ctx, &mut len, val, false) };
    if ptr.is_null() {
        return Err(JsErr);
    }
    let bytes = unsafe { core::slice::from_raw_parts(ptr as *const u8, len) };
    let s = String::from_utf8_lossy(bytes).into_owned();
    unsafe { JS_FreeCString(ctx, ptr) };
    Ok(s)
}

/// Convert a JS value to a WebIDL `ByteString` (every UTF-16 code unit must be <= 0xFF).
/// Fast path uses `JS_ToCStringLen2` directly when the string is pure ASCII.
pub fn to_byte_string(ctx: *mut JSContext, val: JSValue) -> JsResult<Vec<u8>> {
    if val.is_symbol() {
        return Err(throw_type_error(
            ctx,
            c"Cannot convert a Symbol value to a string",
        ));
    }
    let mut len: usize = 0;
    let ptr = unsafe { JS_ToCStringLen2(ctx, &mut len, val, false) };
    if ptr.is_null() {
        return Err(JsErr);
    }
    let bytes = unsafe { core::slice::from_raw_parts(ptr as *const u8, len) };
    if bytes.is_ascii() {
        let mut out = try_vec_with_capacity(ctx, len);
        if let Ok(ref mut v) = out {
            v.extend_from_slice(bytes);
        }
        unsafe { JS_FreeCString(ctx, ptr) };
        return out;
    }
    unsafe { JS_FreeCString(ctx, ptr) };

    let mut u16_len: usize = 0;
    let u16_ptr = unsafe { JS_ToCStringLenUTF16(ctx, &mut u16_len, val) };
    if u16_ptr.is_null() {
        return Err(JsErr);
    }
    let units = unsafe { core::slice::from_raw_parts(u16_ptr, u16_len) };
    let mut out = match try_vec_with_capacity(ctx, u16_len) {
        Ok(v) => v,
        Err(e) => {
            unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
            return Err(e);
        }
    };
    for &u in units {
        if u > 0xFF {
            unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
            return Err(throw_type_error(
                ctx,
                c"String contains non-ISO-8859-1 code point",
            ));
        }
        out.push(u as u8);
    }
    unsafe { JS_FreeCStringUTF16(ctx, u16_ptr) };
    Ok(out)
}

/// Convert raw `ByteString` bytes (Latin-1 0x00..=0xFF) back into a JS string.
pub fn new_byte_string(ctx: *mut JSContext, bytes: &[u8]) -> JsResult<JsVal> {
    if bytes.is_ascii() {
        JsVal::from_raw(ctx, unsafe {
            JS_NewStringLen(ctx, bytes.as_ptr() as *const c_char, bytes.len())
        })
    } else {
        let units: Vec<u16> = bytes.iter().map(|&b| b as u16).collect();
        new_string_utf16(ctx, &units)
    }
}

/// Extract UTF-16 units into an owned Vec (useful when exact JS string code units matter).
pub fn to_utf16_vec(ctx: *mut JSContext, val: JSValue) -> JsResult<Vec<u16>> {
    if val.is_symbol() {
        return Err(throw_type_error(
            ctx,
            c"Cannot convert a Symbol value to a string",
        ));
    }
    let mut len: usize = 0;
    let ptr = unsafe { JS_ToCStringLenUTF16(ctx, &mut len, val) };
    if ptr.is_null() {
        return Err(JsErr);
    }
    let units = unsafe { core::slice::from_raw_parts(ptr, len) }.to_vec();
    unsafe { JS_FreeCStringUTF16(ctx, ptr) };
    Ok(units)
}

pub fn to_bool(ctx: *mut JSContext, val: JSValue) -> JsResult<bool> {
    let r = unsafe { JS_ToBool(ctx, val) };
    if r < 0 { Err(JsErr) } else { Ok(r != 0) }
}

pub fn to_i32(ctx: *mut JSContext, val: JSValue) -> JsResult<i32> {
    let mut out = 0;
    check_int(unsafe { JS_ToInt32(ctx, &mut out, val) })?;
    Ok(out)
}

pub fn to_u32(ctx: *mut JSContext, val: JSValue) -> JsResult<u32> {
    let mut out = 0;
    check_int(unsafe { JS_ToInt32(ctx, &mut out, val) })?;
    Ok(out as u32)
}

pub fn to_i64(ctx: *mut JSContext, val: JSValue) -> JsResult<i64> {
    let mut out = 0;
    check_int(unsafe { JS_ToInt64(ctx, &mut out, val) })?;
    Ok(out)
}

pub fn to_f64(ctx: *mut JSContext, val: JSValue) -> JsResult<f64> {
    let mut out = 0.0;
    check_int(unsafe { JS_ToFloat64(ctx, &mut out, val) })?;
    Ok(out)
}

/// Extract bytes from a `BufferSource` (`ArrayBuffer`, `SharedArrayBuffer`, `TypedArray`, `DataView`).
/// Rejects `null`, `undefined`, and any non-BufferSource with `TypeError`.
pub fn extract_buffer_source(ctx: *mut JSContext, val: JSValue) -> JsResult<Vec<u8>> {
    if unsafe { JS_IsArrayBuffer(val) } {
        let mut size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut size, val) };
        if ptr.is_null() {
            if size == 0 && !unsafe { JS_HasException(ctx) } {
                return Ok(Vec::new());
            }
            // Clear any QuickJS exception and rethrow clean TypeError if detached
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return Ok(Vec::new());
        }
        return Ok(unsafe { core::slice::from_raw_parts(ptr, size) }.to_vec());
    }
    if unsafe { JS_GetTypedArrayType(val) >= 0 } {
        let mut byte_offset = 0usize;
        let mut byte_length = 0usize;
        let mut bpe = 0usize;
        let ab = JsVal::from_raw(ctx, unsafe {
            JS_GetTypedArrayBuffer(ctx, val, &mut byte_offset, &mut byte_length, &mut bpe)
        })?;
        let mut ab_size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, ab.raw()) };
        if ptr.is_null() || byte_length == 0 {
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return Ok(Vec::new());
        }
        let end = byte_offset.saturating_add(byte_length).min(ab_size);
        return Ok(
            unsafe { core::slice::from_raw_parts(ptr.add(byte_offset), end - byte_offset) }
                .to_vec(),
        );
    }
    if unsafe { JS_IsDataView(val) } {
        let buf = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"buffer".as_ptr())
        })?;
        let off = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"byteOffset".as_ptr())
        })?;
        let len = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"byteLength".as_ptr())
        })?;
        let byte_offset = to_u32(ctx, off.raw())? as usize;
        let byte_length = to_u32(ctx, len.raw())? as usize;
        let mut ab_size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, buf.raw()) };
        if ptr.is_null() || byte_length == 0 {
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return Ok(Vec::new());
        }
        let end = byte_offset.saturating_add(byte_length).min(ab_size);
        return Ok(
            unsafe { core::slice::from_raw_parts(ptr.add(byte_offset), end - byte_offset) }
                .to_vec(),
        );
    }
    Err(throw_type_error(
        ctx,
        c"The provided value is not of type '(ArrayBuffer or ArrayBufferView)'",
    ))
}

/// Borrow slice of bytes directly without copying when possible (zero-copy fast path for TextDecoder!).
/// Calls `f` with the byte slice while holding the backing buffer alive.
pub fn with_buffer_source<R>(
    ctx: *mut JSContext,
    val: JSValue,
    f: impl FnOnce(&[u8]) -> JsResult<R>,
) -> JsResult<R> {
    if unsafe { JS_IsArrayBuffer(val) } {
        let mut size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut size, val) };
        if ptr.is_null() {
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return f(&[]);
        }
        let slice = unsafe { core::slice::from_raw_parts(ptr, size) };
        return f(slice);
    }
    if unsafe { JS_GetTypedArrayType(val) >= 0 } {
        let mut byte_offset = 0usize;
        let mut byte_length = 0usize;
        let mut bpe = 0usize;
        let ab = JsVal::from_raw(ctx, unsafe {
            JS_GetTypedArrayBuffer(ctx, val, &mut byte_offset, &mut byte_length, &mut bpe)
        })?;
        let mut ab_size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, ab.raw()) };
        if ptr.is_null() || byte_length == 0 {
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return f(&[]);
        }
        let end = byte_offset.saturating_add(byte_length).min(ab_size);
        let slice = unsafe { core::slice::from_raw_parts(ptr.add(byte_offset), end - byte_offset) };
        return f(slice);
    }
    if unsafe { JS_IsDataView(val) } {
        let buf = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"buffer".as_ptr())
        })?;
        let off = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"byteOffset".as_ptr())
        })?;
        let len = JsVal::from_raw(ctx, unsafe {
            JS_GetPropertyStr(ctx, val, c"byteLength".as_ptr())
        })?;
        let byte_offset = to_u32(ctx, off.raw())? as usize;
        let byte_length = to_u32(ctx, len.raw())? as usize;
        let mut ab_size = 0usize;
        let ptr = unsafe { JS_GetArrayBuffer(ctx, &mut ab_size, buf.raw()) };
        if ptr.is_null() || byte_length == 0 {
            if unsafe { JS_HasException(ctx) } {
                let _ = JsVal::from_raw(ctx, unsafe { JS_GetException(ctx) });
            }
            return f(&[]);
        }
        let end = byte_offset.saturating_add(byte_length).min(ab_size);
        let slice = unsafe { core::slice::from_raw_parts(ptr.add(byte_offset), end - byte_offset) };
        return f(slice);
    }
    Err(throw_type_error(
        ctx,
        c"The provided value is not of type '(ArrayBuffer or ArrayBufferView)'",
    ))
}

// ---- Property & class registration helpers ----

pub fn get_prop_str(ctx: *mut JSContext, obj: JSValue, name: &CStr) -> JsResult<JsVal> {
    JsVal::from_raw(ctx, unsafe { JS_GetPropertyStr(ctx, obj, name.as_ptr()) })
}

pub fn define_method(
    ctx: *mut JSContext,
    obj: JSValue,
    name: &CStr,
    length: c_int,
    func: JSCFunction,
    enumerable: bool,
) -> JsResult<()> {
    let f = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            func as *const c_void,
            name.as_ptr(),
            length,
            JS_CFUNC_generic,
            0,
        )
    })?;
    let flags =
        JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE | if enumerable { JS_PROP_ENUMERABLE } else { 0 };
    check_int(unsafe { JS_DefinePropertyValueStr(ctx, obj, name.as_ptr(), f.into_raw(), flags) })
}

pub fn define_method_magic(
    ctx: *mut JSContext,
    obj: JSValue,
    name: &CStr,
    length: c_int,
    func: JSCFunctionMagic,
    magic: c_int,
    enumerable: bool,
) -> JsResult<()> {
    let f = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            func as *const c_void,
            name.as_ptr(),
            length,
            JS_CFUNC_generic_magic,
            magic,
        )
    })?;
    let flags =
        JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE | if enumerable { JS_PROP_ENUMERABLE } else { 0 };
    check_int(unsafe { JS_DefinePropertyValueStr(ctx, obj, name.as_ptr(), f.into_raw(), flags) })
}

pub fn define_getset(
    ctx: *mut JSContext,
    obj: JSValue,
    name: &CStr,
    getter: Option<JSGetter>,
    setter: Option<JSSetter>,
    enumerable: bool,
) -> JsResult<()> {
    let atom = JsAtomGuard::from_cstr(ctx, name)?;
    let get_val = match getter {
        Some(g) => JsVal::from_raw(ctx, unsafe {
            JS_NewCFunction2(
                ctx,
                g as *const c_void,
                name.as_ptr(),
                0,
                JS_CFUNC_getter,
                0,
            )
        })?,
        None => JsVal::undefined(ctx),
    };
    let set_val = match setter {
        Some(s) => JsVal::from_raw(ctx, unsafe {
            JS_NewCFunction2(
                ctx,
                s as *const c_void,
                name.as_ptr(),
                1,
                JS_CFUNC_setter,
                0,
            )
        })?,
        None => JsVal::undefined(ctx),
    };
    let flags = JS_PROP_CONFIGURABLE | if enumerable { JS_PROP_ENUMERABLE } else { 0 };
    check_int(unsafe {
        JS_DefinePropertyGetSet(
            ctx,
            obj,
            atom.raw(),
            get_val.into_raw(),
            set_val.into_raw(),
            flags,
        )
    })
}

pub fn define_getset_magic(
    ctx: *mut JSContext,
    obj: JSValue,
    name: &CStr,
    getter: Option<JSGetterMagic>,
    setter: Option<JSSetterMagic>,
    magic: c_int,
    enumerable: bool,
) -> JsResult<()> {
    let atom = JsAtomGuard::from_cstr(ctx, name)?;
    let get_val = match getter {
        Some(g) => JsVal::from_raw(ctx, unsafe {
            JS_NewCFunction2(
                ctx,
                g as *const c_void,
                name.as_ptr(),
                0,
                JS_CFUNC_getter_magic,
                magic,
            )
        })?,
        None => JsVal::undefined(ctx),
    };
    let set_val = match setter {
        Some(s) => JsVal::from_raw(ctx, unsafe {
            JS_NewCFunction2(
                ctx,
                s as *const c_void,
                name.as_ptr(),
                1,
                JS_CFUNC_setter_magic,
                magic,
            )
        })?,
        None => JsVal::undefined(ctx),
    };
    let flags = JS_PROP_CONFIGURABLE | if enumerable { JS_PROP_ENUMERABLE } else { 0 };
    check_int(unsafe {
        JS_DefinePropertyGetSet(
            ctx,
            obj,
            atom.raw(),
            get_val.into_raw(),
            set_val.into_raw(),
            flags,
        )
    })
}

pub fn define_to_string_tag(ctx: *mut JSContext, proto: JSValue, tag: &str) -> JsResult<()> {
    let tag_val = new_string(ctx, tag)?;
    check_int(unsafe {
        JS_DefinePropertyValue(
            ctx,
            proto,
            reg().sym_to_string_tag,
            tag_val.into_raw(),
            JS_PROP_CONFIGURABLE,
        )
    })
}

pub fn define_symbol_iterator(
    ctx: *mut JSContext,
    proto: JSValue,
    entries_fn: JsVal,
) -> JsResult<()> {
    check_int(unsafe {
        JS_DefinePropertyValue(
            ctx,
            proto,
            reg().sym_iterator,
            entries_fn.into_raw(),
            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
        )
    })
}

pub fn register_class(
    rt: *mut JSRuntime,
    name: &'static CStr,
    finalizer: Option<JSClassFinalizer>,
    gc_mark: Option<JSClassGCMark>,
) -> JsResult<JSClassID> {
    let mut id: JSClassID = 0;
    unsafe { JS_NewClassID(rt, &mut id) };
    let def = JSClassDef {
        class_name: name.as_ptr(),
        finalizer,
        gc_mark,
        call: ptr::null(),
        exotic: ptr::null(),
    };
    check_int(unsafe { JS_NewClass(rt, id, &def) })?;
    Ok(id)
}

/// Bind `proto.constructor = ctor`, `ctor.prototype = proto`, set class proto, and expose on `globalThis`.
pub fn publish_class(
    ctx: *mut JSContext,
    class_id: JSClassID,
    name: &CStr,
    ctor: JsVal,
    proto: JsVal,
) -> JsResult<()> {
    define_to_string_tag(ctx, proto.raw(), name.to_str().unwrap_or(""))?;
    check_int(unsafe { JS_SetConstructor(ctx, ctor.raw(), proto.raw()) })?;
    unsafe { JS_SetClassProto(ctx, class_id, proto.into_raw()) };
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    check_int(unsafe {
        JS_DefinePropertyValueStr(
            ctx,
            global.raw(),
            name.as_ptr(),
            ctor.into_raw(),
            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE,
        )
    })
}

pub fn construct_object<T>(
    ctx: *mut JSContext,
    new_target: JSValue,
    class_id: JSClassID,
    data: T,
) -> JsResult<JsVal> {
    let proto = if new_target.is_undefined() {
        JsVal::from_raw(ctx, unsafe { JS_GetClassProto(ctx, class_id) })?
    } else {
        let p = get_prop_str(ctx, new_target, c"prototype")?;
        if p.raw().is_object() {
            p
        } else {
            JsVal::from_raw(ctx, unsafe { JS_GetClassProto(ctx, class_id) })?
        }
    };
    let obj = JsVal::from_raw(ctx, unsafe {
        JS_NewObjectProtoClass(ctx, proto.raw(), class_id)
    })?;
    let boxed = Box::into_raw(Box::new(data)) as *mut c_void;
    if unsafe { JS_SetOpaque(obj.raw(), boxed) } < 0 {
        unsafe { drop(Box::from_raw(boxed as *mut T)) };
        return Err(JsErr);
    }
    Ok(obj)
}

#[inline]
pub fn get_opaque_mut<T>(
    ctx: *mut JSContext,
    this_val: JSValue,
    class_id: JSClassID,
) -> JsResult<&'static mut T> {
    let ptr = unsafe { JS_GetOpaque(this_val, class_id) } as *mut T;
    if ptr.is_null() {
        Err(throw_type_error(ctx, c"Illegal invocation"))
    } else {
        Ok(unsafe { &mut *ptr })
    }
}

#[inline]
pub fn get_opaque_ref<T>(
    ctx: *mut JSContext,
    this_val: JSValue,
    class_id: JSClassID,
) -> JsResult<&'static T> {
    let ptr = unsafe { JS_GetOpaque(this_val, class_id) } as *const T;
    if ptr.is_null() {
        Err(throw_type_error(ctx, c"Illegal invocation"))
    } else {
        Ok(unsafe { &*ptr })
    }
}

#[inline]
pub fn try_get_opaque<T>(val: JSValue, class_id: JSClassID) -> Option<&'static T> {
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *const T;
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { &*ptr })
    }
}

#[inline]
pub fn try_get_opaque_mut<T>(val: JSValue, class_id: JSClassID) -> Option<&'static mut T> {
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *mut T;
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { &mut *ptr })
    }
}

/// Generic finalizer for opaque `Box<T>` data without embedded `JSValue`s.
pub unsafe extern "C" fn drop_opaque<T>(_rt: *mut JSRuntime, val: JSValue) {
    let class_id = unsafe { JS_GetClassID(val) };
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *mut T;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            drop(Box::from_raw(ptr));
        }
    }
}

pub unsafe extern "C" fn illegal_constructor(
    ctx: *mut JSContext,
    _new_target: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    throw_type_error(ctx, c"Illegal constructor");
    JSValue::EXCEPTION
}

/// Iterate any JS iterable (`obj[Symbol.iterator]()`) calling `f` for each yielded item.
/// Fast-paths plain `Array`s using the unmodified `Array.prototype[Symbol.iterator]`.
pub fn for_each_iterable(
    ctx: *mut JSContext,
    iterable: JSValue,
    mut f: impl FnMut(JsVal) -> JsResult<()>,
) -> JsResult<()> {
    let iter_method = JsVal::from_raw(ctx, unsafe {
        JS_GetProperty(ctx, iterable, reg().sym_iterator)
    })?;
    if !unsafe { JS_IsFunction(ctx, iter_method.raw()) } {
        return Err(throw_type_error(ctx, c"Object is not iterable"));
    }
    if unsafe { JS_IsArray(iterable) } && iter_method.raw() == reg().array_iter_fn {
        let mut len: i64 = 0;
        check_int(unsafe { JS_GetLength(ctx, iterable, &mut len) })?;
        for i in 0..len as u32 {
            let elem = JsVal::from_raw(ctx, unsafe { JS_GetPropertyUint32(ctx, iterable, i) })?;
            f(elem)?;
        }
        return Ok(());
    }
    let iter = JsVal::from_raw(ctx, unsafe {
        JS_Call(ctx, iter_method.raw(), iterable, 0, ptr::null())
    })?;
    if !iter.raw().is_object() {
        return Err(throw_type_error(ctx, c"Iterator result is not an object"));
    }
    let next_fn = get_prop_str(ctx, iter.raw(), c"next")?;
    loop {
        let step = JsVal::from_raw(ctx, unsafe {
            JS_Call(ctx, next_fn.raw(), iter.raw(), 0, ptr::null())
        })?;
        if !step.raw().is_object() {
            return Err(throw_type_error(ctx, c"Iterator result is not an object"));
        }
        let done = get_prop_str(ctx, step.raw(), c"done")?;
        if to_bool(ctx, done.raw())? {
            break;
        }
        let value = get_prop_str(ctx, step.raw(), c"value")?;
        if let Err(err) = f(value) {
            // IteratorClose on abrupt completion while preserving original exception.
            let saved = unsafe { JS_GetException(ctx) };
            if let Ok(ret_fn) = get_prop_str(ctx, iter.raw(), c"return") {
                if unsafe { JS_IsFunction(ctx, ret_fn.raw()) } {
                    let close_res =
                        unsafe { JS_Call(ctx, ret_fn.raw(), iter.raw(), 0, ptr::null()) };
                    if close_res.is_exception() {
                        let ignored = unsafe { JS_GetException(ctx) };
                        unsafe { JS_FreeValue(ctx, ignored) };
                    } else {
                        unsafe { JS_FreeValue(ctx, close_res) };
                    }
                }
            } else if unsafe { JS_HasException(ctx) } {
                let ignored = unsafe { JS_GetException(ctx) };
                unsafe { JS_FreeValue(ctx, ignored) };
            }
            unsafe { JS_Throw(ctx, saved) };
            return Err(err);
        }
    }
    Ok(())
}

/// Check if `val[Symbol.iterator]` is neither null nor undefined.
pub fn has_iterator_method(ctx: *mut JSContext, val: JSValue) -> JsResult<bool> {
    if !val.is_object() && !val.is_string() {
        return Ok(false);
    }
    let m = JsVal::from_raw(ctx, unsafe { JS_GetProperty(ctx, val, reg().sym_iterator) })?;
    Ok(!m.raw().is_undefined() && !m.raw().is_null())
}

/// Iterate own enumerable property keys (`Reflect.ownKeys` filtered by enumerable, matching WebIDL `record<K, V>`).
pub fn for_each_own_enumerable(
    ctx: *mut JSContext,
    obj: JSValue,
    mut f: impl FnMut(JsVal, JsVal) -> JsResult<()>,
) -> JsResult<()> {
    let mut tab: *mut JSPropertyEnum = ptr::null_mut();
    let mut len: u32 = 0;
    check_int(unsafe {
        JS_GetOwnPropertyNames(
            ctx,
            &mut tab,
            &mut len,
            obj,
            JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK | JS_GPN_ENUM_ONLY,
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
    let _guard = TabGuard(ctx, tab, len);
    for i in 0..len as usize {
        let atom = unsafe { (*tab.add(i)).atom };
        let key = JsVal::from_raw(ctx, unsafe { JS_AtomToValue(ctx, atom) })?;
        let val = JsVal::from_raw(ctx, unsafe { JS_GetProperty(ctx, obj, atom) })?;
        f(key, val)?;
    }
    Ok(())
}

// ---- Reusable Live Iterator (inherits Iterator.prototype, GC-safe, snapshot-safe!) ----

#[derive(Copy, Clone, PartialEq, Eq)]
pub enum IterSource {
    SearchParams,
    Headers,
    FormData,
}

#[derive(Copy, Clone, PartialEq, Eq)]
pub enum IterKind {
    Entries,
    Keys,
    Values,
}

pub struct LiveIter {
    pub source: IterSource,
    pub kind: IterKind,
    pub target: JSValue,
    pub index: usize,
}

unsafe extern "C" fn live_iter_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let ptr = unsafe { JS_GetOpaque(val, reg().live_iter_class) } as *mut LiveIter;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let boxed = Box::from_raw(ptr);
            JS_FreeValueRT(rt, boxed.target);
        }
    }
}

unsafe extern "C" fn live_iter_gc_mark(
    rt: *mut JSRuntime,
    val: JSValue,
    mark_func: *mut JSMarkFunc,
) {
    let ptr = unsafe { JS_GetOpaque(val, reg().live_iter_class) } as *const LiveIter;
    if !ptr.is_null() {
        unsafe {
            JS_MarkValue(rt, (*ptr).target, mark_func);
        }
    }
}

pub fn make_iter_result(ctx: *mut JSContext, value: JsVal, done: bool) -> JsResult<JsVal> {
    let obj = new_object(ctx)?;
    check_int(unsafe {
        JS_DefinePropertyValueStr(
            ctx,
            obj.raw(),
            c"value".as_ptr(),
            value.into_raw(),
            JS_PROP_C_W_E,
        )
    })?;
    check_int(unsafe {
        JS_DefinePropertyValueStr(
            ctx,
            obj.raw(),
            c"done".as_ptr(),
            JSValue::from_bool(done),
            JS_PROP_C_W_E,
        )
    })?;
    Ok(obj)
}

unsafe extern "C" fn live_iter_next(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let iter = get_opaque_mut::<LiveIter>(ctx, this_val, reg().live_iter_class)?;
        let item = match iter.source {
            IterSource::SearchParams => {
                crate::url::iter_next_item(ctx, iter.target, iter.index, iter.kind)?
            }
            IterSource::Headers => {
                crate::headers::iter_next_item(ctx, iter.target, iter.index, iter.kind)?
            }
            IterSource::FormData => {
                crate::form_data::iter_next_item(ctx, iter.target, iter.index, iter.kind)?
            }
        };
        match item {
            Some(val) => {
                iter.index += 1;
                make_iter_result(ctx, val, false)
            }
            None => make_iter_result(ctx, JsVal::undefined(ctx), true),
        }
    })())
}

pub fn init_live_iter(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    let class_id = register_class(
        rt,
        c"WebIterator",
        Some(live_iter_finalizer),
        Some(live_iter_gc_mark),
    )?;
    reg_mut().live_iter_class = class_id;

    // Inherit from Iterator.prototype so Iterator helpers (.map, .take, .toArray, Symbol.iterator) work!
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    let iter_ctor = get_prop_str(ctx, global.raw(), c"Iterator")?;
    let parent_proto = if iter_ctor.raw().is_object() {
        get_prop_str(ctx, iter_ctor.raw(), c"prototype")?
    } else {
        JsVal::null(ctx)
    };
    let proto = if parent_proto.raw().is_object() {
        JsVal::from_raw(ctx, unsafe { JS_NewObjectProto(ctx, parent_proto.raw()) })?
    } else {
        new_object(ctx)?
    };
    define_method(ctx, proto.raw(), c"next", 0, live_iter_next, false)?;
    unsafe { JS_SetClassProto(ctx, class_id, proto.into_raw()) };
    Ok(())
}

pub fn new_live_iter(
    ctx: *mut JSContext,
    source: IterSource,
    kind: IterKind,
    target: JSValue,
) -> JsResult<JsVal> {
    let proto = JsVal::from_raw(ctx, unsafe { JS_GetClassProto(ctx, reg().live_iter_class) })?;
    let obj = JsVal::from_raw(ctx, unsafe {
        JS_NewObjectProtoClass(ctx, proto.raw(), reg().live_iter_class)
    })?;
    let data = Box::new(LiveIter {
        source,
        kind,
        target: unsafe { JS_DupValue(ctx, target) },
        index: 0,
    });
    let raw = Box::into_raw(data) as *mut c_void;
    if unsafe { JS_SetOpaque(obj.raw(), raw) } < 0 {
        unsafe {
            let b = Box::from_raw(raw as *mut LiveIter);
            JS_FreeValue(ctx, b.target);
        }
        return Err(JsErr);
    }
    Ok(obj)
}
