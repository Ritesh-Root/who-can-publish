// DOM wiring for the report page. Pure logic lives in helpers.ts.
// Privacy: the lockfile text is parsed here and dropped; only toRequestBody() output is sent. Nothing is stored or logged.
import { LockfileError, parseLockfile } from '../src/core/lockfile.ts';
import type { Report } from '../src/core/report.ts';
import type { ParsedLockfile } from '../src/core/types.ts';
import type { TrendPoint } from '../src/server/store.ts';
import type { PollState } from './helpers.ts';
import {
  MAX_FILE_BYTES,
  MAX_PACKAGES,
  MAX_POSTS,
  POLL_INTERVAL_MS,
  TREND_WEEKS,
  barFraction,
  barcodeBars,
  concentrationLine,
  errorForStatus,
  historyView,
  httpsUrl,
  overlayLocalCounts,
  unresolvedNote,
  percent,
  plural,
  recentWeeks,
  toRequestBody,
  trendPath,
  trendShare,
} from './helpers.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

class ApiError extends Error {}

// ---------- status and errors ----------

function setStatus(text: string): void {
  $('status').textContent = text;
}

function showError(text: string): void {
  setStatus('');
  $('error').textContent = text;
}

function clearError(): void {
  $('error').textContent = '';
}

// ---------- rendering ----------

let countFrame = 0; // the running count-up, cancelled when a new file arrives

function stopCountUp(): void {
  cancelAnimationFrame(countFrame);
  countFrame = 0;
}

function countUp(node: HTMLElement, target: number): void {
  stopCountUp();
  if (reducedMotion.matches || target === 0) {
    node.textContent = target.toLocaleString('en-US');
    return;
  }
  const start = performance.now();
  const tick = (t: number) => {
    const p = Math.min(1, (t - start) / 600);
    const eased = 1 - (1 - p) ** 3;
    node.textContent = Math.round(target * eased).toLocaleString('en-US');
    countFrame = p < 1 ? requestAnimationFrame(tick) : 0;
  };
  countFrame = requestAnimationFrame(tick);
}

function renderAccounts(r: Report, animate: boolean): void {
  const { accounts, botAccounts } = r.totals;
  const numeral = $('n-accounts');
  if (animate) countUp(numeral, accounts);
  else numeral.textContent = accounts.toLocaleString('en-US');
  $('headline-text').textContent = `npm ${accounts === 1 ? 'account' : 'accounts'} can publish code into this app`;

  // One bar per account up to a cap; bots last and muted. The number carries the meaning, so this is aria-hidden.
  const bars = barcodeBars(accounts, botAccounts);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < bars.plain; i++) frag.append(el('span', 'bar'));
  for (let i = 0; i < bars.bots; i++) frag.append(el('span', 'bar bot'));
  $('barcode').replaceChildren(frag);

  $('bots').textContent = botAccounts === 0 ? 'None of them look like bots.' : `${botAccounts.toLocaleString('en-US')} ${botAccounts === 1 ? 'looks like a bot' : 'look like bots'}.`;
  $('concentration').textContent = concentrationLine(r.concentration);
}

function stat(list: HTMLElement, value: string, label: string, tone?: 'seal' | 'warn' | 'signal'): void {
  const wrap = el('div', tone ? `stat stat-${tone}` : 'stat');
  wrap.append(el('dt', 'stat-label', label), el('dd', 'stat-value', value));
  list.append(wrap);
}

