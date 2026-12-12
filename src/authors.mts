// Issue text the agent reads comes from trusted logins only. The repo may be
// public: anyone can comment on a `ready-for-agent` issue, and a comment the
// prompt shows verbatim is an instruction to the agent. The harness resolves
// the trusted logins once at start and bakes them into the jq filters of the
// prompt's shell expressions, so the agent never sees the other text.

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
}

/**
 * The forms one login takes in gh's JSON. An App's own text shows as
 * `app/<slug>` (issue and PR authors), bare `<slug>` (comments) or
 * `<slug>[bot]` (REST); a user's login is the same everywhere.
 */
export function loginForms(login: string): string[] {
  const slug = login.match(/^(?:app\/)?(.+)\[bot\]$/)?.[1];
  return slug === undefined ? [login] : [slug, `app/${slug}`, `${slug}[bot]`];
}

/**
 * `trustedAuthors` from the config, or the repo owner when unset, plus the
 * agent's own login so it reads back what it wrote. Empty when neither
 * source yields a login: the caller must not start an agent that way.
 */
export function resolveTrustedAuthors(
  configured: string[] | undefined,
  lookup: AuthorLookup,
): TrustedAuthors {
  const base =
    configured ?? [lookup.owner()].filter((login): login is string => login !== undefined);
  const self = lookup.self();
  const logins = [
    ...new Set(
      [...base, ...(self === undefined ? [] : loginForms(self))].map((login) =>
        login.toLowerCase(),
      ),
    ),
  ].filter(isLogin);
  const source = configured === undefined ? "the repo owner" : "trustedAuthors";
  const selfNote =
    self === undefined
      ? "the agent's own login could not be resolved"
      : `the agent is ${self.toLowerCase()}`;
  return {
    logins,
    description: `Issue text shown to the agent: by ${logins.length > 0 ? logins.join(", ") : "nobody"} (${source}; ${selfNote}).`,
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
