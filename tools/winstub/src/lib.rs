#[no_mangle]
pub static mut __mingw_oldexcpt_handler: *mut core::ffi::c_void = core::ptr::null_mut();

#[no_mangle]
pub extern "C" fn _gnu_exception_handler(_p: *mut core::ffi::c_void) -> i32 {
    0
}

// i686 的 MSYS2 crt 里没有 libgcc，___chkstk_ms（栈探测）由这里补。
// 汇编取自 GCC cygwin.S 的 32 位实现，只按页触碰栈，不改可见状态。
#[cfg(target_arch = "x86")]
core::arch::global_asm!(r#"
    .att_syntax prefix
    .text
    .globl ___chkstk_ms
___chkstk_ms:
    pushl %ecx
    pushl %eax
    xorl %ecx, %ecx
    leal 12(%esp), %eax
1:
    cmpl $0x1000, %eax
    jbe 2f
    subl $0x1000, %eax
    orl $0, (%eax)
    jmp 1b
2:
    subl %eax, %esp
    orl $0, (%esp)
    movl 12(%esp), %eax
    movl 8(%esp), %ecx
    addl $16, %esp
    ret
"#);
