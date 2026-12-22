// Minimal ambient Node.js built-in typings so `tsc -p .` passes with zero npm dependencies.

declare var process: {
  readonly env: Record<string, string | undefined>
  readonly argv: readonly string[]
  readonly execPath: string
  readonly platform: string
  readonly ppid: number
  readonly pid: number
  cwd(): string
  exit(code?: number): never
  on(event: string, listener: (...args: unknown[]) => void): void
  off(event: string, listener: (...args: unknown[]) => void): void
  once(event: string, listener: (...args: unknown[]) => void): void
}

declare var Buffer: {
  alloc(size: number): Uint8Array
  from(input: string, encoding?: string): Uint8Array
  concat(list: readonly Uint8Array[], totalLength?: number): Uint8Array
  byteLength(input: string | Uint8Array, encoding?: string): number
}

declare module 'node:fs' {
  export interface Stats {
    size: number
    mtimeMs: number
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export function existsSync(path: string): boolean
  export function realpathSync(path: string): string
  export function statSync(path: string): Stats
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readdirSync(path: string): string[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function openSync(path: string, flags: string): number
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number
  export function closeSync(fd: number): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}

declare module 'node:fs/promises' {
  export interface Stats {
    size: number
    mtimeMs: number
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export interface FileHandle {
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null
    ): Promise<{ bytesRead: number; buffer: Uint8Array }>
    stat(): Promise<Stats>
    close(): Promise<void>
  }
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function readFile(path: string): Promise<Uint8Array>
  export function readdir(path: string, options: { withFileTypes: true }): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<Stats>
  export function open(path: string, flags: string): Promise<FileHandle>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>
  export function writeFile(path: string, data: string, encoding?: 'utf8'): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:path' {
  export interface PlatformPath {
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    dirname(p: string): string
    basename(p: string, ext?: string): string
    sep: string
  }
  export const posix: PlatformPath
  export const win32: PlatformPath
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string, ext?: string): string
  export function extname(p: string): string
  export function relative(from: string, to: string): string
  export const sep: string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
  export const URL: typeof globalThis.URL
  export const URLSearchParams: typeof globalThis.URLSearchParams
}

declare module 'node:crypto' {
  export function randomUUID(): string
}

declare module 'node:net' {
  export interface Socket {
    setEncoding(encoding: 'utf8'): void
    write(data: string): boolean
    end(data?: string): void
    destroy(): void
    on(event: 'connect' | 'close', listener: () => void): this
    on(event: 'error', listener: (err: Error & { code?: string }) => void): this
    on(event: 'data', listener: (chunk: string | Uint8Array) => void): this
  }
  export interface NetServer {
    listen(path: string, listeningListener?: () => void): this
    close(callback?: (err?: Error) => void): this
  }
  export function createConnection(path: string): Socket
  export function createServer(connectionListener?: (socket: Socket) => void): NetServer
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; encoding?: 'utf8' },
    callback: (error: (Error & { code?: string | number }) | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:sqlite' {
  export interface StatementSync {
    all(...params: unknown[]): Record<string, unknown>[]
    get(...params: unknown[]): Record<string, unknown> | undefined
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  }
  export class DatabaseSync {
    constructor(location: string, options?: { readOnly?: boolean; open?: boolean })
    exec(sql: string): void
    prepare(sql: string): StatementSync
    close(): void
  }
}

declare module 'node:module' {
  export function stripTypeScriptTypes(
    code: string,
    options?: {
      mode?: 'strip' | 'transform'
      sourceMap?: boolean
      sourceUrl?: string
    }
  ): string
}

declare module 'node:http' {
  export interface IncomingMessage {
    readonly method?: string
    readonly url?: string
    readonly headers: Record<string, string | string[] | undefined>
    readonly statusCode?: number
    setEncoding?(encoding: 'utf8'): void
    on(event: 'close' | 'end', listener: () => void): this
    on(event: 'data', listener: (chunk: string | Uint8Array) => void): this
    on(event: 'error', listener: (err: Error) => void): this
    destroy(): void
  }

  export interface ServerResponse {
    statusCode: number
    readonly writableEnded: boolean
    readonly destroyed: boolean
    setHeader(name: string, value: string | number | readonly string[]): this
    writeHead(statusCode: number, headers?: Record<string, string | number | readonly string[]>): this
    write(chunk: string | Uint8Array): boolean
    end(chunk?: string | Uint8Array): this
    flushHeaders?(): void
    on(event: 'close' | 'finish', listener: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
  }

  export interface AddressInfo {
    address: string
    family: string
    port: number
  }

  export interface Server {
    listen(port: number, hostname?: string, listeningListener?: () => void): this
    close(callback?: (err?: Error) => void): this
    closeAllConnections?(): void
    address(): AddressInfo | string | null
    on(event: 'error', listener: (err: Error) => void): this
    once(event: 'error', listener: (err: Error) => void): this
    off(event: 'error', listener: (err: Error) => void): this
  }

  export interface ClientRequest {
    setTimeout(msecs: number, callback?: () => void): this
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'timeout' | 'close', listener: () => void): this
    end(chunk?: string | Uint8Array): this
    destroy(error?: Error): void
  }

  export interface RequestOptions {
    protocol?: string
    hostname?: string
    host?: string
    port?: number | string
    path?: string
    method?: string
    headers?: Record<string, string>
    agent?: boolean
    timeout?: number
  }

  export function createServer(
    requestListener: (req: IncomingMessage, res: ServerResponse) => void
  ): Server

  export function request(
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
  export function request(
    url: string | URL,
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
}

declare module 'node:https' {
  import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http'

  export function request(
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
  export function request(
    url: string | URL,
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void
  ): ClientRequest
}
