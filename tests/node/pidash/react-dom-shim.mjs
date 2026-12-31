class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    this.key = init.key;
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.altKey = Boolean(init.altKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.isComposing = Boolean(init.isComposing);
    this.repeat = Boolean(init.repeat);
    this.keyCode = init.keyCode ?? 0;
    this.defaultPrevented = false;
    this.cancelBubble = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
}

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.tagName = nodeType === 1 ? nodeName : undefined;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this.listeners = new Map();
  }
  appendChild(child) { this.childNodes.push(child); child.parentNode = this; return child; }
  removeChild(child) { this.childNodes = this.childNodes.filter((item) => item !== child); child.parentNode = null; return child; }
  replaceChildren(...children) { this.childNodes = []; for (const child of children) this.appendChild(child); }
  insertBefore(child, before) {
    const index = this.childNodes.indexOf(before);
    this.childNodes.splice(index < 0 ? 0 : index, 0, child);
    child.parentNode = this;
    return child;
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter((item) => item !== listener));
  }
  dispatchEvent(event) {
    if (!event.target) Object.defineProperty(event, "target", { value: this });
    Object.defineProperty(event, "currentTarget", { value: this, configurable: true });
    for (const listener of this.listeners.get(event.type) || []) listener.call(this, event);
    if (event.bubbles && !event.cancelBubble) this.parentNode?.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  contains(node) { return node === this || this.childNodes.some((child) => child.contains?.(node)); }
  getRootNode() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }
  get isConnected() {
    return this.getRootNode() === this.ownerDocument;
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  get nodeValue() { return this.nodeType === 3 ? this.data : null; }
  set nodeValue(value) { if (this.nodeType === 3) this.data = String(value); }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map((child) => child.textContent).join(""); }
  set textContent(value) {
    if (this.nodeType === 3) { this.data = String(value); return; }
    this.childNodes = value ? [this.ownerDocument.createTextNode(String(value))] : [];
    for (const child of this.childNodes) child.parentNode = this;
  }
}

class FakeElement extends FakeNode {
  constructor(tag, ownerDocument) {
    super(1, String(tag).toUpperCase(), ownerDocument);
    this.style = {
      setProperty(name, value) { this[name] = String(value); },
      removeProperty(name) { delete this[name]; },
    };
    this.attributes = new Map();
    if (this.tagName === "OPTION") {
      this._selected = false;
      Object.defineProperty(this, "selected", {
        configurable: true,
        enumerable: true,
        get() {
          return this._selected;
        },
        set(v) {
          const next = Boolean(v);
          this._selected = next;
          if (next) {
            let parent = this.parentNode;
            while (parent && parent.tagName !== "SELECT") parent = parent.parentNode;
            if (parent && !parent.multiple && !parent.hasAttribute("multiple")) {
              for (const opt of parent.options) {
                if (opt !== this) opt._selected = false;
              }
            }
          }
        },
      });
      Object.defineProperty(this, "value", {
        configurable: true,
        enumerable: true,
        get() {
          return this.getAttribute("value") ?? this.textContent;
        },
        set(v) {
          this.setAttribute("value", String(v));
        },
      });
    } else if (this.tagName === "SELECT") {
      this._value = undefined;
      Object.defineProperty(this, "value", {
        configurable: true,
        enumerable: true,
        get() {
          const selected = this.options.find((opt) => opt.selected === true);
          if (selected) return selected.value;
          return this._value ?? this.options[0]?.value ?? "";
        },
        set(v) {
          const next = String(v);
          this._value = next;
          for (const opt of this.options) {
            opt.selected = opt.value === next;
          }
        },
      });
    } else if (this.tagName === "INPUT") {
      Object.defineProperty(this, "type", {
        configurable: true,
        enumerable: true,
        get() {
          return this.getAttribute("type") ?? "text";
        },
        set(v) {
          this.setAttribute("type", String(v));
        },
      });
    }
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  get options() {
    const collect = (node) => {
      const out = [];
      for (const child of node.childNodes || []) {
        if (child.tagName === "OPTION") out.push(child);
        else out.push(...collect(child));
      }
      return out;
    };
    return collect(this);
  }
  focus() { this.ownerDocument.activeElement = this; }
  matches() { return false; }
  getAnimations() { return []; }
  getBoundingClientRect() { return { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 }; }
}

export function installReactDomShim() {
  const document = new FakeNode(9, "#document", null);
  document.ownerDocument = document;
  document.activeElement = null;
  document.oninput = null;
  document.createElement = (tag) => new FakeElement(tag, document);
  document.createElementNS = (_ns, tag) => document.createElement(tag);
  document.createTextNode = (text) => {
    const node = new FakeNode(3, "#text", document);
    node.data = String(text);
    return node;
  };
  document.head = document.createElement("head");
  document.body = document.createElement("body");
  document.documentElement = document.createElement("html");
  // For applyTheme().
  Object.assign(document.documentElement, { classList: { toggle() {} }, dataset: {}, style: {} });
  document.head.parentNode = document.documentElement;
  document.body.parentNode = document;
  document.documentElement.parentNode = document;
  document.defaultView = globalThis;

  const windowListeners = new Map();
  globalThis.addEventListener = (type, listener) => {
    const list = windowListeners.get(type) || [];
    list.push(listener);
    windowListeners.set(type, list);
  };
  globalThis.removeEventListener = (type, listener) => {
    windowListeners.set(type, (windowListeners.get(type) || []).filter((item) => item !== listener));
  };
  globalThis.dispatchEvent = (event) => {
    for (const listener of [...(windowListeners.get(event.type) || [])]) listener.call(globalThis, event);
    return !event.defaultPrevented;
  };
  globalThis.StorageEvent = class StorageEvent extends FakeEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.key = init.key ?? null;
      this.newValue = init.newValue ?? null;
      this.oldValue = init.oldValue ?? null;
    }
  };
  globalThis.window = globalThis;
  globalThis.document = document;
  globalThis.Node = FakeNode;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeElement;
  globalThis.HTMLIFrameElement = class {};
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.Event = FakeEvent;
  globalThis.MouseEvent = FakeEvent;
  globalThis.KeyboardEvent = FakeEvent;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.innerWidth = 1200;
  globalThis.innerHeight = 800;
  globalThis.getComputedStyle = () => ({
    getPropertyValue: () => "",
    direction: "ltr",
    transitionDuration: "0s",
    transitionDelay: "0s",
    animationName: "none",
    animationDuration: "0s",
    animationDelay: "0s",
  });
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const container = document.createElement("div");
  container.parentNode = document.body;
  document.body.childNodes.push(container);
  return { container, document };
}

export function elements(root, tag) {
  const found = [];
  const visit = (node) => {
    if (!tag || node.tagName === tag.toUpperCase()) found.push(node);
    for (const child of node.childNodes || []) visit(child);
  };
  visit(root);
  return found;
}
