//! QuickJS bindings for `Event`, `CustomEvent`, `EventTarget`, `AbortController`, and `AbortSignal`.
//!
//! All JS object references (`listener`, `reason`, `detail`, `signal`, dependent signals)
//! participate in QuickJS GC marking (`gc_mark`) and survive VM snapshot/restore cleanly.

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};
use core::ptr;

use crate::qjs::*;

// ---- Event & CustomEvent ----

pub struct EventData {
    pub event_type: String,
    pub bubbles: bool,
    pub cancelable: bool,
    pub composed: bool,
    pub default_prevented: bool,
    pub stop_propagation: bool,
    pub stop_immediate: bool,
    pub event_phase: u16,
    pub target: JSValue,
    pub current_target: JSValue,
    pub detail: JSValue,
}

unsafe extern "C" fn event_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let class_id = unsafe { JS_GetClassID(val) };
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *mut EventData;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let b = Box::from_raw(ptr);
            JS_FreeValueRT(rt, b.target);
            JS_FreeValueRT(rt, b.current_target);
            JS_FreeValueRT(rt, b.detail);
        }
    }
}

unsafe extern "C" fn event_gc_mark(rt: *mut JSRuntime, val: JSValue, mark_func: *mut JSMarkFunc) {
    let class_id = unsafe { JS_GetClassID(val) };
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *const EventData;
    if !ptr.is_null() {
        unsafe {
            JS_MarkValue(rt, (*ptr).target, mark_func);
            JS_MarkValue(rt, (*ptr).current_target, mark_func);
            JS_MarkValue(rt, (*ptr).detail, mark_func);
        }
    }
}

fn require_event(ctx: *mut JSContext, val: JSValue) -> JsResult<&'static mut EventData> {
    try_get_opaque_mut::<EventData>(val, reg().event_class)
        .or_else(|| try_get_opaque_mut::<EventData>(val, reg().custom_event_class))
        .ok_or_else(|| throw_type_error(ctx, c"Illegal invocation"))
}

fn parse_event_init(
    ctx: *mut JSContext,
    argc: c_int,
    argv: *const JSValue,
    read_detail: bool,
) -> JsResult<EventData> {
    if argc < 1 {
        return Err(throw_type_error(ctx, c"Event requires a type argument"));
    }
    let event_type = to_dom_string(ctx, unsafe { *argv })?;
    let mut bubbles = false;
    let mut cancelable = false;
    let mut composed = false;
    let mut detail = JSValue::NULL;

    if argc >= 2 {
        let init = unsafe { *argv.add(1) };
        if !init.is_undefined() && !init.is_null() {
            if !init.is_object() {
                return Err(throw_type_error(ctx, c"EventInit must be an object"));
            }
            bubbles = to_bool(ctx, get_prop_str(ctx, init, c"bubbles")?.raw())?;
            cancelable = to_bool(ctx, get_prop_str(ctx, init, c"cancelable")?.raw())?;
            composed = to_bool(ctx, get_prop_str(ctx, init, c"composed")?.raw())?;
            if read_detail {
                let d = get_prop_str(ctx, init, c"detail")?;
                if !d.raw().is_undefined() {
                    detail = d.into_raw();
                }
            }
        }
    }
    Ok(EventData {
        event_type,
        bubbles,
        cancelable,
        composed,
        default_prevented: false,
        stop_propagation: false,
        stop_immediate: false,
        event_phase: 0,
        target: JSValue::NULL,
        current_target: JSValue::NULL,
        detail,
    })
}

unsafe extern "C" fn event_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(ctx, c"Event requires 'new'"));
        }
        let data = parse_event_init(ctx, argc, argv, false)?;
        construct_object(ctx, new_target, reg().event_class, data)
    })())
}

unsafe extern "C" fn custom_event_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(ctx, c"CustomEvent requires 'new'"));
        }
        let data = parse_event_init(ctx, argc, argv, true)?;
        construct_object(ctx, new_target, reg().custom_event_class, data)
    })())
}

