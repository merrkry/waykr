#![cfg_attr(target_arch = "wasm32", no_std)]

extern crate alloc;

pub mod url_parser;

#[cfg(target_arch = "wasm32")]
mod blob;
#[cfg(target_arch = "wasm32")]
mod crypto;
#[cfg(target_arch = "wasm32")]
mod encoding;
#[cfg(target_arch = "wasm32")]
mod events;
#[cfg(target_arch = "wasm32")]
mod form_data;
#[cfg(target_arch = "wasm32")]
mod headers;
#[cfg(target_arch = "wasm32")]
mod qjs;
#[cfg(target_arch = "wasm32")]
mod structured_clone;
#[cfg(target_arch = "wasm32")]
mod url;

#[cfg(target_arch = "wasm32")]
mod wasm_runtime {
    use core::alloc::{GlobalAlloc, Layout};
    use core::ffi::{c_char, c_int, c_void};
    use core::ptr;

    use crate::qjs::{
        JSContext, JSRuntime, free, init_live_iter, init_registry, js_free_rt, js_malloc_rt,
        js_realloc_rt, malloc, realloc, reg,
    };

    /// Global allocator routing all Rust extension allocations through QuickJS's
    /// runtime allocator (`js_malloc_rt` / `js_free_rt` / `js_realloc_rt`) so that
    /// every byte allocated by extension objects counts toward `memoryLimit` and
    /// `vm.getAllocatedSize()`.
    struct QjsAllocator;

    // dlmalloc in wasi-libc guarantees at least 8-byte alignment on wasm32.
    const DIRECT_ALIGN: usize = 8;

    unsafe fn raw_alloc(size: usize) -> *mut c_void {
        let rt = reg().runtime;
        let sz = size.max(1);
        if !rt.is_null() {
            unsafe { js_malloc_rt(rt, sz) }
        } else {
            unsafe { malloc(sz) }
        }
    }

    unsafe fn raw_free(ptr: *mut c_void) {
        if ptr.is_null() {
            return;
        }
        let rt = reg().runtime;
        if !rt.is_null() {
            unsafe { js_free_rt(rt, ptr) }
        } else {
            unsafe { free(ptr) }
        }
    }

    unsafe fn raw_realloc(ptr: *mut c_void, new_size: usize) -> *mut c_void {
        let rt = reg().runtime;
        let sz = new_size.max(1);
        if !rt.is_null() {
            unsafe { js_realloc_rt(rt, ptr, sz) }
        } else {
            unsafe { realloc(ptr, sz) }
        }
    }

    unsafe impl GlobalAlloc for QjsAllocator {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            if layout.align() <= DIRECT_ALIGN {
                unsafe { raw_alloc(layout.size()) as *mut u8 }
            } else {
                let header = core::mem::size_of::<usize>();
                let Some(total) = layout
                    .size()
                    .checked_add(layout.align())
                    .and_then(|v| v.checked_add(header))
                else {
                    return ptr::null_mut();
                };
                let raw = unsafe { raw_alloc(total) as usize };
                if raw == 0 {
                    return ptr::null_mut();
                }
                let aligned = (raw + header + layout.align() - 1) & !(layout.align() - 1);
                unsafe { *((aligned - header) as *mut usize) = raw };
                aligned as *mut u8
            }
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            if layout.align() <= DIRECT_ALIGN {
                unsafe { raw_free(ptr as *mut c_void) };
            } else {
                let header = core::mem::size_of::<usize>();
                let raw = unsafe { *((ptr as usize - header) as *const usize) };
                unsafe { raw_free(raw as *mut c_void) };
            }
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            if layout.align() <= DIRECT_ALIGN {
                unsafe { raw_realloc(ptr as *mut c_void, new_size) as *mut u8 }
            } else {
                let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
                    return ptr::null_mut();
                };
                let new_ptr = unsafe { self.alloc(new_layout) };
                if !new_ptr.is_null() {
                    unsafe {
                        ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
                        self.dealloc(ptr, layout);
                    }
                }
                new_ptr
            }
        }
    }

    #[global_allocator]
    static ALLOC: QjsAllocator = QjsAllocator;

    #[panic_handler]
    fn panic(_info: &core::panic::PanicInfo) -> ! {
        core::arch::wasm32::unreachable()
    }

    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn qjs_ext_waykr_web_init(
        ctx: *mut JSContext,
        rt: *mut JSRuntime,
    ) -> c_int {
        let res: crate::qjs::JsResult<()> = (|| {
            init_registry(ctx, rt)?;
            init_live_iter(ctx, rt)?;
            crate::url::init(ctx, rt)?;
            crate::encoding::init(ctx, rt)?;
            crate::headers::init(ctx, rt)?;
            crate::blob::init(ctx, rt)?;
            crate::form_data::init(ctx, rt)?;
            crate::events::init(ctx, rt)?;
            crate::crypto::init(ctx, rt)?;
            crate::structured_clone::init(ctx, rt)?;
            Ok(())
        })();
        match res {
            Ok(()) => 0,
            Err(_) => -1,
        }
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn qjs_ext_waykr_web_versions() -> *const c_char {
        c"waykr-web=0.1.0\nidna=1.1.0\nencoding_rs=0.8.44".as_ptr()
    }
}
