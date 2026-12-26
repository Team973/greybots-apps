// Google Drive in memory, over fetch: listing, folders, resumable uploads,
// downloads and parts of files, as log-library/drive.ts uses them.

import { createHash } from 'node:crypto';

export interface FakeFile { id: string; name: string; parent: string; mimeType: string; bytes: Buffer; robot?: string; modifiedTime: string }
const folderType = 'application/vnd.google-apps.folder';

export class FakeDrive {
  files = new Map<string, FakeFile>();
  uploads = 0;
  // Answers in place of Drive's own: an error, or something to wait for.
  onRequest: (method: string, url: URL) => Promise<Response | void> | Response | void = () => {};
  requests: string[] = [];
  private next = 1;

  add(name: string, contents: string | Buffer | null, parent = 'root'): string {
    const id = `id${this.next++}`;
    this.files.set(id, { id, name, parent, mimeType: contents === null ? folderType : 'application/octet-stream', bytes: Buffer.from(contents ?? ''), modifiedTime: '2026-12-25T10:00:00.000Z' });
    return id;
  }
  // By name, what's published; partial uploads as they are.
  logs() {
    return [...this.files.values()].filter((f) => f.mimeType !== folderType).map((f) => `${f.name}=${f.bytes}`).sort();
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (url.origin === 'https://oauth2.googleapis.com') return Response.json({ access_token: 'access', expires_in: 3600 });
    this.requests.push(`${method} ${url.pathname}`);
    init.signal?.throwIfAborted();
    const instead = await this.onRequest(method, url);
    init.signal?.throwIfAborted();
    if (instead) return instead;
    const id = url.pathname.match(/\/files\/([^/]+)$/)?.[1];
    const describe = (f: FakeFile) => ({
      id: f.id, name: f.name, mimeType: f.mimeType, size: String(f.bytes.length), modifiedTime: f.modifiedTime,
      sha256Checksum: createHash('sha256').update(f.bytes).digest('hex'), appProperties: { robot: f.robot }
    });
    if (url.pathname.startsWith('/upload/')) {
      const { name, parents, appProperties } = JSON.parse(String(init.body));
      const made = this.add(name, '', parents[0]);
      this.files.get(made)!.robot = appProperties.robot;
      return new Response(null, { headers: { location: `https://www.googleapis.com/session/${made}` } });
    }
    if (method === 'PUT') {
      const file = this.files.get(url.pathname.split('/').pop()!)!;
      file.bytes = Buffer.concat([file.bytes, Buffer.from(init.body as Uint8Array)]);
      return Response.json(describe(file));
    }
    if (method === 'PATCH') {
      this.files.get(id!)!.name = JSON.parse(String(init.body)).name;
      this.uploads += 1;
      return Response.json({ id });
    }
    if (method === 'POST') {
      const { name, parents } = JSON.parse(String(init.body));
      return Response.json({ id: this.add(name, null, parents[0]) });
    }
    if (id) {
      const { bytes } = this.files.get(id)!;
      const range = new Headers(init.headers).get('range')?.match(/bytes=(\d+)-(\d+)/);
      return range ? new Response(new Uint8Array(bytes.subarray(+range[1], +range[2] + 1)), { status: 206 }) : new Response(new Uint8Array(bytes));
    }
    const parent = url.searchParams.get('q')!.split("'")[1];
    return Response.json({ files: [...this.files.values()].filter((f) => f.parent === parent).map(describe) });
  };
}
