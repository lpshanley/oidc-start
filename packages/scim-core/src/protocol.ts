import { z } from "zod";
import { ScimError } from "./errors.js";
import type { ScimAttributes, ScimEmail, ScimGroupChange, ScimGroupFields, ScimName, ScimUserFields } from "./types.js";

export const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
export const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const ENTERPRISE = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const MAX_RESULTS = 200;

const invalid = (detail: string) => new ScimError(400, "invalidValue", detail);
const noTarget = () => new ScimError(400, "noTarget", "remove needs a path");

/** Reads a required value, reporting the schema's first problem as a SCIM error. */
function read<T>(schema: z.ZodType<T>, value: unknown) {
	const result = schema.safeParse(value);
	if (!result.success) throw invalid(result.error.issues[0].message);
	return result.data;
}

/**
 * Renames keys to their canonical spelling, because attribute names are
 * case-insensitive (RFC 7643 §2.1). If both spellings arrive, the canonical
 * one wins, so a stray `Active` cannot override `active`.
 */
const keysNamed = (names: string[]) => (value: unknown) => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	const given = value as Record<string, unknown>;
	return Object.fromEntries(
		Object.entries(given).flatMap(([key, v]) => {
			const name = names.find((n) => n.toLowerCase() === key.toLowerCase());
			return name && name !== key && Object.hasOwn(given, name) ? [] : [[name ?? key, v]];
		}),
	);
};

const text = z.string().max(256).trim().min(1).optional().catch(undefined);
const required = (attribute: string) => {
	const error = `${attribute} must be a string`;
	return z.string({ error }).max(256, error).trim().min(1, error);
};
const userName = required("userName");
const externalId = required("externalId");
const displayName = required("displayName");
/** Some providers send booleans as strings. */
const active = z.union([z.boolean(), z.stringbool({ truthy: ["true"], falsy: ["false"] })], {
	error: "active must be a boolean",
});
const jsonObject = z.looseObject({}, { error: "Expected a JSON object" });
const jsonArray = z.array(jsonObject);
type Json = Record<string, unknown>;

const userResource = z.preprocess(
	keysNamed(["userName", "externalId", "displayName", "name", "active"]),
	z.object(
		{
			userName,
			externalId: text,
			displayName: text,
			name: z.unknown().optional(),
			// Null means unassigned (RFC 7643 §2.5), so it is treated as omitted.
			active: active.nullish(),
		},
		{ error: "Expected a JSON object" },
	),
);
const groupKeys = keysNamed(["displayName", "externalId", "members"]);
const groupResource = z.preprocess(
	groupKeys,
	z.object(
		{ displayName, externalId: text, members: z.unknown().optional() },
		{ error: "Expected a JSON object" },
	),
);

const NAME_PARTS = ["formatted", "familyName", "givenName", "middleName", "honorificPrefix", "honorificSuffix"] as const;
const nameObject = z.looseObject({}).catch({});
function nameOf(value: unknown, current: ScimName | null = null): ScimName | null {
	const given = nameObject.parse(value);
	const next: ScimName = { ...current };
	for (const part of NAME_PARTS) {
		const key = Object.keys(given).find((k) => k.toLowerCase() === part.toLowerCase());
		if (key) next[part] = text.parse(given[key]);
		if (next[part] === undefined) delete next[part];
	}
	return Object.keys(next).length ? next : null;
}

