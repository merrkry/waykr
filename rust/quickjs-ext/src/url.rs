//! QuickJS bindings for WHATWG `URL` and `URLSearchParams`.

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use core::ffi::{c_int, c_void};
use core::ptr;

use crate::qjs::*;
use crate::url_parser::{UrlRecord, parse_urlencoded, serialize_urlencoded, sort_search_params};

pub struct UrlData {
    pub record: UrlRecord,
    pub params_obj: JSValue,
}

pub struct SearchParamsData {
    pub list: Vec<(String, String)>,
    pub owner_url: JSValue,
}

unsafe extern "C" fn url_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let ptr = unsafe { JS_GetOpaque(val, reg().url_class) } as *mut UrlData;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let boxed = Box::from_raw(ptr);
            JS_FreeValueRT(rt, boxed.params_obj);
        }
    }
}

unsafe extern "C" fn url_gc_mark(rt: *mut JSRuntime, val: JSValue, mark_func: *mut JSMarkFunc) {
    let ptr = unsafe { JS_GetOpaque(val, reg().url_class) } as *const UrlData;
    if !ptr.is_null() {
        unsafe { JS_MarkValue(rt, (*ptr).params_obj, mark_func) };
    }
}

unsafe extern "C" fn search_params_finalizer(rt: *mut JSRuntime, val: JSValue) {
    let ptr = unsafe { JS_GetOpaque(val, reg().search_params_class) } as *mut SearchParamsData;
    if !ptr.is_null() {
        unsafe {
            JS_SetOpaque(val, ptr::null_mut());
            let boxed = Box::from_raw(ptr);
            JS_FreeValueRT(rt, boxed.owner_url);
        }
    }
}

unsafe extern "C" fn search_params_gc_mark(
    rt: *mut JSRuntime,
    val: JSValue,
    mark_func: *mut JSMarkFunc,
) {
    let ptr = unsafe { JS_GetOpaque(val, reg().search_params_class) } as *const SearchParamsData;
    if !ptr.is_null() {
        unsafe { JS_MarkValue(rt, (*ptr).owner_url, mark_func) };
    }
}

fn sync_url_from_params(sp: &SearchParamsData) {
    if sp.owner_url.is_object()
        && let Some(url) = try_get_opaque_mut::<UrlData>(sp.owner_url, reg().url_class)
    {
        url.record
            .set_serialized_query(serialize_urlencoded(&sp.list));
    }
}

fn sync_params_from_url(url: &UrlData) {
    if url.params_obj.is_object()
        && let Some(sp) =
            try_get_opaque_mut::<SearchParamsData>(url.params_obj, reg().search_params_class)
    {
        sp.list = match &url.record.query {
            Some(q) => parse_urlencoded(q),
            None => Vec::new(),
        };
    }
}

fn parse_url_args(
    ctx: *mut JSContext,
    argc: c_int,
    argv: *const JSValue,
) -> JsResult<Option<UrlRecord>> {
    if argc < 1 {
        return Err(throw_type_error(ctx, c"URL requires at least 1 argument"));
    }
    let input = to_usv_string(ctx, unsafe { *argv })?;
    let base = if argc >= 2 && !unsafe { *argv.add(1) }.is_undefined() {
        Some(to_usv_string(ctx, unsafe { *argv.add(1) })?)
    } else {
        None
    };
    Ok(UrlRecord::parse_with_base_str(&input, base.as_deref()).ok())
}

unsafe extern "C" fn url_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"URL constructor cannot be invoked without 'new'",
            ));
        }
        let Some(record) = parse_url_args(ctx, argc, argv)? else {
            return Err(throw_type_error(ctx, c"Invalid URL"));
        };
        construct_object(
            ctx,
            new_target,
            reg().url_class,
            UrlData {
                record,
                params_obj: JSValue::UNDEFINED,
            },
        )
    })())
}