unsafe extern "C" fn event_get_prop(
    ctx: *mut JSContext,
    this_val: JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let e = require_event(ctx, this_val)?;
        match magic {
            0 => new_string(ctx, &e.event_type),
            1 => Ok(JsVal::bool(ctx, e.bubbles)),
            2 => Ok(JsVal::bool(ctx, e.cancelable)),
            3 => Ok(JsVal::bool(ctx, e.composed)),
            4 => Ok(JsVal::bool(ctx, e.default_prevented)),
            5 => Ok(JsVal::dup(ctx, e.target)),
            6 => Ok(JsVal::dup(ctx, e.current_target)),
            7 => JsVal::from_raw(ctx, JSValue::from_i32(e.event_phase as i32)),
            8 => Ok(JsVal::bool(ctx, false)), // isTrusted
            _ => Ok(JsVal::undefined(ctx)),
        }
    })())
}

unsafe extern "C" fn event_prevent_default(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let e = require_event(ctx, this_val)?;
        if e.cancelable {
            e.default_prevented = true;
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn event_stop_prop(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let e = require_event(ctx, this_val)?;
        e.stop_propagation = true;
        if magic != 0 {
            e.stop_immediate = true;
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn custom_event_get_detail(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let e = get_opaque_ref::<EventData>(ctx, this_val, reg().custom_event_class)?;
        Ok(JsVal::dup(ctx, e.detail))
    })())
}

// ---- EventTarget & AbortSignal ----

struct Listener {
    event_type: String,
    callback: JSValue,
    capture: bool,
    once: bool,
    removed: bool,
}

pub struct EventTargetData {
    listeners: Vec<Listener>,
    /// Present only for `AbortSignal` instances.
    abort: Option<AbortState>,
}

struct AbortState {
    aborted: bool,
    reason: JSValue,
    onabort: JSValue,
    /// Dependent signals (from `AbortSignal.any`) notified when this signal aborts.
    dependents: Vec<JSValue>,
    /// Listener removals registered via `addEventListener(..., { signal })`.
    removals: Vec<(JSValue, String, JSValue, bool)>,
}

unsafe extern "C" fn target_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let class_id = unsafe { JS_GetClassID(val) };
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *mut EventTargetData;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let b = Box::from_raw(ptr);
            for l in b.listeners {
                JS_FreeValueRT(rt, l.callback);
            }
            if let Some(a) = b.abort {
                JS_FreeValueRT(rt, a.reason);
                JS_FreeValueRT(rt, a.onabort);
                for dep in a.dependents {
                    JS_FreeValueRT(rt, dep);
                }
                for (tgt, _, cb, _) in a.removals {
                    JS_FreeValueRT(rt, tgt);
                    JS_FreeValueRT(rt, cb);
                }
            }
        }
    }
}

unsafe extern "C" fn target_gc_mark(rt: *mut JSRuntime, val: JSValue, mark_func: *mut JSMarkFunc) {
    let class_id = unsafe { JS_GetClassID(val) };
    let ptr = unsafe { JS_GetOpaque(val, class_id) } as *const EventTargetData;
    if !ptr.is_null() {
        unsafe {
            for l in &(*ptr).listeners {
                JS_MarkValue(rt, l.callback, mark_func);
            }
            if let Some(ref a) = (*ptr).abort {
                JS_MarkValue(rt, a.reason, mark_func);
                JS_MarkValue(rt, a.onabort, mark_func);
                for &dep in &a.dependents {
                    JS_MarkValue(rt, dep, mark_func);
                }
                for (tgt, _, cb, _) in &a.removals {
                    JS_MarkValue(rt, *tgt, mark_func);
                    JS_MarkValue(rt, *cb, mark_func);
                }
            }
        }
    }
}

fn require_target(ctx: *mut JSContext, val: JSValue) -> JsResult<&'static mut EventTargetData> {
    try_get_opaque_mut::<EventTargetData>(val, reg().event_target_class)
        .or_else(|| try_get_opaque_mut::<EventTargetData>(val, reg().abort_signal_class))
        .ok_or_else(|| throw_type_error(ctx, c"Illegal invocation"))
}

fn require_signal(ctx: *mut JSContext, val: JSValue) -> JsResult<&'static mut EventTargetData> {
    get_opaque_mut::<EventTargetData>(ctx, val, reg().abort_signal_class)
}

