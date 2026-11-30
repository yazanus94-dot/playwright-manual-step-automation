import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const FLAG = '__CYBORG_TESTS_ANALYTICS_ENABLED__';

// Helper to check if Playwright is available
async function isPlaywrightAvailable() {
  try {
    const { chromium } = await import('@playwright/test');
    return true;
  } catch {
    return false;
  }
}

const playwrightAvailable = await isPlaywrightAvailable();
const controlPanelBuilt =
  fs.existsSync(path.join(root, 'control-panel-build', 'index.html'));

process.env.NODE_ENV = 'production';

let stripTypeScriptTypes;
try {
  ({ stripTypeScriptTypes } = await import('node:module'));
} catch {
  stripTypeScriptTypes = undefined;
}

function transpile(source) {
  if (typeof stripTypeScriptTypes === 'function') {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  }
  const ts = require('typescript');
  return ts.transpileModule(source, {
    compilerOptions: { target: 'ES2022', module: 'ESNext' },
  }).outputText;
}

const loadTs = async (rel, tag) => {
  const js = transpile(read(rel));
  const url = `data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${tag}`;
  return import(url);
}

const controlPanelInit = () => {
  const runner = read('src/test.ts');
  const match = runner.match(
    /await tcPage\.addInitScript\(\s*\(analyticsEnabled: boolean\) => \{([\s\S]*?)\},\s*config\.analyticsEnabled,\s*\);/,
  );
  assert.ok(match, 'control-panel initialization script not found');
  const factory = new Function(`return (${transpile(`(window, analyticsEnabled) => {${match[1]}}`)})`)();
  return { runner, bridge: factory, source: match[1] };
};

const analyticsEffect = (analyticsEnabled) => {
  const source = read('src/control-panel-ui/components/Analytics.tsx');
  const start = source.indexOf(`if (window.${FLAG}`);
  const end = source.indexOf('  }, []);', start);
  assert.ok(start !== -1 && end !== -1, 'analytics initialization block not found');
  const appended = [];
  const win = {
    [FLAG]: analyticsEnabled,
    ANALYTICS_USER_ID: 'test-user-id',
    dataLayer: [],
  };
  const doc = {
    createElement: () => ({ async: false, src: '' }),
    head: { appendChild: (node) => appended.push(node) },
  };
  new Function('window', 'document', 'NODE_ENV', transpile(source.slice(start, end)))(
    win, doc, 'production',
  );
  return {
    appended,
    calls: Array.from(win.dataLayer, (args) => Array.from(args)),
    userId: win.ANALYTICS_USER_ID,
  };
};

const serverFlagScript = (value) => {
  const source = read('src/utils/server.ts');
  const match = source.match(/const configScript = `([\s\S]*?)`;/);
  assert.ok(match, 'server configuration script template not found');
  return new Function('config', 'return `' + match[1] + '`;')({ analyticsEnabled: value });
};

test('explicitly disabled: namespaced false reaches control panel and GA stays silent', async () => {
  const { config } = await loadTs('src/config/index.ts', 'disabled-config');
  config.setConfig({ analyticsEnabled: false });
  assert.equal(config.analyticsEnabled, false);

  const { bridge } = controlPanelInit();
  const win = { ENABLE_ANALYTICS: 'host-value' };
  bridge(win, config.analyticsEnabled);
  assert.equal(win[FLAG], false);
  assert.equal(serverFlagScript(config.analyticsEnabled), `<script>window.${FLAG} = false;</script>`);

  const effect = analyticsEffect(config.analyticsEnabled);
  assert.equal(effect.appended.length, 0, 'no external GA script may be loaded');
  assert.equal(effect.calls.length, 0, 'no GA config or app_start event may be sent');
  assert.equal(effect.userId, 'test-user-id');
});

test('explicitly enabled: namespaced true propagates and existing analytics works', async () => {
  const { config } = await loadTs('src/config/index.ts', 'enabled-config');
  config.setConfig({ analyticsEnabled: true });
  assert.equal(config.analyticsEnabled, true);

  const { bridge } = controlPanelInit();
  const win = {};
  bridge(win, config.analyticsEnabled);
  assert.equal(win[FLAG], true);
  assert.equal(serverFlagScript(config.analyticsEnabled), `<script>window.${FLAG} = true;</script>`);

  const effect = analyticsEffect(config.analyticsEnabled);
  assert.equal(effect.appended.length, 1, 'GA script must still load when enabled');
  assert.match(effect.appended[0].src, /googletagmanager\.com\/gtag\/js/);
  assert.ok(effect.calls.some((args) => args[0] === 'config' && args[2]?.user_id === 'test-user-id'));
  assert.ok(effect.calls.some((args) => args[0] === 'event' && args[1] === 'app_start'));
});

