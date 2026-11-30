import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

process.env.NODE_ENV = 'production';

const loadTs = async (rel, tag) => {
  const js = stripTypeScriptTypes(read(rel), { mode: 'strip' });
  const url = `data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${tag}`;
  return import(url);
};

const count = (text, needle) => text.split(needle).length - 1;

test('config.analyticsEnabled is propagated into every browser runtime before initialization', () => {
  const runner = read('src/test.ts');
  const server = read('src/utils/server.ts');
  const bridge = '(window as any).ENABLE_ANALYTICS = analyticsEnabled;';

  assert.equal(count(runner, bridge), 3, 'expected tcPage init, active page evaluate, and page init script');
  assert.equal(count(runner, 'config.analyticsEnabled'), 3, 'all three bridges must use the authoritative config value');

  const tcInit = runner.indexOf('await tcPage.addInitScript(');
  const tcGoto = runner.indexOf('await tcPage.goto(');
  assert.ok(tcInit !== -1 && tcGoto !== -1 && tcInit < tcGoto,
    'control-panel flag must be registered before navigation');

  const pageEvaluate = runner.indexOf('await page.evaluate(');
  const flagInit = runner.indexOf('await page.addInitScript(', pageEvaluate);
  const uiInit = runner.indexOf('({ script: scriptContent, styles: stylesContent })', flagInit);
  assert.ok(pageEvaluate !== -1 && flagInit !== -1 && uiInit !== -1 &&
    pageEvaluate < flagInit && flagInit < uiInit,
    'active page must receive the flag before the library UI is injected');

  assert.match(server, /window\.ENABLE_ANALYTICS = \$\{config\.analyticsEnabled\}/,
    'control-panel HTML must also receive the authoritative flag');
});

test('explicitly disabled, explicitly enabled, and default-enabled configuration states', async () => {
  const { config: disabled } = await loadTs('src/config/index.ts', 'optout-disabled');
  disabled.setConfig({ analyticsEnabled: false });
  assert.equal(disabled.analyticsEnabled, false);

  const { config: enabled } = await loadTs('src/config/index.ts', 'optout-enabled');
  enabled.setConfig({ analyticsEnabled: true });
  assert.equal(enabled.analyticsEnabled, true);

  const { config: fallback } = await loadTs('src/config/index.ts', 'optout-default');
  assert.equal(fallback.analyticsEnabled, true, 'original default-enabled behavior must remain unchanged');
});

test('trackEvent transmits nothing when disabled and preserves events when enabled', async () => {
  const { trackEvent } = await loadTs('src/utils/analytics.ts', 'track-event-check');

  const calls = [];
  globalThis.window = {
    ENABLE_ANALYTICS: false,
    gtag: (...args) => calls.push(args),
  };
  for (const event of ['app_start', 'app_external_link_click', 'confirmation_failed', 'test_started', 'test_result']) {
    trackEvent(event);
  }
  assert.equal(calls.length, 0, 'no gtag call may be made while analytics is disabled');

  globalThis.window.ENABLE_ANALYTICS = true;
  trackEvent('app_start', { source: 'regression' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'event');
  assert.equal(calls[0][1], 'app_start');
  delete globalThis.window;
});

test('Analytics.tsx does not load Google Analytics or send page-view events when disabled', () => {
  const source = read('src/control-panel-ui/components/Analytics.tsx');
  const start = source.indexOf('if (window.ENABLE_ANALYTICS');
  const end = source.indexOf('  }, []);', start);
  assert.ok(start !== -1 && end !== -1, 'analytics initialization block not found');
  const block = source.slice(start, end);

  const run = (analyticsEnabled) => {
    const appended = [];
    const win = {
      ENABLE_ANALYTICS: analyticsEnabled,
      ANALYTICS_USER_ID: 'test-user-id',
      dataLayer: [],
    };
    const doc = {
      createElement: () => ({ async: false, src: '' }),
      head: { appendChild: (node) => appended.push(node) },
    };
    const jsBlock = stripTypeScriptTypes(block, { mode: 'strip' });
    new Function('window', 'document', 'NODE_ENV', jsBlock)(win, doc, 'production');
    return { appended, calls: Array.from(win.dataLayer, (args) => Array.from(args)) };
  };

  const off = run(false);
  assert.equal(off.appended.length, 0, 'no external script may be appended when disabled');
  assert.equal(off.calls.length, 0, 'no gtag config or app_start event when disabled');

  const on = run(true);
  assert.equal(on.appended.length, 1, 'GA script must still be loaded when enabled');
  assert.match(on.appended[0].src, /googletagmanager\.com\/gtag\/js/);
  assert.ok(on.calls.some((args) => args[0] === 'config' && args[2]?.user_id === 'test-user-id'));
  assert.ok(on.calls.some((args) => args[0] === 'event' && args[1] === 'app_start'));
});
