import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { passClient } from "../packages/sdk/bin/pass-client.mjs";
import { openPassState, passFile, readPassState } from "../packages/sdk/bin/pass-state.mjs";
import { startPassesServer } from "./fixtures/passes-server.mjs";

const server = "https://app.commish.sh";

test("the sign-in is a private file of the person, one for each server", (t) => {
  const home = mkdtempSync(join(tmpdir(), "commish-pass-state-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {};
  const file = passFile(server, server, { env, home });
  assert.equal(join(file.root, file.name), join(home, ".config/commish/passes.json"));
  assert.equal(
    passFile("https://app.example.com", server, { env, home }).name,
    "commish/passes-app.example.com.json",
  );
  assert.equal(
    passFile(server, server, { env: { XDG_CONFIG_HOME: "relative" }, home }).root,
    file.root,
  );

  const state = openPassState(file, server);
  assert.equal(state.key, null);
  assert.equal(readPassState(file, server), null);
  state.renew();
  assert.match(state.key, /^cm_term_[\w-]{43}$/);
  assert.equal(statSync(join(file.root, file.name)).mode & 0o777, 0o600);
  const first = state.key;
  state.allowed(null);
  assert.equal(openPassState(file, server).key, first);
  assert.equal(openPassState(file, server).signedIn, true);
  state.renew();
  assert.notEqual(state.key, first);
  assert.equal(state.signedIn, true);

  // More codes than the file may hold are asked for again, and nothing else is lost.
  const pass = { requestId: "a", person: "Maya Chen" };
  state.start({ ...pass, codes: Array(1_000).fill("x".repeat(100)) });
  const { at, ...kept } = openPassState(file, server).unfinished("maya chen ");
  assert.deepEqual(kept, { ...pass, codes: [] });
  assert.equal(Date.now() - Date.parse(at) < 10_000, true);
  assert.equal(state.unfinished("Sam Rivera"), null);

  // Another command wrote in between. Both changes stay.
  const other = openPassState(file, server);
  other.start({ requestId: "b", person: "Sam Rivera", codes: [] });
  state.finish("a");
  // The same for a new key: one that another command just got is never thrown away.
  const slow = openPassState(file, server);
  state.renew();
  const fresh = state.key;
  assert.equal(slow.renew(), false);
  assert.equal(slow.key, fresh);
  state.allowed(null);
  assert.equal(openPassState(file, server).key, fresh);
  assert.equal(state.unfinished().requestId, "b");
  assert.equal(openPassState(file, server).unfinished("Maya Chen"), null);

  // Someone signed out meanwhile. The one still running starts over, and doesn't break.
  const late = openPassState(file, server);
  state.clear();
  assert.equal(readPassState(file, server), null);
  late.allowed(null);
  late.finish("b");
  assert.notEqual(late.key, fresh);
  assert.deepEqual([late.signedIn, late.unfinished()], [false, null]);

  // Someone signed out and in again meanwhile. The new key and its page stay.
  const before = openPassState(file, server);
  late.clear();
  late.renew();
  const page = {
    id: "2345abcdefgh",
    url: `${server}/passes/2345abcdefgh`,
    code: "2345-ABCD",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    asked: "null",
    requestId: null,
  };
  assert.equal(late.asked(page), true);
  before.allowed(null);
  const now = openPassState(file, server);
  assert.deepEqual([now.key, now.request, now.signedIn], [late.key, page, false]);
  assert.equal(late.renew(), true);
});

test("a sign-in that something else changed is named, and never sent", (t) => {
  const home = mkdtempSync(join(tmpdir(), "commish-pass-state-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = passFile(server, server, { env: {}, home });
  openPassState(file, server).renew();
  const path = join(file.root, file.name);
  const body = readFileSync(path, "utf8");
  for (const broken of [
    "{",
    body.replace("cm_term_", "cm_live_"),
    body.replace(server, "https://elsewhere.example"),
  ]) {
    writeFileSync(path, broken);
    assert.throws(() => readPassState(file, server), { message: "invalid_pass_state" });
  }
});

test("a computer that isn’t signed in is told so", async (t) => {
  const commish = await startPassesServer();
  t.after(() => commish.close());
  const { read } = passClient(commish.origin, `cm_term_${"a".repeat(43)}`);
  await assert.rejects(read(), { message: "signed_out" });
});