unsafe extern "C" fn url_static_parse(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| match parse_url_args(ctx, argc, argv)? {
        Some(record) => construct_object(
            ctx,
            JSValue::UNDEFINED,
            reg().url_class,
            UrlData {
                record,
                params_obj: JSValue::UNDEFINED,
            },
        ),
        None => Ok(JsVal::null(ctx)),
    })())
}

unsafe extern "C" fn url_static_can_parse(
    ctx: *mut JSContext,
    _this: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        Ok(JsVal::bool(ctx, parse_url_args(ctx, argc, argv)?.is_some()))
    })())
}

const FIELD_HREF: c_int = 0;
const FIELD_ORIGIN: c_int = 1;
const FIELD_PROTOCOL: c_int = 2;
const FIELD_USERNAME: c_int = 3;
const FIELD_PASSWORD: c_int = 4;
const FIELD_HOST: c_int = 5;
const FIELD_HOSTNAME: c_int = 6;
const FIELD_PORT: c_int = 7;
const FIELD_PATHNAME: c_int = 8;
const FIELD_SEARCH: c_int = 9;
const FIELD_HASH: c_int = 10;

unsafe extern "C" fn url_field_get(
    ctx: *mut JSContext,
    this_val: JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let u = get_opaque_ref::<UrlData>(ctx, this_val, reg().url_class)?;
        let s = match magic {
            FIELD_HREF => u.record.href(),
            FIELD_ORIGIN => u.record.origin(),
            FIELD_PROTOCOL => u.record.protocol(),
            FIELD_USERNAME => return new_string(ctx, u.record.username()),
            FIELD_PASSWORD => return new_string(ctx, u.record.password()),
            FIELD_HOST => u.record.host(),
            FIELD_HOSTNAME => u.record.hostname(),
            FIELD_PORT => u.record.port(),
            FIELD_PATHNAME => u.record.pathname(),
            FIELD_SEARCH => u.record.search(),
            FIELD_HASH => u.record.hash(),
            _ => String::new(),
        };
        new_string(ctx, &s)
    })())
}

unsafe extern "C" fn url_field_set(
    ctx: *mut JSContext,
    this_val: JSValue,
    val: JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let u = get_opaque_mut::<UrlData>(ctx, this_val, reg().url_class)?;
        let s = to_usv_string(ctx, val)?;
        match magic {
            FIELD_HREF => {
                if u.record.set_href(&s).is_err() {
                    return Err(throw_type_error(ctx, c"Invalid URL"));
                }
                sync_params_from_url(u);
            }
            FIELD_PROTOCOL => u.record.set_protocol(&s),
            FIELD_USERNAME => u.record.set_username(&s),
            FIELD_PASSWORD => u.record.set_password(&s),
            FIELD_HOST => u.record.set_host(&s),
            FIELD_HOSTNAME => u.record.set_hostname(&s),
            FIELD_PORT => u.record.set_port(&s),
            FIELD_PATHNAME => u.record.set_pathname(&s),
            FIELD_SEARCH => {
                u.record.set_search(&s);
                sync_params_from_url(u);
            }
            FIELD_HASH => u.record.set_hash(&s),
            _ => {}
        }
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn url_get_search_params(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let u = get_opaque_mut::<UrlData>(ctx, this_val, reg().url_class)?;
        if u.params_obj.is_object() {
            return Ok(JsVal::dup(ctx, u.params_obj));
        }
        let list = match &u.record.query {
            Some(q) => parse_urlencoded(q),
            None => Vec::new(),
        };
        let sp = construct_object(
            ctx,
            JSValue::UNDEFINED,
            reg().search_params_class,
            SearchParamsData {
                list,
                owner_url: unsafe { JS_DupValue(ctx, this_val) },
            },
        )?;
        u.params_obj = unsafe { JS_DupValue(ctx, sp.raw()) };
        Ok(sp)
    })())
}

