import { DriveError } from './batch';
import { open } from 'node:fs/promises';
import { safeSegment } from '@shared/storage-layout';
import { ChecksumError, LogFileError } from './files';
import { logPattern } from '@shared/log-library';

const api = 'https://www.googleapis.com/drive/v3/';
const folderType = 'application/vnd.google-apps.folder';
const fields = 'id,name,mimeType,size,modifiedTime,sha256Checksum,appProperties';
export interface DriveItem {
  id: string;
  name: string;
  mimeType: string;
  size: string;
  modifiedTime: string;
  sha256Checksum?: string;
  appProperties?: { robot?: string };
}
export function folderId(input: string) {
  let id = input.trim();
  if (id.startsWith('https://')) {
    const url = new URL(id);
    if (url.origin !== 'https://drive.google.com') throw Error('Enter a Google Drive folder URL.');
    id = url.pathname.match(/\/folders\/([\w-]+)\/?$/)?.[1] ?? '';
  }
  if (!/^[\w-]{1,180}$/.test(id)) throw Error('Enter a Drive folder link or ID.');
  return id;
}

// Only paths rooted at logs/ are portable between archives. Never split a Drive
// folder name into path components (Drive allows '/' in individual names).
export function archiveFolders(parts: string[]) {
  if (
    parts[0] !== 'logs' ||
    parts.length > 11 ||
    parts.some(
      (part) =>
        !part ||
        part.length > 200 ||
        safeSegment(part) !== part ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)
    )
  )
    return undefined;
  return parts;
}

// Reuse a recent complete scan across actions, including the folder IDs
// required to upload into the same tree. Never cache tokens or abort signals.
export class DriveIndex {
  children = new Map<string, Map<string, string>>();
  listing?: { root: string; at: number; files: (DriveItem & { folders?: string[] })[] };
  recent(root: string) {
    const cached = this.listing;
    if (cached?.root === root && Date.now() - cached.at < 30000) return cached.files;
  }
}

