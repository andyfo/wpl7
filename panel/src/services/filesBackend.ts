// @docs sites/files, sites/external
import type { Writable } from 'node:stream';
import type {
  SiteDirListingDto,
  SiteFileEntryDto,
  SiteFileSearchDto,
  SiteFileWrittenDto,
  SiteUploadChunkDto,
} from '../../shared/types.js';
import type { ArchiveResult, SiteFilesService } from './siteFiles.js';

/**
 * Where the Files tab's work on one site goes: into its container, for a site the panel hosts
 * (HostedFiles, around SiteFilesService, which says how and why), or to WPL7 Connect, for a site
 * hosted elsewhere (ConnectFiles, services/connectFiles.ts). The routes and jobs around them are
 * the same for both kinds; each method's errors are already the API's own (AppError).
 */
export interface FilesBackend {
  readonly kind: 'hosted' | 'external';
  list(path: string): Promise<SiteDirListingDto>;
  stat(path: string): Promise<SiteFileEntryDto>;
  /** The content for the editor, with its ETag (SHA-256 of exactly these bytes). */
  read(path: string): Promise<{ bytes: Buffer; etag: string }>;
  write(path: string, body: Buffer, opts?: WriteOptions): Promise<SiteFileWrittenDto>;
  appendChunk(upload: UploadChunk, chunk: Buffer): Promise<SiteUploadChunkDto & { replayed?: true }>;
  abortUpload(path: string, id: string): Promise<void>;
  mkdir(path: string): Promise<SiteFileEntryDto>;
  move(from: string, to: string, overwrite: boolean): Promise<SiteFileEntryDto>;
  copy(from: string, to: string): Promise<SiteFileEntryDto>;
  remove(paths: string[]): Promise<void>;
  chmod(path: string, mode: string): Promise<SiteFileEntryDto>;
  fixOwnership(path: string): Promise<void>;
  /** Reserve a download slot; the returned function gives it back. */
  acquireDownload(): () => void;
  probeDownload(path: string): Promise<{ kind: 'file'; size: number } | { kind: 'dir' }>;
  streamFile(path: string, size: number, dest: Writable, signal?: AbortSignal): Promise<void>;
  streamFolder(path: string, topName: string, dest: Writable, signal?: AbortSignal): Promise<void>;
  search(q: SearchQuery): Promise<SiteFileSearchDto>;
  extractZip(a: { path: string; to: string; overwrite: boolean }, onLine: (line: string) => void): Promise<ArchiveResult>;
  compressZip(a: { paths: string[]; to: string; overwrite: boolean }, onLine: (line: string) => void): Promise<ArchiveResult>;
}

export interface WriteOptions {
  ifMatch?: string;
  mustExist?: boolean;
  createOnly?: boolean;
  lint?: 'php';
}

export interface UploadChunk {
  path: string;
  id: string;
  offset: number;
  size: number;
  overwrite: boolean;
  sha256?: string;
  lint?: 'php';
}

export interface SearchQuery {
  path: string;
  q: string;
  mode: 'name' | 'content';
  case: boolean;
  regex: boolean;
  include: string[];
}

/** A site the panel hosts: SiteFilesService, in the site's container. */
export class HostedFiles implements FilesBackend {
  readonly kind = 'hosted' as const;

  constructor(
    private readonly files: SiteFilesService,
    private readonly container: string,
  ) {}

  list(path: string) {
    return this.files.list(this.container, path);
  }
  stat(path: string) {
    return this.files.stat(this.container, path);
  }
  read(path: string) {
    return this.files.read(this.container, path);
  }
  write(path: string, body: Buffer, opts: WriteOptions = {}) {
    return this.files.write(this.container, path, body, opts);
  }
  appendChunk(upload: UploadChunk, chunk: Buffer) {
    return this.files.appendChunk(this.container, upload, chunk);
  }
  abortUpload(path: string, id: string) {
    return this.files.abortUpload(this.container, path, id);
  }
  mkdir(path: string) {
    return this.files.mkdir(this.container, path);
  }
  move(from: string, to: string, overwrite: boolean) {
    return this.files.move(this.container, from, to, overwrite);
  }
  copy(from: string, to: string) {
    return this.files.copy(this.container, from, to);
  }
  remove(paths: string[]) {
    return this.files.remove(this.container, paths);
  }
  chmod(path: string, mode: string) {
    return this.files.chmod(this.container, path, mode);
  }
  fixOwnership(path: string) {
    return this.files.fixOwnership(this.container, path);
  }
  acquireDownload() {
    return this.files.acquireDownload();
  }
  probeDownload(path: string) {
    return this.files.probeDownload(this.container, path);
  }
  streamFile(path: string, size: number, dest: Writable, signal?: AbortSignal) {
    return this.files.streamFile(this.container, path, size, dest, signal);
  }
  streamFolder(path: string, topName: string, dest: Writable, signal?: AbortSignal) {
    return this.files.streamFolder(this.container, path, topName, dest, signal);
  }
  search(q: SearchQuery) {
    return this.files.search(this.container, q);
  }
  extractZip(a: { path: string; to: string; overwrite: boolean }, onLine: (line: string) => void) {
    return this.files.extractZip(this.container, a, onLine);
  }
  compressZip(a: { paths: string[]; to: string; overwrite: boolean }, onLine: (line: string) => void) {
    return this.files.compressZip(this.container, a, onLine);
  }
}
