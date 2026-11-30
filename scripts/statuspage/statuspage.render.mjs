import * as fs from "node:fs";

// Pre-render the status page's own JS against a stub DOM so the served HTML already contains
// every rendered section (readable with curl, grep, and verify_statuspage.py without JS).
// The page's <script> body arrives on stdin (argv would hit MAX_ARG_STRLEN); argv[2] is also
// accepted for small inputs. Returns JSON containing every rendered container's innerHTML.
const nodes = {};
const makeNode = (id) => ({
  id,
  innerHTML: "",
  textContent: "",
  className: "",
  href: "",
  attributes: {},
  style: {},
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "href") this.href = String(value);
  },
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  },
  addEventListener: () => {},
});

global.document = {
  getElementById: (id) => (nodes[id] ||= makeNode(id)),
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelectorAll: () => [],
  title: "",
};
global.window = {
  location: { protocol: "file:", pathname: "/", search: "", hash: "", href: "file:///index.html" },
  addEventListener: () => {},
  removeEventListener: () => {},
};
global.location = global.window.location;
global.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};
global.EventSource = function EventSource() {
  return {
    addEventListener: () => {},
    close: () => {},
    readyState: 2,
  };
};
global.EventSource.CLOSED = 2;
global.setInterval = () => 0;
global.clearInterval = () => {};
global.setTimeout = () => 0;
global.clearTimeout = () => {};
global.fetch = () => new Promise(() => {});

const source = process.argv[2] ?? fs.readFileSync(0, "utf8");
new Function(source)();
process.stdout.write(
  JSON.stringify({
    page_title: (nodes["page-title"] || {}).innerHTML || "",
    meta: (nodes.meta || {}).innerHTML || "",
    podman_build: (nodes["podman-build"] || {}).innerHTML || "",
    prs: (nodes.prs || {}).innerHTML || "",
    stage: (nodes.stage || {}).innerHTML || "",
    attention: (nodes.attention || {}).innerHTML || "",
    running_agents: (nodes["running-agents"] || {}).innerHTML || "",
    coms_peers: (nodes["coms-peers"] || {}).innerHTML || "",
    open_issues: (nodes["open-issues"] || {}).innerHTML || "",
    merged: (nodes.merged || {}).innerHTML || "",
    no_pr: (nodes["no-pr"] || {}).innerHTML || "",
    favicon: (nodes["statuspage-favicon"] || {}).href || "",
  }),
);
