import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const distDb = path.join(root, 'dist', 'db');

fs.mkdirSync(distDb, { recursive: true });
fs.copyFileSync(path.join(root, 'src', 'db', 'schema.sql'), path.join(distDb, 'schema.sql'));
fs.cpSync(path.join(root, 'src', 'db', 'migrations'), path.join(distDb, 'migrations'), {
  recursive: true,
  force: true,
});
