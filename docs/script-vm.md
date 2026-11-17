---
title: "Elan script VM"
---
# Elan script VM

Status: implemented. Module: `engine/scriptvm` (`whale_scriptvm`, links only
`whale_core`). CLI: `tools/scriptvm` (binary `whale_scriptvm`). Tests:
`tests/unit/scriptvm/test_scriptvm.cpp` (`--filter elan`).

Elan is the small typed language used by the first script pillar. It is not a
general-purpose replacement for the managed gameplay host in
`engine/scripting`; it is a deterministic, graphics-independent slice for rules
and behaviours: functions, locals, `if`/`else`, `while`, `return`, typed
expressions, host calls, versioned bytecode and hot reload.

The pipeline is:

```
source -> lexer (spans) -> recursive-descent/Pratt parser -> type checker
       -> bytecode emitter -> verify -> .whalebc / VM
```

This slice deliberately has no arrays, structs, `for`, `break`/`continue`,
globals, closures, string concatenation or user-defined host types. Those are
separate language features, not hidden behaviour of this VM.

## Grammar

```ebnf
module      = { function } EOF ;
function    = "fn" IDENT "(" [ parameter { "," parameter } ] ")"
              [ "->" type ] block ;
parameter   = IDENT ":" type ;
type        = "i32" | "f32" | "bool" | "string" | "unit" ;

block       = "{" { statement } "}" ;
statement   = "let" IDENT ":" type "=" expression ";"
            | IDENT "=" expression ";"
            | "if" "(" expression ")" block [ "else" ( block | if-statement ) ]
            | "while" "(" expression ")" block
            | "return" [ expression ] ";"
            | expression ";"
            | block ;

expression  = binary ;
binary      = unary { binop binary } ;          // precedence climbing
unary       = ( "-" | "!" ) unary | primary ;
primary     = INT | FLOAT | STRING | "true" | "false" | "nan" | "inf"
            | IDENT
            | IDENT "(" [ expression { "," expression } ] ")"
            | "(" expression ")"
            | "(" ")" ;                          // unit literal
```

Precedence, highest to lowest:

| Level | Operators | Associativity |
|---|---|---|
| 7 | unary `-`, `!` | right |
| 6 | `*` `/` `%` | left |
| 5 | `+` `-` | left |
| 4 | `<` `<=` `>` `>=` | left |
| 3 | `==` `!=` | left |
| 2 | `&&` | left |
| 1 | `\|\|` | left |

`&&` and `||` short-circuit. Comments are `// ...` and non-nested
`/* ... */`. Every token, expression and statement carries a byte offset,
byte length, and 1-based line/column; diagnostics use those spans.

Reserved words: `fn let if else while return true false nan inf i32 f32 bool
string unit`. Identifiers are `[A-Za-z_][A-Za-z0-9_]*`.

Numeric literals are decimal only. Integer literals must fit `i32`
(`0..2147483647`); negative values use unary `-`. Float literals accept a
fraction and/or exponent, are rounded to `f32`, and overflow is a diagnostic.
`nan` and `inf` are reserved `f32` literals; `-inf` is unary negation.

String literals decode these escapes: `\\`, `\"`, `\n`, `\r`, `\t`, `\0`.
Any other escape is a diagnostic. Strings are compared bytewise (UTF-8 bytes
compare lexicographically).

## Types

`i32`, `f32`, `bool`, `string`, `unit`. There are no implicit conversions and
no overloads.

- `+ - * /` require two operands of the same numeric type (`i32` or `f32`).
- `%` is defined only for `i32`.
- `&&`, `||`, `!` require `bool`.
- `==` and `!=` require matching non-unit types (`i32`, `f32`, `bool`,
  `string`).
- `<`, `<=`, `>`, `>=` require matching `i32`, `f32` or `string`.
- Unary `-` requires `i32` or `f32`.
- `let` and assignment require an exact type match.
- `return` requires the function's declared return type; `unit` functions may
  use `return;` or fall off the end.
- A non-`unit` function must return on every path. `if`/`else` counts only
  when both branches return; `while` is never assumed to execute.
- Calls must match the callee's declared parameter count and types exactly.
  A user function shadows a host function with the same name.

Locals are block scoped. A name may not be redeclared in the same or any
enclosing block of one function (there is no shadowing). Slots are allocated in
declaration order; parameters occupy the first slots. `let` initializers are
checked before the name enters scope.

