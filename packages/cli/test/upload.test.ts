// --file's note that the file leaves this machine: only for a host that isn't a local address.
// Run with `npm run test:upload` (with the end-to-end checks in upload.test.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";
import { uploadNote } from "../src/uploadnote.ts";

test("no note for a local address", () => {
  for (const url of ["http://localhost:3000/a", "http://127.0.0.1/a", "http://[::1]:8080/", "http://0.0.0.0:5173/"]) {
    assert.equal(uploadNote(url, { paths: ["/x/a.png"] }), null, url);
  }
});

test("any other host: names the files and the host, and the 3-run etiquette", () => {
  assert.equal(
    uploadNote("https://app.example.com/a", { paths: ["/x/a.png", "/y/b.pdf"] }),
    "Note: --file sends a.png, b.pdf to app.example.com's server on every run (it isn't a local address). On an app that isn't yours, keep to 3 runs."
  );
  // A local-looking name that isn't a local address still gets the note.
  assert.match(uploadNote("https://localhost.example.com/", { paths: ["/x/a.png"] }) ?? "", /^Note: --file sends a\.png to localhost\.example\.com's server/);
});
