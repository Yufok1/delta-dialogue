#!/usr/bin/env node
'use strict';
const { createAppServer } = require('./http');

const argv = process.argv.slice(2);
const arg = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const port = Number(arg('--port') || process.env.PORT || 3847);
const host = arg('--host') || '127.0.0.1';

const app = createAppServer();
app.start({ port, host }).then(({ url }) => {
  console.log(`Delta Dialogue running at ${url}`);
}).catch(err => {
  console.error('Failed to start server:', err.message);
  process.exitCode = 1;
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    app.close().finally(() => process.exit(0));
  });
}
