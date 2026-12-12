import { createServer } from 'vite';
await import('./build.mjs');
await import('./licenses.mjs');
await import('./prepare-desktop.mjs');
const server = await createServer();
await server.listen();
server.printUrls();
