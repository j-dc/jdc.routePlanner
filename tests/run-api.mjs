import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const suites = {
  Api: { argument: [], health: 'http://127.0.0.1:8080/api/health', test: 'InputCsv.Api.Tests.mjs' },
  Broker: { argument: ['--address-check-broker'], health: 'http://127.0.0.1:8081/health', test: 'AddressCheckBroker.Tests.mjs' },
  Routes: { argument: [], health: 'http://127.0.0.1:8080/api/health', test: 'RouteEndToEnd.Tests.mjs' }
};
const suite = suites[process.env.TEST_NODE_SUITE];
if (!suite) throw new Error('Unknown API test suite.');
const child = spawn('dotnet', [process.env.TEST_API_DLL || '/app/RoutePlanner.Api.dll', ...suite.argument], {
  stdio: 'inherit'
});
let childError;
child.on('error', error => { childError = error; });
try {
  let ready = false;
  for (let attempt = 0; attempt < 150; attempt++) {
    if (childError) throw childError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Test service exited during startup.');
    try {
      if ((await fetch(suite.health, { signal: AbortSignal.timeout(1000) })).ok) {
        ready = true;
        break;
      }
    } catch (error) {
      if (error.name !== 'TypeError' && error.name !== 'TimeoutError') throw error;
    }
    await delay(100);
  }
  if (!ready) throw new Error('Test service did not become ready.');
  const tests = spawn(process.execPath, ['--test', `/tests/${suite.test}`], { stdio: 'inherit' });
  const result = await new Promise((resolve, reject) => {
    tests.once('error', reject);
    tests.once('exit', (code, signal) => resolve({ code, signal }));
  });
  if (result.code !== 0) process.exitCode = result.code || 1;
} finally {
  if (child.exitCode === null && child.signalCode === null && !childError) {
    await new Promise(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
}