fn remove_listener_impl(
    ctx: *mut JSContext,
    target: &mut EventTargetData,
    event_type: &str,
    callback: JSValue,
    capture: bool,
) {
    if let Some(pos) = target.listeners.iter().position(|l| {
        !l.removed
            && l.event_type == event_type
            && l.capture == capture
            && unsafe { JS_IsSameValue(ctx, l.callback, callback) }
    }) {
        target.listeners[pos].removed = true;
    }
    // Reclaim removed listeners when safe (non-reentrant cleanup happens during remove/dispatch).
}

fn compact_removed_listeners(ctx: *mut JSContext, target: &mut EventTargetData) {
    let mut i = 0;
    while i < target.listeners.len() {
        if target.listeners[i].removed {
            let l = target.listeners.remove(i);
            unsafe { JS_FreeValue(ctx, l.callback) };
        } else {
            i += 1;
        }
    }
}

fn dispatch_event_impl(
    ctx: *mut JSContext,
    target_val: JSValue,
    event_val: JSValue,
) -> JsResult<bool> {
    let _ = require_target(ctx, target_val)?;
    {
        let ev = require_event(ctx, event_val)?;
        let old_t = core::mem::replace(&mut ev.target, unsafe { JS_DupValue(ctx, target_val) });
        let old_ct = core::mem::replace(&mut ev.current_target, unsafe {
            JS_DupValue(ctx, target_val)
        });
        unsafe {
            JS_FreeValue(ctx, old_t);
            JS_FreeValue(ctx, old_ct);
        }
        ev.event_phase = 2; // AT_TARGET
        ev.stop_propagation = false;
        ev.stop_immediate = false;
    }

    let event_type = require_event(ctx, event_val)?.event_type.clone();

    // Snapshot matching callbacks + onabort handler if applicable.
    let mut callbacks: Vec<(JsVal, bool, bool)> = Vec::new();
    {
        let target = require_target(ctx, target_val)?;
        if event_type == "abort"
            && let Some(ref a) = target.abort
            && unsafe { JS_IsFunction(ctx, a.onabort) }
        {
            callbacks.push((JsVal::dup(ctx, a.onabort), false, true));
        }
        for l in &mut target.listeners {
            if !l.removed && l.event_type == event_type {
                callbacks.push((JsVal::dup(ctx, l.callback), l.once, false));
            }
        }
    }

    for (cb, once, is_onabort) in callbacks {
        if require_event(ctx, event_val)?.stop_immediate {
            break;
        }
        if !is_onabort {
            // Check listener was not removed by an earlier listener during this dispatch.
            let target = require_target(ctx, target_val)?;
            let Some(pos) = target.listeners.iter().position(|l| {
                !l.removed
                    && l.event_type == event_type
                    && unsafe { JS_IsSameValue(ctx, l.callback, cb.raw()) }
            }) else {
                continue;
            };
            if once {
                target.listeners[pos].removed = true;
                compact_removed_listeners(ctx, target);
            }
        }
        let args = [event_val];
        let call_res = if unsafe { JS_IsFunction(ctx, cb.raw()) } {
            unsafe { JS_Call(ctx, cb.raw(), target_val, 1, args.as_ptr()) }
        } else if cb.raw().is_object() {
            let handle = get_prop_str(ctx, cb.raw(), c"handleEvent")?;
            if unsafe { JS_IsFunction(ctx, handle.raw()) } {
                unsafe { JS_Call(ctx, handle.raw(), cb.raw(), 1, args.as_ptr()) }
            } else {
                JSValue::UNDEFINED
            }
        } else {
            JSValue::UNDEFINED
        };
        let _ = JsVal::from_raw(ctx, call_res)?;
    }

    let ev = require_event(ctx, event_val)?;
    ev.event_phase = 0;
    let old_ct = core::mem::replace(&mut ev.current_target, JSValue::NULL);
    unsafe { JS_FreeValue(ctx, old_ct) };
    Ok(!ev.default_prevented)
}

unsafe extern "C" fn target_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(ctx, c"EventTarget requires 'new'"));
        }
        construct_object(
            ctx,
            new_target,
            reg().event_target_class,
            EventTargetData {
                listeners: Vec::new(),
                abort: None,
            },
        )
    })())
}

