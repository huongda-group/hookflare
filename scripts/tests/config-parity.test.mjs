import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { WORKERS_BUILDS_CONFIG } from "../lib/deploy.mjs";
import { parseJsonc } from "../lib/jsonc.mjs";

export const PARITY_IGNORED_PATHS = [
	"name",
	"vars",
	"routes",
	"d1_databases[].database_name",
	"d1_databases[].database_id",
	"d1_databases[].preview_database_id",
	"queues.producers[].queue",
	"queues.consumers[].queue",
	"queues.consumers[].dead_letter_queue",
	"r2_buckets[].bucket_name",
	"workflows[].name",
	"ratelimits[].namespace_id",
];

export const ROOT_ONLY_PATHS = [
	"$schema",
	"main",
	"assets.directory",
	"d1_databases[].database_id",
	"d1_databases[].migrations_dir",
];

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = join(repoRoot, "apps", "gateway");

function loadConfigs() {
	const prod = parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
	const staging = parseJsonc(
		readFileSync(join(dir, "wrangler.staging.jsonc"), "utf8"),
	);
	return { prod, staging };
}

export function stripIgnoredPaths(value, paths, at = "") {
	if (Array.isArray(value)) {
		return value.map((item) => stripIgnoredPaths(item, paths, `${at}[]`));
	}
	if (value !== null && typeof value === "object") {
		const out = {};
		for (const [k, v] of Object.entries(value)) {
			const path = at === "" ? k : `${at}.${k}`;
			if (!paths.has(path)) {
				out[k] = stripIgnoredPaths(v, paths, path);
			}
		}
		return out;
	}
	return value;
}

describe("stripIgnoredPaths", () => {
	it("drops resource names but keeps binding names", () => {
		const ignored = new Set(PARITY_IGNORED_PATHS);
		const config = {
			name: "hookflare",
			durable_objects: {
				bindings: [{ name: "LIMITER", class_name: "DestinationLimiter" }],
			},
			ratelimits: [{ name: "INGRESS_LIMITER", namespace_id: "1001" }],
			workflows: [{ name: "hookflare-archive", binding: "ARCHIVE" }],
		};
		assert.deepEqual(stripIgnoredPaths(config, ignored), {
			durable_objects: {
				bindings: [{ name: "LIMITER", class_name: "DestinationLimiter" }],
			},
			ratelimits: [{ name: "INGRESS_LIMITER" }],
			workflows: [{ binding: "ARCHIVE" }],
		});
	});
});

describe("config parity", () => {
	it("staging matches prod except the ignored paths", () => {
		const { prod, staging } = loadConfigs();
		const ignored = new Set(PARITY_IGNORED_PATHS);
		assert.deepStrictEqual(
			stripIgnoredPaths(staging, ignored),
			stripIgnoredPaths(prod, ignored),
		);
	});

	it("staging rate limiters use their own namespace IDs", () => {
		const { prod, staging } = loadConfigs();
		const prodIds = new Set(
			(prod.ratelimits ?? []).map((limiter) => limiter.namespace_id),
		);
		for (const limiter of staging.ratelimits ?? []) {
			assert.ok(
				!prodIds.has(limiter.namespace_id),
				`staging ${limiter.name} reuses production namespace_id ${limiter.namespace_id}`,
			);
		}
	});

	it("both configs enable global_fetch_strictly_public", () => {
		const { prod, staging } = loadConfigs();
		for (const config of [prod, staging]) {
			assert.ok(Array.isArray(config.compatibility_flags));
			assert.ok(
				config.compatibility_flags.includes("global_fetch_strictly_public"),
			);
		}
	});

	it("every staging resource name ends with -staging", () => {
		const { staging: config } = loadConfigs();
		const names = [config.name];
		for (const db of config.d1_databases ?? []) {
			names.push(db.database_name);
		}
		const queues = config.queues ?? {};
		for (const p of queues.producers ?? []) {
			names.push(p.queue);
		}
		for (const c of queues.consumers ?? []) {
			names.push(c.queue);
			if (typeof c.dead_letter_queue === "string") {
				names.push(c.dead_letter_queue);
			}
		}
		for (const b of config.r2_buckets ?? []) {
			names.push(b.bucket_name);
		}
		for (const w of config.workflows ?? []) {
			names.push(w.name);
		}
		assert.ok(names.length > 0);
		for (const n of names) {
			assert.ok(
				typeof n === "string" &&
					(n === "hookflare-staging" || n.endsWith("-staging")),
				`expected staging name, got ${n}`,
			);
		}
	});
});

function dotenvKeys(text) {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => line.split("=")[0]);
}

describe("root deploy-button config", () => {
	const root = parseJsonc(
		readFileSync(join(repoRoot, WORKERS_BUILDS_CONFIG), "utf8"),
	);
	const { prod } = loadConfigs();
	const rootPackage = JSON.parse(
		readFileSync(join(repoRoot, "package.json"), "utf8"),
	);

	it("root matches prod except root-only paths", () => {
		const ignored = new Set(ROOT_ONLY_PATHS);
		assert.deepStrictEqual(
			stripIgnoredPaths(root, ignored),
			stripIgnoredPaths(prod, ignored),
		);
	});

	it("root config has no database_id", () => {
		for (const db of root.d1_databases) {
			assert.equal("database_id" in db, false);
		}
	});

	it("root paths point into the workspace", () => {
		assert.equal(root.main, "apps/gateway/src/index.ts");
		assert.equal(root.assets.directory, "apps/dashboard/dist");
		assert.equal(
			root.d1_databases[0].migrations_dir,
			"apps/gateway/migrations",
		);
		assert.equal(root.d1_databases[0].binding, "DB");
		assert.ok(existsSync(join(repoRoot, root.main)));
		assert.ok(existsSync(join(repoRoot, root.d1_databases[0].migrations_dir)));
	});

	it("root .dev.vars.example lists only SECRETS_KEY", () => {
		assert.deepEqual(
			dotenvKeys(readFileSync(join(repoRoot, ".dev.vars.example"), "utf8")),
			["SECRETS_KEY"],
		);
	});

	it("every root secret and var has a binding description", () => {
		const bindings = rootPackage.cloudflare.bindings;
		for (const key of ["SECRETS_KEY", ...Object.keys(root.vars)]) {
			assert.equal(typeof bindings[key]?.description, "string", key);
		}
	});
});
