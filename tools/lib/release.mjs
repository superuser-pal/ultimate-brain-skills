// The release rules of spec/skills-delivery.md §10.2.
import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { git, gitOk } from "./git.mjs";
import { compareVersions, parseVersion } from "./semver.mjs";
import { buildSnapshot, sha256, validateSnapshot, writeSnapshot } from "./snapshot.mjs";

export const TAG_PREFIX = "brain-v";
/** The check runs that must have concluded `success` on the commit on main (§10.3). */
export const MAIN_CHECKS = ["skills", "names", "snapshot", "leak"];

/** The version a tag names, or null when it isn't `brain-v<SemVer without build metadata>`. */
export function tagVersion(tag) {
  if (!tag.startsWith(TAG_PREFIX)) return null;
  const version = tag.slice(TAG_PREFIX.length);
  return parseVersion(version) === null ? null : version;
}

/**
 * Why a tag may not be released, or null. `onMain`: the commit is reachable from main. `checkRuns`: `{ name, conclusion }`
 * of the commit's check runs. `released`: the tags that already have a GitHub release.
 */
export function releaseRefusal({ tag, onMain, checkRuns, released }) {
  const version = tagVersion(tag);
  if (version === null) return `${tag} is not brain-v<SemVer without build metadata>`;
  if (!onMain) return `${tag} points to a commit that isn't reachable from main`;
  const failed = MAIN_CHECKS.filter((name) => !checkRuns.some((run) => run.name === name && run.conclusion === "success"));
  if (failed.length > 0) return `CI did not succeed on this commit on main (${failed.join(", ")} not successful)`;
  if (released.includes(tag)) return `a release for ${tag} already exists`;
  const higher = released.map(tagVersion).filter((other) => other !== null && compareVersions(version, other) <= 0);
  if (higher.length > 0) return `${version} is not higher than the released ${higher.sort(compareVersions).at(-1)}`;
  return null;
}

/** The release notes: the tag's message (such as `Product-skills: <sha>`), then the three lines §10.2 requires. */
export function releaseNotes({ message, integrity, tarballSha256, cli }) {
  const head = message.trim() === "" ? "" : `${message.trim()}\n\n`;
  return `${head}Integrity: ${integrity}\nTarball-SHA256: ${tarballSha256}\nCLI: ${cli}\n`;
}

/**
 * Build, validate and pack a tag's snapshot into `work` (§10.2), without publishing anything: the tarball's root holds the
 * snapshot folder's entries, and the notes start with an annotated tag's message. Throws when the snapshot is invalid.
 */
export async function prepareRelease({ repo, tag, repository, work, schema }) {
  const version = tagVersion(tag);
  if (version === null) throw new Error(`${tag} is not brain-v<SemVer without build metadata>`);
  const folder = join(work, "snapshot");
  const built = buildSnapshot({ repo, commit: `refs/tags/${tag}`, version, repository });
  await writeSnapshot(built, folder);
  const reason = await validateSnapshot(folder, schema);
  if (reason !== null) throw new Error(`the built snapshot is invalid (${reason})`);
  const tarball = join(work, `ultimate-brain-skills-${version}.tar.gz`);
  execFileSync("tar", ["-czf", tarball, "-C", folder, ...(await readdir(folder)).sort()]);
  const annotated = git(repo, ["cat-file", "-t", `refs/tags/${tag}`]).trim() === "tag";
  const message = annotated ? git(repo, ["tag", "-l", "--format=%(contents)", tag]) : "";
  const notes = releaseNotes({ message, integrity: built.manifest.integrity, tarballSha256: sha256(await readFile(tarball)), cli: built.manifest.cli });
  return { version, folder, tarball, notes, prerelease: version.includes("-"), manifest: built.manifest };
}

/** Relative paths of every file under `root`, sorted. */
export async function listFiles(root, dir = root, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await listFiles(root, path, out);
    else out.push(relative(root, path).split("\\").join("/"));
  }
  return out.sort();
}

/** The first difference between two snapshot folders, or null when they hold the same files with the same bytes; `except` paths are left out. */
export async function snapshotDifference(a, b, { except = [] } = {}) {
  const kept = (paths) => paths.filter((path) => !except.includes(path));
  const [x, y] = [kept(await listFiles(a)), kept(await listFiles(b))];
  if (x.join("\n") !== y.join("\n")) return `file lists differ: ${x.filter((p) => !y.includes(p)).concat(y.filter((p) => !x.includes(p))).join(", ")}`;
  for (const path of x) if (!(await readFile(join(a, path))).equals(await readFile(join(b, path)))) return `${path} differs`;
  return null;
}

// A tag pushed by an Ultimate Brain product release (spec/skills-delivery.md §10.6 and §10.7). The product builds the
// public commit on top of main's head, replacing only brain/, snapshot.config.json, LICENSE and NOTICE.md, pushes only the
// annotated tag, and then creates the release itself. The workflow never publishes such a tag; it verifies the release.