test('default configuration remains enabled without setConfig', async () => {
  const { config } = await loadTs('src/config/index.ts', 'default-config');
  assert.equal(config.analyticsEnabled, true);
  const { bridge } = controlPanelInit();
  const win = {};
  bridge(win, config.analyticsEnabled);
  assert.equal(win[FLAG], true);
});

test('initialization timing: control-panel flag is set before navigation and React effect', () => {
  const { runner } = controlPanelInit();
  const initIndex = runner.indexOf('await tcPage.addInitScript(');
  const gotoIndex = runner.indexOf('await tcPage.goto(');
  assert.ok(initIndex !== -1 && gotoIndex !== -1 && initIndex < gotoIndex,
    'flag must be registered before control-panel navigation');

  const server = read('src/utils/server.ts');
  assert.match(server, /html\.replace\('<\/head>', `\$\{configScript\}<\/head>`/,
    'server must inject the flag into <head> before the React application initializes');
  assert.ok(server.indexOf('const configScript') < server.indexOf("html.replace('</head>'"),
    'server must build the flag before injecting it');
});

test('host application isolation: generic global is never written on the test page', () => {
  const { runner, bridge } = controlPanelInit();
  assert.ok(!runner.includes('ENABLE_ANALYTICS'), 'test.ts must not use the generic global');
  assert.ok(!runner.includes('await page.evaluate('), 'no generic initialization on the application page');
  assert.equal((runner.match(/await page\.addInitScript\(/g) || []).length, 1,
    'only the test-builder UI init script may be registered on the application page');

  const host = { ENABLE_ANALYTICS: false, dataLayer: [{ host: true }] };
  bridge(host, false);
  assert.equal(host.ENABLE_ANALYTICS, false, 'host analytics flag must remain untouched');
  assert.equal(host.dataLayer.length, 1, 'host analytics state must remain untouched');
  assert.equal(host[FLAG], false);

  for (const rel of [
    'src/test.ts', 'src/utils/server.ts', 'src/utils/analytics.ts',
    'src/control-panel-ui/components/Analytics.tsx',
  ]) {
    assert.ok(!read(rel).includes('window.ENABLE_ANALYTICS'), `${rel} still uses the generic global`);
  }
});

test('tracking utility: disabled suppresses all events, enabled permits them, absent flag uses default', async () => {
  const { trackEvent } = await loadTs('src/utils/analytics.ts', 'tracking-utility');
  const calls = [];
  globalThis.window = { [FLAG]: false, gtag: (...args) => calls.push(args) };
  for (const event of [
    'app_start', 'app_external_link_click', 'app_create_jira_ticket_click',
    'confirmation_failed', 'confirmation_skip_step', 'test_started', 'test_result',
  ]) {
    trackEvent(event);
  }
  assert.equal(calls.length, 0, 'disabled configuration must suppress every Cyborg event');

  globalThis.window[FLAG] = true;
  trackEvent('confirmation_failed', { manual: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1], 'confirmation_failed');

  delete globalThis.window[FLAG];
  trackEvent('app_external_link_click');
  assert.equal(calls.length, 2, 'absent setting must preserve the expected default-enabled behavior');
  delete globalThis.window;
});

test('real-browser network interception', playwrightAvailable && controlPanelBuilt ? {} : { skip: 'Playwright package or control-panel-build output not available; real-browser verification not performed' }, async () => {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const seen = [];
    await context.route(/googletagmanager\.com|google-analytics\.com/, (route) => {
      seen.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    const builtHtml = fs.readFileSync(path.join(root, 'control-panel-build', 'index.html'), 'utf8');
    const injectedHtml = builtHtml.replace('</head>', `<script>window.${FLAG} = false;</script></head>`);
    await page.setContent(injectedHtml);
    await page.waitForTimeout(1500);
    assert.equal(seen.length, 0, 'disabled configuration must generate no analytics network requests');
    const flagValue = await page.evaluate(() => window.__CYBORG_TESTS_ANALYTICS_ENABLED__);
    assert.equal(flagValue, false, 'React runtime must observe the namespaced disabled flag');
  } finally {
    await browser.close();
  }
});
