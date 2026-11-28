// The small part of Bun's FFI the worker uses (single.ts). The Next.js
// tsconfig does not load Bun's own types.
declare module "bun:ffi" {
  export const FFIType: { i32: number };
  export function dlopen<S extends Record<string, { args: number[]; returns: number }>>(
    path: string,
    symbols: S,
  ): { symbols: { [K in keyof S]: (...args: number[]) => number }; close(): void };
}