type User = Pick<ScimUserFields, "emails" | "attributes">;
const SINGLE = ["nickName", "profileUrl", "title", "userType", "preferredLanguage", "locale", "timezone"];
const MULTI = ["phoneNumbers", "ims", "photos", "addresses", "entitlements", "roles", "x509Certificates"];
const ENTERPRISE_PARTS = ["employeeNumber", "costCenter", "organization", "division", "department", "manager"];
const SUB_ATTRIBUTES = [
	"value",
	"display",
	"type",
	"primary",
	"formatted",
	"streetAddress",
	"locality",
	"region",
	"postalCode",
	"country",
	"displayName",
];
const ENTRY_KEYS = [...SUB_ATTRIBUTES.filter((n) => n !== "displayName"), "$ref"];
const MANAGER_KEYS = ["value", "displayName", "$ref"];
/** Keeps the named keys whose values are plain strings or booleans, so nothing unknown is stored. */
const known = (keys: string[], value: Json): Json =>
	Object.fromEntries(
		Object.entries(keysNamed(keys)(value) as Json).filter(
			([key, v]) => keys.includes(key) && (typeof v === "boolean" || (typeof v === "string" && v.trim() !== "")),
		),
	);
const named = (names: string[], name: string) => names.find((n) => n.toLowerCase() === name.toLowerCase());

type Target = { attribute: string; extension?: true; filter?: { name: string; value: string }; sub?: string };
const VALUE_PATH = /^([a-z][\w$-]*)(?:\[\s*([a-z][\w$-]*)\s+eq\s+"([^"]*)"\s*\])?(?:\.([a-z][\w$-]*))?$/i;

/** What a path or body key names among the attributes kept beyond the core ones, if anything. */
function targetOf(path: string): Target | undefined {
	const lower = path.toLowerCase();
	const core = `${USER.toLowerCase()}:`;
	const extension = lower.startsWith(`${ENTERPRISE.toLowerCase()}:`);
	const rest = extension ? path.slice(ENTERPRISE.length + 1) : lower.startsWith(core) ? path.slice(core.length) : path;
	const match = VALUE_PATH.exec(rest);
	if (!match) return undefined;
	const [, name, filterName, filterValue, subName] = match;
	const sub = subName === undefined ? undefined : named(SUB_ATTRIBUTES, subName);
	if (subName !== undefined && !sub) return undefined;
	const attribute = named(extension ? ENTERPRISE_PARTS : ["emails", ...SINGLE, ...MULTI], name);
	if (!attribute) return undefined;
	const filter = filterName === undefined ? undefined : { name: filterName, value: filterValue };
	return { attribute, ...(extension ? { extension: true } : {}), ...(filter ? { filter } : {}), ...(sub ? { sub } : {}) };
}

function entriesOf(value: unknown): Json[] {
	if (typeof value === "string") return value.trim() ? [{ value }] : [];
	const entry = jsonObject.safeParse(keysNamed(ENTRY_KEYS)(value));
	if (!entry.success) return [];
	const flag = active.safeParse(entry.data.primary);
	const { primary: _given, ...rest } = known(ENTRY_KEYS, entry.data);
	const kept = { ...rest, ...(flag.success ? { primary: flag.data } : {}) };
	return Object.keys(kept).length ? [kept] : [];
}

/** A multi-valued attribute with no repeated pair and one primary (RFC 7643 §2.4). */
function multiValued(value: unknown) {
	const seen = new Set<string>();
	const entries = (Array.isArray(value) ? value : [value]).flatMap(entriesOf).filter((e) => {
		const key = JSON.stringify([e.type, e.value]);
		return !seen.has(key) && seen.add(key);
	});
	const primary = entries.map((e) => e.primary === true).lastIndexOf(true);
	return entries.map((e, i) => (e.primary === true && i !== primary ? { ...e, primary: false } : e));
}

const emailEntry = z.object({
	value: z.string().max(256).trim().min(1),
	type: text,
	display: text,
	primary: z.boolean().optional(),
});
function emailsOf(value: unknown): ScimEmail[] {
	return multiValued(value).flatMap((entry) => {
		const email = emailEntry.safeParse(entry);
		if (!email.success) return [];
		const { value, type, primary, display } = email.data;
		return [{ value, ...(type ? { type } : {}), ...(primary === undefined ? {} : { primary }), ...(display ? { display } : {}) }];
	});
}

const matching = (entry: Json, filter: NonNullable<Target["filter"]>) =>
	String(entry[named(Object.keys(entry), filter.name) ?? filter.name] ?? "").toLowerCase() === filter.value.toLowerCase();