### Integer policy

- `/` truncates toward zero and `%` takes the sign of the dividend, matching
  `-7 / 2 == -3`, `-7 % 2 == -1`.
- `i32` arithmetic wraps modulo 2^32. `INT_MIN / -1` wraps to `INT_MIN`;
  `INT_MIN % -1` is `0`.
- A literal zero divisor (`0` or `-0`) is a compile-time diagnostic.
- A computed zero divisor traps deterministically at run time with
  `RuntimeError` and `integer division by zero`. The VM never relies on C++
  signed-overflow behaviour.
- `f32` follows IEEE-754 single precision. Float division by zero is not a
  trap: it produces `inf`, `-inf` or `nan`. NaN comparisons follow IEEE
  (`nan == nan` is false, `nan != nan` is true).

## Bytecode

An immutable `Program` contains a string pool (index 0 is always the empty
string) and a function table. A `Function` contains its name, parameter types
(the first entries of its local-type table), return type, all local slot types,
code, and one source line per instruction. Instructions are 8 bytes:

```text
u8 op | u8 a | u16 b | i32 imm
```

All multi-byte fields are little endian. Opcodes are stable and append-only;
numbers are never reused. `a` is reserved. `b` is the argument count for calls.
`imm` is a literal, local slot, jump target, string index or callee index
depending on the opcode.

| Opcode | imm / b | Stack effect |
|---|---|---|
| `nop` | - | 0 |
| `push_i32` | literal | +1 |
| `push_f32` | IEEE-754 bits | +1 |
| `push_bool` | 0 or 1 | +1 |
| `push_string` | string index | +1 |
| `push_unit` | - | +1 |
| `load_local` | slot | +1 |
| `store_local` | slot | -1 |
| `pop` | - | -1 |
| `add_i32`, `sub_i32`, `mul_i32`, `div_i32`, `mod_i32` | - | -1 |
| `add_f32`, `sub_f32`, `mul_f32`, `div_f32` | - | -1 |
| `neg_i32`, `neg_f32` | - | 0 |
| `cmp_{eq,ne,lt,le,gt,ge}_{i32,f32,bool,string}` | - | -1 |
| `not` | - | 0 |
| `jump` | target pc | 0 |
| `jump_if_false`, `jump_if_true` | target pc | 0, peeks at the top bool |
| `call` | function index, `b` = argc | `-argc + 1` |
| `call_host` | string index of host name, `b` = argc | `-argc + 1` |
| `return` | - | pops one value and ends the frame |

Conditional jumps peek: the top `bool` stays on the stack when the branch is
taken and when it falls through. The compiler emits the matching `pop`. This
lets `&&` and `||` preserve the short-circuit result without a `dup` opcode.
`call_host` stores the host name, not a registry index, so reordering or
hot-swapping a host registry cannot redirect a call.

### `.whalebc` version 1

```text
Header (16 bytes)
  0   char[4]  "WHALEB"
  4   u16      version = 1
  6   u16      flags = 0
  8   u32      string_count
  12  u32      function_count

string[string_count]
  u32 length
  u8  bytes[length]

function[function_count]
  u32 name_string_index
  u32 parameter_count
  u32 local_count
  u8  local_types[local_count]       // parameters first
  u8  return_type
  u32 instruction_count
  instruction[instruction_count]     // 8 bytes each, see above
  u32 lines[instruction_count]       // 1-based source line, 0 = unknown

Trailer
  u32 FNV-1a checksum over every preceding byte
```

The loader rejects a bad magic, a version other than 1, non-zero flags, a bad
checksum, truncation, trailing bytes, out-of-range counts/indices/jumps, call
arity mismatches, invalid type tags, duplicate function names, and functions
without a `return` instruction. `deserialize_program` also runs
`verify_program`, so a file that loads is structurally valid. The VM re-runs
the verifier before execution and bounds-checks every operand again, which
keeps a file from a different producer from becoming an out-of-bounds read.

## VM and sandbox

`VM::run(entry, arguments, limits)` is deterministic: no clock, threads,
randomness or implicit I/O. Each run gets fresh stacks. Limits:

| Limit | Default | Enforcement |
|---|---|---|
| instructions | 100,000 | `BudgetExceeded`, `instructions` reports the number executed |
| call depth | 64 frames | `CallDepthExceeded` |
| value stack | 4,096 values | `RuntimeError` |
| locals | per function, 65,535 | compile and loader limit |
| source | 4 MiB | lexer diagnostic |
| functions | 4,096 | compiler/loader |
| parameters | 32 | compiler/loader |
| instructions per function | 1,000,000 | compiler/loader |
| string | 1 MiB | compiler/loader |
| nesting | 192 | parser diagnostic |

Host calls are the only I/O. A callback receives a `HostCallContext` with the
immutable string pool and a `std::span<const Value>` of arguments; it receives
no pointer to registers, locals, code or the value stack. The VM checks the
argument count and types, the string indices, the callback's returned type, and
catches exceptions from the callback. Unknown names and signature changes
surface as `HostNotFound` or `RuntimeError`.

Run statuses: `Ok`, `RuntimeError`, `BudgetExceeded`, `CallDepthExceeded`,
`EntryNotFound`, `ArgumentMismatch`, `HostNotFound`, `BadProgram`.

## Hot reload

`HotReloader` owns one source path and the last good `Program`.

1. Read the file bytes.
2. Hash them with 64-bit FNV-1a. If the hash equals the last seen hash and
   this is not a forced reload, return `Unchanged` without compiling. Timestamps
   are deliberately not authoritative: touching a file with identical content
   is a no-op, and equal bytes take the same path on every machine.
3. Compile a candidate. On success, swap the immutable program (`Swapped`).
4. On failure, keep the previous program, return `Failed` with diagnostics, and
   remember the failed hash so a polling loop does not retry the same bytes.
5. A missing or unreadable file returns `Missing` and keeps the previous
   program.

`reload()` forces a compile even when the hash matches. The controller has no
worker thread; the host decides when to poll, so swap points are explicit and
deterministic.

## CLI

The module builds the `whale_scriptvm` library; the tool target
`whale_scriptvm_cli` produces `bin/whale_scriptvm`.

```text
whale_scriptvm compile <src.elan> <out.whalebc>
whale_scriptvm run <src.elan|file.whalebc> [--entry name] [--arg value]...
                  [--budget n] [--depth n]
whale_scriptvm disasm <src.elan|file.whalebc>
whale_scriptvm verify <src.elan|file.whalebc>
```

`run` defaults to the `main` entry. Arguments are converted to the entry's
declared parameter types in order: decimal `i32`, `f32` (including `nan`,
`inf`, `-inf`), `true`/`false`, or raw text for `string`. The CLI registers
`host_add(i32,i32)->i32`, `host_mul(i32,i32)->i32`, `host_strlen(string)->i32`
and `host_log(string)->unit`. Exit codes are 0 on success, 1 for a compile,
verify, load or run error, and 2 for a usage error.

Example:

```sh
whale_scriptvm run tools/scriptvm/examples/hello.elan
# elan: loop, call a host function, return a value
# negative
# result: 60
# instructions: 174
```

`disasm` prints one line per instruction with the source line, pc, opcode and
operands. `verify` prints the function and instruction counts on success.

## References read

Behaviour and contracts only; no source, identifiers, bytecode layout or
diagnostic text was copied. Our format, opcode names and diagnostics are new.

| Source | Read for |
|---|---|
| `resources/godot/modules/gdscript/gdscript_tokenizer.cpp:356-362` | token start/end line and column tracking |
| `resources/godot/modules/gdscript/gdscript_parser.cpp:2049-2161` | statement recovery shape |
| `resources/godot/modules/gdscript/gdscript_parser.cpp:2777-2842` | precedence-climbing entry point |
| `resources/godot/modules/gdscript/gdscript_compiler.cpp:255-260` | expression lowering into a code generator |
| `resources/godot/modules/gdscript/gdscript_vm.cpp:221-233` | computed dispatch table shape |
| `resources/godot/modules/gdscript/tests/` | test-suite organisation |
| `resources/UnrealEngine/.../VerseCompiler/Public/uLang/CompilerPasses/CompilerTypes.h:24-67` | staged toolchain injections and fingerprint idea |
| `resources/UnrealEngine/.../VerseCompiler/Public/uLang/SemanticAnalyzer/SemanticAnalyzer.h:21-30` | separate semantic-analysis pass contract |
| `resources/UnrealEngine/.../VerseCompiler/Public/uLang/Diagnostics/Diagnostics.h:12-22` | explicit build phases |