function renderStats(r: Report): void {
  const t = r.totals;
  const list = $('stats');
  list.replaceChildren();
  // Seal colour marks trusted publishing, so a zero share stays plain.
  stat(list, percent(t.trusted, t.packages), `of ${plural(t.packages, 'package')} published via trusted publishing`, t.trusted > 0 ? 'seal' : undefined);
  stat(list, percent(t.provenance, t.packages), 'have provenance', t.provenance > 0 ? 'seal' : undefined);
  stat(list, t.installScripts.toLocaleString('en-US'), t.installScripts === 1 ? 'runs an install script' : 'run install scripts', t.installScripts > 0 ? 'signal' : undefined);
  stat(list, (t.nonRegistry + t.bundled + t.invalid).toLocaleString('en-US'), 'entries skipped: not from the registry, bundled or invalid');
  if (t.mismatched > 0) stat(list, t.mismatched.toLocaleString('en-US'), "lockfile entries whose name or version does not match the tarball", 'warn');
  const missing = t.notFound + t.failed;
  if (missing > 0) {
    const parts = [t.notFound > 0 ? `${t.notFound} not on the registry` : '', t.failed > 0 ? `${t.failed} lookups failed` : ''].filter(Boolean).join(', ');
    stat(list, missing.toLocaleString('en-US'), `packages left out of the count (${parts})`, 'warn');
  }
}

function stamp(text: string, kind: 'token' | 'oidc' | 'prov', title: string): HTMLElement {
  const s = el('span', `stamp stamp-${kind}`, text);
  s.setAttribute('aria-label', title);
  s.setAttribute('role', 'img');
  return s;
}

function renderManifest(r: Report): void {
  const body = $('manifest-body');
  const rows = r.topExposed;
  const max = rows.reduce((m, x) => Math.max(m, x.collaboratorCount), 0);
  const byKey = new Map(r.packages.map((p) => [`${p.name}@${p.version}`, p]));
  body.replaceChildren(
    ...rows.map((row) => {
      const p = byKey.get(`${row.name}@${row.version}`);
      const tr = el('tr');
      const pkg = el('th', 'm-pkg');
      pkg.scope = 'row';
      pkg.append(el('span', 'm-name', row.name), el('span', 'm-ver', `@${row.version}`));

      const accounts = el('td', 'm-accounts');
      accounts.dataset.label = 'Accounts';
      const bar = el('span', 'm-bar');
      bar.setAttribute('aria-hidden', 'true');
      bar.style.setProperty('--w', String(barFraction(row.collaboratorCount, max)));
      const acc = el('span', 'm-acc'); // keeps count and bar together when the row stacks
      acc.append(el('span', 'm-count', row.collaboratorCount.toLocaleString('en-US')), bar);
      accounts.append(acc);

      const publisher = el('td', 'm-publisher', p?.publisher ?? 'unknown');
      publisher.dataset.label = 'Publisher';

      const how = el('td', 'm-how');
      how.dataset.label = 'Published with';
      if (p?.trusted) how.append(stamp('OIDC', 'oidc', 'published via trusted publishing'));
      else how.append(stamp('TOKEN', 'token', 'published with a long-lived token'));
      if (p?.provenance) how.append(stamp('PROV', 'prov', 'has provenance'));

      tr.append(pkg, accounts, publisher, how);
      return tr;
    }),
  );
  $('manifest').hidden = rows.length === 0;
  $('manifest-empty').hidden = rows.length > 0;
}

function renderHistory(r: Report, poll: PollState): void {
  const h = r.history;
  const view = historyView(h, poll);
  const panel = $('history');
  panel.dataset.tone = view.tone;
  panel.dataset.scanning = String(view.scanning);
  $('history-msg').textContent = view.message;
  const list = $('signals');
  list.replaceChildren();
  if (h.status !== 'ready') return;
  for (const s of h.signals) {
    const li = el('li', 'signal');
    li.append(
      el('span', 'signal-kind', s.kind === 'trust-downgrade' ? 'Trust downgrade' : 'First-time publisher'),
      el('code', 'signal-pkg', `${s.name}@${s.version}`),
      el('span', 'signal-by', s.publisher ? `published by ${s.publisher}` : 'publisher unknown'),
    );
    list.append(li);
  }
}

function renderScripts(r: Report): void {
  const withScripts = r.packages.filter((p) => p.installScript);
  $('scripts-intro').textContent = withScripts.length
    ? `${plural(withScripts.length, 'package')} can run code when you install:`
    : 'None of your locked packages declare install scripts.';
  $('scripts').replaceChildren(...withScripts.map((p) => el('li', 'script-pkg', `${p.name}@${p.version}`)));
}

