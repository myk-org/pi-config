import { createElement } from "react";

export function useFileTree() {
  return { model: { resetPaths() {}, setGitStatus() {} } };
}

export function FileTree() {
  return null;
}

const EMPTY_SELECTION = [];
export function useFileTreeSelection() {
  return EMPTY_SELECTION;
}
