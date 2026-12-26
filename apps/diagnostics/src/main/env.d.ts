/// <reference types="electron-vite/node" />

// The team's Google client, put in by electron.vite.config.ts; null in a build
// made without it.
declare const __GOOGLE_CLIENT__: { client_id: string; client_secret: string } | null;