function renderFixes(r: Report): void {
  $('fixes').replaceChildren(
    ...r.fixes.map((f) => {
      const li = el('li', 'fix');
      li.append(el('h3', 'fix-title', f.title));
      if (f.setting) li.append(el('code', 'chip fix-setting', f.setting));
      li.append(el('p', 'fix-detail', f.detail));
      // The URL comes from the API response: link it only when it is https, otherwise show it as text.
      const href = httpsUrl(f.docsUrl);
      if (href) {
        const a = el('a', 'fix-link', href.replace(/^https:\/\//, ''));
        a.href = href;
        a.rel = 'noreferrer';
        li.append(a);
      } else {
        li.append(el('span', 'fix-link', String(f.docsUrl)));
      }
      return li;
    }),
  );
}

function renderReport(r: Report): void {
  for (const id of ['sec-accounts', 'sec-stats', 'sec-exposed', 'sec-history', 'sec-scripts', 'sec-fixes']) $(id).hidden = false;
  renderAccounts(r, true);
  renderStats(r);
  renderManifest(r);
  renderHistory(r, 'polling');
  renderScripts(r);
  renderFixes(r);
}

function hideReport(): void {
  for (const id of ['sec-accounts', 'sec-stats', 'sec-exposed', 'sec-history', 'sec-scripts', 'sec-fixes']) $(id).hidden = true;
}

// ---------- trend ----------

async function loadTrend(): Promise<void> {
  const plot = $('trend-plot');
  let points: TrendPoint[] = [];
  try {
    const res = await fetch('/api/trend', { headers: { accept: 'application/json' } });
    if (res.ok) points = recentWeeks((await res.json()) as TrendPoint[], TREND_WEEKS);
  } catch {
    // shown as "not available" below
  }
  if (points.length < 2) {
    plot.replaceChildren(el('p', 'empty', 'Not enough weekly data yet. The trend fills in as more packages are looked up.'));
    return;
  }
  const W = 720;
  const H = 180;
  const last = points[points.length - 1]!;
  const lastShare = trendShare(last);
  const max = Math.max(...points.map(trendShare));
  // Stretched to the column; non-scaling strokes keep the hairlines crisp, and the last value is labelled below.
  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'trend-svg', 'aria-hidden': 'true', preserveAspectRatio: 'none' });
  chart.append(
    svg('line', { x1: 0, y1: H, x2: W, y2: H, class: 'axis' }),
    svg('line', { x1: 0, y1: 0, x2: 0, y2: H, class: 'axis' }),
    svg('path', { d: trendPath(points, W, H), class: 'trend-line' }),
  );
  plot.replaceChildren(chart);

  const legend = el('div', 'trend-legend');
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  legend.append(
    el('span', 'trend-last', pct(lastShare)),
    el('span', 'trend-meta', `week of ${last.week.slice(0, 10)}`),
    el('span', 'trend-meta', `peak ${pct(max)}`),
    el('span', 'trend-meta', `since ${points[0]!.week.slice(0, 10)}`),
  );
  plot.append(legend);
  $('trend-caption').textContent = `Weekly share of new versions published via trusted publishing, across packages this service has looked up: ${pct(lastShare)} in the week of ${last.week.slice(0, 10)}.`;
}

// ---------- requests ----------

async function postReport(body: string, signal: AbortSignal): Promise<Report> {
  let res: Response;
  try {
    res = await fetch('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal });
  } catch (err) {
    if (signal.aborted) throw err;
    throw new ApiError('Could not reach the server. Check your connection and try again.');
  }
  if (!res.ok) throw new ApiError(errorForStatus(res.status));
  try {
    return (await res.json()) as Report;
  } catch {
    throw new ApiError(errorForStatus(res.status));
  }
}

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason);
    }, { once: true });
  });

let current: AbortController | undefined;

