import assert from "node:assert/strict";
import { test } from "node:test";

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadSchema } from "../lib/cli.mjs";
import { MAIN_CHECKS, noteValues, prepareRelease, productReleaseProblems, productTag, productTagFacts, productTagRefusal, releaseNotes, releaseRefusal, snapshotDifference, tagVersion } from "../lib/release.mjs";
import { compareVersions, parseRange, parseVersion } from "../lib/semver.mjs";
import { buildSnapshot, sha256, validateSnapshot, writeSnapshot } from "../lib/snapshot.mjs";
import { commit, forkFiles, initRepo, run, skill, tempDir } from "./helpers.mjs";

const green = MAIN_CHECKS.map((name) => ({ name, conclusion: "success" }));
const refusal = (fields) => releaseRefusal({ tag: "brain-v1.1.0", onMain: true, checkRuns: green, released: ["brain-v1.0.0"], ...fields });

test("versions follow SemVer 2.0.0 precedence and reject build metadata", () => {
  const order = ["0.9.0-0", "0.9.0-alpha", "0.9.0-alpha.1", "0.9.0-alpha.beta", "0.9.0-beta.2", "0.9.0-beta.11", "0.9.0-rc.1", "0.9.0", "0.10.0", "1.0.0"];
  for (let i = 1; i < order.length; i++) assert.ok(compareVersions(order[i - 1], order[i]) < 0, `${order[i - 1]} < ${order[i]}`);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  for (const bad of ["1.0", "1.0.0+build", "01.0.0", "1.0.0-01", "v1.0.0", "1.0.0-"]) assert.equal(parseVersion(bad), null, bad);
  assert.deepEqual(parseRange(">=0.9.0 <0.10.0"), [{ operator: ">=", version: "0.9.0" }, { operator: "<", version: "0.10.0" }]);
  for (const bad of ["^0.9.0", ">=0.9.0  <1.0.0", ">= 0.9.0", ">=0.9.0 || <1.0.0", "", ">=0.9.0+b"]) assert.equal(parseRange(bad), null, bad);
});

test("a malformed tag is refused", () => {
  for (const tag of ["brain-v1.1", "brain-v1.1.0+build", "brain-1.1.0", "v1.1.0", "brain-vlatest"]) {
    assert.equal(tagVersion(tag), null);
    assert.match(refusal({ tag }), /is not brain-v<SemVer/);
  }
});

