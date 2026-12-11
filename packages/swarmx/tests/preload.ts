// Canonical swarm-mail override: tests must never open the global ~/.config/swarm-tools/swarm.db.
process.env.SWARM_DB_PATH = ":memory:";
// The packed-consumer test installs public tarballs in an out-of-workspace dir.
// Default to the public registry unless the environment already pins one, so a
// broken/private ~/.npmrc cannot fail an otherwise hermetic install.
if (process.env.NPM_CONFIG_REGISTRY === undefined && process.env.BUN_CONFIG_REGISTRY === undefined) {
  process.env.NPM_CONFIG_REGISTRY = "https://registry.npmjs.org";
}
