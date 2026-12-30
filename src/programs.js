// The software. The BIOS and the operating system's kernel live in the flash chip; the apps live
// on the SSD as separate files (`.disk name`), listed in a directory (file 0). The shell reads
// the directory, lists the apps, and when you pick one asks the kernel to READ it: the SSD
// copies it into RAM by itself (DMA) while the shell's task sleeps, then the shell jumps to it.
//
// The kernel runs three tasks (the shell and its app, a clock, and idle) and switches between
// them on every interrupt: the chipset's timer, a key, or the SSD finishing. Programs ask the
// kernel for things with syscalls (INT #n): a key, a file by name, reading or writing a file.
// Keys arrive by interrupt into a one-key mailbox; a task waiting for one sleeps, and the idle
// task's WAI puts the CPU to sleep when nobody has anything to do.
//
// Everything here is assembled at page load by src/asm.js.

import { keyTables } from './usb.js';

const BIOS_AND_APPS = String.raw`
; ===== Pretty PC memory map =========================================
VRAM    = $A000          ; GPU video memory: 8 rows of 16 characters
ROW2    = $A010
ROW8    = $A070
KSTAT   = $F000          ; keyboard controller: 1 when a key is waiting
KDATA   = $F001          ; keyboard controller: the raw USB key code (reading takes it)
KMOD    = $F002          ; keyboard controller: modifier bits (Shift, Ctrl) of that key
KCTRL   = $F003          ; keyboard controller: 1 = may interrupt the CPU, 0 = masked
SSDLBA  = $F011          ; SSD: the first logical block (32 bytes each) of a command
SSDDMA  = $F014          ; SSD: write 1 = READ blocks into RAM, 2 = WRITE RAM into blocks
SSDDONE = $F015          ; SSD: 1 if a command finished (reading clears the interrupt)
DMAADL  = $F016          ; SSD: RAM address for the copy, low byte...
DMAADH  = $F017          ; ...and high byte
SSDCNT  = $F018          ; SSD: how many blocks
TCTRL   = $F020          ; chipset timer: write 1 to start it (an interrupt every so often)
TSTAT   = $F021          ; chipset timer: 1 if it fired (reading clears it)
PICREQ  = $F040          ; interrupt controller: requests waiting (bit 0 timer, 1 keys, 2 SSD)
PICMASK = $F041          ; interrupt controller: a 1 bit holds that request back
PICEOI  = $F043          ; interrupt controller: write when a handler is done
CFGDEV  = $F030          ; PCI configuration: which slot (0-3)...
CFGREG  = $F031          ; ...which byte of its configuration space...
CFGDATA = $F032          ; ...and that byte (a Configuration Read or Write packet to the device)
SSDBASE = $F010          ; where the BIOS puts the SSD's registers
F2KEY   = $82            ; what the BIOS key table says F2 and F3 mean
F3KEY   = $83
APP     = $8000          ; apps load here, at the start of RAM
KEYMAP  = $0400          ; key code -> character, no Shift
SHIFTMAP = $0500         ; key code -> character, Shift held
SPINTAB = $0F00          ; the clock's four spinner characters
ESC     = 27
KMEM    = $8300          ; kernel memory starts here: user mode may not touch $8300-$83B9
USTACK  = $83BA          ; ...except task 0's stack, $83BA-$83FF
DIRBUF  = $8300          ; the file system's directory, read from blocks 0-2: 6 entries
DIREND  = $60            ; low byte just past the last entry
; Each directory entry, 16 bytes: type ('A' app, 'D' data), an 11-letter name, the file's first
; block, how many blocks it uses, and its length in bytes (low, high). Apps never write here.
; Three tasks, each with its own stack:
STACK   = $83FF          ; task 0: the shell, and the app it runs
STACK1  = $839F          ; task 1: the clock
STACK2  = $837F          ; task 2: idle
; Syscalls: INT #n jumps through entry n of the table at $0FC0. Interrupts use entries 16-23.
GETKEY  = 0              ; wait for a key: A = its character
POLLKEY = 1              ; A = a key's character, or 0 if none is waiting
OPEN    = 2              ; X = a name: A = its handle (0-3, its place in the directory; $FF if none)
READ    = 3              ; A = handle, X = RAM address: read the file into RAM (sleeps meanwhile)
WRITE   = 4              ; A = handle, X = RAM address, B = length: save RAM as the file
FULL    = 5              ; A = 1: the app has the whole screen; 0: the clock may show
SLEEP   = 6              ; sleep until the next timer tick
MOUNT   = 7              ; read the directory from the disk into the kernel's copy (at boot)
DIRENT  = 8              ; A = handle, X = a 16-byte buffer: copy that directory entry there;
                         ;   A = its type (0 if there is none)
EXIT    = 9              ; the program is done: back to the shell
; The shell's variables, in user RAM (the shell is a user program like any other)
SHBUF   = $82C0          ; one directory entry, copied by DIRENT
mdig    = $82D0          ; the next app number to show
shnd    = $82D1          ; the handle of the entry it is looking at
skey    = $82D2          ; the key pressed
bootmsg = $82D3          ; 1 until the menu has shown the POST result once
; Kernel variables, in RAM below task 0's stack
k_ready = $83A0          ; 1 when the mailbox holds a key
k_code  = $83A1          ; the key's raw USB code
k_mod   = $83A2          ; its modifier bits
cur     = $83A5          ; the task running now: 0, 1, or 2
st0     = $83A6          ; task 0: 0 ready, 1 waiting for a key, 2 waiting for the SSD
st1     = $83A7          ; task 1: 0 ready, 3 asleep until the next timer tick
sp0     = $83A8          ; where each task's stack was when it last stopped (2 bytes each)
sp1     = $83AA
sp2     = $83AC
jiffies = $83AE          ; timer interrupts since the kernel started
spin    = $83AF          ; the clock's spinner position
full    = $83B0          ; 1 while an app has the whole screen
ktmp    = $83B1          ; 3 bytes of scratch for the kernel
switches = $83B4         ; task switches (counts up, wraps at 256)
hnd     = $83B5          ; OPEN: the handle of the entry being compared
dirty   = $83B6          ; 1 while the directory must be written after the file being written
klen    = $83B7          ; WRITE: the length being saved
kills   = $83B8          ; programs killed for breaking the rules
found   = $83B9          ; the BIOS's PCIe scan: bit 0 a graphics card, bit 1 an SSD

; ===== BIOS (runs straight out of the BIOS flash chip) ==============
        .org $0000
reset:  LDS #STACK       ; the CPU read this address from the reset vector
; First, find the PCIe devices and give each its window: until then, the graphics card and the
; SSD answer no address at all.
        CALL pcienum
; Now the screen: video memory powers up full of random junk, so clear it.
        CALL cls
        LDX #b_pci       ; and say what was found
        LDY #VRAM+32
        CALL print
        LDA found
        AND #1
        CMP #0
        JZ  r_nogpu
        LDX #b_gpu
        CALL print
r_nogpu: LDA found
        AND #2
        CMP #0
        JZ  r_nossd
        LDX #b_ssd
        CALL print
r_nossd:
; POST, the power-on self-test: before trusting RAM, make sure it works.
        LDX #b_title
        LDY #VRAM
        CALL print
        LDX #b_test
        LDY #VRAM+16
        CALL print
        CALL post
        CMP #0
        JNZ p_fail
        LDA #1
        STA bootmsg      ; the menu shows the result once
        CALL kinit       ; start the operating system's kernel
        LDA #1
        STA KCTRL        ; let the keyboard interrupt us
        STA TCTRL        ; start the timer: from now on it interrupts every so often
        INT #MOUNT       ; read the disk's directory (task 0 sleeps; the SSD wakes it)
        LDX #menu        ; and run the shell, in user mode, from here on
        JMP ustart

; ----- The shell: task 0, a user program. It lists the apps in the directory and runs the one
; you pick. It asks the kernel for each directory entry (DIRENT): it may not read the kernel's
; copy itself.
crashed: LDX #m_crash    ; the kernel killed the last program and said why on the top line
        LDY #ROW8
        CALL print
        CALL getkey
menu:   LDA #0
        INT #FULL        ; the clock may show in the corner
        CALL cls
        LDX #m_title
        LDY #VRAM
        CALL print
        LDY #VRAM+32     ; list every app: "1  CALCULATOR"
        LDA #'1'
        STA mdig
        LDA #0
        STA shnd
m_ent:  LDA shnd
        LDX #SHBUF
        INT #DIRENT      ; copy entry shnd into SHBUF; A = its type
        CMP #0
        JZ  m_done       ; no more entries
        CMP #'A'
        JNZ m_next       ; not an app
        LDA mdig
        STA [Y]          ; its number...
        ADD #1
        STA mdig
        INY
        INY
        INY
        LDX #SHBUF+1
        LDB #11
        CALL printn      ; ...and its name
        TYAL
        AND #$F0
        ADD #16          ; the start of the next screen row
        TAYL
m_next: LDA shnd
        ADD #1
        STA shnd
        JMP m_ent
m_done: LDX #m_pick
        LDY #ROW8
        CALL print
        LDA bootmsg      ; just booted? show what POST found
        CMP #0
        JZ  choose
        LDA #0
        STA bootmsg
        LDX #b_ok
        LDY #VRAM+96
        CALL print
choose: CALL getkey
        STA skey         ; the key, '1' for the first app
        LDA #'1'         ; find the app with that number
        STA mdig
        LDA #0
        STA shnd
c_ent:  LDA shnd
        LDX #SHBUF
        INT #DIRENT
        CMP #0
        JZ  choose       ; no app has that number
        CMP #'A'
        JNZ c_next
        LDA mdig
        CMP skey
        JZ  c_found
        ADD #1
        STA mdig
c_next: LDA shnd
        ADD #1
        STA shnd
        JMP c_ent
c_found: LDX #m_load
        LDY #ROW8
        CALL print
        LDA #1
        INT #FULL        ; the app gets the whole screen
        LDA shnd         ; read the app's blocks into RAM: the kernel looks them up in the
        LDX #APP         ; directory, and the SSD copies them by itself while we sleep
        INT #READ
run:    JMP APP          ; run the app, now living in RAM

; ----- Library routines the shell and the apps CALL. They run in the program's own task;
; getkey and pollkey ask the kernel with a syscall, because the keyboard belongs to it.
getkey: INT #GETKEY      ; A = a key, or 0 if we were woken with none
        CMP #0
        JZ  getkey
        RET

pollkey: INT #POLLKEY    ; A = a key, or 0 (does not wait)
        RET

quit:   INT #EXIT        ; back to the shell (apps jump here; it never returns)

print:  LDA [X]          ; X = text, Y = screen position
        CMP #0
        JZ  pdone        ; a zero byte ends the text
        STA [Y]          ; put the letter on screen
        INX
        INY
        JMP print
pdone:  RET

printn: LDA [X]          ; X = text, Y = screen position, B = how many letters
        STA [Y]
        INX
        INY
        DEB
        JNZ printn
        RET

cls:    LDY #VRAM        ; blank the whole screen
        LDB #128
clrn:   LDA #' '
clrl:   STA [Y]
        INY
        DEB
        JNZ clrl
        RET

clrrow2: LDY #ROW2       ; blank just the second row
        LDB #16
        JMP clrn

; Enumerate the PCIe slots. For each: read the vendor ID (all 1s: an empty slot), then the class
; code (3: display, 1: storage). Size its BAR0 (write all 1s, read back: the low bits that stay
; 0 give the window's size), give it this board's address for that kind of device, and turn on
; memory decoding (command register bit 1). Sets "found". (A BIOS normally hands out windows
; from a pool of free addresses; this board has one place for each kind of device.)
pcienum: LDA #0
        STA found
        STA ktmp+2       ; the slot being looked at
pe_slot: LDA ktmp+2
        STA CFGDEV
        LDA #0
        STA CFGREG
        LDA CFGDATA      ; vendor ID, low byte
        CMP #$FF
        JZ  pe_next      ; nothing answered: an empty slot
        LDA #$0B
        STA CFGREG
        LDA CFGDATA      ; class code
        CMP #3
        JZ  pe_gpu
        CMP #1
        JZ  pe_ssd
        JMP pe_next      ; something else: leave it switched off
pe_gpu: LDA found
        ADD #1
        STA found
        LDX #VRAM
        JMP pe_bar
pe_ssd: LDA found
        ADD #2
        STA found
        LDX #SSDBASE
pe_bar: LDA #$10         ; size BAR0: all 1s in...
        STA CFGREG
        LDA #$FF
        STA CFGDATA
        LDA #$11
        STA CFGREG
        LDA #$FF
        STA CFGDATA
        LDA #$10
        STA CFGREG
        LDA CFGDATA      ; ...and back: $80 = a 128-byte window, $F0 = 16 bytes
        STX ktmp         ; now the address: low byte...
        LDA ktmp
        STA CFGDATA
        LDA #$11
        STA CFGREG
        LDA ktmp+1       ; ...and high byte
        STA CFGDATA
        LDA #4
        STA CFGREG
        LDA #2
        STA CFGDATA      ; command register: answer memory accesses from now on
pe_next: LDA ktmp+2
        ADD #1
        STA ktmp+2
        CMP #4
        JNZ pe_slot
        RET

; POST memory test. Write $55 (01010101) and then $AA (10101010) into the first byte of every
; DRAM row and read each one back: every data bit is tried as a 1 and as a 0, and every row of
; the DRAM chips is opened. X walks the rows; B holds the pointer's low byte, because the ALU
; can add 32 to B but not to X. Returns A = 0 if every byte came back right.
post:   LDX #APP         ; the start of RAM
p_page: LDB #0
p_row:  TBA
        TAXL             ; X = this page, low byte B
        LDA #$55
        STA [X]
        LDA [X]
        CMP #$55
        JNZ p_bad
        LDA #$AA
        STA [X]
        LDA [X]
        CMP #$AA
        JNZ p_bad
        TBA
        ADD #32          ; the next DRAM row starts 32 bytes on
        TAB
        JNC p_row        ; until the low byte wraps around
        LDA #$FF
        TAXL
        INX              ; $xxFF + 1: the next 256-byte page
        CPX #APP+$400
        JNZ p_page
        LDA #0
        RET
p_bad:  LDA #1
        RET
p_fail: LDX #b_bad       ; RAM is broken: say so and stop, like a real BIOS
        LDY #VRAM+32
        CALL print
        HLT

m_title: .db "PRETTY-OS 2.0", 0
m_pick:  .db "PRESS 1 TO 4", 0
m_crash: .db "PRESS ANY KEY   ", 0
m_load:  .db "LOADING...      ", 0
b_title: .db "PRETTY BIOS 1.0", 0
b_pci:   .db "PCI:", 0
b_gpu:   .db " GPU", 0
b_ssd:   .db " SSD", 0
b_test:  .db "TESTING RAM...", 0
b_ok:    .db "RAM OK: 32 ROWS", 0
b_bad:   .db "RAM ERROR! HALT ", 0

; ===== The kernel ===================================================
; It shares the CPU between three tasks. Each task has its own stack. When an interrupt or a
; syscall arrives, the kernel saves the running task's registers on that task's stack and
; writes down where the stack is; to switch tasks it loads another task's stack pointer and
; pops that task's registers back. The timer interrupts every so often, so no task can keep
; the CPU to itself: that is preemptive multitasking.
        .org $0600

; Set up tasks 1 and 2 as if each had been interrupted just as it started: a saved PC, flags
; with interrupts on, and room for A, B, X, and Y (9 bytes), so the first switch to each one
; "returns" into it.
; (Every kernel variable is set here, after POST: POST writes test patterns into RAM.)
kinit:  LDA #0
        STA k_ready      ; the key mailbox starts empty
        STA cur
        STA st0
        STA st1
        STA dirty
        STA kills
        STA PICMASK      ; the interrupt controller: let every request through
        STA jiffies
        STA spin
        STA full
        STA switches
        LDX #clock
        STX STACK1-1     ; return address: low byte, then high byte at the top
        LDA #4           ; flags: interrupts allowed
        STA STACK1-2
        LDX #STACK1-9
        STX sp1
        LDX #idle
        STX STACK2-1
        LDA #4
        STA STACK2-2
        LDX #STACK2-9
        STX sp2
        RET

; Start task 0 afresh at X, in user mode: an empty stack with a frame as if it had been
; interrupted right at X (flags: interrupts on, user mode), then let the scheduler run it.
; Used at boot, by EXIT, and after a program is killed. (Never returns.)
ustart: LDS #STACK
        STX STACK-1      ; the return address: low byte, then high byte at the top
        LDA #12          ; flags: IE (4) + U (8)
        STA STACK-2
        LDX #STACK-9
        STX sp0
        TXS              ; and keep the kernel's own CALLs below the frame
        LDA #0
        STA st0          ; ready to run
        JMP sched

; A protection fault: a program in user mode touched memory or a device it may not, or tried a
; privileged instruction. The CPU saved its place, its flags, and a fault code, and switched to
; kernel mode. The kernel kills the program: it says why and starts the shell again.
fault:  POP              ; the fault code: 1 memory, 2 a device, 3 an instruction
        CMP #2
        JZ  f_dev
        JNC f_ins
        LDX #f_mem
        JMP f_say
f_dev:  LDX #f_hw
        JMP f_say
f_ins:  LDX #f_priv
f_say:  LDY #VRAM
        CALL print       ; why, on the top line
        LDA kills
        ADD #1
        STA kills
        LDX #crashed     ; the shell waits for a key, then shows the menu
        JMP ustart

f_mem:  .db "KILLED: BAD RAM!", 0
f_hw:   .db "KILLED: HARDWARE", 0
f_priv: .db "KILLED: PRIV. OP", 0

; EXIT: the program is done. Task 0 starts over in the shell.
sys_exit: LDX #menu
        JMP ustart

; Is X a pointer into user RAM ($8000-$82FF)? The kernel may write anywhere, so it checks every
; address a program hands it before using it. Carry set: no. (Changes A.)
uptr:   STX ktmp
        LDA ktmp+1
        CMP #$80
        JC  up_bad       ; below $8000
        CMP #$83
        JNC up_bad       ; $8300 or above: the kernel's
        CLC
        RET
up_bad: LDA #0
        SUB #1           ; 0 - 1 borrows: carry set
        RET

; DIRENT: copy directory entry A (0-5) to the 16 bytes at X. A = its type, 0 if none.
sys_dirent: PHX
        PHY
        CMP #6
        JNC de_none
        PUSH
        CALL uptr
        POP
        JC  de_none      ; a bad pointer: refuse
        CALL entry       ; Y = the entry
        LDA [Y]
        STA ktmp+2       ; its type, to return
        LDB #16
de_l:   LDA [Y]
        STA [X]
        INY
        INX
        DEB
        JNZ de_l
        LDA ktmp+2
        PLY
        PLX
        RTI
de_none: PLY
        PLX
        LDA #0
        RTI

; Write down where the running task's stack is (as it was before this CALL).
ksave:  TSX
        INX
        INX
        LDA cur
        CMP #1
        JZ  ks1
        JC  ks0
        STX sp2
        RET
ks0:    STX sp0
        RET
ks1:    STX sp1
        RET

; Put A in task 0's saved A, so it is what the syscall returns.
setret: LDX sp0
        INX
        INX
        INX
        INX
        INX
        INX
        STA [X]
        RET

; Pick who runs next: the clock if it is awake, task 0 if it is ready, otherwise idle. Then
; switch to that task's stack and pop its registers back: the context switch.
sched:  LDA st1
        CMP #0
        JZ  run1
        LDA st0
        CMP #0
        JZ  run0
        LDA #2
        CALL setcur
        LDX sp2
        JMP resume
run0:   LDA #0
        CALL setcur
        LDX sp0
        JMP resume
run1:   LDA #1
        CALL setcur
        LDX sp1
resume: TXS              ; this task's stack, exactly as it left it
        PLY
        PLX
        PLB
        POP
        RTI              ; and its flags and PC: it carries on as if nothing happened

setcur: CMP cur
        JZ  sc_x
        STA cur
        LDA switches
        ADD #1
        STA switches
sc_x:   RET

; ----- Interrupt handlers. The interrupt controller tells the CPU which device it is, so each
; device has its own handler (vectors 16-18). Each saves the interrupted task, deals with its
; device, tells the controller it is done (end of interrupt), and lets the scheduler pick who
; runs next.
isr_t:  PUSH             ; the timer (vector 16): save A, B, X, and Y
        PHB              ; (the CPU already saved the PC and flags)
        PHX
        PHY
        CALL ksave
        LDA TSTAT        ; answer the timer (reading clears its request)
        LDA jiffies
        ADD #1
        STA jiffies
        LDA #0
        STA st1          ; wake the clock
        JMP eoi

isr_d:  PUSH             ; the SSD finished a command (vector 18)
        PHB
        PHX
        PHY
        CALL ksave
        LDA SSDDONE      ; answer the SSD (reading clears its request)
        LDA dirty        ; a file was just written: now the directory must follow it to disk
        CMP #0
        JZ  d_wake
        LDA #0
        STA dirty
        STA SSDLBA       ; blocks 0 to 2
        LDA #3
        STA SSDCNT
        LDX #DIRBUF
        CALL dmaaddr
        LDA #2
        STA SSDDMA       ; WRITE: task 0 keeps waiting until this one is done too
        JMP eoi
d_wake: LDA #0
        STA st0          ; task 0 was waiting for it
        JMP eoi

isr_k:  PUSH             ; a key (vector 17)
        PHB
        PHX
        PHY
        CALL ksave
        LDA KSTAT        ; is a key really waiting?
        CMP #0
        JZ  eoi
        LDA k_ready      ; is the mailbox still full?
        CMP #0
        JNZ k_mask
        LDA KMOD
        STA k_mod
        LDA KDATA        ; take the key (this answers the keyboard's request)
        STA k_code
        LDA #1
        STA k_ready
        LDA st0
        CMP #1
        JNZ eoi
        LDA #0
        STA st0          ; task 0 was waiting for a key
        JMP eoi
k_mask: LDA #2
        STA PICMASK      ; mailbox full: hold the keyboard's request back until it is emptied
eoi:    STA PICEOI       ; end of interrupt: the controller may pass on the next one
        JMP sched

; Spurious (vector 23): the request went away before the CPU asked. Nothing to do.
isr_sp: RTI

; ----- Syscalls -----------------------------------------------------
; GETKEY: a key from the mailbox, or, if there is none, task 0 waits and another task runs.
sys_getkey: PUSH
        PHB
        PHX
        PHY
        CALL ksave
        CALL takekey     ; A = a character, or 0
        CALL setret
        CMP #0
        JNZ sched
        LDA #1
        STA st0          ; nothing yet: wait for the keyboard
        JMP sched

; POLLKEY: a key's character, or 0. Does not wait. (Changes X.)
sys_pollkey: CALL takekey
        RTI

; Take the key from the mailbox: A = its character (0 if there is none).
takekey: LDA k_ready
        CMP #0
        JZ  tk_x
        LDX #KEYMAP
        LDA k_mod        ; Shift is not a key code: it is a bit in the modifier byte
        AND #$22         ; left or right Shift
        CMP #0
        JZ  tk_raw
        LDX #SHIFTMAP
tk_raw: LDA k_code       ; the raw key code from the USB report
        TAXL             ; X = table + key code
        LDA [X]          ; look up which character that code means
        PUSH
        LDA #0
        STA k_ready      ; the mailbox is empty again...
        STA PICMASK      ; ...so the keyboard's requests may come through again
        POP
tk_x:   RET

; ----- The file system. A file is a run of blocks on the disk; the directory (blocks 0-2,
; kept in RAM at DIRBUF since boot) says where each file starts, how many blocks it uses, and
; how long it is. A handle is a file's place in the directory.

; OPEN: X = a name ending in 0. Looks it up in the directory. A = its handle, or $FF.
; (Changes B, X, and Y.)
sys_open: STX ktmp       ; the name we are looking for
        LDY #DIRBUF+1    ; the first entry's name
        LDA #0
        STA hnd
o_ent:  LDX ktmp
o_ch:   LDA [Y]
        STA ktmp+2
        LDA [X]
        CMP #0
        JZ  o_end        ; the end of the name we want
        CMP ktmp+2
        JNZ o_next
        INX
        INY
        JMP o_ch
o_end:  LDA ktmp+2       ; the entry's name must end here too (padded with spaces)
        CMP #' '
        JNZ o_next
        LDA hnd
        RTI
o_next: LDA hnd          ; on to the next entry's name
        ADD #1
        STA hnd
        TYAL
        AND #$F0
        ADD #17
        TAYL
        CMP #DIREND+1
        JNZ o_ent
        LDA #$FF         ; no such file
        RTI

; Y = the directory entry for handle A. (Changes A and B.)
entry:  LDY #DIRBUF
        TAB
        INB
e_l:    DEB
        JZ  e_x
        TYAL
        ADD #16
        TAYL
        JMP e_l
e_x:    RET

; READ and WRITE: the disk driver. Tell the SSD which blocks and where in RAM, then task 0
; sleeps until the SSD's interrupt says it is done; meanwhile other tasks (or idle) run.
sys_read: PUSH
        CALL uptr        ; the RAM address must be the program's own
        POP
        JC  bad_ptr
        CALL entry
        TYAL
        ADD #12
        TAYL
        LDA [Y]          ; the file's first block...
        STA SSDLBA
        INY
        LDA [Y]          ; ...and how many
        STA SSDCNT
        CALL dmaaddr
        LDA #1           ; 1 = READ: blocks -> RAM
        JMP dmago

; WRITE: B = the length in bytes. The directory entry gets the new length and block count now;
; the directory itself goes to disk right after the file's blocks (see the interrupt handler).
sys_write: PUSH
        CALL uptr        ; the RAM address must be the program's own
        POP
        JC  bad_ptr
        STB klen
        CALL entry
        LDA klen         ; blocks = length / 32, rounded up
        LDB #0
w_cnt:  CMP #0
        JZ  w_upd
        INB
        SUB #32
        JC  w_upd        ; that was the last, partly filled block
        JMP w_cnt
w_upd:  TYAL
        ADD #12
        TAYL
        LDA [Y]          ; the file's first block
        STA SSDLBA
        INY
        TBA
        STA [Y]          ; the directory now says how many blocks...
        STA SSDCNT       ; ...and the SSD writes that many
        INY
        LDA klen
        STA [Y]          ; ...and how long the file is
        INY
        LDA #0
        STA [Y]
        CALL dmaaddr
        LDA #1
        STA dirty        ; the directory changed: write it once the file is done
        LDA #2           ; 2 = WRITE: RAM -> blocks
dmago:  STA SSDDMA       ; the SSD takes it from here, by itself
        PUSH
        PHB
        PHX
        PHY
        CALL ksave
        LDA #2
        STA st0          ; task 0 waits for the SSD
        JMP sched

bad_ptr: LDA #$FF         ; refused: A = $FF
        RTI

; MOUNT: read the directory (blocks 0-2) into the kernel's copy.
sys_mount: LDA #0
        STA SSDLBA
        LDA #3
        STA SSDCNT
        LDX #DIRBUF
        CALL dmaaddr
        LDA #1
        JMP dmago

dmaaddr: STX ktmp        ; the RAM address, low byte then high byte
        LDA ktmp
        STA DMAADL
        LDA ktmp+1
        STA DMAADH
        RET

; FULL: A = 1 while an app owns the whole screen (the clock stays hidden).
sys_full: STA full
        RTI

; SLEEP: the calling task (the clock) sleeps until the next timer tick.
sys_sleep: PUSH
        PHB
        PHX
        PHY
        CALL ksave
        LDA #3
        STA st1
        JMP sched

; ----- Task 1: the clock. Every timer tick it wakes and turns the spinner in the corner.
clock:  INT #SLEEP
        LDA full
        CMP #0
        JNZ clock        ; an app has the whole screen: leave it alone
        LDA spin
        ADD #1
        AND #3
        STA spin
        LDX #SPINTAB
        TAXL
        LDA [X]
        STA VRAM+15      ; the top right corner of the screen
        JMP clock

; ----- Task 2: idle. When nobody has anything to do, sleep until an interrupt.
idle:   WAI
        JMP idle

        .org SPINTAB
        .db '|', '/', '-', 92

; ----- Syscall vectors: INT #n reads its handler's address from entry n.
        .org $0FC0
        .dw sys_getkey, sys_pollkey, sys_open, sys_read, sys_write, sys_full, sys_sleep, sys_mount, sys_dirent, sys_exit
        .dw isr_sp, isr_sp, isr_sp, isr_sp, isr_sp, isr_sp ; 10-15: unused
; Interrupt vectors: the interrupt controller hands the CPU 16 + the request number.
        .dw isr_t, isr_k, isr_d, isr_sp, isr_sp, isr_sp, isr_sp, isr_sp ; 16 timer, 17 keyboard, 18 SSD, 23 spurious

; ----- Vectors: the last 6 bytes of the BIOS chip ---------------------
        .org $0FFA
        .dw fault        ; fault vector: where the CPU goes on a protection fault
        .dw reset        ; reset vector: where the CPU starts at power-on
        .dw isr_sp       ; (old fixed IRQ vector: unused, interrupts go through the table)

; ===== APP 1: CALCULATOR ============================================
        .disk calc
        .org $8000
calc:   CALL cls
        LDX #title
        LDY #VRAM
        CALL print
        LDX #c_hint
        LDY #ROW8
        CALL print
new:    CALL fresh
main:   CALL getkey      ; wait for a key
dispatch:
        CMP #ESC
        JZ  quit         ; MENU key: back to the OS
        CMP #'C'
        JZ  new
        CMP #'='
        JZ  equals
        CMP #13
        JZ  equals       ; Enter works as = too
        CMP #'+'
        JZ  opkey
        CMP #'-'
        JZ  opkey
        CMP #'*'
        JZ  opkey
        CMP #'0'
        JC  main         ; not a digit: ignore it
        CMP #':'
        JNC main
digit:  STA [Y]          ; show the digit
        INY
        SUB #'0'         ; turn the character '7' into the number 7
        STA dig
        LDA num          ; num = num * 10 + digit
        CALL mul10
        JC  error
        ADD dig
        JC  error
        STA num
        JMP main

opkey:  STA [Y]          ; show + - or *
        INY
        STA nextop
        CALL apply       ; finish the math waiting so far
        JC  error
        LDA nextop
        STA op
        JMP main

equals: LDA #'='
        STA [Y]
        INY
        CALL apply
        JC  error
        LDA acc
        CALL printnum    ; show the answer
done:   CALL getkey      ; wait, then start over with that key
        PUSH
        CALL fresh
        POP
        JMP dispatch

error:  LDX #errmsg
        CALL print
        JMP done

fresh:  CALL clrrow2     ; clear row 2 and reset the math
        LDY #ROW2
        LDA #0
        STA acc
        STA num
        LDA #'+'
        STA op
        RET

; acc = acc (op) num. Sets carry if the answer does not fit in 8 bits.
apply:  LDA op
        CMP #'+'
        JZ  doadd
        CMP #'-'
        JZ  dosub
domul:  LDA #0           ; multiply by adding acc to itself num times
        STA res
        LDA num
        CMP #0
        JZ  mdone
        LDB num
mloop:  LDA res
        ADD acc
        JC  aret         ; too big for 8 bits
        STA res
        DEB
        JNZ mloop
mdone:  LDA res
        JMP astore
doadd:  LDA acc
        ADD num
        JC  aret         ; too big for 8 bits
        JMP astore
dosub:  LDA acc
        SUB num
        JC  aret         ; below zero
astore: STA acc
        LDA #0
        STA num
        CLC
aret:   RET

; A = A * 10, as 8n + 2n using only addition. Sets carry on overflow.
mul10:  STA t1
        ADD t1           ; 2n
        JC  m10x
        STA t2
        ADD t2           ; 4n
        JC  m10x
        STA t1
        ADD t1           ; 8n
        JC  m10x
        ADD t2           ; 8n + 2n
m10x:   RET

; Print A (0 to 255) in decimal at Y, without leading zeros.
printnum:
        STA t1
        LDA #0
        STA lz           ; lz = "printed a digit yet?"
        LDA #100
        STA dv
        CALL pdigit      ; hundreds
        LDA #10
        STA dv
        CALL pdigit      ; tens
        LDA #1
        STA lz           ; always print the ones digit
        STA dv
        CALL pdigit      ; ones
        RET

pdigit: LDB #0           ; divide by subtracting: B counts how many times dv fits
        LDA t1
pdl:    CMP dv
        JC  pdd
        SUB dv
        INB
        JMP pdl
pdd:    STA t1           ; keep the remainder for the next digit
        TBA
        CMP #0
        JNZ pout
        LDA lz
        CMP #0
        JZ  pret         ; skip leading zeros
        LDA #0
pout:   ADD #'0'         ; turn the number 7 into the character '7'
        STA [Y]
        INY
        LDA #1
        STA lz
pret:   RET

title:  .db "CALCULATOR", 0
c_hint: .db "MENU KEY = QUIT", 0
errmsg: .db "ERR", 0
acc:    .db 0
num:    .db 0
op:     .db 0
nextop: .db 0
dig:    .db 0
res:    .db 0
t1:     .db 0
t2:     .db 0
dv:     .db 0
lz:     .db 0

; ===== APP 2: SNAKE =================================================
; The screen is the playing field: 16 x 8 cells, numbered 0-127 left to right, top to bottom.
; The snake's body is a ring of cell numbers in RAM; the head is the newest entry.
        .disk snake
        .org $8000
SBODY   = $8190          ; ring buffer of body cells (64 entries), above the code, below the stack
SBODYLO = $90            ; its low byte: entry i lives at $81xx where xx = $90 + i
SPEED   = 40             ; how long to wait between moves (bigger = slower)
snake:  CALL cls
        LDA #52          ; start in the middle of row 4, heading right
        STA SBODY
        LDA #53
        STA SBODY+1
        LDA #54
        STA SBODY+2
        LDA #0
        STA s_tail
        STA s_score
        LDA #2
        STA s_head
        LDA #1
        STA s_delta
        STA s_mdelta
        LDA #'6'
        STA s_dir
        LDY #VRAM
        LDA #52
        TAYL
        LDA #'o'
        STA [Y]
        LDA #53
        TAYL
        LDA #'o'
        STA [Y]
        LDA #54
        TAYL
        LDA #'@'
        STA [Y]
        CALL s_food

s_loop: LDA #SPEED       ; wait a while between moves...
        STA s_wait
s_wait1: CALL pollkey    ; ...checking the keyboard as we wait
        CMP #0
        JZ  s_nokey
        CALL s_steer
s_nokey: LDA s_wait
        SUB #1
        STA s_wait
        JNZ s_wait1

s_move: LDA s_delta      ; remember the direction we actually moved
        STA s_mdelta
        LDX #SBODY       ; where is the head now?
        LDA s_head
        ADD #SBODYLO
        TAXL
        LDA [X]
        STA s_old
        ADD s_delta      ; step: +1 right, +255 left, +16 down, +240 up (it wraps)
        STA s_new
        LDA s_dir        ; walls: did that step fall off an edge?
        CMP #'6'
        JNZ s_ck4
        LDA s_new
        AND #15          ; column number
        CMP #0
        JZ  s_dead       ; wrapped from column 15 to column 0
        JMP s_peek
s_ck4:  CMP #'4'
        JNZ s_ckv
        LDA s_new
        AND #15
        CMP #15
        JZ  s_dead       ; wrapped from column 0 to column 15
        JMP s_peek
s_ckv:  LDA s_new        ; up or down: off the top or bottom of the screen?
        CMP #128
        JNC s_dead

s_peek: LDA s_new        ; ask the GPU what is on screen at the new spot
        LDY #VRAM
        TAYL
        LDA [Y]
        CMP #'*'
        JZ  s_eat
        CMP #' '
        JNZ s_dead       ; ran into ourselves
        LDX #SBODY       ; nothing eaten: the tail end moves up
        LDA s_tail
        ADD #SBODYLO
        TAXL
        LDA [X]
        TAYL
        LDA #' '
        STA [Y]          ; erase the old tail from the screen
        LDA s_tail
        ADD #1
        AND #63
        STA s_tail
        JMP s_grow
s_eat:  LDA s_score
        ADD #1
        STA s_score
        CALL s_food

s_grow: LDA s_old        ; the old head becomes body
        LDY #VRAM
        TAYL
        LDA #'o'
        STA [Y]
        LDA s_head       ; add the new head to the ring
        ADD #1
        AND #63
        STA s_head
        LDX #SBODY
        ADD #SBODYLO
        TAXL
        LDA s_new
        STA [X]
        TAYL             ; and draw it
        LDA #'@'
        STA [Y]
        JMP s_loop

; Put food on a random empty cell. "Random" = keep adding 37 and wrapping.
s_food: LDA s_seed
        ADD #37
        AND #127
        STA s_seed
        LDY #VRAM
        TAYL
        LDA [Y]
        CMP #' '
        JNZ s_food
        LDA #'*'
        STA [Y]
        RET

; A = a key. Arrows and the number pad steer: 8 up, 2 down, 4 left, 6 right.
s_steer: CMP #ESC
        JZ  quit         ; MENU key: back to the OS
        CMP #'6'
        JNZ s_st4
        LDB #1
        JMP s_set
s_st4:  CMP #'4'
        JNZ s_st8
        LDB #255
        JMP s_set
s_st8:  CMP #'8'
        JNZ s_st2
        LDB #240
        JMP s_set
s_st2:  CMP #'2'
        JNZ s_sx
        LDB #16
s_set:  STA s_key
        TBA
        ADD s_mdelta     ; turning straight back into ourselves? ignore it
        CMP #0
        JZ  s_sx
        STB s_delta
        LDA s_key
        STA s_dir
s_sx:   RET

s_dead: LDX #s_over
        LDY #ROW8
        CALL print
        CALL getkey      ; any key to play again
        CMP #ESC
        JZ  quit
        JMP snake

s_over: .db "GAME OVER! KEY", 0
s_head: .db 0
s_tail: .db 0
s_delta: .db 0
s_mdelta: .db 0
s_dir:  .db 0
s_old:  .db 0
s_new:  .db 0
s_wait: .db 0
s_key:  .db 0
s_score: .db 0
s_seed: .db 11

; ===== APP 3: TYPEWRITER ============================================
; F2 saves rows 2-8 of the screen to the SSD's note file; F3 loads them back. The note lives in
; flash, so it survives the power going off; RAM and the screen do not.
        .disk type
        .org $8000
T_BUF   = $8200          ; save buffer: byte 0 = cursor position, then 112 characters
type:   CALL cls
        LDX #t_title
        LDY #VRAM
        CALL print
        LDY #ROW2
t_loop: LDA #'_'
        STA [Y]          ; the cursor
        CALL getkey
        CMP #ESC
        JZ  quit
        CMP #F2KEY
        JZ  t_save
        CMP #F3KEY
        JZ  t_load
        CMP #13
        JZ  t_enter
        CMP #8
        JZ  t_back
        STA [Y]          ; the letter goes where the cursor was
        INY
t_wrap: TYAL             ; past the bottom of the screen? back to row 2
        CMP #128
        JC  t_loop
        LDA #16
        TAYL
        JMP t_loop
t_enter: LDA #' '
        STA [Y]          ; erase the cursor
        TYAL
        AND #$F0         ; back to the start of this row...
        ADD #16          ; ...and down one
        TAYL
        JMP t_wrap
t_back: LDA #' '
        STA [Y]
        TYAL
        CMP #17          ; do not back up into the title row
        JC  t_loop
        SUB #1
        TAYL
        JMP t_loop

; F2: save. Copy the screen into RAM (each character is a PCIe read from the GPU), then ask the
; SSD to copy that RAM into flash by itself.
t_save: LDA #' '
        STA [Y]          ; no cursor in the saved text
        TYAL
        STA t_cur
        STA T_BUF        ; byte 0: where the cursor was
        LDX #ROW2
        LDY #T_BUF+1
t_s1:   LDA [X]          ; read a character off the screen...
        STA [Y]          ; ...into the buffer in RAM
        INX
        INY
        CPX #VRAM+128
        JNZ t_s1
        LDX #t_saving
        LDY #VRAM
        CALL print
t_sdma: LDX #t_note      ; which file is called NOTE? (the kernel looks in the directory)
        INT #OPEN
        LDX #T_BUF       ; the buffer at $8200...
        LDB #113         ; ...113 bytes of it
        INT #WRITE       ; the kernel hands it to the SSD, and we sleep until the SSD is done
        LDX #t_saved
        LDY #VRAM
        CALL print
        JMP t_home

; F3: load. Ask the SSD to copy the note into RAM, then put it on screen.
t_load: LDA #' '
        STA [Y]
        TYAL
        STA t_cur
        LDA #$FF         ; erased flash reads $FF, so this means "nothing saved"
        STA T_BUF
        LDX #t_loading
        LDY #VRAM
        CALL print
        LDX #t_note      ; find the note by name...
        INT #OPEN
        LDX #T_BUF       ; ...and copy it into the buffer (flash -> RAM, by the SSD itself)
        INT #READ
        LDA T_BUF
        CMP #$FF
        JZ  t_none
        STA t_cur        ; the saved cursor position
        LDX #T_BUF+1
        LDY #ROW2
t_l1:   LDA [X]          ; from the buffer in RAM...
        STA [Y]          ; ...onto the screen
        INX
        INY
        CPX #T_BUF+113
        JNZ t_l1
        LDX #t_loaded
        LDY #VRAM
        CALL print
        JMP t_home
t_none: LDX #t_nofile
        LDY #VRAM
        CALL print
t_home: LDY #VRAM        ; put the cursor back
        LDA t_cur
        TAYL
        JMP t_loop

t_title:   .db "F2 SAVE  F3 LOAD", 0
t_saving:  .db "SAVING TO SSD...", 0
t_saved:   .db "SAVED IN FLASH! ", 0
t_loading: .db "LOADING FROM SSD", 0
t_loaded:  .db "LOADED FROM SSD!", 0
t_nofile:  .db "NOTHING SAVED.  ", 0
t_cur:     .db 16
t_note:    .db "NOTE", 0

; ===== APP 4: ROGUE =================================================
; A badly behaved program, to watch the memory protection work. Each key tries something a
; program in user mode is not allowed to do; the CPU refuses, raises a protection fault, and the
; kernel kills it.
        .disk rogue
        .org $8000
rogue:  CALL cls
        LDX #r_title
        LDY #VRAM
        CALL print
        LDX #r_1
        LDY #VRAM+32
        CALL print
        LDX #r_2
        LDY #VRAM+48
        CALL print
        LDX #r_3
        LDY #VRAM+64
        CALL print
        LDX #r_hint
        LDY #ROW8
        CALL print
r_loop: CALL getkey
        CMP #ESC
        JZ  quit
        CMP #'1'
        JZ  r_kbd
        CMP #'2'
        JZ  r_kern
        CMP #'3'
        JZ  r_di
        JMP r_loop
r_kbd:  LDA KDATA        ; take the key straight from the keyboard controller
        JMP r_loop
r_kern: LDA #0
        STA cur          ; scribble on the kernel's own variables
        JMP r_loop
r_di:   DI               ; turn interrupts off: then nobody could ever take the CPU back
        JMP r_loop

r_title: .db "ROGUE: TRY IT", 0
r_1:     .db "1 READ KEYBOARD", 0
r_2:     .db "2 WRITE KERNEL", 0
r_3:     .db "3 INTERRUPTS OFF", 0
r_hint:  .db "MENU KEY = QUIT", 0
`;

// The BIOS key tables, generated from usb.js so the keyboard and the BIOS always agree.
function tableSource(org, name, bytes) {
  const rows = [];
  for (let i = 0; i < 256; i += 16) rows.push(`        .db ${bytes.slice(i, i + 16).join(', ')}`);
  return `\n; ----- ${name}: USB key code -> character (0 = no character) -----\n        .disk rom\n        .org ${org}\n${rows.join('\n')}\n`;
}

const { plain, shifted } = keyTables();
export const SOURCE = BIOS_AND_APPS + tableSource('$0400', 'KEYMAP', plain) + tableSource('$0500', 'SHIFTMAP', shifted);

// The apps on the SSD, in the order the directory lists them, with the names the directory gives
// them. After them comes the Typewriter's note.
export const DISK_FILES = ['calc', 'snake', 'type', 'rogue'];
export const FILE_NAMES = { calc: 'CALCULATOR', snake: 'SNAKE', type: 'TYPEWRITER', rogue: 'ROGUE', note: 'NOTE' };
