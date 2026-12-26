// Loads Obsidian's own crypto functions out of the APK's app.js so the clean
// implementation can be compared with them. Only the crypto slices are run,
// inside a vm context with nothing but WebCrypto and Node's scrypt exposed.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import nodeCrypto from 'node:crypto';
import vm from 'node:vm';

const APK = new URL('../Obsidian-1.16.2.apk', import.meta.url).pathname;

function slice(src, from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  if (a === -1 || b === -1) throw new Error(`Anchor not found: ${from} .. ${to}`);
  return src.slice(a, b);
}

export function loadBundleCrypto() {
  if (!existsSync(decodeURIComponent(APK))) return null;
  const src = execFileSync('unzip', ['-p', decodeURIComponent(APK), 'assets/public/app.js'],
    { maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  const code = [
    slice(src, 'function cd(o){', 'function Rl('),
    slice(src, 'function Ac(o){', 'function jo('),              // Ac Qr Rr Fc.. wC ba
    slice(src, 'var wP=crypto,Yl=wP?.subtle', 'var vr=class'),   // Fse yP kP Ua oS
    slice(src, 'var GS=class o extends Error', 'async function LU('), // SIV, Qv, gue, XS, MU, TU, ZS, mA
  ].join(';\n');
  const ctx = vm.createContext({
    crypto: nodeCrypto.webcrypto, TextEncoder, TextDecoder, Buffer, atob, btoa, Promise, Uint8Array, ArrayBuffer,
    window: { require: (name) => (name === 'crypto' ? nodeCrypto : undefined) },
  });
  vm.runInContext(code + ';\nglobalThis.__ref={Qv,XS,gue,ZS,mA};', ctx);
  return ctx.__ref;
}