export class Drive {
  private remember(parent: string, name: string, id: string) {
    let children = this.index.children.get(parent);
    if (!children) this.index.children.set(parent, (children = new Map()));
    // Multiple Drive folders can share a name. Choose consistently across scans.
    const prior = children.get(name);
    if (!prior || id < prior) children.set(name, id);
  }
  // Multiple upload workers can discover the same missing folder before
  // Drive answers the first creation request. Share that request by parent.
  private creating = new Map<string, Promise<string>>();
  private async createFolder(parent: string, name: string) {
    const response = await this.request(api + 'files?supportsAllDrives=true&fields=id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: folderType, parents: [parent] })
    });
    const id = folderId(((await response.json()) as { id: string }).id);
    this.remember(parent, name, id);
    return id;
  }
  async ensureFolders(root: string, parts: string[]) {
    if (!archiveFolders(parts)) throw new LogFileError('Invalid archive path.');
    let parent = root;
    for (const name of parts) {
      this.signal.throwIfAborted();
      const existing = this.index.children.get(parent)?.get(name);
      if (existing) {
        parent = existing;
        continue;
      }
      const key = JSON.stringify([parent, name]);
      let request = this.creating.get(key);
      if (!request) {
        request = this.createFolder(parent, name).finally(() => this.creating.delete(key));
        this.creating.set(key, request);
      }
      parent = await request;
    }
    return parent;
  }

  constructor(
    private access: () => Promise<string>,
    private signal: AbortSignal,
    private index = new DriveIndex()
  ) {}
  private async request(url: string, init: RequestInit = {}) {
    this.signal.throwIfAborted();
    if (new URL(url).origin !== 'https://www.googleapis.com') throw Error('Unexpected Drive endpoint.');
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + (await this.access()));
    const response = await fetch(url, {
      ...init,
      headers,
      // Drive uses 308 for a chunk acknowledgement, even though fetch
      // normally interprets it as a redirect. Never follow it with credentials.
      redirect: init.method === 'PUT' ? 'manual' : 'error',
      signal: AbortSignal.any([this.signal, init.signal ?? AbortSignal.timeout(120000)])
    });
    if (!response.ok && !(init.method === 'PUT' && response.status === 308)) {
      const data = (await response.json().catch(() => null)) as {
        error?: { errors?: { reason?: string }[] };
      } | null;
      const reason = data?.error?.errors?.[0]?.reason;
      const detail = reason && /^[a-zA-Z0-9_]+$/.test(reason) ? ' · ' + reason : '';
      const hint =
        response.status === 401
          ? 'Sign in again.'
          : response.status === 429 || response.status >= 500
            ? 'Retry later.'
            : 'Check folder permissions and storage quota.';
      const message = 'Drive request failed (' + response.status + detail + '). ' + hint;
      if (
        reason === 'insufficientFilePermissions' ||
        reason === 'fileNotDownloadable' ||
        reason === 'cannotDownloadFile'
      )
        throw new LogFileError(message);
      throw new DriveError(message, 'HTTP ' + response.status + detail);
    }
    return response;
  }
  async user() {
    const r = await this.request(api + 'about?fields=user(emailAddress)');
    return ((await r.json()) as { user: { emailAddress: string } }).user.emailAddress;
  }
  async folder(input: string) {
    const id = folderId(input);
    const r = await this.request(
      api +
        'files/' +
        id +
        '?supportsAllDrives=true&fields=id,name,mimeType,trashed,driveId,capabilities(canAddChildren)'
    );
    const data = (await r.json()) as DriveItem & {
      trashed: boolean;
      driveId?: string;
      capabilities: { canAddChildren: boolean };
    };
    if (data.trashed || data.mimeType !== folderType) throw Error('Choose an existing folder.');
    return {
      id: data.id,
      name: data.name,
      writable: data.capabilities.canAddChildren === true,
      driveId: data.driveId
    };
  }
  async list(folder: Awaited<ReturnType<Drive['folder']>>, onScan?: (scan: { folder: number; folders: number; logs: number }) => void) {
    this.index.listing = undefined;
    this.index.children.clear();
    const files: (DriveItem & { folders?: string[] })[] = [];
    const pending = new Map<string, string[]>([[folder.id, []]]);
    let scanned = 0;
    for (const [id, parts] of pending) {
      onScan?.({ folder: ++scanned, folders: pending.size, logs: files.length });
      let pageToken = '';
      do {
        const query = new URLSearchParams({
          q: "'" + folderId(id) + "' in parents and trashed=false",
          pageSize: '1000',
          fields: 'nextPageToken,incompleteSearch,files(' + fields + ')',
          supportsAllDrives: 'true',
          includeItemsFromAllDrives: 'true'
        });
        if (folder.driveId) {
          query.set('corpora', 'drive');
          query.set('driveId', folder.driveId);
        }
        if (pageToken) query.set('pageToken', pageToken);
        const result = await this.request(api + 'files?' + query);
        const page = (await result.json()) as {
          files: DriveItem[];
          nextPageToken?: string;
          incompleteSearch?: boolean;
        };
        if (page.incompleteSearch) throw Error('Drive inventory incomplete. Retry before syncing.');
        for (const file of page.files) {
          if (file.mimeType === folderType) {
            this.remember(id, file.name, file.id);
            if (!pending.has(file.id)) pending.set(file.id, [...parts, file.name]);
          } else if (
            logPattern.test(file.name) &&
            Number.isSafeInteger(Number(file.size)) &&
            Number(file.size) > 0
          )
            files.push({ ...file, folders: archiveFolders(parts) });
        }
        pageToken = page.nextPageToken || '';
      } while (pageToken);
    }
    this.signal.throwIfAborted();
    this.index.listing = { root: folder.id, at: Date.now(), files };
    return files;
  }
  // A large log can take hours. Limit only the wait for headers or the next
  // chunk, excluding time the consumer spends writing to disk.
  async *download(id: string) {
    const idle = new AbortController();
    const expire = () => idle.abort(new DriveError('No data from Google Drive for 60 seconds.', 'Download stalled'));
    let timer = setTimeout(expire, 60_000);
    try {
      const response = await this.request(
        api + 'files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true',
        { signal: idle.signal }
      );
      if (!response.body) throw Error('Empty Drive response.');
      clearTimeout(timer);
      timer = setTimeout(expire, 60_000);
      for await (const chunk of response.body) {
        clearTimeout(timer);
        yield chunk;
        timer = setTimeout(expire, 60_000);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  // Part of a file, to compare it with another without downloading it all.
  async range(id: string, start: number, length: number) {
    const response = await this.request(
      api + 'files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true',
      { headers: { Range: 'bytes=' + start + '-' + (start + length - 1) } }
    );
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new LogFileError('Drive sent the whole file, not the part asked for.');
    }
    return Buffer.from(await response.arrayBuffer());
  }
  async upload(
    folder: string,
    path: string,
    name: string,
    robot: string,
    bytes: number,
    hash: string,
    progress?: (bytes: number, stage?: string) => void
  ) {
    // A timeout or cancellation can race the final rename. Reconcile on the next scan.
    this.index.listing = undefined;
    progress?.(0, 'start upload');
    const start = await this.request(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,sha256Checksum,size',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Upload-Content-Length': String(bytes),
          'X-Upload-Content-Type': 'application/octet-stream'
        },
        body: JSON.stringify({ name: name + '.partial', parents: [folder], appProperties: { robot } })
      }
    );
    const url = start.headers.get('location');
    if (!url) throw new DriveError('Missing Drive upload session.', 'No upload session');
    const file = await open(path, 'r');
    try {
      let offset = 0;
      const chunk = Buffer.alloc(Math.min(bytes, 8 * 1024 * 1024));
      while (offset < bytes) {
        this.signal.throwIfAborted();
        const length = Math.min(chunk.length, bytes - offset);
        const { bytesRead } = await file.read(chunk, 0, length, offset);
        if (bytesRead !== length) throw new ChecksumError('Source file changed.');
        const end = offset + length;
        progress?.(offset, 'upload chunk');
        const response = await this.request(url, {
          method: 'PUT',
          body: chunk.subarray(0, length),
          headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + bytes }
        });
        if (response.status === 308) {
          const next = Number(response.headers.get('range')?.match(/^bytes=0-(\d+)$/)?.[1]) + 1;
          if (!(next > offset && next <= end && next < bytes))
            throw new DriveError('Unexpected Drive upload offset.', 'Invalid 308 acknowledgement');
          offset = next;
          progress?.(offset);
          continue;
        }
        const uploaded = (await response.json()) as DriveItem;
        if (end !== bytes || Number(uploaded.size) !== bytes || uploaded.sha256Checksum !== hash || !uploaded.id)
          throw new ChecksumError('Drive verification failed. Upload kept as .partial.');
        progress?.(bytes, 'publish upload');
        // Rename only this newly created object. Never modify earlier team files.
        await this.request(
          api + 'files/' + encodeURIComponent(uploaded.id) + '?supportsAllDrives=true&fields=id',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
          }
        );
        return uploaded.id;
      }
      throw Error('Cannot upload an empty file.');
    } finally {
      await file.close();
    }
  }
}