test("a commit not on main is refused", () => {
  assert.match(refusal({ onMain: false }), /isn't reachable from main/);
});

test("a commit without successful CI on main is refused", () => {
  assert.match(refusal({ checkRuns: [] }), /skills, names, snapshot, leak not successful/);
  assert.match(refusal({ checkRuns: green.map((run) => (run.name === "leak" ? { ...run, conclusion: "failure" } : run)) }), /\(leak not successful\)/);
});

test("an existing release and a version not higher than every release are refused", () => {
  assert.match(refusal({ tag: "brain-v1.0.0" }), /already exists/);
  assert.match(refusal({ tag: "brain-v0.9.0" }), /not higher than the released 1\.0\.0/);
  assert.match(refusal({ tag: "brain-v1.0.0-rc.1" }), /not higher/);
  assert.match(refusal({ released: ["brain-v1.0.0", "brain-v1.2.0"] }), /not higher than the released 1\.2\.0/);
});

test("a valid tag is released, prereleases included", () => {
  assert.equal(refusal({}), null);
  assert.equal(refusal({ tag: "brain-v1.1.0-rc.1" }), null);
  assert.equal(refusal({ tag: "brain-v1.0.0", released: [] }), null);
});

test("the notes end with the Integrity, Tarball-SHA256 and CLI lines", () => {
  const notes = releaseNotes({ message: `Product-skills: ${"b".repeat(40)}\n`, integrity: `sha256-${"c".repeat(64)}`, tarballSha256: "d".repeat(64), cli: ">=0.9.0 <0.10.0" });
  assert.equal(notes, `Product-skills: ${"b".repeat(40)}\n\nIntegrity: sha256-${"c".repeat(64)}\nTarball-SHA256: ${"d".repeat(64)}\nCLI: >=0.9.0 <0.10.0\n`);
  assert.ok(releaseNotes({ message: "", integrity: "i", tarballSha256: "t", cli: "c" }).startsWith("Integrity: i\n"));
});

test("prepareRelease packs the tag's snapshot with the tag message in the notes, and a rebuild matches it", async (t) => {
  const repo = initRepo(join(tempDir(t), "fork"));
  commit(repo, forkFiles(), "fork");
  run(repo, ["tag", "-a", "brain-v1.0.0-rc.1", "-m", `Product-skills: ${"b".repeat(40)}`]);
  commit(repo, { "brain/brain-apply/SKILL.md": skill("brain-apply", "Changed after the tag.\n") }, "later");
  const schema = loadSchema();
  const work = tempDir(t);
  const prepared = await prepareRelease({ repo, tag: "brain-v1.0.0-rc.1", repository: "https://github.com/example/ultimate-brain-skills", work, schema });

  assert.equal(prepared.prerelease, true);
  assert.equal(prepared.manifest.source.commit, run(repo, ["rev-parse", "brain-v1.0.0-rc.1^{commit}"]).trim(), "the tagged commit, not the branch head");
  assert.ok(prepared.notes.startsWith(`Product-skills: ${"b".repeat(40)}\n\nIntegrity: ${prepared.manifest.integrity}\nTarball-SHA256: ${sha256(readFileSync(prepared.tarball))}\nCLI: >=0.9.0 <0.10.0\n`));
  const listing = execFileSync("tar", ["-tzf", prepared.tarball], { encoding: "utf8" }).split("\n").filter(Boolean);
  assert.ok(listing.includes("snapshot.json") && listing.includes("brain-apply/SKILL.md") && listing.every((path) => !path.startsWith("./") && !path.startsWith("snapshot/")), "the tarball's root holds the snapshot's entries");

  const extracted = join(work, "extracted");
  mkdirSync(extracted);
  execFileSync("tar", ["-xzf", prepared.tarball, "-C", extracted]);
  assert.equal(await validateSnapshot(extracted, schema), null);
  assert.equal(await snapshotDifference(extracted, prepared.folder), null);
  writeFileSync(join(extracted, "brain-query/SKILL.md"), "tampered\n");
  assert.equal(await snapshotDifference(extracted, prepared.folder), "brain-query/SKILL.md differs");

  await assert.rejects(prepareRelease({ repo, tag: "brain-v1.0", repository: "https://github.com/example/x", work: tempDir(t), schema }), /not brain-v/);
  run(repo, ["tag", "brain-v1.0.0"]);
  const plain = await prepareRelease({ repo, tag: "brain-v1.0.0", repository: "https://github.com/example/x", work: tempDir(t), schema });
  assert.equal(plain.prerelease, false);
  assert.ok(plain.notes.startsWith("Integrity: "), "a lightweight tag adds no message");
});

const SOURCE = "e".repeat(40);
const productMessage = (version = "0.23.0-rc.1") => `ultimate-brain ${version}: the skills of ${SOURCE}`;

/** A public commit as the product's release makes it (§10.7): main's tree, brain/ and snapshot.config.json replaced. */
function productCommit(repo, { files, extra = {} }) {
  const parent = run(repo, ["rev-parse", "main"]).trim();
  run(repo, ["checkout", "--quiet", "--detach", parent]);
  run(repo, ["rm", "-r", "--quiet", "brain"]);
  const sha = commit(repo, { ...files, ...extra }, productMessage());
  run(repo, ["checkout", "--quiet", "main"]);
  return sha;
}

test("a product release's tag message is recognised, and nothing else is", () => {
  assert.deepEqual(productTag(`${productMessage()}\n`), { version: "0.23.0-rc.1", commit: SOURCE });
  assert.deepEqual(productTag(productMessage("0.23.0").replace(/$/, "\r\n")), { version: "0.23.0", commit: SOURCE });
  for (const other of ["", `Product-skills: ${SOURCE}`, `ultimate-brain 0.23: the skills of ${SOURCE}`, `ultimate-brain 0.23.0: the skills of ${SOURCE.slice(1)}`, `${productMessage()}\nmore`]) {
    assert.equal(productTag(other), null, other);
  }
});

test("a product tag on main's head plus brain/, snapshot.config.json, LICENSE and NOTICE.md is accepted; anything else is refused", (t) => {
  const repo = initRepo(join(tempDir(t), "fork"));
  commit(repo, { ...forkFiles(), "tools/build.mjs": "export {};\n", "skills/general/SKILL.md": skill("general") }, "fork");
  const good = productCommit(repo, {
    files: { "brain/brain-query/SKILL.md": skill("brain-query", "From the product.\n"), "brain/brain-new/SKILL.md": skill("brain-new"), "snapshot.config.json": `${JSON.stringify({ cli: ">=0.23.0 <0.24.0", linked_repo: ["brain-query"] }, null, 2)}\n`, LICENSE: "MIT License\n\nCopyright (c) 2026 Upstream Author\nAnd the product.\n" },
  });
  const facts = productTagFacts(repo, good, "main");
  assert.equal(facts.parentOnMain, true);
  assert.ok(facts.changed.includes("brain/brain-apply/SKILL.md") && facts.changed.includes("snapshot.config.json"), "a removed skill counts as a change under brain/");
  assert.equal(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...facts }), null);

  const tools = productCommit(repo, { files: { "brain/brain-query/SKILL.md": skill("brain-query") }, extra: { "tools/build.mjs": "export const changed = true;\n" } });
  assert.match(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...productTagFacts(repo, tools, "main") }), /changes tools\/build\.mjs, outside brain\//);
  const general = productCommit(repo, { files: { "brain/brain-query/SKILL.md": skill("brain-query") }, extra: { "skills/general/SKILL.md": skill("general", "Edited.\n") } });
  assert.match(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...productTagFacts(repo, general, "main") }), /changes skills\/general\/SKILL\.md/);

  run(repo, ["checkout", "--quiet", "-b", "side"]);
  commit(repo, { "README.md": "off main\n" }, "side");
  const offMain = productCommit(repo, { files: { "brain/brain-query/SKILL.md": skill("brain-query") } });
  run(repo, ["checkout", "--quiet", "side"]);
  run(repo, ["rm", "-r", "--quiet", "brain"]);
  const onSide = commit(repo, { "brain/brain-query/SKILL.md": skill("brain-query", "On a side branch.\n") }, productMessage());
  run(repo, ["checkout", "--quiet", "main"]);
  assert.equal(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...productTagFacts(repo, offMain, "main") }), null, "built on main's head");
  assert.match(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...productTagFacts(repo, onSide, "main") }), /parent isn't reachable from main/);

  run(repo, ["merge", "--quiet", "--no-ff", "--no-edit", "side"]);
  const merge = run(repo, ["rev-parse", "HEAD"]).trim();
  assert.match(productTagRefusal({ tag: "brain-v1.1.0-rc.1", ...productTagFacts(repo, merge, "main") }), /2 parents/);
  assert.match(productTagRefusal({ tag: "brain-v1.1", ...facts }), /not brain-v<SemVer/);
});

