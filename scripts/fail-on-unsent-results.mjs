/**
 * Loaded into every test process by `run-guarded-tests.mjs` (#2389). A test file sends its results through its
 * stdout. When it exits before all of them are sent, Node's test runner counts fewer tests and still passes.
 */
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

/** Makes the process fail when it exits with unsent results. */
export function failOnUnsentResults(proc) {
  proc.on("exit", function failOnUnsent() {
    const unsent = proc.stdout.writableLength;
    if (unsent === 0) return;
    proc.exitCode = 1;
    proc.stderr.write(`${proc.argv[1]}: exited with ${unsent} bytes of test results unsent, so results are lost (process.exit in a test?)\n`);
  });
}

// Programs that a test starts inherit the variable, but they are no test files.
if (process.env.NODE_TEST_CONTEXT && TEST_FILE.test(process.argv[1] ?? "")) failOnUnsentResults(process);
