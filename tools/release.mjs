#!/usr/bin/env node
/**
 * Release a `brain-v*` tag (spec/skills-delivery.md §10.2), from the release workflow. Refuses, creating nothing, when the
 * tag is malformed, its commit isn't on main or lacks successful CI on main, it is already released, or its version is
 * not higher than every released one. Otherwise builds, validates and publishes the snapshot as a GitHub release.
 *
 * A tag an Ultimate Brain product release pushed (its message `ultimate-brain <version>: the skills of <commit>`, §10.7)
 * is never published here: the product creates its release. The run checks that the tagged commit is main plus only
 * the product's paths, waits for that release, and fails unless its notes and tarball match a rebuild of the tag.
 *
 *   GH_TOKEN=… GITHUB_REPOSITORY=owner/repo node tools/release.mjs --tag brain-v1.0.0 [--dry-run] [--wait <seconds>]
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ROOT, loadSchema, parseArgs, repositoryUrl, run } from "./lib/cli.mjs";
import { git, gitOk } from "./lib/git.mjs";
import { prepareRelease, productReleaseProblems, productTag, productTagFacts, productTagRefusal, releaseRefusal, snapshotDifference, tagVersion, TAG_PREFIX } from "./lib/release.mjs";
import { buildSnapshot, sha256, validateSnapshot, writeSnapshot } from "./lib/snapshot.mjs";

const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const repo = () => {
  if (!process.env.GITHUB_REPOSITORY) throw new Error("GITHUB_REPOSITORY is not set");
  return process.env.GITHUB_REPOSITORY;
};

function releasedTags() {
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo()}/releases?per_page=100`]));
  return pages.flat().map((release) => release.tag_name).filter((tag) => tag.startsWith(TAG_PREFIX));
}

function checkRuns(sha) {
  const pages = JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo()}/commits/${sha}/check-runs?filter=latest&per_page=100`]));
  return pages.flatMap((page) => page.check_runs).filter((run) => run.app?.slug === "github-actions").map((run) => ({ name: run.name, conclusion: run.conclusion }));
}

function publishedRelease(tag) {
  try {
    const release = JSON.parse(gh(["api", `repos/${repo()}/releases/tags/${encodeURIComponent(tag)}`]));
    return { body: release.body ?? "", prerelease: release.prerelease === true, assets: (release.assets ?? []).map((asset) => asset.name) };
  } catch (error) {
    if (/HTTP 404|Not Found/.test(String(error.stderr ?? error.message))) return null;
    throw error;
  }
}

async function waitForRelease(tag, asset, seconds) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const release = publishedRelease(tag);
    if (release?.assets.includes(asset) || Date.now() >= deadline) return release;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

async function verifyProductRelease({ tag, sha, product, args }) {
  const facts = productTagFacts(ROOT, sha, "FETCH_HEAD");
  const refusal = productTagRefusal({ tag, ...facts });
  if (refusal !== null) throw new Error(`refused, nothing created: ${refusal}.`);
  const version = tagVersion(tag);
  const work = await mkdtemp(join(tmpdir(), "ubs-verify-"));
  const rebuilt = join(work, "rebuilt");
  const built = buildSnapshot({ repo: ROOT, commit: sha, version, repository: repositoryUrl(args) });
  await writeSnapshot(built, rebuilt);
  console.log(`${tag} was pushed by the product release ${product.version}; it publishes the release, so this run only verifies it.`);
  if (args["dry-run"]) {
    console.log(`dry run: ${tag} is main plus ${facts.changed.length} changed path(s) under the product's paths; integrity ${built.manifest.integrity}`);
    return;
  }
  const seconds = args.wait === undefined ? 600 : Number(args.wait);
  const name = `ultimate-brain-skills-${version}.tar.gz`;
  const release = await waitForRelease(tag, name, seconds);
  if (release === null) throw new Error(`no release for ${tag} after ${seconds}s. Nothing was created; finish it from the product with: node scripts/release.mjs ${product.version} --publish-skills`);
  let asset = null;
  if (release.assets.includes(name)) {
    const download = join(work, "download");
    const released = join(work, "released");
    gh(["release", "download", tag, "--repo", repo(), "--pattern", name, "--dir", download]);
    const tarball = join(download, name);
    await mkdir(released);
    execFileSync("tar", ["-xzf", tarball, "-C", released]);
    const invalid = await validateSnapshot(released, loadSchema());
    asset = {
      sha256: sha256(await readFile(tarball)),
      invalid,
      manifest: invalid === null ? JSON.parse(await readFile(join(released, "snapshot.json"), "utf8")) : null,
      difference: await snapshotDifference(released, rebuilt, { except: ["snapshot.json"] }),
    };
  }
  const problems = productReleaseProblems({ tag, product, release, built: built.manifest, asset });
  if (problems.length > 0) throw new Error(`the release of ${tag} doesn't match its tag. Nothing was changed; a published release is never replaced:\n- ${problems.join("\n- ")}`);
  console.log(`verified ${tag}: published by ultimate-brain ${product.version}, ${built.manifest.integrity}`);
}

await run(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.tag !== "string") throw new Error("usage: release.mjs --tag brain-v<version> [--dry-run] [--wait <seconds>]");
  const tag = args.tag;
  const sha = git(ROOT, ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]).trim();
  git(ROOT, ["fetch", "--quiet", "origin", "main"]);
  const annotated = git(ROOT, ["cat-file", "-t", `refs/tags/${tag}`]).trim() === "tag";
  const product = annotated ? productTag(git(ROOT, ["tag", "-l", "--format=%(contents)", tag])) : null;
  if (product !== null) {
    await verifyProductRelease({ tag, sha, product, args });
    return;
  }
  const refusal = releaseRefusal({
    tag,
    onMain: gitOk(ROOT, ["merge-base", "--is-ancestor", sha, "FETCH_HEAD"]),
    checkRuns: tagVersion(tag) === null ? [] : checkRuns(sha),
    released: releasedTags(),
  });
  if (refusal !== null) throw new Error(`refused, nothing created: ${refusal}. Delete the tag (it was never released) and tag again.`);

  const work = await mkdtemp(join(tmpdir(), "ubs-release-"));
  let prepared;
  try {
    prepared = await prepareRelease({ repo: ROOT, tag, repository: repositoryUrl(args), work, schema: loadSchema() });
  } catch (error) {
    throw new Error(`refused, nothing created: ${error.message}`);
  }
  const notesFile = join(work, "notes.md");
  await writeFile(notesFile, prepared.notes);
  console.log(await readFile(notesFile, "utf8"));
  if (args["dry-run"]) {
    console.log(`dry run: would release ${tag} with ${prepared.tarball}`);
    return;
  }
  const prerelease = prepared.prerelease ? ["--prerelease"] : [];
  gh(["release", "create", tag, prepared.tarball, "--repo", repo(), "--verify-tag", "--title", tag, "--notes-file", notesFile, ...prerelease]);
  console.log(`released ${tag}: ${prepared.manifest.integrity}`);
});
