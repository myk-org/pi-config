import { createElement } from "react";

export function FileDiff(props) {
  if (typeof globalThis.__onFileDiffRender === "function") {
    globalThis.__onFileDiffRender(props);
  }
  return null;
}

export function WorkerPoolContextProvider({ children }) {
  return children ?? null;
}

/** Records what the app sets on the shared highlighter. */
export function useWorkerPool() {
  return globalThis.__pidiffWorkerPool;
}