unsafe extern "C" fn target_add_listener(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = require_target(ctx, this_val)?;
        if argc < 2 {
            return Err(throw_type_error(
                ctx,
                c"addEventListener requires at least 2 arguments",
            ));
        }
        let event_type = to_dom_string(ctx, unsafe { *argv })?;
        let callback = unsafe { *argv.add(1) };
        if callback.is_null() || callback.is_undefined() {
            return Ok(JsVal::undefined(ctx));
        }
        if !callback.is_object() {
            return Err(throw_type_error(
                ctx,
                c"EventListener must be a function or object",
            ));
        }
        let mut capture = false;
        let mut once = false;
        let mut signal_val: Option<JSValue> = None;
        if argc >= 3 {
            let opt = unsafe { *argv.add(2) };
            if opt.is_bool() {
                capture = opt.bool_val();
            } else if opt.is_object() {
                capture = to_bool(ctx, get_prop_str(ctx, opt, c"capture")?.raw())?;
                once = to_bool(ctx, get_prop_str(ctx, opt, c"once")?.raw())?;
                let sig = get_prop_str(ctx, opt, c"signal")?;
                if !sig.raw().is_undefined() {
                    let s = require_signal(ctx, sig.raw())?;
                    if s.abort.as_ref().is_some_and(|a| a.aborted) {
                        return Ok(JsVal::undefined(ctx));
                    }
                    signal_val = Some(sig.raw());
                }
            }
        }

        let target = require_target(ctx, this_val)?;
        let already = target.listeners.iter().any(|l| {
            !l.removed
                && l.event_type == event_type
                && l.capture == capture
                && unsafe { JS_IsSameValue(ctx, l.callback, callback) }
        });
        if !already {
            target.listeners.push(Listener {
                event_type: event_type.clone(),
                callback: unsafe { JS_DupValue(ctx, callback) },
                capture,
                once,
                removed: false,
            });
            if let Some(sig) = signal_val
                && let Some(sig_data) =
                    try_get_opaque_mut::<EventTargetData>(sig, reg().abort_signal_class)
                && let Some(ref mut abort) = sig_data.abort
            {
                abort.removals.push((
                    unsafe { JS_DupValue(ctx, this_val) },
                    event_type,
                    unsafe { JS_DupValue(ctx, callback) },
                    capture,
                ));
            }
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn target_remove_listener(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let target = require_target(ctx, this_val)?;
        if argc < 2 {
            return Err(throw_type_error(
                ctx,
                c"removeEventListener requires at least 2 arguments",
            ));
        }
        let event_type = to_dom_string(ctx, unsafe { *argv })?;
        let callback = unsafe { *argv.add(1) };
        if callback.is_null() || callback.is_undefined() {
            return Ok(JsVal::undefined(ctx));
        }
        let capture = if argc >= 3 {
            let opt = unsafe { *argv.add(2) };
            if opt.is_bool() {
                opt.bool_val()
            } else if opt.is_object() {
                to_bool(ctx, get_prop_str(ctx, opt, c"capture")?.raw())?
            } else {
                false
            }
        } else {
            false
        };
        remove_listener_impl(ctx, target, &event_type, callback, capture);
        compact_removed_listeners(ctx, target);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn target_dispatch_event(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if argc < 1 {
            return Err(throw_type_error(ctx, c"dispatchEvent requires an Event"));
        }
        let ok = dispatch_event_impl(ctx, this_val, unsafe { *argv })?;
        Ok(JsVal::bool(ctx, ok))
    })())
}

// ---- AbortSignal & AbortController ----

fn make_default_abort_error(ctx: *mut JSContext) -> JsResult<JsVal> {
    let global = JsVal::from_raw(ctx, unsafe { JS_GetGlobalObject(ctx) })?;
    let ctor = get_prop_str(ctx, global.raw(), c"DOMException")?;
    let msg = new_string(ctx, "This operation was aborted")?;
    let name = new_string(ctx, "AbortError")?;
    let args = [msg.raw(), name.raw()];
    JsVal::from_raw(ctx, unsafe {
        JS_CallConstructor(ctx, ctor.raw(), 2, args.as_ptr())
    })
}

