(function() {
  var ICON_COPY =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="5.5" y="5.5" width="8" height="9" rx="1.5"/>' +
    '<path d="M10.5 3.5v-1a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h1"/></svg>';
  var ICON_OK =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M2.5 8.5l3.5 3.5 7-8"/></svg>';
  var ICON_FAIL =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function setIcon(btn, icon, label) {
    btn.innerHTML = icon;
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function flash(btn, icon, label, backTo, backLabel) {
    setIcon(btn, icon, label);
    btn.classList.add('copied');
    setTimeout(function() {
      setIcon(btn, backTo, backLabel);
      btn.classList.remove('copied');
    }, 2000);
  }

  function writeClipboard(text, onOk, onFail) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onOk).catch(function() {
        fallbackCopy(text, onOk, onFail);
      });
    } else {
      fallbackCopy(text, onOk, onFail);
    }
  }

  function fallbackCopy(text, onOk, onFail) {
    var textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (e) {
      ok = false;
    }
    document.body.removeChild(textarea);
    if (ok) onOk();
    else onFail();
  }

  document.querySelectorAll('pre').forEach(function(pre) {
    var block = pre.closest('.code-block');
    var header = block ? block.querySelector('.code-header') : null;
    var host = header || pre;

    // Idempotent: re-running never stacks buttons.
    var existing = host.querySelector('.copy-btn');
    if (existing) existing.remove();

    var btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.type = 'button';
    setIcon(btn, ICON_COPY, 'Copy code');
    btn.addEventListener('click', function() {
      var code = pre.querySelector('code');
      var text = code ? code.textContent : pre.textContent;
      writeClipboard(
        text,
        function() { flash(btn, ICON_OK, 'Copied', ICON_COPY, 'Copy code'); },
        function() { flash(btn, ICON_FAIL, 'Copy failed', ICON_COPY, 'Copy code'); }
      );
    });

    if (header) {
      header.appendChild(btn);
    } else {
      pre.style.position = 'relative';
      pre.appendChild(btn);
    }
  });

  // Also wire one-click copy pills (e.g. hero install command on index.html).
  document.querySelectorAll('[data-copy-text]').forEach(function(btn) {
    if (btn.getAttribute('data-copy-bound') === 'true') return;
    btn.setAttribute('data-copy-bound', 'true');
    var original = btn.textContent;
    var resetTimer = null;
    btn.addEventListener('click', function() {
      var text = btn.getAttribute('data-copy-text') || '';
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
      writeClipboard(
        text,
        function() {
          btn.textContent = 'Copied';
          btn.classList.add('copied');
          resetTimer = setTimeout(function() {
            btn.textContent = original;
            btn.classList.remove('copied');
            resetTimer = null;
          }, 1800);
        },
        function() {
          btn.textContent = 'Failed';
          resetTimer = setTimeout(function() {
            btn.textContent = original;
            resetTimer = null;
          }, 1800);
        }
      );
    });
  });
})();
