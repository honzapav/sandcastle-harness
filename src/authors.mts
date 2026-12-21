// Issue text the agent reads comes from trusted logins only. The repo may be
// public: anyone can comment on a `ready-for-agent` issue, and a comment the
// prompt shows verbatim is an instruction to the agent. A private repo can be
// read and written only by those it is shared with, so there the people
// who may push to it are trusted. The harness resolves the trusted logins
// once at start and bakes them into the jq filters of the prompt's shell
// expressions, so the agent never sees the other text.

/**
 * GitHub logins: alphanumerics and hyphens. gh prints a GitHub App author as
 * `app/<slug>`, the REST API as `<slug>[bot]`.
 */
const LOGIN_RE = /^(?:app\/)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/;

export function isLogin(value: string): boolean {
  return LOGIN_RE.test(value);
}

/** How the harness looks logins up on the host; undefined when gh cannot tell. */
export interface AuthorLookup {
  /** Login of the repo owner (`gh repo view`). */
  owner: () => string | undefined;
  /** `PRIVATE`, `PUBLIC` or `INTERNAL` (`gh repo view`). */
  visibility: () => string | undefined;
  /**
   * Users with write access to the repo (writersOf): collaborators, members
   * through teams and the organisation's base permission, organisation owners
   * (`GET /repos/{owner}/{repo}/collaborators?affiliation=all`, which an App
   * installation token reads with Metadata: read). Undefined when the list
   * cannot be read.
   */
  collaborators: () => string[] | undefined;
  /**
   * Login of the token the agent runs with: GraphQL `viewer`, which an App
   * installation token may read (`GET /user` it may not); `<slug>[bot]` then.
   */
  self: () => string | undefined;
}

export interface TrustedAuthors {
  /** Lowercased, deduplicated; GitHub logins are case-insensitive. */
  logins: string[];
  /** One line for loop.log: whose text the agent sees and where the list came from. */
  description: string;
  /** For loop.log when the default fell back: why, and what to fix. */
  warning?: string;
  /** What loop.log gets: the warning, if any, then the description. */
  logLines: string[];
}

/**
 * The lookups through gh in the repo's directory; `gh` returns undefined
 * for a failed call or empty output.
 */
export function ghAuthorLookup(gh: (args: string[]) => string | undefined): AuthorLookup {
  return {
    owner: () => gh(["repo", "view", "--json", "owner", "--jq", ".owner.login"]),
    visibility: () => gh(["repo", "view", "--json", "visibility", "--jq", ".visibility"]),
    collaborators: () => {
      const entries = gh([
        "api",
        "--paginate",
        "repos/{owner}/{repo}/collaborators?affiliation=all&per_page=100",
        "--jq",
        ".[] | {login, type, permissions}",
      ]);
      return entries === undefined ? undefined : writersOf(entries);
    },
    self: () => gh(["api", "graphql", "-f", "query={viewer{login}}", "--jq", ".data.viewer.login"]),
  };
}

/**
 * Logins of the users with at least write access, from the collaborators
 * endpoint's entries, one JSON object per line. A read-only collaborator can
 * comment but must not steer an agent that pushes to the repo; Apps and bots
 * are trusted only when trustedAuthors names them.
 */
export function writersOf(jsonLines: string): string[] {
  const logins: string[] = [];
  for (const line of jsonLines.split("\n")) {
    if (line.trim() === "") continue;
    let entry: { login?: unknown; type?: unknown; permissions?: Record<string, unknown> };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const p = entry.permissions ?? {};
    const writes = p.push === true || p.maintain === true || p.admin === true;
    if (entry.type === "User" && writes && typeof entry.login === "string")
      logins.push(entry.login);
  }
  return logins;
}