fn new_abort_signal_obj(ctx: *mut JSContext, aborted: bool, reason: JsVal) -> JsResult<JsVal> {
    construct_object(
        ctx,
        JSValue::UNDEFINED,
        reg().abort_signal_class,
        EventTargetData {
            listeners: Vec::new(),
            abort: Some(AbortState {
                aborted,
                reason: reason.into_raw(),
                onabort: JSValue::NULL,
                dependents: Vec::new(),
                removals: Vec::new(),
            }),
        },
    )
}

fn signal_abort(ctx: *mut JSContext, signal_val: JSValue, reason: JsVal) -> JsResult<()> {
    let (deps, removals) = {
        let data = require_signal(ctx, signal_val)?;
        let abort = data.abort.as_mut().unwrap();
        if abort.aborted {
            return Ok(());
        }
        abort.aborted = true;
        let old = core::mem::replace(&mut abort.reason, reason.clone_val().into_raw());
        unsafe { JS_FreeValue(ctx, old) };
        let deps = core::mem::take(&mut abort.dependents);
        let removals = core::mem::take(&mut abort.removals);
        (deps, removals)
    };

    // Unregister any listeners attached with `{ signal }`.
    for (tgt, event_type, cb, capture) in removals {
        if let Some(t) = try_get_opaque_mut::<EventTargetData>(tgt, reg().event_target_class)
            .or_else(|| try_get_opaque_mut::<EventTargetData>(tgt, reg().abort_signal_class))
        {
            remove_listener_impl(ctx, t, &event_type, cb, capture);
            compact_removed_listeners(ctx, t);
        }
        unsafe {
            JS_FreeValue(ctx, tgt);
            JS_FreeValue(ctx, cb);
        }
    }

    // Dispatch "abort" event on this signal.
    let ev = construct_object(
        ctx,
        JSValue::UNDEFINED,
        reg().event_class,
        EventData {
            event_type: String::from("abort"),
            bubbles: false,
            cancelable: false,
            composed: false,
            default_prevented: false,
            stop_propagation: false,
            stop_immediate: false,
            event_phase: 0,
            target: JSValue::NULL,
            current_target: JSValue::NULL,
            detail: JSValue::NULL,
        },
    )?;
    let _ = dispatch_event_impl(ctx, signal_val, ev.raw())?;

    // Cascade to dependent signals (created via AbortSignal.any).
    for dep in deps {
        let res = signal_abort(ctx, dep, reason.clone_val());
        unsafe { JS_FreeValue(ctx, dep) };
        res?;
    }
    Ok(())
}

unsafe extern "C" fn signal_get_aborted(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let s = require_signal(ctx, this_val)?;
        Ok(JsVal::bool(ctx, s.abort.as_ref().unwrap().aborted))
    })())
}

unsafe extern "C" fn signal_get_reason(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let s = require_signal(ctx, this_val)?;
        Ok(JsVal::dup(ctx, s.abort.as_ref().unwrap().reason))
    })())
}

unsafe extern "C" fn signal_get_onabort(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let s = require_signal(ctx, this_val)?;
        Ok(JsVal::dup(ctx, s.abort.as_ref().unwrap().onabort))
    })())
}

unsafe extern "C" fn signal_set_onabort(
    ctx: *mut JSContext,
    this_val: JSValue,
    val: JSValue,
) -> JSValue {
    ret((|| {
        let s = require_signal(ctx, this_val)?;
        let abort = s.abort.as_mut().unwrap();
        let next = if unsafe { JS_IsFunction(ctx, val) } {
            unsafe { JS_DupValue(ctx, val) }
        } else {
            JSValue::NULL
        };
        let old = core::mem::replace(&mut abort.onabort, next);
        unsafe { JS_FreeValue(ctx, old) };
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn signal_throw_if_aborted(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let s = require_signal(ctx, this_val)?;
        let abort = s.abort.as_ref().unwrap();
        if abort.aborted {
            unsafe { JS_Throw(ctx, JS_DupValue(ctx, abort.reason)) };
            return Err(JsErr);
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn signal_static_abort(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let reason = if argc >= 1 && !unsafe { *argv }.is_undefined() {
            JsVal::dup(ctx, unsafe { *argv })
        } else {
            make_default_abort_error(ctx)?
        };
        new_abort_signal_obj(ctx, true, reason)
    })())
}

unsafe extern "C" fn signal_static_any(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if argc < 1 {
            return Err(throw_type_error(
                ctx,
                c"AbortSignal.any requires an iterable of signals",
            ));
        }
        let mut sources: Vec<JsVal> = Vec::new();
        for_each_iterable(ctx, unsafe { *argv }, |item| {
            let _ = require_signal(ctx, item.raw())?;
            sources.push(item);
            Ok(())
        })?;
        for src in &sources {
            let s = require_signal(ctx, src.raw())?;
            let abort = s.abort.as_ref().unwrap();
            if abort.aborted {
                return new_abort_signal_obj(ctx, true, JsVal::dup(ctx, abort.reason));
            }
        }
        let combined = new_abort_signal_obj(ctx, false, JsVal::undefined(ctx))?;
        for src in &sources {
            let s = require_signal(ctx, src.raw())?;
            s.abort
                .as_mut()
                .unwrap()
                .dependents
                .push(unsafe { JS_DupValue(ctx, combined.raw()) });
        }
        Ok(combined)
    })())
}