/** Applies one write to a multi-valued attribute (RFC 7644 §3.5.2). */
function writeEntries(entries: Json[], { filter, sub }: Target, value: unknown, op: "add" | "replace") {
	if (!filter) {
		if (sub) throw invalid("A sub-attribute of a list needs a filter");
		return op === "add" ? [...entries, ...multiValued(value)] : multiValued(value);
	}
	const written: Json = sub ? { [sub]: value } : (entriesOf(value)[0] ?? {});
	// The value made primary takes it from the others (RFC 7644 §3.5.2).
	const primary = active.safeParse(written.primary);
	if (primary.success && primary.data) entries = entries.map((e) => (e.primary === true ? { ...e, primary: false } : e));
	if (entries.some((e) => matching(e, filter))) return entries.map((e) => (matching(e, filter) ? { ...e, ...written } : e));
	// Entra sends replace for a typed value it has not set yet. Refusing would
	// fail the whole request, which may also be ending someone's access.
	if (op === "replace" && filter.name.toLowerCase() !== "type")
		throw new ScimError(400, "noTarget", "No value matches the path");
	return [...entries, { [filter.name]: filter.value, ...written }];
}

function removeEntries(entries: Json[], { filter, sub }: Target) {
	if (!filter) return [];
	if (!sub) return entries.filter((e) => !matching(e, filter));
	return entries.map((e) => {
		if (!matching(e, filter)) return e;
		const { [sub]: _removed, ...rest } = e;
		return rest;
	});
}

const without = (attributes: ScimAttributes, key: string) => {
	const { [key]: _removed, ...rest } = attributes;
	return rest;
};
const assigned = (attributes: ScimAttributes, key: string, value: unknown) =>
	value === undefined || (Array.isArray(value) && !value.length) ? without(attributes, key) : { ...attributes, [key]: value };

function writeExtension(user: User, { attribute, sub }: Target, value: unknown) {
	const stored = jsonObject.catch({}).parse(user.attributes[ENTERPRISE]);
	let next: unknown = text.parse(value);
	if (attribute === "manager") {
		const manager = jsonObject.catch({}).parse(stored.manager);
		if (sub) next = text.parse(value) === undefined ? without(manager, sub) : known(MANAGER_KEYS, { ...manager, [sub]: text.parse(value) });
		else {
			// Sub-attributes the value leaves out stay as they were (RFC 7644 §3.5.2.3).
			// Entra clears a manager by replacing it with an empty string.
			const given = typeof value === "string" ? (value.trim() ? { value } : undefined) : jsonObject.safeParse(value).data;
			next = given ? { ...manager, ...known(MANAGER_KEYS, given) } : undefined;
		}
		if (next && !Object.keys(next).length) next = undefined;
	}
	const extension = assigned(stored, attribute, next);
	user.attributes = assigned(user.attributes, ENTERPRISE, Object.keys(extension).length ? extension : undefined);
}

/** Stores one attribute beyond the core ones. A null or blank value clears it. */
function writeAttribute(user: User, target: Target, value: unknown, op: "add" | "replace") {
	const { attribute } = target;
	if (target.extension) writeExtension(user, target, value);
	else if (attribute === "emails") user.emails = emailsOf(writeEntries(user.emails, target, value, op));
	else if (SINGLE.includes(attribute)) user.attributes = assigned(user.attributes, attribute, text.parse(value));
	else {
		const entries = jsonArray.catch([]).parse(user.attributes[attribute]);
		user.attributes = assigned(user.attributes, attribute, multiValued(writeEntries(entries, target, value, op)));
	}
}

function removeAttribute(user: User, target: Target) {
	const { attribute } = target;
	if (target.extension) writeExtension(user, target, undefined);
	else if (attribute === "emails") user.emails = emailsOf(removeEntries(user.emails, target));
	else if (SINGLE.includes(attribute)) user.attributes = without(user.attributes, attribute);
	else {
		const entries = jsonArray.catch([]).parse(user.attributes[attribute]);
		user.attributes = assigned(user.attributes, attribute, multiValued(removeEntries(entries, target)));
	}
}

