import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const name = process.env.MARGRAVE_MUTATION_CONTAINER;
const root = process.env.MARGRAVE_MUTATION_ROOT;
const image = process.env.MARGRAVE_MUTATION_BACKEND_IMAGE;
const nvm = process.env.MARGRAVE_MUTATION_NVM;
const timeouts = process.env.MARGRAVE_MUTATION_TIMEOUT_FILE;
const testFiles = 2 < process.argv.length ? process.argv.slice(2) : ["test/mcp-backend.test.ts"];

if (!name || !root || !image || !nvm || !timeouts) throw new Error("Backend mutation container is not configured");

// A previous timed-out Docker client can leave its container alive.
const existing = spawnSync("docker", ["ps", "--all", "--quiet", "--filter", `name=^/${name}$`], { encoding: "utf8" });
if (0 !== existing.status || (existing.stdout.trim() && 0 !== spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" }).status)) {
  appendFileSync(timeouts, `${JSON.stringify({ type: "infrastructure", mutant: process.env["__STRYKER_ACTIVE_MUTANT__"] ?? null })}\n`);
  throw new Error("Could not clean up the previous backend mutation container");
}
const result = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    // Permission tests must observe mode bits even when the image runs as root.
    "--cap-drop=DAC_OVERRIDE",
    "--cap-drop=DAC_READ_SEARCH",
    "--no-healthcheck",
    "--name",
    name,
    "--mount",
    `type=bind,src=${root},dst=${root},readonly`,
    "--mount",
    `type=bind,src=${nvm},dst=/mnt/nvm.sh,readonly`,
    "--mount",
    `type=bind,src=${timeouts},dst=${timeouts}`,
    "--workdir",
    process.cwd(),
    "--env",
    "HOME=/tmp/mutation-home",
    "--env",
    `MARGRAVE_MUTATION_TIMEOUT_FILE=${timeouts}`,
    "--env",
    "__STRYKER_ACTIVE_MUTANT__",
    "--env",
    `MARGRAVE_MUTATION_NODE_VERSION=${process.version}`,
    "--entrypoint",
    "timeout",
    image,
    "300s",
    "bash",
    "-c",
    '{ mkdir -p "$HOME/.nvm/versions/node" && ln -s /mnt/nvm.sh "$HOME/.nvm/nvm.sh" && ln -s /usr/local "$HOME/.nvm/versions/node/$MARGRAVE_MUTATION_NODE_VERSION" && source ~/.nvm/nvm.sh && nvm use && test "$(node --version)" = "$MARGRAVE_MUTATION_NODE_VERSION"; } || exit 125; exec node scripts/run-mutation-tests.mjs "$@"',
    "margrave-mutation",
    ...testFiles,
  ],
  { stdio: "inherit" },
);
if (result.error || (0 !== result.status && 1 !== result.status))
  appendFileSync(timeouts, `${JSON.stringify({ type: "infrastructure", mutant: process.env["__STRYKER_ACTIVE_MUTANT__"] ?? null })}\n`);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