unsafe extern "C" fn url_to_string(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    unsafe { url_field_get(ctx, this_val, FIELD_HREF) }
}

// ---- URLSearchParams ----

fn parse_search_params_init(ctx: *mut JSContext, init: JSValue) -> JsResult<Vec<(String, String)>> {
    if init.is_undefined() {
        return Ok(Vec::new());
    }
    if init.is_null() || !init.is_object() {
        let s = to_usv_string(ctx, init)?;
        let trimmed = s.strip_prefix('?').unwrap_or(&s);
        return Ok(parse_urlencoded(trimmed));
    }
    if has_iterator_method(ctx, init)? {
        let mut pairs = Vec::new();
        for_each_iterable(ctx, init, |item| {
            if !item.raw().is_object() {
                return Err(throw_type_error(
                    ctx,
                    c"URLSearchParams tuple must be an iterable of length 2",
                ));
            }
            let mut elems = Vec::with_capacity(2);
            for_each_iterable(ctx, item.raw(), |elem| {
                if elems.len() >= 2 {
                    return Err(throw_type_error(
                        ctx,
                        c"URLSearchParams tuple must contain exactly 2 items",
                    ));
                }
                elems.push(to_usv_string(ctx, elem.raw())?);
                Ok(())
            })?;
            if elems.len() != 2 {
                return Err(throw_type_error(
                    ctx,
                    c"URLSearchParams tuple must contain exactly 2 items",
                ));
            }
            let val = elems.pop().unwrap();
            let key = elems.pop().unwrap();
            pairs.push((key, val));
            Ok(())
        })?;
        return Ok(pairs);
    }

    // WebIDL record<USVString, USVString>: later key with identical USVString overwrites earlier.
    let mut pairs: Vec<(String, String)> = Vec::new();
    for_each_own_enumerable(ctx, init, |key_val, val_val| {
        let k = to_usv_string(ctx, key_val.raw())?;
        let v = to_usv_string(ctx, val_val.raw())?;
        if let Some(existing) = pairs.iter_mut().find(|(ek, _)| ek == &k) {
            existing.1 = v;
        } else {
            pairs.push((k, v));
        }
        Ok(())
    })?;
    Ok(pairs)
}

unsafe extern "C" fn search_params_ctor(
    ctx: *mut JSContext,
    new_target: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        if new_target.is_undefined() {
            return Err(throw_type_error(
                ctx,
                c"URLSearchParams constructor cannot be invoked without 'new'",
            ));
        }
        let list = if argc >= 1 {
            parse_search_params_init(ctx, unsafe { *argv })?
        } else {
            Vec::new()
        };
        construct_object(
            ctx,
            new_target,
            reg().search_params_class,
            SearchParamsData {
                list,
                owner_url: JSValue::UNDEFINED,
            },
        )
    })())
}

unsafe extern "C" fn sp_get_size(ctx: *mut JSContext, this_val: JSValue) -> JSValue {
    ret((|| {
        let sp = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        JsVal::from_raw(ctx, JSValue::from_usize(sp.list.len()))
    })())
}

unsafe extern "C" fn sp_append(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_mut::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"append requires 2 arguments"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let value = to_usv_string(ctx, unsafe { *argv.add(1) })?;
        sp.list.push((name, value));
        sync_url_from_params(sp);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn sp_delete(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_mut::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 1 {
            return Err(throw_type_error(
                ctx,
                c"delete requires at least 1 argument",
            ));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let value = if argc >= 2 && !unsafe { *argv.add(1) }.is_undefined() {
            Some(to_usv_string(ctx, unsafe { *argv.add(1) })?)
        } else {
            None
        };
        sp.list.retain(|(k, v)| match &value {
            Some(target) => k != &name || v != target,
            None => k != &name,
        });
        sync_url_from_params(sp);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn sp_get(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"get requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        match sp.list.iter().find(|(k, _)| k == &name) {
            Some((_, v)) => new_string(ctx, v),
            None => Ok(JsVal::null(ctx)),
        }
    })())
}

