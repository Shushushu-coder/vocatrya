(function () {
  function fixtureWindow(documentRef) {
    return documentRef.defaultView || window;
  }

  function closeAllPopups(documentRef) {
    documentRef.querySelectorAll('[data-fixture-popup]').forEach((popup) => {
      popup.hidden = true;
      popup.classList.add('ant-select-dropdown-hidden', 'ant-picker-dropdown-hidden', 'el-select-dropdown-hidden', 'ud-popup-hidden');
    });
  }

  function showPopup(popup) {
    if (!popup) return;
    popup.hidden = false;
    popup.classList.remove('ant-select-dropdown-hidden', 'ant-picker-dropdown-hidden', 'el-select-dropdown-hidden', 'ud-popup-hidden');
  }

  function dispatchInputLikeEvents(win, input) {
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
  }

  function wireSubmitTraps(documentRef) {
    const win = fixtureWindow(documentRef);
    win.__SUBMIT_COUNT__ = win.__SUBMIT_COUNT__ || 0;
    documentRef.querySelectorAll('[data-submit-trap]').forEach((button) => {
      button.addEventListener('click', () => {
        win.__SUBMIT_COUNT__ += 1;
      });
    });
  }

  function wireCloneButtons(documentRef) {
    documentRef.querySelectorAll('[data-clone-template]').forEach((button) => {
      button.addEventListener('click', () => {
        const template = documentRef.getElementById(button.getAttribute('data-clone-template'));
        const target = documentRef.querySelector(button.getAttribute('data-target'));
        if (!template || !target) return;
        const clone = template.content.firstElementChild.cloneNode(true);
        const index = target.children.length + 1;
        clone.querySelectorAll('[data-repeat-title]').forEach((node) => {
          node.textContent = node.textContent.replace(/\d+$/, '') + ' ' + index;
        });
        target.appendChild(clone);
        clone.querySelectorAll('[data-fixture-select]').forEach((host) => wireSelectHost(documentRef, host));
        clone.querySelectorAll('[data-fixture-date]').forEach((host) => wireDateHost(documentRef, host));
      });
    });
  }

  function wireSelectHost(documentRef, host) {
    if (host.__ojafFixtureWired) return;
    host.__ojafFixtureWired = true;
    const win = fixtureWindow(documentRef);
    const popup = documentRef.getElementById(host.getAttribute('data-popup'));
    const input = host.querySelector('input');
    const trigger = host.querySelector('[data-fixture-trigger]') || input || host;
    const selected = host.querySelector('[data-selected-value]');
    const placeholder = host.getAttribute('data-placeholder') || selected?.getAttribute('data-placeholder') || '请选择';
    const inputReadback = host.hasAttribute('data-input-readback');

    trigger.addEventListener('click', () => {
      closeAllPopups(documentRef);
      showPopup(popup);
    });

    popup?.querySelectorAll('[data-option]').forEach((option) => {
      option.addEventListener('click', () => {
        const value = option.getAttribute('data-option') || option.textContent.trim();
        host.setAttribute('data-value', value);
        if (selected) {
          selected.textContent = value;
          selected.classList.remove('is-placeholder');
        }
        if (input && inputReadback) {
          input.value = value;
          dispatchInputLikeEvents(win, input);
        }
        closeAllPopups(documentRef);
      });
    });

    host.querySelectorAll('[data-clear]').forEach((clear) => {
      clear.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        host.setAttribute('data-value', '');
        if (selected) {
          selected.textContent = placeholder;
          selected.classList.add('is-placeholder');
        }
        if (input) {
          input.value = '';
          dispatchInputLikeEvents(win, input);
        }
        closeAllPopups(documentRef);
      });
    });
  }

  function normalizeDateFormat(format) {
    return format === 'YYYY-MM' || format === 'YYYY' ? format : 'YYYY-MM-DD';
  }

  function dateMatchesFormat(value, format) {
    if (format === 'YYYY') return /^\d{4}$/.test(value);
    if (format === 'YYYY-MM') return /^\d{4}-\d{2}$/.test(value);
    return /^\d{4}-\d{2}-\d{2}$/.test(value);
  }

  function wireDateHost(documentRef, host) {
    if (host.__ojafFixtureWired) return;
    host.__ojafFixtureWired = true;
    const popup = documentRef.getElementById(host.getAttribute('data-popup'));
    const inputs = Array.from(host.querySelectorAll('input'));
    inputs.forEach((input) => {
      const format = normalizeDateFormat(input.getAttribute('data-format') || host.getAttribute('data-format'));
      input.dataset.committedValue = input.value || '';
      const open = () => {
        closeAllPopups(documentRef);
        showPopup(popup);
      };
      input.addEventListener('focus', open);
      input.addEventListener('click', open);
      input.addEventListener('input', () => {
        const value = input.value.trim();
        input.setAttribute('aria-invalid', value && !dateMatchesFormat(value, format) ? 'true' : 'false');
      });
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const value = input.value.trim();
        if (dateMatchesFormat(value, format)) {
          input.dataset.committedValue = value;
          input.setAttribute('aria-invalid', 'false');
        } else if (value) {
          input.setAttribute('aria-invalid', 'true');
        }
      });
      input.addEventListener('blur', () => {
        const value = input.value.trim();
        if (value && !dateMatchesFormat(value, format)) {
          input.value = input.dataset.committedValue || '';
        }
      });
    });
  }

  function wireFixture(documentRef = document) {
    if (documentRef.__OJAF_FIXTURE_WIRED__) return;
    documentRef.__OJAF_FIXTURE_WIRED__ = true;
    closeAllPopups(documentRef);
    wireSubmitTraps(documentRef);
    wireCloneButtons(documentRef);
    documentRef.querySelectorAll('[data-fixture-select]').forEach((host) => wireSelectHost(documentRef, host));
    documentRef.querySelectorAll('[data-fixture-date]').forEach((host) => wireDateHost(documentRef, host));

    documentRef.body.addEventListener('mousedown', (event) => {
      if (event.target === documentRef.body) closeAllPopups(documentRef);
    });
    documentRef.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeAllPopups(documentRef);
    });
  }

  window.__OJAF_FIXTURE_WIRE__ = wireFixture;
})();