// Every write after an await checks the signal: a newer file owns the status line.
async function readParsed(file: File, signal: AbortSignal): Promise<ParsedLockfile | null> {
  if (file.size > MAX_FILE_BYTES) {
    showError('That file is larger than 10 MB. Choose your package-lock.json.');
    return null;
  }
  setStatus('Reading lockfile…');
  try {
    const text = await file.text();
    if (signal.aborted) return null;
    return parseLockfile(text);
  } catch (err) {
    if (signal.aborted) return null;
    if (err instanceof LockfileError) {
      showError(err.message === 'lockfile is not valid JSON' ? 'That file is not JSON. Choose your package-lock.json.' : err.message);
    } else {
      showError('Could not read that file. Choose your package-lock.json and try again.');
    }
    return null;
  }
}

function showUnresolved(n: number): void {
  const note = $('unresolved');
  note.textContent = unresolvedNote(n);
  note.hidden = n === 0;
}

async function analyse(file: File): Promise<void> {
  current?.abort(); // a new file cancels any request or poll still running
  const controller = new AbortController();
  current = controller;
  const { signal } = controller;
  stopCountUp();
  clearError();
  hideReport();
  showUnresolved(0);

  const parsed = await readParsed(file, signal);
  if (!parsed || signal.aborted) return;
  if (parsed.packages.length === 0) {
    showError('This lockfile has no registry packages to check.');
    return;
  }
  if (parsed.packages.length > MAX_PACKAGES) {
    showError(`This lockfile has ${plural(parsed.packages.length, 'package')}; the page checks up to ${MAX_PACKAGES.toLocaleString('en-US')}. Run the CLI instead: npx who-can-publish`);
    return;
  }

  showUnresolved(parsed.unresolved);
  const body = JSON.stringify(toRequestBody(parsed));
  setStatus(`Looking up ${plural(parsed.packages.length, 'package')}…`);
  let shown: Report | undefined; // last rendered report, so a failed poll can stop its history panel
  try {
    for (let post = 1; ; post++) {
      const report = overlayLocalCounts(await postReport(body, signal), parsed);
      if (signal.aborted) return;
      if (post === 1) {
        renderReport(report);
        setStatus(`Report ready: ${plural(report.totals.accounts, 'npm account')} can publish code into this app.`);
      }
      shown = report;
      const pending = report.history.status === 'pending';
      const exhausted = pending && post >= MAX_POSTS;
      renderHistory(report, exhausted ? 'exhausted' : 'polling');
      if (!pending) {
        if (post > 1) {
          setStatus('Publish history is ready.');
          void loadTrend();
        }
        return;
      }
      if (exhausted) return;
      await wait(POLL_INTERVAL_MS, signal);
    }
  } catch (err) {
    if (signal.aborted) return;
    if (shown) renderHistory(shown, 'stopped'); // polling has ended for good: say so and stop the scan
    showError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
  }
}

// ---------- input wiring ----------

const input = $<HTMLInputElement>('file');
const drop = $('drop');

input.addEventListener('change', () => {
  const file = input.files?.[0];
  input.value = ''; // so choosing the same file again still fires change
  if (file) void analyse(file);
});

// A file dropped outside the zone must not navigate the tab to the lockfile.
const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false;
window.addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
window.addEventListener('drop', (e) => {
  if (hasFiles(e)) e.preventDefault();
});

let depth = 0;
drop.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  depth++;
  drop.dataset.over = 'true';
});
drop.addEventListener('dragleave', () => {
  depth = Math.max(0, depth - 1);
  if (depth === 0) delete drop.dataset.over;
});
drop.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
drop.addEventListener('drop', (e) => {
  depth = 0;
  delete drop.dataset.over;
  const file = e.dataTransfer?.files[0];
  if (!file) return;
  e.preventDefault();
  void analyse(file);
});

// ---------- copy button ----------

let copyTimer: ReturnType<typeof setTimeout> | undefined;
let lastTip = '';
$('copy-cli').addEventListener('click', async () => {
  const tip = $('copy-tip');
  let message: string;
  try {
    await navigator.clipboard.writeText($('cli-command').textContent ?? '');
    message = 'Copied';
  } catch {
    message = 'Copy failed';
  }
  if (message === lastTip) message += ' '; // a repeat must differ to be announced again
  lastTip = message;
  clearTimeout(copyTimer);
  tip.textContent = message;
  copyTimer = setTimeout(() => (tip.textContent = ''), 2000);
});

void loadTrend();
