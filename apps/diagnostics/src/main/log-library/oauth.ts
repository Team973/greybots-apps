import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

export interface DesktopClient {
  client_id: string;
  client_secret: string;
}

// Reads the JSON the Google Cloud console gives for a Desktop app client.
export function desktopClient(json: string): DesktopClient {
  let installed;
  try {
    installed = JSON.parse(json)?.installed;
  } catch {
    /* Never echo the file. */
  }
  if (
    typeof installed?.client_id !== 'string' ||
    !/^[\w-]+\.apps\.googleusercontent\.com$/.test(installed.client_id) ||
    typeof installed.client_secret !== 'string' ||
    !installed.client_secret
  )
    throw Error("That isn't a Google OAuth Desktop app client's JSON.");
  // Endpoints from an imported file are never trusted.
  return { client_id: installed.client_id, client_secret: installed.client_secret };
}

const scope = ['drive.readonly', 'drive.file'].map((s) => 'https://www.googleapis.com/auth/' + s).join(' ');
const random = () => randomBytes(32).toString('base64url');

export async function authorize(client: DesktopClient, open: (url: string) => Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  const state = random();
  const verifier = random();
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Could not start Google sign-in.');
  const redirect_uri = 'http://127.0.0.1:' + address.port + '/oauth';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    const code = await new Promise<string>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      timer = setTimeout(() => reject(Error('Google sign-in timed out. Try again.')), 180000);
      server.on('request', (req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        const url = new URL(redirect_uri);
        const params = new URLSearchParams(req.url?.split('?')[1]);
        if (
          req.method !== 'GET' ||
          req.headers.host !== url.host ||
          req.url?.split('?')[0] !== url.pathname ||
          params.get('state') !== state
        ) {
          res.writeHead(400).end('Invalid callback.');
          return;
        }
        const value = params.get('code');
        if (!value || params.has('error')) {
          res.end('Sign-in cancelled. Return to Diagnostics.');
          reject(Error('Google sign-in cancelled.'));
          return;
        }
        res.end('Return to Greybots Diagnostics to finish sign-in. You can close this tab.');
        resolve(value);
      });
      const params = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri,
        response_type: 'code',
        scope,
        access_type: 'offline',
        prompt: 'consent select_account',
        state,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url')
      });
      open('https://accounts.google.com/o/oauth2/v2/auth?' + params).catch(reject);
    });
    return await token(
      client,
      { code, redirect_uri, code_verifier: verifier, grant_type: 'authorization_code' },
      signal
    );
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

export async function token(client: DesktopClient, grant: Record<string, string>, signal: AbortSignal) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'error',
    body: new URLSearchParams({ ...client, ...grant }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)])
  });
  if (!res.ok) throw Error('Google authorization failed. Sign in again.');
  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };
  if (!data.access_token || (data.scope && !scope.split(' ').every((s) => data.scope!.split(' ').includes(s))))
    throw Error('Grant both requested Drive permissions and try again.');
  return { access: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000 };
}
