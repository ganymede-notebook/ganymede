#!/usr/bin/env node
/**
 * Runs each example notebook's cells on cdp-kernel's local kernels, the
 * ones Ganymede starts outside the apps (#558). `examples.mjs --run` covers
 * the apps' browser kernel; this covers the others.
 *
 *   node scripts/examples-kernels.mjs                    # every example, every kernel
 *   node scripts/examples-kernels.mjs -k cdp-node 04     # one kernel, examples with "04"
 *
 * It needs `ganymede` on PATH (or GANYMEDE set to it) and the kernelspecs
 * installed (`cdp-kernel install --runtime node`, ...). Each example runs
 * top to bottom on a fresh kernel with `ganymede run`, as the source's
 * cells: ```ts no-run cells are skipped, and a ```ts error cell must fail
 * while every other cell must not. Exits 1 on any other result.
 *
 * An example that imports a package only the apps serve is skipped (APP_ONLY),
 * and so is a Python one, which these kernels don't run.
 *
 * The notebooks are not changed: their saved outputs come from the
 * browser kernel.
 */
import { parseArgs, run } from './ganymede-run.mjs';
import { filesOf, languageOf, sources } from './examples.mjs';

const { kernels, filter } = parseArgs(
  process.argv.slice(2),
  'usage: node scripts/examples-kernels.mjs [-k KERNEL]... [FILTER]',
);

/** What went wrong in each cell whose result isn't the one its fence asks for. */
function check(code, results) {
  const bad = [];
  code.forEach((c, i) => {
    const r = results[i];
    // An error cell must raise its error, not time out or lose its kernel.
    if (c.error ? r?.status === 'error' : r?.status === 'ok') return;
    const errored = r?.status !== 'ok';
    const what = !r
      ? 'did not run'
      : errored
        ? `${r.ename ?? r.status}: ${r.evalue ?? r.error ?? ''}`
        : 'should fail but did not';
    bad.push(`    cell ${i + 1} (${c.source.split('\n')[0]})\n      ${what}`);
  });
  return bad;
}

/**
 * Examples that only run in the apps for now. The probe package isn't on
 * npm yet, and only the apps serve it, so these kernels can't import it.
 * Remove the entries once it is published.
 */
const APP_ONLY = {
  '09-document-an-api': 'the probe package is not on npm yet',
  '10-explore-an-api': 'the probe package is not on npm yet',
};

const selected = sources().filter(
  s => (!filter || s.stem.includes(filter)) && languageOf(s.cells) === 'typescript',
);
if (!selected.length) throw new Error(`No TypeScript example matches "${filter}".`);

/** Seconds to wait before each further run of an example that failed. */
const RETRY_WAITS = [20, 60];

/** Whether every cell ran to an end, so a failure isn't a hang. */
function finished(code, results) {
  return results.length === code.length && results.every(r => r?.status !== 'incomplete');
}

let failed = 0;
for (const kernel of kernels) {
  console.log(kernel);
  for (const { stem, cells } of selected) {
    if (APP_ONLY[stem]) {
      console.log(`  - ${stem}: skipped, ${APP_ONLY[stem]}`);
      continue;
    }
    const code = cells.filter(c => c.cell_type === 'code' && c.run);
    if (!code.length) {
      console.log(`  - ${stem}: no cells to run`);
      continue;
    }
    // The examples fetch from public APIs, which sometimes refuse a
    // shared CI address (429) for a while: an example whose cells all
    // finished but failed runs again after a wait, up to RETRY_WAITS.length
    // more times. One that timed out or lost its kernel doesn't, so a hang
    // can't multiply the job's time.
    const files = filesOf(code);
    const sourcesOf = code.map(c => c.source);
    let results = await run(kernel, sourcesOf, files);
    let bad = check(code, results);
    for (const wait of RETRY_WAITS) {
      if (!bad.length || !finished(code, results)) break;
      // The reason is printed now: a later run that passes would lose it, and
      // a failure of ours that comes and goes would pass unnoticed.
      console.log(`  … ${stem} failed; running it again in ${wait} s\n${bad.join('\n')}`);
      await new Promise(resolve => setTimeout(resolve, wait * 1000));
      results = await run(kernel, sourcesOf, files);
      bad = check(code, results);
    }
    console.log(`  ${bad.length ? '✗' : '✓'} ${stem}${bad.length ? `\n${bad.join('\n')}` : ''}`);
    failed += bad.length ? 1 : 0;
  }
}
if (failed) {
  console.error(`${failed} example run(s) failed.`);
  process.exitCode = 1;
}
