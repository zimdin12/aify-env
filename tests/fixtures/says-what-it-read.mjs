// Preloaded into a client under test: writes every chunk its stdin hands over to the file AIFY_TEST_READ_LOG, once the
// client has dealt with it. So a test types the next key when the last one was read, and not after a guessed time.
import fs from "node:fs";

const emit = process.stdin.emit;
process.stdin.emit = function said(event, chunk, ...rest) {
  const answer = emit.call(this, event, chunk, ...rest);
  if (event === "data") fs.appendFileSync(process.env.AIFY_TEST_READ_LOG, chunk);
  return answer;
};