/** Keeps a whole enterprise object or one of its parts. A password or other key is never kept. */
function writeKey(user: User, key: string, value: unknown, op: "add" | "replace") {
	if (key.toLowerCase() === ENTERPRISE.toLowerCase()) {
		for (const [part, v] of Object.entries(jsonObject.catch({}).parse(value))) writeKey(user, `${ENTERPRISE}:${part}`, v, op);
		return;
	}
	const target = targetOf(key);
	if (target) writeAttribute(user, target, value, op);
}

function beyondCore(body: unknown): User {
	const user: User = { emails: [], attributes: {} };
	for (const [key, value] of Object.entries(read(jsonObject, body))) writeKey(user, key, value, "replace");
	return user;
}

/** A full User resource from POST or PUT. */
export function parseUser(body: unknown): ScimUserFields {
	const user = read(userResource, body);
	return {
		userName: user.userName,
		externalId: user.externalId ?? null,
		displayName: user.displayName ?? null,
		name: nameOf(user.name),
		...beyondCore(body),
		active: user.active ?? true,
	};
}

/**
 * A PUT. Omitting `active` or `externalId` keeps the current value, so a
 * provider's sparse update can neither reactivate a user nor break a link
 * the host built on `externalId` (RFC 7644 §3.5.1 allows this choice).
 */
export function replaceUser(current: ScimUserFields, body: unknown): ScimUserFields {
	const fields = parseUser(body);
	return {
		...fields,
		externalId: fields.externalId ?? current.externalId,
		active: read(userResource, body).active ?? current.active,
	};
}

