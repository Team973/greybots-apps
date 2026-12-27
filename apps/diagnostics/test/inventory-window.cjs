// From apps/diagnostics after building, run electron test/inventory-window.cjs.
// Use an isolated profile, local empty inventory and no real transfers.
const { app } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');

const profile = fs.mkdtempSync(path.join(tmpdir(), 'diagnostics-inventory-'));
app.setAppPath(path.resolve(__dirname, '..'));
app.setPath('userData', profile);
app.setPath('documents', profile);
app.setPath('logs', profile);
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
  dataDirectory: path.join(profile, 'data'), robotLibrary: false, usbLibrary: false,
  driveLibrary: false, autoOffload: false, usbAutoImport: false, mcpServer: false
}));

setTimeout(() => app.exit(2), 20000);
app.once('browser-window-created', (_, win) => {
  const contents = win.webContents;
  const evaluate = code => contents.executeJavaScript(code);
  const click = selector => evaluate(`document.querySelector('${selector}').click()`);
  async function until(condition) {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(condition)) return;
      await wait(50);
    }
    throw Error('Timed out waiting for ' + condition);
  }
  contents.once('did-finish-load', async () => {
    try {
      await until('!!document.querySelector("#open-settings")');
      await click('a[href="#/library"]');
      await wait(500);
      await click('#open-settings');
      await click('.perf summary');
      await until('!document.querySelector("#start-recording").disabled');
      await click('#start-recording');
      await until('!!document.querySelector("#stop-recording")');
      await evaluate('document.querySelector("dialog").close()');
      const { version, view } = await evaluate('window.diagnostics.getSyncState()');
      // Deliver each change in a separate Vue flush. Only the fresh inventory should sort.
      for (let i = 1; i <= 21; i++) {
        const changes = i === 21 ? { files: view.files } : { robot: view.robot };
        contents.send('sync-state', { version: version + i, changes });
        await wait(25);
      }
      await click('#open-settings');
      await click('#stop-recording');
      await until('!!document.querySelector("#share-performance")');
      const { report } = await evaluate('window.recorder.read()');
      console.log({ sorts: report.timings.sort.samples, repeats: report.sameInventory,
        loop: report.utilization, cpu: report.mainThreadCpu });
      assert.equal(report.sameInventory, 0);
      assert.equal(report.timings.sort.samples, 1);
      assert.ok(report.mainThreadCpu > 0 || report.unavailable.includes('Main-thread CPU'));
      assert.ok(report.utilization > 0 || report.unavailable.includes('Main event-loop utilization'));
      app.exit(0);
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
});
require('../out/main/index.js');
