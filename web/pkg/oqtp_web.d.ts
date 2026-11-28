/* tslint:disable */
/* eslint-disable */

export class Engine {
    free(): void;
    [Symbol.dispose](): void;
    accept(): any;
    static generate_key(): string;
    ingest(bytes: Uint8Array | number[]): boolean;
    inspect(bytes: Uint8Array | number[]): any;
    constructor(key: string, clear: boolean);
    next_frame(now: number): Uint8Array;
    next_qr(now: number): any;
    reject(): void;
    reserve_camera_buffer(width: number, height: number): number;
    result_bytes(): Uint8Array;
    scan(rgba: Uint8Array | number[], width: number, height: number): any;
    scan_camera_buffer(width: number, height: number, now: number): any;
    scan_frame(rgba: Uint8Array | number[], width: number, height: number, now: number): any;
    scan_region_buffer(width: number, height: number, x: number, y: number, full_width: number, full_height: number, now: number, full: boolean): any;
    snapshot(): any;
    start_send(file: Uint8Array | number[], name: string, mime: string, t: number, compress: boolean): any;
    take_writes(): any;
}

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_engine_free: (a: number, b: number) => void;
    readonly engine_accept: (a: number) => [number, number, number];
    readonly engine_generate_key: () => [number, number, number, number];
    readonly engine_ingest: (a: number, b: number, c: number) => [number, number, number];
    readonly engine_inspect: (a: number, b: number, c: number) => [number, number, number];
    readonly engine_new: (a: number, b: number, c: number) => [number, number, number];
    readonly engine_next_frame: (a: number, b: number) => [number, number, number, number];
    readonly engine_next_qr: (a: number, b: number) => [number, number, number];
    readonly engine_reject: (a: number) => void;
    readonly engine_reserve_camera_buffer: (a: number, b: number, c: number) => [number, number, number];
    readonly engine_result_bytes: (a: number) => [number, number, number, number];
    readonly engine_scan: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly engine_scan_camera_buffer: (a: number, b: number, c: number, d: number) => [number, number, number];
    readonly engine_scan_frame: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number];
    readonly engine_scan_region_buffer: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
    readonly engine_snapshot: (a: number) => [number, number, number];
    readonly engine_start_send: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number) => [number, number, number];
    readonly engine_take_writes: (a: number) => [number, number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
