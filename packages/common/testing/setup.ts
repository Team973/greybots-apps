import { beforeEach, vi } from 'vitest';
import { fake } from './fake-supabase';

// Every app talks to the same live Supabase project, so no unit test may
// reach it: the client is always the fake one, and fetch fails.
vi.mock('../src/supabase/client', async () => {
    const { fakeClient } = await import('./fake-supabase');
    return { supabase: fakeClient, supabaseUrl: 'https://supabase.test', supabasePublicKey: 'test-key', supabaseProjectId: 'test' };
});

beforeEach(() => {
    fake.reset();
    localStorage.clear();
    sessionStorage.clear();
    vi.useRealTimers();
    vi.stubGlobal('fetch', () => Promise.reject(new Error('Unit tests have no network.')));
});