export const operationKeys = keysNamed(["op", "path", "value"]);
const operation = z.preprocess(
	operationKeys,
	z.looseObject(
		{ op: z.unknown().optional(), path: z.unknown().optional(), value: z.unknown().optional() },
		{ error: "Each operation must be an object" },
	),
);
type Op = z.infer<typeof operation>;
const isPatchUrn = (v: unknown) => typeof v === "string" && v.toLowerCase() === PATCH.toLowerCase();
const patchRequest = z.preprocess(
	keysNamed(["Operations", "schemas"]),
	z.object(
		{
			Operations: z.array(operation, { error: "Operations are required" }).min(1, "Operations are required"),
			schemas: z
				.unknown()
				.optional()
				.refine((v) => !Array.isArray(v) || v.some(isPatchUrn), "Expected the PatchOp schema"),
		},
		{ error: "Expected a JSON object" },
	),
);
const ATTRIBUTE_PATH = /^(?:urn:[^\s[\]]+:)?[a-z$][\w$-]*(?:\[[^[\]]+\])?(?:\.[a-z$][\w$-]*)?$/i;
const READ_ONLY_PATH = /^(?:id|meta|groups|schemas)(?:[.[]|$)/i;

/** Refuses a path that breaks the grammar (RFC 7644 §3.5.2), or that names a read-only attribute. */
function checkPath(path: unknown) {
	if (path === undefined || path === null || path === "") return;
	if (typeof path !== "string" || !ATTRIBUTE_PATH.test(path)) throw new ScimError(400, "invalidPath", "Malformed path");
	if (READ_ONLY_PATH.test(attributePath(path))) throw new ScimError(400, "mutability", `Cannot change ${path}`);
}

function operations(body: unknown): Op[] {
	const ops = read(patchRequest, body).Operations;
	for (const o of ops) {
		checkPath(o.path);
		const op = String(o.op ?? "").toLowerCase();
		// Without this, a missing value would clear the attribute it names.
		if ((op === "add" || op === "replace") && o.value === undefined) throw invalid(`${op} needs a value`);
	}
	return ops;
}
const opName = (o: Op) => String(o.op ?? "").toLowerCase();
/** A name without the core schema URN it may carry (RFC 7644 §3.10). */
function unprefixed(name: string) {
	for (const urn of [USER, GROUP])
		if (name.toLowerCase().startsWith(`${urn.toLowerCase()}:`)) return name.slice(urn.length + 1);
	return name;
}
const attributePath = (path: unknown) => unprefixed(String(path ?? "")).toLowerCase();

/**
 * Applies a PATCH to a user, in order. Attributes outside the core schema and
 * its enterprise extension are accepted and not stored, because refusing them
 * could block a deactivation sent in the same request.
 */
export function patchUser(current: ScimUserFields, body: unknown): ScimUserFields {
	const next = { ...current };
	const set = (path: string, value: unknown, op: "add" | "replace") => {
		const p = attributePath(path);
		if (p === "active") {
			next.active = read(active.optional(), value) ?? next.active;
		} else if (p === "username") {
			next.userName = read(userName, value);
		} else if (p === "externalid") {
			next.externalId = read(externalId, value);
		} else if (p === "displayname") {
			next.displayName = text.parse(value) ?? null;
		} else if (p === "name") {
			next.name = nameOf(value, next.name);
		} else if (p.startsWith("name.")) {
			const part = NAME_PARTS.find((n) => n.toLowerCase() === p.slice("name.".length));
			if (part) next.name = nameOf({ [part]: value }, next.name);
		} else writeKey(next, path, value, op);
	};
	for (const o of operations(body)) {
		const op = opName(o);
		if (op === "remove") {
			const path = attributePath(o.path);
			if (!path) throw noTarget();
			if (["active", "username", "externalid"].includes(path))
				throw new ScimError(400, "mutability", `Cannot remove ${path}`);
			if (path === "displayname") next.displayName = null;
			else if (path === "name") next.name = null;
			else if (path.startsWith("name.")) next.name = nameOf({ [path.slice("name.".length)]: undefined }, next.name);
			else {
				const target = targetOf(String(o.path));
				if (target) removeAttribute(next, target);
			}
			continue;
		}
		if (op !== "replace" && op !== "add") throw invalid(`Unsupported op ${String(o.op)}`);
		if (typeof o.path === "string" && o.path) set(o.path, o.value, op);
		else for (const [k, v] of Object.entries(read(jsonObject, o.value))) set(k, v, op);
	}
	return next;
}

const memberReference = z.preprocess(keysNamed(["value"]), z.looseObject({ value: z.string() }));
/** Skips entries that are not member references, as providers may send extra ones. */
const memberIds = (v: unknown) =>
	(Array.isArray(v) ? v : [v]).flatMap((m) => {
		const member = memberReference.safeParse(m);
		return member.success ? [member.data.value] : [];
	});

export function parseGroup(body: unknown): ScimGroupFields {
	const group = read(groupResource, body);
	return {
		displayName: group.displayName,
		externalId: group.externalId ?? null,
		memberIds: memberIds(group.members ?? []),
	};
}

/** Group PATCH: add or remove members (also `members[value eq "id"]`), replace displayName, members or externalId. */
export function patchGroup(body: unknown): ScimGroupChange[] {
	const patch: ScimGroupChange[] = [];
	for (const o of operations(body)) {
		const op = opName(o);
		const path = unprefixed(String(o.path ?? ""));
		const filtered = /^members\[value eq "([^"]+)"\]$/i.exec(path);
		if (op === "remove" && !path) throw noTarget();
		if (op === "remove" && /^displayName$/i.test(path)) throw new ScimError(400, "mutability", "Cannot remove displayName");
		if (op === "remove" && /^externalId$/i.test(path)) patch.push({ kind: "externalId", externalId: null });
		else if ((op === "replace" || op === "add") && /^externalId$/i.test(path))
			patch.push({ kind: "externalId", externalId: read(externalId, o.value) });
		else if (op === "add" && /^members$/i.test(path)) patch.push({ kind: "add", ids: memberIds(o.value) });
		else if (op === "remove" && filtered) patch.push({ kind: "remove", ids: [filtered[1]] });
		else if (op === "remove" && /^members$/i.test(path))
			patch.push(
				o.value === undefined ? { kind: "replace", ids: [] } : { kind: "remove", ids: memberIds(o.value) },
			);
		else if (op === "replace" && /^members$/i.test(path)) patch.push({ kind: "replace", ids: memberIds(o.value) });
		else if ((op === "replace" || op === "add") && /^displayName$/i.test(path))
			patch.push({ kind: "rename", displayName: read(displayName, o.value) });
		else if ((op === "replace" || op === "add") && !path) {
			const v = read(jsonObject, groupKeys(o.value));
			if (v.displayName !== undefined)
				patch.push({ kind: "rename", displayName: read(displayName, v.displayName) });
			if (v.externalId !== undefined) patch.push({ kind: "externalId", externalId: read(externalId, v.externalId) });
			if (v.members !== undefined)
				patch.push({ kind: op === "add" ? "add" : "replace", ids: memberIds(v.members) });
		} else throw invalid(`Unsupported group operation ${op} ${path}`);
	}
	return patch;
}

