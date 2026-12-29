// A stand-in for the Supabase client. It records each request, and answers
// with whatever the test's `fake.respond` returns (no rows by default). It
// doesn't run filters: a test checks the ones that were asked for.

export interface FakeResult {
    data?: unknown;
    error?: { message: string; code?: string } | null;
}

export class FakeRequest {
    // The chained calls after from(), e.g. ['eq', 'id', '7'].
    ops: unknown[][] = [];

    constructor(
        public kind: 'table' | 'rpc' | 'function',
        // The table, database function, or edge function.
        public name: string,
        public args?: unknown
    ) {}

    // The arguments of the first call to `method`, or undefined.
    op(method: string): unknown[] | undefined {
        return this.ops.find(([name]) => name === method)?.slice(1);
    }

    // The arguments of every call to `method`.
    all(method: string): unknown[][] {
        return this.ops.filter(([name]) => name === method).map((op) => op.slice(1));
    }

    has(method: string): boolean {
        return this.op(method) !== undefined;
    }
}

export interface FakeUser {
    id: string;
    email?: string;
    user_metadata?: Record<string, unknown>;
}

type Responder = (request: FakeRequest) => FakeResult | void | Promise<FakeResult | void>;

export const fake = {
    requests: [] as FakeRequest[],
    respond: (() => undefined) as Responder,
    // Who's signed in.
    user: null as FakeUser | null,

    reset() {
        this.requests = [];
        this.respond = () => undefined;
        this.user = null;
    },

    // Requests to one table (or function).
    to(name: string): FakeRequest[] {
        return this.requests.filter((r) => r.name === name);
    }
};

async function answer(request: FakeRequest) {
    fake.requests.push(request);
    return { data: null, error: null, ...((await fake.respond(request)) ?? { data: request.has('maybeSingle') || request.has('single') ? null : [] }) };
}

// Chainable like the real query builder, and sent when it's awaited.
function builder(request: FakeRequest): unknown {
    const proxy: unknown = new Proxy(
        {},
        {
            get(_target, method) {
                if (method === 'then') {
                    return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => answer(request).then(resolve, reject);
                }
                return (...args: unknown[]) => {
                    request.ops.push([String(method), ...args]);
                    return proxy;
                };
            }
        }
    );
    return proxy;
}

export const fakeClient = {
    from: (table: string) => builder(new FakeRequest('table', table)),
    rpc: (name: string, args?: unknown) => builder(new FakeRequest('rpc', name, args)),
    functions: {
        invoke: (name: string, options?: { body?: unknown }) => answer(new FakeRequest('function', name, options?.body))
    },
    auth: {
        getSession: async () => ({ data: { session: fake.user ? { user: fake.user } : null }, error: null }),
        getUser: async () => ({ data: { user: fake.user }, error: null }),
        signOut: async () => {
            fake.user = null;
            return { error: null };
        },
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } })
    }
};
