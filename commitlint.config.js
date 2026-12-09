/**
 * commitlint configuration: every commit message follows Conventional Commits, with the defaults of
 * `@commitlint/config-conventional`.
 *
 * The `commit-msg` hook in `lefthook.yml` runs commitlint against the message file.
 */
export default {
  extends: ["@commitlint/config-conventional"],
};