pub struct AbortControllerData {
    signal: JSValue,
}

unsafe extern "C" fn controller_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let ptr =
        unsafe { JS_GetOpaque(val, reg().abort_controller_class) } as *mut AbortControllerData;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let b = Box::from_raw(ptr);
            JS_FreeValueRT(rt, b.signal);
        }
    }
}

unsafe extern "C" fn controller_gc_mark(
    rt: *mut JSRuntime,
    val: JSValue,
    mark_func: *mut JSMarkFunc,
) {
    let ptr =
        unsafe { JS_GetOpaque(val, reg().abort_controller_class) } as *const AbortControllerData;
    if !ptr.is_null() {
        unsafe { JS_MarkValue(rt, (*ptr).signal, mark_func) };
    }
}

unsafe extern "C" fn controller_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(ctx, c"AbortController requires 'new'"));
        }
        let sig = new_abort_signal_obj(ctx, false, JsVal::undefined(ctx))?;
        construct_object(
            ctx,
            new_target,
            reg().abort_controller_class,
            AbortControllerData {
                signal: sig.into_raw(),
            },
        )
    })())
}

unsafe extern "C" fn controller_get_signal(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let c = get_opaque_ref::<AbortControllerData>(ctx, this_val, reg().abort_controller_class)?;
        Ok(JsVal::dup(ctx, c.signal))
    })())
}

unsafe extern "C" fn controller_abort(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sig =
            get_opaque_ref::<AbortControllerData>(ctx, this_val, reg().abort_controller_class)?
                .signal;
        let reason = if argc >= 1 && !unsafe { *argv }.is_undefined() {
            JsVal::dup(ctx, unsafe { *argv })
        } else {
            make_default_abort_error(ctx)?
        };
        signal_abort(ctx, sig, reason)?;
        Ok(JsVal::undefined(ctx))
    })())
}