test("a product's release is verified by its notes and its tarball, against a rebuild of the tag", async (t) => {
  const repo = initRepo(join(tempDir(t), "fork"));
  commit(repo, forkFiles(), "fork");
  const sha = productCommit(repo, { files: { "brain/brain-query/SKILL.md": skill("brain-query", "From the product.\n"), "snapshot.config.json": `${JSON.stringify({ cli: ">=0.23.0 <0.24.0", linked_repo: ["brain-query"] }, null, 2)}\n` } });
  const tag = "brain-v1.1.0-rc.1";
  const product = productTag(productMessage());
  const work = tempDir(t);
  const rebuilt = join(work, "rebuilt");
  const built = buildSnapshot({ repo, commit: sha, version: "1.1.0-rc.1", repository: "https://github.com/example/ultimate-brain-skills" });
  await writeSnapshot(built, rebuilt);

  // The product's own snapshot of the same files: its manifest names the product's source commit and repository.
  const productBuild = buildSnapshot({ repo, commit: sha, version: "1.1.0-rc.1", repository: "https://github.com/example/ultimate-brain" });
  productBuild.manifest.source.commit = SOURCE;
  const published = join(work, "published");
  await writeSnapshot(productBuild, published);
  const tarball = join(work, "ultimate-brain-skills-1.1.0-rc.1.tar.gz");
  execFileSync("tar", ["-czf", tarball, "-C", published, "LICENSE", "NOTICE.md", "brain-query", "snapshot.json"]);
  const extracted = join(work, "extracted");
  mkdirSync(extracted);
  execFileSync("tar", ["-xzf", tarball, "-C", extracted]);
  const asset = {
    sha256: sha256(readFileSync(tarball)),
    invalid: await validateSnapshot(extracted, loadSchema()),
    manifest: JSON.parse(readFileSync(join(extracted, "snapshot.json"), "utf8")),
    difference: await snapshotDifference(extracted, rebuilt, { except: ["snapshot.json"] }),
  };
  const body = `Published by the product.\n\nProduct: ultimate-brain 0.23.0-rc.1 at ${SOURCE}\nIntegrity: ${built.manifest.integrity}\nTarball-SHA256: ${asset.sha256}\nCLI: >=0.23.0 <0.24.0\n`;
  const release = { body, prerelease: true, assets: ["ultimate-brain-skills-1.1.0-rc.1.tar.gz"] };
  const problems = (fields) => productReleaseProblems({ tag, product, built: built.manifest, release, asset, ...fields });

  assert.equal(asset.invalid, null);
  assert.deepEqual(problems({}), []);
  assert.deepEqual(noteValues(body.replaceAll("\n", "\r\n")).cli, ">=0.23.0 <0.24.0");
  assert.match(problems({ release: { ...release, body: body.replace(built.manifest.integrity, `sha256-${"0".repeat(64)}`) } }).join(), /Integrity line isn't/);
  assert.match(problems({ release: { ...release, body: body.replace(asset.sha256, "0".repeat(64)) } }).join(), /Tarball-SHA256 line doesn't match/);
  assert.match(problems({ release: { ...release, body: body.replace("CLI: >=0.23.0", "CLI: >=0.22.0") } }).join(), /CLI line isn't/);
  assert.match(problems({ release: { ...release, body: body.replace(/^Product: .*$/m, "") } }).join(), /Product line/);
  assert.match(problems({ release: { ...release, prerelease: false } }).join(), /isn't marked a prerelease/);
  assert.match(problems({ asset: null }).join(), /no asset ultimate-brain-skills-1\.1\.0-rc\.1\.tar\.gz/);
  assert.match(problems({ asset: { ...asset, manifest: { ...asset.manifest, version: "1.1.0" } } }).join(), /says version 1\.1\.0/);

  writeFileSync(join(extracted, "brain-query/SKILL.md"), "tampered\n");
  const tampered = await snapshotDifference(extracted, rebuilt, { except: ["snapshot.json"] });
  assert.match(problems({ asset: { ...asset, difference: tampered } }).join(), /differ: brain-query\/SKILL\.md differs/);
  assert.notEqual(await snapshotDifference(extracted, rebuilt), null, "without except, snapshot.json differs too");
});