const PRODUCT_MESSAGE = /^ultimate-brain (\S+): the skills of ([0-9a-f]{40})$/;
const PRODUCT_FILES = ["snapshot.config.json", "LICENSE", "NOTICE.md"];
export const PRODUCT_PATHS = "brain/, snapshot.config.json, LICENSE and NOTICE.md";

/** `{ version, commit }` of the product release an annotated tag's message names, or null when it isn't a product tag. */
export function productTag(message) {
  const match = PRODUCT_MESSAGE.exec(message.replace(/\r\n?/g, "\n").trim());
  if (match === null || parseVersion(match[1]) === null) return null;
  return { version: match[1], commit: match[2] };
}

/**
 * Why a product tag isn't the commit the product's release builds, or null. `parents`: the tagged commit's parents.
 * `parentOnMain`: its one parent is reachable from main. `changed`: the paths it changes against that parent.
 */
export function productTagRefusal({ tag, parents, parentOnMain, changed }) {
  if (tagVersion(tag) === null) return `${tag} is not brain-v<SemVer without build metadata>`;
  if (parents.length !== 1) return `${tag} points to a commit with ${parents.length} parents; a product release commit has one, on main`;
  if (!parentOnMain) return `${tag} points to a commit whose parent isn't reachable from main`;
  const outside = changed.filter((path) => !path.startsWith("brain/") && !PRODUCT_FILES.includes(path));
  if (outside.length > 0) return `${tag} changes ${outside.join(", ")}, outside ${PRODUCT_PATHS}`;
  return null;
}

/** The facts productTagRefusal needs about the commit `sha`, with `main` the ref of main's fetched head. */
export function productTagFacts(repo, sha, main) {
  const parents = git(repo, ["rev-list", "--parents", "-n", "1", sha]).trim().split(" ").slice(1);
  if (parents.length !== 1) return { parents, parentOnMain: false, changed: [] };
  return {
    parents,
    parentOnMain: gitOk(repo, ["merge-base", "--is-ancestor", parents[0], main]),
    changed: git(repo, ["diff", "--name-only", "--no-renames", "-z", parents[0], sha]).split("\0").filter(Boolean),
  };
}

const NOTE_LINES = { product: /^Product: (.+)$/m, integrity: /^Integrity: (.+)$/m, tarball: /^Tarball-SHA256: (.+)$/m, cli: /^CLI: (.+)$/m };

/** The `Product:`, `Integrity:`, `Tarball-SHA256:` and `CLI:` values of release notes; a missing line is undefined. */
export function noteValues(body) {
  const text = (body ?? "").replace(/\r\n?/g, "\n");
  return Object.fromEntries(Object.entries(NOTE_LINES).map(([key, pattern]) => [key, pattern.exec(text)?.[1].trim()]));
}

/**
 * What is wrong with the release a product published for its tag, as a list (empty when it is right). `release`:
 * `{ body, prerelease, assets }`; `built`: the manifest rebuilt from the tag; `asset`: null when the tarball is missing,
 * else `{ sha256, manifest, invalid, difference }` of the downloaded tarball (`invalid` and `difference` null when fine).
 */
export function productReleaseProblems({ tag, product, release, built, asset }) {
  const version = tagVersion(tag);
  const notes = noteValues(release.body);
  const problems = [];
  if (notes.product !== `ultimate-brain ${product.version} at ${product.commit}`) problems.push(`the notes' Product line isn't "ultimate-brain ${product.version} at ${product.commit}"`);
  if (notes.integrity !== built.integrity) problems.push(`the notes' Integrity line isn't ${built.integrity}, the integrity of brain/ at the tag`);
  if (notes.cli !== built.cli) problems.push(`the notes' CLI line isn't ${built.cli}, the range at the tag`);
  if (release.prerelease !== version.includes("-")) problems.push(release.prerelease ? `${version} is marked a prerelease` : `${version} isn't marked a prerelease`);
  const name = `ultimate-brain-skills-${version}.tar.gz`;
  if (asset === null) return [...problems, `the release has no asset ${name}`];
  if (notes.tarball !== asset.sha256) problems.push(`the notes' Tarball-SHA256 line doesn't match ${name} (${asset.sha256})`);
  if (asset.invalid !== null) problems.push(`${name} is not a valid snapshot (${asset.invalid})`);
  else {
    if (asset.manifest.version !== version) problems.push(`${name}'s snapshot.json says version ${asset.manifest.version}`);
    if (asset.manifest.integrity !== built.integrity) problems.push(`${name}'s snapshot.json says integrity ${asset.manifest.integrity}`);
    if (asset.manifest.cli !== built.cli) problems.push(`${name}'s snapshot.json says cli ${asset.manifest.cli}`);
  }
  if (asset.difference !== null) problems.push(`${name} and the rebuild of the tag differ: ${asset.difference}`);
  return problems;
}
