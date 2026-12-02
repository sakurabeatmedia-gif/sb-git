/**
 * SB Git — tests/dependabot.test.ts (Tim SB Git Lanjutan, ronde 6, P2-B)
 *
 * Validator Dependabot (backend/src/advisories.ts + bumpManifestVersion
 * di backend/src/security-scan.ts): perbandingan versi + pencocokan
 * rentang (npm/pip/go/cargo), pencocokan advisory terhadap dependensi,
 * dan bump versi manifest per ekosistem.
 *
 * Dijalankan:  cd backend && ADMIN_JWT_SECRET=<redacted>
 * (keluar 0 bila semua PASS, 1 bila ada yang gagal).
 *
 * TANPA Postgres: fungsi ini murni, tidak menyentuh DB/git.
 */
import * as fs from "fs";
import {
  loadAdvisoryDb, advisoryDbPath, compareVersions, declaredVersion, versionInRange,
  matchAdvisories,
} from "../src/advisories";
import { bumpManifestVersion } from "../src/security-scan";
import type { Dep } from "../src/manifests";

let failures = 0;
function check(name: string, cond: boolean, extra?: string) {
  if (cond) console.log(`PASS: ${name}`);
  else {
    failures++;
    console.log(`FAIL: ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

// --- version comparison ---
check("1.2.3 < 1.2.4", compareVersions("1.2.3", "1.2.4") === -1);
check("4.17.20 < 4.17.21", compareVersions("4.17.20", "4.17.21") === -1);
check("2.0.0 > 1.9.9", compareVersions("2.0.0", "1.9.9") === 1);
check("1.0.0 == 1.0.0", compareVersions("1.0.0", "1.0.0") === 0);
check("1.0 == 1.0.0", compareVersions("1.0", "1.0.0") === 0);
check("v-prefix ignored", compareVersions("v1.2.3", "1.2.3") === 0);
check("prerelease < release", compareVersions("1.0.0-beta.1", "1.0.0") === -1);

// --- declaredVersion strips range prefixes ---
check("^4.17.20 -> 4.17.20", declaredVersion("^4.17.20") === "4.17.20");
check("~1.2.3 -> 1.2.3", declaredVersion("~1.2.3") === "1.2.3");
check(">=2.0.0 -> 2.0.0", declaredVersion(">=2.0.0") === "2.0.0");
check("* -> unknown", declaredVersion("*") === "");
check("empty -> unknown", declaredVersion("") === "");
check("1.2.* -> 1.2", declaredVersion("1.2.*") === "1.2");

// --- range matching ---
check("<4.17.21 matches 4.17.20", versionInRange("4.17.20", "<4.17.21"));
check("<4.17.21 rejects 4.17.21", !versionInRange("4.17.21", "<4.17.21"));
check(">=0.8.0 <1.6.0 matches 1.5.0", versionInRange("1.5.0", ">=0.8.0 <1.6.0"));
check(">=0.8.0 <1.6.0 rejects 1.6.0", !versionInRange("1.6.0", ">=0.8.0 <1.6.0"));
check("|| group matches second branch", versionInRange("3.2.12", ">=2.2 <2.2.27 || >=3.0 <3.2.13 || >=4.0 <4.0.1"));
check("|| group rejects gap version", !versionInRange("2.2.27", ">=2.2 <2.2.27 || >=3.0 <3.2.13 || >=4.0 <4.0.1"));
check("caret ^1.2.3 matches 1.9.0", versionInRange("1.9.0", "^1.2.3"));
check("caret ^1.2.3 rejects 2.0.0", !versionInRange("2.0.0", "^1.2.3"));
check("tilde ~1.2.3 matches 1.2.9", versionInRange("1.2.9", "~1.2.3"));
check("tilde ~1.2.3 rejects 1.3.0", !versionInRange("1.3.0", "~1.2.3"));
check("empty version never matches", !versionInRange("", "<4.17.21"));

// --- advisory DB loads and matches ---
const db = loadAdvisoryDb();
// Regression (ronde 6 P2-B): the DB file must live in the TRACKED source
// tree (backend/src/advisories-data.json), not under gitignored
// backend/data/ — otherwise a fresh clone/deploy has no DB file and
// loadAdvisoryDb() throws. The path must resolve to a real file both
// under tsx (src/) and under the compiled dist/ run.
check("advisory DB path resolves to an existing file", fs.existsSync(advisoryDbPath()));
check("advisory DB path is inside the tracked src tree", advisoryDbPath().endsWith("src/advisories-data.json"));
check("advisory DB has entries", db.advisories.length >= 100);
check("advisory DB covers 6 ecosystems", new Set(db.advisories.map((a) => a.ecosystem)).size === 6);
check("advisory DB has update date", /^\d{4}-\d{2}-\d{2}$/.test(db.updated));
check("every advisory has fixed_version + severity", db.advisories.every((a) => a.fixed_version && ["low", "medium", "high", "critical"].includes(a.severity)));
check("every advisory id unique", new Set(db.advisories.map((a) => a.id)).size === db.advisories.length);
check("every advisory has a CVE/GHSA/RUSTSEC-style id", db.advisories.every((a) => /^(CVE-\d{4}-\d+|GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}|RUSTSEC-\d{4}-\d+)$/.test(a.id)));

const deps: Dep[] = [
  { ecosystem: "npm", name: "lodash", version: "^4.17.19", direct: true, manifest: "package.json" },
  { ecosystem: "npm", name: "express", version: "4.19.1", direct: true, manifest: "package.json" },
  { ecosystem: "npm", name: "react", version: "18.2.0", direct: true, manifest: "package.json" },
  { ecosystem: "pip", name: "django", version: "3.2.12", direct: true, manifest: "requirements.txt" },
  { ecosystem: "pip", name: "flask", version: "2.2.3", direct: true, manifest: "requirements.txt" },
  { ecosystem: "go", name: "github.com/dgrijalva/jwt-go", version: "3.1.0", direct: true, manifest: "go.mod" },
  { ecosystem: "cargo", name: "regex", version: "1.5.4", direct: true, manifest: "Cargo.toml" },
];
const matches = matchAdvisories(deps, db);
check("lodash 4.17.19 matches 2 advisories", matches.filter((m) => m.dep.name === "lodash").length === 2);
// parity/security: older lodash versions also match the pre-4.17.12 /
// pre-4.17.5 prototype-pollution advisories (kept out of the 4.17.19
// range on purpose so the pinned E2E fixture still sees exactly 2).
const oldLodash: Dep[] = [
  { ecosystem: "npm", name: "lodash", version: "4.17.4", direct: true, manifest: "package.json" },
];
check("lodash 4.17.4 matches 4 advisories", matchAdvisories(oldLodash, db).filter((m) => m.dep.name === "lodash").length === 4);
const newEcoDeps: Dep[] = [
  { ecosystem: "composer", name: "guzzlehttp/guzzle", version: "^7.4.0", direct: true, manifest: "composer.json" },
  { ecosystem: "composer", name: "twig/twig", version: "3.14.0", direct: true, manifest: "composer.json" },
  { ecosystem: "rubygems", name: "rails", version: "7.0.7.0", direct: true, manifest: "Gemfile" },
  { ecosystem: "rubygems", name: "puma", version: "6.4.1", direct: true, manifest: "Gemfile" },
];
const newEcoMatches = matchAdvisories(newEcoDeps, db);
check("guzzle 7.4.0 matches 2 advisories", newEcoMatches.filter((m) => m.dep.name === "guzzlehttp/guzzle").length === 2);
check("twig 3.14.0 matches CVE-2024-45411", newEcoMatches.some((m) => m.dep.name === "twig/twig" && m.advisory.id === "CVE-2024-45411"));
check("rails 7.0.7.0 matches CVE-2023-38037", newEcoMatches.some((m) => m.dep.name === "rails" && m.advisory.id === "CVE-2023-38037"));
check("puma 6.4.1 matches 2 advisories", newEcoMatches.filter((m) => m.dep.name === "puma").length === 2);
const pumaFixed: Dep[] = [
  { ecosystem: "rubygems", name: "puma", version: "6.4.2", direct: true, manifest: "Gemfile" },
];
check("puma 6.4.2 matches CVE-2024-45614 only", matchAdvisories(pumaFixed, db).filter((m) => m.dep.name === "puma").length === 1);
check("express 4.19.1 matches CVE-2024-43796", matches.some((m) => m.dep.name === "express" && m.advisory.fixed_version === "4.19.2"));
check("react has no advisory", !matches.some((m) => m.dep.name === "react"));
check("django 3.2.12 matches", matches.some((m) => m.dep.name === "django"));
check("flask 2.2.3 (fixed) has no advisory", !matches.some((m) => m.dep.name === "flask"));
check("jwt-go 3.1.0 matches", matches.some((m) => m.dep.name === "github.com/dgrijalva/jwt-go"));
check("regex 1.5.4 matches", matches.some((m) => m.dep.name === "regex"));

// --- manifest bumps ---
const pkgJson = `{
  "name": "demo",
  "dependencies": {
    "lodash": "^4.17.20",
    "express": "4.19.1"
  }
}`;
const bumpedNpm = bumpManifestVersion("npm", "package.json", pkgJson, "lodash", "4.17.21");
check("npm bump keeps ^ prefix", bumpedNpm !== null && bumpedNpm.includes('"lodash": "^4.17.21"'));
check("npm bump leaves other deps alone", bumpedNpm !== null && bumpedNpm.includes('"express": "4.19.1"'));
check("npm bump unknown package = null", bumpManifestVersion("npm", "package.json", pkgJson, "react", "18.0.0") === null);

const reqTxt = "django==3.2.12\nflask>=2.0.0  # web\nrequests==2.28.0\n";
const bumpedPip = bumpManifestVersion("pip", "requirements.txt", reqTxt, "django", "3.2.13");
check("pip bump pins ==", bumpedPip !== null && bumpedPip.includes("django==3.2.13"));
check("pip bump keeps comments", bumpedPip !== null && bumpedPip.includes("flask==2.2.3") === false && bumpedPip.includes("# web"));
check("pip bump unknown package = null", bumpManifestVersion("pip", "requirements.txt", reqTxt, "numpy", "1.0.0") === null);

const goMod = `module example.com/demo

go 1.21

require (
\tgithub.com/dgrijalva/jwt-go v3.1.0
\tgithub.com/gin-gonic/gin v1.9.0
)
`;
const bumpedGo = bumpManifestVersion("go", "go.mod", goMod, "github.com/dgrijalva/jwt-go", "3.2.0");
check("go bump keeps v prefix", bumpedGo !== null && bumpedGo.includes("github.com/dgrijalva/jwt-go v3.2.0"));
check("go bump leaves other requires alone", bumpedGo !== null && bumpedGo.includes("github.com/gin-gonic/gin v1.9.0"));

const cargoToml = `[package]
name = "demo"

[dependencies]
regex = "1.5.4"
serde = { version = "1.0.160", features = ["derive"] }
`;
const bumpedCargo = bumpManifestVersion("cargo", "Cargo.toml", cargoToml, "regex", "1.5.5");
check("cargo bump plain version", bumpedCargo !== null && bumpedCargo.includes('regex = "1.5.5"'));
const bumpedCargoInline = bumpManifestVersion("cargo", "Cargo.toml", cargoToml, "serde", "1.0.163");
check("cargo bump inline-table version", bumpedCargoInline !== null && bumpedCargoInline.includes('version = "1.0.163"'));
check("cargo bump unknown package = null", bumpManifestVersion("cargo", "Cargo.toml", cargoToml, "tokio", "1.0.0") === null);

// --- composer + rubygems bumps (parity/security) ---
const composerJson = `{
  "require": {
    "php": ">=8.1",
    "guzzlehttp/guzzle": "^7.4.0",
    "twig/twig": "3.14.0"
  }
}`;
const bumpedComposer = bumpManifestVersion("composer", "composer.json", composerJson, "guzzlehttp/guzzle", "7.4.3");
check("composer bump keeps ^ prefix", bumpedComposer !== null && bumpedComposer.includes('"guzzlehttp/guzzle": "^7.4.3"'));
check("composer bump leaves other deps alone", bumpedComposer !== null && bumpedComposer.includes('"twig/twig": "3.14.0"'));
check("composer bump unknown package = null", bumpManifestVersion("composer", "composer.json", composerJson, "laravel/framework", "11.0.0") === null);

const gemfile = `source "https://rubygems.org"

gem "rails", "~> 7.0.7.0"
gem "puma", ">= 6.4.1"
gem "nokogiri"
`;
const bumpedGem = bumpManifestVersion("rubygems", "Gemfile", gemfile, "rails", "7.0.7.2");
check("rubygems bump keeps ~> operator", bumpedGem !== null && bumpedGem.includes('gem "rails", "~> 7.0.7.2"'));
const bumpedGem2 = bumpManifestVersion("rubygems", "Gemfile", gemfile, "puma", "6.4.2");
check("rubygems bump keeps >= operator", bumpedGem2 !== null && bumpedGem2.includes('gem "puma", ">= 6.4.2"'));
check("rubygems bump leaves bare gem alone", bumpedGem !== null && bumpedGem.includes('gem "nokogiri"'));
check("rubygems bump bare gem (no version) = null", bumpManifestVersion("rubygems", "Gemfile", gemfile, "nokogiri", "1.15.5") === null);
check("rubygems bump unknown package = null", bumpManifestVersion("rubygems", "Gemfile", gemfile, "rack", "2.2.4") === null);
check("unknown ecosystem = null", bumpManifestVersion("nuget", "x.csproj", "x", "y", "1.0.0") === null);

if (failures) {
  console.log(`\n${failures} FAILURES`);
  process.exit(1);
}
console.log("\nAll Dependabot tests passed.");
