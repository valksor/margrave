import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";

const home = process.env.TEST_MARGRAVE_ACCOUNT_HOME;
if (home !== undefined) {
  const userInfo = os.userInfo;
  os.userInfo = (options) => {
    const info = userInfo(options);
    return { ...info, homedir: Buffer.isBuffer(info.homedir) ? Buffer.from(home) : home };
  };
  // The actual launcher deliberately omits NODE_OPTIONS and other untrusted environment variables.
  const spawn = childProcess.spawn;
  childProcess.spawn = function (command, args, options) {
    if (command === process.execPath && Array.isArray(args) && args[0] === process.argv[1] && "--internal-mcp-backend" === args[1]) {
      return spawn.call(this, command, ["--import", import.meta.url, ...args], {
        ...options,
        env: { ...options.env, TEST_MARGRAVE_ACCOUNT_HOME: home },
      });
    }
    return spawn.apply(this, arguments);
  };
  syncBuiltinESMExports();
}
