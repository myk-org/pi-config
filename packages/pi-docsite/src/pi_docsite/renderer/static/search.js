(function() {
  var overlay = document.createElement('div');
  overlay.className = 'search-modal-overlay';
  overlay.innerHTML = '<div class="search-modal">' +
    '<input type="text" class="search-modal-input" placeholder="Search documentation..." autofocus />' +
    '<div class="search-modal-results"></div>' +
    '<div class="search-modal-footer"><kbd>Esc</kbd> to close &nbsp; <kbd>&#x2191;&#x2193;</kbd> to navigate &nbsp; <kbd>Enter</kbd> to open</div>' +
    '</div>';
  document.body.appendChild(overlay);

  var input = overlay.querySelector('.search-modal-input');
  var results = overlay.querySelector('.search-modal-results');
  var selectedIdx = -1;
  var index = Array.isArray(window.__DOCS_SEARCH_INDEX__) ? window.__DOCS_SEARCH_INDEX__ : null;
  var indexError = null;
  var indexStatus = null;
  var onFileProtocol = location.protocol === 'file:';
  if (!index) {
    fetch('search-index.json').then(function(r) {
      if (!r.ok) { indexStatus = r.status; throw new Error('HTTP ' + r.status); }
      return r.json();
    }).then(function(searchIndex) {
      index = searchIndex;
      console.debug('[docs] search index loaded:', searchIndex.length, 'entries');
      if (typeof render === 'function' && input.value.trim()) render();
    }).catch(function(err) {
      indexError = err;
      console.error('[docs] search index unavailable:', err,
        onFileProtocol
          ? '— serve the site over HTTP, or build it with the search index inlined.'
          : (indexStatus
              ? '— the server answered HTTP ' + indexStatus + ' for search-index.json; the index may be fine.'
              : '— search-index.json could not be fetched or parsed; check the network and rebuild if it persists.'));
      if (typeof render === 'function' && input.value.trim()) render();
    });
  }

  function openModal() {
    overlay.classList.add('active');
    input.value = '';
    results.innerHTML = '';
    selectedIdx = -1;
    setTimeout(function() { input.focus(); }, 50);
  }

  function closeModal() {
    overlay.classList.remove('active');
  }

  document.addEventListener('keydown', function(e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openModal();
    }
    if (e.key === 'Escape') closeModal();
  });

  overlay.addEventListener('click', function(e) {
    if (e.target === overlay) closeModal();
  });

  var sidebarSearch = document.getElementById('search-input');
  if (sidebarSearch) {
    sidebarSearch.addEventListener('focus', function(e) {
      e.preventDefault();
      this.blur();
      openModal();
    });
  }

  var topBarSearch = document.getElementById('search-trigger');
  if (topBarSearch) {
    topBarSearch.addEventListener('click', function(e) {
      e.preventDefault();
      openModal();
    });
  }

  function render() {
    var q = input.value.toLowerCase().trim();
    results.innerHTML = '';
    selectedIdx = -1;
    if (!q) return;

    if (!index) {
      var err = document.createElement('div');
      err.className = 'search-no-results';
      if (!indexError) {
        err.textContent = 'Loading search index...';
      } else if (onFileProtocol) {
        err.textContent = 'Search needs the site served over HTTP (opening the file directly blocks it).';
      } else if (indexStatus === 404) {
        err.textContent = 'Search index not found — rebuild the site.';
      } else if (indexStatus === 401 || indexStatus === 403 || (indexStatus >= 400 && indexStatus < 500 && indexStatus !== 408 && indexStatus !== 429)) {
        err.textContent = 'Search index unavailable (HTTP ' + indexStatus + '). Check the site\'s access configuration.';
      } else if (indexStatus) {
        err.textContent = 'Search index unavailable (HTTP ' + indexStatus + '). Try again shortly.';
      } else {
        err.textContent = 'Search index could not be loaded (network error or invalid index).';
      }
      results.appendChild(err);
      return;
    }

    var matches = index.filter(function(item) {
      return item.title.toLowerCase().includes(q)
        || (item.description && item.description.toLowerCase().includes(q))
        || item.content.toLowerCase().includes(q);
    }).slice(0, 10);

    matches.forEach(function(m) {
      var div = document.createElement('a');
      div.href = m.slug + '.html';
      div.className = 'search-result-item';

      var head = document.createElement('span');
      head.className = 'search-result-head';

      var title = document.createElement('span');
      title.className = 'search-result-title';
      title.textContent = m.title;
      head.appendChild(title);

      if (m.group) {
        var grp = document.createElement('span');
        grp.className = 'search-result-group';
        grp.textContent = m.group;
        head.appendChild(grp);
      }
      div.appendChild(head);

      var preview = document.createElement('span');
      preview.className = 'search-result-preview';
      var contentIdx = m.content.toLowerCase().indexOf(q);
      if (contentIdx >= 0) {
        var start = Math.max(0, contentIdx - 40);
        var end = Math.min(m.content.length, contentIdx + q.length + 70);
        var rawSnippet = m.content.substring(start, end)
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .replace(/[*`#|>]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        var snippet = (start > 0 ? '...' : '') + rawSnippet + (end < m.content.length ? '...' : '');
        preview.textContent = snippet;
      } else if (m.description) {
        preview.textContent = m.description;
      }
      div.appendChild(preview);
      results.appendChild(div);
    });

    if (matches.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'search-no-results';
      empty.textContent = 'No results found';
      results.appendChild(empty);
    }
  }

  input.addEventListener('input', render);

  input.addEventListener('keydown', function(e) {
    var items = results.querySelectorAll('.search-result-item');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIdx = Math.min(selectedIdx + 1, items.length - 1);
      items.forEach(function(item, i) { item.classList.toggle('selected', i === selectedIdx); });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIdx = Math.max(selectedIdx - 1, 0);
      items.forEach(function(item, i) { item.classList.toggle('selected', i === selectedIdx); });
    } else if (e.key === 'Enter' && selectedIdx >= 0 && items[selectedIdx]) {
      window.location.href = items[selectedIdx].href;
    }
  });
})();
