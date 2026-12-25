import { open } from 'node:fs/promises';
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

export class Drive {
  constructor(
    private access: () => Promise<string>,
    private signal: AbortSignal
  ) {}
  private async request(url: string, init: RequestInit = {}) {
    if (new URL(url).origin !== 'https://www.googleapis.com') throw Error('Unexpected Drive endpoint.');
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + (await this.access()));
    const response = await fetch(url, {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.any([this.signal, AbortSignal.timeout(120000)])
    });
    if (!response.ok && response.status !== 308)
      throw Error('Drive request failed (' + response.status + '). Check your connection and folder access.');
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
  async list(folder: Awaited<ReturnType<Drive['folder']>>) {
    const files: DriveItem[] = [];
    const pending = new Set([folder.id]);
    for (const id of pending) {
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
          if (file.mimeType === folderType) pending.add(file.id);
          else if (logPattern.test(file.name) && Number.isSafeInteger(Number(file.size)) && Number(file.size) > 0)
            files.push(file);
        }
        pageToken = page.nextPageToken || '';
      } while (pageToken);
    }
    return files;
  }
  async download(id: string) {
    const response = await this.request(
      api + 'files/' + encodeURIComponent(id) + '?alt=media&supportsAllDrives=true'
    );
    if (!response.body) throw Error('Empty Drive response.');
    return response.body;
  }
  async upload(folder: string, path: string, name: string, robot: string, bytes: number, hash: string) {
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
    if (!url) throw Error('Missing Drive upload session.');
    const file = await open(path, 'r');
    try {
      let offset = 0;
      const chunk = Buffer.alloc(Math.min(bytes, 8 * 1024 * 1024));
      while (offset < bytes) {
        const length = Math.min(chunk.length, bytes - offset);
        const { bytesRead } = await file.read(chunk, 0, length, offset);
        if (bytesRead !== length) throw Error('Source file changed.');
        const end = offset + length;
        const response = await this.request(url, {
          method: 'PUT',
          body: chunk.subarray(0, length),
          headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + bytes }
        });
        if (response.status === 308) {
          const next = Number(response.headers.get('range')?.match(/^bytes=0-(\d+)$/)?.[1]) + 1;
          if (!(next > offset && next <= end && next < bytes)) throw Error('Unexpected Drive upload offset.');
          offset = next;
          continue;
        }
        const uploaded = (await response.json()) as DriveItem;
        if (end !== bytes || Number(uploaded.size) !== bytes || uploaded.sha256Checksum !== hash || !uploaded.id)
          throw Error('Drive verification failed. Upload kept as .partial.');
        // Rename only this newly created object. Never modify earlier team files.
        await this.request(
          api + 'files/' + encodeURIComponent(uploaded.id) + '?supportsAllDrives=true&fields=id',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name })
          }
        );
        return;
      }
      throw Error('Cannot upload an empty file.');
    } finally {
      await file.close();
    }
  }
}
