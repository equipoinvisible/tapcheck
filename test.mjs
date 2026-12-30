// Runs the demo page and checks that each planted bug is found.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const [lang, title] of [['es', 'Uso:'], ['en', 'Usage:']])
  assert.ok(execFileSync(process.execPath, ['tapcheck.mjs', '--lang', lang, '--help'], { windowsHide:true }).toString().includes(title));

const out = mkdtempSync(join(tmpdir(), 'tapcheck-'));
try {
  execFileSync(process.execPath, ['tapcheck.mjs', '--lang', 'es', '--site', 'demo', '--out', out, '--phones', 'quick', '--steps', '25'], { stdio: 'inherit', windowsHide: true });
  const { resumen, fallos } = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.match(readFileSync(join(out, 'report.html'), 'utf8'), /<html lang="es">[\s\S]*Pruebas en celulares/);
  assert.ok(resumen.toques > 0, 'it must tap something');
  for (const kind of ['error', 'tapado', 'cortado', 'se_sale', 'chico', 'contraste', 'dudoso'])
    assert.ok(fallos.some((f) => f.tipo === kind), `must find the planted "${kind}" bug`);
  console.log('ok: all 7 planted bugs were found');
} finally { rmSync(out, { recursive: true, force: true }); }