pub fn init(ctx: *mut JSContext, rt: *mut JSRuntime) -> JsResult<()> {
    // ---- Event ----
    let event_class = register_class(rt, c"Event", Some(event_finalizer), Some(event_gc_mark))?;
    reg_mut().event_class = event_class;

    let event_proto = new_object(ctx)?;
    for (name, magic) in [
        (c"type", 0),
        (c"bubbles", 1),
        (c"cancelable", 2),
        (c"composed", 3),
        (c"defaultPrevented", 4),
        (c"target", 5),
        (c"currentTarget", 6),
        (c"eventPhase", 7),
        (c"isTrusted", 8),
    ] {
        define_getset_magic(
            ctx,
            event_proto.raw(),
            name,
            Some(event_get_prop),
            None,
            magic,
            true,
        )?;
    }
    define_method(
        ctx,
        event_proto.raw(),
        c"preventDefault",
        0,
        event_prevent_default,
        true,
    )?;
    define_method_magic(
        ctx,
        event_proto.raw(),
        c"stopPropagation",
        0,
        event_stop_prop,
        0,
        true,
    )?;
    define_method_magic(
        ctx,
        event_proto.raw(),
        c"stopImmediatePropagation",
        0,
        event_stop_prop,
        1,
        true,
    )?;

    let event_proto_ref = event_proto.clone_val();
    let event_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            event_ctor as *const c_void,
            c"Event".as_ptr(),
            1,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, event_class, c"Event", event_ctor_val, event_proto)?;

    // ---- CustomEvent extends Event ----
    let ce_class = register_class(
        rt,
        c"CustomEvent",
        Some(event_finalizer),
        Some(event_gc_mark),
    )?;
    reg_mut().custom_event_class = ce_class;

    let ce_proto = JsVal::from_raw(ctx, unsafe {
        JS_NewObjectProto(ctx, event_proto_ref.raw())
    })?;
    define_getset(
        ctx,
        ce_proto.raw(),
        c"detail",
        Some(custom_event_get_detail),
        None,
        true,
    )?;
    let ce_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            custom_event_ctor as *const c_void,
            c"CustomEvent".as_ptr(),
            1,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, ce_class, c"CustomEvent", ce_ctor_val, ce_proto)?;

    // ---- EventTarget ----
    let target_class = register_class(
        rt,
        c"EventTarget",
        Some(target_finalizer),
        Some(target_gc_mark),
    )?;
    reg_mut().event_target_class = target_class;

    let target_proto = new_object(ctx)?;
    define_method(
        ctx,
        target_proto.raw(),
        c"addEventListener",
        2,
        target_add_listener,
        true,
    )?;
    define_method(
        ctx,
        target_proto.raw(),
        c"removeEventListener",
        2,
        target_remove_listener,
        true,
    )?;
    define_method(
        ctx,
        target_proto.raw(),
        c"dispatchEvent",
        1,
        target_dispatch_event,
        true,
    )?;

    let target_proto_ref = target_proto.clone_val();
    let target_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            target_ctor as *const c_void,
            c"EventTarget".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(
        ctx,
        target_class,
        c"EventTarget",
        target_ctor_val,
        target_proto,
    )?;

    // ---- AbortSignal extends EventTarget ----
    let signal_class = register_class(
        rt,
        c"AbortSignal",
        Some(target_finalizer),
        Some(target_gc_mark),
    )?;
    reg_mut().abort_signal_class = signal_class;

    let signal_proto = JsVal::from_raw(ctx, unsafe {
        JS_NewObjectProto(ctx, target_proto_ref.raw())
    })?;
    define_getset(
        ctx,
        signal_proto.raw(),
        c"aborted",
        Some(signal_get_aborted),
        None,
        true,
    )?;
    define_getset(
        ctx,
        signal_proto.raw(),
        c"reason",
        Some(signal_get_reason),
        None,
        true,
    )?;
    define_getset(
        ctx,
        signal_proto.raw(),
        c"onabort",
        Some(signal_get_onabort),
        Some(signal_set_onabort),
        true,
    )?;
    define_method(
        ctx,
        signal_proto.raw(),
        c"throwIfAborted",
        0,
        signal_throw_if_aborted,
        true,
    )?;

    let signal_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            illegal_constructor as *const c_void,
            c"AbortSignal".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    define_method(
        ctx,
        signal_ctor_val.raw(),
        c"abort",
        0,
        signal_static_abort,
        true,
    )?;
    define_method(
        ctx,
        signal_ctor_val.raw(),
        c"any",
        1,
        signal_static_any,
        true,
    )?;
    publish_class(
        ctx,
        signal_class,
        c"AbortSignal",
        signal_ctor_val,
        signal_proto,
    )?;

    // ---- AbortController ----
    let ctrl_class = register_class(
        rt,
        c"AbortController",
        Some(controller_finalizer),
        Some(controller_gc_mark),
    )?;
    reg_mut().abort_controller_class = ctrl_class;

    let ctrl_proto = new_object(ctx)?;
    define_getset(
        ctx,
        ctrl_proto.raw(),
        c"signal",
        Some(controller_get_signal),
        None,
        true,
    )?;
    define_method(ctx, ctrl_proto.raw(), c"abort", 0, controller_abort, true)?;

    let ctrl_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            controller_ctor as *const c_void,
            c"AbortController".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(
        ctx,
        ctrl_class,
        c"AbortController",
        ctrl_ctor_val,
        ctrl_proto,
    )?;

    Ok(())
}
