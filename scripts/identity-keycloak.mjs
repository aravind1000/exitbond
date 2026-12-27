import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve('.local');
const home = join(root, 'keycloak-26.7.4');
const secrets = JSON.parse(await readFile(join(root, 'identity-runtime.json'), 'utf8'));
// Equivalent Java invocation from the verified kc.bat. Avoids its findstr shell pipe,
// which stalls when launched under the Windows restricted detached process host.
const args = [
  '-Xms64m',
  '-Xmx512m',
  '-XX:MaxMetaspaceSize=256m',
  '-Dfile.encoding=UTF-8',
  '-Duser.language=en',
  '-Duser.country=US',
  '--add-opens=java.base/java.util=ALL-UNNAMED',
  '--add-opens=java.base/java.util.concurrent=ALL-UNNAMED',
  '--add-opens=java.base/java.security=ALL-UNNAMED',
  '--add-opens=java.base/java.lang=ALL-UNNAMED',
  '--enable-native-access=ALL-UNNAMED',
  '-Djava.util.concurrent.ForkJoinPool.common.threadFactory=io.quarkus.bootstrap.forkjoin.QuarkusForkJoinWorkerThreadFactory',
  '-Dkc.home.dir=' + home,
  '-Djboss.server.config.dir=' + join(home, 'conf'),
  '-Dkeycloak.theme.dir=' + join(home, 'themes'),
  '-Djava.util.logging.manager=org.jboss.logmanager.LogManager',
  '-Dquarkus-log-max-startup-records=10000',
  '-Dpicocli.disable.closures=true',
  '-cp',
  join(home, 'lib', 'quarkus-run.jar'),
  'io.quarkus.bootstrap.runner.QuarkusEntryPoint',
  'start-dev',
  '--http-host=127.0.0.1',
  '--http-port=8180',
  '--hostname=http://localhost:8180',
  '--import-realm',
];
const env = {
  ...process.env,
  KC_BOOTSTRAP_ADMIN_USERNAME: secrets.adminUsername,
  KC_BOOTSTRAP_ADMIN_PASSWORD: secrets.adminPassword,
};
const run = (extra) =>
  new Promise((accept, reject) => {
    const child = spawn('C:\\Program Files\\Java\\jdk-21.0.10\\bin\\java.exe', [...extra, ...args], {
      cwd: home,
      env,
      windowsHide: true,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', accept);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill());
  });
let code = await run([]);
if (code === 10) code = await run(['-Dkc.config.built=true']);
process.exitCode = code ?? 1;