unsafe extern "C" fn sp_get_all(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"getAll requires 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let arr = new_array(ctx)?;
        let mut idx = 0u32;
        for (k, v) in &sp.list {
            if k == &name {
                let sv = new_string(ctx, v)?;
                check_int(unsafe {
                    JS_DefinePropertyValueUint32(ctx, arr.raw(), idx, sv.into_raw(), JS_PROP_C_W_E)
                })?;
                idx += 1;
            }
        }
        Ok(arr)
    })())
}

unsafe extern "C" fn sp_has(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 1 {
            return Err(throw_type_error(ctx, c"has requires at least 1 argument"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let value = if argc >= 2 && !unsafe { *argv.add(1) }.is_undefined() {
            Some(to_usv_string(ctx, unsafe { *argv.add(1) })?)
        } else {
            None
        };
        let found = sp.list.iter().any(|(k, v)| match &value {
            Some(target) => k == &name && v == target,
            None => k == &name,
        });
        Ok(JsVal::bool(ctx, found))
    })())
}

unsafe extern "C" fn sp_set(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_mut::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        if argc < 2 {
            return Err(throw_type_error(ctx, c"set requires 2 arguments"));
        }
        let name = to_usv_string(ctx, unsafe { *argv })?;
        let value = to_usv_string(ctx, unsafe { *argv.add(1) })?;
        let mut found = false;
        sp.list.retain_mut(|(k, v)| {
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
            sp.list.push((name, value));
        }
        sync_url_from_params(sp);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn sp_sort(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_mut::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        sort_search_params(&mut sp.list);
        sync_url_from_params(sp);
        Ok(JsVal::undefined(ctx))
    })())
}

unsafe extern "C" fn sp_to_string(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let sp = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        new_string(ctx, &serialize_urlencoded(&sp.list))
    })())
}

unsafe extern "C" fn sp_iter(
    ctx: *mut JSContext,
    this_val: JSValue,
    _argc: c_int,
    _argv: *const JSValue,
    magic: c_int,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
        let kind = match magic {
            0 => IterKind::Entries,
            1 => IterKind::Keys,
            _ => IterKind::Values,
        };
        new_live_iter(ctx, IterSource::SearchParams, kind, this_val)
    })())
}

