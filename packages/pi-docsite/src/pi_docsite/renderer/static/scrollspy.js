(function() {
  var tocLinks = document.querySelectorAll('.toc-container a');
  if (tocLinks.length === 0) return;

  var headings = [];
  tocLinks.forEach(function(link) {
    var href = link.getAttribute('href');
    if (href && href.startsWith('#')) {
      var target = document.getElementById(href.substring(1));
      if (target) {
        headings.push({ element: target, link: link });
      }
    }
  });

  if (headings.length === 0) return;

  function getDocumentTop(el) {
    if (typeof el.getBoundingClientRect === 'function') {
      var rect = el.getBoundingClientRect();
      if (rect && (rect.height > 0 || rect.width > 0 || rect.top !== 0)) {
        return rect.top + window.scrollY;
      }
    }
    var top = 0;
    var node = el;
    while (node) {
      top += node.offsetTop || 0;
      node = node.offsetParent;
    }
    return top;
  }

  function updateActive() {
    var scrollPos = window.scrollY + 110;
    var current = headings[0];

    for (var i = 0; i < headings.length; i++) {
      if (getDocumentTop(headings[i].element) <= scrollPos) {
        current = headings[i];
      }
    }

    tocLinks.forEach(function(link) {
      link.classList.remove('active');
    });

    if (current) {
      current.link.classList.add('active');
    }
  }

  var ticking = false;
  window.addEventListener('scroll', function() {
    if (!ticking) {
      window.requestAnimationFrame(function() {
        updateActive();
        ticking = false;
      });
      ticking = true;
    }
  });

  updateActive();
})();
