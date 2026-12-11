#!/usr/bin/env node
'use strict';
// Which provider CLIs are installed and signed in. `--sign-in <id>` opens that
// provider's own sign-in window.
const { PROVIDERS, status, openSignIn } = require('../server/providers');

const argv = process.argv.slice(2);
const i = argv.indexOf('--sign-in');
if (i >= 0) {
  const r = openSignIn(argv[i + 1]);
  console.log(r.message);
  process.exitCode = r.ok ? 0 : 1;
} else {
  Promise.all(Object.keys(PROVIDERS).map(status)).then(rows => {
    for (const r of rows) {
      const signed = !r.installed ? '' : r.signedIn === 'unknown' ? 'sign-in: test with npm run smoke' : `signed in: ${r.signedIn}`;
      console.log(`${r.name.padEnd(12)} ${r.installed ? 'installed' : 'NOT INSTALLED'}   ${signed}`);
    }
  });
}