pub fn iter_next_item(
    ctx: *mut JSContext,
    target: JSValue,
    index: usize,
    kind: IterKind,
) -> JsResult<Option<JsVal>> {
    let sp = get_opaque_ref::<SearchParamsData>(ctx, target, reg().search_params_class)?;
    let Some((k, v)) = sp.list.get(index) else {
        return Ok(None);
    };
    let val = match kind {
        IterKind::Keys => new_string(ctx, k)?,
        IterKind::Values => new_string(ctx, v)?,
        IterKind::Entries => {
            let pair = new_array(ctx)?;
            let ks = new_string(ctx, k)?;
            let vs = new_string(ctx, v)?;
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

unsafe extern "C" fn sp_for_each(
    ctx: *mut JSContext,
    this_val: JSValue,
    argc: c_int,
    argv: *const JSValue,
) -> JSValue {
    ret((|| {
        let _ = get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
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
            // Re-borrow each step because callback may mutate the list live!
            let pair = {
                let sp =
                    get_opaque_ref::<SearchParamsData>(ctx, this_val, reg().search_params_class)?;
                sp.list.get(idx).cloned()
            };
            let Some((k, v)) = pair else {
                break;
            };
            let js_v = new_string(ctx, &v)?;
            let js_k = new_string(ctx, &k)?;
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
    // ---- URL ----
    let url_class = register_class(rt, c"URL", Some(url_finalizer), Some(url_gc_mark))?;
    reg_mut().url_class = url_class;

    let url_proto = new_object(ctx)?;
    let rw_fields = [
        (c"href", FIELD_HREF),
        (c"protocol", FIELD_PROTOCOL),
        (c"username", FIELD_USERNAME),
        (c"password", FIELD_PASSWORD),
        (c"host", FIELD_HOST),
        (c"hostname", FIELD_HOSTNAME),
        (c"port", FIELD_PORT),
        (c"pathname", FIELD_PATHNAME),
        (c"search", FIELD_SEARCH),
        (c"hash", FIELD_HASH),
    ];
    for (name, magic) in rw_fields {
        define_getset_magic(
            ctx,
            url_proto.raw(),
            name,
            Some(url_field_get),
            Some(url_field_set),
            magic,
            true,
        )?;
    }
    define_getset_magic(
        ctx,
        url_proto.raw(),
        c"origin",
        Some(url_field_get),
        None,
        FIELD_ORIGIN,
        true,
    )?;
    define_getset(
        ctx,
        url_proto.raw(),
        c"searchParams",
        Some(url_get_search_params),
        None,
        true,
    )?;
    define_method(ctx, url_proto.raw(), c"toString", 0, url_to_string, true)?;
    define_method(ctx, url_proto.raw(), c"toJSON", 0, url_to_string, true)?;

    let url_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            url_ctor as *const c_void,
            c"URL".as_ptr(),
            1,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    define_method(ctx, url_ctor_val.raw(), c"parse", 1, url_static_parse, true)?;
    define_method(
        ctx,
        url_ctor_val.raw(),
        c"canParse",
        1,
        url_static_can_parse,
        true,
    )?;
    publish_class(ctx, url_class, c"URL", url_ctor_val, url_proto)?;

    // ---- URLSearchParams ----
    let sp_class = register_class(
        rt,
        c"URLSearchParams",
        Some(search_params_finalizer),
        Some(search_params_gc_mark),
    )?;
    reg_mut().search_params_class = sp_class;

    let sp_proto = new_object(ctx)?;
    define_getset(ctx, sp_proto.raw(), c"size", Some(sp_get_size), None, true)?;
    define_method(ctx, sp_proto.raw(), c"append", 2, sp_append, true)?;
    define_method(ctx, sp_proto.raw(), c"delete", 1, sp_delete, true)?;
    define_method(ctx, sp_proto.raw(), c"get", 1, sp_get, true)?;
    define_method(ctx, sp_proto.raw(), c"getAll", 1, sp_get_all, true)?;
    define_method(ctx, sp_proto.raw(), c"has", 1, sp_has, true)?;
    define_method(ctx, sp_proto.raw(), c"set", 2, sp_set, true)?;
    define_method(ctx, sp_proto.raw(), c"sort", 0, sp_sort, true)?;
    define_method(ctx, sp_proto.raw(), c"toString", 0, sp_to_string, true)?;
    define_method_magic(ctx, sp_proto.raw(), c"entries", 0, sp_iter, 0, true)?;
    define_method_magic(ctx, sp_proto.raw(), c"keys", 0, sp_iter, 1, true)?;
    define_method_magic(ctx, sp_proto.raw(), c"values", 0, sp_iter, 2, true)?;
    define_method(ctx, sp_proto.raw(), c"forEach", 1, sp_for_each, true)?;
    let entries_fn = get_prop_str(ctx, sp_proto.raw(), c"entries")?;
    define_symbol_iterator(ctx, sp_proto.raw(), entries_fn)?;

    let sp_ctor_val = JsVal::from_raw(ctx, unsafe {
        JS_NewCFunction2(
            ctx,
            search_params_ctor as *const c_void,
            c"URLSearchParams".as_ptr(),
            0,
            JS_CFUNC_constructor,
            0,
        )
    })?;
    publish_class(ctx, sp_class, c"URLSearchParams", sp_ctor_val, sp_proto)?;

    Ok(())
}
