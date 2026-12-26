#!/usr/bin/env node
// Run and administer the self-hosted sync server.
//
//   node server/cli.js serve
//   node server/cli.js add-user <email> <name>
//   node server/cli.js passwd <email>
//   node server/cli.js users
//
// Environment: SYNC_DATA_DIR (default ./sync-data), SYNC_PORT (3000), SYNC_BIND (127.0.0.1),
// SYNC_PUBLIC_HOST (host[:port] clients reach the server on, when behind a proxy),
// SYNC_USER_PASSWORD (instead of prompting in add-user / passwd).
import readline from 'node:readline';
import path from 'node:path';
import { createSyncServer } from './server.js';

const dataDir = path.resolve(process.env.SYNC_DATA_DIR || 'sync-data');
const [cmd = 'help', ...args] = process.argv.slice(2);

function askPassword(question) {
  if (process.env.SYNC_USER_PASSWORD) return Promise.resolve(process.env.SYNC_USER_PASSWORD);
  if (!process.stdin.isTTY) throw new Error('No terminal to prompt on; set SYNC_USER_PASSWORD.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); };
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); }));
}

const open = () => createSyncServer({
  dataDir, publicHost: process.env.SYNC_PUBLIC_HOST || null,
  log: (level, err) => console.error(new Date().toISOString(), level, err?.stack || err),
});

try {
  if (cmd === 'serve') {
    const srv = open();
    const bind = process.env.SYNC_BIND || '127.0.0.1';
    const addr = await srv.listen(Number(process.env.SYNC_PORT || 3000), bind);
    console.log(`Sync server listening on http://${bind}:${addr.port}  data: ${dataDir}`);
    if (srv.listUsers().length === 0) console.log('No users yet. Add one with: node server/cli.js add-user <email> <name>');
    if (bind !== '127.0.0.1' && bind !== 'localhost') console.log('Note: this listener is plain HTTP. Put it behind a TLS reverse proxy before using it off a trusted network.');
    const stop = () => srv.close().then(() => process.exit(0));
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  } else if (cmd === 'add-user') {
    if (args.length < 2) throw new Error('Usage: add-user <email> <name>');
    const pw = await askPassword('Password: ');
    if (pw.length < 8) throw new Error('Password must be at least 8 characters');
    const srv = open(); srv.addUser(args[0], args.slice(1).join(' '), pw); await srv.close();
    console.log(`Added ${args[0]}`);
  } else if (cmd === 'passwd') {
    if (!args[0]) throw new Error('Usage: passwd <email>');
    const pw = await askPassword('New password: ');
    if (pw.length < 8) throw new Error('Password must be at least 8 characters');
    const srv = open(); srv.setPassword(args[0], pw); await srv.close();
    console.log(`Password changed for ${args[0]}; existing sessions signed out`);
  } else if (cmd === 'users') {
    const srv = open(); for (const u of srv.listUsers()) console.log(`${u.id}\t${u.email}\t${u.name}`); await srv.close();
  } else {
    console.log('Commands: serve | add-user <email> <name> | passwd <email> | users\nEnv: SYNC_DATA_DIR, SYNC_PORT, SYNC_BIND, SYNC_PUBLIC_HOST, SYNC_USER_PASSWORD');
  }
} catch (err) {
  console.error('Error: ' + err.message);
  process.exit(1);
}
