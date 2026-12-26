#!/usr/bin/env bash
# Build pidash-ui and pidiff-ui dist/ for npm pack / publish.
# dist/ is gitignored; package.json files lists it so a pre-publish build ships.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STAGE_ROOT="${REPO_DIR}/.pi/tmp/ui-build.$$"
UI_DIRS=(
  extensions/pidash/pidash-ui
  extensions/pidiff/pidiff-ui
)

cleanup() {
  rm -rf "${STAGE_ROOT}"
}
trap cleanup EXIT

# pidiff-ui is an npm workspace: the root install covers it, usually without a node_modules of its own.
has_root_install() {
  [ "$1" = extensions/pidiff/pidiff-ui ] && [ -d "${REPO_DIR}/node_modules/vite" ]
}

build_ui() {
  local ui_dir="$1"
  local ui_name="${ui_dir//\//_}"
  local staging_dir="${STAGE_ROOT}/${ui_name}.staging"
  local old_dir="${STAGE_ROOT}/${ui_name}.old"
  echo "Building ${ui_dir}..." >&2
  cd "${REPO_DIR}/${ui_dir}"
  if [ ! -d node_modules ] && ! has_root_install "${ui_dir}"; then
    npm install --production=false >&2
  fi
  mkdir -p "${STAGE_ROOT}"
  rm -rf "${staging_dir}" "${old_dir}"
  npm run build -- --outDir "${staging_dir}" --emptyOutDir >&2
  # A page starts several workers. One with every language built in had 12 MB.
  if [ -n "$(find "${staging_dir}/assets" -name 'worker-*.js' -size +1024k)" ]; then
    echo "${ui_dir}: the worker script is larger than 1 MB; check worker.format in vite.config.ts" >&2
    return 1
  fi
  if [ -e dist ] || [ -L dist ]; then
    mv dist "${old_dir}"
  fi
  if ! mv "${staging_dir}" dist; then
    if [ -e "${old_dir}" ] || [ -L "${old_dir}" ]; then
      mv "${old_dir}" dist
    fi
    return 1
  fi
  rm -rf "${old_dir}"
}

for ui_dir in "${UI_DIRS[@]}"; do
  build_ui "${ui_dir}"
done

echo "UI builds complete." >&2
echo "  ${REPO_DIR}/extensions/pidash/pidash-ui/dist/index.html" >&2
echo "  ${REPO_DIR}/extensions/pidiff/pidiff-ui/dist/index.html" >&2