const CLAUSE = /^\s*(?:([a-z][\w.]*)|emails\[\s*type\s+eq\s+"((?:[^"\\]|\\.)*)"\s*\]\.value)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i;
const unescaped = (value: string) => value.replace(/\\(.)/g, "$1");
const unsupported = () => new ScimError(400, "invalidFilter", "Unsupported filter");
const blank = (char: string | undefined) => char !== undefined && /\s/.test(char);

/**
 * Splits a filter at each `and` that stands outside a quoted value. One pass
 * over the text, so a long filter costs time in proportion to its length.
 */
function clauses(filter: string) {
	const parts: string[] = [];
	let start = 0;
	let quoted = false;
	for (let i = 0; i < filter.length; i++) {
		const char = filter[i];
		if (quoted) {
			// A backslash escapes the next character, so an escaped quote does not close the value.
			if (char === "\\") i++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (blank(char)) {
			let word = i;
			while (blank(filter[word])) word++;
			let next = word + 3;
			if (filter.slice(word, next).toLowerCase() === "and" && blank(filter[next])) {
				while (blank(filter[next])) next++;
				parts.push(filter.slice(start, i));
				start = next;
				i = next - 1;
			} else i = word - 1;
		}
	}
	parts.push(filter.slice(start));
	return parts;
}

/**
 * The filters providers send to find a resource: `attr eq "value"` clauses
 * joined by `and`. `emails.value` and `emails[type eq "x"].value` become the
 * `email` and `emailType` keys.
 */
export function parseFilter<A extends string>(filter: string | null, allowed: readonly A[]): Partial<Record<A, string>> {
	if (!filter) return {};
	const result: Partial<Record<string, string>> = {};
	const add = (key: string, value: string) => {
		if (result[key] !== undefined && result[key] !== value) throw unsupported();
		result[key] = value;
	};
	for (const clause of clauses(filter)) {
		const match = CLAUSE.exec(unprefixed(clause.trimStart()));
		if (!match) throw unsupported();
		const [, attribute, emailType, value] = match;
		const key = emailType !== undefined || attribute.toLowerCase() === "emails.value" ? "email" : allowed.find((a) => a.toLowerCase() === attribute.toLowerCase());
		if (!key || !allowed.includes(key as A)) throw unsupported();
		add(key, unescaped(value));
		if (emailType !== undefined) add("emailType", unescaped(emailType));
	}
	return result as Partial<Record<A, string>>;
}

export function paging(params: URLSearchParams) {
	const start = Math.max(1, Number.parseInt(params.get("startIndex") ?? "1", 10) || 1);
	const asked = Number.parseInt(params.get("count") ?? "", 10);
	const count = Number.isNaN(asked) ? 100 : Math.min(MAX_RESULTS, Math.max(0, asked));
	return { offset: start - 1, limit: count, startIndex: start };
}