/** Where the default comes from when `trustedAuthors` is unset. */
function defaultAuthors(lookup: AuthorLookup): {
  base: string[];
  source: string;
  warning?: string;
} {
  const owner = (): string[] =>
    [lookup.owner()].filter((login): login is string => login !== undefined);
  const visibility = lookup.visibility()?.toUpperCase();
  if (visibility === undefined)
    return {
      base: owner(),
      source: "the repo owner",
      warning:
        "Trusted issue authors: the repo's visibility could not be read, so only the repo owner and the agent are trusted. In an organisation repo the agent then sees no human's issue text; set trustedAuthors in .sandcastle/config.json or check gh on this machine.",
    };
  if (visibility !== "PRIVATE") return { base: owner(), source: "the repo owner" };
  const users = lookup.collaborators()?.filter(isLogin) ?? [];
  if (users.length > 0)
    return { base: users, source: "everyone with write access to the private repo" };
  return {
    base: owner(),
    source: "the repo owner; the private repo's access list could not be read",
    warning:
      "Trusted issue authors: the access list of the private repo could not be read or named no user with write access (GET /repos/{owner}/{repo}/collaborators), so only the repo owner and the agent are trusted. In an organisation repo the agent then sees no human's issue text. The loop's GitHub App needs the repository permission Metadata: read (a token: read access to the repo's metadata and push access); or set trustedAuthors in .sandcastle/config.json.",
  };
}

/**
 * The forms of an App's login trusted as its author: `app/<slug>` (gh's issue
 * and PR authors) and `<slug>[bot]` (REST, GraphQL `viewer`). Never the bare
 * `<slug>`, which gh shows for an App's comments: it is also the login a
 * GitHub User may hold, and gh's comment JSON does not say whether the author
 * is a bot, so a User with that name would be trusted. The App's own comments
 * are therefore not shown to the agent. A user's login is the same everywhere.
 */
export function loginForms(login: string): string[] {
  const app = /^app\/(.+?)(?:\[bot\])?$/.exec(login) ?? /^(.+)\[bot\]$/.exec(login);
  const slug = app?.[1];
  return slug === undefined ? [login] : [`app/${slug}`, `${slug}[bot]`];
}

/**
 * `trustedAuthors` from the config; when unset, everyone with write access to
 * a private repo, else the repo owner (also when the access list cannot be
 * read, with a warning). Plus the agent's own login so it reads back what it
 * wrote. Empty when no source yields a login: the caller must not start an
 * agent that way.
 */
export function resolveTrustedAuthors(
  configured: string[] | undefined,
  lookup: AuthorLookup,
): TrustedAuthors {
  const fallback = configured === undefined ? defaultAuthors(lookup) : undefined;
  const base = configured ?? fallback?.base ?? [];
  const self = lookup.self();
  // Every form of an App's login, configured or the agent's own: gh shows the
  // same App as `app/<slug>` in one place and `<slug>[bot]` in another, and
  // `themes` (gh of the operator) must read the backlog as the loop (gh of
  // the App) does, or a tracking issue by the App counts in one and not in
  // the other.
  const logins = [
    ...new Set(
      [...base, ...(self === undefined ? [] : [self])]
        .flatMap(loginForms)
        .map((login) => login.toLowerCase()),
    ),
  ].filter(isLogin);
  const source = fallback?.source ?? "trustedAuthors";
  const selfNote =
    self === undefined
      ? "the agent's own login could not be resolved"
      : `the agent is ${self.toLowerCase()}`;
  const description = `Issue text shown to the agent: by ${logins.length > 0 ? logins.join(", ") : "nobody"} (${source}; ${selfNote}).`;
  const warning = fallback?.warning;
  return {
    logins,
    description,
    warning,
    logLines: [warning, description].filter((line): line is string => line !== undefined),
  };
}

/**
 * jq definition of `trusted`: true when `.author.login` of the input (an
 * issue or a comment) is one of the logins. Validated logins only, so the
 * literal cannot break out of the shell's single quotes.
 */
export function trustedJqDef(logins: string[]): string {
  for (const login of logins) {
    if (!isLogin(login)) throw new Error(`not a GitHub login: ${JSON.stringify(login)}`);
  }
  const list = logins.map((login) => `"${login.toLowerCase()}"`).join(",");
  return `def trusted: ((.author.login // "") | ascii_downcase) as $l | any([${list}][]; . == $l);`;
}
