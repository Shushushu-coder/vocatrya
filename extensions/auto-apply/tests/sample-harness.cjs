const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const contentSource = fs.readFileSync(path.join(root, 'src/content.js'), 'utf8');
const fixtureHelperSource = fs.readFileSync(path.join(root, 'tests/browser/fixtures/fixture-helpers.js'), 'utf8');
const profileV2 = JSON.parse(fs.readFileSync(path.join(root, 'sample-profile.json'), 'utf8')).profileV2;

const SAMPLES = [
  { id: 'moka', file: 'moka.html', hostname: 'example.mokahr.com', adapter: 'moka' },
  { id: 'beisen', file: 'beisen-italentx.html', hostname: 'example.italent.cn', adapter: 'beisen' },
  { id: 'feishu', file: 'feishu-jobs.html', hostname: 'jobs.feishu.cn', adapter: 'feishu-jobs' }
];

function patchVisibilityAndTimers(window) {
  window.CSS = window.CSS || { escape: (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&') };
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return { x: 0, y: 0, width: 160, height: 28, top: 0, left: 0, right: 160, bottom: 28 };
  };
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  const realSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...args) => realSetTimeout(callback, Math.min(Number(delay) || 0, 5), ...args);
}

function installChromeStub(window) {
  const listeners = [];
  window.chrome = {
    runtime: {
      lastError: undefined,
      onMessage: {
        addListener(fn) { listeners.push(fn); },
        removeListener(fn) {
          const index = listeners.indexOf(fn);
          if (index >= 0) listeners.splice(index, 1);
        }
      },
      sendMessage(message, callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        if (message?.type === 'OJAF_GET_SETTINGS') {
          done({ ok: true, data: { profileV2, settings: {} } });
          return;
        }
        if (message?.type === 'OJAF_ANALYZE_PAGE_STRUCTURE' || message?.type === 'OJAF_MAP_FIELDS') {
          done({ ok: false, error: 'ai not configured in sample tests' });
          return;
        }
        done({ ok: true, data: null });
      }
    },
    storage: {
      local: {
        get(_key, callback) { callback({}); },
        set(_value, callback) { if (callback) callback(); }
      }
    }
  };
  return listeners;
}

function createHarness(sample) {
  const html = fs.readFileSync(path.join(root, 'tests/browser/fixtures', sample.file), 'utf8');
  const dom = new JSDOM(html, {
    url: `https://${sample.hostname}/campus/apply`,
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  patchVisibilityAndTimers(window);
  const listeners = installChromeStub(window);
  window.eval(fixtureHelperSource);
  window.__OJAF_FIXTURE_WIRE__(window.document);
  window.eval(contentSource);

  const send = (message) => new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, error: 'timeout' });
      }
    }, 30000);
    let hit = false;
    for (const listener of [...listeners]) {
      const result = listener(message, {}, (response) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(response);
        }
      });
      if (result === true) hit = true;
    }
    if (!hit && !settled) {
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: 'no listener' });
    }
  });

  return {
    dom,
    window,
    document: window.document,
    internals: window.__OJAF_AUTOFILL_INTERNALS__,
    send
  };
}

function selectValue(document, popupId) {
  const host = document.querySelector(`[data-popup="${popupId}"]`);
  if (!host) return '';
  const selected = host.querySelector('[data-selected-value]');
  return (host.getAttribute('data-value') || host.querySelector('input')?.value || selected?.textContent || '').trim().replace(/^请选择$/, '');
}

function rangeValues(block) {
  return Array.from(block.querySelectorAll('[data-fixture-date] input')).map((input) => input.value);
}

function failureNotes(result) {
  return (result?.results || []).filter((item) => !item.ok).map((item) => `${item.id}:${item.note}`).join(' | ');
}

async function startFill(harness) {
  const response = await harness.send({ type: 'OJAF_START_AUTOFILL' });
  assert.equal(response.ok, true, response.error || 'message transport failed');
  return response.data;
}


module.exports = { root, SAMPLES, createHarness, selectValue, rangeValues, failureNotes, startFill };
