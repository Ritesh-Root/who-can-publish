import { styleText } from 'node:util';
import type { Report } from '../core/report.ts';

const MAX_LISTED_ACCOUNTS = 8;

// Registry text is untrusted: drop C0/C1 control characters so it cannot drive the terminal.
const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

export function formatReport(report: Report, opts: { color: boolean }): string {
  const paint = (format: Parameters<typeof styleText>[0], text: string): string =>
    opts.color ? styleText(format, text, { validateStream: false }) : text;
  const { totals, concentration, packages, topExposed, history } = report;
  const lines: string[] = [];
  const add = (line = ''): void => void lines.push(line);

  add(paint('bold', `${totals.accounts} npm ${plural(totals.accounts, 'account', 'accounts')} can publish code into this app`));
  add(`  across ${totals.packages} locked package versions (${totals.botAccounts} bot ${plural(totals.botAccounts, 'account', 'accounts')})`);
  add(`  most packages one account can publish: ${concentration.maxPackagesPerAccount}; accounts that can publish 10 or more: ${concentration.accountsWith10Plus}`);
  add();

  add(paint('bold', 'Trusted publishing'));
  add(`  ${totals.trusted} of ${totals.packages} locked versions published via trusted publishing (${totals.provenance} with provenance)`);
  add();

  const scripts = packages.filter((p) => p.installScript);
  add(paint('bold', `Packages that run install scripts (${scripts.length})`));
  if (scripts.length === 0) add('  none');
  for (const p of scripts) add(`  ${clean(p.name)}@${clean(p.version)}`);
  add();

  add(paint('bold', 'Most exposed versions (not published via trusted publishing)'));
  if (topExposed.length === 0) add('  none');
  const byKey = new Map(packages.map((p) => [`${p.name}@${p.version}`, p]));
  for (const t of topExposed) {
    const who = byKey.get(`${t.name}@${t.version}`)?.collaborators ?? [];
    const shown = who.slice(0, MAX_LISTED_ACCOUNTS).map(clean).join(', ');
    const more = who.length > MAX_LISTED_ACCOUNTS ? ` and ${who.length - MAX_LISTED_ACCOUNTS} more` : '';
    add(`  ${clean(t.name)}@${clean(t.version)}  ${t.collaboratorCount} ${plural(t.collaboratorCount, 'account', 'accounts')}: ${shown}${more}`);
  }
  add();

  if (history.status === 'ready') {
    add(paint('bold', `History signals (${history.signals.length})`));
    if (history.signals.length === 0) add('  none');
    for (const s of history.signals) add(`  ${s.kind}  ${clean(s.name)}@${clean(s.version)}`);
  } else if (history.status === 'pending') {
    add(`History signals: pending (${history.pendingPackages} ${plural(history.pendingPackages, 'package', 'packages')})`);
  } else {
    add('History signals: run on the web report');
  }
  add();

  const skipped = [
    [totals.nonRegistry, 'not from the npm registry'],
    [totals.bundled, 'bundled'],
    [totals.invalid, 'invalid'],
  ].filter(([n]) => (n as number) > 0).map(([n, why]) => `${n} ${why}`);
  if (skipped.length) add(`Skipped: ${skipped.join(', ')}`);
  if (totals.failed > 0 || totals.notFound > 0) {
    add(paint('yellow', `Numbers may be incomplete: ${totals.notFound} not found, ${totals.failed} failed lookups`));
  }
  if (totals.mismatched > 0) {
    const n = totals.mismatched;
    add(paint('red', `Warning: ${n} mismatched lockfile ${plural(n, 'entry names', 'entries name')} a different package or version than the ${plural(n, 'tarball it resolves', 'tarballs they resolve')} to`));
  }
  if (totals.unresolved > 0) {
    const n = totals.unresolved;
    add(paint('yellow', `Warning: ${n} lockfile ${plural(n, 'entry has', 'entries have')} no resolved URL; ${plural(n, 'this name was', 'these names were')} looked up on the public npm registry. Check that none is a private package.`));
  }
  if (skipped.length || totals.failed > 0 || totals.notFound > 0 || totals.mismatched > 0 || totals.unresolved > 0) add();

  add(paint('bold', 'What you can do'));
  for (const f of report.fixes) {
    add(`  ${f.title}: ${f.docsUrl}`);
    if (f.setting) add(`    setting: ${clean(f.setting)}`);
  }
  return `${lines.join('\n')}\n`;
}
