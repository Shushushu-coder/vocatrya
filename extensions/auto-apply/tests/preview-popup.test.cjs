const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/popup.js'), 'utf8');

class PopupElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = {};
    this.dataset = {};
    this.attrs = {};
    this.className = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.type = '';
    this.classList = {
      add: () => {},
      remove: () => {},
      toggle: () => {}
    };
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  querySelectorAll(selector) {
    const result = [];
    const visit = (node) => {
      for (const child of node.children || []) {
        if (selector === "input[type='checkbox']" && child.type === 'checkbox') result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
}

function createPopupHarness() {
  const ids = [
    'status', 'openOptions', 'startAutofillBtn', 'previewAutofillBtn', 'previewFields',
    'confirmAutofillBtn', 'undoAutofillBtn', 'showProfilePanelBtn', 'clearMarksBtn',
    'vocatryaStatus', 'syncVocatryaBtn'
  ];
  const elements = new Map(ids.map((id) => [id, new PopupElement('button', id)]));
  elements.get('startAutofillBtn').textContent = '开始填写';
  const sentTabMessages = [];
  const document = {
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => new PopupElement(tag)
  };
  const chrome = {
    runtime: {
      lastError: undefined,
      openOptionsPage() {},
      sendMessage(_message, callback) { callback({ ok: false, error: 'offline' }); }
    },
    tabs: {
      query(_query, callback) { callback([{ id: 7 }]); },
      sendMessage(_tabId, message, callback) {
        sentTabMessages.push(message);
        if (message.type === 'OJAF_GET_RUNTIME_STATE') {
          callback({ ok: true, data: {} });
          return;
        }
        if (message.type === 'OJAF_PREVIEW_AUTOFILL') {
          callback({
            ok: true,
            data: {
              ok: true,
              preview: {
                fields: [
                  { candidateId: 'c_name', label: '姓名', value: '张三', willFill: true },
                  { candidateId: 'c_email', label: '邮箱', value: 'demo@example.com', willFill: true }
                ],
                counts: {}
              }
            }
          });
          return;
        }
        if (message.type === 'OJAF_CONFIRM_AUTOFILL') {
          callback({ ok: true, data: { ok: true, filled: 1, failed: 0, skipped: 0 } });
          return;
        }
        callback({ ok: true, data: {} });
      }
    },
    scripting: {
      executeScript(_options, callback) { callback(); }
    }
  };
  const context = {
    document,
    chrome,
    console,
    Promise,
    setTimeout,
    clearTimeout
  };
  vm.runInNewContext(source, context);
  return { elements, sentTabMessages };
}

async function waitFor(assertion, timeoutMs = 500) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  throw lastError || new Error('timeout');
}

test('popup preview renders checked subset controls and confirm sends only selected candidateIds', async () => {
  const { elements, sentTabMessages } = createPopupHarness();
  elements.get('previewAutofillBtn').listeners.click();
  await waitFor(() => {
    assert.equal(elements.get('previewFields').hidden, false);
    assert.equal(elements.get('previewFields').querySelectorAll("input[type='checkbox']").length, 2);
  });

  const checkboxes = elements.get('previewFields').querySelectorAll("input[type='checkbox']");
  assert.deepEqual(checkboxes.map((input) => input.dataset.candidateId), ['c_name', 'c_email']);
  assert.equal(checkboxes.every((input) => input.checked), true, '预览子集默认全部勾选');
  checkboxes[1].checked = false;
  checkboxes[1].listeners.change();

  elements.get('confirmAutofillBtn').listeners.click();
  await waitFor(() => {
    const confirmMessage = sentTabMessages.find((message) => message.type === 'OJAF_CONFIRM_AUTOFILL');
    assert.ok(confirmMessage, 'confirm message sent');
    assert.equal(JSON.stringify(confirmMessage.selectedCandidateIds), JSON.stringify(['c_name']));
  });
});

test('popup static markup keeps preview checklist container', () => {
  const html = fs.readFileSync(path.join(root, 'src/popup.html'), 'utf8');
  assert.match(html, /id="previewFields"/);
  assert.match(source, /selectedCandidateIds/);
});
