// Entry shim so that `node --test web/test/` works on Node >= 21 (where a directory
// argument is resolved as a module rather than scanned). It loads every *.test.mjs here.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

for (const f of fs.readdirSync(__dirname).sort()) {
  if (f.endsWith('.test.mjs')) import(path.join(__dirname, f));
}
